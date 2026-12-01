import { and, eq, inArray, sql } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import {
  activities,
  conversions,
  messages,
  saleItems,
  sales,
  storeCheckouts,
  stripeEvents,
  subscribers,
} from '../db/schema.ts'
import type { Env } from '../types.ts'
import {
  type StripeCharge,
  StripeError,
  type StripeInvoice,
  type StripeList,
  type StripePaymentIntent,
  idOf,
  stripeGet,
  subscriptionOf,
} from './stripe-client.ts'

/**
 * Invoices and the charges that pay them — one payment, one sale.
 *
 * ⭐ The invariant: a sale for Stripe money is keyed on the **charge id**, so the
 * `invoice.paid` webhook, the `charge.succeeded` webhook and the nightly
 * reconcile all land on the same row whatever order they arrive in. On the
 * pinned API version neither side names the other on its webhook payload:
 * `invoice.payments` is only returned when asked for with `expand[]=payments`,
 * and `charge.invoice` no longer exists. So each side asks Stripe for the other,
 * and this file is the one place that knows how.
 *
 * The second job is telling a renewal from a purchase. Stripe stamps every
 * invoice with a `billing_reason`; only the charge side has to go looking for it.
 */

/**
 * A subscription renewing on its own: money, not a decision anybody made.
 *
 * Only `subscription_cycle`. `subscription_create` is the first payment, and the
 * click before it is exactly what a conversion measures. `manual` is an invoice
 * the operator raised and sent by hand, and `subscription_update` is the buyer
 * changing plan; both are a person acting, so both still convert as before.
 */
export function isRenewal(billingReason: string | null | undefined): boolean {
  return billingReason === 'subscription_cycle'
}

/** Whether a stored sale is an automatic renewal, read off what ingest wrote on it. */
export function isRenewalSale(meta: Record<string, unknown> | null | undefined): boolean {
  return isRenewal(typeof meta?.billingReason === 'string' ? meta.billingReason : null)
}

/**
 * What a sale records about the invoice behind it. The same keys from every path,
 * so a row booked by the charge first reads exactly like one booked by the invoice.
 */
export function invoiceMeta(invoice: StripeInvoice): Record<string, unknown> {
  const subscription = subscriptionOf(invoice)
  return {
    invoice: invoice.id,
    invoiceNumber: invoice.number ?? null,
    billingReason: invoice.billing_reason ?? null,
    ...(subscription ? { subscription } : {}),
  }
}

/**
 * The charge behind a payment intent. Throws on a Stripe error: the callers that
 * can live without an answer catch it themselves, and the ones that cannot (an
 * invoice about to be keyed) must not quietly fall back to a second key.
 */
export async function latestChargeOf(env: Env, paymentIntentId: string): Promise<string | null> {
  const intent = await stripeGet<StripePaymentIntent>(
    env,
    `/payment_intents/${encodeURIComponent(paymentIntentId)}`,
    {},
  )
  return idOf(intent.latest_charge)
}

/**
 * The invoice with its payments on it.
 *
 * The webhook body on this API version leaves `payments` out — it is an
 * includable field — so an invoice that arrived without it is fetched again with
 * `expand[]=payments`. One round trip per paid invoice, and it is the whole fix
 * for renewals being booked twice.
 */
export async function invoiceWithPayments(env: Env, invoice: StripeInvoice): Promise<StripeInvoice> {
  if (invoice.payments) return invoice
  const full = await stripeGet<StripeInvoice>(env, `/invoices/${encodeURIComponent(invoice.id)}`, {
    expand: ['payments'],
  })
  // Keep the webhook's own fields where the fetch is thinner (a stub in a test,
  // a field Stripe moved); only `payments` is what we came for.
  return { ...invoice, payments: full.payments ?? { data: [], has_more: false } }
}

/**
 * The charge that paid an invoice, or null when nothing was charged (paid out of
 * band, or from the customer's credit balance). Needs `payments` on the invoice —
 * see `invoiceWithPayments`.
 */
export async function chargeForInvoice(env: Env, invoice: StripeInvoice): Promise<string | null> {
  for (const payment of invoice.payments?.data ?? []) {
    if (payment.status !== 'paid') continue

    const direct = idOf(payment.payment?.charge)
    if (direct) return direct

    const intentId = idOf(payment.payment?.payment_intent)
    const chargeId = intentId ? await latestChargeOf(env, intentId) : null
    if (chargeId) return chargeId
  }
  return null
}

