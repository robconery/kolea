import type { ProviderEvent } from './providers/types.ts'

export interface SendJob {
  messageId: number
  /**
   * Present when the provider has already taken this message and only its row
   * is behind. A job carrying it never sends: the consumer writes the row and
   * nothing else. It exists because the queue is the one durable place to keep
   * "this went" while the database is refusing writes.
   */
  accepted?: AcceptedSend
}

/** What a `sent` row records about the provider's acceptance. */
export interface AcceptedSend {
  provider: string
  providerMessageId: string
  /** Epoch milliseconds. */
  sentAt: number
}

/** A provider event, with its date as epoch ms so it survives the queue. */
export type QueuedProviderEvent = Omit<ProviderEvent, 'occurredAt'> & { occurredAt: number }

/**
 * One job on the event inbox (`core/inbox.ts`): something a reader or the
 * provider told us, to be written when the database has room.
 */
export type EventJob =
  | { kind: 'provider'; event: QueuedProviderEvent }
  | { kind: 'open'; messageId: number; at: number; userAgent?: string; ip?: string }
  | { kind: 'click'; messageId: number; at: number; meta: Record<string, unknown> }
  /** A preference-center choice the database refused at the click. */
  | { kind: 'preference'; token: string; action: string; fromMessage: number | null }

export interface Env {
  DB: D1Database
  SEND_QUEUE?: Queue<SendJob>
  /**
   * The event inbox (`core/inbox.ts`): provider webhooks, opens, clicks and
   * refused preference choices, applied by a throttled consumer. Optional:
   * unset, every one of them is applied inline, as it arrives.
   */
  EVENT_QUEUE?: Queue<EventJob>
  MEDIA: R2Bucket
  /** Lead-magnet files. Separate from MEDIA — nothing serves this bucket by key. */
  DOWNLOADS: R2Bucket
  ASSETS: Fetcher

  EMAIL_PROVIDER: string
  FROM_EMAIL: string
  FROM_NAME: string
  PUBLIC_URL: string

  /**
   * The sender's own tracking subdomain, e.g. `links.example.com`. Optional.
   *
   * Set, new mail's open pixel and tracked links use this host instead of
   * `PUBLIC_URL`'s, and `worker.tsx` answers `/t/open` and `/t/click` on it —
   * and nothing else: every other path on it is a 404, so the console can never
   * be reached through a host with no Access in front of it. The DNS record must
   * point at this Worker (a Custom Domain or route on the zone).
   *
   * ⚠️ Append-only. Links already in inboxes name the host they were sent with,
   * forever. A comma-separated list is accepted: the first entry is used for new
   * mail, every entry keeps answering. Never delete a host that has been used;
   * move it later in the list. `PUBLIC_URL` itself always keeps answering.
   *
   * Unset (the default) means tracking uses `PUBLIC_URL`, exactly as before.
   * See `core/tracking-host.ts`.
   */
  TRACKING_HOST?: string

  /**
   * The public site's own origin, e.g. `https://example.com`.
   *
   * Hostname dispatch, not a path prefix: `worker.tsx` routes a request whose
   * host matches this to the public site app and everything else to the admin
   * app. That is what keeps the reader-facing site out from behind Cloudflare
   * Access, which guards the admin hostname as a whole.
   *
   * Unset means the public site does not exist — every request goes to the admin
   * app, and nothing is published anywhere. That is the default.
   *
   * Locally, set it to `http://site.localhost:8787`: `*.localhost` resolves to
   * 127.0.0.1, so one `wrangler dev` serves the console on `localhost:8787` and
   * the site on `site.localhost:8787` with no second process.
   */
  SITE_URL?: string
  /** Masthead and <title> suffix for the public site. Also the name in the mail footer: "you subscribed to <title>". */
  SITE_TITLE?: string
  /**
   * The sender's postal address, printed at the foot of every broadcast and
   * sequence mail. Lines separated by newlines. Unset leaves the line out.
   */
  POSTAL_ADDRESS?: string
  /** One line under the masthead, and the feed + meta description. */
  SITE_TAGLINE?: string
  /** Byline and copyright name. Falls back to `FROM_NAME`. */
  SITE_AUTHOR?: string
  /**
   * Slug of the signup form the site's subscribe box posts to. Unset hides the
   * box entirely — consent has to land somewhere real or not be collected.
   */
  SITE_FORM_SLUG?: string

  /**
   * Where a buyer manages what they own on your storefront, e.g.
   * `https://example.com/account`. Fills `{{account_url}}` in purchase mail and
   * the "grab them from your dashboard" line under `{{downloads}}`.
   *
   * Unset, `{{account_url}}` is empty and the dashboard line is left out.
   */
  ACCOUNT_URL?: string

  /**
   * Where "send a preview" goes, and the only address it may ever go to.
   * Defaults to `FROM_EMAIL`, which is your own mailbox by definition.
   */
  PREVIEW_EMAIL?: string

  /** Local only. Bypasses the Cloudflare Access identity check. */
  DEV_AUTH_BYPASS?: string

  /** e.g. `you.cloudflareaccess.com`. Without it the admin console fails closed. */
  CF_ACCESS_TEAM_DOMAIN?: string
  /** The Access application's Audience (AUD) tag. Ties a token to *this* app. */
  CF_ACCESS_AUD?: string

  /**
   * Unsplash API access key, for the featured-image picker. A secret, not a var.
   * Unset means the picker is hidden — upload still works.
   */
  UNSPLASH_ACCESS_KEY?: string

