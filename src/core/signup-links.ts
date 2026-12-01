import { and, eq, isNull, ne } from 'drizzle-orm'
import { marked } from 'marked'
import type { Db } from '../db/index.ts'
import {
  purchaseTemplates,
  sales,
  sequenceEnrollments,
  sequences,
  signupLinks,
  subscribers,
  suppressions,
} from '../db/schema.ts'
import type { Env } from '../types.ts'
import { clearPrunedMarker, resubscribeBroadcasts } from './consent.ts'
import { normalizeEmail, sha256 } from './ids.ts'
import { enroll } from './sequences.ts'
import { upsertSubscriber } from './subscribers.ts'
import { escapeHtml } from './text.ts'

/**
 * ⭐ The one-click "yes, sign me up" link in a purchase mail.
 *
 * A buyer is on file as `pending` and gets no marketing (see `upsertBuyer` in
 * `core/sales.ts`). This link is how they say yes: a click that subscribes
 * them, and optionally starts the product's signup sequence.
 *
 * Four rules hold it together:
 *
 *  1. **The token names one buyer.** It is an HMAC-SHA256, under
 *     `SIGNUP_LINK_SECRET`, of this link's id, the buyer and the sale. A
 *     forwarded mail signs up the buyer and nobody else; an edited token fails
 *     the HMAC. No secret means no links: the merge value is empty and the
 *     page says the link is not recognised.
 *  2. **GET never changes anything.** Mail scanners and link previewers fetch
 *     every URL in a message. Only a POST from the page subscribes anyone, and
 *     the page's own script sends that POST only after a real person shows up
 *     (`web/signup-link.tsx`).
 *  3. **One click, once.** `used_at` is claimed in a single conditional update,
 *     so a double click or a refresh shows the thank-you again and does
 *     nothing else.
 *  4. **Consent is not overridden.** A bounced, complained or suppressed
 *     address is left exactly as it is; somebody who unsubscribed and clicks
 *     this is giving fresh, explicit consent, and is resubscribed through the
 *     same function the preference center uses.
 */

/** `FALLBACK_SLUG`, restated so this module does not import `purchase-mail.ts`, which imports it. */
const FALLBACK_SLUG = '*'

const TOKEN_MAC_CHARS = 32
const NONCE_MAC_CHARS = 22
/** How long a rendered page's nonce stays good. A day covers a tab left open over lunch. */
const NONCE_TTL_MS = 24 * 60 * 60 * 1000

export function signupSecret(env: Pick<Env, 'SIGNUP_LINK_SECRET'>): string | null {
  const secret = env.SIGNUP_LINK_SECRET?.trim()
  return secret ? secret : null
}

