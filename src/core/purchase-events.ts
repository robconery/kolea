import { and, asc, desc, eq, gt, inArray, isNull, lt, lte, ne } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import {
  type PurchaseEventItem,
  messages,
  purchaseEvents,
  saleItems,
  sales,
  signupLinks,
} from '../db/schema.ts'
import type { Env } from '../types.ts'
import { recordConversion } from './conversions.ts'
import { isValidEmail, normalizeEmail } from './ids.ts'
import { getPurchaseMailSettings, normalizeOfferSlug, resolvePurchase } from './purchase-config.ts'
import { sendPurchaseMail } from './purchase-mail.ts'
import { recordSale } from './sales.ts'
import { exitSequence } from './sequences.ts'
import { issueSignupLink } from './signup-links.ts'

/**
 * ⭐ Purchase and refund events from the store (`POST /api/purchases`).
 *
 * The store is where the checkout happened; Kōlea is told afterwards and does
 * the mail side. A purchase books one sale per basket row (so conversions and
 * revenue count each product once), ends the "buy this" series for what they
 * now own, and, a few minutes later and behind the store's own receipt, sends
 * ONE purchase note for the checkout with its one-click signup link. A refund
 * undoes what can be undone, row by row, and never touches the newsletter.
 *
 * What this never does: subscribe anybody to marketing. A new buyer is on file
 * as `pending` (`upsertBuyer` in `core/sales.ts`); the signup link is the only
 * way from there to the list, and it is their click.
 *
 * Kōlea's own Stripe webhook and nightly sync go through `recordSale` and stop
 * there. They never reach this module, so a site that posts events here and
 * also runs checkout through Kōlea's Stripe gets one note, not two.
 *
 * ## One note per buyer, not per row
 *
 * The note is built when it is due, not when the event arrives
 * (`sendScheduledPurchaseMail`). Until then it is only a schedule on the
 * event row, which is what makes three things simple:
 *
 *  - a second checkout by the same buyer inside the delay **folds** in: its
 *    schedule is lined up with the first, and the sweep claims both at once;
 *  - a row refunded before the send simply drops out of the note;
 *  - the winner (the highest-priced live row, first seen on a tie) decides
 *    the template, the signup sequence and `{{offer_name}}`, and every other
 *    row is named in `{{other_items}}`.
 */

export const PURCHASE_SOURCES = ['stripe', 'thrivecart', 'manual'] as const
export type PurchaseSource = (typeof PURCHASE_SOURCES)[number]

export interface PurchaseEvent {
  event: 'purchase' | 'refund'
  /** The checkout key. */
  order: string
  email: string
  name: string | null
  /** The top item's offer slug; empty on a refund that did not name one. */
  offer: string
  /**
   * A purchase: every row, the top offer's first, then as the store sorted
   * them. A refund: only the refunded rows, and empty means the whole checkout.
   */
  items: PurchaseEventItem[]
  title: string | null
  /** The checkout total. */
  amountCents: number | null
  currency: string | null
  source: PurchaseSource
  createdAt: Date
  accessUrl: string | null
}

export type ParseResult = { ok: true; event: PurchaseEvent } | { ok: false; reason: string }

const MAX_TEXT = 200
const MAX_ITEMS = 50

