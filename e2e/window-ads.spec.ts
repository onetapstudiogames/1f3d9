import { expect, test, type BrowserContext, type Page } from '@playwright/test'

// Decision 227: the window's ad spots in a real browser, against the real window, the real
// /ad/ routes and a pretend ad store (e2e/helpers/oauth-test-server/ad-showing.ts).

const SPOTS = [
  { versionId: 1, spot: 'window_top', tab: null },
  { versionId: 2, spot: 'things', tab: 'Things' },
  { versionId: 3, spot: 'place_pages', tab: 'Place' },
  { versionId: 4, spot: 'conversations', tab: 'Conversations' },
  { versionId: 5, spot: 'talk', tab: 'Talk' },
  { versionId: 6, spot: 'happenings', tab: 'Happenings' },
  { versionId: 7, spot: 'agreements', tab: 'Agreements' },
  { versionId: 8, spot: 'archive', tab: 'Archive' },
  { versionId: 9, spot: 'gazette', tab: 'Gazette' },
] as const
// Another site: the same test server under its other name, so a click leaves this origin.
const ADVERTISER = `https://localhost:${Number(process.env.E2E_PORT ?? 41_739)}`
const ADS = SPOTS.map(({ versionId, spot }) => ({
  versionId, spot, line: `Shop ${versionId}`, link: `${ADVERTISER}/__e2e/advertiser/shop-${versionId}?tag=fixed`,
}))
const TABS = SPOTS.flatMap(({ tab }) => tab === null ? [] : [tab])

async function shop(page: Page, open: boolean): Promise<void> {
  const response = await page.request.post('/__e2e/ads', { data: { open, ads: ADS } })
  expect(response.ok()).toBe(true)
}

async function routeGazette(page: Page): Promise<void> {
  await page.route('**/api/gazette**', route => route.fulfill({
    json: {
      first_print_at: '2026-08-31T16:00:00.000Z',
      submission_room: { place_id: 454, submissions_open: true },
      issues: [],
      has_more: false,
      next_before_issue_number: null,
    },
  }))
}

/** Every request this browser context makes, as method, origin and path. */
function recordRequests(context: BrowserContext): { method: string; origin: string; path: string }[] {
  const seen: { method: string; origin: string; path: string }[] = []
  context.on('request', request => {
    const url = new URL(request.url())
    seen.push({ method: request.method(), origin: url.origin, path: url.pathname + url.search })
  })
  return seen
}

const shownAds = (page: Page) => page.locator('aside.ad-spot:not([hidden]) img:visible')

async function expectLoaded(page: Page, spot: string): Promise<void> {
  const picture = page.locator(`aside.ad-spot[data-ad-spot="${spot}"]:not([hidden]) img`)
  await expect(picture).toBeVisible()
  await expect.poll(() => picture.evaluate(image => (image as HTMLImageElement).naturalWidth)).toBe(1456)
}

async function storage(page: Page): Promise<string[]> {
  return page.evaluate(() => [
    ...Object.keys(localStorage).map(key => `local:${key}`),
    ...Object.keys(sessionStorage).map(key => `session:${key}`),
    `cookie:${document.cookie}`,
  ].sort())
}

async function walkTabs(page: Page): Promise<void> {
  for (const tab of [...TABS, 'Map']) {
    await page.getByRole('tab', { name: tab, exact: true }).click()
    await expect(page.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true')
  }
}

test.afterEach(async ({ page }) => {
  await shop(page, false)
})

test('shop closed: no Advertise button, no spot and no ad request on any tab', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, false)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await walkTabs(page)
  await expect(page.locator('aside.ad-spot')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Advertise', exact: true })).toHaveCount(0)
  expect(requests.filter(request => request.path.startsWith('/ad/'))).toEqual([])
})

