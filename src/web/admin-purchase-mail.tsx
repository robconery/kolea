import type { FC } from 'hono/jsx'
import { Hono } from 'hono'
import {
  FALLBACK_SLUG,
  accountUrl,
  createTemplate,
  deleteTemplate,
  getTemplate,
  listTemplates,
  planPurchaseMail,
  purchasedItems,
  sendPurchaseMail,
  updateTemplate,
} from '../core/purchase-mail.ts'
import {
  KIND_LABELS,
  type TemplateRow,
  deleteProduct,
  getProduct,
  getPurchaseMailSettings,
  isPurchaseKind,
  isSignupMode,
  knownOfferSlugs,
  listProducts,
  normalizeOfferSlug,
  savePurchaseMailSettings,
  saveProduct,
} from '../core/purchase-config.ts'
import { recentPurchaseEvents } from '../core/purchase-events.ts'
import { previewHtml } from '../core/render.ts'
import { listSequences } from '../core/sequences.ts'
import { signupSecret } from '../core/signup-links.ts'
import { getDb } from '../db/index.ts'
import { PURCHASE_KINDS, type PurchaseKind, type SignupMode } from '../db/schema.ts'
import type { Env } from '../types.ts'
import {
  ComposeLayout,
  EditorHint,
  Flash,
  Layout,
  RichEditor,
  fmtDate,
  readEditorBody,
} from './layout.tsx'

/**
 * Purchase mail — the templates, and the deliberate act of sending one.
 *
 * Its own router rather than another thousand lines in `admin-campaigns.tsx`,
 * and mounted after `requireOperator` like every other admin screen.
 *
 * A template is written in the same composer a broadcast is written in: the body
 * is the page, the metadata sits in the right-hand rail. It is the same job —
 * writing an email — so it is deliberately not a different-shaped form.
 */
export const purchaseMailAdmin = new Hono<{ Bindings: Env }>()

const back = (msg: string, kind?: string) =>
  `/purchase-mail?flash=${encodeURIComponent(msg)}${kind ? `&kind=${kind}` : ''}`

/** The big subject field at the top of the sheet, as the broadcast composer has it. */
const Subject: FC<{ value?: string }> = ({ value }) => (
  <div class="compose-subject">
    <label class="hide-vis" for="subject">
      Subject
    </label>
    <input
      class="subj"
      id="subject"
      type="text"
      name="subject"
      value={value ?? ''}
      placeholder="Subject line"
      autocomplete="off"
      required
    />
  </div>
)

type SequenceOption = { id: number; name: string; isActive: boolean }

/** `inherit`, `none`, or `seq:<id>`, as one select. */
function signupValue(mode: SignupMode, id: number | null): string {
  return mode === 'sequence' && id ? `seq:${id}` : mode === 'sequence' ? 'none' : mode
}

/** The inverse of `signupValue`, from a form. Anything unrecognised is `inherit`. */
export function readSignup(raw: unknown): { signupMode: SignupMode; signupSequenceId: number | null } {
  const value = String(raw ?? '')
  const m = /^seq:(\d+)$/.exec(value)
  if (m) return { signupMode: 'sequence', signupSequenceId: Number(m[1]) }
  return { signupMode: isSignupMode(value) && value !== 'sequence' ? value : 'inherit', signupSequenceId: null }
}

function readIds(values: unknown[]): number[] {
  return [...new Set(values.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0))]
}

/** The signup sequence picker. `inheritLabel` says what inheriting means where it is shown. */
export const SignupSelect: FC<{
  name?: string
  value: string
  sequences: SequenceOption[]
  inheritLabel: string
}> = ({ name = 'signup', value, sequences, inheritLabel }) => (
  <select name={name} aria-label="Signup sequence">
    <option value="inherit" selected={value === 'inherit'}>
      {inheritLabel}
    </option>
    <option value="none" selected={value === 'none'}>
      No sequence: newsletter only
    </option>
    {sequences.map((q) => (
      <option value={`seq:${q.id}`} selected={value === `seq:${q.id}`}>
        {q.name}
        {q.isActive ? '' : ' (paused)'}
      </option>
    ))}
  </select>
)