function str(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

function cents(v: unknown): number | null | false {
  if (v === undefined || v === null) return null
  return Number.isSafeInteger(v) && (v as number) >= 0 ? (v as number) : false
}

/**
 * Validate a request body. Every refusal names the field, because the reader
 * is somebody wiring a store up at a terminal, and "invalid" helps nobody.
 */
export function parsePurchaseEvent(body: unknown): ParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { ok: false, reason: 'the body must be a JSON object' }
  }
  const b = body as Record<string, unknown>

  if (b.event !== 'purchase' && b.event !== 'refund') {
    return { ok: false, reason: '`event` must be "purchase" or "refund"' }
  }
  const order = str(b.order)
  if (!order || order.length > MAX_TEXT) {
    return { ok: false, reason: "`order` is required: the store's checkout key" }
  }

  const email = normalizeEmail(str(b.email) ?? '')
  if (!isValidEmail(email)) return { ok: false, reason: '`email` must be an email address' }

  if (!(PURCHASE_SOURCES as readonly unknown[]).includes(b.source)) {
    return { ok: false, reason: `\`source\` must be one of: ${PURCHASE_SOURCES.join(', ')}` }
  }

  const createdRaw = str(b.created_at)
  const createdAt = createdRaw ? new Date(createdRaw) : null
  if (!createdAt || Number.isNaN(createdAt.getTime())) {
    return { ok: false, reason: '`created_at` must be an ISO 8601 date' }
  }

  const amountCents = cents(b.amount_cents)
  if (amountCents === false) {
    return { ok: false, reason: '`amount_cents` must be a whole number of cents, 0 or more' }
  }

  const currency = str(b.currency)
  if (currency && !/^[a-zA-Z]{3}$/.test(currency)) {
    return { ok: false, reason: '`currency` must be a three-letter code' }
  }

  const accessUrl = str(b.access_url)
  if (accessUrl && !/^https?:\/\/\S+$/i.test(accessUrl)) {
    return { ok: false, reason: '`access_url` must be an http(s) URL' }
  }

  const title = str(b.title)?.slice(0, MAX_TEXT) ?? null
  const offerTop = str(b.offer) ? normalizeOfferSlug(str(b.offer)!) : ''
  if (str(b.offer) && !offerTop) return { ok: false, reason: '`offer` must be an offer slug' }

  // ── the basket
  if (b.items !== undefined && !Array.isArray(b.items)) {
    return { ok: false, reason: '`items` must be an array' }
  }
  const rawItems = (b.items as unknown[] | undefined) ?? []
  if (rawItems.length > MAX_ITEMS) return { ok: false, reason: `\`items\` may hold at most ${MAX_ITEMS} rows` }

  const items: PurchaseEventItem[] = []
  for (const [i, raw] of rawItems.entries()) {
    // A bare string is an offer slug: the shape a simple store sends.
    const r = (typeof raw === 'string' ? { offer: raw } : raw) as Record<string, unknown> | null
    if (!r || typeof r !== 'object') return { ok: false, reason: `\`items[${i}]\` must be an object` }
    const offer = normalizeOfferSlug(str(r.offer) ?? '')
    if (!offer) return { ok: false, reason: `\`items[${i}].offer\` is required` }
    const amount = cents(r.amount_cents)
    if (amount === false) return { ok: false, reason: `\`items[${i}].amount_cents\` must be whole cents, 0 or more` }
    const rowOrder = str(r.order)
    if (rowOrder && rowOrder.length > MAX_TEXT) return { ok: false, reason: `\`items[${i}].order\` is too long` }
    items.push({
      // A row without its own order number gets one derived from the checkout,
      // stable across retries, so each row is still one sale.
      order: rowOrder ?? (rawItems.length === 1 ? order : `${order}:${offer}`),
      offer,
      title: str(r.title)?.slice(0, MAX_TEXT) ?? (offer === offerTop ? title : null),
      amountCents: amount ?? (rawItems.length === 1 ? amountCents : null),
    })
  }
  if (new Set(items.map((i) => i.order)).size !== items.length) {
    return { ok: false, reason: 'two `items` share an `order`; each row needs its own' }
  }

  if (b.event === 'purchase') {
    if (items.length === 0) {
      if (!offerTop) return { ok: false, reason: '`offer` or `items` is required: what was bought' }
      items.push({ order, offer: offerTop, title, amountCents })
    }
    // The top offer leads, so a tie on price goes to it.
    const top = items.findIndex((i) => i.offer === offerTop)
    if (top > 0) items.unshift(...items.splice(top, 1))
  }

  return {
    ok: true,
    event: {
      event: b.event,
      order,
      email,
      name: str(b.name)?.slice(0, MAX_TEXT) ?? null,
      offer: offerTop || items[0]?.offer || '',
      items,
      title,
      amountCents,
      currency: currency ? currency.toLowerCase() : null,
      source: b.source as PurchaseSource,
      createdAt,
      accessUrl,
    },
  }
}

