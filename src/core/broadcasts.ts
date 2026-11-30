import { and, count, desc, eq, inArray, isNull, lt, or, sql } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import type { DocNode, SegmentRule } from '../db/schema.ts'
import { broadcasts, events, messages } from '../db/schema.ts'
import type { Env } from '../types.ts'
import { canReceiveBroadcastIn, loadConsentSnapshot } from './consent.ts'
import { devLinkRefusal, devLinks } from './link-safety.ts'
import { publishPost } from './posts.ts'
import { audienceUpperBound, countSegment, resolveSegment } from './segments.ts'
import { OUTCOME_UNKNOWN } from '../providers/types.ts'
import { CLAIM_LEASE_MS, dispatch } from './sending.ts'

// ─────────────────────────────────────────────────── authoring

export interface BroadcastInput {
  subject: string
  bodyJson?: DocNode | null
  bodyMd: string
  /** Always stored inline — see the `segment` column comment in the schema. */
  segment?: SegmentRule
  /** Provenance only: which saved segment the rule was copied from. */
  segmentId?: number | null
  campaignId?: number | null
}

/** Newest first. `offset` pages it for the REST API; the screens pass only a limit. */
export async function listBroadcasts(db: Db, limit = 50, offset = 0) {
  return await db
    .select()
    .from(broadcasts)
    .orderBy(
      // Newest send first. `created_at` is the wrong axis now that history has
      // been imported — a 2023 broadcast pulled in from Kit was *created* today,
      // so ordering by that buries this month's mail under three years of it.
      // Drafts and scheduled mail have no `sent_at`, so they fall back to the
      // date they're actually pegged to.
      desc(sql`coalesce(${broadcasts.sentAt}, ${broadcasts.scheduledAt}, ${broadcasts.createdAt})`),
      desc(broadcasts.id),
    )
    .limit(limit)
    .offset(offset)
    .all()
}

export async function getBroadcast(db: Db, id: number) {
  return (await db.select().from(broadcasts).where(eq(broadcasts.id, id)).get()) ?? null
}

export async function createBroadcast(db: Db, input: BroadcastInput): Promise<number> {
  const inserted = await db
    .insert(broadcasts)
    .values({
      subject: input.subject,
      bodyJson: input.bodyJson ?? null,
      bodyMd: input.bodyMd,
      segment: input.segment ?? {},
      segmentId: input.segmentId ?? null,
      campaignId: input.campaignId ?? null,
      status: 'draft',
      createdAt: new Date(),
    })
    .returning({ id: broadcasts.id })

  return inserted[0]!.id
}

/**
 * Edit a draft. Refuses anything else: rewriting a broadcast that has already
 * gone out would silently change what the archive says was sent.
 */
export async function updateBroadcast(
  db: Db,
  id: number,
  patch: Partial<BroadcastInput>,
): Promise<{ ok: boolean; reason?: string }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  if (b.status !== 'draft') return { ok: false, reason: `broadcast is ${b.status}, not a draft` }

  await db
    .update(broadcasts)
    .set({
      ...(patch.subject !== undefined ? { subject: patch.subject } : {}),
      ...(patch.bodyJson !== undefined ? { bodyJson: patch.bodyJson } : {}),
      ...(patch.bodyMd !== undefined ? { bodyMd: patch.bodyMd } : {}),
      ...(patch.segment !== undefined ? { segment: patch.segment } : {}),
      ...(patch.segmentId !== undefined ? { segmentId: patch.segmentId } : {}),
      ...(patch.campaignId !== undefined ? { campaignId: patch.campaignId } : {}),
    })
    .where(eq(broadcasts.id, id))

  return { ok: true }
}

/**
 * Correct a broadcast that has already gone out: subject and body only.
 *
 * Nothing is re-sent. This writes neither `status`, the segment, nor the send
 * cursor, and the tick only ever claims `scheduled` or `sending`, so the fixed
 * copy reaches people through the web page and nowhere else.
 *
 * The as-mailed copy is kept on the first revision (invariant 9) and never
 * overwritten by later ones. A live post has its search text refreshed so site
 * search matches what the page now says; its slug, excerpt and date stay put.
 */