  /**
   * OpenRouter API key, for the writing help in the composer: subject line
   * suggestions, "clean this up", and drafting a sequence from a template.
   * A secret, not a var. Unset means every AI button is hidden and nothing in
   * `core/ai/` is ever called.
   */
  OPENROUTER_KEY?: string
  /**
   * 32+ random characters. Encrypts the operator's own model keys (OpenRouter,
   * Anthropic, OpenAI) saved on Settings → AI, with AES-GCM. A secret, not a
   * var. Unset means no key can be saved there; the screen says so. Changing it
   * makes every saved key unreadable until it is pasted again.
   */
  AI_KEY_ENCRYPTION_SECRET?: string
  /** `fake` answers every helper on the machine, with no key and no network. Local and specs only. */
  AI_PROVIDER?: string
  /**
   * Model ids per job, OpenRouter-style. A choice on Settings → AI wins over
   * these; defaults live in `core/ai/catalogue.ts`.
   */
  AI_MODEL_SUBJECT?: string
  AI_MODEL_CLEANUP?: string
  AI_MODEL_SEQUENCE?: string
  /**
   * Hard monthly ceiling on model spend, in US dollars, counted from the
   * `ai_calls` table. Past it, every AI button answers "budget reached" until
   * the month turns over. Defaults to 10.
   */
  AI_MONTHLY_BUDGET_USD?: string

  RESEND_API_KEY?: string

  /**
   * How sending-domain records are looked up (`core/domains.ts`). Unset means
   * real DNS: DNS-over-HTTPS to Cloudflare's 1.1.1.1, read-only and keyless.
   * `"fake"` uses the in-memory resolver in `providers/dns.ts` — the suite
   * pins it, and it is handy locally alongside `CLOUDFLARE_DNS=fake`.
   */
  DNS_RESOLVER?: string
  /**
   * Which Cloudflare DNS API one-click setup talks to. Unset means the real v4
   * API, used only when `CLOUDFLARE_DNS_API_TOKEN` is set. `"fake"` writes into
   * the in-memory DNS instead, so local one-click setup verifies end to end.
   */
  CLOUDFLARE_DNS?: string
  /**
   * A Cloudflare API token scoped to **Zone:Read + DNS:Edit** on the zones you
   * send from. A secret, not a var. Unset hides the one-click "Add to
   * Cloudflare" button; the records can always be copied by hand.
   */
  CLOUDFLARE_DNS_API_TOKEN?: string
  RESEND_WEBHOOK_SECRET?: string

  /** Private API key (`key-…`). Required when `EMAIL_PROVIDER=mailgun`. */
  MAILGUN_API_KEY?: string
  /** The sending domain registered in Mailgun, e.g. `mg.example.com`. */
  MAILGUN_DOMAIN?: string
  /**
   * "HTTP webhook signing key" from Mailgun's Webhooks page — not the API key.
   * Without it `/webhooks/mailgun` fails closed with a 503, which Mailgun
   * retries, so events wait for the key instead of being accepted unsigned.
   */
  MAILGUN_WEBHOOK_SIGNING_KEY?: string
  /** `us` (default, api.mailgun.net) or `eu` (api.eu.mailgun.net). Must match the account. */
  MAILGUN_REGION?: string

  /**
   * The unguessable path segment the MCP server answers on: `/mcp/<secret>`.
   * Unset means the endpoint 404s — MCP is off unless deliberately turned on.
   */
  MCP_PATH_SECRET?: string
  /**
   * Hard override for agent sending. `"false"` forces it off whatever the admin
   * switch says; unset (or anything else) lets the switch on System > Agents &
   * keys decide. It can only take away. See `core/agents.ts`.
   */
  MCP_ALLOW_SEND?: string

  /**
   * Which adapter POSTs outbound webhooks (`providers/webhooks.ts`). Unset or
   * `fetch` is the real one, and production must leave it so. `fake` records
   * requests in memory and never touches the network — the test suite only.
   */
  WEBHOOK_TRANSPORT?: string

  /** Restricted read key: charges, refunds, customers, products, prices. */
  STRIPE_SECRET_KEY?: string
  /**
   * `whsec_…` from the Stripe dashboard endpoint. Without it `/webhooks/stripe`
   * fails closed with a 503 — an endpoint that accepts unsigned bodies is an
   * endpoint anybody can post fake revenue to.
   */
  STRIPE_WEBHOOK_SECRET?: string

  /**
   * Test seam for the importers (Kit, Ghost, Mailchimp, Drip): when bound, every
   * importer request goes through this instead of global `fetch`. Deliberately in
   * NO wrangler environment — production talks to the real APIs. The spec suite
   * binds a fake that answers like those APIs, and `createWorld()` binds one that
   * refuses everything by default, so no test can reach a third party.
   */
  IMPORT_HTTP?: Fetcher

  /**
   * Signs the member session cookie on the public site.
   * A secret, not a var: any long random string. Unset means readers cannot
   * sign in — the sign-in page says so, and members-only and Premium posts show
   * their teaser to everyone. Rotating it signs every member out.
   */
  MEMBER_SESSION_SECRET?: string
  /**
   * Signs the one-click signup links in purchase mail (`/j/<token>`), so a
   * link can only ever sign up the buyer it was issued to. A secret, not a
   * var: any long random string. Unset turns the links off cleanly:
   * `{{signup_link}}` is empty and `/j/…` says the link is not recognised.
   * Rotating it retires every link already sent.
   */
  SIGNUP_LINK_SECRET?: string
  /**
   * Which payment port Premium uses (`core/premium-billing.ts`). Unset — the
   * production default — is the real Stripe adapter, which needs
   * `STRIPE_SECRET_KEY` to be allowed to create Checkout Sessions (the
   * read-only restricted key is not). `fake` is the in-memory test double and
   * must never be set in production.
   */
  PREMIUM_BILLING?: string
}
