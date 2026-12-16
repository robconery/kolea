import { and, eq, ne } from 'drizzle-orm'
import { Hono } from 'hono'
import { getDb } from '../db/index.ts'
import { subscribers, suppressions } from '../db/schema.ts'
import { parseScope, preferencesFor } from '../core/consent.ts'
import { enqueue } from '../core/inbox.ts'
import { applyPreferenceAction } from '../core/preference-actions.ts'
import { normalizeEmail } from '../core/ids.ts'
import type { Env } from '../types.ts'
import { PublicLayout } from './layout.tsx'

/**
 * ⭐ The preference center.
 *
 * The failure this project exists to fix: on Kit, one unsubscribe click removes
 * a person from everything, forever. Here the narrow action is the prominent
 * one, "leave everything" is a deliberate separate choice, and every decision is
 * reversible by the reader without talking to anyone.
 *
 * Public, token-only, no session, no JavaScript.
 */
export const prefs = new Hono<{ Bindings: Env }>()

async function loadByToken(env: Env, token: string) {
  const db = getDb(env)
  const sub = await db.select().from(subscribers).where(eq(subscribers.unsubToken, token)).get()
  return { db, sub }
}

const NotFound = () => (
  <PublicLayout title="Email preferences">
    <h1>Link not recognized</h1>
    <p class="lede">
      This preference link is no longer valid. If you're trying to stop receiving email, reply to
      any message and it'll be handled.
    </p>
  </PublicLayout>
)

/** Everything the page shows, or undefined for a token that names nobody. */
async function readPage(env: Env, token: string) {
  const { db, sub } = await loadByToken(env, token)
  if (!sub) return undefined
  const rows = await preferencesFor(db, sub.id)
  // `pruned` is the clean-up's broadcast-only marker, not "off everything".
  const globallyOff = await db
    .select({ id: suppressions.id })
    .from(suppressions)
    .where(and(eq(suppressions.email, normalizeEmail(sub.email)), ne(suppressions.reason, 'pruned')))
    .get()
  return { sub, rows, globallyOff }
}

const DONE_MESSAGES: Record<string, string> = {
  left: "Done. You've been removed from that series. Everything else is untouched.",
  rejoined: "You're back on that series.",
  unsub_broadcast: "You're off the newsletter. Any series you joined will keep going.",
  resub_broadcast: "You're back on the newsletter.",
  all: "You've been unsubscribed from everything.",
}

/** The `done` marker an action would show, for a choice taken before it was applied. */
function doneFor(action: string): string {
  if (/^leave:\d+$/.test(action)) return 'left'
  if (/^rejoin:\d+$/.test(action)) return 'rejoined'
  return action === 'unsub_all' ? 'all' : action in DONE_MESSAGES ? action : ''
}

/**
 * ⭐ The database refused, so the choice went onto the event inbox
 * (`core/inbox.ts`) and is applied in a minute or two. The reader is told it is
 * done, because it is: the queue holds it, and nothing they asked to stop is
 * sent once it lands.
 */
const Received = ({ done }: { done: string }) => (
  <PublicLayout title="Email preferences">
    <h1>Your email preferences</h1>
    <div class="flash">{DONE_MESSAGES[done] ?? 'Done.'}</div>
    <p class="lede">It can take a minute or two to show here.</p>
  </PublicLayout>
)

/**
 * The page while the database is too busy to read: no list of series, just
 * the choices that need none. Posting one lands in `Received` if it is still
 * busy, so the way out always works.
 */
