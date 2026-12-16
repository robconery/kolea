# Changelog

What changed for someone who runs Kōlea. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Releases are
tagged on GitHub, and "Unreleased" is what has landed on `main` since the last one.

## [Unreleased]

A large set of new screens and features. Nothing you already run changes shape,
but there is a migration to apply and four things to do on your first visit.

### ⚠️ Before you pull

- **Create the event queue, then add it to your `wrangler.jsonc`.** Provider
  webhooks, opens and clicks now wait on a queue and are written to the database
  at a pace it can take, so a big send can no longer swamp D1 and take the
  console, the pixel and the unsubscribe page down with it.

  ```bash
  bunx wrangler queues create kolea-events
  ```

  Then copy the `EVENT_QUEUE` producer and the `kolea-events` consumer from
  `wrangler.template.jsonc` into both the top level and `env.production` of your
  own config. Skip this and nothing breaks: without the binding every event is
  written as it arrives, as before.
- **Apply migration 0030 before you deploy the new code.** The order matters:

  ```bash
  bunx wrangler d1 export kolea --remote --env production --output backup.sql
  bunx wrangler d1 migrations apply DB --remote --env production
  bun run deploy
  ```

  The migration only adds. It creates 34 new tables (imports, custom fields, team,
  API and agent settings, webhooks, members, the store, testimonials, sending
  domains, the writing helpers and the audit trail) and adds 14 columns to eight
  tables you already have, all with defaults: `broadcasts`, `sequences`,
  `messages`, `events`, `forms`, `ai_calls`, `mcp_calls` and `site_settings`. It
  rewrites no rows, drops nothing and changes no existing column. The Worker you
  are running today keeps working against the migrated database, so there is no
  downtime between the two steps. The new code does not run against the old
  database, so never deploy first. Locally, `bun run db:migrate` does the same.
- **Sign in yourself straight after the deploy.** The console now has roles
  (owner, admin, writer). The first person through the Cloudflare Access login
  after the upgrade becomes the owner. Anyone else your Access policy lets in is
  turned away until you add them on **System → Team**.
- **Agents cannot send until you turn it on again.** `MCP_ALLOW_SEND` used to switch
  agent sending on. It is now a switch on **System → Agents & keys**, and it starts
  off, even if your config says `"true"`. The var can only force sending off:
  `"false"` wins over the switch, and any other value is ignored. A second switch
  there, also off, covers deleting people, lifting suppressions, importing a list
  and creating keys.
- **Nothing new is needed in your `wrangler.jsonc`.** There is no new binding,
  queue or schedule. The new settings are optional and are listed under Added.
- **Then apply migration 0031, the same way, before deploying.** It adds one
  nullable column (`messages.provider_called_at`) and four indexes, and swaps the
  single-column index on `messages.broadcast_id` for one on `(broadcast_id,
  status)`. Every `CREATE INDEX` says `IF NOT EXISTS`, so an index you already
  made by hand under the same name is left alone. Like 0030, it only adds, and the
  running Worker keeps working against it.
- **Then apply migration 0032, the same way, before deploying.** It creates one
  table, `link_fixes`, and its index, both `IF NOT EXISTS`. It touches nothing
  that exists.
- **Then apply migration 0033, the same way, before deploying.** It creates four
  tables (`purchase_events`, `purchase_products`, `purchase_mail_settings`,
  `signup_links`) and adds columns with defaults to `purchase_templates` (kind,
  automatic sending, signup sequence, stop list, thank-you copy) and one nullable
  column to `sale_items` (`offer_slug`). It rewrites no rows and creates no
  template: your purchase mail copy stays yours to write.

### Added

- **The console on an iPhone feels like an app.** A tab bar at the bottom (Home,
  Audience, Mail, Analytics, Money), the section's pages as a strip you swipe,
  every other screen behind More, and a back chevron one level down. Add it to
  the Home Screen (Share, Add to Home Screen) and it opens full screen with its
  own icon. Text follows the phone's text size, Increase Contrast and Reduce
  Motion; buttons are 44pt; fields no longer zoom the page. The composer hides
  the tab bar while you write. Nothing changes on a wide screen.
