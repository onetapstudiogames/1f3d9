import { expect, test, type Page } from '@playwright/test'
import { POSTCARD_SEEN_ID } from '../src/postcards/window-banner.ts'
import { ANNOUNCEMENT_STORAGE_KEY } from '../src/window-client/announcement.ts'

// Decision 228: the yearly postcard's banner and envelope on the window. The browser test
// server's UTC day decides whether they are there; each test puts the ordinary day back.
const MAIL = '#postcard-mail'
// The envelope comes 0.9 seconds after the page; this is well past it.
const PAST_THE_ENVELOPE_MS = 1_500

async function serverDay(page: Page, date: string | null): Promise<void> {
  const response = await page.request.post('/__e2e/season-date', { data: { date } })
  expect(response.ok()).toBe(true)
}

async function shop(page: Page, open: boolean): Promise<void> {
  const ads = [{ versionId: 1, spot: 'window_top', line: 'Shop 1', link: 'https://localhost/shop' }]
  const response = await page.request.post('/__e2e/ads', { data: { open, ads } })
  expect(response.ok()).toBe(true)
}

const mail = (page: Page) => page.getByRole('dialog', { name: "You've got mail!" })
const banner = (page: Page) => page.getByRole('region', { name: 'Yearly postcard from the city' })
const seen = (page: Page) => page.evaluate(key => localStorage.getItem(key), ANNOUNCEMENT_STORAGE_KEY)
const openDialogs = (page: Page) => page.locator('dialog[open], #announcement:not([hidden])')

