// The event inbox: what readers and the provider tell us, written later
// SPEC 5.2, 5.3, 5.4, 2a.5
//
// A broadcast of thirteen thousand once brought back eleven thousand
// `delivered` webhooks in five minutes, plus the opens and clicks, all while
// the send was writing. Applied as they arrived they buried the database, and
// every route that touches it answered 500, the preference center included.
// Now those routes write nothing: they queue the event and answer, and one
// throttled consumer applies the queue. And a reader who wants out gets out
// even while the database is refusing.
//
// ⚠️ `RESEND_API_KEY` is set only because the webhook route refuses to parse
// without it. `EMAIL_PROVIDER` stays `console`; nothing here reaches the wire.
import { beforeAll, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { startBroadcast } from '../../src/core/broadcasts.ts'
import { consumeEvents } from '../../src/core/inbox.ts'
import { getDb } from '../../src/db/index.ts'
import type { Message as MessageRow, Subscriber } from '../../src/db/schema.ts'
import { events, messages, subscribers } from '../../src/db/schema.ts'
import type { EventJob } from '../../src/types.ts'
import worker from '../../src/worker.tsx'
import { refusingQueries } from '../support/d1.ts'
import { aBroadcast, aPerson, reload } from '../support/factories.ts'
import { signResendWebhook, WEBHOOK_SECRET } from '../support/svix.ts'
import { createWorld, type World } from '../support/world.ts'

/** A queue that keeps what it is handed, or refuses everything. */
function anInbox(refuse = false) {
  const jobs: EventJob[] = []
  const queue = {
    send: async (body: EventJob) => {
      if (refuse) throw new Error('queue unavailable')
      jobs.push(body)
    },
    sendBatch: async (batch: Iterable<{ body: EventJob }>) => {
      if (refuse) throw new Error('queue unavailable')
      for (const m of batch) jobs.push(m.body)
    },
  } as unknown as Queue<EventJob>
  return { queue, jobs }
}

/** The jobs as one delivery from the queue. Ids are stable, as Queues' are. */
function deliveryOf(jobs: EventJob[], attempts = 1) {
  const acked: number[] = []
  const retried: number[] = []
  const msgs = jobs.map((body, i) => ({
    id: `evt-${i}`,
    timestamp: new Date(),
    body,
    attempts,
    ack: () => acked.push(i),
    retry: () => retried.push(i),
  })) as unknown as Message<EventJob>[]
  return { msgs, acked, retried }
}

const inboxWorld = (inbox: ReturnType<typeof anInbox>) =>
  createWorld({ RESEND_API_KEY: 're_test_key', RESEND_WEBHOOK_SECRET: WEBHOOK_SECRET, EVENT_QUEUE: inbox.queue })

async function aSentMessage(world: World, email = 'reader@example.test'): Promise<{ person: Subscriber; message: MessageRow }> {
  const person = await aPerson(world, { email })
  await startBroadcast(world.env, world.db, await aBroadcast(world, { subject: 'This week' }))
  const message = (await world.db.select().from(messages).where(eq(messages.subscriberId, person.id)).get())!
  return { person, message }
}

async function postDelivered(world: World, message: MessageRow, svixId = 'msg_1') {
  const signed = await signResendWebhook(
    { type: 'email.delivered', created_at: '2026-12-14T21:01:00.000Z', data: { email_id: message.providerMessageId } },
    WEBHOOK_SECRET,
    svixId,
  )
  return await world.fetch('/webhooks/resend', { method: 'POST', headers: signed.headers, body: signed.body })
}

const eventsOn = async (world: World, messageId: number) =>
  await world.db.select().from(events).where(eq(events.messageId, messageId)).all()

describe('Feature: the event inbox', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: a delivered webhook during a send', () => {
    const inbox = anInbox()
    let world: World
    let message: MessageRow
    let status: number
    let before: number

    beforeAll(async () => {
      world = inboxWorld(inbox)
      ;({ message } = await aSentMessage(world))
      status = (await postDelivered(world, message)).status
      before = (await eventsOn(world, message.id)).length
      await consumeEvents(world.db, deliveryOf(inbox.jobs).msgs)
    })

    it('is answered at once with a 200', () => expect(status).toBe(200))
    it('writes nothing to the database at the door', () => expect(before).toBe(0))
    it('goes onto the inbox', () => expect(inbox.jobs.map((j) => j.kind)).toEqual(['provider']))

    it('is applied by the consumer, at the time the provider gave', async () => {
      const rows = await eventsOn(world, message.id)
      expect(rows.map((r) => r.type)).toEqual(['delivered'])
      expect(rows[0]!.occurredAt.toISOString()).toBe('2026-12-14T21:01:00.000Z')
    })
  })

  describe('Scenario: opens and clicks', () => {
    const inbox = anInbox()
    let world: World
    let message: MessageRow
    let pixel: Response
    let click: Response
    let before: number

    beforeAll(async () => {
      world = inboxWorld(inbox)
      ;({ message } = await aSentMessage(world))
      pixel = await world.fetch(`/t/open/${message.id}.gif`, { headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0)' } })
      click = await world.fetch(`/t/click/${message.id}?u=${encodeURIComponent('https://example.test/post')}`)
      before = (await eventsOn(world, message.id)).length
      await consumeEvents(world.db, deliveryOf(inbox.jobs).msgs)
    })

    it('still serves the pixel', () => {
      expect(pixel.status).toBe(200)
      expect(pixel.headers.get('content-type')).toBe('image/gif')
    })
    it('still redirects the reader', () => {
      expect(click.status).toBe(302)
      expect(click.headers.get('location')).toBe('https://example.test/post')
    })
    it('writes nothing at the door', () => expect(before).toBe(0))

    it('records both once the consumer runs', async () => {
      const rows = await eventsOn(world, message.id)
      expect(rows.map((r) => r.type).sort()).toEqual(['click', 'open'])
      expect(rows.find((r) => r.type === 'click')!.meta).toEqual({ url: 'https://example.test/post' })
    })
  })

  // ───────────────────────────────────────────── safe to apply twice

  describe('Scenario: the queue delivers the same jobs again', () => {
    const inbox = anInbox()
    let world: World
    let message: MessageRow

    beforeAll(async () => {
      world = inboxWorld(inbox)
      ;({ message } = await aSentMessage(world))
      await postDelivered(world, message)
      await world.fetch(`/t/open/${message.id}.gif`)
      await world.fetch(`/t/click/${message.id}?u=${encodeURIComponent('https://example.test/post')}`)
      await consumeEvents(world.db, deliveryOf(inbox.jobs).msgs)
      await consumeEvents(world.db, deliveryOf(inbox.jobs, 2).msgs)
    })

    it('writes each event once', async () => {
      expect((await eventsOn(world, message.id)).length).toBe(3)
    })
  })

  // ───────────────────────────────────────────── the database refusing

  describe('Scenario: the database refuses while the consumer works', () => {
    const inbox = anInbox()
    let world: World
    let result: ReturnType<typeof deliveryOf>

    beforeAll(async () => {
      world = inboxWorld(inbox)
      const { message } = await aSentMessage(world)
      for (let i = 0; i < 5; i++) await world.fetch(`/t/open/${message.id}.gif`)
      result = deliveryOf(inbox.jobs)
      await consumeEvents(getDb({ ...world.env, DB: refusingQueries(world.env.DB, /./, 1000) }), result.msgs)
    })

    it('acks nothing', () => expect(result.acked).toEqual([]))
    it('retries every job, so none is lost', () => expect(result.retried).toEqual([0, 1, 2, 3, 4]))
  })

  describe('Scenario: one job fails and the database is fine', () => {
    let world: World
    let result: ReturnType<typeof deliveryOf>

    beforeAll(async () => {
      world = createWorld()
      const { message } = await aSentMessage(world)
      const now = Date.now()
      // A click on a message id that does not exist breaks its foreign key.
      result = deliveryOf([
        { kind: 'click', messageId: 999_999, at: now, meta: { url: 'https://example.test/' } },
        { kind: 'click', messageId: message.id, at: now, meta: { url: 'https://example.test/a' } },
        { kind: 'click', messageId: message.id, at: now, meta: { url: 'https://example.test/b' } },
      ])
      await consumeEvents(world.db, result.msgs)
    })

    it('does not hold up the jobs behind it', () => expect(result.acked).toEqual([1, 2]))
    it('retries only the one', () => expect(result.retried).toEqual([0]))
  })

  describe('Scenario: a reader unsubscribes while the database is refusing', () => {
    const inbox = anInbox()
    let world: World
    let person: Subscriber
    let response: Response
    let html: string
    let statusBefore: string

    beforeAll(async () => {
      world = inboxWorld(inbox)
      ;({ person } = await aSentMessage(world))
      const good = world.env.DB
      world.env.DB = refusingQueries(good, /./, 1000)
      response = await world.fetch(`/p/${person.unsubToken}/one-click?scope=broadcast`, { method: 'POST' })
      html = await response.text()
      world.env.DB = good
      statusBefore = (await reload(world, person)).status
      await consumeEvents(world.db, deliveryOf(inbox.jobs).msgs)
    })

    it('is told it is done, not shown an error', () => {
      expect(response.status).toBe(202)
      expect(html).toContain('off the newsletter')
    })
    it('queues the choice', () => expect(inbox.jobs.map((j) => j.kind)).toEqual(['preference']))
    it('changes nothing until the consumer runs', () => expect(statusBefore).toBe('active'))

    it('is unsubscribed once it does', async () => {
      expect((await reload(world, person)).status).toBe('unsubscribed')
    })
  })

  describe('Scenario: the preference page while the database is refusing', () => {
    let response: Response
    let html: string

    beforeAll(async () => {
      const world = inboxWorld(anInbox())
      const { person } = await aSentMessage(world)
      world.env.DB = refusingQueries(world.env.DB, /./, 1000)
      response = await world.fetch(`/p/${person.unsubToken}?scope=sequence:7`)
      html = await response.text()
    })

    it('still offers the way out', () => {
      expect(response.status).toBe(503)
      expect(html).toContain('value="unsub_broadcast"')
      expect(html).toContain('value="unsub_all"')
      expect(html).toContain('value="leave:7"')
    })
  })

  // ───────────────────────────────────────────── no inbox

  describe('Scenario: the queue refuses the webhook', () => {
    let world: World
    let message: MessageRow
    let status: number

    beforeAll(async () => {
      world = inboxWorld(anInbox(true))
      ;({ message } = await aSentMessage(world))
      status = (await postDelivered(world, message)).status
    })

    it('applies it inline, as before', async () => {
      expect(status).toBe(200)
      expect((await eventsOn(world, message.id)).map((r) => r.type)).toEqual(['delivered'])
    })
  })

  // ───────────────────────────────────────────── the shared handler and DLQ

  describe('Scenario: inbox jobs reach the Worker queue handler, on either queue', () => {
    const inbox = anInbox()
    let world: World
    let message: MessageRow
    let person: Subscriber

    beforeAll(async () => {
      world = inboxWorld(inbox)
      ;({ message, person } = await aSentMessage(world))
      await world.fetch(`/t/open/${message.id}.gif`)
      const first = deliveryOf(inbox.jobs)
      await worker.queue({ queue: 'kolea-events', messages: first.msgs } as unknown as MessageBatch<EventJob>, world.env)
      const dead = deliveryOf([{ kind: 'preference', token: person.unsubToken, action: 'unsub_broadcast', fromMessage: message.id }])
      await worker.queue({ queue: 'kolea-dlq', messages: dead.msgs } as unknown as MessageBatch<EventJob>, world.env)
    })

    it('applies the event', async () => {
      expect((await eventsOn(world, message.id)).some((r) => r.type === 'open')).toBe(true)
    })
    it('applies a dead-lettered job again instead of dropping it', async () => {
      expect((await world.db.select().from(subscribers).where(eq(subscribers.id, person.id)).get())!.status).toBe('unsubscribed')
    })
  })
})
