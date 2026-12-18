import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import sharp from 'sharp'
import {
  AD_NOT_FOUND,
  AD_SHOWING_UNAVAILABLE,
  AD_SPOT_REFUSAL,
  adShowingEnvironment,
  mountAdShowingRoutes,
  pickAd,
} from '../src/ad-showing.ts'
import { AD_SPOTS_CSS, AD_SPOTS_JS } from '../src/ad-window.ts'
import { AD_NOT_IN_APP } from '../src/advertise-page.ts'
import { fakeShowingStore, type FakeShowingAd } from './helpers/ad-showing-fake.ts'

// Decision 227: the /ad/ addresses. Every pick, picture and click checks the one showing rule
// on every request; only real-money ads show; closed, app and malformed answer a plain 404.

const LIVE = Object.freeze({
  ADS_OPEN: 'on',
  ADS_PAYPAL_CLIENT_ID: 'ads-live-client',
  ADS_PAYPAL_CLIENT_SECRET: 'ads-live-secret',
  ADS_PAYPAL_WEBHOOK_ID: 'ADS-WEBHOOK-LIVE',
  ADS_PAYPAL_ENV: 'live',
})
const PNG = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()

function ad(versionId: number, over: Partial<FakeShowingAd> = {}): FakeShowingAd {
  return {
    versionId, spot: 'window_top', link: `https://advertiser${versionId}.example/page?tag=fixed`,
    line: `Advertiser ${versionId}: fresh bread`, picture: PNG, type: 'image/png',
    environment: 'live', showing: true, ...over,
  }
}

function harness(ads: FakeShowingAd[], environment: Record<string, string> = LIVE, pickIndex?: (count: number) => number) {
  const store = fakeShowingStore(ads)
  const app = new Hono()
  mountAdShowingRoutes(app, { environment, query: store.query, ...(pickIndex ? { pickIndex } : {}) })
  return Object.freeze({ app, store })
}

const AD_PATHS = ['/ad/pick?spot=window_top', '/ad/1.png', '/ad/1/go', '/ad/spots.js', '/ad/spots.css', '/ad/anything']

test('K1: with the shop closed every /ad/ address is a plain not-found and nothing is read', async () => {
  for (const value of [undefined, '', 'off', 'ON', ' on', 'on ', 'true', '1']) {
    const environment: Record<string, string> = { ...LIVE }
    if (value === undefined) delete environment.ADS_OPEN
    else environment.ADS_OPEN = value
    const { app, store } = harness([ad(1)], environment)
    for (const path of AD_PATHS) {
      for (const method of ['GET', 'HEAD']) {
        const response = await app.request(path, { method })
        assert.equal(response.status, 404, `${method} ${path} with ADS_OPEN=${String(value)}`)
        assert.equal(response.headers.get('cache-control'), 'no-store')
        assert.match(response.headers.get('content-type') ?? '', /^text\/plain/u)
        if (method === 'GET') assert.equal(await response.text(), AD_NOT_FOUND)
      }
    }
    assert.deepEqual(store.calls, [], 'a closed shop reads no ad')
  }
})