const BusyChoices = (props: { token: string; fromMessage: string; scope: string; sequenceId: number | null }) => (
  <PublicLayout title="Email preferences">
    <h1>Your email preferences</h1>
    <p class="lede">We can't show your full settings right now. These still work.</p>
    <form method="post" action={`/p/${props.token}`}>
      <input type="hidden" name="m" value={props.fromMessage} />
      <input type="hidden" name="scope" value={props.scope} />
      {props.sequenceId ? (
        <div class="pref-item focus">
          <div class="txt">
            <div class="nm">The series this email came from</div>
          </div>
          <button class="btn accent" name="action" value={`leave:${props.sequenceId}`} type="submit">
            Stop just this series
          </button>
        </div>
      ) : null}
      <div class={props.sequenceId ? 'pref-item' : 'pref-item focus'}>
        <div class="txt">
          <div class="nm">The newsletter</div>
        </div>
        <button class={props.sequenceId ? 'btn sm' : 'btn accent'} name="action" value="unsub_broadcast" type="submit">
          Unsubscribe
        </button>
      </div>
      <div class="nuke">
        <button class="btn" name="action" value="unsub_all" type="submit">
          Unsubscribe from everything
        </button>
      </div>
    </form>
  </PublicLayout>
)

/**
 * Apply a choice now, or, when the database refuses, queue it and say so.
 * Returns the `done` marker, or null when it was queued. Throws only when the
 * database refused and there is no inbox to hold it.
 */
type Outcome = { kind: 'not_found' } | { kind: 'done'; done: string } | { kind: 'queued'; done: string }

async function applyOrQueue(env: Env, token: string, action: string, fromMessage: number | null): Promise<Outcome> {
  try {
    const { db, sub } = await loadByToken(env, token)
    if (!sub) return { kind: 'not_found' }
    return { kind: 'done', done: await applyPreferenceAction(db, sub, action, fromMessage) }
  } catch (err) {
    if (await enqueue(env, [{ kind: 'preference', token, action, fromMessage }])) return { kind: 'queued', done: doneFor(action) }
    throw err
  }
}

prefs.get('/p/:token', async (c) => {
  const token = c.req.param('token')
  const scope = parseScope(c.req.query('scope'))
  // The message this link came from, so an unsubscribe can be charged to it.
  const fromMessage = c.req.query('m') ?? ''
  const done = c.req.query('done')

  let page: Awaited<ReturnType<typeof readPage>>
  try {
    page = await readPage(c.env, token)
  } catch {
    // The database is refusing (most often a big send in its first minutes).
    // The way out must still work, so offer the choices that need no data.
    return c.html(
      <BusyChoices
        token={token}
        fromMessage={fromMessage}
        scope={c.req.query('scope') ?? ''}
        sequenceId={scope?.kind === 'sequence' ? scope.sequenceId : null}
      />,
      503,
    )
  }
  if (!page) return c.html(<NotFound />, 404)
  const { sub, rows, globallyOff } = page

  const focusId = scope?.kind === 'sequence' ? scope.sequenceId : null
  const ordered = [...rows].sort((a, b) =>
    a.sequenceId === focusId ? -1 : b.sequenceId === focusId ? 1 : 0,
  )

  return c.html(
    <PublicLayout title="Email preferences">
      <h1>Your email preferences</h1>
      <p class="lede">
        {sub.email}: choose exactly what you want. Leaving one series doesn't remove you from
        anything else.
      </p>

      {done && DONE_MESSAGES[done] ? <div class="flash">{DONE_MESSAGES[done]}</div> : null}

      {globallyOff ? (
        <div class="flash warn">
          You're currently unsubscribed from all email. Turn something back on below if you'd like.
        </div>
      ) : null}

      <form method="post" action={`/p/${sub.unsubToken}`}>
        <input type="hidden" name="m" value={fromMessage} />
        <input type="hidden" name="scope" value={c.req.query('scope') ?? ''} />
        {ordered.length > 0 ? (
          <>
            <h3 style="margin-bottom:6px">Series</h3>
            {ordered.map((r) => {
              const focused = r.sequenceId === focusId
              return (
                <div class={focused ? 'pref-item focus' : 'pref-item'}>
                  <div class="txt">
                    {focused ? <div class="tag-focus">You came here from this one</div> : null}
                    <div class="nm">{r.name}</div>
                    {r.description ? <div class="ds">{r.description}</div> : null}
                    {r.optedOut ? <div class="ds">Not receiving this.</div> : null}
                  </div>
                  {r.optedOut ? (
                    <button
                      class="btn sm"
                      name="action"
                      value={`rejoin:${r.sequenceId}`}
                      type="submit"
                    >
                      Rejoin
                    </button>
                  ) : (
                    <button
                      class={focused ? 'btn accent' : 'btn sm'}
                      name="action"
                      value={`leave:${r.sequenceId}`}
                      type="submit"
                    >
                      {focused ? 'Stop just this series' : 'Stop this'}
                    </button>
                  )}
                </div>
              )
            })}
          </>
        ) : null}

        <h3 style="margin:26px 0 6px">Newsletter</h3>
        <div class={scope?.kind === 'broadcast' ? 'pref-item focus' : 'pref-item'}>
          <div class="txt">
            {scope?.kind === 'broadcast' ? (
              <div class="tag-focus">You came here from this one</div>
            ) : null}
            <div class="nm">The newsletter</div>
            <div class="ds">Occasional broadcasts. Separate from any series above.</div>
          </div>
          {sub.status === 'unsubscribed' ? (
            <button class="btn sm" name="action" value="resub_broadcast" type="submit">
              Resubscribe
            </button>
          ) : (
            <button
              class={scope?.kind === 'broadcast' ? 'btn accent' : 'btn sm'}
              name="action"
              value="unsub_broadcast"
              type="submit"
            >
              Unsubscribe
            </button>
          )}
        </div>

        <div class="nuke">
          <p class="faint" style="margin-bottom:10px">
            Would rather not hear from us at all? This stops everything, including anything you
            join later.
          </p>
          <button class="btn" name="action" value="unsub_all" type="submit">
            Unsubscribe from everything
          </button>
        </div>
      </form>
    </PublicLayout>,
  )
})

