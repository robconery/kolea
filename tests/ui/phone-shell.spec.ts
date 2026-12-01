/**
 * The console on a phone: an app, not a shrunken website.
 *
 * A tab bar at the thumb, the section's pages as a strip, every other screen
 * behind More, a back chevron one level down, and a manifest so it can live on
 * the Home Screen. None of this exists until a narrow browser lays it out.
 */
import { expect, test } from '@playwright/test'

test.use({ viewport: { width: 393, height: 852 }, hasTouch: true, isMobile: true })

test.describe('The console on a phone', () => {
  test('shows a tab bar with the current section lit', async ({ page }) => {
    await page.goto('/subscribers')
    const tabs = page.locator('nav.tabbar')
    await expect(tabs).toHaveAttribute('aria-label', 'Sections')
    await expect(tabs.getByRole('link')).toHaveText(['Home', 'Audience', 'Mail', 'Analytics', 'Money'])
    await expect(tabs.getByRole('link', { name: 'Audience' })).toHaveAttribute('aria-current', 'page')
  })

  test('lists the section pages in a strip, the current one marked', async ({ page }) => {
    await page.goto('/subscribers')
    await expect(page.locator('.secbar a[aria-current="page"]')).toHaveText('Subscribers')
  })

  test('opens every screen from More and closes it with Escape', async ({ page }) => {
    await page.goto('/subscribers')
    await page.locator('.mobar .more').click()
    await expect(page.locator('.sheet').getByRole('link', { name: 'Dashboard' })).toBeInViewport()
    await page.keyboard.press('Escape')
    await expect(page.locator('#rail-open')).not.toBeChecked()
  })

  test('puts a back chevron on a page one level down, named for where it goes', async ({ page }) => {
    await page.goto('/subscribers')
    const href = await page.locator('table a[href^="/subscribers/"]').first().getAttribute('href')
    await page.goto(href ?? '/subscribers')
    await expect(page.locator('.mobar .back')).toBeVisible()
    await expect(page.locator('.mobar .back')).toHaveText('Subscribers')
    await page.goto('/subscribers')
    await expect(page.locator('.mobar .back')).toBeHidden()
  })

  test('hides the tab bar while writing mail', async ({ page }) => {
    await page.goto('/broadcasts/new')
    await expect(page.locator('.tabbar')).toHaveCount(0)
  })

  test('serves a manifest for the Home Screen', async ({ page, request }) => {
    await page.goto('/')
    await expect(page.locator('link[rel="manifest"]')).toHaveAttribute('href', '/manifest.webmanifest')
    const manifest = await (await request.get('/manifest.webmanifest')).json()
    expect(manifest.display).toBe('standalone')
  })

  test('never scrolls sideways on the main screens', async ({ page }) => {
    for (const path of ['/', '/subscribers', '/broadcasts', '/analytics', '/sales', '/settings']) {
      await page.goto(path)
      const wide = await page.evaluate<number>('document.documentElement.scrollWidth - window.innerWidth')
      expect(wide, path).toBeLessThanOrEqual(0)
    }
  })
})