test.beforeEach(async ({ page }) => {
  await serverDay(page, '2026-12-23')
  await page.route(/\/postcards(?:\?.*)?$/u, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Postcards</title><h1>Postcards</h1>' }))
})

test.afterEach(async ({ page }) => {
  await serverDay(page, null)
  await shop(page, false)
})

test('the envelope comes once: focus goes in and stays in, Escape closes it, and the banner stays', async ({ page }) => {
  const problems: string[] = []
  page.on('console', message => { if (/Content Security Policy|Refused to/iu.test(message.text())) problems.push(message.text()) })
  page.on('pageerror', error => problems.push(error.message))
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
  const open = mail(page).getByRole('link', { name: 'Open it', exact: true })
  const later = mail(page).getByRole('button', { name: 'Later', exact: true })
  await expect(open).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(later).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(open).toBeFocused()
  await page.keyboard.press('Shift+Tab')
  await expect(later).toBeFocused()

  await page.keyboard.press('Escape')
  await expect(mail(page)).toBeHidden()
  await expect(banner(page).getByRole('link', { name: 'Open it', exact: true })).toBeFocused()
  expect(await seen(page)).toBe(JSON.stringify([POSTCARD_SEEN_ID]))

  await page.reload()
  await expect(banner(page)).toBeVisible()
  await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(0)
  expect(await page.evaluate(() => [...document.fonts].filter(font => font.family.includes('Postcard')).map(font => font.status))).toEqual(['loaded', 'loaded'])
  expect(problems).toEqual([])
})

test('an envelope left open without a press does not come back on the next visit', async ({ page }) => {
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
  expect(await seen(page)).toBe(JSON.stringify([POSTCARD_SEEN_ID]))
  await page.reload()
  await expect(banner(page)).toBeVisible()
  await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(0)
})

// The page waits before the envelope. Another tab may show it in that time, and a page left
// that early goes on waiting when the Back button brings it back.
test('an envelope seen elsewhere while this page waits does not come here too', async ({ page }) => {
  await page.clock.install({ time: Date.parse('2026-12-23T12:00:00Z') })
  await page.clock.pauseAt(Date.parse('2026-12-23T12:00:01Z'))
  await page.goto('/window')
  await expect(banner(page)).toBeVisible()
  await page.evaluate(([key, id]) => localStorage.setItem(key!, JSON.stringify([id])), [ANNOUNCEMENT_STORAGE_KEY, POSTCARD_SEEN_ID])
  await page.clock.runFor(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(0)

  // The same wait does bring it to a browser that has not seen it.
  await page.evaluate(key => localStorage.removeItem(key), ANNOUNCEMENT_STORAGE_KEY)
  await page.reload()
  await expect(banner(page)).toBeVisible()
  await page.clock.runFor(PAST_THE_ENVELOPE_MS)
  await expect(mail(page)).toBeVisible()
})

test('opening the postcard page by its own link means no envelope later, but only while it is open', async ({ page }) => {
  await page.unrouteAll()
  await page.goto('/postcards')
  await expect(page.getByRole('link', { name: 'Close', exact: true })).toBeVisible()
  expect(await seen(page)).toBe(JSON.stringify([POSTCARD_SEEN_ID]))
  await page.goto('/window')
  await expect(banner(page)).toBeVisible()
  await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(0)

  // Once it has closed there is no envelope to spare anyone, so the page keeps nothing.
  await page.evaluate(key => localStorage.removeItem(key), ANNOUNCEMENT_STORAGE_KEY)
  await serverDay(page, '2027-01-02')
  await page.goto('/postcards')
  await expect(page.getByRole('link', { name: 'Close', exact: true })).toBeVisible()
  expect(await seen(page)).toBeNull()
})

test('focus goes back to where it was before the envelope came', async ({ page }) => {
  await page.goto('/window')
  await page.locator('#directory-search').focus()
  await mail(page).getByRole('button', { name: 'Later', exact: true }).click()
  await expect(page.locator('#directory-search')).toBeFocused()
})

test('the banner and the envelope are not drawn with the graphics chip, which stalls and forgets pictures on Android', async ({ page }) => {
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
  for (const place of [banner(page), page.locator(MAIL)]) {
    const chips = await place.evaluate(element => [...element.querySelectorAll('canvas')]
      .map(canvas => canvas.getContext('2d')!.getContextAttributes().willReadFrequently))
    expect(chips.length).toBeGreaterThan(0)
    expect(chips).not.toContain(false)
  }
})

test('Later closes it and joins the list of closed announcements', async ({ page }) => {
  await page.addInitScript(([key]) => { if (!localStorage.getItem(key!)) localStorage.setItem(key!, '["older"]') }, [ANNOUNCEMENT_STORAGE_KEY])
  await page.goto('/window')
  await mail(page).getByRole('button', { name: 'Later', exact: true }).click()
  await expect(mail(page)).toBeHidden()
  await expect(banner(page)).toBeVisible()
  expect(await seen(page)).toBe(JSON.stringify(['older', POSTCARD_SEEN_ID]))
})

test('both open /postcards, from=app goes along, and Back finds the window without the envelope', async ({ page }) => {
  await page.goto('/window?from=app')
  await mail(page).getByRole('link', { name: 'Open it', exact: true }).click()
  await expect(page).toHaveURL(/\/postcards\?from=app$/u)
  await page.goBack()
  await expect(banner(page)).toBeVisible()
  await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(0)
  // The postcard on the banner sways, so it is never "stable" to the test runner.
  await banner(page).locator('.ypcard').click({ force: true })
  await expect(page).toHaveURL(/\/postcards\?from=app$/u)
})

test('the envelope stays away from a page opened for another dialog, and comes on the next visit', async ({ page }) => {
  for (const [path, name] of [
    ['/window#free-credits', '#free-credits-dialog'],
    ['/window#move-in', '#move-in-dialog'],
    ['/window?welcome', '#move-in-dialog'],
    ['/window/note/5', '#record-detail'],
  ] as const) {
    await page.goto('about:blank')
    await page.goto(path)
    await expect(page.locator(name), path).toBeVisible()
    await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
    await expect(openDialogs(page), path).toHaveCount(1)
    await page.keyboard.press('Escape')
    await expect(page.locator(name), path).toBeHidden()
    await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
    await expect(openDialogs(page), path).toHaveCount(0)
    expect(await seen(page), path).toBeNull()
  }
  await page.goto('about:blank')
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
})

test('a dialog opened before the envelope comes keeps it away', async ({ page }) => {
  await page.goto('/window')
  await page.getByRole('button', { name: 'Free Credits!', exact: true }).click()
  await page.waitForTimeout(PAST_THE_ENVELOPE_MS)
  await expect(openDialogs(page)).toHaveCount(1)
  await expect(mail(page)).toBeHidden()
})

test('without browser storage the envelope comes once per page load', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(window, 'localStorage', { get() { throw new Error('storage is blocked') } })
  })
  await page.goto('/window')
  await mail(page).getByRole('button', { name: 'Later', exact: true }).click()
  await expect(mail(page)).toBeHidden()
  await page.reload()
  await expect(mail(page)).toBeVisible()
})