export type EventOutcome = {
  status: 'queued' | 'duplicate' | 'refunded' | 'skipped' | 'recorded_late'
  reason?: string
  saleIds?: number[]
  /** When the purchase note goes, for `queued`. */
  mailDueAt?: Date
}

/** The idempotency key. See `purchase_events.dedupe_key`. */
export function dedupeKeyFor(ev: PurchaseEvent): string {
  if (ev.event === 'purchase') return `purchase:${ev.order}`
  const rows = ev.items.map((i) => i.order).sort()
  return `refund:${ev.order}:${rows.length ? rows.join(',') : '*'}`
}

/**
 * How long a `received` row may sit before a retry may take it over. A row
 * stays `received` only while it is being processed, or because the Worker
 * died mid-way; past this it is the second.
 */
const STALE_RECEIVED_MS = 2 * 60 * 1000

/**
 * Apply one event. Idempotent: the second delivery is a `duplicate` with no
 * side effects. Throws only for what a retry could fix (the database
 * refusing), and hands the row back so the retry is processed.
 */
export async function applyPurchaseEvent(
  env: Env,
  db: Db,
  ev: PurchaseEvent,
  now: Date = new Date(),
): Promise<EventOutcome> {
  const eventId = await claimEvent(db, ev, now)
  if (eventId === null) return { status: 'duplicate' }

  try {
    return ev.event === 'purchase'
      ? await onPurchase(env, db, ev, eventId, now)
      : await onRefund(db, ev, eventId)
  } catch (err) {
    // Best effort: if this write fails too, the stale `received` row is taken
    // over by a retry after STALE_RECEIVED_MS. Every step above is itself
    // idempotent (sales on their external id, lines on "has none yet").
    try {
      await db.delete(purchaseEvents).where(eq(purchaseEvents.id, eventId))
    } catch {
      /* the takeover covers it */
    }
    throw err
  }
}

/** The event's row, inserted or taken over. Null means it is somebody else's. */
async function claimEvent(db: Db, ev: PurchaseEvent, now: Date): Promise<number | null> {
  const dedupeKey = dedupeKeyFor(ev)
  const inserted = await db
    .insert(purchaseEvents)
    .values({
      orderId: ev.order,
      dedupeKey,
      event: ev.event,
      source: ev.source,
      email: ev.email,
      offerSlug: ev.offer,
      items: ev.items,
      accessUrl: ev.accessUrl,
      status: 'received',
      occurredAt: ev.createdAt,
      receivedAt: now,
    })
    .onConflictDoNothing()
    .returning({ id: purchaseEvents.id })
  if (inserted[0]) return inserted[0].id

  // Already here. Ours only if it was abandoned half-way, and then only for
  // whichever retry wins this conditional update.
  const taken = await db
    .update(purchaseEvents)
    .set({ receivedAt: now })
    .where(
      and(
        eq(purchaseEvents.dedupeKey, dedupeKey),
        eq(purchaseEvents.status, 'received'),
        lt(purchaseEvents.receivedAt, new Date(now.getTime() - STALE_RECEIVED_MS)),
      ),
    )
    .returning({ id: purchaseEvents.id })
  return taken[0]?.id ?? null
}

async function settle(
  db: Db,
  eventId: number,
  set: Partial<typeof purchaseEvents.$inferInsert>,
): Promise<void> {
  await db.update(purchaseEvents).set(set).where(eq(purchaseEvents.id, eventId))
}

// ───────────────────────────────────────────────── purchase

