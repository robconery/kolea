/**
 * Arrange helpers for the store's purchase events (`POST /api/purchases`) and
 * the signup links they lead to. Every one goes through the production path:
 * the key is minted by `createApiKey`, templates by `createTemplate`, and the
 * events are posted to the Worker's own `fetch`.
 */
import { and, eq } from 'drizzle-orm'
import { createApiKey, type KeyScope } from '../../src/core/api-keys.ts'
import { savePurchaseMailSettings } from '../../src/core/purchase-config.ts'
import { type TemplateInput, createTemplate } from '../../src/core/purchase-mail.ts'
import { messages, purchaseEvents, sales, subscribers } from '../../src/db/schema.ts'
import type { World } from './world.ts'

/** Any long string will do. Specs that test "no secret" make a world without it. */
export const SIGNUP_SECRET = 'spec-signup-secret-0123456789abcdef'

export const BUYER = 'bea@example.com'

export async function storeKey(w: World, scope: KeyScope = 'purchases'): Promise<string> {
  return (await createApiKey(w.db, 'Store webhook', scope)).token
}

/** A purchase event body, one row unless `items` says otherwise. */
export function purchase(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: 'purchase',
    order: 'CHK-1',
    email: BUYER,
    name: 'Bea Buyer',
    offer: 'the-course',
    title: 'The Course',
    amount_cents: 4900,
    currency: 'usd',
    source: 'thrivecart',
    created_at: new Date().toISOString(),
    access_url: 'https://shop.example.com/the-course',
    ...over,
  }
}

export function refund(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event: 'refund',
    order: 'CHK-1',
    email: BUYER,
    source: 'thrivecart',
    created_at: new Date().toISOString(),
    ...over,
  }
}

export async function postEvent(
  w: World,
  token: string,
  body: unknown,
): Promise<{ res: Response; json: Record<string, unknown> }> {
  const res = await w.fetch('/api/purchases', {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  })
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>
  return { res, json }
}

/** The `*` template, carrying every placeholder a spec reads back. */
export async function fallbackTemplate(w: World, over: Partial<TemplateInput> = {}): Promise<number> {
  const id = await createTemplate(w.db, {
    offerSlug: '*',
    name: 'Thanks',
    subject: 'Thanks for {{offer_name}}',
    bodyMd: 'Open it here: {{access_url}}\n\nAlso: {{other_items}}\n\nJoin the list: {{signup_link}}',
    ...over,
  })
  if (!id) throw new Error('could not create the * template')
  return id
}

/** A template that is not `*`: by kind, or by slug. */
export async function aTemplate(w: World, input: Partial<TemplateInput> & { name: string }): Promise<number> {
  const id = await createTemplate(w.db, {
    offerSlug: '',
    subject: `${input.name}: {{offer_name}}`,
    bodyMd: `${input.name} body {{other_items}}. {{signup_link}}`,
    ...input,
  })
  if (!id) throw new Error(`could not create template ${input.name}`)
  return id
}

export async function setDelay(w: World, delayMinutes: number, maxAgeHours?: number): Promise<void> {
  await savePurchaseMailSettings(w.db, { delayMinutes, maxAgeHours })
}

/** Run the minutely tick far enough ahead that every waiting note is due. */
export async function afterTheDelay(w: World, minutes = 25): Promise<void> {
  await w.tick(new Date(Date.now() + minutes * 60_000))
}

/** Every mail the console provider sent to an address. */
export async function mailsTo(w: World, email = BUYER) {
  return (await w.outbox()).filter((m) => m.toEmail === email)
}

const LINK = /\/j\/(\d+\.[A-Za-z0-9_-]{32})/

/** The signup link path in a mail, or null. */
export function signupPathIn(text: string): string | null {
  const m = LINK.exec(text)
  return m ? `/j/${m[1]}` : null
}

/** The nonce the confirm page was rendered with. */
export function nonceIn(html: string): string {
  const m = /name="nonce" value="([^"]+)"/.exec(html)
  if (!m) throw new Error('no nonce on the page')
  return m[1]!
}

/**
 * GET the page, then POST its button: what a person does. A used or dead link
 * renders no button, and the POST goes anyway, with no nonce, the way a
 * resubmitted form or a stale tab would.
 */
export async function confirmVia(w: World, path: string): Promise<Response> {
  const page = await (await w.fetch(path)).text()
  const nonce = /name="nonce" value="([^"]+)"/.exec(page)?.[1] ?? ''
  return await w.post(path, { nonce })
}

export async function subscriberByEmail(w: World, email = BUYER) {
  return await w.db.select().from(subscribers).where(eq(subscribers.email, email)).get()
}

export async function saleByOrder(w: World, order: string) {
  return await w.db.select().from(sales).where(eq(sales.externalId, order)).get()
}

export async function purchaseEventFor(w: World, order: string) {
  return await w.db
    .select()
    .from(purchaseEvents)
    .where(and(eq(purchaseEvents.orderId, order), eq(purchaseEvents.event, 'purchase')))
    .get()
}

export async function purchaseMessages(w: World) {
  return await w.db.select().from(messages).where(eq(messages.kind, 'transactional')).all()
}