/**
 * The invoice a charge paid, or null for a charge no invoice asked for (a one-off
 * Checkout, a Payment Link in payment mode).
 *
 * `charge.invoice` is gone on this API version, so the link is found from the
 * other end: the invoice payment that names this charge's payment intent. A
 * Stripe error is thrown; whether to carry on without the answer is the caller's
 * call, because the webhook can ask for a redelivery and the reconcile cannot.
 */
export async function invoiceForCharge(env: Env, charge: StripeCharge): Promise<StripeInvoice | null> {
  // Older API versions still put the id on the charge. Cheaper when it is there.
  if (charge.invoice) {
    return await stripeGet<StripeInvoice>(env, `/invoices/${encodeURIComponent(charge.invoice)}`, {})
  }
  if (!charge.payment_intent) return null

  const list = await stripeGet<StripeList<{ invoice: string | StripeInvoice | null }>>(
    env,
    '/invoice_payments',
    {
      'payment[type]': 'payment_intent',
      'payment[payment_intent]': charge.payment_intent,
      limit: 1,
      expand: ['data.invoice'],
    },
  )
  const linked = list.data[0]?.invoice
  if (!linked) return null
  if (typeof linked !== 'string') return linked
  return await stripeGet<StripeInvoice>(env, `/invoices/${encodeURIComponent(linked)}`, {})
}

/**
 * Whether a failed Stripe call means "this key may not ask that" rather than
 * "try again later". A 4xx will fail identically on every retry, so retrying it
 * forever would stop the money being booked at all.
 */
export function isPermanentStripeError(err: unknown): boolean {
  return err instanceof StripeError && err.status >= 400 && err.status < 500 && err.status !== 429
}

/**
 * Bring a sale keyed on an invoice id onto its charge id.
 *
 * An invoice that could not name its charge used to be booked under `in_…`, and
 * the charge for the same money under `ch_…` — two sales, two conversions. Any
 * path that learns both ids calls this before booking, so it finds the row
 * already where it expects it:
 *
 *  - only the invoice-keyed sale exists → it is re-keyed onto the charge;
 *  - both exist → the charge-keyed one is kept. Line items and the conversion
 *    move across if only the invoice one had them, everything else that pointed
 *    at the invoice sale is repointed, and the invoice sale is deleted with its
 *    own conversion and its own purchase activity.
 *
 * Returns what it did, for the event note.
 */
export async function foldInvoiceSale(
  db: Db,
  invoiceId: string,
  chargeId: string,
): Promise<'none' | 'rekeyed' | 'merged'> {
  if (!invoiceId || !chargeId || invoiceId === chargeId) return 'none'

  const byInvoice = await db.select().from(sales).where(eq(sales.externalId, invoiceId)).get()
  if (!byInvoice) return 'none'

  const byCharge = await db.select().from(sales).where(eq(sales.externalId, chargeId)).get()
  if (!byCharge) {
    await db
      .update(sales)
      .set({ externalId: chargeId, meta: { ...byInvoice.meta, invoice: invoiceId, keyedOn: 'charge' } })
      .where(eq(sales.id, byInvoice.id))
    return 'rekeyed'
  }

  await mergeSaleInto(db, byInvoice.id, byCharge.id)
  // The kept row learns what only the invoice knew (number, billing reason,
  // subscription). Its own keys win: they were written from the charge.
  await db
    .update(sales)
    .set({ meta: { ...byInvoice.meta, ...byCharge.meta, invoice: invoiceId, keyedOn: 'charge' } })
    .where(eq(sales.id, byCharge.id))
  return 'merged'
}

/**
 * Fold one sale into another and delete it. The shared half of `foldInvoiceSale`,
 * exported so an operator cleaning up old doubled pairs runs the same steps the
 * live path does instead of hand-written SQL.
 */