/** Checkboxes, one per sequence. Plain HTML so it works with no script. */
export const StopList: FC<{ name?: string; checked: number[]; sequences: SequenceOption[] }> = ({
  name = 'stop',
  checked,
  sequences,
}) =>
  sequences.length === 0 ? (
    <p class="faint" style="margin:0">
      No sequences yet.
    </p>
  ) : (
    <div>
      {sequences.map((q) => (
        <label style="text-transform:none;letter-spacing:0;font-size:13px;color:var(--muted);display:flex;gap:9px;align-items:flex-start;margin:0 0 6px">
          <input
            type="checkbox"
            name={name}
            value={String(q.id)}
            checked={checked.includes(q.id)}
            style="width:auto;margin-top:3px"
          />
          <span>{q.name}</span>
        </label>
      ))}
    </div>
  )

const Check: FC<{ name: string; checked: boolean; label: string }> = ({ name, checked, label }) => (
  <label style="text-transform:none;letter-spacing:0;font-size:13px;color:var(--muted);display:flex;gap:9px;align-items:flex-start;margin:0 0 6px">
    <input type="checkbox" name={name} value="1" checked={checked} style="width:auto;margin-top:3px" />
    <span>{label}</span>
  </label>
)

/** The right-hand rail. Identical on new and edit, so the screen doesn't move under you. */
const Side: FC<{
  t?: TemplateRow
  account: string | null
  sequences: SequenceOption[]
  linksOn: boolean
}> = ({ t, account, sequences, linksOn }) => {
  const isFallback = t?.offerSlug === FALLBACK_SLUG
  return (
    <>
      <div class="side-sec">
        <h3>Applies to</h3>
        <select name="kind" aria-label="Kind">
          <option value="" selected={!t?.kind}>
            One offer, or * for everything else
          </option>
          {PURCHASE_KINDS.map((k) => (
            <option value={k} selected={t?.kind === k}>
              Every {KIND_LABELS[k].toLowerCase()}
            </option>
          ))}
        </select>
        <input
          type="text"
          name="offerSlug"
          value={t?.kind ? '' : (t?.offerSlug ?? '')}
          placeholder="field-guide, or *"
          autocomplete="off"
          style="margin-top:8px"
        />
        <p class="faint" style="margin:8px 0 0">
          Pick a kind to write one mail for every product of that kind (set each product's kind on{' '}
          <a href="/purchase-mail/products">Products</a>), or type one offer slug. Use{' '}
          <span class="mono">*</span> for the mail that catches everything else.
        </p>
      </div>

      <div class="side-sec">
        <h3>Name</h3>
        <input
          type="text"
          name="name"
          value={t?.name ?? ''}
          placeholder="Course welcome"
          required
          autocomplete="off"
        />
        <p class="faint" style="margin:8px 0 0">
          Yours, for the list. Never shown to a buyer.
        </p>
      </div>

      <div class="side-sec">
        <h3>Sending</h3>
        <Check name="isActive" checked={t?.isActive ?? true} label="Active" />
        <Check name="autoSend" checked={t?.autoSend ?? true} label="Send automatically when the store reports a purchase" />
        <Check name="sendOnManual" checked={t?.sendOnManual ?? true} label="…including orders entered by hand on the store" />
        <p class="faint" style="margin:10px 0 0">
          Inactive falls back to the <span class="mono">*</span> template rather than sending
          nothing. Kōlea's own Stripe sales never send by themselves; use the button on the sale.
        </p>
      </div>

      <div class="side-sec">
        <h3>Signup link</h3>
        <SignupSelect
          value={signupValue(t?.signupMode ?? 'inherit', t?.signupSequenceId ?? null)}
          sequences={sequences}
          inheritLabel={isFallback ? 'No sequence (default)' : 'Same as the * template'}
        />
        <p class="faint" style="margin:8px 0 0">
          The sequence <span class="mono">{'{{signup_link}}'}</span> starts when the buyer clicks
          it. They join the newsletter either way, and never re-run a sequence they were already in.
          {linksOn ? null : (
            <>
              {' '}
              <strong>Off:</strong> set <span class="mono">SIGNUP_LINK_SECRET</span> to turn links on.
            </>
          )}
        </p>
      </div>

      <div class="side-sec">
        <h3>Stop on purchase</h3>
        <StopList checked={t?.stopSequenceIds ?? []} sequences={sequences} />
        <p class="faint" style="margin:8px 0 0">
          Buying this ends the buyer's place in these sequences: the pitch for what they now own.
        </p>
      </div>

      <div class="side-sec">
        <h3>Thank-you page</h3>
        <input
          type="text"
          name="landingTitle"
          value={t?.landingTitle ?? ''}
          placeholder="You're in, {{first_name}}"
          autocomplete="off"
          aria-label="Thank-you page title"
        />
        <textarea
          name="landingBodyMd"
          rows={5}
          placeholder="Thanks for signing up. {{sequence_name}} starts today."
          aria-label="Thank-you page text"
          style="margin-top:8px"
        >
          {t?.landingBodyMd ?? ''}
        </textarea>
        <p class="faint" style="margin:8px 0 0">
          Shown after the signup link is clicked. Markdown, with{' '}
          <span class="mono">{'{{first_name}}'}</span> and{' '}
          <span class="mono">{'{{sequence_name}}'}</span>. Blank uses the{' '}
          <span class="mono">*</span> template's, then a plain default.
        </p>
      </div>

      <div class="side-sec">
        <h3>Placeholders</h3>
        <p class="faint" style="margin:0">
          <span class="mono">{'{{first_name}}'}</span> <span class="mono">{'{{name}}'}</span>{' '}
          <span class="mono">{'{{email}}'}</span>
          <br />
          <span class="mono">{'{{offer_name}}'}</span> — what they bought (the top item)
          <br />
          <span class="mono">{'{{other_items}}'}</span> — "and X, Y", empty for one item
          <br />
          <span class="mono">{'{{access_url}}'}</span> — where it opens, from the store
          <br />
          <span class="mono">{'{{account_url}}'}</span> —{' '}
          {account ?? <>empty until <span class="mono">ACCOUNT_URL</span> is set</>}
          <br />
          <span class="mono">{'{{downloads}}'}</span> — their files, empty when none
          <br />
          <span class="mono">{'{{discord_url}}'}</span> — the invite below
          <br />
          <span class="mono">{'{{signup_link}}'}</span> — the one-click join link
        </p>
        <p class="faint" style="margin:10px 0 0">
          These work in the subject line too.
        </p>
      </div>

      <div class="side-sec">
        <h3>Discord</h3>
        <input
          type="url"
          name="discordInviteUrl"
          value={t?.discordInviteUrl ?? ''}
          placeholder="https://discord.gg/…"
          autocomplete="off"
        />
        <p class="faint" style="margin:8px 0 0">
          Optional. Leave it blank and <span class="mono">{'{{discord_url}}'}</span> resolves to
          nothing.
        </p>
      </div>

      <div class="side-sec">
        <h3>Writing</h3>
        <EditorHint />
      </div>
    </>
  )
}