export async function reviseSentBroadcast(
  db: Db,
  id: number,
  patch: { subject: string; bodyJson: DocNode | null; bodyMd: string },
): Promise<{ ok: boolean; reason?: string }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  // Cancelled counts as finished: part of it went out, and its page is live.
  if (b.status !== 'sent' && b.status !== 'cancelled') {
    return { ok: false, reason: `broadcast is ${b.status}, not sent` }
  }
  if (!patch.subject.trim()) return { ok: false, reason: 'the subject is empty' }
  if (!patch.bodyJson && !patch.bodyMd.trim()) return { ok: false, reason: 'the body is empty' }

  // `sent` is only written once nothing is queued, but a message body is read
  // from this row at send time — so check rather than trust it.
  const queued = await db
    .select({ n: count() })
    .from(messages)
    .where(and(eq(messages.broadcastId, id), eq(messages.status, 'queued')))
    .get()
  // A cancelled broadcast's queued rows can never send (`sendMessages` fails
  // them), so they don't block a correction.
  if (b.status === 'sent' && (queued?.n ?? 0) > 0) {
    return { ok: false, reason: 'mail is still queued for this broadcast' }
  }

  const firstRevision = b.revisedAt === null
  await db
    .update(broadcasts)
    .set({
      subject: patch.subject,
      bodyJson: patch.bodyJson,
      bodyMd: patch.bodyMd,
      revisedAt: new Date(),
      ...(firstRevision
        ? { originalSubject: b.subject, originalBodyJson: b.bodyJson, originalBodyMd: b.bodyMd }
        : {}),
    })
    .where(eq(broadcasts.id, id))

  if (b.publishedAt) await publishPost(db, id)
  return { ok: true }
}

/**
 * Delete a broadcast only while it is still a draft. The console's delete goes
 * through here: scheduled mail is about to go out, and sent or cancelled mail
 * carries history (messages, stats, a live web page) that must not vanish from
 * a click in the list. `deleteBroadcast` is the wider rule the MCP and API use.
 */
export async function deleteDraft(
  db: Db,
  id: number,
): Promise<{ ok: true } | { ok: false; reason: string; missing?: true }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast', missing: true }
  if (b.status !== 'draft') return { ok: false, reason: `only a draft can be deleted, and this one is ${b.status}` }

  await db.delete(broadcasts).where(eq(broadcasts.id, id))
  return { ok: true }
}

export async function deleteBroadcast(
  db: Db,
  id: number,
): Promise<{ ok: boolean; reason?: string }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  if (b.status === 'sending') return { ok: false, reason: 'broadcast is mid-send' }

  await db.delete(broadcasts).where(eq(broadcasts.id, id))
  return { ok: true }
}

/**
 * Park a draft until a future time. The cron tick picks it up (see `worker.tsx`),
 * so scheduling is just a status plus a timestamp — nothing is held in memory.
 *
 * Scheduling is where the send is decided, since the cron sends without asking
 * again, so links readers can't open are refused here (SPEC 3.15) unless the
 * caller says they are intended.
 */
export async function scheduleBroadcast(
  db: Db,
  id: number,
  at: Date,
  opts: { allowDevLinks?: boolean; flag?: string } = {},
): Promise<{ ok: boolean; reason?: string; code?: 'dev_links' }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  if (b.status !== 'draft') return { ok: false, reason: `broadcast is ${b.status}, not a draft` }
  if (at.getTime() <= Date.now()) return { ok: false, reason: 'scheduled time is in the past' }
  const local = devLinks({ json: b.bodyJson, md: b.bodyMd })
  if (local.length && !opts.allowDevLinks) {
    return { ok: false, reason: devLinkRefusal(local, opts.flag ?? 'allow_dev_links'), code: 'dev_links' }
  }

  await db
    .update(broadcasts)
    .set({ status: 'scheduled', scheduledAt: at })
    .where(eq(broadcasts.id, id))
  return { ok: true }
}

/**
 * Stop a send. A `scheduled` broadcast is cancelled cleanly; a `sending` one
 * stops materializing new recipients but cannot recall mail already handed to
 * the provider — the return value says how many that was, because a cancel that
 * quietly half-worked is worse than one that admits it.
 */
