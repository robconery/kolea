// STORY-025 — One click from a purchase mail onto the list
// SPEC 17.14–17.18
//
// ⭐ The signup link is the only way a buyer goes from "on file" to "on the
// list", so the rules here are consent rules: GET changes nothing (scanners
// fetch every link), the link signs up the buyer it was sent to and nobody
// else, it works once, and it never overrides a bounce, a complaint or a
// suppression.
import { beforeAll, describe, expect, it } from 'bun:test'
import { and, eq } from 'drizzle-orm'
import { suppressAddress, unsubscribeBroadcasts } from '../../src/core/consent.ts'
import { enroll } from '../../src/core/sequences.ts'
import { activities, sequenceEnrollments, signupLinks, subscribers } from '../../src/db/schema.ts'
import { aPerson, aSequence, enrollmentOf, makeDue } from '../support/factories.ts'
import {
  BUYER,
  SIGNUP_SECRET,
  confirmVia,
  fallbackTemplate,
  mailsTo,
  nonceIn,
  postEvent,
  purchase,
  setDelay,
  signupPathIn,
  storeKey,
  subscriberByEmail,
} from '../support/store-events.ts'
import { type World, createWorld } from '../support/world.ts'

interface Bought {
  w: World
  link: string
  sequenceId: number | null
}

/**
 * A world where `BUYER` just bought something and has their purchase mail.
 * The delay is 0 so the mail is there at once; `sequence` decides what the
 * link starts.
 */
async function bought(opts: { sequence?: boolean; activeSequence?: boolean; secret?: boolean } = {}): Promise<Bought> {
  const w = createWorld(opts.secret === false ? {} : { SIGNUP_LINK_SECRET: SIGNUP_SECRET })
  const seq = opts.sequence === false ? null : await aSequence(w, { name: 'Welcome series', active: opts.activeSequence !== false })
  await fallbackTemplate(w, seq ? { signupMode: 'sequence', signupSequenceId: seq.id } : {})
  await setDelay(w, 0)
  await postEvent(w, await storeKey(w), purchase())
  const mail = (await mailsTo(w))[0]
  return { w, link: signupPathIn(mail?.text ?? '') ?? '', sequenceId: seq?.id ?? null }
}

async function activityCount(w: World, type: 'promoted' | 'resubscribed' | 'sequence_enrolled'): Promise<number> {
  const buyer = await subscriberByEmail(w)
  return (
    await w.db
      .select()
      .from(activities)
      .where(and(eq(activities.subscriberId, buyer!.id), eq(activities.type, type)))
      .all()
  ).length
}

