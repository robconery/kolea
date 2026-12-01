import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { Context } from 'hono'
import {
  type SignupLinkRow,
  checkNonce,
  confirmSignup,
  findSignupLink,
  landingFor,
  maskEmail,
  mintNonce,
  signupSecret,
} from '../core/signup-links.ts'
import { getDb } from '../db/index.ts'
import { sequences, subscribers } from '../db/schema.ts'
import type { Env } from '../types.ts'
import { PublicLayout } from './layout.tsx'

/**
 * ⭐ `/j/:token` — the one-click signup link from a purchase mail.
 *
 * Public, outside `requireOperator` (it arrives in a buyer's inbox, where there
 * is no Access login): the token is the whole credential, and production needs
 * a Cloudflare Access **Bypass** for `/j/*`.
 *
 * GET never changes anything. Mail scanners, link previewers and prefetchers
 * fetch every URL in a message, and a link that subscribed on GET would
 * subscribe every buyer whose company runs one. So the page renders a single
 * button, and the subscribing is a POST.
 *
 * To make that still feel like one click, the page carries a few lines of
 * script that press the button for the reader once a person is evidently
 * there: the tab is visible, at least DWELL_MS have passed since it loaded,
 * and a trusted pointer, touch, wheel, scroll or key event has arrived. Load
 * alone never does it, and neither does `focus` (a headless browser can fire
 * it without anybody present). With no script, or no sign of a person, the
 * button is still there and works.
 *
 * The POST must carry a nonce this Worker minted when it rendered the page in
 * the last day, and a browser that says the request came from another site is
 * refused. Neither replaces the token; both keep a blind POST from acting.
 */
export const signupLinkPages = new Hono<{ Bindings: Env }>()

/** Long enough that a page load plus an incidental event is not a person; short enough to go unnoticed. */
const DWELL_MS = 600

function guard(c: Context<{ Bindings: Env }>) {
  // The token is in the path: keep it out of caches, crawlers and other
  // sites' referrers. `same-origin` rather than `no-referrer`: with
  // `no-referrer` a browser sends `Origin: null` on the page's own form POST,
  // and the same-site check below could no longer tell it from a stranger's.
  c.header('Cache-Control', 'no-store')
  c.header('Referrer-Policy', 'same-origin')
  c.header('X-Robots-Tag', 'noindex, nofollow')
}

const NotRecognised = () => (
  <PublicLayout title="Link not recognised">
    <h1>This link isn't active</h1>
    <p class="lede">
      It may have expired, or the order it came with was refunded. Nothing has changed on your
      account. If you think this is a mistake, reply to the email it came in and we'll sort it out.
    </p>
  </PublicLayout>
)

const Blocked = () => (
  <PublicLayout title="Let's sort this out">
    <h1>We couldn't sign you up from here</h1>
    <p class="lede">
      Mail to this address has bounced or been stopped before, so this link can't turn it back on
      by itself. Reply to the email this link came in and we'll sort it out.
    </p>
  </PublicLayout>
)

async function thanks(c: Context<{ Bindings: Env }>, link: SignupLinkRow) {
  const db = getDb(c.env)
  const seq = link.sequenceId
    ? await db.select({ name: sequences.name }).from(sequences).where(eq(sequences.id, link.sequenceId)).get()
    : undefined
  const landing = await landingFor(db, link, seq?.name ?? null)
  return c.html(
    <PublicLayout title={landing.title}>
      <h1 data-signup-done="">{landing.title}</h1>
      {/* Operator-written markdown with the reader's values escaped (`landingFor`). */}
      <div class="lede" dangerouslySetInnerHTML={{ __html: landing.bodyHtml }} />
    </PublicLayout>,
  )
}

/**
 * The script. Kept tiny and dependency-free, as the only JavaScript on any
 * reader page besides the site's beacon. `isTrusted` rules out events another
 * script dispatched; the dwell and visibility checks rule out a tab that was
 * prerendered or opened in the background by a scanner.
 */