export async function cancelBroadcast(
  db: Db,
  id: number,
): Promise<{ ok: boolean; reason?: string; alreadySent?: number }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  if (b.status !== 'scheduled' && b.status !== 'sending') {
    return { ok: false, reason: `broadcast is ${b.status}, nothing to cancel` }
  }

  const sent = await db
    .select({ n: count() })
    .from(messages)
    .where(and(eq(messages.broadcastId, id), eq(messages.status, 'sent')))
    .get()

  await db.update(broadcasts).set({ status: 'cancelled' }).where(eq(broadcasts.id, id))
  // Anything already queued would otherwise still go out when its batch runs.
  await db
    .update(messages)
    .set({ status: 'failed', error: 'broadcast cancelled', claimedAt: null })
    .where(and(eq(messages.broadcastId, id), eq(messages.status, 'queued')))
  return { ok: true, alreadySent: sent?.n ?? 0 }
}

/**
 * Pick a cancelled send back up where it stopped, without mailing anyone twice.
 *
 * Duplicates are impossible by construction, not by care:
 *  - every broadcast message has the idempotency key `broadcast:<id>:<subscriber>`
 *    under a unique index, so the resumed walk can't create a second row for
 *    someone who already has one;
 *  - the walk continues from `cursor_subscriber_id`, after the last person reached;
 *  - `sendMessages` only mails rows still `queued`, and only rows the provider
 *    never accepted (no `provider_message_id`) are put back in the queue.
 *
 * Everyone reached from here on gets the broadcast's *current* subject and body,
 * so a correction saved while it was cancelled is what they read.
 */
export async function resumeBroadcast(
  env: Env,
  db: Db,
  id: number,
): Promise<{ ok: boolean; reason?: string; requeued?: number; materialized?: number }> {
  const b = await getBroadcast(db, id)
  if (!b) return { ok: false, reason: 'no such broadcast' }
  if (b.status !== 'cancelled') return { ok: false, reason: `broadcast is ${b.status}, not cancelled` }

  const stranded = await db
    .select({ id: messages.id })
    .from(messages)
    .where(
      and(
        eq(messages.broadcastId, id),
        isNull(messages.providerMessageId),
        // Never a row the provider was asked for and never answered about:
        // cancelling marked it failed, but the provider may still have it. It
        // stays with the operator (Undelivered), not with a bulk resume.
        isNull(messages.providerCalledAt),
        or(
          eq(messages.status, 'queued'),
          and(eq(messages.status, 'failed'), eq(messages.error, 'broadcast cancelled')),
        ),
      ),
    )
    .all()
  const ids = stranded.map((m) => m.id)
  for (let i = 0; i < ids.length; i += 90) {
    await db
      .update(messages)
      .set({ status: 'queued', error: null, claimedAt: null })
      .where(inArray(messages.id, ids.slice(i, i + 90)))
  }

  // Straight back to `sending`, not `scheduled`: that transition publishes the
  // post and stamps the start, and both already happened.
  await db.update(broadcasts).set({ status: 'sending' }).where(eq(broadcasts.id, id))
  await dispatch(env, db, ids)
  const materialized = await sendBroadcastNow(env, db, id)
  return { ok: true, requeued: ids.length, materialized }
}

/**
 * What resuming would do, as of now: who already has it and roughly who is
 * left. The confirmation screen and `broadcast_resume` both read this, so the
 * number a person agrees to and the number an agent is told are one number.
 *
 * `remaining` is an estimate — the audience as it stands minus everyone who
 * already has a terminal message — because the real walk resolves people page
 * by page. At zero there is nobody to resume for, and neither surface offers it.
 */
export async function resumeOutlook(
  db: Db,
  id: number,
): Promise<{ audience: number; alreadySent: number; remaining: number } | null> {
  const b = await getBroadcast(db, id)
  if (!b) return null
  const audience = await countSegment(db, b.segment ?? {})
  const stats = await broadcastStats(db, id)
  return {
    audience,
    alreadySent: stats.sent,
    remaining: Math.max(0, audience - (stats.sent + stats.suppressed)),
  }
}

/**
 * Rows materialized per page.
 *
 * Costs ~1 query per 10 rows (the insert chunking below) plus a handful for the
 * segment and the consent snapshot, so a page lands near 220 D1 queries — well
 * inside the 1,000-per-invocation cap, with room for several pages per run.
 */