prefs.post('/p/:token', async (c) => {
  const token = c.req.param('token')
  const form = await c.req.formData()
  const action = String(form.get('action') ?? '')
  const fromMessage = Number(form.get('m')) || null
  const scopeParam = String(form.get('scope') ?? '')

  const result = await applyOrQueue(c.env, token, action, fromMessage)
  if (result.kind === 'not_found') return c.html(<NotFound />, 404)
  if (result.kind === 'queued') return c.html(<Received done={result.done} />, 202)
  const done = result.done

  // POST-redirect-GET keeps it idempotent on refresh (SPEC 2a.5). Scope and the
  // originating message ride along so the page the reader lands back on still
  // highlights where they came from, and a second action still attributes.
  const carry = new URLSearchParams({ done })
  if (scopeParam) carry.set('scope', scopeParam)
  if (fromMessage) carry.set('m', String(fromMessage))
  return c.redirect(`/p/${token}?${carry}`, 303)
})

/**
 * RFC 8058 one-click, used by mail clients' own unsubscribe button.
 * Acts on the NARROW scope the email was sent under — a sequence email's
 * one-click leaves that sequence, not the whole list.
 */
prefs.all('/p/:token/one-click', async (c) => {
  const token = c.req.param('token')
  const scope = parseScope(c.req.query('scope'))
  const fromMessage = Number(c.req.query('m')) || null
  const action = scope?.kind === 'sequence' ? `leave:${scope.sequenceId}` : 'unsub_broadcast'

  const result = await applyOrQueue(c.env, token, action, fromMessage)
  if (result.kind === 'not_found') return c.html(<NotFound />, 404)
  // A 2xx either way: RFC 8058 clients only need to hear it was taken.
  if (result.kind === 'queued') return c.html(<Received done={result.done} />, 202)
  return c.redirect(`/p/${token}?done=${action === 'unsub_broadcast' ? 'unsub_broadcast' : 'left'}`, 303)
})