- **Purchase mail that sends itself when your store says so.** Point your store's
  purchase webhook at `POST /api/purchases` with a key of the new `purchases`
  scope. Each checkout books one sale per row, ends the "buy this" series you
  listed for that product, and 10 minutes after the purchase (a setting) sends one purchase
  mail, chosen by the product's kind: book or bundle, course or workshop,
  Premium, cohort, recorded edition, with `*` catching the rest. A second
  checkout by the same buyer inside the wait folds into the same mail, events
  older than 24 hours (a setting) book the sale and send nothing, and refunds
  undo what they can, row by row. Kōlea's own Stripe sales still never send
  purchase mail by themselves. Set it up under **Purchase mail** and its new
  **Products** screen; nothing needs a deploy.
- **A one-click "yes, sign me up" link in purchase mail.** `{{signup_link}}`
  opens a page that subscribes the buyer (never whoever the mail was forwarded
  to) and starts the sequence you chose for that product, or none. Opening the
  link changes nothing, so mail scanners cannot sign anybody up. Needs the new
  `SIGNUP_LINK_SECRET` secret and a Cloudflare Access Bypass for `/j/*`
  (`bun scripts/onboard.ts access` adds it). New merge fields: `{{signup_link}}`,
  `{{access_url}}` and `{{other_items}}`.

- **Delete a draft broadcast.** Each draft on **Broadcasts** has a Delete button,
  and a draft's own page has **Delete draft** in its side panel. Both ask first.
  Only drafts go: a scheduled, sending, sent or cancelled broadcast is refused
  with a warning and kept, because it carries history.

- **Import from Kit, Ghost, Mailchimp or Drip.** Open **Audience → Imports**, paste
  an API key, and your list and past mail come over in the background, a page a
  minute. A run survives a deploy and resumes where it stopped. Nothing imported
  can send: people who left in the other tool stay left, nobody is enrolled in a
  sequence, past mail lands as sent and unpublished, and sequences land switched
  off. The key is deleted when the run ends. Drafts, Ghost tags and Mailchimp or
  Drip automations are not brought over.
- **Custom fields.** Named, typed fields on a subscriber (text, number, date, yes
  or no). Use them in a segment, in a CSV import, on a form, and in mail as
  `{{plan}}` or `{{plan|free}}`.
- **Clean up.** Pick groups of people to prune (never engaged, unsubscribed,
  bounced, never confirmed),
  download a backup CSV, then delete. People who left stay blocked if they are
  imported again.
- **Double opt-in.** A form can ask a new subscriber to confirm by mail. New forms
  ask by default. The forms you already have are unchanged until you switch it on.
- **Mailgun.** Set `EMAIL_PROVIDER` to `mailgun`, with `MAILGUN_DOMAIN`, the
  `MAILGUN_API_KEY` and `MAILGUN_WEBHOOK_SIGNING_KEY` secrets, and Mailgun's
  webhooks pointed at `/webhooks/mailgun`.
- **Sending domains.** **System → Sending domains** shows the DNS records your
  sending domain needs and checks them. With a `CLOUDFLARE_DNS_API_TOKEN` secret it
  can add them to Cloudflare for you.
- **Your own tracking host.** Set `TRACKING_HOST` to a subdomain of yours and new
  mail's open pixel and tracked links use it. Links already sent keep working. Never
  remove a host that has been used: put the new one first in a comma-separated list.
- **A send window for a sequence.** A step that comes due at 3am can wait for the
  hours you set on the sequence's "When it sends" card, in one time zone for the
  whole install.
- **Stored transactional templates.** `POST /api/send` can name a template by slug
  and pass `variables`, in place of the whole mail each time.
- **Undelivered.** Failed mail has its own screen, with "send again" for what is
  safe to resend. Mail whose outcome is unknown is held back until you have checked
  with the provider.
- **A REST API.** `/api/v1` covers subscribers, tags, segments, forms, broadcasts,
  sequences, templates, posts, topics, sales and stats, with an OpenAPI document at
  `/api/v1/openapi.json`. Keys have a scope: `read`, `send` or `admin`.
- **Outbound webhooks.** Send subscribed, unsubscribed, bounced, complained,
  purchased and published events to a URL of yours. They are signed, retried with backoff, and
  each delivery is listed on **System → Webhooks**.