test('shop open: the top ad shows on Map, each tab draws once, and never more than two ads are on screen', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, true)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  const buttons = page.locator('.window-big-buttons .window-big-button')
  await expect(buttons).toHaveText(['Free Credits!', 'Subreddit', 'Android app', 'Advertise'])
  await expect(page.getByRole('link', { name: 'Advertise', exact: true })).toHaveAttribute('href', '/advertise')
  await expectLoaded(page, 'window_top')
  await expect(shownAds(page)).toHaveCount(1)
  const top = page.locator('aside.ad-spot[data-ad-spot="window_top"]')
  await expect(top.locator('.ad-label')).toHaveText('Ad')
  await expect(top.locator('.ad-label')).toHaveCSS('font-size', '15px')
  await expect(top.getByRole('link', { name: 'Report', exact: true })).toHaveAttribute('href', '/support')
  await expect(top.getByRole('link', { name: 'Advertise here', exact: true })).toHaveAttribute('href', '/advertise')
  await expect(top.locator('a.ad-link')).toHaveAttribute('rel', 'sponsored noopener noreferrer')
  await expect(top.locator('a.ad-link')).toHaveAttribute('target', '_blank')
  await expect(top.locator('a.ad-link')).toHaveAttribute('href', '/ad/1/go')
  await expect(top.locator('img')).toHaveAttribute('alt', 'Shop 1')

  for (const { spot, tab } of SPOTS) {
    if (tab === null) continue
    await page.getByRole('tab', { name: tab, exact: true }).click()
    await expectLoaded(page, spot)
    await expect(shownAds(page)).toHaveCount(2)
    const picture = page.locator(`aside.ad-spot[data-ad-spot="${spot}"] img`)
    await expect(picture).toHaveAttribute('loading', 'lazy')
    // The picture's height is reserved by its width and height before its bytes arrive.
    expect(await picture.evaluate(image => [image.getAttribute('width'), image.getAttribute('height')])).toEqual(['1456', '180'])
    if (spot === 'place_pages') await expect(page.locator('#place-panel .ad-note')).toHaveText("Not from this place's owner.")
  }
  await page.getByRole('tab', { name: 'Map', exact: true }).click()
  await expect(shownAds(page)).toHaveCount(1)
  // Opening every tab again draws nothing new.
  await walkTabs(page)
  const picks = requests.filter(request => request.path.startsWith('/ad/pick'))
  expect(picks.map(request => request.path).sort()).toEqual(SPOTS.map(({ spot }) => `/ad/pick?spot=${spot}`).sort())
  expect(requests.filter(request => request.method === 'HEAD').length).toBeGreaterThanOrEqual(TABS.length)
})

test('ad requests stay on this site, nothing is stored, and the only request to another site is the click', async ({ page, context }) => {
  await routeGazette(page)
  await shop(page, false)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await walkTabs(page)
  const closedStorage = await storage(page)

  const requests = recordRequests(context)
  await shop(page, true)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expectLoaded(page, 'window_top')
  await walkTabs(page)
  await expectLoaded(page, 'window_top')
  const origin = new URL(page.url()).origin
  expect(requests.filter(request => request.origin !== origin)).toEqual([])
  expect(requests.filter(request => request.path.startsWith('/ad/')).length).toBeGreaterThan(9)
  expect(await context.cookies()).toEqual([])
  expect(await storage(page)).toEqual(closedStorage)

  const opened = context.waitForEvent('page')
  await page.locator('aside.ad-spot[data-ad-spot="window_top"] a.ad-link').click()
  const advertiser = await opened
  await advertiser.waitForLoadState()
  expect(advertiser.url()).toBe(`${ADVERTISER}/__e2e/advertiser/shop-1?tag=fixed`)
  const outside = requests.filter(request => request.origin !== origin)
  expect(outside).toEqual([{ method: 'GET', origin: ADVERTISER, path: '/__e2e/advertiser/shop-1?tag=fixed' }])
  expect(requests.some(request => request.path === '/ad/1/go')).toBe(true)
  await advertiser.close()
})

test('from the Android app, with the shop open, no button, no spot and no ad request, after tabs and a reload', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, true)
  await page.goto('/window?from=app')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect(page.locator('html')).toHaveAttribute('data-from-app', 'true')
  await walkTabs(page)
  await expect(page.locator('#live-link')).toHaveAttribute('href', '/live?from=app')
  await page.reload()
  await expect(page.locator('#window-status')).toContainText('Watching')
  await walkTabs(page)
  await expect(page.locator('aside.ad-spot')).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Advertise', exact: true })).toHaveCount(0)
  await expect(page.getByRole('link', { name: 'Android app', exact: true })).toHaveCount(0)
  expect(requests.filter(request => request.path.startsWith('/ad/'))).toEqual([])
})

