// Switching a sequence on or off and deleting it from the Sequences list.
//
// Rules: delete is refused for a live sequence and for one a form, purchase
// mail or another sequence still starts, by the server whatever the page sent;
// switching from the list returns to the list.
import { beforeAll, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { forms, sequenceSteps, sequences } from '../../src/db/schema.ts'
import { createWorld } from '../support/world.ts'

async function seq(w: Awaited<ReturnType<typeof createWorld>>, slug: string, isActive: boolean) {
  const [s] = await w.db
    .insert(sequences)
    .values({ slug, name: slug, trigger: 'manual', isActive, createdAt: new Date() })
    .returning()
  await w.db.insert(sequenceSteps).values({ sequenceId: s!.id, position: 1, subject: 'Hello', bodyMd: 'Hi there', delayDays: 0 })
  return s!
}

describe('Feature: managing sequences from the list', () => {
  describe('Scenario: deleting a sequence that is off and unused', () => {
    let w: Awaited<ReturnType<typeof createWorld>>
    let id: number
    beforeAll(async () => {
      w = await createWorld()
      id = (await seq(w, 'old-one', false)).id
      await w.post(`/sequences/${id}/delete`, {})
    })
    it('removes it', async () => {
      expect(await w.db.select().from(sequences).where(eq(sequences.id, id)).get()).toBeUndefined()
    })
  })

  describe('Scenario: deleting a live sequence', () => {
    let w: Awaited<ReturnType<typeof createWorld>>
    let id: number
    let res: Response
    beforeAll(async () => {
      w = await createWorld()
      id = (await seq(w, 'live-one', true)).id
      res = await w.post(`/sequences/${id}/delete`, {})
    })
    it('keeps it', async () => {
      expect(await w.db.select().from(sequences).where(eq(sequences.id, id)).get()).toBeDefined()
    })
    it('says to switch it off first', () => {
      expect(decodeURIComponent(res.headers.get('location') ?? '')).toContain('Switch it off first')
    })
  })

  describe('Scenario: deleting a sequence a form still starts', () => {
    let w: Awaited<ReturnType<typeof createWorld>>
    let id: number
    let res: Response
    beforeAll(async () => {
      w = await createWorld()
      id = (await seq(w, 'form-one', false)).id
      await w.db.insert(forms).values({ slug: 'freebie', name: 'Freebie', sequenceId: id, createdAt: new Date() })
      res = await w.post(`/sequences/${id}/delete`, {})
    })
    it('keeps it', async () => {
      expect(await w.db.select().from(sequences).where(eq(sequences.id, id)).get()).toBeDefined()
    })
    it('names what uses it', () => {
      expect(decodeURIComponent(res.headers.get('location') ?? '')).toContain('form "Freebie"')
    })
  })

  describe('Scenario: switching on from the list', () => {
    let w: Awaited<ReturnType<typeof createWorld>>
    let id: number
    let res: Response
    beforeAll(async () => {
      w = await createWorld()
      id = (await seq(w, 'to-switch', false)).id
      res = await w.post(`/sequences/${id}/toggle`, { back: 'list' })
    })
    it('turns it on', async () => {
      expect((await w.db.select().from(sequences).where(eq(sequences.id, id)).get())?.isActive).toBe(true)
    })
    it('returns to the list', () => {
      expect(res.headers.get('location')?.startsWith('/sequences?')).toBe(true)
    })
  })
})
