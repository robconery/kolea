import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import type { Db } from '../db/index.ts'
import {
  PURCHASE_KINDS,
  type PurchaseKind,
  SIGNUP_MODES,
  type SignupMode,
  purchaseEvents,
  purchaseMailSettings,
  purchaseProducts,
  purchaseTemplates,
  saleItems,
  stripeProducts,
} from '../db/schema.ts'

/**
 * ⭐ Which purchase mail, which signup sequence and which "stop selling" list
 * apply to a purchase. The one place that decides it, so the automatic send,
 * the operator's preview and the signup link can never disagree.
 *
 * Two tables feed it: `purchase_templates` (the mail, written per kind or per
 * sku, with `'*'` catching the rest) and `purchase_products` (what kind each
 * offer slug is, plus any per-product override). See the schema notes on both.
 */

export type TemplateRow = typeof purchaseTemplates.$inferSelect
export type ProductRow = typeof purchaseProducts.$inferSelect

/** Same literal as `FALLBACK_SLUG` in `purchase-mail.ts`; restated to keep the import one-way. */
const FALLBACK = '*'

/** What the operator sees for each kind. */
export const KIND_LABELS: Record<PurchaseKind, string> = {
  book_or_bundle: 'Book or bundle',
  course_or_workshop: 'Course or workshop',
  premium: 'Premium',
  cohort: 'Cohort',
  recorded_edition: 'Recorded edition',
}

export function isPurchaseKind(value: unknown): value is PurchaseKind {
  return typeof value === 'string' && (PURCHASE_KINDS as readonly string[]).includes(value)
}

export function isSignupMode(value: unknown): value is SignupMode {
  return typeof value === 'string' && (SIGNUP_MODES as readonly string[]).includes(value)
}

/** The `offer_slug` a kind template carries. A colon never survives `normalizeSlug`, so no sku can collide. */
export function kindSlug(kind: PurchaseKind): string {
  return `kind:${kind}`
}

// ───────────────────────────────────────────────── resolution

export interface ResolvedPurchase {
  template: TemplateRow | undefined
  /** The slug that decided it, `'*'` for the fallback, null when nothing matched. */
  matchedSlug: string | null
  via: 'product' | 'offer' | 'kind' | 'fallback' | null
  /** The product row for the deciding slug (the first slug when it fell back). */
  product: ProductRow | undefined
  /** The sequence the signup link starts. Null is "newsletter only". */
  signupSequenceId: number | null
  stopSequenceIds: number[]
  /** Template and product both allow the automatic send. */
  autoSend: boolean
  sendOnManual: boolean
}

/**
 * Resolve a basket of offer slugs, main one first.
 *
 * For each slug in basket order, the first of: the product's hand-picked
 * template, a template keyed to the sku itself, the template for the
 * product's kind. Nothing for any slug falls back to `'*'`. Inactive
 * templates are never chosen, so switching one off reverts that product to
 * the next step down rather than to silence (the rule `templateForSale`
 * always had).
 *
 * One read of each table: templates are a handful of rows, and products are
 * read only for the slugs in this basket.
 */