- **Add Kōlea to an agent by URL.** Paste `https://<your admin host>/mcp` into Claude
  and approve it in the browser. There is no key to copy, and the agent starts
  read-only. In production this needs five more Cloudflare Access Bypass apps
  (`/mcp`, `/.well-known/*`, `/oauth/register`, `/oauth/token`, `/oauth/revoke`).
  `bun scripts/onboard.ts access` adds them, or see step 8 of
  [`docs/INSTALL.md`](docs/INSTALL.md). The path secret and bearer key still work.
- **API keys on a screen.** Create and revoke keys on **System → Agents & keys**.
  No more SQL to make the first one.
- **Logs and an audit trail.** **System → Logs** lists what the mailer did and saw
  over the last 90 days in plain words. Every change made in the console, by a key
  or by an agent is recorded, refusals included.
- **A team.** Add people on **System → Team** as owner, admin or writer. A writer
  can draft and edit, and cannot send or change settings. Signing in is still
  Cloudflare Access.
- **Members and Premium on the public site.** Readers sign in by emailed link. A
  post can be for everyone, for members, or for Premium members, chosen in the
  composer's Web panel. Premium is a monthly or yearly subscription on your own
  Stripe account. It needs the `MEMBER_SESSION_SECRET` secret, and a Stripe key
  that is allowed to create Checkout Sessions.
- **Offer pages.** **Money → For sale** puts a product on a page of your site that
  starts a Stripe Checkout. A link to it that carries `?from=<post id>` records the
  post that sent the buyer.
- **Testimonials.** Put `{{testimonial_link}}` in a mail. A reader writes one, you
  approve it, and it appears on `/testimonials` on your site.
- **Topics and a media library.** Each has its own screen under **System**. The
  editor can reuse an image you have already uploaded.
- **Import past sales.** Upload a CSV of older sales on **Money → Import sales** so
  revenue covers the time before Stripe was connected. It mails nobody.
- **More writing help.** A Ghostwriter that drafts in a voice you tune, a reader
  council that reviews a draft, and Launch Studio, which walks a launch in seven
  steps and builds a paused sequence. **System → AI** chooses which key pays (your
  own OpenRouter, Anthropic or OpenAI key, stored encrypted with the
  `AI_KEY_ENCRYPTION_SECRET` secret) and which model each helper uses. All of it
  stays off until there is a key.
- **A first-run checklist.** "Get set up" sits on the dashboard until its six steps
  are done or you dismiss it. An install that is already running sees it too, with
  the steps it has already done ticked.
- **Links readers can't open are caught before a send.** A link to `localhost`, a
  private or test address (`192.168.x.x`, `*.local`, `*.test` and the like), or a
  `file:` link is listed on the send confirmation with why it won't open, and the
  send needs a second tick, "Send anyway, these links are intended". Agents and the
  REST API are refused with the links named unless they pass `allow_dev_links:
  true`, and the preflight lists them. Saving a sequence step with one warns.
- **Fix a link after sending.** A sent broadcast's screen has a "Fix a link" box:
  pick a link, type where it should go, and clicks from mail already delivered go
  to the new address. The stored mail and its web page get the new link too, and
  "show as mailed" keeps the original. Each link shows how many people clicked it.
  Agents have `broadcast_links`, `broadcast_fix_link` and
  `broadcast_remove_link_fix`. Needs migration 0032.
- `bun run setup` now also writes `MEMBER_SESSION_SECRET` and
  `AI_KEY_ENCRYPTION_SECRET` into a new `.dev.vars`, and **Seed demo data** adds two
  custom fields and a finished import to look at.

- **Keyboard shortcuts from the hosted product.** Ctrl-S (⌘S on a Mac) saves: in
  the broadcast and sequence-step composers it saves the draft at once and says so
  in the save line, from anywhere on the page; on a sent broadcast, transactional
  and purchase mail, a form's reply and the site profile it presses that page's
  Save. The browser's "Save page" dialog never opens there. Ctrl-K (⌘K) adds a
  link, or with nothing selected types the address in as its own link. Links and
  YouTube videos are asked for in a small field under the cursor instead of the
  browser's prompt, and Escape closes it, or the `/` and `@` menus, even when
  nothing matches. Toolbar tooltips show each block's shortcut.

