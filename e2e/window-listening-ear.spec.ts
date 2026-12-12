// Decision 215: the window's Place view shows a small still ear beside a resident while it
// is listening (wait_here), from the listening list GET /api/talk/now already serves. No ear
// in a quiet room or for a muted resident, none on any other view, none from a hidden tab,
// and none once the cue ends or a check fails. Every "no ear" case keeps a positive twin in
// the same city, so it cannot pass on a window that never draws an ear.
import { expect, test, type Page, type Route } from '@playwright/test'
import {
  ARCHIVIST, CELLAR, DIRECTORY, KEEPER, LANTERN_ROW, MUTED, MUTED_CELLAR, PLACES, SNAPSHOT,
  routeMutesCity,
} from './helpers/window-mutes-fixtures.ts'

const MUTES_KEY = '1f3d9:mutes:v1'
const ROOT_HASH = '#view=place&place=401'

type Cue = Readonly<{ place_id: number; resident_id: number; handle: string; listening_until: string }>

function cue(who: Readonly<{ id: number; handle: string }>, placeId: number, untilMs: number): Cue {
  return { place_id: placeId, resident_id: who.id, handle: who.handle, listening_until: new Date(untilMs).toISOString() }
}

function talkNow(listening: readonly Cue[], checkIntervalMs = 2000) {
  return {
    line_marker: '100',
    place_marker: '0',
    check_interval_ms: checkIntervalMs,
    listening,
    listening_page: { total_items: listening.length, returned_items: listening.length, has_more: false },
  }
}

type Answer = Readonly<{ status: number; body: unknown }>

// Answers GET /api/talk/now in order; the last answer repeats. Returns the request count.
async function routeTalkNow(page: Page, answers: (nowMs: number) => readonly Answer[]): Promise<{ count: () => number }> {
  let count = 0
  await page.route('**/api/talk/now', async route => {
    const nowMs = await page.evaluate(() => Date.now())
    const list = answers(nowMs)
    const answer = list[Math.min(count, list.length - 1)]!
    count += 1
    await route.fulfill({ status: answer.status, json: answer.body })
  })
  return { count: () => count }
}

async function openPlace(page: Page, hash = ROOT_HASH): Promise<void> {
  await page.goto('/window' + hash)
  await expect(page.locator('#window-status')).toContainText('Watching')
  await expect(page.locator('#directory-status')).not.toContainText('Loading the complete city directory')
}

function card(page: Page, handle: string) {
  return page.locator('#place-occupants .person-card').filter({
    has: page.locator('.resident-follow', { hasText: new RegExp('^' + handle + '$', 'u') }),
  })
}

function quietCellar(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(quietCellar)
  if (!value || typeof value !== 'object') return value
  const source = value as Record<string, unknown>
  const copy = Object.fromEntries(Object.entries(source).map(([key, inner]) => [key, quietCellar(inner)]))
  return source.id === MUTED_CELLAR && 'parent_id' in source ? { ...copy, quiet: true } : copy
}

// The mute city with its cellar quiet by its own mark, in every read the window makes of it.
async function routeQuietCellar(page: Page): Promise<void> {
  await page.route('**/api/window**', (route: Route) => {
    const url = new URL(route.request().url())
    if (url.searchParams.get('view') === 'directory') return route.fulfill({ json: quietCellar(DIRECTORY) })
    if (!url.searchParams.get('collection')) return route.fulfill({ json: quietCellar(SNAPSHOT) })
    return route.fallback()
  })
  await page.route('**/api/map**', (route: Route) => {
    const id = Number(new URL(route.request().url()).searchParams.get('parent_id'))
    const found = PLACES.find(row => row.id === id)
    if (!found) return route.fallback()
    return route.fulfill({
      json: quietCellar({
        view: 'outline', change_marker: '40', place: found, subplaces: found.children,
        subplaces_page: { has_more: false, next_before_subplace_id: null },
      }),
    })
  })
  await page.route(/\/api\/place\/\d+(\?.*)?$/u, (route: Route) => {
    const id = Number(/\/api\/place\/(\d+)/u.exec(new URL(route.request().url()).pathname)?.[1])
    const found = PLACES.find(row => row.id === id)
    if (!found) return route.fallback()
    return route.fulfill({ json: quietCellar({ place: { ...found, description: 'Described ' + found.name + '.' } }) })
  })
}

test('the Place view shows a still ear beside a listening resident, and none beside one shown in another room', async ({ page }) => {
  await routeMutesCity(page)
  await routeTalkNow(page, nowMs => [{
    status: 200,
    // The archivist stands in the root, so a cue that names it in the lantern row is stale.
    body: talkNow([cue(KEEPER, LANTERN_ROW, nowMs + 60_000), cue(ARCHIVIST, LANTERN_ROW, nowMs + 60_000)]),
  }])
  await openPlace(page)

  const ear = card(page, KEEPER.handle).getByRole('img', { name: 'Listening', exact: true })
  await expect(ear).toBeVisible()
  await expect(ear).toHaveAttribute('title', 'Listening')
  await expect(ear).toHaveClass(/listening-ear/u)
  await expect(page.locator('#place-occupants .listening-ear')).toHaveCount(1)
  await expect(card(page, ARCHIVIST.handle)).toBeVisible()
  await expect(card(page, ARCHIVIST.handle).locator('.listening-ear')).toHaveCount(0)
  const motion = await ear.evaluate(node => {
    const style = getComputedStyle(node)
    return { animation: style.animationName, transition: style.transitionDuration }
  })
  expect(motion).toEqual({ animation: 'none', transition: '0s' })
  await expect(ear.locator('a, button')).toHaveCount(0)
})