const PAGE = 2000
/** D1 allows 100 bound parameters per query; `messages` binds 9 per row. */
const INSERT_CHUNK = 10
/**
 * Pages driven per invocation when nothing else shares it. Four pages ≈ 900
 * queries; anything still outstanding is picked up by the next cron tick.
 */
const MAX_PAGES = 4
/**
 * What one page costs, as an upper bound for the cron's `QueryBudget`: 200
 * inserts, the segment, the consent snapshot, the cursor and the bookkeeping.
 */
export const QUERIES_PER_PAGE = 230
/**
 * Pages the cron drives in a minute it also runs the sequence tick: three
 * (≈690 queries) leaves the drip ~200 of the 900 budget. ~6,000 recipients a
 * minute instead of ~8,000, in exchange for a tick that cannot hit the cap.
 */
export const CRON_PAGES = 3
/**
 * How old a still-queued row that nobody has touched must be before a later
 * pass hands it over again. As long as the send claim, so a row a consumer
 * took a moment ago is never the one being re-sent; the claim makes a second
 * hand-over harmless anyway.
 */
const STRANDED_AFTER_MS = CLAIM_LEASE_MS
/**
 * And how old a row that a consumer *did* touch must be. A touched row (it
 * carries an error, or a claim) has a job somewhere on the queue: a retry
 * waiting out its backoff, or the record of a send the provider already took.
 * Handing it over again while that job lives would at best multiply it and at
 * worst send a second copy. Two hours is longer than both queues' retry
 * schedules run back to back at their longest (twelve retries of up to five
 * minutes each, twice), so past it nothing is still coming for the row.
 */
const ABANDONED_AFTER_MS = 2 * 60 * 60 * 1000
/** Stranded rows handed over per pass. */
const STRANDED_PAGE = 500

/**
 * Materialize one page of `messages` rows for a broadcast and dispatch them.
 * Returns whether more recipients remain.
 *
 * Recipients are written up front (not resolved lazily at send time) so a send
 * is resumable and auditable after a crash — and the unique idempotency key makes
 * re-running this harmless (SPEC 3.6).
 */