const AUTO_CONFIRM = `(function(){
var f=document.getElementById('signup-form');if(!f)return;
var t0=Date.now(),done=false,DWELL=${DWELL_MS};
function go(e){
  if(done||(e&&e.isTrusted===false))return;
  if(document.visibilityState!=='visible')return;
  var wait=DWELL-(Date.now()-t0);
  if(wait>0){setTimeout(function(){go()},wait);return;}
  done=true;f.setAttribute('data-auto','1');
  var b=f.querySelector('button');if(b){b.disabled=true;b.textContent='Signing you up…';}
  f.submit();
}
['pointermove','pointerdown','touchstart','wheel','scroll','keydown'].forEach(function(n){
  window.addEventListener(n,go,{passive:true});
});
})();`

async function confirmPage(c: Context<{ Bindings: Env }>, link: SignupLinkRow, token: string, note?: string) {
  const db = getDb(c.env)
  const secret = signupSecret(c.env)!
  const sub = await db
    .select({ email: subscribers.email })
    .from(subscribers)
    .where(eq(subscribers.id, link.subscriberId))
    .get()
  const nonce = await mintNonce(secret, link.id)
  return c.html(
    <PublicLayout title="Join the list">
      <h1>One click and you're on the list</h1>
      <p class="lede">
        This signs up <strong>{maskEmail(sub?.email ?? '')}</strong>, the address you bought with.
        You can leave any time from the link at the foot of every email.
      </p>
      {note ? <div class="flash">{note}</div> : null}
      <form id="signup-form" method="post" action={`/j/${token}`}>
        <input type="hidden" name="nonce" value={nonce} />
        <button class="btn accent" type="submit">
          Yes, sign me up
        </button>
      </form>
      <script dangerouslySetInnerHTML={{ __html: AUTO_CONFIRM }} />
    </PublicLayout>,
  )
}

signupLinkPages.get('/j/:token', async (c) => {
  guard(c)
  const token = c.req.param('token')
  const link = await findSignupLink(c.env, getDb(c.env), token)
  if (!link || link.revokedAt) return c.html(<NotRecognised />, 404)
  // Used already: the thank-you again, and nothing else.
  if (link.usedAt) return await thanks(c, link)
  return await confirmPage(c, link, token)
})

signupLinkPages.post('/j/:token', async (c) => {
  guard(c)
  // The browser's own word on where the request came from, the check the
  // console applies to its writes (`web/same-origin.ts`). Absent headers are
  // not a browser form from another site, and are left to the nonce.
  const here = new URL(c.req.url).origin
  // `Origin: null` (a privacy setting, or an older referrer policy) carries no
  // claim either way, so it is judged on `Sec-Fetch-Site` alone.
  const origin = c.req.header('origin')
  const site = c.req.header('sec-fetch-site')
  const foreignOrigin = origin && origin !== 'null' && origin !== here
  if (foreignOrigin || (site && site !== 'same-origin' && site !== 'none')) {
    return c.html(<NotRecognised />, 403)
  }

  const db = getDb(c.env)
  const token = c.req.param('token')
  const link = await findSignupLink(c.env, db, token)
  if (!link || link.revokedAt) return c.html(<NotRecognised />, 404)
  if (link.usedAt) return c.redirect(`/j/${token}`, 303)

  let nonce = ''
  try {
    nonce = String((await c.req.formData()).get('nonce') ?? '')
  } catch {
    nonce = ''
  }
  if (!(await checkNonce(signupSecret(c.env)!, link.id, nonce))) {
    // A stale tab or a blind POST: show the button again rather than act.
    return await confirmPage(c, link, token, 'Press the button to confirm.')
  }

  const outcome = await confirmSignup(db, link)
  if (outcome.kind === 'blocked') return c.html(<Blocked />)
  if (outcome.kind === 'revoked') return c.html(<NotRecognised />, 404)
  // Redirect-after-POST, so a refresh is a GET of a used link: the thank-you.
  return c.redirect(`/j/${token}`, 303)
})