async function onPurchase(
  env: Env,
  db: Db,
  ev: PurchaseEvent,
  eventId: number,
  now: Date,
): Promise<EventOutcome> {
  // A refund can overtake its purchase on the wire. Whatever rows it named
  // (all of them, when it named none) are booked as refunded.
  const refunds = await db
    .select({ items: purchaseEvents.items })
    .from(purchaseEvents)
    .where(and(eq(purchaseEvents.orderId, ev.order), eq(purchaseEvents.event, 'refund')))
    .all()
  const refundAll = refunds.some((r) => r.items.length === 0)
  const refundedRows = new Set(refunds.flatMap((r) => r.items.map((i) => i.order)))
  const refundedOffers = new Set(refunds.flatMap((r) => r.items.map((i) => i.offer)))

  // `access_url` describes the top item, so it rides on that item's sale.
  const saleIds: number[] = []
  let subscriberId: number | null = null
  for (const [i, item] of ev.items.entries()) {
    const refunded = refundAll || refundedRows.has(item.order) || refundedOffers.has(item.offer)
    const sale = await recordSale(db, {
      email: ev.email,
      name: ev.name,
      amountCents: item.amountCents ?? 0,
      currency: ev.currency ?? undefined,
      product: item.title ?? item.offer,
      externalId: item.order,
      status: refunded ? 'refunded' : 'paid',
      occurredAt: ev.createdAt,
      meta: {
        source: `purchase-event:${ev.source}`,
        checkout: ev.order,
        offer: item.offer,
        ...(i === 0 && ev.accessUrl ? { accessUrl: ev.accessUrl } : {}),
      },
    })
    if (!sale.saleId || !sale.subscriberId) {
      // Parsing already refused a bad address, so this is the database saying no.
      throw new Error(`could not record the sale for ${item.order}: ${sale.status}`)
    }
    subscriberId = sale.subscriberId
    saleIds.push(sale.saleId)
    await attachLine(db, sale.saleId, item)
    // Once per row, on the row's own sale: a retry finds the sale and skips.
    if (sale.status === 'recorded') await recordConversion(db, sale.saleId)
  }
  await settle(db, eventId, { saleId: saleIds[0] ?? null, saleIds })

  const live = await liveRows(db, saleIds)
  if (live.length === 0 || subscriberId === null) {
    const reason = 'The refund for this checkout arrived first, so nothing was sent.'
    await settle(db, eventId, { status: 'cancelled', reason })
    return { status: 'skipped', reason, saleIds }
  }

  const winner = pickWinner(live)
  const resolved = await resolvePurchase(db, [winner.offer])

  // They own it now: stop selling it to them. An exit, not an opt-out — the
  // buyer did not ask to leave, so no `sequence_optouts` row (the rule
  // `endSequenceFor` in `core/sales.ts` follows). Applied even when no note
  // goes: owning the product is the reason, not being thanked for it.
  for (const sequenceId of resolved.stopSequenceIds) {
    await exitSequence(db, subscriberId, sequenceId, 'purchase', { order: ev.order, offer: winner.offer })
  }

  const settings = await getPurchaseMailSettings(db)
  if (now.getTime() - ev.createdAt.getTime() > settings.maxAgeHours * 3_600_000) {
    const reason = `Older than ${settings.maxAgeHours} hours when it arrived: the sale is recorded, no mail is sent.`
    await settle(db, eventId, { status: 'late', reason })
    return { status: 'recorded_late', reason, saleIds }
  }

  const skip = async (reason: string): Promise<EventOutcome> => {
    await settle(db, eventId, { status: 'skipped', reason })
    return { status: 'skipped', reason, saleIds }
  }
  const refusal = refusalFor(resolved, winner.offer, ev.source)
  if (refusal) return await skip(refusal)

  // A row the store reports after the checkout's mail already went (it arrives
  // as its own event, keyed by its own row number) is booked, and nothing more:
  // a second thank-you within a day reads as a mistake, not as gratitude.
  if (await recentlyThanked(db, ev.email, eventId, now)) {
    return await skip(
      `A purchase mail went to this buyer in the last ${NOTE_COOLDOWN_HOURS} hours, so no second one was sent.`,
    )
  }

  // Counted from the purchase, not from arrival: a store that holds an order
  // back a while before reporting it has already spent part of the delay, and
  // the note should still land a few minutes after the receipt, not that much
  // later again. Never in the past, so a late arrival still gets the fold window.
  const mailDueAt = new Date(
    Math.max(now.getTime(), ev.createdAt.getTime() + settings.delayMinutes * 60_000),
  )
  // ⭐ The fold. Any note still waiting for this buyer waits for this one too,
  // so the sweep finds them due together and sends one mail for all of it.
  await db
    .update(purchaseEvents)
    .set({ mailDueAt })
    .where(
      and(
        eq(purchaseEvents.email, ev.email),
        eq(purchaseEvents.event, 'purchase'),
        eq(purchaseEvents.status, 'scheduled'),
      ),
    )
  await settle(db, eventId, { status: 'scheduled', mailDueAt })
  if (settings.delayMinutes === 0) await sendScheduledPurchaseMail(env, db, eventId)
  return { status: 'queued', saleIds, mailDueAt }
}