export async function dispatchBroadcastPage(
  env: Env,
  db: Db,
  broadcastId: number,
): Promise<{ materialized: number; done: boolean }> {
  const b = await db.select().from(broadcasts).where(eq(broadcasts.id, broadcastId)).get()
  if (!b || (b.status !== 'scheduled' && b.status !== 'sending')) {
    return { materialized: 0, done: true }
  }

  if (b.status === 'scheduled') {
    await db
      .update(broadcasts)
      .set({ status: 'sending', startedAt: new Date() })
      .where(eq(broadcasts.id, broadcastId))

    // ⭐ The post goes up as the mail goes out.
    //
    // Here, and only here: this is the one transition every send passes through,
    // whether a person clicked Send or the cron picked up a scheduled one, and it
    // happens before a single message renders — so the "read this online" link in
    // the mail resolves the moment it lands rather than 404ing for the fastest
    // readers.
    //
    // Nothing else may publish. An import or a backfill writes `status` directly
    // and never comes through this function, which is what keeps a restored
    // archive inert (CLAUDE.md), and `publishOnSend: false` is how a sales push
    // or a one-segment note gets mailed without getting a public URL.
    if (b.publishOnSend && !b.publishedAt && env.SITE_URL) {
      // A publishing failure must not take the send down with it — the mail is
      // the point, the web page is the bonus. It stays unpublished and visibly
      // so on the broadcast screen, where it can be published by hand.
      try {
        await publishPost(db, broadcastId)
      } catch {
        /* left unpublished; the send continues */
      }
    }
  }

  // ⭐ Resolve once (SPEC 3.5). The audience is bounded the first time a page
  // runs — the `scheduled → sending` pass above, or the next page of a send that
  // was already in flight before the bound existed — and never again, so the
  // cursor below can't walk into anybody who joined after the send began.
  let upper = b.audienceUpperId
  if (upper === null) {
    upper = await audienceUpperBound(db, b.segment ?? {})
    await db
      .update(broadcasts)
      .set({ audienceUpperId: upper })
      .where(eq(broadcasts.id, broadcastId))
  }

  const candidates =
    b.cursorSubscriberId >= upper
      ? []
      : await resolveSegment(db, b.segment ?? {}, b.cursorSubscriberId, PAGE, upper)

  if (candidates.length === 0) {
    await closeIfFinished(env, db, broadcastId)
    return { materialized: 0, done: true }
  }

  // One snapshot for the whole page. Asking per recipient cost one query each,
  // which is what capped a page at 400 people and the whole send at 400/minute.
  const snapshot = await loadConsentSnapshot(
    db,
    candidates.map((c) => c.email),
  )

  const now = new Date()
  const rows = candidates.map((c) => {
    const block = canReceiveBroadcastIn(snapshot, c)
    return {
      subscriberId: c.id,
      kind: 'broadcast' as const,
      broadcastId,
      toEmail: c.email,
      subject: b.subject,
      status: block.blocked ? ('suppressed' as const) : ('queued' as const),
      suppressedReason: block.blocked ? block.reason : null,
      idempotencyKey: `broadcast:${broadcastId}:${c.id}`,
      createdAt: now,
    }
  })

  const created: number[] = []
  // Keys of rows that were already there: an earlier pass over this same page
  // wrote them and may have died before handing them to the queue.
  const existing: string[] = []
  for (let i = 0; i < rows.length; i += INSERT_CHUNK) {
    const chunk = rows.slice(i, i + INSERT_CHUNK)
    const inserted = await db
      .insert(messages)
      .values(chunk)
      .onConflictDoNothing()
      .returning({ id: messages.id, status: messages.status, idempotencyKey: messages.idempotencyKey })
    created.push(...inserted.filter((r) => r.status === 'queued').map((r) => r.id))
    if (inserted.length < chunk.length) {
      const fresh = new Set(inserted.map((r) => r.idempotencyKey))
      existing.push(...chunk.map((r) => r.idempotencyKey).filter((k) => !fresh.has(k)))
    }
  }

  // ⭐ Resuming a page that died half-way. The rows from the earlier pass are
  // `queued` and may have no job on the queue at all (that pass threw between
  // the insert and the hand-over), and the insert above hands back none of
  // them. So the ones still waiting are handed over again now, instead of
  // sitting there until the sweep. A row that did reach the queue the first
  // time gets a second job, which is harmless: the consumer claims each row
  // before sending and skips anything no longer `queued`, and a row the
  // provider was already asked for is never claimed again (`provider_called_at`).
  const redo = await stillWaiting(db, existing)

  await dispatch(env, db, [...created, ...redo])

  // The cursor moves only once the page is on the queue. Moving it first is how
  // a page that died before its hand-over left its people stranded: the next
  // pass started after them and never looked back.
  const lastId = candidates[candidates.length - 1]!.id
  await db
    .update(broadcasts)
    .set({ cursorSubscriberId: lastId })
    .where(eq(broadcasts.id, broadcastId))

  // A short page was the last one. Close in the same pass when nothing is left
  // queued (an inline send, or a page that was all suppressed); otherwise the
  // queue still holds mail and the next tick closes it.
  const done = candidates.length < PAGE || lastId >= upper
  if (done) await closeIfFinished(env, db, broadcastId)
  return { materialized: created.length, done }
}

/**
 * The rows among these idempotency keys that are still waiting for a first
 * send: `queued`, never accepted, and never handed to the provider. One query
 * per 90 keys, and only on a page that found rows already there.
 */
async function stillWaiting(db: Db, keys: string[]): Promise<number[]> {
  const ids: number[] = []
  for (let i = 0; i < keys.length; i += 90) {
    const rows = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          inArray(messages.idempotencyKey, keys.slice(i, i + 90)),
          eq(messages.status, 'queued'),
          isNull(messages.providerMessageId),
          isNull(messages.providerCalledAt),
        ),
      )
      .all()
    ids.push(...rows.map((r) => r.id))
  }
  return ids
}