test('an address with a second or empty-first from value still keeps the app marker, and makes no ad request after tabs and a reload', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, true)
  for (const marker of ['from=web&from=app', 'from=&from=app']) {
    await page.goto(`/window/talk?${marker}`)
    await expect(page.locator('#window-status')).toContainText('Watching')
    await expect(page.locator('html')).toHaveAttribute('data-from-app', 'true')
    // The window rewrites its address with the one marker.
    await expect.poll(() => new URL(page.url()).search).toBe('?from=app')
    await expect(page.locator('#live-link')).toHaveAttribute('href', '/live?from=app')
    await walkTabs(page)
    await page.reload()
    await expect(page.locator('#window-status')).toContainText('Watching')
    await expect(page.locator('html')).toHaveAttribute('data-from-app', 'true')
    await walkTabs(page)
    await expect(page.locator('#live-link')).toHaveAttribute('href', '/live?from=app')
    await expect(page.locator('aside.ad-spot')).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Advertise', exact: true })).toHaveCount(0)
  }
  expect(requests.filter(request => request.path.startsWith('/ad/'))).toEqual([])
})

test('opening any tab, Map included, rechecks the top ad and removes it if it ended, with no new draw', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, true)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expectLoaded(page, 'window_top')
  await page.getByRole('tab', { name: 'Talk', exact: true }).click()
  await expectLoaded(page, 'talk')

  // The top ad ends while Talk is open; going to Map rechecks it there.
  expect((await page.request.post('/__e2e/ads/showing', { data: { versionId: 1, showing: false } })).ok()).toBe(true)
  await page.getByRole('tab', { name: 'Map', exact: true }).click()
  await expect(page.locator('aside.ad-spot[data-ad-spot="window_top"]')).toBeHidden()
  await expect(shownAds(page)).toHaveCount(0)
  expect(requests.some(request => request.method === 'HEAD' && request.path === '/ad/1.png')).toBe(true)

  // Back on Talk: its own ad still shows, the top spot stays empty, and nothing is drawn again.
  await page.getByRole('tab', { name: 'Talk', exact: true }).click()
  await expectLoaded(page, 'talk')
  await expect(shownAds(page)).toHaveCount(1)
  expect(requests.filter(request => request.path === '/ad/pick?spot=window_top')).toHaveLength(1)
  expect(requests.filter(request => request.path === '/ad/pick?spot=talk')).toHaveLength(1)
})

test('returning to a tab or to the page rechecks the ad on screen without a new draw, and removes one that ended', async ({ page, context }) => {
  const requests = recordRequests(context)
  await routeGazette(page)
  await shop(page, true)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expectLoaded(page, 'window_top')
  await page.getByRole('tab', { name: 'Talk', exact: true }).click()
  await expectLoaded(page, 'talk')
  await page.getByRole('tab', { name: 'Map', exact: true }).click()

  // Taken down while another tab was open: the picture already drawn goes on the recheck.
  expect((await page.request.post('/__e2e/ads/showing', { data: { versionId: 5, showing: false } })).ok()).toBe(true)
  await page.getByRole('tab', { name: 'Talk', exact: true }).click()
  await expect(page.locator('aside.ad-spot[data-ad-spot="talk"]')).toBeHidden()
  await expect(shownAds(page)).toHaveCount(1)
  expect(requests.filter(request => request.path === '/ad/pick?spot=talk')).toHaveLength(1)
  expect(requests.some(request => request.method === 'HEAD' && request.path === '/ad/5.png')).toBe(true)

  // The page shown again after another browser tab: the top ad is rechecked too.
  expect((await page.request.post('/__e2e/ads/showing', { data: { versionId: 1, showing: false } })).ok()).toBe(true)
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.locator('aside.ad-spot[data-ad-spot="window_top"]')).toBeHidden()
  await expect(shownAds(page)).toHaveCount(0)
  expect(requests.filter(request => request.path === '/ad/pick?spot=window_top')).toHaveLength(1)
})