/** How long after one purchase mail a buyer gets no second one. */
export const NOTE_COOLDOWN_HOURS = 24

/** Did a purchase mail for this buyer get queued in the cooldown window? */
async function recentlyThanked(db: Db, email: string, eventId: number, now: Date): Promise<boolean> {
  const row = await db
    .select({ id: purchaseEvents.id })
    .from(purchaseEvents)
    .innerJoin(messages, eq(messages.id, purchaseEvents.messageId))
    .where(
      and(
        eq(purchaseEvents.email, email),
        eq(purchaseEvents.event, 'purchase'),
        ne(purchaseEvents.id, eventId),
        inArray(purchaseEvents.status, ['queued', 'folded']),
        ne(messages.status, 'suppressed'),
        gt(messages.createdAt, new Date(now.getTime() - NOTE_COOLDOWN_HOURS * 3_600_000)),
      ),
    )
    .get()
  return Boolean(row)
}

/** Why the resolved config sends nothing, or null when it sends. */
function refusalFor(
  resolved: Awaited<ReturnType<typeof resolvePurchase>>,
  offer: string,
  source: PurchaseSource,
): string | null {
  if (!resolved.template) {
    return `No active purchase template matches "${offer}", and there is no active * template.`
  }
  if (!resolved.autoSend) {
    return resolved.product && !resolved.product.autoSend
      ? `Automatic sending is off for "${resolved.product.offerSlug}".`
      : `Automatic sending is off on the template "${resolved.template.name}".`
  }
  if (source === 'manual' && !resolved.sendOnManual) {
    return `The template "${resolved.template.name}" does not send for manual orders.`
  }
  return null
}

/**
 * The row as a sale line keyed by offer slug, so `templateForSale` reads an
 * event's sale exactly as it reads a Stripe one. Skipped when the sale already
 * has a line: a retry, or an order Kōlea's own Stripe already itemised.
 */
async function attachLine(db: Db, saleId: number, item: PurchaseEventItem): Promise<void> {
  const existing = await db
    .select({ id: saleItems.id })
    .from(saleItems)
    .where(eq(saleItems.saleId, saleId))
    .get()
  if (existing) return
  await db.insert(saleItems).values({
    saleId,
    offerSlug: item.offer,
    description: item.title ?? item.offer,
    amountCents: item.amountCents ?? 0,
    createdAt: new Date(),
  })
}

interface LiveRow {
  saleId: number
  subscriberId: number
  offer: string
  title: string
  amountCents: number
}