/**
 * `sent` once the walk is over and no message for it is still `queued` (SPEC 3.7).
 *
 * ⭐ A queued row can be stranded: a page that died after inserting its rows
 * but before `dispatch` leaves them `queued` with nothing in the queue for
 * them. The rerun of that page hands those over again itself
 * (`dispatchBroadcastPage`), but a rerun is not guaranteed (the walk may
 * already be past it, a resumed send, an older install's page).
 * Left alone they would hold this broadcast in `sending` forever, and every
 * later broadcast queues up behind it. So once the walk is over, queued rows
 * that were never attempted and are old enough that nobody can still be
 * working on them (no provider id, no error, no claim) are handed over again.
 *
 * A row a consumer did reach can be stranded too. A batch that throws writes
 * its error on the row and goes back on the queue, and that retry is what
 * normally finishes it. But a retry can be lost: the dead-letter queue runs out
 * of attempts while the database is down, or there is no queue at all. Such a
 * row would sit `queued` with an error for good, so it is handed over again as
 * well, once it is older than any job that could still be coming for it
 * (`ABANDONED_AFTER_MS`).
 *
 * Safe to repeat: `sendMessages` claims a row atomically and skips anything no
 * longer queued, so a row that did reach the queue after all is still sent once.
 * And only rows the provider was never asked for are handed over at all
 * (`provider_called_at`). A row it was asked for and never answered about is
 * the one case the system cannot settle alone: it is marked failed, `outcome
 * unknown`, for the operator, never sent again and never left `queued`.
 */
async function closeIfFinished(env: Env, db: Db, broadcastId: number): Promise<void> {
  const queuedLeft = async () =>
    (
      await db
        .select({ n: count() })
        .from(messages)
        .where(and(eq(messages.broadcastId, broadcastId), eq(messages.status, 'queued')))
        .get()
    )?.n ?? 0
  if ((await queuedLeft()) > 0) {
    const now = Date.now()
    const untouched = new Date(now - STRANDED_AFTER_MS)
    const abandoned = new Date(now - ABANDONED_AFTER_MS)

    // ⭐ Asked, and never answered. The provider was handed these and no record
    // of what it said ever landed: the consumer died mid-send, or the result
    // and its record-only job were both lost. Sending them again could be a
    // second copy, and leaving them `queued` holds the broadcast open with
    // nobody coming. So once nothing can still be on its way for them (the
    // same two hours as below, counted from the provider call), they become
    // `failed` with an `outcome unknown` error, which puts them on the
    // Undelivered screen under "check before sending" (SPEC 4.13). A record
    // that turns up later still wins: it writes `sent` over `failed`.
    await db
      .update(messages)
      .set({
        status: 'failed',
        error: `${OUTCOME_UNKNOWN}: the provider was asked to send this and no answer was ever recorded`,
        claimedAt: null,
      })
      .where(
        and(
          eq(messages.broadcastId, broadcastId),
          eq(messages.status, 'queued'),
          lt(messages.providerCalledAt, abandoned),
        ),
      )

    const stranded = await db
      .select({ id: messages.id })
      .from(messages)
      .where(
        and(
          eq(messages.broadcastId, broadcastId),
          eq(messages.status, 'queued'),
          isNull(messages.providerMessageId),
          // Only rows the provider was never asked for. Those are the only
          // ones a second hand-over cannot turn into a second copy.
          isNull(messages.providerCalledAt),
          or(
            // Never attempted: no consumer has claimed it or written to it.
            and(isNull(messages.error), isNull(messages.claimedAt), lt(messages.createdAt, untouched)),
            // Attempted, and nothing came of it. A row with an error or a
            // claim is in the queue's own retry cycle, which ends in sent or
            // a visible dead-letter failure, so it is left to that until the
            // cycle cannot still be running.
            and(
              lt(messages.createdAt, abandoned),
              or(isNull(messages.claimedAt), lt(messages.claimedAt, abandoned)),
            ),
          ),
        ),
      )
      .limit(STRANDED_PAGE)
      .all()
    if (stranded.length === 0) return
    await dispatch(
      env,
      db,
      stranded.map((m) => m.id),
    )
    // Sent inline (no queue bound) they may all be done now; with a queue
    // they are in flight and a later tick closes the broadcast.
    if ((await queuedLeft()) > 0) return
  }
  await db
    .update(broadcasts)
    .set({ status: 'sent', sentAt: new Date() })
    .where(and(eq(broadcasts.id, broadcastId), eq(broadcasts.status, 'sending')))
}