test('K2: from the Android app every /ad/ address refuses, the pick included, with the shop open', async () => {
  const { app, store } = harness([ad(1)])
  for (const path of AD_PATHS) {
    const response = await app.request(`${path}${path.includes('?') ? '&' : '?'}from=app`)
    assert.equal(response.status, 404, path)
    assert.equal(await response.text(), AD_NOT_IN_APP)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  assert.deepEqual(store.calls, [])
})

test('K2: any from=app value refuses every /ad/ address, the catch-all included, whatever comes before it', async () => {
  const { app, store } = harness([ad(1)])
  for (const marker of ['from=web&from=app', 'from=&from=app', 'from=app&from=web', 'from=app']) {
    for (const path of [...AD_PATHS, '/ad/bad/path', '/ad/1.png/go']) {
      for (const method of ['GET', 'HEAD', 'POST']) {
        const response = await app.request(`${path}${path.includes('?') ? '&' : '?'}${marker}`, { method })
        assert.equal(response.status, 404, `${method} ${path} ${marker}`)
        if (method !== 'HEAD') assert.equal(await response.text(), AD_NOT_IN_APP, `${method} ${path} ${marker}`)
      }
    }
  }
  assert.deepEqual(store.calls, [], 'no ad is read for the app')
  // A from value that is not exactly app is not the app.
  assert.equal((await app.request('/ad/1.png?from=apps')).status, 200)
})

test('K6: a version id up to 2,147,483,647 is read; one past it is a plain not-found with nothing read', async () => {
  const { app, store } = harness([ad(2_147_483_647)])
  assert.equal((await app.request('/ad/2147483647.png')).status, 200)
  assert.equal((await app.request('/ad/2147483647/go')).status, 302)
  const before = store.calls.length
  for (const path of ['/ad/2147483648.png', '/ad/2147483648/go', '/ad/9999999999.png']) {
    const response = await app.request(path)
    assert.equal(response.status, 404, path)
    assert.equal(await response.text(), AD_NOT_FOUND)
  }
  assert.equal(store.calls.length, before)
})

test('K5 and K6: a pick never answers a line that repeats the ad\'s link or email; an ordinary line is kept', async () => {
  const link = 'https://shop.example/order'
  const email = 'ads@shop.example'
  const cases: readonly (readonly [string, string])[] = [
    ['Order https://shop.example/order ads@shop.example', ''],
    ['Order at shop.example/order', ''],
    ['Write ADS@SHOP.EXAMPLE', ''],
    ['Fresh bread at Shop, every morning', 'Fresh bread at Shop, every morning'],
  ]
  for (const [line, answered] of cases) {
    const { app } = harness([ad(6, { link, email, line })])
    const body = await (await app.request('/ad/pick?spot=window_top')).json()
    assert.deepEqual(body, { ad: { version: 6, line: answered } }, line)
    assert.ok(!JSON.stringify(body).includes(link) && !JSON.stringify(body).toLowerCase().includes(email))
  }
})

test('K5: the pick answers only a version id and its line, no-store, from the showing rule for that spot', async () => {
  const { app, store } = harness([ad(3), ad(4, { spot: 'talk' }), ad(5, { showing: false })], LIVE, () => 0)
  const response = await app.request('/ad/pick?spot=window_top')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const body = await response.json() as Record<string, unknown>
  assert.deepEqual(body, { ad: { version: 3, line: 'Advertiser 3: fresh bread' } })
  const text = JSON.stringify(body)
  assert.doesNotMatch(text, /advertiser3\.example|https?:|@|paypal|subscription|email/iu, 'never the link, an email or a PayPal id')
  // The list, then the chosen ad read again, both under the live environment.
  assert.deepEqual(store.calls.map(call => [call.tag, call.params[0]]), [['ads:showing-spot', 'live'], ['ads:showing-one', 'live']])

  const empty = await app.request('/ad/pick?spot=gazette')
  assert.deepEqual(await empty.json(), { ad: null }, 'an empty spot answers no ad')
  for (const spot of ['', 'map', 'live', 'window-top', 'WINDOW_TOP', 'constructor', '__proto__']) {
    const refused = await app.request(`/ad/pick?spot=${encodeURIComponent(spot)}`)
    assert.equal(refused.status, 400, spot)
    assert.equal((await refused.json() as { error: string }).error, AD_SPOT_REFUSAL)
  }
  assert.equal((await app.request('/ad/pick')).status, 400)
})

test('K5: an ad taken down between the list and the second read is never answered', async () => {
  const store = fakeShowingStore([ad(8)])
  const query: typeof store.query = async (text, params) => {
    const rows = await store.query(text, params)
    if (text.includes('/* ads:showing-spot */')) store.ads[0]!.showing = false
    return rows
  }
  const app = new Hono()
  mountAdShowingRoutes(app, { environment: LIVE, query, pickIndex: () => 0 })
  assert.deepEqual(await (await app.request('/ad/pick?spot=window_top')).json(), { ad: null })
})

test('K5: practice money never shows: with PayPal sandbox or no ads keys, no ad is answered and nothing is read', async () => {
  const sandbox = { ...LIVE, ADS_PAYPAL_ENV: 'sandbox' }
  const { ADS_PAYPAL_CLIENT_SECRET: _secret, ...noKeys } = LIVE
  for (const environment of [sandbox, noKeys]) {
    const { app, store } = harness([ad(1, { environment: 'sandbox' }), ad(2)], environment)
    assert.deepEqual(await (await app.request('/ad/pick?spot=window_top')).json(), { ad: null })
    assert.equal((await app.request('/ad/1.png')).status, 404)
    assert.equal((await app.request('/ad/2/go')).status, 404)
    assert.deepEqual(store.calls, [])
  }
  assert.equal(adShowingEnvironment(LIVE), 'live')
  assert.equal(adShowingEnvironment(sandbox), null)
  assert.equal(adShowingEnvironment({ ...LIVE, ADS_OPEN: 'off' }), null)
  // On live, an ad paid with practice money is not in the showing rule's answer.
  const { app } = harness([ad(1, { environment: 'sandbox' })])
  assert.deepEqual(await (await app.request('/ad/pick?spot=window_top')).json(), { ad: null })
  assert.equal((await app.request('/ad/1.png')).status, 404)
  assert.equal((await app.request('/ad/1/go')).status, 404)
})

test('K5: the draw is uniform among the showing ads (fixed seed, chi-square)', () => {
  // mulberry32, a small fixed-seed generator, so the test gives the same answer every run.
  let seed = 0x2027
  const random = () => {
    seed = (seed + 0x6D2B79F5) | 0
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296
  }
  const pickIndex = (count: number) => Math.floor(random() * count)
  for (const ids of [[11], [11, 12], [11, 12, 13, 14, 15]]) {
    const draws = 50_000
    const seen = new Map<number, number>(ids.map(id => [id, 0]))
    for (let index = 0; index < draws; index += 1) {
      const chosen = pickAd(ids, pickIndex)
      assert.ok(chosen !== null && seen.has(chosen))
      seen.set(chosen, seen.get(chosen)! + 1)
    }
    const expected = draws / ids.length
    const chiSquare = [...seen.values()].reduce((sum, observed) => sum + (observed - expected) ** 2 / expected, 0)
    // The 0.999 point of chi-square with 4 degrees of freedom is 18.47; fewer ids allow less.
    assert.ok(chiSquare < 18.47, `chi-square ${chiSquare.toFixed(2)} for ${ids.length} ads`)
    for (const [id, count] of seen) assert.ok(count > expected * 0.95, `ad ${id} drawn ${count} times`)
  }
  assert.equal(pickAd([], () => 0), null)
  assert.equal(pickAd([1, 2], () => 2), null, 'an index out of range picks nothing')
  assert.equal(pickAd([1, 2], () => 1.5), null)
})

test('K5: the route uses the draw for every pick, so each showing ad can be chosen', async () => {
  const chosen = new Set<number>()
  let next = 0
  const { app } = harness([ad(21), ad(22), ad(23)], LIVE, count => next++ % count)
  for (let index = 0; index < 6; index += 1) {
    const body = await (await app.request('/ad/pick?spot=window_top')).json() as { ad: { version: number } }
    chosen.add(body.ad.version)
  }
  assert.deepEqual([...chosen].sort(), [21, 22, 23])
})

test('K6: picture and click accept only a well-formed version id and give a plain 404 otherwise, reading nothing', async () => {
  const { app, store } = harness([ad(1)])
  const bad = [
    '/ad/0.png', '/ad/01.png', '/ad/1.PNG', '/ad/1.png.png', '/ad/1.jpg', '/ad/abc.png', '/ad/.png', '/ad/-1.png',
    '/ad/2147483648.png', '/ad/99999999999.png', '/ad/1%2E.png', '/ad/0/go', '/ad/01/go', '/ad/1x/go', '/ad/1.png/go',
    '/ad/-1/go', '/ad/2147483648/go', '/ad/1/go/more', '/ad/1/Go', '/ad/1/', '/ad/',
  ]
  for (const path of bad) {
    const response = await app.request(path)
    assert.equal(response.status, 404, path)
    assert.equal(await response.text(), AD_NOT_FOUND, path)
  }
  assert.deepEqual(store.calls, [])
})

test('K6: the picture and click check the status on every request; bytes stay cached by version, the status never', async () => {
  const shown = ad(31)
  const { app, store } = harness([shown])
  const picture = await app.request('/ad/31.png')
  assert.equal(picture.status, 200)
  assert.equal(picture.headers.get('content-type'), 'image/png')
  assert.equal(picture.headers.get('cache-control'), 'no-store')
  assert.equal(picture.headers.get('x-content-type-options'), 'nosniff')
  assert.equal(picture.headers.get('content-security-policy'), "default-src 'none'")
  assert.equal(picture.headers.get('cross-origin-resource-policy'), 'same-origin')
  assert.deepEqual(Buffer.from(await picture.arrayBuffer()), PNG)

  const click = await app.request('/ad/31/go')
  assert.equal(click.status, 302)
  assert.equal(click.headers.get('location'), shown.link)
  assert.equal(click.headers.get('cache-control'), 'no-store')
  assert.equal(click.headers.get('referrer-policy'), 'no-referrer')

  // A second picture read checks the status again but takes the bytes from memory.
  const before = store.calls.length
  assert.equal((await app.request('/ad/31.png')).status, 200)
  assert.deepEqual(store.calls.slice(before).map(call => call.tag), ['ads:showing-one'])

  // Taken down: the very next picture, recheck and click are a plain 404.
  shown.showing = false
  for (const [path, method] of [['/ad/31.png', 'GET'], ['/ad/31.png', 'HEAD'], ['/ad/31/go', 'GET']] as const) {
    const response = await app.request(path, { method })
    assert.equal(response.status, 404, `${method} ${path}`)
    assert.equal(response.headers.get('location'), null)
  }
  assert.deepEqual(await (await app.request('/ad/pick?spot=window_top')).json(), { ad: null })
  // Unknown versions too.
  assert.equal((await app.request('/ad/777.png')).status, 404)
  assert.equal((await app.request('/ad/777/go')).status, 404)
})

test('K6: a JPEG ad is served as a JPEG, and a store failure is a 503, never a 500 or an ad', async () => {
  const jpeg = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#a62' } }).jpeg().toBuffer()
  const { app } = harness([ad(41, { picture: jpeg, type: 'image/jpeg' })])
  const picture = await app.request('/ad/41.png')
  assert.equal(picture.headers.get('content-type'), 'image/jpeg')
  const failing = new Hono()
  mountAdShowingRoutes(failing, { environment: LIVE, query: async () => { throw new Error('the database is away') } })
  for (const path of ['/ad/pick?spot=talk', '/ad/41.png', '/ad/41/go']) {
    const response = await failing.request(path)
    assert.equal(response.status, 503, path)
    assert.equal(await response.text(), AD_SHOWING_UNAVAILABLE)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
})

test('K7: the spot script and style are served only while the shop is open, and the script stores nothing and asks only this site', async () => {
  const { app } = harness([])
  const script = await app.request('/ad/spots.js')
  assert.equal(script.status, 200)
  assert.match(script.headers.get('content-type') ?? '', /^text\/javascript/u)
  assert.equal(await script.text(), AD_SPOTS_JS)
  const style = await app.request('/ad/spots.css')
  assert.equal(await style.text(), AD_SPOTS_CSS)
  assert.doesNotMatch(AD_SPOTS_JS, /localStorage|sessionStorage|indexedDB|document\.cookie|caches\.|https?:\/\/|innerHTML|insertAdjacentHTML|eval\(|new Function/u)
  for (const path of AD_SPOTS_JS.match(/'\/ad\/[^']*'/gu) ?? []) assert.match(path, /^'\/ad\//u)
  assert.match(AD_SPOTS_JS, /dataset\.fromApp === 'true'\) return/u)
  assert.doesNotMatch(AD_SPOTS_CSS, /url\(|@import|https?:/u, 'the style loads nothing')
})

test('K2 and K7: the spot script never asks for an ad in the app view, and draws only for spots on screen', async () => {
  const run = (options: { fromApp: boolean; search?: string }) => {
    const requests: string[] = []
    const element = (spot: string, panel: { hidden: boolean } | null) => ({
      dataset: { adSpot: spot }, hidden: true,
      closest: () => panel,
      querySelector: () => ({ removeAttribute() {}, replaceChildren() {} }),
    })
    const hiddenPanel = { hidden: true }
    const spots = [element('window_top', null), element('talk', hiddenPanel)]
    const document = {
      documentElement: { dataset: options.fromApp ? { fromApp: 'true' } : {} },
      querySelectorAll: () => spots,
      addEventListener() {},
      createElement() { return { addEventListener() {} } },
    }
    const fetch = async (path: string) => { requests.push(path); return { ok: true, json: async () => ({ ad: null }) } }
    class MutationObserver { observe() {} }
    new Function('document', 'window', 'fetch', 'MutationObserver', AD_SPOTS_JS)(
      document, { location: { search: options.search ?? '' } }, fetch, MutationObserver,
    )
    return requests
  }
  assert.deepEqual(run({ fromApp: true }), [])
  assert.deepEqual(run({ fromApp: false, search: '?from=app' }), [])
  assert.deepEqual(run({ fromApp: false }), ['/ad/pick?spot=window_top'], 'one draw, only for the spot on screen')
})