async function mac(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message)))
  let bin = ''
  for (const b of sig) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function sameString(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

interface LinkKey {
  id: number
  subscriberId: number
  saleId: number
}

/** Deterministic, so the mail and any later resend carry the same link without storing it. */
export async function tokenFor(secret: string, link: LinkKey): Promise<string> {
  const sig = await mac(secret, `signup:${link.id}:${link.subscriberId}:${link.saleId}`)
  return `${link.id}.${sig.slice(0, TOKEN_MAC_CHARS)}`
}

export function signupUrl(env: Pick<Env, 'PUBLIC_URL'>, token: string): string {
  return `${env.PUBLIC_URL.replace(/\/+$/, '')}/j/${token}`
}

export type SignupLinkRow = typeof signupLinks.$inferSelect

/**
 * The link for a sale, issued on first ask and the same link every time after.
 *
 * Null when links are off (no secret) or the sale's link was revoked by a
 * refund: a refunded order must not be handed a fresh way in.
 */
export async function issueSignupLink(
  env: Pick<Env, 'SIGNUP_LINK_SECRET' | 'PUBLIC_URL'>,
  db: Db,
  input: { saleId: number; subscriberId: number; sequenceId: number | null; templateId: number | null },
): Promise<string | null> {
  const secret = signupSecret(env)
  if (!secret) return null

  let row = await db.select().from(signupLinks).where(eq(signupLinks.saleId, input.saleId)).get()
  if (!row) {
    // The token covers the row's id, which does not exist until the insert, so
    // the row lands with a throwaway hash and is stamped straight after.
    // `onConflictDoNothing` makes two racing sends share one link.
    await db
      .insert(signupLinks)
      .values({ ...input, tokenHash: `pending:${input.saleId}:${crypto.randomUUID()}`, createdAt: new Date() })
      .onConflictDoNothing()
    row = await db.select().from(signupLinks).where(eq(signupLinks.saleId, input.saleId)).get()
    if (!row) return null
  }
  if (row.revokedAt) return null

  const token = await tokenFor(secret, row)
  const hash = await sha256(token)
  if (row.tokenHash !== hash) {
    await db.update(signupLinks).set({ tokenHash: hash }).where(eq(signupLinks.id, row.id))
  }
  return signupUrl(env, token)
}

/** The existing link for a sale, without issuing one. For the operator's preview. */
export async function existingSignupUrl(
  env: Pick<Env, 'SIGNUP_LINK_SECRET' | 'PUBLIC_URL'>,
  db: Db,
  saleId: number,
): Promise<string | null> {
  const secret = signupSecret(env)
  if (!secret) return null
  const row = await db.select().from(signupLinks).where(eq(signupLinks.saleId, saleId)).get()
  if (!row || row.revokedAt) return null
  return signupUrl(env, await tokenFor(secret, row))
}

const TOKEN_SHAPE = new RegExp(`^(\\d{1,12})\\.[A-Za-z0-9_-]{${TOKEN_MAC_CHARS}}$`)

/**
 * The link a token names, or null for anything unknown, malformed, signed
 * with another secret, or edited. One answer for all of them, on purpose.
 */
export async function findSignupLink(
  env: Pick<Env, 'SIGNUP_LINK_SECRET'>,
  db: Db,
  token: string,
): Promise<SignupLinkRow | null> {
  const secret = signupSecret(env)
  if (!secret || !TOKEN_SHAPE.test(token)) return null
  const row = await db
    .select()
    .from(signupLinks)
    .where(eq(signupLinks.tokenHash, await sha256(token)))
    .get()
  if (!row) return null
  // The hash finds the row; the HMAC proves the token still belongs to it under
  // today's secret. A rotated secret retires every old link, politely.
  return sameString(await tokenFor(secret, row), token) ? row : null
}

/** Revoke a sale's link. Returns the row as it was, so a refund can end what it started. */
export async function revokeSignupLink(db: Db, saleId: number): Promise<SignupLinkRow | null> {
  const row = await db.select().from(signupLinks).where(eq(signupLinks.saleId, saleId)).get()
  if (!row) return null
  if (!row.revokedAt) {
    await db.update(signupLinks).set({ revokedAt: new Date() }).where(eq(signupLinks.id, row.id))
  }
  return row
}

// ───────────────────────────────────────────────── the page's nonce

/**
 * A per-render nonce for the confirm form: `<ms>.<mac>`. A POST without a
 * fresh one is shown the page again rather than acted on, so the only way to
 * subscribe is from a page this Worker rendered in the last day. It costs
 * nothing to check and closes off a blind POST to a guessed or harvested URL.
 */
export async function mintNonce(secret: string, linkId: number, now = Date.now()): Promise<string> {
  return `${now}.${(await mac(secret, `nonce:${linkId}:${now}`)).slice(0, NONCE_MAC_CHARS)}`
}

export async function checkNonce(
  secret: string,
  linkId: number,
  nonce: string,
  now = Date.now(),
): Promise<boolean> {
  const [ts, sig] = nonce.split('.')
  const at = Number(ts)
  if (!Number.isSafeInteger(at) || !sig || now - at > NONCE_TTL_MS || at - now > 60_000) return false
  return sameString((await mac(secret, `nonce:${linkId}:${at}`)).slice(0, NONCE_MAC_CHARS), sig)
}

// ───────────────────────────────────────────────── the click

/** `r•••@example.com`: enough for the buyer to recognise, not enough to harvest. */
export function maskEmail(email: string): string {
  const at = email.lastIndexOf('@')
  if (at <= 0) return '•••'
  return `${email[0]}•••${email.slice(at)}`
}

export type ConfirmOutcome =
  /** Subscribed now (and enrolled, when a sequence applies). */
  | { kind: 'joined'; sequenceName: string | null }
  /** The link was used before. Nothing changed this time. */
  | { kind: 'already'; sequenceName: string | null }
  /** A dead or reported address, or a suppression. Nothing changed. */
  | { kind: 'blocked' }
  /** Refunded. Nothing changed. */
  | { kind: 'revoked' }

/**
 * The buyer said yes. Subscribes, enrolls if the product says so, and marks
 * the link used, in that order of importance.
 */
export async function confirmSignup(db: Db, link: SignupLinkRow): Promise<ConfirmOutcome> {
  if (link.revokedAt) return { kind: 'revoked' }
  const sequenceName = await sequenceNameOf(db, link.sequenceId)
  if (link.usedAt) return { kind: 'already', sequenceName }

  const sub = await db.select().from(subscribers).where(eq(subscribers.id, link.subscriberId)).get()
  if (!sub) return { kind: 'revoked' }
  if (sub.status === 'bounced' || sub.status === 'complained' || (await offEverything(db, sub.email))) {
    // Left unused on purpose: once the operator has sorted the address out,
    // the same link works.
    return { kind: 'blocked' }
  }

  // ⭐ The claim. One conditional update, so two clicks racing each other
  // cannot both get past this line.
  const claimed = await db
    .update(signupLinks)
    .set({ usedAt: new Date() })
    .where(and(eq(signupLinks.id, link.id), isNull(signupLinks.usedAt), isNull(signupLinks.revokedAt)))
    .returning({ id: signupLinks.id })
  if (claimed.length === 0) {
    const now = await db.select().from(signupLinks).where(eq(signupLinks.id, link.id)).get()
    return now?.revokedAt ? { kind: 'revoked' } : { kind: 'already', sequenceName }
  }

  if (sub.status === 'pending') {
    // Through `upsertSubscriber`, so the promotion is logged and announced to
    // webhook receivers like any other. `viaConfirmation` because this click is
    // the confirmation: it is the buyer's own act from their own inbox.
    // Subscribe-triggered sequences stay off: the product chose the sequence
    // (or chose none), and a welcome series on top would be a second, unasked-for
    // stream of mail.
    await upsertSubscriber(db, {
      email: sub.email,
      status: 'active',
      viaConfirmation: true,
      triggerSubscribeSequences: false,
    })
    await clearPrunedMarker(db, sub.email)
  } else if (sub.status === 'unsubscribed') {
    // Fresh, explicit consent: the one path besides the preference center that
    // may walk `unsubscribed` back, because the person asked, today, by clicking.
    await resubscribeBroadcasts(db, sub.id)
  }
  if (!sub.confirmedAt) {
    await db.update(subscribers).set({ confirmedAt: new Date() }).where(eq(subscribers.id, sub.id))
  }

  // A row refunded on its own leaves the link working (the buyer still owns
  // the rest of the checkout), but the series that row chose is not started.
  const sale = await db.select({ status: sales.status }).from(sales).where(eq(sales.id, link.saleId)).get()
  if (link.sequenceId && sale?.status !== 'refunded') {
    const seq = await db
      .select({ id: sequences.id, isActive: sequences.isActive })
      .from(sequences)
      .where(eq(sequences.id, link.sequenceId))
      .get()
    // Every enrollment path gates on `isActive`. `enroll` itself refuses anybody
    // who was ever in this sequence (the enrollment is unique on the pair), so a
    // finished or running series is never started again, and an opt-out holds.
    if (seq?.isActive && (await enroll(db, seq.id, sub.id)) === 'enrolled') {
      const row = await db
        .select({ id: sequenceEnrollments.id })
        .from(sequenceEnrollments)
        .where(and(eq(sequenceEnrollments.sequenceId, seq.id), eq(sequenceEnrollments.subscriberId, sub.id)))
        .get()
      if (row) await db.update(signupLinks).set({ enrollmentId: row.id }).where(eq(signupLinks.id, link.id))
    }
  }

  return { kind: 'joined', sequenceName }
}

/** Any suppression except the clean-up's broadcast-only `pruned` marker. */
async function offEverything(db: Db, email: string): Promise<boolean> {
  const row = await db
    .select({ id: suppressions.id })
    .from(suppressions)
    .where(and(eq(suppressions.email, normalizeEmail(email)), ne(suppressions.reason, 'pruned')))
    .get()
  return Boolean(row)
}

async function sequenceNameOf(db: Db, id: number | null): Promise<string | null> {
  if (!id) return null
  const row = await db.select({ name: sequences.name }).from(sequences).where(eq(sequences.id, id)).get()
  return row?.name ?? null
}

// ───────────────────────────────────────────────── the thank-you

export const DEFAULT_LANDING_TITLE = "You're in, {{first_name}}"
export const DEFAULT_LANDING_BODY = "Thanks for signing up. You'll hear from me soon."
export const DEFAULT_LANDING_BODY_WITH_SEQUENCE =
  "Thanks for signing up. The first email of {{sequence_name}} is on its way, and the newsletter follows."

export interface Landing {
  title: string
  /** HTML, from the operator's markdown with the merge values escaped. */
  bodyHtml: string
}

/**
 * The thank-you copy: the link's template, then the `'*'` template, then the
 * built-in words. Only `{{first_name}}` and `{{sequence_name}}` are filled; the
 * values are escaped before the markdown sees them, because a buyer's name is
 * whatever they typed at checkout.
 */
export async function landingFor(
  db: Db,
  link: SignupLinkRow,
  sequenceName: string | null,
): Promise<Landing> {
  const own = link.templateId
    ? await db.select().from(purchaseTemplates).where(eq(purchaseTemplates.id, link.templateId)).get()
    : undefined
  const fallback =
    own?.offerSlug === FALLBACK_SLUG
      ? undefined
      : await db.select().from(purchaseTemplates).where(eq(purchaseTemplates.offerSlug, FALLBACK_SLUG)).get()
  const sub = await db
    .select({ name: subscribers.name })
    .from(subscribers)
    .where(eq(subscribers.id, link.subscriberId))
    .get()

  const title =
    own?.landingTitle?.trim() || fallback?.landingTitle?.trim() || DEFAULT_LANDING_TITLE
  const body =
    own?.landingBodyMd?.trim() ||
    fallback?.landingBodyMd?.trim() ||
    (sequenceName ? DEFAULT_LANDING_BODY_WITH_SEQUENCE : DEFAULT_LANDING_BODY)

  const first = (sub?.name ?? '').trim().split(/\s+/)[0] || 'there'
  const fill = (s: string, escape: (v: string) => string) =>
    s.replace(/\{\{\s*(first_name|sequence_name)\s*\}\}/g, (_, key: string) =>
      escape(key === 'first_name' ? first : (sequenceName ?? 'the series')),
    )

  return {
    // The title goes through JSX, which escapes it, so it is filled raw here.
    title: fill(title, (v) => v),
    bodyHtml: marked.parse(fill(body, escapeHtml), { async: false }) as string,
  }
}