/**
 * Promote a broadcast out of `draft` and send it.
 *
 * The single entry point for "send this thing" — `sendBroadcastNow` deliberately
 * ignores drafts, so callers that skip this step silently send nothing.
 */
export async function startBroadcast(env: Env, db: Db, broadcastId: number): Promise<number> {
  await promoteDraft(db, broadcastId)
  return await sendBroadcastNow(env, db, broadcastId)
}

/** `draft` → `scheduled`, due now. The one write that commits to sending. */
async function promoteDraft(db: Db, broadcastId: number): Promise<void> {
  await db
    .update(broadcasts)
    .set({ status: 'scheduled', scheduledAt: new Date() })
    .where(and(eq(broadcasts.id, broadcastId), eq(broadcasts.status, 'draft')))
}

/**
 * What a person (or an agent) who pressed Send is told.
 *
 * - `ok: false`: the send could not be confirmed as started at all. Nothing
 *   went out from this call; the broadcast may still be a draft, or the write
 *   may have landed and the minutely run will pick it up. The screen says so.
 * - `interrupted`: it started, and this call stopped part-way through (the
 *   database refused a page). Nothing is lost: the broadcast is `scheduled`
 *   and due, or `sending`, and the minutely cron carries on from the cursor.
 */
export type LaunchResult =
  | { ok: true; materialized: number; interrupted: string | null }
  | { ok: false; reason: string }

/**
 * `startBroadcast` for the people pressing the button. Same send, but a page
 * that throws part-way is reported rather than thrown.
 *
 * A send of thousands spends several pages in this one request. When the
 * database is overloaded one of them can fail after others went on the
 * queue, and a 500 then tells the operator "it failed" about a send that is
 * in fact under way and will finish by itself. Worse, it invites a second
 * press. This says what actually happened.
 */
export async function launchBroadcast(env: Env, db: Db, broadcastId: number): Promise<LaunchResult> {
  try {
    await promoteDraft(db, broadcastId)
  } catch (err) {
    return { ok: false, reason: rootMessage(err) }
  }
  const { materialized, error } = await driveBroadcast(env, db, broadcastId, MAX_PAGES)
  return { ok: true, materialized, interrupted: error === null ? null : rootMessage(error) }
}

/** The database's own words: Drizzle wraps a failed query in its own error. */
function rootMessage(err: unknown): string {
  let root = err
  while (root instanceof Error && root.cause instanceof Error) root = root.cause
  return (root instanceof Error ? root.message : String(root)).slice(0, 300)
}

/**
 * Drive a broadcast forward. Safe to call repeatedly. Ignores drafts.
 *
 * Bounded, not exhaustive: it materializes up to `maxPages` and returns. Looping
 * until the list ran dry is what pushed a large send past D1's per-invocation
 * query cap and 500'd the operator mid-click. Whatever is left over is picked up
 * by the next cron tick, which is a minute away at most.
 */
export async function sendBroadcastNow(
  env: Env,
  db: Db,
  broadcastId: number,
  maxPages = MAX_PAGES,
): Promise<number> {
  const { materialized, error } = await driveBroadcast(env, db, broadcastId, maxPages)
  if (error !== null) throw error
  return materialized
}

/**
 * The page loop, keeping what it got done when a page throws. Every page is
 * resumable (the cursor moves only after its rows are on the queue), so
 * stopping at a throw loses nothing; the caller decides whether to throw.
 */
async function driveBroadcast(
  env: Env,
  db: Db,
  broadcastId: number,
  maxPages: number,
): Promise<{ materialized: number; error: unknown }> {
  let total = 0
  try {
    for (let page = 0; page < maxPages; page++) {
      const { materialized, done } = await dispatchBroadcastPage(env, db, broadcastId)
      total += materialized
      if (done) break
    }
  } catch (err) {
    return { materialized: total, error: err }
  }
  return { materialized: total, error: null }
}

