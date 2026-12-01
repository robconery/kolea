// Booking subscription payments: one payment is one sale, and a renewal is
// revenue, not an email's win.
//
// SPEC 12.11–12.13. A subscription payment reaches us three ways — the
// `invoice.paid` webhook, the `charge.succeeded` webhook and the nightly
// reconcile — in any order. All three must land on ONE sale, keyed on the
// charge. On the pinned API version the invoice webhook does not say which
// charge paid it, and the charge does not say which invoice it paid, so each
// side asks Stripe; that is the path these scenarios exercise. A renewal
// (`billing_reason: subscription_cycle`) is booked and counts in revenue, but
// records no conversion and credits no campaign. The first payment after a
// click still converts, and so does a one-off purchase.
//
// ⚠️ The only fake is Stripe's HTTP API, swapped in on `globalThis.fetch` for
// api.stripe.com alone. The webhook route, its signature check, core and D1 are
// the production code, driven through `worker.fetch`.
import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { count } from 'drizzle-orm'
import { startBroadcast } from '../../src/core/broadcasts.ts'
import { createCampaign, recordTouch } from '../../src/core/campaigns.ts'
import { createKind, recordConversion } from '../../src/core/conversions.ts'
import { recordSale, revenueTotals } from '../../src/core/sales.ts'
import { syncStripe } from '../../src/core/stripe.ts'
import {
  type DoubledSale,
  findDoubledInvoiceSales,
  mergeSaleInto,
} from '../../src/core/stripe-invoices.ts'
import { conversions, events, messages, saleItems, sales } from '../../src/db/schema.ts'
import { aBroadcast, aPerson } from '../support/factories.ts'
import { createWorld, type World } from '../support/world.ts'

const WHSEC = 'whsec_test_renewals'
const BUYER = 'member@example.test'
const NOW = Math.floor(Date.now() / 1000)

// ───────────────────────────────────────────── the fake Stripe

interface Payment {
  invoice: string
  charge: string
  intent: string
  billingReason: string
  amount?: number
}

interface FakeStripe {
  calls: string[]
  restore(): void
}

/**
 * Answers api.stripe.com from a list of payments; everything else goes to the
 * real fetch. `failInvoices` makes invoice reads answer 500, the shape of a
 * Stripe outage.
 */
function fakeStripe(payments: Payment[], opts: { failInvoices?: boolean } = {}): FakeStripe {
  const real = globalThis.fetch
  const calls: string[] = []
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    if (url.host !== 'api.stripe.com') return real(input, init)
    calls.push(`${url.pathname}${url.search}`)

    const invoiceMatch = /^\/v1\/invoices\/([^/]+)$/.exec(url.pathname)
    if (invoiceMatch) {
      if (opts.failInvoices) return new Response('upstream trouble', { status: 500 })
      const p = payments.find((x) => x.invoice === invoiceMatch[1])
      if (!p) return new Response('no such invoice', { status: 404 })
      return Response.json(anInvoice(p, { withPayments: url.searchParams.getAll('expand[]').includes('payments') }))
    }
    if (url.pathname === '/v1/invoice_payments') {
      const intent = url.searchParams.get('payment[payment_intent]')
      const p = payments.find((x) => x.intent === intent)
      return Response.json({ has_more: false, data: p ? [{ id: `inpay_${p.invoice}`, invoice: anInvoice(p) }] : [] })
    }
    const intentMatch = /^\/v1\/payment_intents\/([^/]+)$/.exec(url.pathname)
    if (intentMatch) {
      const p = payments.find((x) => x.intent === intentMatch[1])
      return Response.json({ id: intentMatch[1], latest_charge: p?.charge ?? null })
    }
    if (url.pathname === '/v1/charges') {
      return Response.json({ has_more: false, data: payments.map((p) => aCharge(p)) })
    }
    return new Response('not faked', { status: 404 })
  }) as typeof fetch
  return { calls, restore: () => (globalThis.fetch = real) }
}

// ───────────────────────────────────────────── Stripe objects

/** An invoice as the webhook body carries it: no `payments` unless expanded. */
function anInvoice(p: Payment, opts: { withPayments?: boolean } = {}) {
  const amount = p.amount ?? 900
  return {
    id: p.invoice,
    object: 'invoice',
    customer: 'cus_member',
    customer_email: BUYER,
    amount_paid: amount,
    currency: 'usd',
    created: NOW,
    status: 'paid',
    billing_reason: p.billingReason,
    number: `NUM-${p.invoice}`,
    parent: { subscription_details: { subscription: 'sub_member' } },
    ...(opts.withPayments
      ? {
          payments: {
            has_more: false,
            data: [
              {
                id: `inpay_${p.invoice}`,
                status: 'paid',
                amount_paid: amount,
                payment: { type: 'payment_intent', payment_intent: p.intent },
              },
            ],
          },
        }
      : {}),
    lines: {
      has_more: false,
      data: [
        {
          id: `il_${p.invoice}`,
          description: 'Membership (monthly)',
          quantity: 1,
          amount,
          pricing: { price_details: { price: 'price_monthly', product: 'prod_membership' } },
          period: { start: NOW, end: NOW + 30 * 86_400 },
        },
      ],
    },
  }
}

