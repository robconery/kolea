import { eq } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import { subscribers } from '../db/schema.ts'
import type { ProviderEvent } from '../providers/types.ts'
import type { Env, EventJob } from '../types.ts'
import { withActivitySource } from './activity.ts'
import { retryDelaySeconds } from './backoff.ts'
import { applyProviderEvent, recordEvent, recordOpen } from './events.ts'
import { applyPreferenceAction } from './preference-actions.ts'

/**
 * ⭐ The event inbox: what readers and the provider tell us, written later.
 *
 * A broadcast of ten thousand brings back ten thousand `delivered` webhooks,
 * and opens and clicks on top, inside the same few minutes the send itself is
 * writing to the database. Applied as they arrived, each one a handful of D1
 * queries, they buried D1's single writer: it refused queries, and every
 * route that touches it answered 500, the preference center included.
 *
 * So the routes that take that traffic write nothing. They check what must be
 * checked at the door (the webhook signature, the redirect target), put the
 * event on `EVENT_QUEUE`, and answer at once. One small consumer applies the
 * queue at a rate D1 can take (`max_concurrency` in wrangler.jsonc). Counts
 * trail by a minute or two during a big send; nothing is lost, and nothing a
 * reader sees waits on the database.
 *
 * Every job is safe to apply twice. Provider events carry the provider's own
 * dedupe key; opens and clicks get the queue message's id, which is the same
 * on every redelivery; preference choices are idempotent by nature.
 *
 * Without the binding (local dev, an install that has not created the queue
 * yet) `enqueue` returns false and the caller applies inline, as before.
 */

/** Tells an inbox job from a send job on a queue that carries both (the DLQ). */
export function isEventJob(body: unknown): body is EventJob {
  return typeof body === 'object' && body !== null && 'kind' in body
}

export const providerJob = (ev: ProviderEvent): EventJob => ({
  kind: 'provider',
  // A date the provider sent unreadable is "now", as it always was inline.
  event: { ...ev, occurredAt: Number.isFinite(ev.occurredAt.getTime()) ? ev.occurredAt.getTime() : Date.now() },
})

/**
 * Put jobs on the inbox. True once all of them are durable on the queue.
 *
 * False means "apply them yourself": there is no queue, or it refused. A
 * partial failure is still false; whatever did go is applied again by the
 * consumer, which is harmless (see above).
 */
export async function enqueue(env: Env, jobs: EventJob[]): Promise<boolean> {
  if (!env.EVENT_QUEUE) return false
  if (jobs.length === 0) return true
  try {
    // Queues takes at most 100 messages per call.
    for (let i = 0; i < jobs.length; i += 100) {
      await env.EVENT_QUEUE.sendBatch(jobs.slice(i, i + 100).map((body) => ({ body })))
    }
    return true
  } catch {
    return false
  }
}

/**
 * Apply one job. `key` is stable across redeliveries of the same job (the
 * queue message id) and becomes the dedupe key of an open or click row.
 */
export async function applyEventJob(db: Db, job: EventJob, key: string): Promise<void> {
  switch (job.kind) {
    case 'provider':
      await applyProviderEvent(db, { ...job.event, occurredAt: new Date(job.event.occurredAt) })
      return
    case 'open':
      await recordOpen(db, job.messageId, { userAgent: job.userAgent, ip: job.ip }, new Date(job.at), `q:${key}`)
      return
    case 'click':
      await recordEvent(db, job.messageId, 'click', job.meta, `q:${key}`, { at: new Date(job.at) })
      return
    case 'preference': {
      const sub = await db
        .select({ id: subscribers.id, email: subscribers.email })
        .from(subscribers)
        .where(eq(subscribers.unsubToken, job.token))
        .get()
      // A token that names nobody did nothing at the click either.
      if (sub) await applyPreferenceAction(db, sub, job.action, job.fromMessage)
      return
    }
  }
}

/**
 * The consumer. One job at a time, in order, each acked or retried on its own.
 *
 * ⭐ Two failures in a row stop the batch: everything after them is retried
 * with the same wait, untried. That is the database refusing, and a busy D1 is
 * the reason this queue exists; hammering it with the rest would only keep it
 * busy. One failure alone does not stop it, so a single job that cannot be
 * applied never holds up the jobs queued behind it.
 */
export async function consumeEvents(db: Db, batch: readonly Message<EventJob>[]): Promise<void> {
  // One roll for the batch, so jobs that failed together come back together.
  const jitter = Math.random()
  let failuresInARow = 0
  for (const msg of batch) {
    const wait = () => msg.retry({ delaySeconds: retryDelaySeconds(msg.attempts, { jitter }) })
    if (failuresInARow >= 2) {
      wait()
      continue
    }
    try {
      // Same source the request would have logged under: these are readers
      // and the provider acting, the queue only carried them.
      await withActivitySource('web', () => applyEventJob(db, msg.body, msg.id))
      msg.ack()
      failuresInARow = 0
    } catch {
      failuresInARow++
      wait()
    }
  }
}