export async function mergeSaleInto(db: Db, dropId: number, keepId: number): Promise<void> {
  if (dropId === keepId) return

  // Line items: the unique (sale, price) index makes a move of an item the kept
  // sale already has a conflict, so copy what is missing, then let the delete's
  // cascade take the rest.
  const keepHasItems = await db
    .select({ id: saleItems.id })
    .from(saleItems)
    .where(eq(saleItems.saleId, keepId))
    .get()
  if (!keepHasItems) {
    await db.update(saleItems).set({ saleId: keepId }).where(eq(saleItems.saleId, dropId))
  }

  // One conversion per sale. The kept sale's own wins; if it has none, the
  // dropped one's moves across rather than being lost.
  const keepConv = await db
    .select({ id: conversions.id })
    .from(conversions)
    .where(eq(conversions.saleId, keepId))
    .get()
  if (keepConv) {
    await db.delete(conversions).where(eq(conversions.saleId, dropId))
  } else {
    await db.update(conversions).set({ saleId: keepId }).where(eq(conversions.saleId, dropId))
  }

  // Everything else that names the sale points at the survivor, so a thank-you
  // mail or a store checkout still finds its order.
  await db.update(messages).set({ saleId: keepId }).where(eq(messages.saleId, dropId))
  await db.update(stripeEvents).set({ saleId: keepId }).where(eq(stripeEvents.saleId, dropId))
  await db.update(storeCheckouts).set({ saleId: keepId }).where(eq(storeCheckouts.saleId, dropId))

  // The dropped sale's own "purchased"/"refunded" lines would count the money
  // twice on the timeline. Keyed by sale id at write time (`core/sales.ts`).
  await db
    .delete(activities)
    .where(inArray(activities.dedupeKey, [`purchased:${dropId}`, `refunded:${dropId}`]))

  await db.delete(sales).where(eq(sales.id, dropId))
}

export interface DoubledSale {
  subscriberId: number
  email: string
  amountCents: number
  currency: string
  /** The `in_…`-keyed sale: the one to drop. */
  invoiceSaleId: number
  invoiceId: string
  /** The `ch_…`-keyed sale: the one to keep. */
  chargeSaleId: number
  chargeId: string
  /** How the pair was matched — `invoice` is certain, `time` is a near-certain guess. */
  matchedBy: 'invoice' | 'time'
}

/**
 * Find sales booked twice by the old invoice path: one keyed `in_…`, one keyed
 * `ch_…`, same person, same amount and currency, and either the same invoice on
 * the charge sale's meta or booked within `withinMinutes` of each other.
 *
 * Six hours by default, not minutes: the invoice sale is dated when the invoice
 * was created and the charge sale when it was charged, and Stripe charges a
 * renewal invoice about an hour after creating it (longer after a retry). The
 * next month's renewal for the same amount is weeks away, so the slack is safe.
 *
 * Read-only. Feed each pair to `mergeSaleInto(db, invoiceSaleId, chargeSaleId)`.
 */
export async function findDoubledInvoiceSales(db: Db, withinMinutes = 360): Promise<DoubledSale[]> {
  const windowMs = withinMinutes * 60_000
  const invoiceSales = await db
    .select({
      id: sales.id,
      subscriberId: sales.subscriberId,
      amountCents: sales.amountCents,
      currency: sales.currency,
      externalId: sales.externalId,
      occurredAt: sales.occurredAt,
    })
    .from(sales)
    .where(sql`${sales.externalId} like 'in\\_%' escape '\\'`)
    .all()
  if (!invoiceSales.length) return []

  const chargeSales = await db
    .select({
      id: sales.id,
      subscriberId: sales.subscriberId,
      amountCents: sales.amountCents,
      currency: sales.currency,
      externalId: sales.externalId,
      occurredAt: sales.occurredAt,
      meta: sales.meta,
      email: subscribers.email,
    })
    .from(sales)
    .innerJoin(subscribers, eq(subscribers.id, sales.subscriberId))
    .where(
      and(
        sql`${sales.externalId} like 'ch\\_%' escape '\\'`,
        inArray(sales.subscriberId, [...new Set(invoiceSales.map((s) => s.subscriberId))]),
      ),
    )
    .all()

  const pairs: DoubledSale[] = []
  const used = new Set<number>()
  for (const i of invoiceSales) {
    const candidates = chargeSales.filter(
      (c) =>
        !used.has(c.id) &&
        c.subscriberId === i.subscriberId &&
        c.amountCents === i.amountCents &&
        c.currency === i.currency,
    )
    const byInvoice = candidates.find((c) => c.meta?.invoice === i.externalId)
    const byTime = byInvoice
      ? null
      : candidates
          .filter((c) => Math.abs(c.occurredAt.getTime() - i.occurredAt.getTime()) <= windowMs)
          .sort(
            (a, b) =>
              Math.abs(a.occurredAt.getTime() - i.occurredAt.getTime()) -
              Math.abs(b.occurredAt.getTime() - i.occurredAt.getTime()),
          )[0]
    const match = byInvoice ?? byTime
    if (!match) continue
    used.add(match.id)
    pairs.push({
      subscriberId: i.subscriberId,
      email: match.email,
      amountCents: i.amountCents,
      currency: i.currency,
      invoiceSaleId: i.id,
      invoiceId: i.externalId!,
      chargeSaleId: match.id,
      chargeId: match.externalId!,
      matchedBy: byInvoice ? 'invoice' : 'time',
    })
  }
  return pairs
}