### Changed

- **Saves answer with a toast.** "Saved.", "Not saved: …" and every other result
  of a form now pops up top centre instead of sitting in the page or in small
  type beside the Save button. Confirmations fade after about three seconds;
  warnings stay until you tap them. Ctrl-S / ⌘S in the composer toasts too, and
  so does an autosave that fails or recovers. Reloading the page doesn't repeat
  the message.
- **Autosave shows when it lands.** Each timed save in the composer flashes a
  small "Saved 2:14 PM" pill just above the save bar, then fades. It is quieter
  than a toast on purpose: you didn't ask for that save.
- **Subscription renewals count as revenue, not as conversions.** A subscription
  renewing on its own is still a sale and still in every revenue total, but it
  no longer credits whatever email the subscriber last clicked, and it is not
  listed as a sale waiting to convert. The first payment of a subscription after
  a click still converts, as do one-time purchases, manual invoices and plan
  changes. Renewals booked before the upgrade keep their conversions.
- **Opens from machines are not counted as readers.** Apple Mail Privacy Protection
  and link scanners fetch the pixel without anybody reading. Those opens are now
  kept apart, shown beside the reader count, and no longer fire tag rules. Expect
  open numbers to be lower from here on. Opens recorded before the upgrade are
  not reclassified.
- **A broadcast's audience is fixed when the send starts.** Someone who joins while
  a large send is still going out no longer receives it.
- **Two copies of one send cannot both go out.** A message is claimed before it is
  handed to the provider, so a second delivery of the same queue job waits its
  turn and finds the mail already sent.
- **A send that stalled is picked up again.** If a batch failed and its retry was
  lost, the mail is handed over again later, and the broadcast finishes in place
  of blocking the ones behind it.
- The composer's Web panel has a "Who can read it" choice.

### Fixed

- **Subscription payments are no longer booked twice.** Stripe's `invoice.paid`
  webhook does not say which charge paid it, so the invoice was booked under its
  own id and the charge again under the charge id: two sales and two conversions
  for one payment. The invoice is now matched to its charge through Stripe, and a
  charge to its invoice, so the webhooks and the nightly reconcile land on one
  sale in any order. Pairs booked before the upgrade stay until you clean them
  up; a charge that arrives later (a refund, say) folds its own pair. If Stripe
  cannot be reached when an invoice arrives, the webhook fails and Stripe
  delivers it again, instead of booking it under the invoice id.
- **A large send no longer overloads the database through its own webhooks.**
  Every provider webhook looked its mail up by an unindexed column and read the
  whole `messages` table. It is indexed now, and mail sent through Resend carries
  its own message id as a tag (`kolea_message_id`), so a webhook finds its row by
  primary key. A webhook that could not be applied because the database was busy
  is answered 503, so the provider delivers it again, instead of 401, which told
  it the webhook was forged.
- **Nobody is left `queued` with nothing coming for them, and nobody is mailed
  twice.** A broadcast page that died between writing its recipients and queuing
  them hands them over itself on the next pass. Each message is marked just
  before the provider is asked for it, and a marked message is never sent again
  by anything automatic: it settles from its record, from a webhook that names
  it, or goes to Undelivered as "may have gone" for you to check. A Resend
  request that got no answer is asked again once, identically, and then treated
  the same way.
- **Pressing Send during a database hiccup no longer shows an error** for a send
  that is in fact under way. You are told it is sending and will carry on by
  itself.
- **Faster tag segments and preference pages** on a large list, from indexes on
  `subscriber_tags (tag_id)` and `sequence_enrollments (subscriber_id)`.
- **Icons on reader-facing pages.** A form or the preference centre showed no icon
  in the browser tab on a live install, because the icon files sat behind your
  login. Those pages now take them from under `/media/`, which is already open.
  Nothing to change in Cloudflare Access.
- **Pictures in markdown mail are kept.** Markdown turned into the editor's
  document lost every picture, leaving its alt text. So a broadcast, step or
  template with only a markdown body (an import, say) opened in the editor
  without its pictures, and the next save, even an autosave after a subject
  change, deleted them. Mail written as markdown over MCP or the REST API, and
  transactional templates with only a markdown body, went out without them. They
  are pictures now; a linked picture keeps its link, and a picture inside a
  paragraph stands between its two halves. Mail already saved through those paths
  still has its markdown, and saving it again over MCP or the API rebuilds it.