export async function resolvePurchase(db: Db, rawSlugs: string[]): Promise<ResolvedPurchase> {
  const slugs = [...new Set(rawSlugs.map((s) => s.trim().toLowerCase()).filter(Boolean))].slice(0, 90)
  const templates = await db
    .select()
    .from(purchaseTemplates)
    .where(eq(purchaseTemplates.isActive, true))
    .all()
  const products = slugs.length
    ? await db.select().from(purchaseProducts).where(inArray(purchaseProducts.offerSlug, slugs)).all()
    : []

  const byId = new Map(templates.map((t) => [t.id, t]))
  const bySlug = new Map(templates.map((t) => [t.offerSlug, t]))
  const byKind = new Map(templates.flatMap((t) => (t.kind ? [[t.kind, t] as const] : [])))
  const productOf = new Map(products.map((p) => [p.offerSlug, p]))
  const fallback = bySlug.get(FALLBACK)

  const build = (
    template: TemplateRow | undefined,
    matchedSlug: string | null,
    via: ResolvedPurchase['via'],
    product: ProductRow | undefined,
  ): ResolvedPurchase => ({
    template,
    matchedSlug,
    via,
    product,
    signupSequenceId: signupFor(product, template, fallback),
    stopSequenceIds: product?.stopSequenceIds ?? template?.stopSequenceIds ?? [],
    autoSend: Boolean(template?.autoSend) && (product?.autoSend ?? true),
    sendOnManual: template?.sendOnManual ?? true,
  })

  for (const slug of slugs) {
    const product = productOf.get(slug)
    const picked = product?.templateId ? byId.get(product.templateId) : undefined
    if (picked) return build(picked, slug, 'product', product)
    const own = slug === FALLBACK ? undefined : bySlug.get(slug)
    if (own) return build(own, slug, 'offer', product)
    const ofKind = product?.kind ? byKind.get(product.kind) : undefined
    if (ofKind) return build(ofKind, slug, 'kind', product)
  }

  const first = slugs[0] ? productOf.get(slugs[0]) : undefined
  return fallback ? build(fallback, FALLBACK, 'fallback', first) : build(undefined, null, null, first)
}

/**
 * The signup sequence: the product's own choice unless it says `inherit`,
 * then the template's, then (for `inherit` on the template) the `'*'`
 * template's. `none` at any level stops the walk with no sequence; that is
 * what makes "newsletter only" a real answer rather than an absence.
 */
function signupFor(
  product: ProductRow | undefined,
  template: TemplateRow | undefined,
  fallback: TemplateRow | undefined,
): number | null {
  if (product && product.signupMode !== 'inherit') {
    return product.signupMode === 'sequence' ? product.signupSequenceId : null
  }
  for (const t of [template, template === fallback ? undefined : fallback]) {
    if (!t || t.signupMode === 'inherit') continue
    return t.signupMode === 'sequence' ? t.signupSequenceId : null
  }
  return null
}

// ───────────────────────────────────────────────── products

export async function listProducts(db: Db): Promise<ProductRow[]> {
  return await db.select().from(purchaseProducts).orderBy(purchaseProducts.offerSlug).all()
}

export async function getProduct(db: Db, slug: string): Promise<ProductRow | undefined> {
  return await db
    .select()
    .from(purchaseProducts)
    .where(eq(purchaseProducts.offerSlug, normalizeOfferSlug(slug)))
    .get()
}

export interface ProductInput {
  kind?: PurchaseKind | null
  templateId?: number | null
  signupMode?: SignupMode
  signupSequenceId?: number | null
  /** Null inherits the template's list. */
  stopSequenceIds?: number[] | null
  autoSend?: boolean
}

/** Lowercase, dashes. The same shape `normalizeSlug` gives a template's sku. */
export function normalizeOfferSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-|-$/g, '')
}

/** Create or update the row for one offer slug. Returns null for an empty slug. */
export async function saveProduct(db: Db, rawSlug: string, input: ProductInput): Promise<number | null> {
  const offerSlug = normalizeOfferSlug(rawSlug)
  if (!offerSlug) return null
  const now = new Date()
  const values = {
    kind: input.kind ?? null,
    templateId: input.templateId ?? null,
    signupMode: input.signupMode ?? 'inherit',
    // Only kept when it means something, so a stale id never lingers under `none`.
    signupSequenceId: input.signupMode === 'sequence' ? (input.signupSequenceId ?? null) : null,
    stopSequenceIds: input.stopSequenceIds ?? null,
    autoSend: input.autoSend ?? true,
  }
  const rows = await db
    .insert(purchaseProducts)
    .values({ offerSlug, ...values, createdAt: now })
    .onConflictDoUpdate({ target: purchaseProducts.offerSlug, set: { ...values, updatedAt: now } })
    .returning({ id: purchaseProducts.id })
  return rows[0]?.id ?? null
}

export async function deleteProduct(db: Db, slug: string): Promise<void> {
  await db.delete(purchaseProducts).where(eq(purchaseProducts.offerSlug, normalizeOfferSlug(slug)))
}