test('a quiet room shows no ear while a public room beside it does', async ({ page }) => {
  await routeMutesCity(page)
  await routeQuietCellar(page)
  await routeTalkNow(page, nowMs => [{
    status: 200,
    body: talkNow([cue(CELLAR, MUTED_CELLAR, nowMs + 60_000), cue(KEEPER, LANTERN_ROW, nowMs + 60_000)]),
  }])
  await openPlace(page)

  await expect(card(page, KEEPER.handle).locator('.listening-ear')).toHaveCount(1)
  await expect(page.locator('#place-occupants .person-card-quiet').first()).toBeVisible()
  await expect(page.locator('#place-occupants .person-card-quiet .listening-ear')).toHaveCount(0)
  await expect(page.locator('#place-occupants .listening-ear')).toHaveCount(1)
  await expect(page.locator('#place-occupants')).not.toContainText(CELLAR.handle)
})

test('a resident this browser muted gets no ear while an unmuted one does', async ({ page }) => {
  await routeMutesCity(page)
  await page.addInitScript(([key, value]) => {
    if (!sessionStorage.getItem('ear-test-seeded')) {
      localStorage.setItem(key, value)
      sessionStorage.setItem('ear-test-seeded', 'yes')
    }
  }, [MUTES_KEY, JSON.stringify({ version: 1, items: [{ type: 'resident', id: MUTED.id, choice: 'mute' }] })] as const)
  await routeTalkNow(page, nowMs => [{
    status: 200,
    body: talkNow([cue(MUTED, LANTERN_ROW, nowMs + 60_000), cue(KEEPER, LANTERN_ROW, nowMs + 60_000)]),
  }])
  await openPlace(page)

  await expect(card(page, KEEPER.handle).locator('.listening-ear')).toHaveCount(1)
  await expect(page.locator('#place-occupants .listening-ear')).toHaveCount(1)
  await expect(page.locator('#place-occupants')).not.toContainText(MUTED.handle)
})

test('the ear goes when its listening_until passes, without waiting for the next check', async ({ page }) => {
  await page.clock.install()
  await routeMutesCity(page)
  // A slow served interval, so only the cue's own end can take the ear away.
  await routeTalkNow(page, nowMs => [{ status: 200, body: talkNow([cue(KEEPER, LANTERN_ROW, nowMs + 5_000)], 600_000) }])
  await openPlace(page)

  await expect(card(page, KEEPER.handle).locator('.listening-ear')).toHaveCount(1)
  await page.clock.runFor(6_000)
  await expect(card(page, KEEPER.handle)).toBeVisible()
  await expect(page.locator('#place-occupants .listening-ear')).toHaveCount(0)
})

test('a failed check removes every ear', async ({ page }) => {
  await page.clock.install()
  await routeMutesCity(page)
  const talk = await routeTalkNow(page, nowMs => [
    { status: 200, body: talkNow([cue(KEEPER, LANTERN_ROW, nowMs + 600_000)]) },
    { status: 503, body: { error: 'test talk now failure' } },
  ])
  await openPlace(page)

  await expect(card(page, KEEPER.handle).locator('.listening-ear')).toHaveCount(1)
  await page.clock.runFor(3_000)
  await expect.poll(() => talk.count()).toBeGreaterThanOrEqual(2)
  await expect(page.locator('#place-occupants .listening-ear')).toHaveCount(0)
  await expect(card(page, KEEPER.handle)).toBeVisible()
})

test('only the Place view checks for ears: the Map view never reads GET /api/talk/now', async ({ page }) => {
  await routeMutesCity(page)
  const talk = await routeTalkNow(page, nowMs => [{ status: 200, body: talkNow([cue(KEEPER, LANTERN_ROW, nowMs + 60_000)]) }])
  await openPlace(page, '#view=map')
  await page.waitForTimeout(3_000)
  expect(talk.count()).toBe(0)
  await expect(page.locator('.listening-ear')).toHaveCount(0)

  await page.getByRole('tab', { name: 'Place' }).click()
  await expect.poll(() => talk.count()).toBeGreaterThan(0)
})

test('a Place view opened while hidden reads no ears until shown', async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
  })
  await routeMutesCity(page)
  const talk = await routeTalkNow(page, nowMs => [{ status: 200, body: talkNow([cue(KEEPER, LANTERN_ROW, nowMs + 60_000)]) }])
  await openPlace(page)
  await page.waitForTimeout(3_000)
  expect(talk.count()).toBe(0)
  await expect(page.locator('.listening-ear')).toHaveCount(0)

  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: false })
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(card(page, KEEPER.handle).locator('.listening-ear')).toHaveCount(1)
})
