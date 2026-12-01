// STORY-025 — One click from a purchase mail onto the list (in a browser)
// SPEC 17.15–17.19
//
// The server suite proves GET changes nothing and the POST does the work. Only
// a browser can prove the part in between: that the confirm page presses its
// own button when a person is there, and never for a page load on its own (a
// mail scanner that renders pages is exactly a page load on its own). And that
// the button still works with no script at all.
//
// Each test buys as its own buyer, through the real endpoint, and reads its
// link out of the Outbox, so no test depends on another's leftovers.
import { type APIRequestContext, type Page, expect, test } from '@playwright/test'

let key = ''

/** A `purchases` key, minted the way the operator does it. Once per run. */
async function purchasesKey(request: APIRequestContext): Promise<string> {
  if (key) return key
  const res = await request.post('/settings/agents/keys', { form: { name: 'UI store', scope: 'purchases' } })
  const m = /data-token="">([^<]+)</.exec(await res.text())
  if (!m) throw new Error('no token on the key page')
  key = m[1]!.trim()
  return key
}

/** Buy as `email` and return the path of the signup link in their purchase mail. */
async function buyAndGetLink(request: APIRequestContext, email: string): Promise<string> {
  // No waiting in a browser test: the mail goes the moment the event lands.
  await request.post('/purchase-mail/settings', { form: { delayMinutes: '0', maxAgeHours: '24' } })
  const res = await request.post('/api/purchases', {
    headers: { authorization: `Bearer ${await purchasesKey(request)}` },
    data: {
      event: 'purchase',
      order: `UI-${email}`,
      email,
      name: 'Una Tester',
      offer: 'field-guide',
      title: 'The Field Guide',
      amount_cents: 2900,
      source: 'thrivecart',
      created_at: new Date().toISOString(),
    },
  })
  expect((await res.json()).status).toBe('queued')

  // The local queue delivers on its own clock: look until the mail is there.
  for (let i = 0; i < 40; i++) {
    const outbox = await (await request.get('/outbox')).text()
    // One row per mail: its link, then its subject and address, then the next
    // row's link. Never cross into the next row looking for the address.
    const id = new RegExp(`href="/outbox\\?id=(\\d+)">(?:(?!href=)[^])*?${email.replace(/\./g, '\\.')}`).exec(outbox)?.[1]
    if (id) {
      const page = await (await request.get(`/outbox?id=${id}`)).text()
      const link = /\/j\/\d+\.[A-Za-z0-9_-]{32}/.exec(page)?.[0]
      if (link) return link
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error(`no purchase mail with a signup link reached ${email}`)
}

/** Whether the link has been used, asked of the server rather than the page. */
async function used(request: APIRequestContext, link: string): Promise<boolean> {
  return (await (await request.get(link)).text()).includes('data-signup-done')
}

const confirmHeading = (page: Page) => page.getByRole('heading', { name: "One click and you're on the list" })

test.describe('The one-click signup link, as a buyer meets it', () => {
  test('a page load with no sign of a person subscribes nobody', async ({ page, request }) => {
    const link = await buyAndGetLink(request, `idle-${Date.now()}@example.com`)
    await page.goto(link)
    await expect(confirmHeading(page)).toBeVisible()

    // Well past the dwell. No mouse, no keys, no scroll: a scanner's visit.
    await page.waitForTimeout(2000)

    await expect(confirmHeading(page)).toBeVisible()
    expect(await used(request, link)).toBe(false)
  })

  test('moving the mouse confirms it, once', async ({ page, request }) => {
    const email = `mover-${Date.now()}@example.com`
    const link = await buyAndGetLink(request, email)
    await page.goto(link)
    await expect(page.getByText('m•••@example.com')).toBeVisible()

    await page.mouse.move(40, 40)
    await page.mouse.move(120, 160)

    await expect(page.locator('[data-signup-done]')).toBeVisible()
    expect(await used(request, link)).toBe(true)

    // A reload is a GET of a used link: the thank-you again, nothing new.
    await page.reload()
    await expect(page.locator('[data-signup-done]')).toBeVisible()
  })

  test('the button works with JavaScript switched off', async ({ browser, request }) => {
    const link = await buyAndGetLink(request, `noscript-${Date.now()}@example.com`)
    const context = await browser.newContext({ javaScriptEnabled: false })
    const page = await context.newPage()
    await page.goto(link)

    await page.getByRole('button', { name: 'Yes, sign me up' }).click()

    await expect(page.locator('[data-signup-done]')).toBeVisible()
    await context.close()
  })
})

test.describe('Purchase mail settings, as the operator edits them', () => {
  test("a template's signup sequence and thank-you copy save without a deploy", async ({ page }) => {
    await page.goto('/purchase-mail')
    await page.getByRole('link', { name: '* (fallback)' }).click()

    await page.getByLabel('Signup sequence').selectOption({ label: 'Workshop launch runway' })
    await page.getByLabel('Thank-you page title').fill('Glad to have you, {{first_name}}')
    await page.getByRole('button', { name: 'Save' }).first().click()

    await expect(page.getByText('Saved.')).toBeVisible()
    await expect(page.getByLabel('Signup sequence')).toHaveValue(/^seq:\d+$/)
    await expect(page.getByLabel('Thank-you page title')).toHaveValue('Glad to have you, {{first_name}}')
  })

  test('the products screen lists the slugs it has seen, and a kind can be set', async ({ page }) => {
    await page.goto('/purchase-mail/products')
    await page.getByRole('link', { name: 'the-course' }).click()

    await page.getByLabel('Kind', { exact: true }).selectOption({ label: 'Cohort' })
    await page.getByLabel('Signup sequence').selectOption({ label: 'No sequence: newsletter only' })
    await page.getByRole('button', { name: 'Save' }).click()

    await expect(page.getByText('Saved.')).toBeVisible()
    await expect(page.getByLabel('Kind', { exact: true })).toHaveValue('cohort')
    await expect(page.getByLabel('Signup sequence')).toHaveValue('none')
  })
})