/** Everything the rail posts, read once for create and update alike. */
function readTemplateForm(form: FormData) {
  const kindRaw = String(form.get('kind') ?? '')
  return {
    kind: isPurchaseKind(kindRaw) ? kindRaw : null,
    offerSlug: String(form.get('offerSlug') ?? ''),
    name: String(form.get('name') ?? ''),
    subject: String(form.get('subject') ?? ''),
    discordInviteUrl: String(form.get('discordInviteUrl') ?? ''),
    isActive: form.get('isActive') === '1',
    autoSend: form.get('autoSend') === '1',
    sendOnManual: form.get('sendOnManual') === '1',
    ...readSignup(form.get('signup')),
    stopSequenceIds: readIds(form.getAll('stop')),
    landingTitle: String(form.get('landingTitle') ?? ''),
    landingBodyMd: String(form.get('landingBodyMd') ?? ''),
  }
}

/** How a template names itself in a list. */
function templateLabel(t: TemplateRow): string {
  if (t.kind) return `Every ${KIND_LABELS[t.kind].toLowerCase()}`
  return t.offerSlug === FALLBACK_SLUG ? '* (fallback)' : t.offerSlug
}

// ───────────────────────────────────────────────── the list

purchaseMailAdmin.get('/purchase-mail', async (c) => {
  const db = getDb(c.env)
  const rows = await listTemplates(db)
  const hasFallback = rows.some((r) => r.offerSlug === FALLBACK_SLUG && r.isActive)
  const settings = await getPurchaseMailSettings(db)
  const events = await recentPurchaseEvents(db, 15)
  const linksOn = Boolean(signupSecret(c.env))

  return c.html(
    <Layout title="Purchase mail" nav="pmail">
      <div class="head">
        <div>
          <h1>Purchase mail</h1>
          <div class="sub">What somebody is told after they buy. One template per offer.</div>
        </div>
        <div class="actions">
          <a class="btn" href="/purchase-mail/products">
            Products
          </a>
          <a class="btn primary" href="/purchase-mail/new">
            New template
          </a>
        </div>
      </div>

      <Flash msg={c.req.query('flash')} kind={c.req.query('kind')} />

      <div class="card">
        <div class="card-b">
          <div class="note">
            <strong>Sent when your store says so.</strong> A purchase event posted to{' '}
            <span class="mono">POST /api/purchases</span> sends the matching template by itself,{' '}
            {settings.delayMinutes} minutes later, one mail per checkout. Kōlea's own Stripe
            webhook records the sale and stops: for those, the thank-you is a button on the sale.
            These are transactional: no unsubscribe footer, no tracking, and only a hard bounce or
            a spam complaint can stop one — somebody who left the newsletter still gets told what
            they just bought.
          </div>
          {linksOn ? null : (
            <div class="note warn" style="margin-top:12px">
              Signup links are off: <span class="mono">{'{{signup_link}}'}</span> is empty until{' '}
              <span class="mono">SIGNUP_LINK_SECRET</span> is set.
            </div>
          )}
          {hasFallback ? null : (
            <div class="note warn" style="margin-top:12px">
              There is no active <span class="mono">*</span> template. Any sale whose offer has no
              template of its own cannot be sent at all until one exists.
            </div>
          )}
        </div>
      </div>

      <div class="card">
        <div class="card-h">
          <h2>Templates</h2>
          <span class="pill">{rows.length}</span>
        </div>
        <div class="card-b flush">
          {rows.length === 0 ? (
            <div class="empty">
              <p>No templates yet.</p>
              <p class="faint">
                Start with the <span class="mono">*</span> fallback, then add one per offer that
                needs its own voice.
              </p>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Offer</th>
                  <th>Name</th>
                  <th>Subject</th>
                  <th>Updated</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((t) => (
                  <tr style={t.isActive ? '' : 'opacity:.55'}>
                    <td>
                      <a href={`/purchase-mail/${t.id}`} class={t.kind ? '' : 'mono'}>
                        {templateLabel(t)}
                      </a>
                      {t.isActive ? null : <div class="faint">inactive</div>}
                      {t.isActive && !t.autoSend ? <div class="faint">by hand only</div> : null}
                    </td>
                    <td>{t.name}</td>
                    <td class="faint">{t.subject}</td>
                    <td class="faint">{fmtDate(t.updatedAt ?? t.createdAt)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div class="card">
        <div class="card-h">
          <h2>Timing</h2>
        </div>
        <div class="card-b">
          <form method="post" action="/purchase-mail/settings" class="row" style="gap:16px;align-items:flex-end">
            <label>
              Wait before sending (minutes)
              <input type="number" name="delayMinutes" min="0" max="1440" value={String(settings.delayMinutes)} />
            </label>
            <label>
              Skip events older than (hours)
              <input type="number" name="maxAgeHours" min="1" max="720" value={String(settings.maxAgeHours)} />
            </label>
            <button class="btn">Save</button>
          </form>
          <p class="faint" style="margin:10px 0 0">
            The wait lets your store's own receipt land first, and folds a second checkout by the
            same buyer into one mail. An event older than the cut-off still records the sale but
            sends nothing: a replayed backlog should not thank people for last month.
          </p>
        </div>
      </div>

      <div class="card">
        <div class="card-h">
          <h2>What the store told us</h2>
          <span class="pill">{events.length}</span>
        </div>
        <div class="card-b flush">
          {events.length === 0 ? (
            <div class="empty">
              <p>No purchase events yet.</p>
              <p class="faint">
                Mint a key with the <span class="mono">purchases</span> scope on{' '}
                <a href="/settings/agents">Agents &amp; keys</a> and point your store at{' '}
                <span class="mono">POST /api/purchases</span>.
              </p>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Checkout</th>
                  <th>Event</th>
                  <th>Buyer</th>
                  <th>Offer</th>
                  <th>Outcome</th>
                </tr>
              </thead>
              <tbody>
                {events.map((e) => (
                  <tr>
                    <td class="mono">{e.orderId}</td>
                    <td>{e.event}</td>
                    <td class="mono">{e.email}</td>
                    <td class="mono">{e.offerSlug}</td>
                    <td>
                      {e.status}
                      {e.reason ? <div class="faint">{e.reason}</div> : null}
                      {e.status === 'scheduled' && e.mailDueAt ? (
                        <div class="faint">sends {fmtDate(e.mailDueAt)}</div>
                      ) : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>
    </Layout>,
  )
})

purchaseMailAdmin.post('/purchase-mail/settings', async (c) => {
  const form = await c.req.formData()
  const saved = await savePurchaseMailSettings(getDb(c.env), {
    delayMinutes: form.get('delayMinutes'),
    maxAgeHours: form.get('maxAgeHours'),
  })
  return c.redirect(
    back(`Saved. Mail waits ${saved.delayMinutes} minutes; events older than ${saved.maxAgeHours} hours send nothing.`),
  )
})

// ───────────────────────────────────────────────── new

purchaseMailAdmin.get('/purchase-mail/new', async (c) =>
  c.html(
    <ComposeLayout
      title="New purchase mail"
      nav="pmail"
      action="/purchase-mail"
      back="/purchase-mail"
      backLabel="Back to purchase mail"
      heading="New purchase mail"
      sub={<>nothing is sent until you press the button on a sale</>}
      actions={
        // Ctrl-S / ⌘S presses this one (client/composer.ts): no autosave here.
        <button class="btn primary" data-save-shortcut>
          Save
        </button>
      }
      side={
        <Side
          account={accountUrl(c.env)}
          sequences={await listSequences(getDb(c.env))}
          linksOn={Boolean(signupSecret(c.env))}
        />
      }
      foot={
        <>
          <FootNote msg={c.req.query('flash')} kind={c.req.query('kind')} />
          <button class="btn primary">Save</button>
        </>
      }
    >
      <Subject />
      <RichEditor bare />
    </ComposeLayout>,
  ),
)

const FootNote = ({ msg, kind }: { msg?: string; kind?: string }) =>
  msg ? <span class={kind === 'warn' ? 'foot-warn' : 'faint'}>{msg}</span> : null

purchaseMailAdmin.post('/purchase-mail', async (c) => {
  const db = getDb(c.env)
  const form = await c.req.formData()
  const { bodyJson, bodyMd } = readEditorBody(form)

  const id = await createTemplate(db, { ...readTemplateForm(form), bodyJson, bodyMd })

  if (!id) {
    return c.redirect(
      back(
        'That did not save. Either the offer, name or subject was empty, or that offer or kind already has a template.',
        'warn',
      ),
    )
  }
  return c.redirect(`/purchase-mail/${id}?flash=${encodeURIComponent('Saved.')}`)
})

// ───────────────────────────────────────────────── products

/**
 * What kind each product is, and any per-product override. Registered above
 * `/purchase-mail/:id`, which would otherwise read "products" as an id.
 */
purchaseMailAdmin.get('/purchase-mail/products', async (c) => {
  const db = getDb(c.env)
  const [slugs, mapped, templates, seqs] = await Promise.all([
    knownOfferSlugs(db),
    listProducts(db),
    listTemplates(db),
    listSequences(db),
  ])
  const bySlug = new Map(mapped.map((p) => [p.offerSlug, p]))
  const templateName = new Map(templates.map((t) => [t.id, t.name]))
  const seqName = new Map(seqs.map((q) => [q.id, q.name]))

  return c.html(
    <Layout title="Products" nav="pmail">
      <div class="head">
        <div>
          <h1>Products</h1>
          <div class="sub">What kind each thing you sell is, so it gets the right purchase mail.</div>
        </div>
        <a class="btn" href="/purchase-mail">
          Back to purchase mail
        </a>
      </div>

      <Flash msg={c.req.query('flash')} kind={c.req.query('kind')} />

      <div class="card">
        <div class="card-b">
          <div class="note">
            A product's mail is its own template if you pick one, else a template keyed to its
            slug, else the template for its kind, else <span class="mono">*</span>. Its signup
            sequence and stop list come from the same template unless you override them here. The
            slugs below are every one Kōlea has seen: in your store's purchase events, on sales,
            and in the Stripe catalog.
          </div>
        </div>
      </div>

      <div class="card">
        <div class="card-h">
          <h2>Offer slugs</h2>
          <span class="pill">{slugs.length}</span>
        </div>
        <div class="card-b flush">
          {slugs.length === 0 ? (
            <div class="empty">
              <p>No offer slugs seen yet.</p>
              <p class="faint">They appear here as your store posts purchase events. Or add one below.</p>
            </div>
          ) : (
            <table>
              <thead>
                <tr>
                  <th>Offer</th>
                  <th>Kind</th>
                  <th>Mail</th>
                  <th>Signup</th>
                  <th>Sends</th>
                </tr>
              </thead>
              <tbody>
                {slugs.map((slug) => {
                  const p = bySlug.get(slug)
                  return (
                    <tr>
                      <td>
                        <a class="mono" href={`/purchase-mail/products/${slug}`}>
                          {slug}
                        </a>
                      </td>
                      <td>{p?.kind ? KIND_LABELS[p.kind] : <span class="faint">not set</span>}</td>
                      <td class="faint">
                        {p?.templateId ? (templateName.get(p.templateId) ?? 'deleted') : 'by kind'}
                      </td>
                      <td class="faint">
                        {!p || p.signupMode === 'inherit'
                          ? 'from the template'
                          : p.signupMode === 'none'
                            ? 'newsletter only'
                            : (seqName.get(p.signupSequenceId ?? 0) ?? 'deleted sequence')}
                      </td>
                      <td class="faint">{p && !p.autoSend ? 'by hand only' : 'automatically'}</td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <div class="card">
        <div class="card-b">
          <form method="get" action="/purchase-mail/products/go" class="row" style="gap:12px;align-items:flex-end">
            <label>
              Set up a slug that hasn't sold yet
              <input type="text" name="slug" placeholder="new-course" autocomplete="off" required />
            </label>
            <button class="btn">Set up</button>
          </form>
        </div>
      </div>
    </Layout>,
  )
})

purchaseMailAdmin.get('/purchase-mail/products/go', (c) => {
  const slug = normalizeOfferSlug(c.req.query('slug') ?? '')
  return c.redirect(slug ? `/purchase-mail/products/${slug}` : '/purchase-mail/products')
})

purchaseMailAdmin.get('/purchase-mail/products/:slug', async (c) => {
  const db = getDb(c.env)
  const slug = normalizeOfferSlug(c.req.param('slug'))
  if (!slug) return c.notFound()
  const [p, templates, seqs] = await Promise.all([getProduct(db, slug), listTemplates(db), listSequences(db)])
  const inheritStops = !p || p.stopSequenceIds === null

  return c.html(
    <Layout title={slug} nav="pmail">
      <div class="head">
        <div>
          <h1 class="mono">{slug}</h1>
          <div class="sub">Its kind, and anything this one product does differently.</div>
        </div>
        <a class="btn" href="/purchase-mail/products">
          Back to products
        </a>
      </div>

      <Flash msg={c.req.query('flash')} kind={c.req.query('kind')} />

      <form method="post" action={`/purchase-mail/products/${slug}`}>
        <div class="card">
          <div class="card-b">
            <label>
              Kind
              <select name="kind" aria-label="Kind">
                <option value="" selected={!p?.kind}>
                  Not set
                </option>
                {PURCHASE_KINDS.map((k) => (
                  <option value={k} selected={p?.kind === k}>
                    {KIND_LABELS[k]}
                  </option>
                ))}
              </select>
            </label>

            <label style="margin-top:14px">
              Purchase mail
              <select name="templateId" aria-label="Purchase mail template">
                <option value="" selected={!p?.templateId}>
                  The template for its kind (or *)
                </option>
                {templates.map((t) => (
                  <option value={String(t.id)} selected={p?.templateId === t.id}>
                    {t.name} ({templateLabel(t)})
                  </option>
                ))}
              </select>
            </label>

            <label style="margin-top:14px">
              Signup sequence
              <SignupSelect
                value={signupValue(p?.signupMode ?? 'inherit', p?.signupSequenceId ?? null)}
                sequences={seqs}
                inheritLabel="Whatever the template says"
              />
            </label>

            <div style="margin-top:14px">
              <div style="font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:var(--muted);margin-bottom:6px">
                Stop on purchase
              </div>
              <Check name="stopInherit" checked={inheritStops} label="Whatever the template says" />
              <p class="faint" style="margin:4px 0 8px">Or untick that and choose exactly:</p>
              <StopList checked={p?.stopSequenceIds ?? []} sequences={seqs} />
            </div>

            <div style="margin-top:14px">
              <Check name="autoSend" checked={p?.autoSend ?? true} label="Send its purchase mail automatically" />
            </div>
          </div>
        </div>
        <div class="row" style="gap:10px">
          <button class="btn primary">Save</button>
          {p ? (
            <button class="btn danger sm" form="reset-product">
              Reset to defaults
            </button>
          ) : null}
        </div>
      </form>
      <form id="reset-product" method="post" action={`/purchase-mail/products/${slug}/delete`} hidden />
    </Layout>,
  )
})

purchaseMailAdmin.post('/purchase-mail/products/:slug', async (c) => {
  const db = getDb(c.env)
  const slug = normalizeOfferSlug(c.req.param('slug'))
  const form = await c.req.formData()
  const kindRaw = String(form.get('kind') ?? '')
  const templateId = Number(form.get('templateId') ?? '')
  const id = await saveProduct(db, slug, {
    kind: isPurchaseKind(kindRaw) ? (kindRaw as PurchaseKind) : null,
    templateId: Number.isSafeInteger(templateId) && templateId > 0 ? templateId : null,
    ...readSignup(form.get('signup')),
    stopSequenceIds: form.get('stopInherit') === '1' ? null : readIds(form.getAll('stop')),
    autoSend: form.get('autoSend') === '1',
  })
  if (!id) return c.redirect('/purchase-mail/products?flash=That%20slug%20is%20empty.&kind=warn')
  return c.redirect(`/purchase-mail/products/${slug}?flash=${encodeURIComponent('Saved.')}`)
})

purchaseMailAdmin.post('/purchase-mail/products/:slug/delete', async (c) => {
  await deleteProduct(getDb(c.env), c.req.param('slug'))
  return c.redirect(`/purchase-mail/products?flash=${encodeURIComponent('Reset to defaults.')}`)
})

// ───────────────────────────────────────────────── one template

purchaseMailAdmin.get('/purchase-mail/:id', async (c) => {
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  const t = await getTemplate(db, id)
  if (!t) return c.notFound()

  return c.html(
    <ComposeLayout
      title={t.name}
      nav="pmail"
      action={`/purchase-mail/${id}`}
      recordId={id}
      back="/purchase-mail"
      backLabel="Back to purchase mail"
      heading={t.name || 'Untitled'}
      sub={
        <>
          <span class={t.kind ? '' : 'mono'}>{templateLabel(t)}</span>
          {t.isActive ? null : ' · inactive'}
        </>
      }
      actions={
        // Ctrl-S / ⌘S presses this one (client/composer.ts): no autosave here.
        <button class="btn primary" data-save-shortcut>
          Save
        </button>
      }
      side={
        <Side
          t={t}
          account={accountUrl(c.env)}
          sequences={await listSequences(db)}
          linksOn={Boolean(signupSecret(c.env))}
        />
      }
      foot={
        <>
          <FootNote msg={c.req.query('flash')} kind={c.req.query('kind')} />
          <button class="btn danger sm" form="delete-template">
            Delete
          </button>
          <button class="btn primary">Save</button>
        </>
      }
      // Deleting posts somewhere else, so it is its own form reached by id —
      // forms cannot nest.
      extra={<form id="delete-template" method="post" action={`/purchase-mail/${id}/delete`} hidden />}
    >
      <Subject value={t.subject} />
      <RichEditor bare json={t.bodyJson} md={t.bodyMd ?? ''} />
    </ComposeLayout>,
  )
})

purchaseMailAdmin.post('/purchase-mail/:id', async (c) => {
  const db = getDb(c.env)
  const id = Number(c.req.param('id'))
  if (!(await getTemplate(db, id))) return c.notFound()

  const form = await c.req.formData()
  const { bodyJson, bodyMd } = readEditorBody(form)

  await updateTemplate(db, id, { ...readTemplateForm(form), bodyJson, bodyMd })

  return c.redirect(`/purchase-mail/${id}?flash=${encodeURIComponent('Saved.')}`)
})

purchaseMailAdmin.post('/purchase-mail/:id/delete', async (c) => {
  const db = getDb(c.env)
  await deleteTemplate(db, Number(c.req.param('id')))
  return c.redirect(back('Template deleted.'))
})

// ───────────────────────────────────────────────── sending one

/**
 * The preview. Everything the send would do, shown before it does any of it —
 * which template matched, what the buyer is credited with owning, and the body
 * with the merge values already resolved.
 */
purchaseMailAdmin.get('/sales/:id/thanks', async (c) => {
  const db = getDb(c.env)
  const saleId = Number(c.req.param('id'))
  const planned = await planPurchaseMail(c.env, db, saleId)
  const items = await purchasedItems(db, saleId)

  return c.html(
    <Layout title="Send the thank-you" nav="sales">
      <div class="head">
        <div>
          <h1>Send the thank-you</h1>
          <div class="sub">Sale #{saleId}</div>
        </div>
        <a class="btn" href="/sales">
          Back to sales
        </a>
      </div>

      <Flash msg={c.req.query('flash')} kind={c.req.query('kind')} />

      {!planned.ok ? (
        <div class="card">
          <div class="card-b">
            <div class="note warn">{planned.reason}</div>
          </div>
        </div>
      ) : (
        <>
          <div class="card">
            <div class="card-h">
              <h2>What would go out</h2>
            </div>
            <div class="card-b">
              <table>
                <tbody>
                  <tr>
                    <td>To</td>
                    <td class="mono">{planned.plan.to}</td>
                  </tr>
                  <tr>
                    <td>Template</td>
                    <td>
                      <a href={`/purchase-mail/${planned.plan.template.id}`}>
                        {planned.plan.template.name}
                      </a>{' '}
                      <span class="faint mono">
                        (
                        {planned.plan.matchedSlug === FALLBACK_SLUG
                          ? 'fallback'
                          : planned.plan.matchedSlug}
                        )
                      </span>
                    </td>
                  </tr>
                  <tr>
                    <td>Subject</td>
                    <td>{planned.plan.subject}</td>
                  </tr>
                  <tr>
                    <td>They bought</td>
                    <td>
                      {items.map((i) => (
                        <div>
                          {i.title} <span class="faint mono">{i.sku ?? 'no sku'}</span>
                          {i.file ? <span class="faint"> · has a download</span> : null}
                        </div>
                      ))}
                    </td>
                  </tr>
                </tbody>
              </table>

              {planned.plan.alreadySentMessageId ? (
                <div class="note warn" style="margin-top:14px">
                  This sale was already thanked in message #{planned.plan.alreadySentMessageId}.
                  Sending again is deliberate.
                </div>
              ) : null}
            </div>
          </div>

          <div class="card">
            <div class="card-h">
              <h2>The body</h2>
            </div>
            <div class="card-b">
              <div
                class="paper"
                // biome-ignore lint/security/noDangerouslySetInnerHtml: our own renderer, same one the wire uses
                dangerouslySetInnerHTML={{
                  __html: previewHtml(planned.plan.bodyJson, planned.plan.bodyMd ?? ''),
                }}
              />
              <p class="faint" style="margin:14px 0 0">
                Merge values shown as a sample reader would see them. The real send resolves them
                against this buyer.
              </p>
            </div>
          </div>

          <div class="card">
            <div class="card-b">
              <form method="post" action={`/sales/${saleId}/thanks`}>
                <button class="btn primary">
                  {planned.plan.alreadySentMessageId ? 'Send it again' : 'Send it'}
                </button>
                {planned.plan.alreadySentMessageId ? (
                  <input type="hidden" name="resend" value="1" />
                ) : null}
              </form>
              <p class="faint" style="margin:12px 0 0">
                This mails {planned.plan.to}. It is a real send.
              </p>
            </div>
          </div>
        </>
      )}
    </Layout>,
  )
})

purchaseMailAdmin.post('/sales/:id/thanks', async (c) => {
  const db = getDb(c.env)
  const saleId = Number(c.req.param('id'))

  // A send must not 500 on a malformed request. `formData()` throws when the
  // body carries no content type, and the only thing read from it is an opt-in
  // flag whose safe reading is "no".
  let resend = false
  try {
    resend = (await c.req.formData()).get('resend') === '1'
  } catch {
    resend = false
  }

  const result = await sendPurchaseMail(c.env, db, saleId, { resend })

  return c.redirect(
    result.ok
      ? `/sales?flash=${encodeURIComponent(`Sent to ${result.to}.`)}`
      : `/sales/${saleId}/thanks?flash=${encodeURIComponent(result.reason)}&kind=warn`,
  )
})