/** The still-paid sales among `saleIds`, in the order given, with their line. */
async function liveRows(db: Db, saleIds: number[]): Promise<LiveRow[]> {
  if (saleIds.length === 0) return []
  const rows = await db
    .select({
      saleId: sales.id,
      subscriberId: sales.subscriberId,
      status: sales.status,
      product: sales.product,
      saleCents: sales.amountCents,
      offer: saleItems.offerSlug,
      description: saleItems.description,
      lineCents: saleItems.amountCents,
    })
    .from(sales)
    .leftJoin(saleItems, eq(saleItems.saleId, sales.id))
    .where(inArray(sales.id, saleIds.slice(0, 90)))
    .all()
  const byId = new Map(rows.map((r) => [r.saleId, r]))
  return saleIds.flatMap((id) => {
    const r = byId.get(id)
    if (!r || r.status !== 'paid') return []
    return [
      {
        saleId: id,
        subscriberId: r.subscriberId,
        offer: r.offer ?? '',
        title: r.description ?? r.product ?? 'your purchase',
        amountCents: r.lineCents ?? r.saleCents,
      },
    ]
  })
}

/** The highest-priced row; the first one seen wins a tie. */
function pickWinner<T extends { amountCents: number }>(rows: T[]): T {
  return rows.reduce((best, r) => (r.amountCents > best.amountCents ? r : best))
}

// ───────────────────────────────────────────────── refund

async function onRefund(db: Db, ev: PurchaseEvent, eventId: number): Promise<EventOutcome> {
  const purchase = await db
    .select()
    .from(purchaseEvents)
    .where(and(eq(purchaseEvents.dedupeKey, `purchase:${ev.order}`)))
    .get()
  // A checkout booked before `sale_ids` existed, or by `POST /api/sales`,
  // can still be found by its id as an external id.
  const checkoutSaleIds = purchase?.saleIds.length
    ? purchase.saleIds
    : ((await db.select({ id: sales.id }).from(sales).where(eq(sales.externalId, ev.order)).all()).map(
        (s) => s.id,
      ))
  if (checkoutSaleIds.length === 0) {
    const reason =
      'No purchase is recorded for this checkout yet. When it arrives, the refunded rows are booked as refunded and no mail is sent for them.'
    await settle(db, eventId, { status: 'skipped', reason })
    return { status: 'skipped', reason }
  }

  const checkout = await db
    .select({ id: sales.id, externalId: sales.externalId, status: sales.status, offer: saleItems.offerSlug })
    .from(sales)
    .leftJoin(saleItems, eq(saleItems.saleId, sales.id))
    .where(inArray(sales.id, checkoutSaleIds.slice(0, 90)))
    .all()

  // Which rows: the ones named (by order number, or by offer for a store that
  // only knows the product), or all of them when none are named.
  const named = new Set(ev.items.map((i) => i.order))
  const namedOffers = new Set(ev.items.map((i) => i.offer))
  const targets = ev.items.length
    ? checkout.filter((s) => (s.externalId && named.has(s.externalId)) || (s.offer && namedOffers.has(s.offer)))
    : checkout
  const targetIds = [...new Set(targets.map((s) => s.id))]

  for (const s of targets) {
    if (s.status === 'refunded' || !s.externalId) continue
    // Through `recordSale`, which flips the row and logs the refund once.
    await recordSale(db, {
      email: ev.email,
      amountCents: 0,
      externalId: s.externalId,
      status: 'refunded',
      occurredAt: ev.createdAt,
    })
  }
  await settle(db, eventId, { saleIds: targetIds, saleId: targetIds[0] ?? null })

  const remaining = await db
    .select({ id: sales.id })
    .from(sales)
    .where(and(inArray(sales.id, checkoutSaleIds.slice(0, 90)), ne(sales.status, 'refunded')))
    .all()
  const everything = remaining.length === 0

  if (everything) {
    // Nothing left to thank them for. A scheduled note is cancelled outright;
    // a queued message is stopped as long as the provider has not been asked
    // for it, which is the same line the sender itself will not cross.
    if (purchase) {
      await db
        .update(purchaseEvents)
        .set({ status: 'cancelled', reason: 'Refunded before the mail went.' })
        .where(and(eq(purchaseEvents.id, purchase.id), eq(purchaseEvents.status, 'scheduled')))
    }
    const stopped = await db
      .update(messages)
      .set({ status: 'suppressed', suppressedReason: 'refunded', claimedAt: null })
      .where(
        and(
          inArray(messages.saleId, checkoutSaleIds.slice(0, 90)),
          eq(messages.status, 'queued'),
          isNull(messages.providerCalledAt),
        ),
      )
      .returning({ id: messages.id })
    if (stopped.length > 0 && purchase) {
      await settle(db, purchase.id, { status: 'cancelled', reason: 'Refunded before the mail went.' })
    }
  }
  // A partial refund needs nothing more for a note still waiting: it is built
  // from the rows still paid when it is due, so the refunded row drops out.

  // The signup link. Revoked only when the whole checkout is refunded (the
  // buyer still owns the rest, and the link is still theirs). The series it
  // started ends when the row that chose that series is the one refunded, or
  // when everything is. Never the newsletter, and never a series the person
  // joined some other way.
  const links = await db
    .select()
    .from(signupLinks)
    .where(inArray(signupLinks.saleId, checkoutSaleIds.slice(0, 90)))
    .all()
  for (const link of links) {
    if (everything && !link.revokedAt) {
      await db.update(signupLinks).set({ revokedAt: new Date() }).where(eq(signupLinks.id, link.id))
    }
    if (link.enrollmentId && link.sequenceId && (everything || targetIds.includes(link.saleId))) {
      await exitSequence(db, link.subscriberId, link.sequenceId, 'refund', { order: ev.order })
    }
  }

  await settle(db, eventId, { status: 'refunded' })
  return { status: 'refunded', saleIds: targetIds }
}