/**
 * Every offer slug Kōlea has heard of, so the operator assigns kinds from a
 * list instead of typing slugs from memory: the purchase events the store
 * posted, event-sourced sale lines, the skus on the Stripe catalog mirror,
 * and anything already mapped or keyed by a template. Sorted, deduplicated,
 * and capped, because this is a screen and not an export.
 */
export async function knownOfferSlugs(db: Db, limit = 300): Promise<string[]> {
  const [events, eventItems, lines, catalog, mapped, keyed] = await Promise.all([
    db.selectDistinct({ s: purchaseEvents.offerSlug }).from(purchaseEvents).limit(limit).all(),
    db.all<{ s: string }>(
      sql`select distinct json_extract(j.value, '$.offer') as s from purchase_events, json_each(purchase_events.items) as j limit ${limit}`,
    ),
    db
      .selectDistinct({ s: saleItems.offerSlug })
      .from(saleItems)
      .where(isNotNull(saleItems.offerSlug))
      .limit(limit)
      .all(),
    db
      .select({ s: sql<string | null>`json_extract(${stripeProducts.metadata}, '$.sku')` })
      .from(stripeProducts)
      .limit(limit)
      .all(),
    db.select({ s: purchaseProducts.offerSlug }).from(purchaseProducts).limit(limit).all(),
    db
      .select({ s: purchaseTemplates.offerSlug })
      .from(purchaseTemplates)
      .where(and(sql`${purchaseTemplates.kind} is null`, sql`${purchaseTemplates.offerSlug} <> ${FALLBACK}`))
      .all(),
  ])
  const all = new Set<string>()
  for (const row of [...events, ...eventItems, ...lines, ...catalog, ...mapped, ...keyed]) {
    const slug = typeof row.s === 'string' ? normalizeOfferSlug(row.s) : ''
    if (slug) all.add(slug)
  }
  return [...all].sort().slice(0, limit)
}

// ───────────────────────────────────────────────── settings

export const DEFAULT_DELAY_MINUTES = 10
/** A day. Past that the mail is not "after the receipt", it is late. */
export const MAX_DELAY_MINUTES = 1440
export const DEFAULT_MAX_AGE_HOURS = 24
/** A month. Anything older than that is a backfill, not a purchase. */
export const MAX_MAX_AGE_HOURS = 720

export interface PurchaseMailSettings {
  delayMinutes: number
  maxAgeHours: number
}

export async function getPurchaseMailSettings(db: Db): Promise<PurchaseMailSettings> {
  const row = await db.select().from(purchaseMailSettings).where(eq(purchaseMailSettings.id, 1)).get()
  return {
    delayMinutes: row?.delayMinutes ?? DEFAULT_DELAY_MINUTES,
    maxAgeHours: row?.maxAgeHours ?? DEFAULT_MAX_AGE_HOURS,
  }
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (raw === undefined || raw === null || String(raw).trim() === '') return fallback
  const n = Math.floor(Number(raw))
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback
}

/** Whole numbers, clamped to sane ranges. A missing value keeps what is stored. Returns what was stored. */
export async function savePurchaseMailSettings(
  db: Db,
  patch: { delayMinutes?: unknown; maxAgeHours?: unknown },
): Promise<PurchaseMailSettings> {
  const current = await getPurchaseMailSettings(db)
  const next: PurchaseMailSettings = {
    delayMinutes: clampInt(patch.delayMinutes, 0, MAX_DELAY_MINUTES, current.delayMinutes),
    // At least an hour: a window of 0 would turn the purchase mail off by stealth.
    maxAgeHours: clampInt(patch.maxAgeHours, 1, MAX_MAX_AGE_HOURS, current.maxAgeHours),
  }
  const now = new Date()
  await db
    .insert(purchaseMailSettings)
    .values({ id: 1, ...next, updatedAt: now })
    .onConflictDoUpdate({ target: purchaseMailSettings.id, set: { ...next, updatedAt: now } })
  return next
}
