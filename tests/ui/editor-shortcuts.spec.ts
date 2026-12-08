// STORY-022 — The composer saves what I wrote
// SPEC 3.1
//
// The keyboard shortcuts the hosted product has: Ctrl-S / ⌘S saves, Ctrl-K /
// ⌘K links, and Escape puts away whatever popped up. Keyboard handling is the
// browser's business, so only a browser can say these work — and the one that
// matters most, ⌘S, must never fall through to the browser's "Save page as".
import { expect, test, type Page } from '@playwright/test'

const state = (page: Page) => page.locator('[data-save-state]')

async function newDraft(page: Page): Promise<void> {
  await page.goto('/broadcasts/new')
  await page.waitForSelector('.bm-prose')
}

// Page scripts are strings: the test tsconfig has no DOM types, and these run
// in the browser, not here.

/** Records whether the page claimed the last ⌘S, seen after every handler ran. */
async function watchSaveKey(page: Page): Promise<void> {
  await page.evaluate(`addEventListener('keydown', (e) => {
    if (e.key.toLowerCase() === 's') window.claimed = e.defaultPrevented
  })`)
}
const claimed = (page: Page) => page.evaluate<boolean | undefined>('window.claimed')

test.describe('Keyboard shortcuts', () => {
  test('⌘S in the composer saves straight away, without waiting for the timer', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').fill(`Saved by the shortcut ${Date.now()}`)
    // Well inside the two-second idle delay: only the shortcut can be this quick.
    const write = page.waitForRequest((r) => r.url().endsWith('/broadcasts/autosave'), { timeout: 1000 })
    await page.keyboard.press('ControlOrMeta+s')

    expect((await write).method()).toBe('POST')
  })

  test('⌘S in the composer says it saved', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').fill(`Says saved ${Date.now()}`)
    await page.keyboard.press('ControlOrMeta+s')

    await expect(state(page)).toHaveText(/^Saved/, { timeout: 3000 })
  })

  test('⌘S in the composer pops a toast you cannot miss', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').fill(`Toasted ${Date.now()}`)
    await page.keyboard.press('ControlOrMeta+s')

    await expect(page.locator('.toasts .toast')).toHaveText('Saved.', { timeout: 3000 })
  })

  test('a saved page shows its message as a toast, and a reload does not repeat it', async ({ page }) => {
    await page.goto('/broadcasts?flash=Saved.')
    await expect(page.locator('.toasts .toast')).toHaveText('Saved.')
    // Top centre, where the eye is after pressing Save in the bar.
    const box = await page.locator('.toasts .toast').boundingBox()
    expect(box!.y).toBeLessThan(80)
    expect(new URL(page.url()).searchParams.has('flash')).toBe(false)
  })

  test('⌘S in the composer never reaches the browser', async ({ page }) => {
    await newDraft(page)
    await watchSaveKey(page)
    await page.locator('#subject').fill(`No dialog ${Date.now()}`)
    await page.keyboard.press('ControlOrMeta+s')

    expect(await claimed(page)).toBe(true)
  })

  test('⌘S works from inside the editor too', async ({ page }) => {
    await newDraft(page)
    await page.locator('#subject').fill(`From the editor ${Date.now()}`)
    await page.locator('.bm-prose').click()
    await page.keyboard.type('Saved from the body.')
    const write = page.waitForRequest((r) => r.url().endsWith('/broadcasts/autosave'), { timeout: 1000 })
    await page.keyboard.press('ControlOrMeta+s')

    expect((await write).method()).toBe('POST')
  })

  test('⌘S in a sequence step saves it straight away', async ({ page }) => {
    await page.goto('/sequences')
    await page.getByRole('link', { name: 'Ruby onboarding' }).first().click()
    await page.locator('a[href*="/steps/"]').first().click()
    await page.waitForSelector('.bm-prose')
    await page.locator('#subject').press('End')
    await page.keyboard.type(' (edited)')
    const write = page.waitForRequest((r) => /\/steps\/autosave$/.test(r.url()), { timeout: 1000 })
    await page.keyboard.press('ControlOrMeta+s')

    expect((await write).method()).toBe('POST')
  })

  test('⌘S on a sent broadcast presses its Save changes button', async ({ page }) => {
    await page.goto('/broadcasts')
    await page.getByRole('link', { name: 'From the archive: a picture from the harbour' }).first().click()
    await page.waitForSelector('.bm-prose')
    // Note which button submitted, and stop the save going through: this
    // test is about the key, not about rewriting the seeded broadcast.
    await page.evaluate(`document.addEventListener('submit', (e) => {
      window.submitter = e.submitter?.textContent?.trim()
      e.preventDefault()
    }, true)`)
    await page.locator('.bm-prose').click()
    await page.keyboard.press('ControlOrMeta+s')

    expect(await page.evaluate<string | undefined>('window.submitter')).toBe('Save changes')
  })

  test('⌘K with nothing selected adds the address as its own link', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.type('Read this: ')
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog', { name: 'Link' }).getByRole('textbox').fill('example.test/notes')
    await page.keyboard.press('Enter')

    await expect(page.locator('.bm-prose a[href="https://example.test/notes"]')).toHaveText('example.test/notes')
  })

  test('words typed after a ⌘K link are not part of it', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog', { name: 'Link' }).getByRole('textbox').fill('https://example.test/a')
    await page.keyboard.press('Enter')
    await page.keyboard.type(' and then more')

    await expect(page.locator('.bm-prose a')).toHaveText('https://example.test/a')
  })

  test('⌘K over selected words links them', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.type('the archive')
    // A triple click selects the paragraph. Shift+Home does not move the caret
    // on every platform, and a run of Shift+Arrow straight after typing can be
    // undone by the writing coach redrawing its underlines.
    await page.locator('.bm-prose p').first().click({ clickCount: 3 })
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog', { name: 'Link' }).getByRole('textbox').fill('https://example.test/archive')
    await page.keyboard.press('Enter')

    await expect(page.locator('.bm-prose a[href="https://example.test/archive"]')).toHaveText('the archive')
  })

  test('Escape closes the link field without linking anything', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.press('ControlOrMeta+k')
    await page.getByRole('dialog', { name: 'Link' }).waitFor()
    await page.keyboard.press('Escape')

    await expect(page.getByRole('dialog', { name: 'Link' })).toHaveCount(0)
  })

  test('Escape closes the slash menu', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.type('/')
    await page.locator('.bm-menu').waitFor()
    await page.keyboard.press('Escape')

    await expect(page.locator('.bm-menu')).toHaveCount(0)
  })

  test('Escape closes the slash menu when nothing matches', async ({ page }) => {
    await newDraft(page)
    await page.locator('.bm-prose').click()
    await page.keyboard.type('/zzzz')
    await page.locator('.bm-menu-empty').waitFor()
    await page.keyboard.press('Escape')

    await expect(page.locator('.bm-menu')).toHaveCount(0)
  })
})

test.describe('A sent broadcast written in markdown', () => {
  async function openArchive(page: Page): Promise<void> {
    await page.goto('/broadcasts')
    await page.getByRole('link', { name: 'From the archive: a picture from the harbour' }).first().click()
    await page.waitForSelector('.bm-prose')
  }

  test('opens in the editor with its words', async ({ page }) => {
    await openArchive(page)
    await expect(page.locator('.bm-prose')).toContainText('The tide was out when I got there.')
  })

  test('opens in the editor with its picture, not the picture’s alt text', async ({ page }) => {
    await openArchive(page)
    await expect(page.locator('.bm-prose img[src="/logo.png"]')).toHaveAttribute('alt', 'A plover on the sand')
  })
})
