// STORY-024 — Thank a buyer when the store says so
// SPEC 17.1–17.13
//
// The store posts a purchase; Kōlea books the sale, ends the pitch, and a few
// minutes later sends one purchase mail with a one-click signup link. A refund
// takes back what it can. ⭐ Nothing here may subscribe a buyer to anything:
// the signup link (the-one-click-signup-link.spec.ts) is the only way in.
import { beforeAll, describe, expect, it } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { resolvePurchase, saveProduct } from '../../src/core/purchase-config.ts'
import { enroll } from '../../src/core/sequences.ts'
import { unsubscribeBroadcasts } from '../../src/core/consent.ts'
import {
  activities,
  type DevOutboxItem,
  messages,
  sales,
  sequenceOptouts,
  signupLinks,
} from '../../src/db/schema.ts'
import { aPerson, aSequence, enrollmentOf } from '../support/factories.ts'
import {
  BUYER,
  SIGNUP_SECRET,
  aTemplate,
  afterTheDelay,
  confirmVia,
  fallbackTemplate,
  mailsTo,
  postEvent,
  purchase,
  purchaseEventFor,
  purchaseMessages,
  refund,
  saleByOrder,
  setDelay,
  signupPathIn,
  storeKey,
  subscriberByEmail,
} from '../support/store-events.ts'
import { createWorld, type World } from '../support/world.ts'

const storeWorld = (over = {}) => createWorld({ SIGNUP_LINK_SECRET: SIGNUP_SECRET, ...over })

/** A queue that holds everything: messages stay `queued`, so "unsent" is a state a spec can reach. */
const heldQueue = { send: async () => {}, sendBatch: async () => {} } as unknown as Queue