describe('Feature: one click from a purchase mail onto the list', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: ⭐ opening the link changes nothing', () => {
    let b: Bought
    let get: Response
    let head: Response

    beforeAll(async () => {
      b = await bought()
      get = await b.w.fetch(b.link)
      head = await b.w.fetch(b.link, { method: 'HEAD' })
    })

    it('shows the page', () => {
      expect(get.status).toBe(200)
    })

    it('answers a HEAD', () => {
      expect(head.status).toBe(200)
    })

    it('leaves the buyer pending', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('pending')
    })

    it('enrolls nobody', async () => {
      expect((await b.w.db.select().from(sequenceEnrollments).all()).length).toBe(0)
    })

    it('leaves the link unused', async () => {
      expect((await b.w.db.select().from(signupLinks).get())?.usedAt).toBeNull()
    })

    it('keeps the page out of caches', () => {
      expect(get.headers.get('cache-control')).toBe('no-store')
    })
  })

  describe('Scenario: the page offers one button', () => {
    let html: string

    beforeAll(async () => {
      const b = await bought()
      html = await (await b.w.fetch(b.link)).text()
    })

    it('says "Yes, sign me up"', () => {
      expect(html).toContain('Yes, sign me up')
    })

    it('posts back to the same link', () => {
      expect(html).toMatch(/<form id="signup-form" method="post" action="\/j\/\d+\.[A-Za-z0-9_-]{32}"/)
    })
  })

  describe('Scenario: clicking it twice', () => {
    let b: Bought
    let second: Response
    let thanks: string

    beforeAll(async () => {
      b = await bought()
      await confirmVia(b.w, b.link)
      second = await confirmVia(b.w, b.link)
      thanks = await (await b.w.fetch(b.link)).text()
    })

    it('sends the second click to the thank-you', () => {
      expect(second.status).toBe(303)
    })

    it('shows the thank-you again', () => {
      expect(thanks).toContain('data-signup-done')
    })

    it('promotes them once', async () => {
      expect(await activityCount(b.w, 'promoted')).toBe(1)
    })

    it('enrolls them once', async () => {
      expect(await activityCount(b.w, 'sequence_enrolled')).toBe(1)
    })
  })

  describe('Scenario: ⭐ a forwarded link', () => {
    let b: Bought
    let page: string

    beforeAll(async () => {
      b = await bought()
      // Somebody else already on the list opens the buyer's forwarded mail.
      await aPerson(b.w, { email: 'friend@example.com' })
      page = await (await b.w.fetch(b.link)).text()
      await b.w.post(b.link, { nonce: nonceIn(page) })
    })

    it('names the buyer, not whoever opened it', () => {
      expect(page).toContain('b•••@example.com')
    })

    it('signs up the buyer', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('active')
    })

    it('creates nobody else', async () => {
      expect((await b.w.db.select().from(subscribers).all()).length).toBe(2)
    })
  })

  describe('Scenario: a buyer who had unsubscribed clicks it', () => {
    let w: World

    beforeAll(async () => {
      w = createWorld({ SIGNUP_LINK_SECRET: SIGNUP_SECRET })
      const left = await aPerson(w, { email: BUYER, name: 'Bea' })
      await unsubscribeBroadcasts(w.db, left.id)
      await fallbackTemplate(w)
      await setDelay(w, 0)
      await postEvent(w, await storeKey(w), purchase())
      await confirmVia(w, signupPathIn((await mailsTo(w))[0]!.text)!)
    })

    it('is back on the newsletter', async () => {
      expect((await subscriberByEmail(w))?.status).toBe('active')
    })

    it('records it as a resubscribe', async () => {
      expect(await activityCount(w, 'resubscribed')).toBe(1)
    })
  })

  describe('Scenario: no sequence is configured', () => {
    let b: Bought

    beforeAll(async () => {
      b = await bought({ sequence: false })
      await confirmVia(b.w, b.link)
    })

    it('subscribes them', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('active')
    })

    it('enrolls them in nothing', async () => {
      expect((await b.w.db.select().from(sequenceEnrollments).all()).length).toBe(0)
    })

    it('shows the default thank-you', async () => {
      expect(await (await b.w.fetch(b.link)).text()).toContain("You&#39;re in, Bea")
    })
  })

  describe('Scenario: ⭐ joining fires no subscribe-triggered series', () => {
    let b: Bought
    let welcome: { id: number }

    beforeAll(async () => {
      b = await bought({ sequence: false })
      welcome = await aSequence(b.w, { name: 'Welcome to the list', trigger: 'subscribe' })
      await confirmVia(b.w, b.link)
    })

    it('leaves them out of it', async () => {
      expect(await enrollmentOf(b.w, (await subscriberByEmail(b.w))!, welcome.id)).toBeNull()
    })
  })

  // ───────────────────────────────────────────── sad paths

  describe('Scenario: ⭐ a bounced, a complained and a suppressed address click it', () => {
    const outcomes: Record<string, { html: string; status: string | undefined }> = {}

    beforeAll(async () => {
      for (const reason of ['hard_bounce', 'complaint', 'manual'] as const) {
        const b = await bought()
        await suppressAddress(b.w.db, BUYER, reason)
        const res = await confirmVia(b.w, b.link)
        outcomes[reason] = { html: await res.text(), status: (await subscriberByEmail(b.w))?.status }
      }
    })

    it('leaves a bounced address as it was', () => {
      expect(outcomes.hard_bounce!.status).toBe('pending')
    })

    it('leaves a complained address as it was', () => {
      expect(outcomes.complaint!.status).toBe('pending')
    })

    it('leaves a suppressed address as it was', () => {
      expect(outcomes.manual!.status).toBe('pending')
    })

    it('asks them to reply', () => {
      expect(outcomes.hard_bounce!.html).toContain('Reply to the email')
    })
  })

  describe('Scenario: they are already in the sequence', () => {
    let b: Bought
    let before: number | undefined

    beforeAll(async () => {
      b = await bought()
      const buyer = (await subscriberByEmail(b.w))!
      await enroll(b.w.db, b.sequenceId!, buyer.id)
      before = (await enrollmentOf(b.w, buyer, b.sequenceId!))?.id
      await confirmVia(b.w, b.link)
    })

    it('keeps the enrollment they had', async () => {
      expect((await enrollmentOf(b.w, (await subscriberByEmail(b.w))!, b.sequenceId!))?.id).toBe(before!)
    })

    it('does not credit the link with it', async () => {
      expect((await b.w.db.select().from(signupLinks).get())?.enrollmentId).toBeNull()
    })
  })

  describe('Scenario: they already finished the sequence', () => {
    let b: Bought

    beforeAll(async () => {
      b = await bought()
      const buyer = (await subscriberByEmail(b.w))!
      await enroll(b.w.db, b.sequenceId!, buyer.id)
      await makeDue(b.w, buyer, b.sequenceId!)
      await b.w.tick()
      await confirmVia(b.w, b.link)
    })

    it('does not run it again', async () => {
      expect((await enrollmentOf(b.w, (await subscriberByEmail(b.w))!, b.sequenceId!))?.status).toBe('completed')
    })
  })

  describe('Scenario: the sequence is paused', () => {
    let b: Bought

    beforeAll(async () => {
      b = await bought({ activeSequence: false })
      await confirmVia(b.w, b.link)
    })

    it('subscribes them without enrolling them', async () => {
      expect((await b.w.db.select().from(sequenceEnrollments).all()).length).toBe(0)
    })
  })

  describe('Scenario: a tampered token', () => {
    let b: Bought
    let get: Response
    let post: Response

    beforeAll(async () => {
      b = await bought()
      const tampered = `${b.link.slice(0, -1)}${b.link.endsWith('A') ? 'B' : 'A'}`
      get = await b.w.fetch(tampered)
      post = await b.w.post(tampered, { nonce: 'x' })
    })

    it('answers 404 to a GET', () => {
      expect(get.status).toBe(404)
    })

    it('answers 404 to a POST', () => {
      expect(post.status).toBe(404)
    })

    it('says so politely', async () => {
      expect(await get.text()).toContain("This link isn&#39;t active")
    })

    it('changes nothing', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('pending')
    })
  })

  describe('Scenario: a token for a link that never existed', () => {
    let res: Response

    beforeAll(async () => {
      const w = createWorld({ SIGNUP_LINK_SECRET: SIGNUP_SECRET })
      res = await w.fetch(`/j/999.${'A'.repeat(32)}`)
    })

    it('answers 404', () => {
      expect(res.status).toBe(404)
    })
  })

  describe('Scenario: a POST without the page it came from', () => {
    let b: Bought
    let res: Response

    beforeAll(async () => {
      b = await bought()
      res = await b.w.post(b.link, { nonce: `${Date.now()}.forged` })
    })

    it('shows the button again', async () => {
      expect(await res.text()).toContain('Press the button to confirm.')
    })

    it('changes nothing', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('pending')
    })
  })

  describe('Scenario: a POST from another site', () => {
    let b: Bought
    let res: Response

    beforeAll(async () => {
      b = await bought()
      const page = await (await b.w.fetch(b.link)).text()
      res = await b.w.fetch(b.link, {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded', origin: 'https://evil.example.org' },
        body: new URLSearchParams({ nonce: nonceIn(page) }),
      })
    })

    it('is refused', () => {
      expect(res.status).toBe(403)
    })

    it('changes nothing', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('pending')
    })
  })

  describe('Scenario: a browser that sends Origin: null from the page itself', () => {
    let b: Bought

    beforeAll(async () => {
      b = await bought()
      const page = await (await b.w.fetch(b.link)).text()
      await b.w.fetch(b.link, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          origin: 'null',
          'sec-fetch-site': 'same-origin',
        },
        body: new URLSearchParams({ nonce: nonceIn(page) }),
      })
    })

    it('is judged on Sec-Fetch-Site, and signs them up', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('active')
    })
  })

  describe('Scenario: a refunded order', () => {
    let b: Bought
    let res: Response

    beforeAll(async () => {
      b = await bought()
      await postEvent(b.w, await storeKey(b.w), {
        event: 'refund',
        order: 'CHK-1',
        email: BUYER,
        source: 'thrivecart',
        created_at: new Date().toISOString(),
      })
      res = await confirmVia(b.w, b.link)
    })

    it('turns the link away', () => {
      expect(res.status).toBe(404)
    })

    it('changes nothing', async () => {
      expect((await subscriberByEmail(b.w))?.status).toBe('pending')
    })
  })

  describe('Scenario: no SIGNUP_LINK_SECRET is set', () => {
    let b: Bought
    let mailText: string

    beforeAll(async () => {
      b = await bought({ secret: false })
      mailText = (await mailsTo(b.w))[0]!.text
    })

    it('still sends the purchase mail', async () => {
      expect((await mailsTo(b.w)).length).toBe(1)
    })

    it('leaves the link out of it', () => {
      expect(signupPathIn(mailText)).toBeNull()
    })

    it('issues no link', async () => {
      expect((await b.w.db.select().from(signupLinks).all()).length).toBe(0)
    })
  })
})