function aCharge(p: Payment, refunded = false) {
  const amount = p.amount ?? 900
  return {
    id: p.charge,
    object: 'charge',
    amount,
    amount_refunded: refunded ? amount : 0,
    refunded,
    currency: 'usd',
    created: NOW,
    status: 'succeeded',
    paid: true,
    description: 'Subscription update',
    receipt_email: BUYER,
    customer: 'cus_member',
    payment_intent: p.intent,
    billing_details: { email: BUYER, name: null },
  }
}

/** A one-off purchase: a charge no invoice asked for. */
function aOneOffCharge(id: string, intent: string) {
  return { ...aCharge({ invoice: '', charge: id, intent, billingReason: '' }), amount: 4900, description: 'The Course' }
}

// ───────────────────────────────────────────── helpers

function renewalsWorld(): World {
  return createWorld({ STRIPE_SECRET_KEY: 'sk_test_fake', STRIPE_WEBHOOK_SECRET: WHSEC })
}

let eventCounter = 0

async function sign(body: string): Promise<string> {
  const t = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(WHSEC), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'])
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${t}.${body}`))
  const hex = [...new Uint8Array(mac)].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `t=${t},v1=${hex}`
}

async function webhook(w: World, type: string, object: Record<string, unknown>): Promise<Response> {
  const body = JSON.stringify({ id: `evt_renewals_${++eventCounter}`, type, created: NOW, data: { object } })
  return await w.fetch('/webhooks/stripe', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'stripe-signature': await sign(body) },
    body,
  })
}

async function saleCount(w: World): Promise<number> {
  return (await w.db.select({ n: count() }).from(sales).get())?.n ?? 0
}

async function conversionCount(w: World): Promise<number> {
  return (await w.db.select({ n: count() }).from(conversions).get())?.n ?? 0
}

async function onlySale(w: World) {
  return await w.db.select().from(sales).get()
}

async function anySaleKind(w: World): Promise<void> {
  await createKind(w.db, { slug: 'any_sale', label: 'Any sale', ruleType: 'any_sale', ruleValue: null, priority: 100 })
}

/**
 * The buyer got a broadcast and clicked a link in it an hour ago, and has a
 * touch on a campaign — so a sale that wrongly takes credit has some to take.
 */
async function clickedABroadcast(w: World): Promise<number> {
  const buyer = await aPerson(w, { email: BUYER })
  const campaignId = await createCampaign(w.db, 'Membership drive')
  await recordTouch(w.db, { subscriberId: buyer.id, campaignId, sourceKind: 'manual' })
  const broadcastId = await aBroadcast(w, { subject: 'Become a member' })
  await startBroadcast(w.env, w.db, broadcastId)
  const message = (await w.db.select().from(messages).get())!
  await w.db.insert(events).values({ messageId: message.id, type: 'click', occurredAt: new Date((NOW - 3600) * 1000) })
  return broadcastId
}

const RENEWAL: Payment = { invoice: 'in_renew_1', charge: 'ch_renew_1', intent: 'pi_renew_1', billingReason: 'subscription_cycle' }
const FIRST: Payment = { invoice: 'in_first_1', charge: 'ch_first_1', intent: 'pi_first_1', billingReason: 'subscription_create' }

// ───────────────────────────────────────────── the Feature

describe('Feature: booking subscription payments', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: a renewal’s invoice arrives before its charge', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let invoiceRes: Response
    let afterInvoice: number

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await anySaleKind(w)
      await clickedABroadcast(w)
      invoiceRes = await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
      afterInvoice = await saleCount(w)
      await webhook(w, 'charge.succeeded', aCharge(RENEWAL))
    })
    afterAll(() => stripe.restore())

    it('answers the invoice webhook 200', () => {
      expect(invoiceRes.status).toBe(200)
    })

    it('asks Stripe for the invoice’s payments', () => {
      expect(stripe.calls).toContain('/v1/invoices/in_renew_1?expand%5B%5D=payments')
    })

    it('books the invoice as one sale', () => {
      expect(afterInvoice).toBe(1)
    })

    it('⭐ still has one sale once the charge arrives', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('keys it on the charge', async () => {
      expect((await onlySale(w))?.externalId).toBe('ch_renew_1')
    })

    it('records which invoice it paid', async () => {
      expect((await onlySale(w))?.meta.invoice).toBe('in_renew_1')
    })

    it('⭐ records no conversion for the renewal, though the buyer clicked a broadcast', async () => {
      expect(await conversionCount(w)).toBe(0)
    })

    it('credits no campaign on the sale', async () => {
      expect((await onlySale(w))?.campaignId).toBeNull()
    })

    it('counts the renewal in revenue', async () => {
      expect((await revenueTotals(w.db))[0]?.cents).toBe(900)
    })
  })

  describe('Scenario: a renewal’s charge arrives before its invoice', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let chargeRes: Response
    let afterCharge: number
    let reasonAfterCharge: unknown
    let items: number

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await anySaleKind(w)
      await clickedABroadcast(w)
      chargeRes = await webhook(w, 'charge.succeeded', aCharge(RENEWAL))
      afterCharge = await saleCount(w)
      reasonAfterCharge = (await onlySale(w))?.meta.billingReason
      await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
      items = (await w.db.select({ n: count() }).from(saleItems).get())?.n ?? 0
    })
    afterAll(() => stripe.restore())

    it('answers the charge webhook 200', () => {
      expect(chargeRes.status).toBe(200)
    })

    it('finds the invoice through the charge’s payment intent', () => {
      expect(stripe.calls.some((c) => c.startsWith('/v1/invoice_payments?'))).toBe(true)
    })

    it('books the charge as one sale', () => {
      expect(afterCharge).toBe(1)
    })

    it('knows from the charge alone that it is a renewal', () => {
      expect(reasonAfterCharge).toBe('subscription_cycle')
    })

    it('⭐ still has one sale once the invoice arrives', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('attaches the invoice’s line items to that sale', () => {
      expect(items).toBe(1)
    })

    it('⭐ records no conversion for the renewal', async () => {
      expect(await conversionCount(w)).toBe(0)
    })
  })

  describe('Scenario: the nightly reconcile runs after the webhooks', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let duplicates: number

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await anySaleKind(w)
      await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
      await webhook(w, 'charge.succeeded', aCharge(RENEWAL))
      const summary = await syncStripe(w.env, w.db, { since: NOW - 60, until: NOW + 60, trigger: 'cron' })
      duplicates = summary.duplicates
    })
    afterAll(() => stripe.restore())

    it('⭐ leaves one sale', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('reports the charge as already booked', () => {
      expect(duplicates).toBe(1)
    })
  })

  describe('Scenario: the reconcile books a renewal the webhooks missed, then the invoice arrives', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let reasonFromCron: unknown

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await anySaleKind(w)
      await clickedABroadcast(w)
      await syncStripe(w.env, w.db, { since: NOW - 60, until: NOW + 60, trigger: 'cron' })
      reasonFromCron = (await onlySale(w))?.meta.billingReason
      await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
    })
    afterAll(() => stripe.restore())

    it('learns from Stripe that it is a renewal', () => {
      expect(reasonFromCron).toBe('subscription_cycle')
    })

    it('⭐ has one sale after the late invoice', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('credits no campaign', async () => {
      expect((await onlySale(w))?.campaignId).toBeNull()
    })

    it('records no conversion', async () => {
      expect(await conversionCount(w)).toBe(0)
    })
  })

  describe('Scenario: a reader clicks a broadcast and starts a subscription', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let broadcastId: number
    let conversion: typeof conversions.$inferSelect | undefined

    beforeAll(async () => {
      stripe = fakeStripe([FIRST])
      await anySaleKind(w)
      broadcastId = await clickedABroadcast(w)
      await webhook(w, 'invoice.paid', anInvoice(FIRST))
      await webhook(w, 'charge.succeeded', aCharge(FIRST))
      conversion = await w.db.select().from(conversions).get()
    })
    afterAll(() => stripe.restore())

    it('books one sale', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('⭐ records the first payment as a conversion', async () => {
      expect(await conversionCount(w)).toBe(1)
    })

    it('credits the broadcast they clicked', () => {
      expect(conversion?.sourceId).toBe(broadcastId)
    })

    it('credits the campaign they came from on the sale', async () => {
      expect((await onlySale(w))?.campaignId).not.toBeNull()
    })
  })

  describe('Scenario: a reader clicks a broadcast and buys something once', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe

    beforeAll(async () => {
      stripe = fakeStripe([])
      await anySaleKind(w)
      await clickedABroadcast(w)
      await webhook(w, 'charge.succeeded', aOneOffCharge('ch_once_1', 'pi_once_1'))
    })
    afterAll(() => stripe.restore())

    it('books the sale on the charge', async () => {
      expect((await onlySale(w))?.externalId).toBe('ch_once_1')
    })

    it('records the conversion as before', async () => {
      expect(await conversionCount(w)).toBe(1)
    })
  })

  describe('Scenario: a renewal is refunded', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await anySaleKind(w)
      await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
      await webhook(w, 'charge.refunded', aCharge(RENEWAL, true))
    })
    afterAll(() => stripe.restore())

    it('marks the renewal refunded', async () => {
      expect((await onlySale(w))?.status).toBe('refunded')
    })

    it('does not book the refund as a second sale', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('takes it out of revenue', async () => {
      expect((await revenueTotals(w.db))[0]?.cents).toBe(0)
    })
  })

  describe('Scenario: a renewal booked under its invoice before the fix is refunded', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL])
      await recordSale(w.db, {
        email: BUYER,
        amountCents: 900,
        externalId: 'in_renew_1',
        meta: { source: 'stripe:webhook', invoice: 'in_renew_1', keyedOn: 'invoice' },
      })
      await webhook(w, 'charge.refunded', aCharge(RENEWAL, true))
    })
    afterAll(() => stripe.restore())

    it('moves the old sale onto the charge', async () => {
      expect((await onlySale(w))?.externalId).toBe('ch_renew_1')
    })

    it('⭐ refunds that sale rather than booking another', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('applies the refund', async () => {
      expect((await onlySale(w))?.status).toBe('refunded')
    })
  })

  describe('Scenario: the operator cleans up a payment booked twice before the fix', () => {
    const w = renewalsWorld()
    let pairs: DoubledSale[]
    let chargeSaleId: number
    let movedConversionSale: number | null | undefined

    beforeAll(async () => {
      await anySaleKind(w)
      // The old shape: the invoice booked first with its line item and the
      // conversion; the charge then booked the same money again, bare.
      const inv = await recordSale(w.db, {
        email: BUYER,
        amountCents: 900,
        externalId: 'in_old_1',
        meta: { invoice: 'in_old_1', keyedOn: 'invoice' },
      })
      await w.db.insert(saleItems).values({
        saleId: inv.saleId!,
        stripeProductId: 'prod_membership',
        stripePriceId: 'price_monthly',
        description: 'Membership (monthly)',
        quantity: 1,
        amountCents: 900,
        createdAt: new Date(),
      })
      await recordConversion(w.db, inv.saleId!)
      const ch = await recordSale(w.db, { email: BUYER, amountCents: 900, externalId: 'ch_old_1' })
      chargeSaleId = ch.saleId!
      pairs = await findDoubledInvoiceSales(w.db)
      for (const pair of pairs) await mergeSaleInto(w.db, pair.invoiceSaleId, pair.chargeSaleId)
      movedConversionSale = (await w.db.select().from(conversions).get())?.saleId
    })

    it('finds the pair', () => {
      expect(pairs.length).toBe(1)
    })

    it('keeps the charge-keyed sale', async () => {
      expect((await onlySale(w))?.id).toBe(chargeSaleId)
    })

    it('leaves one sale', async () => {
      expect(await saleCount(w)).toBe(1)
    })

    it('moves the conversion onto the kept sale', () => {
      expect(movedConversionSale).toBe(chargeSaleId)
    })

    it('moves the line item onto the kept sale', async () => {
      const item = await w.db.select().from(saleItems).get()
      expect(item?.saleId).toBe(chargeSaleId)
    })
  })

  // ───────────────────────────────────────────── sad paths

  describe('Scenario: Stripe cannot be reached when the invoice arrives', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    let res: Response

    beforeAll(async () => {
      stripe = fakeStripe([RENEWAL], { failInvoices: true })
      res = await webhook(w, 'invoice.paid', anInvoice(RENEWAL))
    })
    afterAll(() => stripe.restore())

    it('answers 500 so Stripe redelivers', () => {
      expect(res.status).toBe(500)
    })

    it('⭐ books nothing under the invoice id', async () => {
      expect(await saleCount(w)).toBe(0)
    })
  })

  describe('Scenario: a manual invoice is paid after a click', () => {
    const w = renewalsWorld()
    let stripe: FakeStripe
    const MANUAL: Payment = { invoice: 'in_manual_1', charge: 'ch_manual_1', intent: 'pi_manual_1', billingReason: 'manual' }

    beforeAll(async () => {
      stripe = fakeStripe([MANUAL])
      await anySaleKind(w)
      await clickedABroadcast(w)
      await webhook(w, 'invoice.paid', anInvoice(MANUAL))
    })
    afterAll(() => stripe.restore())

    it('still converts, as a person chose to pay it', async () => {
      expect(await conversionCount(w)).toBe(1)
    })
  })
})