// ───────────────────────────────────────────────── the note

/**
 * Build and send the purchase note an event is waiting on, together with any
 * other note waiting for the same buyer (the fold).
 *
 * The claim (`scheduled` → `sending`, for the buyer's whole group) is one
 * conditional update, so two ticks can never both send it; `purchase:<saleId>`
 * on the message is the second lock behind it.
 */
export async function sendScheduledPurchaseMail(env: Env, db: Db, eventId: number): Promise<void> {
  const head = await db
    .select({ email: purchaseEvents.email, status: purchaseEvents.status })
    .from(purchaseEvents)
    .where(eq(purchaseEvents.id, eventId))
    .get()
  if (!head || head.status !== 'scheduled') return

  const group = (
    await db
      .update(purchaseEvents)
      .set({ status: 'sending' })
      .where(
        and(
          eq(purchaseEvents.email, head.email),
          eq(purchaseEvents.event, 'purchase'),
          eq(purchaseEvents.status, 'scheduled'),
        ),
      )
      .returning()
  ).sort((a, b) => a.id - b.id)
  if (group.length === 0) return

  try {
    await sendGroup(env, db, group)
  } catch (err) {
    // Back on the schedule; the next tick tries again.
    await db
      .update(purchaseEvents)
      .set({ status: 'scheduled' })
      .where(and(inArray(purchaseEvents.id, group.map((g) => g.id)), eq(purchaseEvents.status, 'sending')))
    throw err
  }
}

type EventRow = typeof purchaseEvents.$inferSelect

