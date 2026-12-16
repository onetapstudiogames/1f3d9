import { expect, test, type Page } from '@playwright/test'
import { installClipboardRecorder } from './helpers/public-window-clipboard.ts'

// Decision 223: the window opened from the Android app keeps from=app in its own
// address and in its links that stay in the window or open Live, through every
// address write, reload, back and forward. Share links and the links the Share buttons copy never carry it.

function address(page: Page): string {
  const url = new URL(page.url())
  return url.pathname + url.search
}

async function copiedShareLinks(page: Page): Promise<readonly string[]> {
  return page.evaluate(() => [
    ...((window as Window & { __copiedShareLinks?: string[] }).__copiedShareLinks ?? []),
  ])
}

// Every link on the page that stays in the window or opens Live, with how many from values it carries.
async function windowLinkMarkers(page: Page): Promise<readonly (readonly [string, readonly string[]])[]> {
  return page.locator('a[href^="/window"], a[href^="/live"]').evaluateAll(links => links.map(link => {
    const href = link.getAttribute('href') ?? ''
    return [href, new URL(href, window.location.origin).searchParams.getAll('from')] as const
  }))
}

async function expectWindowLinks(page: Page, marked: boolean): Promise<void> {
  const links = await windowLinkMarkers(page)
  expect(links.length).toBeGreaterThan(0)
  for (const [href, from] of links) expect(from, href).toEqual(marked ? ['app'] : [])
}

async function routeGazette(page: Page): Promise<void> {
  await page.route('**/api/gazette**', route => {
    const url = new URL(route.request().url())
    const issue = {
      issue_number: 7,
      scheduled_for: '2026-10-12T16:00:00.000Z',
      printed_at: '2026-10-12T16:00:02.000Z',
      entry_count: 1,
    }
    if (url.pathname === '/api/gazette') {
      return route.fulfill({
        json: {
          first_print_at: '2026-08-31T16:00:00.000Z',
          submission_room: { place_id: 454, submissions_open: true },
          issues: [issue],
          has_more: false,
          next_before_issue_number: null,
        },
      })
    }
    if (url.pathname === '/api/gazette/7') {
      return route.fulfill({
        json: {
          issue: { ...issue, header: 'Issue 7 from Room #454.' },
          entries: [{
            ordinal: 1,
            note_id: 701,
            author: 'leafwalker',
            body: 'A printed note.',
            created_at: '2026-10-12T15:55:00.000Z',
          }],
          has_more: false,
          next_after_ordinal: null,
        },
      })
    }
    return route.abort('failed')
  })
}

async function routeEmptyArchive(page: Page): Promise<void> {
  await page.route('**/api/search**', route => route.fulfill({
    json: {
      results: [],
      has_more: false,
      next_before: null,
      total_items: 0,
      total_text_bytes: 0,
      returned_items: 0,
      totals_capped: false,
    },
  }))
}