describe('Feature: thanking a buyer when the store says so', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: a course buyer, from the event to the thank-you page', () => {
    const w = storeWorld()
    let first: { res: Response; json: Record<string, unknown> }
    let pendingBefore: string | undefined
    let mailsBeforeDelay: number
    let mail: DevOutboxItem
    let link: string | null
    let page: string
    let confirmed: Response
    let thanks: string
    let welcome: { id: number }

    beforeAll(async () => {
      welcome = await aSequence(w, { name: 'Course onboarding' })
      await fallbackTemplate(w)
      await aTemplate(w, {
        name: 'Course welcome',
        kind: 'course_or_workshop',
        subject: 'Welcome to {{offer_name}}',
        bodyMd: 'Start here: {{access_url}}\n\nJoin: {{signup_link}}',
        signupMode: 'sequence',
        signupSequenceId: welcome.id,
        landingTitle: 'Welcome aboard, {{first_name}}',
        landingBodyMd: '{{sequence_name}} starts today.',
      })
      await saveProduct(w.db, 'the-course', { kind: 'course_or_workshop' })
      const token = await storeKey(w)

      first = await postEvent(w, token, purchase())
      pendingBefore = (await subscriberByEmail(w))?.status
      await w.tick(new Date(Date.now() + 5 * 60_000))
      mailsBeforeDelay = (await mailsTo(w)).length
      await afterTheDelay(w)
      mail = (await mailsTo(w))[0]!
      link = signupPathIn(mail.text)
      page = await (await w.fetch(link!)).text()
      confirmed = await confirmVia(w, link!)
      thanks = await (await w.fetch(link!)).text()
    })

    it('answers 200', () => {
      expect(first.res.status).toBe(200)
    })

    it('says the mail is queued', () => {
      expect(first.json.status).toBe('queued')
    })

    it('books the sale under the row order number', async () => {
      expect((await saleByOrder(w, 'CHK-1'))?.status).toBe('paid')
    })

    it('⭐ puts the new buyer on file as pending, not on the list', () => {
      expect(pendingBefore).toBe('pending')
    })

    it('records where the buyer came from', async () => {
      expect((await subscriberByEmail(w))?.source).toBe('sale')
    })

    it('sends nothing before the delay is up', () => {
      expect(mailsBeforeDelay).toBe(0)
    })

    it('sends one mail after the delay', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })

    it('uses the template for the product kind', () => {
      expect(mail.subject).toBe('Welcome to The Course')
    })

    it('fills {{access_url}} from the event', () => {
      expect(mail.text).toContain('https://shop.example.com/the-course')
    })

    it('carries a signup link', () => {
      expect(link).not.toBeNull()
    })

    it('shows the masked address on the link page', () => {
      expect(page).toContain('b•••@example.com')
    })

    it('redirects after the confirming POST', () => {
      expect(confirmed.status).toBe(303)
    })

    it('makes the buyer active', async () => {
      expect((await subscriberByEmail(w))?.status).toBe('active')
    })

    it('marks the buyer confirmed', async () => {
      expect((await subscriberByEmail(w))?.confirmedAt).not.toBeNull()
    })

    it('enrolls them in the configured sequence', async () => {
      const buyer = (await subscriberByEmail(w))!
      expect((await enrollmentOf(w, buyer, welcome.id))?.status).toBe('active')
    })

    it("shows the template's thank-you title with their first name", () => {
      expect(thanks).toContain('Welcome aboard, Bea')
    })

    it('fills {{sequence_name}} on the thank-you page', () => {
      expect(thanks).toContain('Course onboarding starts today.')
    })
  })

  describe('Scenario: a product with no mail of its own gets the * template', () => {
    const w = storeWorld()
    let mail: DevOutboxItem

    beforeAll(async () => {
      await fallbackTemplate(w)
      await postEvent(w, await storeKey(w), purchase({ offer: 'field-guide', title: 'The Field Guide' }))
      await afterTheDelay(w)
      mail = (await mailsTo(w))[0]!
    })

    it('names the purchase in the subject', () => {
      expect(mail.subject).toBe('Thanks for The Field Guide')
    })
  })

  describe('Scenario: a buyer who is not on the list and one who left it both get the mail', () => {
    const w = storeWorld()

    beforeAll(async () => {
      await fallbackTemplate(w)
      const left = await aPerson(w, { email: 'left@example.com', name: 'Lee' })
      await unsubscribeBroadcasts(w.db, left.id)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      await postEvent(w, token, purchase({ order: 'CHK-2', email: 'left@example.com' }))
      await afterTheDelay(w)
    })

    it('reaches the buyer nobody had heard of', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })

    it('reaches the buyer who left the newsletter', async () => {
      expect((await mailsTo(w, 'left@example.com')).length).toBe(1)
    })

    it('⭐ leaves the one who left the newsletter unsubscribed', async () => {
      expect((await subscriberByEmail(w, 'left@example.com'))?.status).toBe('unsubscribed')
    })
  })

  describe('Scenario: a checkout with two products', () => {
    const w = storeWorld()
    let mail: DevOutboxItem

    beforeAll(async () => {
      await fallbackTemplate(w)
      await aTemplate(w, { name: 'Book', kind: 'book_or_bundle', subject: 'Book: {{offer_name}}' })
      await aTemplate(w, { name: 'Course', kind: 'course_or_workshop', subject: 'Course: {{offer_name}}' })
      await saveProduct(w.db, 'field-guide', { kind: 'book_or_bundle' })
      await saveProduct(w.db, 'the-course', { kind: 'course_or_workshop' })
      await postEvent(
        w,
        await storeKey(w),
        purchase({
          offer: 'field-guide',
          amount_cents: 13800,
          items: [
            { order: 'ROW-1', offer: 'field-guide', title: 'The Field Guide', amount_cents: 3900 },
            { order: 'ROW-2', offer: 'the-course', title: 'The Course', amount_cents: 9900 },
          ],
        }),
      )
      await afterTheDelay(w)
      mail = (await mailsTo(w))[0]!
    })

    it('sends one mail', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })

    it('uses the version for the highest-priced item', () => {
      expect(mail.subject).toBe('Course: The Course')
    })

    it('names the rest in {{other_items}}', () => {
      expect(mail.text).toContain('and The Field Guide')
    })

    it('books a sale for each row', async () => {
      expect((await w.db.select().from(sales).all()).length).toBe(2)
    })
  })

  describe('Scenario: two checkouts by one buyer, two minutes apart', () => {
    const w = storeWorld()

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(w, token, purchase({ order: 'CHK-A', created_at: new Date(Date.now() - 120_000).toISOString() }))
      await postEvent(w, token, purchase({ order: 'CHK-B', offer: 'field-guide', title: 'The Field Guide', amount_cents: 2900 }))
      await afterTheDelay(w)
    })

    it('sends one mail for both', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })

    it('names the second purchase in it', async () => {
      expect((await mailsTo(w))[0]!.text).toContain('and The Field Guide')
    })

    it('records the second checkout as folded into the first one', async () => {
      expect((await purchaseEventFor(w, 'CHK-B'))?.status).toBe('folded')
    })
  })

  describe('Scenario: the delay is a setting', () => {
    const w = storeWorld()
    let at21: number

    beforeAll(async () => {
      await fallbackTemplate(w)
      await setDelay(w, 30)
      await postEvent(w, await storeKey(w), purchase())
      await w.tick(new Date(Date.now() + 21 * 60_000))
      at21 = (await mailsTo(w)).length
      await w.tick(new Date(Date.now() + 31 * 60_000))
    })

    it('waits the configured minutes', () => {
      expect(at21).toBe(0)
    })

    it('sends once they are up', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })
  })

  describe('Scenario: a store reports the order late, so the delay is mostly spent', () => {
    const w = storeWorld()
    let at6: number

    beforeAll(async () => {
      await fallbackTemplate(w)
      await setDelay(w, 10)
      // Reported 8 minutes after the purchase: the note is due 2 minutes after
      // arrival, not 10 more.
      await postEvent(w, await storeKey(w), purchase({ created_at: new Date(Date.now() - 8 * 60_000).toISOString() }))
      await w.tick(new Date(Date.now() + 1 * 60_000))
      at6 = (await mailsTo(w)).length
      await w.tick(new Date(Date.now() + 3 * 60_000))
    })

    it('does not send before the delay counted from the purchase', () => {
      expect(at6).toBe(0)
    })

    it('sends once the delay from the purchase is up', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })
  })

  describe('Scenario: buying ends the pitch for what they bought', () => {
    const w = storeWorld()
    let pitch: { id: number }
    let other: { id: number }

    beforeAll(async () => {
      pitch = await aSequence(w, { name: 'Course pitch' })
      other = await aSequence(w, { name: 'Weekly tips' })
      const buyer = await aPerson(w, { email: BUYER })
      await enroll(w.db, pitch.id, buyer.id)
      await enroll(w.db, other.id, buyer.id)
      await fallbackTemplate(w, { stopSequenceIds: [pitch.id] })
      await postEvent(w, await storeKey(w), purchase())
    })

    it('cancels the enrollment in the listed sequence', async () => {
      expect((await enrollmentOf(w, (await subscriberByEmail(w))!, pitch.id))?.status).toBe('cancelled')
    })

    it('records the reason as purchase', async () => {
      const row = await w.db
        .select()
        .from(activities)
        .where(and(eq(activities.type, 'sequence_cancelled'), eq(activities.sequenceId, pitch.id)))
        .get()
      expect(row?.meta.reason).toBe('purchase')
    })

    it('⭐ writes no opt-out', async () => {
      expect((await w.db.select().from(sequenceOptouts).all()).length).toBe(0)
    })

    it('leaves every other sequence alone', async () => {
      expect((await enrollmentOf(w, (await subscriberByEmail(w))!, other.id))?.status).toBe('active')
    })
  })

  // ───────────────────────────────────────────── which mail, which sequence

  describe('Scenario: choosing the mail for a product', () => {
    const w = storeWorld()
    const picked: Record<string, string | undefined> = {}
    let none: number | null
    let inherited: number | null
    let fromKind: number | null
    let overridden: number | null

    beforeAll(async () => {
      const starSeq = await aSequence(w, { name: 'Star series' })
      const kindSeq = await aSequence(w, { name: 'Course series' })
      const productSeq = await aSequence(w, { name: 'Special series' })
      await fallbackTemplate(w, { name: 'Star', signupMode: 'sequence', signupSequenceId: starSeq.id })
      const special = await aTemplate(w, { name: 'Special', offerSlug: 'hand-picked' })
      await aTemplate(w, { name: 'By slug', offerSlug: 'sku-keyed' })
      await aTemplate(w, { name: 'Course kind', kind: 'course_or_workshop', signupMode: 'sequence', signupSequenceId: kindSeq.id })
      await aTemplate(w, { name: 'Book kind', kind: 'book_or_bundle', signupMode: 'inherit' })
      await aTemplate(w, { name: 'Premium kind', kind: 'premium', signupMode: 'none' })
      await aTemplate(w, { name: 'Cohort off', kind: 'cohort', isActive: false })
      await saveProduct(w.db, 'overridden', { kind: 'course_or_workshop', templateId: special })
      await saveProduct(w.db, 'sku-keyed', { kind: 'course_or_workshop' })
      await saveProduct(w.db, 'a-course', { kind: 'course_or_workshop' })
      await saveProduct(w.db, 'a-book', { kind: 'book_or_bundle' })
      await saveProduct(w.db, 'premium-yearly', { kind: 'premium' })
      await saveProduct(w.db, 'a-cohort', { kind: 'cohort' })
      await saveProduct(w.db, 'course-own-seq', {
        kind: 'course_or_workshop',
        signupMode: 'sequence',
        signupSequenceId: productSeq.id,
      })
      await saveProduct(w.db, 'course-no-seq', { kind: 'course_or_workshop', signupMode: 'none' })

      for (const slug of ['overridden', 'sku-keyed', 'a-course', 'a-cohort', 'unmapped']) {
        picked[slug] = (await resolvePurchase(w.db, [slug])).template?.name
      }
      none = (await resolvePurchase(w.db, ['premium-yearly'])).signupSequenceId
      inherited = (await resolvePurchase(w.db, ['a-book'])).signupSequenceId
      fromKind = (await resolvePurchase(w.db, ['a-course'])).signupSequenceId
      overridden = (await resolvePurchase(w.db, ['course-own-seq'])).signupSequenceId
      picked.noSeq = String((await resolvePurchase(w.db, ['course-no-seq'])).signupSequenceId)
      picked.starSeq = String(starSeq.id)
      picked.kindSeq = String(kindSeq.id)
      picked.productSeq = String(productSeq.id)
    })

    it("uses the product's own template first", () => {
      expect(picked.overridden).toBe('Special')
    })

    it('then a template keyed to the slug', () => {
      expect(picked['sku-keyed']).toBe('By slug')
    })

    it("then the template for the product's kind", () => {
      expect(picked['a-course']).toBe('Course kind')
    })

    it('falls back to * when its kind template is inactive', () => {
      expect(picked['a-cohort']).toBe('Star')
    })

    it('falls back to * for a product nobody mapped', () => {
      expect(picked.unmapped).toBe('Star')
    })

    it("takes the kind template's signup sequence", () => {
      expect(String(fromKind)).toBe(picked.kindSeq!)
    })

    it("takes the * template's sequence when the kind template inherits", () => {
      expect(String(inherited)).toBe(picked.starSeq!)
    })

    it('⭐ honours "no sequence" on a kind template over the * sequence', () => {
      expect(none).toBeNull()
    })

    it("lets a product choose its own sequence", () => {
      expect(String(overridden)).toBe(picked.productSeq!)
    })

    it('lets a product choose no sequence', () => {
      expect(picked.noSeq).toBe('null')
    })
  })

  // ───────────────────────────────────────────── refunds

  describe('Scenario: a refund before the mail goes', () => {
    const w = storeWorld()
    let answer: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      answer = (await postEvent(w, token, refund())).json
      await afterTheDelay(w)
    })

    it('answers refunded', () => {
      expect(answer.status).toBe('refunded')
    })

    it('marks the sale refunded', async () => {
      expect((await saleByOrder(w, 'CHK-1'))?.status).toBe('refunded')
    })

    it('sends no mail', async () => {
      expect((await mailsTo(w)).length).toBe(0)
    })

    it('records the purchase mail as cancelled', async () => {
      expect((await purchaseEventFor(w, 'CHK-1'))?.status).toBe('cancelled')
    })
  })

  describe('Scenario: a refund while the mail is queued but not yet sent', () => {
    const w = storeWorld({ SEND_QUEUE: heldQueue })

    beforeAll(async () => {
      await fallbackTemplate(w)
      await setDelay(w, 0)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      await postEvent(w, token, refund())
    })

    it('stops the queued message', async () => {
      expect((await purchaseMessages(w))[0]?.status).toBe('suppressed')
    })

    it('says why', async () => {
      expect((await purchaseMessages(w))[0]?.suppressedReason).toBe('refunded')
    })
  })

  describe('Scenario: a refund after the buyer used the signup link', () => {
    const w = storeWorld()
    let welcome: { id: number }

    beforeAll(async () => {
      welcome = await aSequence(w, { name: 'Welcome' })
      await fallbackTemplate(w, { signupMode: 'sequence', signupSequenceId: welcome.id })
      await setDelay(w, 0)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      await confirmVia(w, signupPathIn((await mailsTo(w))[0]!.text)!)
      await postEvent(w, token, refund())
    })

    it('revokes the link', async () => {
      expect((await w.db.select().from(signupLinks).get())?.revokedAt).not.toBeNull()
    })

    it('ends the enrollment the link started', async () => {
      expect((await enrollmentOf(w, (await subscriberByEmail(w))!, welcome.id))?.status).toBe('cancelled')
    })

    it('⭐ leaves them on the newsletter', async () => {
      expect((await subscriberByEmail(w))?.status).toBe('active')
    })
  })

  describe('Scenario: one row of two refunded before the mail goes', () => {
    const w = storeWorld()
    let mail: DevOutboxItem

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(
        w,
        token,
        purchase({
          items: [
            { order: 'ROW-1', offer: 'the-course', title: 'The Course', amount_cents: 9900 },
            { order: 'ROW-2', offer: 'field-guide', title: 'The Field Guide', amount_cents: 3900 },
          ],
        }),
      )
      await postEvent(w, token, refund({ items: [{ order: 'ROW-2', offer: 'field-guide' }] }))
      await afterTheDelay(w)
      mail = (await mailsTo(w))[0]!
    })

    it('marks that row refunded', async () => {
      expect((await saleByOrder(w, 'ROW-2'))?.status).toBe('refunded')
    })

    it('leaves the other row paid', async () => {
      expect((await saleByOrder(w, 'ROW-1'))?.status).toBe('paid')
    })

    it('still sends the mail', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })

    it('leaves the refunded row out of it', () => {
      expect(mail.text).not.toContain('The Field Guide')
    })

    it('keeps the signup link working', async () => {
      expect((await w.db.select().from(signupLinks).get())?.revokedAt).toBeNull()
    })
  })

  describe('Scenario: the row whose sequence the link started is refunded on its own', () => {
    const w = storeWorld()
    let welcome: { id: number }

    beforeAll(async () => {
      welcome = await aSequence(w, { name: 'Welcome' })
      await fallbackTemplate(w, { signupMode: 'sequence', signupSequenceId: welcome.id })
      await setDelay(w, 0)
      const token = await storeKey(w)
      await postEvent(
        w,
        token,
        purchase({
          items: [
            { order: 'ROW-1', offer: 'the-course', title: 'The Course', amount_cents: 9900 },
            { order: 'ROW-2', offer: 'field-guide', title: 'The Field Guide', amount_cents: 3900 },
          ],
        }),
      )
      await confirmVia(w, signupPathIn((await mailsTo(w))[0]!.text)!)
      await postEvent(w, token, refund({ items: [{ order: 'ROW-1', offer: 'the-course' }] }))
    })

    it('ends the enrollment the link started', async () => {
      expect((await enrollmentOf(w, (await subscriberByEmail(w))!, welcome.id))?.status).toBe('cancelled')
    })

    it('does not revoke the link while a row is still owned', async () => {
      expect((await w.db.select().from(signupLinks).get())?.revokedAt).toBeNull()
    })
  })

  describe('Scenario: two rows refunded by two separate events', () => {
    const w = storeWorld()
    let second: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(
        w,
        token,
        purchase({
          items: [
            { order: 'ROW-1', offer: 'the-course', title: 'The Course', amount_cents: 9900 },
            { order: 'ROW-2', offer: 'field-guide', title: 'The Field Guide', amount_cents: 3900 },
          ],
        }),
      )
      await postEvent(w, token, refund({ items: [{ order: 'ROW-1', offer: 'the-course' }] }))
      second = (await postEvent(w, token, refund({ items: [{ order: 'ROW-2', offer: 'field-guide' }] }))).json
    })

    it('applies the second refund rather than calling it a duplicate', () => {
      expect(second.status).toBe('refunded')
    })

    it('refunds the first row', async () => {
      expect((await saleByOrder(w, 'ROW-1'))?.status).toBe('refunded')
    })

    it('refunds the second row', async () => {
      expect((await saleByOrder(w, 'ROW-2'))?.status).toBe('refunded')
    })
  })

  describe('Scenario: the refund arrives before its purchase', () => {
    const w = storeWorld()
    let early: Record<string, unknown>
    let later: Record<string, unknown>
    let again: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      early = (await postEvent(w, token, refund())).json
      later = (await postEvent(w, token, purchase())).json
      again = (await postEvent(w, token, purchase())).json
      await afterTheDelay(w)
    })

    it('keeps the refund for later', () => {
      expect(early.status).toBe('skipped')
    })

    it('books the purchase as refunded', async () => {
      expect((await saleByOrder(w, 'CHK-1'))?.status).toBe('refunded')
    })

    it('sends nothing for it', () => {
      expect(later.status).toBe('skipped')
    })

    it('issues no signup link', async () => {
      expect((await w.db.select().from(signupLinks).all()).length).toBe(0)
    })

    it('calls the purchase posted again a duplicate', () => {
      expect(again.status).toBe('duplicate')
    })

    it('never mails the buyer', async () => {
      expect((await mailsTo(w)).length).toBe(0)
    })
  })

  // ───────────────────────────────────────────── sad paths

  describe('Scenario: the same purchase posted twice', () => {
    const w = storeWorld()
    let second: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      second = (await postEvent(w, token, purchase())).json
      await afterTheDelay(w)
    })

    it('answers duplicate', () => {
      expect(second.status).toBe('duplicate')
    })

    it('books one sale', async () => {
      expect((await w.db.select().from(sales).all()).length).toBe(1)
    })

    it('sends one mail', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })
  })

  describe('Scenario: no template matches and there is no * template', () => {
    const w = storeWorld()
    let answer: Record<string, unknown>

    beforeAll(async () => {
      answer = (await postEvent(w, await storeKey(w), purchase())).json
      await afterTheDelay(w)
    })

    it('answers skipped', () => {
      expect(answer.status).toBe('skipped')
    })

    it('says why', () => {
      expect(String(answer.reason)).toContain('no active * template')
    })

    it('still books the sale', async () => {
      expect((await saleByOrder(w, 'CHK-1'))?.status).toBe('paid')
    })

    it('sends nothing', async () => {
      expect((await purchaseMessages(w)).length).toBe(0)
    })
  })

  describe('Scenario: automatic sending is off on the template', () => {
    const w = storeWorld()
    let answer: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w, { autoSend: false })
      answer = (await postEvent(w, await storeKey(w), purchase())).json
      await afterTheDelay(w)
    })

    it('answers skipped', () => {
      expect(answer.status).toBe('skipped')
    })

    it('sends nothing', async () => {
      expect((await mailsTo(w)).length).toBe(0)
    })
  })

  describe('Scenario: automatic sending is off for the product', () => {
    const w = storeWorld()
    let answer: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      await saveProduct(w.db, 'the-course', { autoSend: false })
      answer = (await postEvent(w, await storeKey(w), purchase())).json
    })

    it('answers skipped, naming the product', () => {
      expect(String(answer.reason)).toContain('the-course')
    })
  })

  describe('Scenario: a manual order where the template does not send for manual orders', () => {
    const w = storeWorld()
    let off: Record<string, unknown>
    let paid: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w, { sendOnManual: false })
      const token = await storeKey(w)
      off = (await postEvent(w, token, purchase({ source: 'manual' }))).json
      paid = (await postEvent(w, token, purchase({ order: 'CHK-2', email: 'paid@example.com' }))).json
    })

    it('skips the manual order', () => {
      expect(off.status).toBe('skipped')
    })

    it('still sends for a paid one', () => {
      expect(paid.status).toBe('queued')
    })
  })

  describe('Scenario: an event older than the late window', () => {
    const w = storeWorld()
    let answer: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      answer = (
        await postEvent(w, await storeKey(w), purchase({ created_at: new Date(Date.now() - 30 * 3_600_000).toISOString() }))
      ).json
      await afterTheDelay(w)
    })

    it('answers recorded_late', () => {
      expect(answer.status).toBe('recorded_late')
    })

    it('still books the sale', async () => {
      expect((await saleByOrder(w, 'CHK-1'))?.status).toBe('paid')
    })

    it('sends nothing', async () => {
      expect((await mailsTo(w)).length).toBe(0)
    })
  })

  describe('Scenario: a row reported after its checkout was already thanked', () => {
    const w = storeWorld()
    let late: Record<string, unknown>

    beforeAll(async () => {
      await fallbackTemplate(w)
      const token = await storeKey(w)
      await postEvent(w, token, purchase())
      await afterTheDelay(w)
      late = (
        await postEvent(w, token, purchase({ order: 'CHK-1-ITEM', offer: 'field-guide', title: 'The Field Guide' }))
      ).json
      await afterTheDelay(w, 60)
    })

    it('books the late row', async () => {
      expect((await saleByOrder(w, 'CHK-1-ITEM'))?.status).toBe('paid')
    })

    it('answers skipped', () => {
      expect(late.status).toBe('skipped')
    })

    it('sends no second mail within a day', async () => {
      expect((await mailsTo(w)).length).toBe(1)
    })
  })

  describe('Scenario: keys that may not post purchases', () => {
    const w = storeWorld()
    const statuses: Record<string, number> = {}

    beforeAll(async () => {
      await fallbackTemplate(w)
      statuses.none = (await w.fetch('/api/purchases', { method: 'POST', body: JSON.stringify(purchase()) })).status
      statuses.wrong = (await postEvent(w, 'not-a-real-key', purchase())).res.status
      statuses.send = (await postEvent(w, await storeKey(w, 'send'), purchase())).res.status
      statuses.admin = (await postEvent(w, await storeKey(w, 'admin'), purchase())).res.status
    })

    it('refuses a request with no key', () => {
      expect(statuses.none).toBe(401)
    })

    it('refuses an unknown key', () => {
      expect(statuses.wrong).toBe(401)
    })

    it('refuses a send-scoped key', () => {
      expect(statuses.send).toBe(401)
    })

    it('accepts an admin key', () => {
      expect(statuses.admin).toBe(200)
    })
  })

  describe('Scenario: bodies that are not purchase events', () => {
    const w = storeWorld()
    const answers: Record<string, { res: Response; json: Record<string, unknown> }> = {}

    beforeAll(async () => {
      const token = await storeKey(w)
      answers.notJson = await postEvent(w, token, 'not json')
      answers.noEmail = await postEvent(w, token, purchase({ email: 'nope' }))
      answers.badDate = await postEvent(w, token, purchase({ created_at: 'yesterday-ish' }))
      answers.nothingBought = await postEvent(w, token, purchase({ offer: undefined }))
      answers.badSource = await postEvent(w, token, purchase({ source: 'paypal' }))
    })

    it('refuses a body that is not JSON with 422', () => {
      expect(answers.notJson!.res.status).toBe(422)
    })

    it('refuses a bad email with 422', () => {
      expect(answers.noEmail!.res.status).toBe(422)
    })

    it('names the field', () => {
      expect(String(answers.noEmail!.json.reason)).toContain('email')
    })

    it('refuses a created_at that is not a date', () => {
      expect(String(answers.badDate!.json.reason)).toContain('created_at')
    })

    it('refuses a purchase that names nothing bought', () => {
      expect(answers.nothingBought!.res.status).toBe(422)
    })

    it('refuses an unknown source', () => {
      expect(String(answers.badSource!.json.reason)).toContain('source')
    })

    it('books nothing for any of them', async () => {
      expect((await w.db.select().from(sales).all()).length).toBe(0)
    })
  })

  describe("Scenario: ⭐ a sale Kōlea's own Stripe webhook records", () => {
    const SECRET = 'whsec_spec'
    const w = storeWorld({ STRIPE_WEBHOOK_SECRET: SECRET })
    let res: Response

    beforeAll(async () => {
      await fallbackTemplate(w)
      await setDelay(w, 0)
      const body = JSON.stringify({
        id: 'evt_spec_1',
        type: 'charge.succeeded',
        created: Math.floor(Date.now() / 1000),
        data: {
          object: {
            id: 'ch_spec_1',
            object: 'charge',
            paid: true,
            status: 'succeeded',
            amount: 4900,
            amount_refunded: 0,
            refunded: false,
            currency: 'usd',
            description: 'The Course',
            created: Math.floor(Date.now() / 1000),
            customer: null,
            billing_details: { email: BUYER, name: 'Bea Buyer' },
            metadata: {},
          },
        },
      })
      const t = Math.floor(Date.now() / 1000)
      const key = await crypto.subtle.importKey(
        'raw',
        new TextEncoder().encode(SECRET),
        { name: 'HMAC', hash: 'SHA-256' },
        false,
        ['sign'],
      )
      const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`))
      const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')
      res = await w.fetch('/webhooks/stripe', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'stripe-signature': `t=${t},v1=${hex}` },
        body,
      })
      await afterTheDelay(w)
    })

    it('accepts the webhook', () => {
      expect(res.status).toBe(200)
    })

    it('has a sale to thank them for', async () => {
      expect((await saleByOrder(w, 'ch_spec_1'))?.status).toBe('paid')
    })

    it('sends no purchase mail by itself', async () => {
      expect((await w.db.select().from(messages).where(eq(messages.kind, 'transactional')).all()).length).toBe(0)
    })
  })

  describe('Scenario: ⭐ a purchase never subscribes an existing pending buyer', () => {
    const w = storeWorld()

    beforeAll(async () => {
      await fallbackTemplate(w)
      await aPerson(w, { email: BUYER, status: 'pending' })
      await setDelay(w, 0)
      await postEvent(w, await storeKey(w), purchase())
    })

    it('leaves them pending', async () => {
      expect((await subscriberByEmail(w))?.status).toBe('pending')
    })
  })
})
