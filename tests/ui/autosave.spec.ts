// STORY-022 — The composer saves what I wrote
// SPEC 3.1
//
// Autosave is a promise that nothing typed lives only in the browser. Every
// part of it is browser behaviour the server suite cannot see: the timers, the
// first save adopting the new row's id (or the next one files a second draft),
// the retry after a failed write, and the browser's own "leave site?" prompt.
// Each test waits on the save-state text or the network for its arrangement
// and makes one assertion at the end.
import { expect, test, type Page } from '@playwright/test'

const state = (page: Page) => page.locator('[data-save-state]')

async function newDraft(page: Page): Promise<void> {
  await page.goto('/broadcasts/new')
  await page.waitForSelector('.bm-prose')
}

/** Rows on the broadcast list whose subject is exactly this. */
async function rowsTitled(page: Page, subject: string): Promise<number> {
  await page.goto('/broadcasts')
  return await page.locator('tr', { hasText: subject }).count()
}

test.describe('Autosave', () => {
  test('typing in the body and pausing saves the draft', async ({ page }) => {
    const words = `Typed into the body and left alone ${Date.now()}`
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.type(words)
    await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })

    await page.reload()
    await page.waitForSelector('.bm-prose')
    await expect(page.locator('.bm-prose')).toContainText(words)
  })

  test('a timed save flashes a small "Saved" at the bottom, not a toast', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').pressSequentially(`Quietly saved ${Date.now()}`)
    await expect(page.locator('[data-saved-pulse].on')).toHaveText(/^Saved/, { timeout: 10_000 })
    await expect(page.locator('.toasts .toast')).toHaveCount(0)
  })

  test('typing in the subject and pausing saves it', async ({ page }) => {
    const subject = `A subject nobody saved by hand ${Date.now()}`
    await newDraft(page)
    await page.locator('#subject').pressSequentially(subject)
    await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })

    await page.reload()
    await expect(page.locator('#subject')).toHaveValue(subject)
  })

  test('changing the excerpt saves it', async ({ page }) => {
    const excerpt = `An excerpt, typed and left ${Date.now()}`
    await newDraft(page)
    await page.locator('#subject').fill(`Excerpt draft ${Date.now()}`)
    await page.locator('#excerpt').fill(excerpt)
    await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })

    await page.reload()
    await expect(page.locator('#excerpt')).toHaveValue(excerpt)
  })

  test('a new draft adopts its address after the first save', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').fill(`Adopted ${Date.now()}`)
    await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })

    await expect(page).toHaveURL(/\/broadcasts\/\d+$/)
  })

  test('a new draft saved several times is one row, not several', async ({ page }) => {
    const subject = `One row only ${Date.now()}`
    await newDraft(page)
    await page.locator('#subject').fill(subject)
    await page.locator('.bm-prose').click()
    for (const words of ['First paragraph. ', 'Second thought. ', 'Third, after a pause.']) {
      await page.keyboard.type(words)
      await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })
    }
    await page.keyboard.press('ControlOrMeta+s')
    await state(page).filter({ hasText: /^Saved/ }).waitFor({ timeout: 10_000 })

    expect(await rowsTitled(page, subject)).toBe(1)
  })

  test('pressing Save while the first autosave is still out files one row', async ({ page }) => {
    const subject = `Save pressed mid-save ${Date.now()}`
    await newDraft(page)
    // Hold the first write so Save is pressed while it is still creating the row.
    let release: () => void = () => {}
    const held = new Promise<void>((r) => (release = r))
    await page.route('**/broadcasts/autosave', async (route) => {
      await held
      await route.continue()
    })
    await page.locator('#subject').fill(subject)
    await page.keyboard.press('ControlOrMeta+s')
    // The Save button's own post: to "create" without the fix, to the draft's
    // edit route with it.
    const submitted = page.waitForResponse(
      (r) => r.request().method() === 'POST' && /^\/broadcasts(\/\d+\/edit)?$/.test(new URL(r.url()).pathname),
    )
    await page.getByRole('button', { name: 'Save draft' }).first().click()
    release()
    await submitted
    await page.unrouteAll({ behavior: 'ignoreErrors' })

    expect(await rowsTitled(page, subject)).toBe(1)
  })

  test('a failed save says so', async ({ page }) => {
    await newDraft(page)
    await page.route('**/broadcasts/autosave', (route) => route.abort())
    await page.locator('#subject').fill(`Offline ${Date.now()}`)
    await page.keyboard.press('ControlOrMeta+s')

    await expect(state(page)).toHaveText(/^Not saved/)
  })

  test('a failed save is retried on its own until it lands', async ({ page }) => {
    const subject = `Retried after a blip ${Date.now()}`
    await newDraft(page)
    let failures = 1
    await page.route('**/broadcasts/autosave', (route) =>
      failures-- > 0 ? route.abort() : route.continue(),
    )
    await page.locator('#subject').fill(subject)
    await page.keyboard.press('ControlOrMeta+s')
    await state(page).filter({ hasText: /^Not saved/ }).waitFor()

    // Nothing else is typed: only the retry can save it.
    await expect(state(page)).toHaveText(/^Saved/, { timeout: 10_000 })
  })

  test('leaving with a save not yet landed asks first', async ({ page }) => {
    await newDraft(page)
    await page.route('**/broadcasts/autosave', () => {
      // Never answered: the save is still out when the page closes.
    })
    await page.locator('.bm-prose').click()
    await page.keyboard.type('Words still on their way to the server.')
    const dialog = page.waitForEvent('dialog')
    await page.close({ runBeforeUnload: true })

    expect((await dialog).type()).toBe('beforeunload')
  })

  test('opening a draft and leaving it untouched saves nothing', async ({ page }) => {
    await page.goto('/broadcasts')
    await page.getByRole('link', { name: 'Draft: everything the editor can do' }).first().click()
    await page.waitForSelector('.bm-prose')
    const writes: string[] = []
    page.on('request', (r) => {
      if (r.url().endsWith('/autosave')) writes.push(r.url())
    })
    // Longer than the idle delay and the backstop's interval together.
    await page.waitForTimeout(12_000)

    expect(writes).toEqual([])
  })
})
