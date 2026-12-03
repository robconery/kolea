// Reading the funnel — the "Funnel health" card under Buzz on the dashboard.
//
// Buzz says how many people came. This card says what happened next, in the
// same window: which lead magnets bring people in, whether they open the file
// they asked for, whether the sequence behind each form is live and read, and
// how many of those leads have bought. Problems worth fixing first are named
// in plain words at the top.
import { beforeAll, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { attachFile, countDownload, grantDownload } from '../../src/core/downloads.ts'
import { createForm } from '../../src/core/forms.ts'
import { funnelReport, type FunnelReport } from '../../src/core/funnel.ts'
import { setSequenceActive } from '../../src/core/sequences.ts'
import { downloadGrants, sales, subscribers } from '../../src/db/schema.ts'
import { aSequence } from '../support/factories.ts'
import { createWorld, type World } from '../support/world.ts'

async function signUp(w: World, slug: string, email: string) {
  await w.post(`/f/${slug}`, { email })
  return (await w.db.select().from(subscribers).where(eq(subscribers.email, email)).get())!
}

describe('Feature: reading the funnel on the dashboard', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: two people take a lead magnet and one of them buys', () => {
    let report: FunnelReport
    let page: string

    beforeAll(async () => {
      const w = createWorld()
      const series = (await aSequence(w, { name: 'Toolkit series', steps: [{ subject: 'One' }, { subject: 'Two', delayDays: 2 }] })).id
      const formId = await createForm(w.db, { name: 'Toolkit', slug: 'toolkit', sequenceId: series, doubleOptIn: false })
      await attachFile(w.db, formId, { key: `f${formId}/x.pdf`, filename: 'toolkit.pdf', contentType: 'application/pdf', bytes: 10 })

      const ana = await signUp(w, 'toolkit', 'ana@example.test')
      const ben = await signUp(w, 'toolkit', 'ben@example.test')
      for (const p of [ana, ben]) await grantDownload(w.db, formId, p.id)
      const grant = await w.db.select().from(downloadGrants).where(eq(downloadGrants.subscriberId, ana.id)).get()
      await countDownload(w.db, grant!.id)

      const later = new Date(Date.now() + 60_000)
      await w.db.insert(sales).values({
        subscriberId: ana.id,
        amountCents: 4900,
        externalId: 'ch_funnel',
        occurredAt: later,
        createdAt: later,
      } as typeof sales.$inferInsert)

      report = await funnelReport(w.db, { days: 30, visitors: 40, now: Date.now() + 120_000 })
      page = await (await w.fetch('/')).text()
    })

    it('counts both as new subscribers', () => {
      expect(report.totals.newPeople).toBe(2)
    })

    it('divides new subscribers by site visitors', () => {
      expect(report.totals.visitorRate).toBe(2 / 40)
    })

    it('shows the form with its signups, new people and the sequence it starts', () => {
      const f = report.forms.find((x) => x.name === 'Toolkit')!
      expect(f.signups).toBe(2)
      expect(f.newPeople).toBe(2)
      expect(f.sequence?.name).toBe('Toolkit series')
      expect(f.sequence?.activeNow).toBe(2)
    })

    it('says how many opened the file they asked for', () => {
      const f = report.forms.find((x) => x.name === 'Toolkit')!
      expect(f.file).toEqual({ has: true, handed: 2, opened: 1 })
    })

    it('counts the lead who paid after signing up', () => {
      expect(report.totals).toMatchObject({ leads: 2, buyers: 1 })
    })

    it('marks the form as working', () => {
      expect(report.forms.find((x) => x.name === 'Toolkit')!.health).toBe('working')
    })

    it('lists the sequence with the people in it now', () => {
      const s = report.sequences.find((x) => x.name === 'Toolkit series')!
      expect(s.activeNow).toBe(2)
      expect(s.joined).toBe(2)
      expect(s.fedBy).toEqual(['Toolkit'])
    })

    it('draws the card under Buzz on the dashboard', () => {
      expect(page).toContain('Funnel health')
      expect(page.indexOf('Funnel health')).toBeGreaterThan(page.indexOf('Buzz'))
      expect(page).toContain('Lead magnets')
      expect(page).toContain('>Toolkit</a>')
    })
  })

  // ───────────────────────────────────────────── leaks

  describe('Scenario: a form starts a sequence that is switched off', () => {
    let report: FunnelReport
    let page: string

    beforeAll(async () => {
      const w = createWorld()
      const series = (await aSequence(w, { name: 'Cohort series' })).id
      await createForm(w.db, { name: 'Cohort interest', slug: 'cohort', sequenceId: series, doubleOptIn: false })
      await signUp(w, 'cohort', 'cy@example.test')
      await setSequenceActive(w.db, series, false)
      report = await funnelReport(w.db, { days: 30, visitors: 0 })
      page = await (await w.fetch('/')).text()
    })

    it('marks the form as having its follow-up off', () => {
      expect(report.forms[0]!.health).toBe('follow-up-off')
    })

    it('names the leak in plain words', () => {
      expect(report.leaks).toContain(
        'Cohort interest starts Cohort series, which is switched off. New signups get no follow-up.',
      )
    })

    it('names the people stuck in the paused sequence', () => {
      expect(report.leaks).toContain('Cohort series is switched off with 1 person waiting for the next mail.')
    })

    it('does not count people in a paused sequence as being nurtured', () => {
      expect(report.totals.inSequence).toBe(0)
    })

    it('shows the leaks on the dashboard', () => {
      expect(page).toContain('Leaks.')
      expect(page).toContain('Follow-up off')
    })
  })

  // ───────────────────────────────────────────── empty

  describe('Scenario: a brand new list', () => {
    let report: FunnelReport

    beforeAll(async () => {
      report = await funnelReport(createWorld().db, { days: 7, visitors: 0 })
    })

    it('has nothing to divide and says so with no rates', () => {
      expect(report.totals.newPeople).toBe(0)
      expect(report.totals.visitorRate).toBeNull()
      expect(report.forms).toEqual([])
      expect(report.leaks).toEqual([])
    })
  })
})