test('the postcard stays inside the envelope until it slides out', async ({ page }) => {
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
  for (const at of [0, 200, 400, 800, 1_000, 1_200]) {
    const room = await page.locator(MAIL).evaluate((dialog, time) => {
      for (const animation of dialog.getAnimations({ subtree: true })) { animation.pause(); animation.currentTime = time }
      // Measured with the envelope upright, so its tilt on the way down does not matter.
      const envelope = dialog.querySelector<HTMLElement>('.env')!
      envelope.style.animation = 'none'
      const out = envelope.getBoundingClientRect(), card = dialog.querySelector('.ecard')!.getBoundingClientRect()
      envelope.style.animation = ''
      return Math.min(card.left - out.left, card.top - out.top, out.right - card.right, out.bottom - card.bottom)
    }, at)
    expect(room, `at ${at} ms`).toBeGreaterThan(0)
  }
})

test('with reduced motion everything stands finished and still', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/window')
  await expect(mail(page)).toBeVisible()
  await expect(mail(page).getByRole('link', { name: 'Open it', exact: true })).toBeVisible()
  const moving = await page.evaluate(() => ['#postcard-mail', '#postcard-banner']
    .flatMap(id => document.querySelector(id)!.getAnimations({ subtree: true })).length)
  expect(moving).toBe(0)
})

test('nothing runs off the page or over the postcard at any width, with the ad shop open too', async ({ page }) => {
  await shop(page, true)
  await page.addInitScript(([key, id]) => localStorage.setItem(key!, JSON.stringify([id])), [ANNOUNCEMENT_STORAGE_KEY, POSTCARD_SEEN_ID])
  for (const width of [320, 390, 600, 768, 1100, 1160, 1440]) {
    await page.setViewportSize({ width, height: 900 })
    await page.goto('/window')
    await expect(page.locator('#postcard-banner .ypcard .card')).toBeVisible()
    await expect(page.locator('aside.ad-spot[data-ad-spot="window_top"]')).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const layout = await page.evaluate(() => {
      const box = (selector: string) => document.querySelector(selector)!.getBoundingClientRect()
      const words = document.createRange()
      words.selectNodeContents(document.querySelector('.yph')!)
      return {
        height: box('.yp').height,
        sideways: document.documentElement.scrollWidth - document.documentElement.clientWidth,
        gap: box('.ypcard').left - words.getBoundingClientRect().right,
        buttonInside: box('.yp').bottom - box('#postcard-open').bottom,
        cardInside: box('.yp').bottom - box('.ypcard').bottom,
      }
    })
    expect(layout.height, String(width)).toBeCloseTo(252, 1)
    expect(layout.sideways, String(width)).toBeLessThanOrEqual(0)
    for (const room of [layout.gap, layout.buttonInside, layout.cardInside]) expect(room, `${width} ${JSON.stringify(layout)}`).toBeGreaterThan(0)

    // With text alone at twice its size the banner grows, so its words stay off the buttons under it.
    const room = await page.evaluate(() => {
      const parts = [...document.querySelectorAll<HTMLElement>('.yptext *')]
      const sizes = parts.map(part => parseFloat(getComputedStyle(part).fontSize))
      parts.forEach((part, i) => { part.style.fontSize = `${sizes[i]! * 2}px` })
      return document.querySelector('.yp')!.getBoundingClientRect().bottom - document.querySelector('#postcard-open')!.getBoundingClientRect().bottom
    })
    expect(room, `${width}, large text`).toBeGreaterThan(0)
  }
})

test('outside the dates the window has no banner, no envelope and asks for neither file', async ({ page }) => {
  const asked: string[] = []
  page.on('request', request => { if (request.url().includes('/postcards')) asked.push(request.url()) })
  for (const date of ['2026-12-21', '2027-01-02']) {
    await serverDay(page, date)
    await page.goto('/window')
    await expect(page.locator('#postcard-banner, #postcard-mail')).toHaveCount(0)
  }
  expect(asked).toEqual([])
})