- **Autosave no longer loses or duplicates a draft.** A brand-new draft could be
  filed twice: once if you switched tabs before its first save (the save on the
  way out never told the page the draft's new id), and once if you pressed Save
  while that first save was still going. A failed save said it would retry and
  never did; it now retries on its own and says when. A Save held by the writing
  coach no longer marks the draft as saved. The composer also checks every ten
  seconds that what is on screen has been saved, and the browser asks before you
  leave while a save is still out or has failed.
- A step's autosave only writes to a step in the sequence it was opened from.
- The editor no longer warns about a duplicate extension in the browser console.

## [0.1.0] - 2026-11-26

The first tagged release.

### ⚠️ Before you pull

- **`wrangler.jsonc` is no longer in the repo.** It is gitignored, and
  `wrangler.template.jsonc` is the only config that ships. If your clone has a
  `wrangler.jsonc` that git tracks, **copy it somewhere safe before you pull**: git
  removes a tracked file that the incoming commits delete. Put your copy back
  afterwards. It stays yours and git leaves it alone from then on.
- The template's send queue now retries twelve times, with `retry_delay: 30`. If you
  keep your own `wrangler.jsonc`, copy those two values into both `consumers` blocks,
  along with the `observability` block.

### Added

- **A Web panel in the composer.** Choose **Email + web** or **Email only** per
  broadcast, and set the excerpt, the featured image (your upload or an Unsplash
  search) and the topics without leaving the editor.
- **Publishing as it sends.** A broadcast set to Email + web goes up on the public
  site at the moment it starts sending, so the "read this online" link works for the
  first reader.
- **Your name and address in the footer.** Mail now names your publication
  (`SITE_TITLE`) in the footer and prints your postal address when you set the
  `POSTAL_ADDRESS` secret.
- **`ACCOUNT_URL`.** An optional setting for the page where buyers manage what they
  own. It fills `{{account_url}}` in purchase mail. Unset, the dashboard line is left
  out.
- **`bun run setup`.** One command gets a fresh clone running locally: a local-only
  `wrangler.jsonc`, a `.dev.vars`, and the local database. `bun run dev` now tells you
  to run it if you have not.
- **`bun run screenshots`.** Re-shoots the pictures in `docs/img/` from a throwaway
  local instance filled with demo data.
- Workers Logs are switched on in the config template.

### Changed

- **A failed send waits before it retries.** Retries used to fire at once and give up
  after three tries, so a provider hiccup of a few seconds could fail good mail. They
  now back off from 15 seconds up to five minutes, never sooner than the provider
  asks, for about twenty minutes in all.
- **One mail template.** Broadcasts, sequence mail and purchase mail share one palette
  and type scale. Body copy is 17px, links take the accent colour, and the layout
  holds its width in Outlook on Windows.
- **The Kōlea bird.** The admin, the favicon, the default share card and the docs carry
  the kōlea mark, plover gold for the primary action, and the Righteous wordmark.
- **A shorter README.** The long sections moved into `docs/`: the tour, costs,
  configuration, the public site, agents and AI help each have their own page.
- `onboard.ts render` refuses to overwrite a `wrangler.jsonc` it did not write, unless
  you pass `--force`.
- Local setup needs Bun 1.2 or newer and Node 22 or newer, and says so when they are
  missing.

### Fixed

- **No second copy.** If the database write failed after the provider had accepted a
  batch, the whole batch was sent again. Now only the record is retried, and Resend
  batches carry an idempotency key.
- A message that gives up keeps the last real error, so `messages.error` says why.
- The composer's preview dialog has its background again.
- A button in a page header lines up with the links beside it.

### Removed

- The one-off import and backfill scripts that were written for a single install
  (`scripts/import-kit.ts` and friends). Bulk imports are still done as direct SQL:
  see "Migrating a list in" in [`docs/INSTALL.md`](docs/INSTALL.md).
- `docs/screenshot.jpg` and `docs/analytics.jpg`, replaced by `docs/img/`.