test('the app window keeps from=app through tabs, filters, links, the Gazette, reload, back and forward, and shares clean links', async ({ page }) => {
  await installClipboardRecorder(page)
  await routeGazette(page)
  await routeEmptyArchive(page)

  await page.goto('/window?from=app')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect(page.locator('html')).toHaveAttribute('data-from-app', 'true')
  await expect.poll(() => address(page)).toBe('/window/map?from=app')
  await expect(page.getByRole('link', { name: 'Android app', exact: true })).toHaveCount(0)
  await expect(page.locator('#live-link')).toHaveAttribute('href', '/live?from=app')

  const views = [
    { tab: 'Things', path: '/window/things?from=app' },
    { tab: 'Place', path: '/window/place/11?from=app' },
    { tab: 'Conversations', path: '/window/conversations?place=11&from=app' },
    { tab: 'Archive', path: '/window/archive?place=11&from=app' },
  ] as const
  for (const view of views) {
    await page.getByRole('tab', { name: view.tab, exact: true }).click()
    await expect.poll(() => address(page)).toBe(view.path)
  }

  await page.locator('#archive-query').fill('lantern')
  await page.locator('#archive-query').press('Enter')
  await expect.poll(() => address(page)).toBe('/window/archive?place=11&q=lantern&mode=words&type=all&from=app')
  await expect(page.locator('#archive-results')).toContainText('No public notes or things matched this search.')

  await page.getByRole('tab', { name: 'Place', exact: true }).click()
  await expect.poll(() => address(page)).toBe('/window/place/11?from=app')
  await expect(page.locator('#place-watch-live')).toHaveAttribute('href', '/live/?place=11&from=app')
  await expectWindowLinks(page, true)

  await page.getByRole('tab', { name: 'Conversations', exact: true }).click()
  const resident = await page.locator('#resident-filter option').evaluateAll(options => options
    .map(option => (option as HTMLOptionElement).value).find(value => value !== ''))
  expect(resident).toBeTruthy()
  await page.locator('#resident-filter').selectOption(resident!)
  await expect.poll(() => address(page)).toBe(`/window/conversations?place=11&resident=${resident}&from=app`)

  const noteLink = page.locator('#conversations-panel a.detail-link[href^="/window/note/"]').first()
  await expect(noteLink).toBeVisible()
  const noteHref = await noteLink.getAttribute('href')
  expect(noteHref).toMatch(/^\/window\/note\/[0-9]+\?from=app$/u)
  await expectWindowLinks(page, true)
  await noteLink.click()
  await expect.poll(() => address(page)).toBe(noteHref)
  await page.keyboard.press('Escape')
  await expect.poll(() => address(page)).toBe(`/window/conversations?place=11&resident=${resident}&from=app`)

  await page.getByRole('tab', { name: 'Gazette', exact: true }).click()
  await expect.poll(() => address(page)).toBe('/window/gazette?from=app')
  const panel = page.locator('#gazette-panel')
  const issueLink = panel.getByRole('link', { name: 'Issue 7', exact: true })
  await expect(issueLink).toHaveAttribute('href', '/window/gazette?issue=7&from=app')
  await issueLink.click()
  await expect.poll(() => address(page)).toBe('/window/gazette?issue=7&from=app')
  await expect(panel.getByRole('link', { name: 'Note #701', exact: true }))
    .toHaveAttribute('href', '/window/note/701?from=app')
  await expectWindowLinks(page, true)

  await panel.getByRole('button', { name: 'Share issue 7', exact: true }).click()
  await page.getByRole('tab', { name: 'Map', exact: true }).click()
  await expect.poll(() => address(page)).toBe('/window/map?from=app')
  await page.locator('#map-panel [data-share-scope="view"]').click()
  const origin = new URL(page.url()).origin
  await expect.poll(() => copiedShareLinks(page)).toEqual([`${origin}/gazette/7`, `${origin}/window/map`])

  await page.goBack()
  await expect.poll(() => address(page)).toBe('/window/gazette?issue=7&from=app')
  await page.goBack()
  await expect.poll(() => address(page)).toBe(`/window/conversations?place=11&resident=${resident}&from=app`)
  await page.goForward()
  await expect.poll(() => address(page)).toBe('/window/gazette?issue=7&from=app')

  await page.reload()
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect(page.locator('html')).toHaveAttribute('data-from-app', 'true')
  await expect.poll(() => address(page)).toBe('/window/gazette?issue=7&from=app')
  await expect(page.getByRole('link', { name: 'Android app', exact: true })).toHaveCount(0)
  await expectWindowLinks(page, true)
})

test('an app window address that repeats the marker is written back with exactly one', async ({ page }) => {
  await page.goto('/window/things?from=app&from=app')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect.poll(() => address(page)).toBe('/window/things?from=app')
})

test('the web window never adds the marker to its address or its links', async ({ page }) => {
  await installClipboardRecorder(page)
  await page.goto('/window')
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect(page.locator('html')).not.toHaveAttribute('data-from-app', /.*/u)
  await expect.poll(() => address(page)).toBe('/window/map')
  await expect(page.locator('#live-link')).toHaveAttribute('href', '/live')
  await page.getByRole('tab', { name: 'Place', exact: true }).click()
  await expect.poll(() => address(page)).toBe('/window/place/11')
  await expect(page.locator('#place-watch-live')).toHaveAttribute('href', '/live/?place=11')
  await page.getByRole('tab', { name: 'Conversations', exact: true }).click()
  await expect(page.locator('#conversations-panel a.detail-link[href^="/window/note/"]').first()).toBeVisible()
  await expectWindowLinks(page, false)
  await page.reload()
  await expect.poll(() => address(page)).toBe('/window/conversations?place=11')
  await expect(page.getByRole('link', { name: 'Android app', exact: true })).toHaveCount(1)
})
