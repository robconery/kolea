import { Hono } from 'hono'
import { applyPurchaseEvent, parsePurchaseEvent } from '../core/purchase-events.ts'
import { getDb } from '../db/index.ts'
import type { Env } from '../types.ts'
import { verifyApiKey } from './auth.ts'

export const purchasesApi = new Hono<{ Bindings: Env }>()

/**
 * `POST /api/purchases` — the store tells Kōlea about a purchase or a refund.
 * HTTP shape only; the rules are `core/purchase-events.ts`.
 *
 * Status codes are chosen for a webhook sender that retries anything it does
 * not understand as success:
 *   - 401: no usable `purchases` (or `admin`) key. Retrying will not help.
 *   - 422: the body is wrong, and `reason` says which field. Neither will this.
 *   - 200: understood, whatever happened, including `duplicate` and `skipped`,
 *     so the sender stops.
 *   - 503: the database refused. The only answer that asks for a retry, and
 *     the event row was handed back so the retry is processed, not deduped.
 */
purchasesApi.post('/api/purchases', async (c) => {
  const db = getDb(c.env)

  const key = await verifyApiKey(db, c.req.header('Authorization'), 'purchases')
  if (!key) return c.json({ ok: false, error: 'invalid token' }, 401)

  let body: unknown
  try {
    body = await c.req.json()
  } catch {
    return c.json({ ok: false, status: 'invalid', reason: 'the body must be JSON' }, 422)
  }

  const parsed = parsePurchaseEvent(body)
  if (!parsed.ok) return c.json({ ok: false, status: 'invalid', reason: parsed.reason }, 422)

  try {
    const outcome = await applyPurchaseEvent(c.env, db, parsed.event)
    return c.json({
      ok: true,
      status: outcome.status,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      ...(outcome.saleIds ? { sale_ids: outcome.saleIds } : {}),
      ...(outcome.mailDueAt ? { mail_due_at: outcome.mailDueAt.toISOString() } : {}),
    })
  } catch (err) {
    return c.json(
      { ok: false, error: 'could not record the event right now; send it again', detail: String(err).slice(0, 300) },
      503,
      { 'Retry-After': '60' },
    )
  }
})
