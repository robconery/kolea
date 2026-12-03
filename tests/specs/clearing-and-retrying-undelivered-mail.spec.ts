// Clearing and retrying undelivered mail in bulk.
//
// The Undelivered page lists failed mail group by group, each with its own
// "send again". With many groups the operator wants two bulk moves: send every
// offered message again in one click, or clear the whole list once they have
// seen it. Clearing deletes nothing and sends nothing: the rows stay failed,
// keep their error, and can be brought back. Sending all again never touches
// the mail that may already be in someone's inbox.
import { beforeAll, describe, expect, it } from 'bun:test'
import { eq, inArray } from 'drizzle-orm'
import { startBroadcast } from '../../src/core/broadcasts.ts'
import { CLEARED, undeliveredMail, type UndeliveredReport } from '../../src/core/undelivered.ts'
import { messages } from '../../src/db/schema.ts'
import { aBroadcast, aPerson } from '../support/factories.ts'
import { createWorld, type World } from '../support/world.ts'

/** Three failed copies of two broadcasts: two plain failures and one the provider took. */
async function aListWithFailures(): Promise<{ world: World; plain: number[]; maybeSent: number }> {
  const world = createWorld()
  for (const email of ['ada@example.test', 'bo@example.test']) await aPerson(world, { email })
  const ids: number[] = []
  for (const subject of ['Monday note', 'Friday note']) {
    const b = await aBroadcast(world, { subject })
    await startBroadcast(world.env, world.db, b)
  }
  const rows = await world.db.select({ id: messages.id }).from(messages).orderBy(messages.id).all()
  ids.push(...rows.map((r) => r.id))
  const [a, b, c] = ids as [number, number, number]
  await world.db
    .update(messages)
    .set({ status: 'failed', error: 'provider said 503', providerMessageId: null })
    .where(inArray(messages.id, [a, b]))
  await world.db
    .update(messages)
    .set({ status: 'failed', error: 'rejected after accept', providerMessageId: 'prov-1' })
    .where(eq(messages.id, c))
  return { world, plain: [a, b], maybeSent: c }
}

const statusOf = async (w: World, id: number) =>
  (await w.db.select().from(messages).where(eq(messages.id, id)).get())!

describe('Feature: clearing and retrying undelivered mail in bulk', () => {
  // ───────────────────────────────────────────── retry all

  describe('Scenario: the operator sends everything again in one click', () => {
    let s: Awaited<ReturnType<typeof aListWithFailures>>
    let page: string
    let flash: string

    beforeAll(async () => {
      s = await aListWithFailures()
      page = await (await s.world.fetch('/undelivered')).text()
      const res = await s.world.post('/undelivered/send-all-again', { confirm: 'send-all-again' })
      flash = decodeURIComponent(res.headers.get('location') ?? '')
    })

    it('offers the button with the count it will send', () => {
      expect(page).toContain('Send all 2 again')
    })

    it('queues every offered message', () => {
      expect(flash).toContain('Queued 2 to send again.')
    })

    it('takes the plain failures off the failed list', async () => {
      for (const id of s.plain) expect((await statusOf(s.world, id)).status).not.toBe('failed')
    })

    it('leaves the mail that may already have gone alone', async () => {
      expect((await statusOf(s.world, s.maybeSent)).status).toBe('failed')
    })
  })

  // ───────────────────────────────────────────── clear

  describe('Scenario: the operator clears the list', () => {
    let s: Awaited<ReturnType<typeof aListWithFailures>>
    let before: UndeliveredReport
    let after: UndeliveredReport
    let page: string

    beforeAll(async () => {
      s = await aListWithFailures()
      before = await undeliveredMail(s.world.db)
      await s.world.post('/undelivered/clear', { confirm: 'clear' })
      after = await undeliveredMail(s.world.db)
      page = await (await s.world.fetch('/undelivered')).text()
    })

    it('had something to clear', () => {
      expect(before.total + before.checkFirstTotal).toBe(3)
    })

    it('shows nothing undelivered afterwards', () => {
      expect(after.total).toBe(0)
      expect(after.checkFirstTotal).toBe(0)
    })

    it('sends nothing and deletes nothing: every row is still failed', async () => {
      for (const id of [...s.plain, s.maybeSent]) {
        const m = await statusOf(s.world, id)
        expect(m.status).toBe('failed')
        expect(m.error).toStartWith(CLEARED)
      }
    })

    it('says how many are hidden and offers to bring them back', () => {
      expect(after.cleared).toBe(3)
      expect(page).toContain('Bring them back')
    })
  })

  describe('Scenario: the operator brings cleared mail back', () => {
    let s: Awaited<ReturnType<typeof aListWithFailures>>
    let report: UndeliveredReport

    beforeAll(async () => {
      s = await aListWithFailures()
      await s.world.post('/undelivered/clear', { confirm: 'clear' })
      await s.world.post('/undelivered/restore', { confirm: 'restore' })
      report = await undeliveredMail(s.world.db)
    })

    it('lists them again, as they were', () => {
      expect(report.total).toBe(2)
      expect(report.checkFirstTotal).toBe(1)
      expect(report.cleared).toBe(0)
    })

    it('puts the original error back', async () => {
      expect((await statusOf(s.world, s.plain[0]!)).error).toBe('provider said 503')
    })
  })

  // ───────────────────────────────────────────── guards

  describe('Scenario: a bulk request without its confirmation', () => {
    let s: Awaited<ReturnType<typeof aListWithFailures>>

    beforeAll(async () => {
      s = await aListWithFailures()
      await s.world.post('/undelivered/send-all-again', {})
      await s.world.post('/undelivered/clear', {})
    })

    it('neither sends nor clears anything', async () => {
      const r = await undeliveredMail(s.world.db)
      expect(r.total).toBe(2)
      expect(r.cleared).toBe(0)
    })
  })
})