export interface BroadcastStats {
  recipients: number
  sent: number
  suppressed: number
  failed: number
  delivered: number
  /** Unique messages a READER opened. Machine prefetch opens are not in here. */
  opened: number
  /**
   * Unique messages a machine fetched the pixel for — Apple Mail Privacy
   * Protection, scanners. Shown beside `opened`, never added
   * to it, and it may overlap it: a mail Apple prefetched and the reader then
   * opened is in both. Always 0 for imported totals, which never had it.
   */
  machineOpened: number
  clicked: number
  bounced: number
  complained: number
  /** Unique messages whose reader used the preference centre afterwards. */
  unsubscribed: number
  /**
   * Where these numbers came from. `imported` means Kit's own totals, carried
   * across at the cutover — there are no per-recipient rows behind them, so
   * nothing here can be drilled into and the UI must say so.
   */
  source: 'live' | 'imported'
}

const EMPTY_STATS: Omit<BroadcastStats, 'source'> = {
  recipients: 0,
  sent: 0,
  suppressed: 0,
  failed: 0,
  delivered: 0,
  opened: 0,
  machineOpened: 0,
  clicked: 0,
  bounced: 0,
  complained: 0,
  unsubscribed: 0,
}

/**
 * Turn a broadcast's carried-over Kit totals into the same shape live stats use.
 *
 * Kit reports "Recipients" as who it actually delivered to, so there is no bounce
 * figure to carry and `bounced` stays 0 — which keeps `recipients - bounced` a
 * correct denominator on both paths. `delivered` stays 0 on purpose: it is not
 * comparable to Resend's webhook-derived count, and nothing may divide by it.
 */
function importedStats(b: {
  importedRecipients: number | null
  importedOpened: number | null
  importedClicked: number | null
  importedUnsubscribed: number | null
}): BroadcastStats {
  const recipients = b.importedRecipients ?? 0
  return {
    ...EMPTY_STATS,
    recipients,
    sent: recipients,
    opened: b.importedOpened ?? 0,
    clicked: b.importedClicked ?? 0,
    unsubscribed: b.importedUnsubscribed ?? 0,
    source: 'imported',
  }
}

export async function broadcastStats(db: Db, broadcastId: number): Promise<BroadcastStats> {
  const byStatus = await db
    .select({ status: messages.status, n: count() })
    .from(messages)
    .where(eq(messages.broadcastId, broadcastId))
    .groupBy(messages.status)
    .all()

  // No per-recipient history at all means one of two things: a Kit-era broadcast
  // that carries its totals inline, or a broadcast that genuinely sent nothing.
  // Never blend the two sources — a row is one or the other.
  if (byStatus.length === 0) {
    const b = await db
      .select({
        importedRecipients: broadcasts.importedRecipients,
        importedOpened: broadcasts.importedOpened,
        importedClicked: broadcasts.importedClicked,
        importedUnsubscribed: broadcasts.importedUnsubscribed,
      })
      .from(broadcasts)
      .where(eq(broadcasts.id, broadcastId))
      .get()
    if (b?.importedRecipients != null) return importedStats(b)
    return { ...EMPTY_STATS, source: 'live' }
  }

  // Machine opens are grouped apart rather than filtered out: they are left out
  // of `opened` and reported beside it, because "how much of
  // my open rate was Apple?" is worth seeing.
  const byEvent = await db
    .select({
      type: events.type,
      machine: events.machine,
      n: sql<number>`count(distinct ${events.messageId})`,
    })
    .from(events)
    .innerJoin(messages, eq(events.messageId, messages.id))
    .where(eq(messages.broadcastId, broadcastId))
    .groupBy(events.type, events.machine)
    .all()

  const s = (k: string) => byStatus.find((r) => r.status === k)?.n ?? 0
  const e = (k: string) => Number(byEvent.find((r) => r.type === k && !r.machine)?.n ?? 0)
  const machineOpened = Number(byEvent.find((r) => r.type === 'open' && r.machine)?.n ?? 0)

  return {
    recipients: byStatus.reduce((a, r) => a + r.n, 0),
    sent: s('sent'),
    suppressed: s('suppressed'),
    failed: s('failed'),
    delivered: e('delivered'),
    opened: e('open'),
    machineOpened,
    clicked: e('click'),
    bounced: e('bounce'),
    complained: e('complaint'),
    unsubscribed: e('unsubscribe'),
    source: 'live',
  }
}