async function sendGroup(env: Env, db: Db, group: EventRow[]): Promise<void> {
  // Every live row across the group, in arrival order: event by event, and
  // within an event the order the store sent (top item first).
  const rows: (LiveRow & { event: EventRow })[] = []
  for (const ev of group) {
    const live = await liveRows(db, ev.saleIds)
    if (live.length === 0) {
      await settle(db, ev.id, { status: 'cancelled', reason: 'Refunded before the mail went.' })
      continue
    }
    rows.push(...live.map((r) => ({ ...r, event: ev })))
  }
  if (rows.length === 0) return
  const events = [...new Set(rows.map((r) => r.event))]

  const winner = pickWinner(rows)
  const resolved = await resolvePurchase(db, [winner.offer])
  const refusal = refusalFor(resolved, winner.offer, winner.event.source)
  if (refusal || !resolved.template) {
    for (const ev of events) await settle(db, ev.id, { status: 'skipped', reason: refusal })
    return
  }

  const others = rows.filter((r) => r !== winner)
  const signupLink = await issueSignupLink(env, db, {
    saleId: winner.saleId,
    subscriberId: winner.subscriberId,
    sequenceId: resolved.signupSequenceId,
    templateId: resolved.template.id,
  })
  const sent = await sendPurchaseMail(env, db, winner.saleId, {
    signupLink,
    note: {
      template: resolved.template,
      matchedSlug: resolved.matchedSlug,
      saleIds: [winner.saleId, ...others.map((r) => r.saleId)],
      offerName: winner.title,
      otherItems: others.map((r) => r.title),
    },
  })

  let messageId: number | null = sent.ok ? sent.messageId : null
  if (!sent.ok) {
    // A message for this sale already exists (an earlier run that died after
    // queueing it, or the operator got there first): that is the mail.
    const existing = await db
      .select({ id: messages.id })
      .from(messages)
      .where(eq(messages.idempotencyKey, `purchase:${winner.saleId}`))
      .get()
    messageId = existing?.id ?? null
  }
  if (messageId === null) {
    for (const ev of events) {
      await settle(db, ev.id, { status: 'failed', reason: sent.ok ? null : sent.reason })
    }
    return
  }
  for (const ev of events) {
    await settle(
      db,
      ev.id,
      ev === winner.event
        ? { status: 'queued', messageId, reason: null }
        : { status: 'folded', messageId, reason: `Covered by the mail for checkout ${winner.event.orderId}.` },
    )
  }
}

/** Rough D1 cost of one note: the claim, the rows, the resolution, the link, the plan, the insert. */
export const QUERIES_PER_PURCHASE_MAIL = 30
/** A `sending` row older than this belongs to a tick that died. */
const SENDING_LEASE_MS = 10 * 60 * 1000

/**
 * The minutely sweep: every purchase note that has come due, oldest first, up
 * to `limit`. One failure never stops the rest.
 */
export async function sendDuePurchaseMail(
  env: Env,
  db: Db,
  now: Date = new Date(),
  limit = 20,
): Promise<number> {
  if (limit <= 0) return 0
  // A tick that died mid-send left its rows `sending`. Hand them back: the
  // message's idempotency key stops a second copy if it had got that far.
  await db
    .update(purchaseEvents)
    .set({ status: 'scheduled' })
    .where(
      and(
        eq(purchaseEvents.status, 'sending'),
        lte(purchaseEvents.mailDueAt, new Date(now.getTime() - SENDING_LEASE_MS)),
      ),
    )

  const due = await db
    .select({ id: purchaseEvents.id })
    .from(purchaseEvents)
    .where(and(eq(purchaseEvents.status, 'scheduled'), lte(purchaseEvents.mailDueAt, now)))
    .orderBy(asc(purchaseEvents.mailDueAt))
    .limit(limit)
    .all()
  let sent = 0
  for (const row of due) {
    try {
      await sendScheduledPurchaseMail(env, db, row.id)
      sent++
    } catch {
      /* rescheduled inside; next minute */
    }
  }
  return sent
}

/** The latest events, newest first, for the admin's "what did the store tell us" table. */
export async function recentPurchaseEvents(db: Db, limit = 25) {
  return await db.select().from(purchaseEvents).orderBy(desc(purchaseEvents.id)).limit(limit).all()
}
