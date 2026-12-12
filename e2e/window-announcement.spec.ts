import { expect, test, type Page } from '@playwright/test'
import { ANDROID_PLAY_URL } from '../src/android-play-url.ts'
import { ANNOUNCEMENT_STORAGE_KEY, WINDOW_ANNOUNCEMENT } from '../src/window-client/announcement.ts'

// The server decides by its UTC day whether the announcement runs; these tests
// move the browser test server inside its window and back to its ordinary day.
const ANNOUNCEMENT = WINDOW_ANNOUNCEMENT!

async function serverDay(page: Page, date: string | null): Promise<void> {
  const response = await page.request.post('/__e2e/season-date', { data: { date } })
  expect(response.ok()).toBe(true)
}

function dialog(page: Page) {
  return page.getByRole('dialog', { name: ANNOUNCEMENT.title })
}

test.beforeEach(async ({ page }) => {
  await serverDay(page, '2026-12-13')
})

test.afterEach(async ({ page }) => {
  await serverDay(page, null)
})

test('the announcement opens once with focus inside, keeps Tab inside, and Escape returns focus', async ({ page }) => {
  await page.goto('/window')
  const box = dialog(page)
  await expect(box).toBeVisible()
  await expect(box).toHaveAttribute('aria-modal', 'true')
  await expect(box).toBeFocused()
  await expect(box.getByRole('heading', { level: 2 })).toHaveText(ANNOUNCEMENT.title)
  await expect(box.locator('p')).toHaveCount(2)
  await expect(box.locator('li')).toHaveCount(0)
  const link = box.getByRole('link', { name: 'Get it on Google Play', exact: true })
  await expect(link).toHaveAttribute('href', ANDROID_PLAY_URL)
  await expect(link).toHaveAttribute('rel', 'external noopener')

  const body = page.locator('#announcement-body')
  const button = box.getByRole('button', { name: ANNOUNCEMENT.button, exact: true })
  await page.keyboard.press('Tab')
  await expect(body).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(link).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(button).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(body).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(button).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  await expect(page.getByRole('tab', { name: 'Map', exact: true })).toBeFocused()
  expect(await page.evaluate(key => localStorage.getItem(key), ANNOUNCEMENT_STORAGE_KEY)).toBe(JSON.stringify([ANNOUNCEMENT.id]))

  await page.reload()
  await expect(page.locator('#announcement')).toBeHidden()
})

test('the button closes it too, and the text scrolls on a short screen while the button stays in view', async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 300 })
  await page.goto('/window')
  const box = dialog(page)
  await expect(box).toBeVisible()
  const button = box.getByRole('button', { name: ANNOUNCEMENT.button, exact: true })
  await expect(button).toBeInViewport()
  const scrolls = await page.locator('#announcement-body').evaluate(element => element.scrollHeight > element.clientHeight)
  expect(scrolls).toBe(true)
  const sideways = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)
  expect(sideways).toBe(false)
  await button.click()
  await expect(box).toBeHidden()
  await page.reload()
  await expect(page.locator('#announcement')).toBeHidden()
})

test('without browser storage it shows once per page load', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage is blocked') } })
  })
  await page.goto('/window')
  const box = dialog(page)
  await expect(box).toBeVisible()
  await box.getByRole('button', { name: ANNOUNCEMENT.button, exact: true }).click()
  await expect(box).toBeHidden()
  await page.reload()
  await expect(box).toBeVisible()
})

test('nothing shows before the start day or from the end day on', async ({ page }) => {
  for (const date of ['2026-12-11', '2027-01-01']) {
    await serverDay(page, date)
    await page.goto('/window')
    await expect(page.locator('#announcement')).toBeHidden()
    await expect(page.locator('#announcement')).not.toHaveAttribute('data-announcement', /./u)
  }
})

test('nothing shows above the tabs: the holiday message is only in the pop-up', async ({ page }) => {
  await page.goto('/window')
  await expect(dialog(page)).toBeVisible()
  await expect(page.locator('#owner-notice')).toBeHidden()
  expect(await page.locator('#owner-notice-text').evaluate(element => element.textContent)).toBe('')
})

test('the window opened from the Android app shows the pop-up without the Google Play link', async ({ page }) => {
  await page.goto('/window?from=app')
  const box = dialog(page)
  await expect(box).toBeVisible()
  await expect(box.getByRole('heading', { level: 2 })).toHaveText(ANNOUNCEMENT.title)
  await expect(box.locator('p')).toHaveCount(1)
  await expect(box.locator('a')).toHaveCount(0)
  await expect(box).not.toContainText('Get it on Google Play')
  await box.getByRole('button', { name: ANNOUNCEMENT.button, exact: true }).click()
  await expect(box).toBeHidden()
})
