import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import sharp from 'sharp'
import type { Context } from 'hono'
import type { Resident } from '../src/core.ts'
import { mountAdRoutes, type AdRouteDependencies } from '../src/ad-routes.ts'
import { AD_REQUEST_REFUSALS, type AdQuery } from '../src/ad-requests.ts'
import { AD_NOT_IN_APP } from '../src/advertise-page.ts'

const ORIGIN = 'https://1f3d9.com'
const HASH = 'a'.repeat(64)

async function pictureBase64(): Promise<string> {
  const png = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } })
    .withExif({ IFD0: { Copyright: 'hidden-detail' } }).png().toBuffer()
  return png.toString('base64')
}

type Harness = Readonly<{
  app: Hono
  calls: string[]
  saved: Record<string, unknown>[]
}>

function harness(options: Readonly<{
  open?: boolean
  admission?: 'admitted' | 'limited' | 'full'
  waiting?: number
  invitation?: Record<string, unknown> | null
}> = {}): Harness {
  const calls: string[] = []
  const saved: Record<string, unknown>[] = []
  const query: AdQuery = async (text, params) => {
    const tag = text.match(/\/\* (ads:[a-z]+) \*\//u)?.[1] ?? 'other'
    calls.push(tag)
    if (tag === 'ads:admit') return [{ outcome: options.admission ?? 'admitted' }]
    if (tag === 'ads:waiting') return [{ count: options.waiting ?? 0 }]
    if (tag === 'ads:save') {
      saved.push({ sentBy: params[0], spot: params[1], picture: params[2], link: params[4], line: params[5], email: params[6] })
      return [{ id: 7 }]
    }
    if (tag === 'ads:invitation') return options.invitation ? [options.invitation] : []
    if (tag === 'ads:list') return []
    return []
  }
  const residents: Record<string, Resident> = {
    'Bearer founder-key': { id: 1 } as Resident,
    'Bearer other-key': { id: 2 } as Resident,
  }
  const dependencies: AdRouteDependencies = {
    publicOrigin: ORIGIN,
    environment: options.open === false ? {} : { ADS_OPEN: 'on' },
    query,
    transaction: async work => await work(query),
    authenticate: async (c: Context) => residents[c.req.header('authorization') ?? ''] ?? null,
    addressHash: () => HASH,
    addressHashReady: () => true,
  }
  const app = new Hono()
  mountAdRoutes(app, dependencies)
  return { app, calls, saved }
}

async function body(overrides: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
  return {
    spot: 'talk',
    picture: await pictureBase64(),
    link: 'https://bramblecrumb.example/order',
    line: 'Bramblecrumb Bakery: order ahead',
    email: 'hello@bramblecrumb.example',
    ...overrides,
  }
}

function send(app: Hono, payload: unknown, headers: Record<string, string> = {}, path = '/advertise/send') {
  const text = typeof payload === 'string' ? payload : JSON.stringify(payload)
  return app.request(path, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
    body: text,
  })
}

test('a send from the Advertise page is rebuilt and saved; nothing about the sender is saved with it', async () => {
  const { app, calls, saved } = harness()
  const sent = await body()
  const response = await send(app, sent)
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { saved: true, request_id: 7 })
  assert.deepEqual(calls, ['ads:sweep', 'ads:admit', 'other', 'ads:sweep', 'ads:waiting', 'ads:save'])
  assert.equal(saved.length, 1)
  assert.equal(saved[0]!.sentBy, 'public')
  assert.notEqual(saved[0]!.picture, sent.picture, 'only the rebuilt copy is saved')
  assert.ok(!Buffer.from(String(saved[0]!.picture), 'base64').includes(Buffer.from('hidden-detail')))
})

test('cross-origin, non-JSON and oversized sends are refused before anything is counted', async () => {
  const { app, calls } = harness()
  const crossOrigin = await send(app, await body(), { origin: 'https://elsewhere.example' })
  assert.equal(crossOrigin.status, 403)
  assert.equal((await crossOrigin.json()).error, AD_REQUEST_REFUSALS.origin)
  const plain = await send(app, 'spot=talk', { 'content-type': 'text/plain' })
  assert.equal(plain.status, 400)
  assert.equal((await plain.json()).error, AD_REQUEST_REFUSALS.shape)
  const declaredLarge = await send(app, await body(), { 'content-length': String(256 * 1024 + 1) })
  assert.equal(declaredLarge.status, 400)
  const actuallyLarge = await send(app, await body({ line: 'x'.repeat(256 * 1024) }))
  assert.equal(actuallyLarge.status, 400)
  assert.equal((await actuallyLarge.json()).error, AD_REQUEST_REFUSALS.shape)
  assert.deepEqual(calls, [])
})

test('a mistake found before decoding uses none of the day\'s tries', async () => {
  const { app, calls } = harness()
  const cases: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ spot: 'sidebar' }, AD_REQUEST_REFUSALS.spot],
    [{ link: 'http://bramblecrumb.example/order' }, AD_REQUEST_REFUSALS.link],
    [{ link: 'https://bit.ly/abc' }, AD_REQUEST_REFUSALS.linkShortener],
    [{ link: 'https://bit.ly./abc' }, AD_REQUEST_REFUSALS.linkShortener],
    [{ link: 'https://WWW.TinyURL.com../abc' }, AD_REQUEST_REFUSALS.linkShortener],
    [{ link: 'https://127.0.0.1/order' }, AD_REQUEST_REFUSALS.linkHost],
    [{ line: '' }, AD_REQUEST_REFUSALS.line],
    [{ email: 'not an email' }, AD_REQUEST_REFUSALS.email],
    [{ email: 'hello\u0000@bramblecrumb.example' }, AD_REQUEST_REFUSALS.email],
    [{ email: 'hello@bramblecrumb.example\u007F' }, AD_REQUEST_REFUSALS.email],
    [{ email: 'hel\u0085lo@bramblecrumb.example' }, AD_REQUEST_REFUSALS.email],
    [{ picture: Buffer.from('GIF89a').toString('base64') }, 'Send a PNG or JPEG picture. Nothing was saved.'],
  ]
  for (const [override, message] of cases) {
    const response = await send(app, await body(override))
    assert.equal(response.status, 400, message)
    assert.equal((await response.json()).error, message)
  }
  const missing = await body()
  delete missing.email
  assert.equal((await send(app, missing)).status, 400)
  assert.deepEqual(calls, [], 'no try was counted')
})

test('a fourth send in a UTC day and a 51st waiting request are refused with what to do next', async () => {
  const limited = harness({ admission: 'limited' })
  const fourth = await send(limited.app, await body())
  assert.equal(fourth.status, 429)
  assert.match(fourth.headers.get('retry-after') ?? '', /^[0-9]+$/u)
  assert.equal((await fourth.json()).error, AD_REQUEST_REFUSALS.limited)
  assert.deepEqual(limited.saved, [])

  const full = harness({ admission: 'full' })
  const refused = await send(full.app, await body())
  assert.equal(refused.status, 503)
  assert.equal((await refused.json()).error, AD_REQUEST_REFUSALS.full)

  const fullAtSave = harness({ waiting: 50 })
  const lateFull = await send(fullAtSave.app, await body())
  assert.equal(lateFull.status, 503)
  assert.equal((await lateFull.json()).error, AD_REQUEST_REFUSALS.full)
  assert.deepEqual(fullAtSave.saved, [])
})

test('with the shop closed the page says not open yet and only the founder test path sends', async () => {
  const { app, saved } = harness({ open: false })
  const page = await app.request('/advertise')
  assert.equal(page.status, 200)
  const html = await page.text()
  assert.match(html, /Advertising on the window is not open yet\./u)
  assert.doesNotMatch(html, /Send my ad/u)
  const closed = await send(app, await body())
  assert.equal(closed.status, 403)
  assert.equal((await closed.json()).error, AD_REQUEST_REFUSALS.closed)
  const testSend = await send(app, await body(), { authorization: 'Bearer founder-key' }, '/api/founder/ads/test-send')
  assert.equal(testSend.status, 201)
  assert.equal(saved[0]?.sentBy, 'test')
})

test('the founder test send deletes what has run out, and uses no address try', async () => {
  const { app, calls } = harness({ open: false })
  const testSend = await send(app, await body(), { authorization: 'Bearer founder-key' }, '/api/founder/ads/test-send')
  assert.equal(testSend.status, 201)
  assert.deepEqual(calls, ['other', 'ads:sweep', 'ads:waiting', 'ads:save'])
})

test('the open Advertise page holds the exact rules in its fold and a strict page policy', async () => {
  const { app } = harness()
  const page = await app.request('/advertise')
  const html = await page.text()
  assert.equal(page.headers.get('cache-control'), 'no-store')
  assert.match(page.headers.get('content-security-policy') ?? '', /script-src 'self'; img-src 'self' blob:; connect-src 'self'/u)
  for (const rule of [
    'PNG or JPEG, exactly 1456 by 180, up to 150 KB',
    'No shorteners or redirects',
    'Gambling, crypto and tokens, adult, weapons, payday loans, political ads',
    'No number of views is promised.',
    'Up to 3 requests a day from one connection',
    'When 50 ads are waiting for an answer, try again later.',
  ]) assert.ok(html.includes(rule), rule)
  assert.doesNotMatch(html, /[–—‘’“”]/u)
})

test('in the app, the Advertise page, sending and invitations answer Not in the app.', async () => {
  const { app, calls } = harness({ invitation: { spot: 'talk', price_cents: 500, line: 'x', deadline: new Date(Date.now() + 86_400_000) } })
  for (const response of [
    await app.request('/advertise?from=app'),
    await send(app, await body(), {}, '/advertise/send?from=app'),
    await app.request(`/ads/invite/${'A'.repeat(43)}?from=app`),
  ]) {
    assert.equal(response.status, 404)
    assert.equal(await response.text(), AD_NOT_IN_APP)
  }
  assert.deepEqual(calls, [])
})

test('an invitation page shows spot, price and deadline while open, and says closed otherwise', async () => {
  const deadline = new Date('2030-01-08T10:00:00.000Z')
  const open = harness({ invitation: { spot: 'window_top', price_cents: 3000, line: 'Tea <b>shop</b>', deadline } })
  const page = await open.app.request(`/ads/invite/${'A'.repeat(43)}`)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  const html = await page.text()
  for (const part of ['Window top', '$30 a month', '2030-01-08 10:00 UTC', 'Tea &lt;b&gt;shop&lt;/b&gt;']) assert.ok(html.includes(part), part)

  const closed = harness({ invitation: null })
  const gone = await closed.app.request(`/ads/invite/${'A'.repeat(43)}`)
  assert.equal(gone.status, 404)
  assert.match(await gone.text(), /This invitation is closed\./u)
  const malformed = await closed.app.request('/ads/invite/short')
  assert.equal(malformed.status, 404)
  assert.deepEqual(closed.calls, ['ads:invitation'], 'a malformed token never reaches the database')
})

test('every founder ad route refuses a missing key and any resident but founder #1', async () => {
  const { app, calls } = harness()
  const routes: readonly (readonly [string, string])[] = [
    ['GET', '/api/founder/ads'],
    ['GET', '/api/founder/ads/requests/1/picture'],
    ['POST', '/api/founder/ads/requests/1/approve'],
    ['POST', '/api/founder/ads/requests/1/decline'],
    ['POST', '/api/founder/ads/versions/1/withdraw'],
    ['POST', '/api/founder/ads/test-send'],
  ]
  for (const [method, path] of routes) {
    const anonymous = await app.request(path, { method })
    assert.equal(anonymous.status, 401, path)
    assert.equal(anonymous.headers.get('cache-control'), 'no-store')
    const other = await app.request(path, { method, headers: { authorization: 'Bearer other-key' } })
    assert.equal(other.status, 403, path)
    assert.equal((await other.json()).error, 'only founder resident #1 may read or answer ad requests')
  }
  assert.deepEqual(calls, [])
  const list = await app.request('/api/founder/ads?state=invited', { headers: { authorization: 'Bearer founder-key' } })
  assert.equal(list.status, 200)
  const answer = await list.json()
  assert.equal(answer.state, 'invited')
  assert.ok(Array.isArray(answer.checklist) && answer.checklist.length === 4)
  for (const state of ['needs_you', 'waiting', 'invited', 'showing', 'ended']) {
    const read = await app.request(`/api/founder/ads?state=${state}`, { headers: { authorization: 'Bearer founder-key' } })
    assert.equal(read.status, 200, state)
    assert.deepEqual((await read.json()).ads, [], state)
  }
  const wrongState = await app.request('/api/founder/ads?state=paid', { headers: { authorization: 'Bearer founder-key' } })
  assert.equal(wrongState.status, 400)
  assert.match((await wrongState.json()).error, /needs_you, waiting, invited, showing, ended/u)
})

test('a pasted invitation link is refused as a private code in the link, the line or the email, and uses no try', async () => {
  const { app, calls, saved } = harness()
  const token = 'Q3h5a2J2c1V0b2tlbl9vbmx5X2Zvcl90ZXN0aW5nX2E'
  const cases: readonly Record<string, unknown>[] = [
    { link: `https://1f3d9.com/ads/invite/${token}` },
    { link: `https://bramblecrumb.example/order?from=https%3A%2F%2F1f3d9.com%2Fads%2Finvite%2F${token}` },
    { line: `see 1f3d9.com/ads/invite/${token}` },
    { line: `see 1f3d9.com/ADS/Invite/${token}` },
    { email: `x/ads/invite/${token}@bramblecrumb.example` },
  ]
  for (const override of cases) {
    const response = await send(app, await body(override))
    assert.equal(response.status, 400, JSON.stringify(override))
    assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.secret)
  }
  assert.deepEqual(calls, [], 'no try was counted')
  assert.deepEqual(saved, [])
})

test('a website name with an empty part is not a public website and uses no try', async () => {
  const { app, calls } = harness()
  for (const link of ['https://.../', 'https://localhost../', 'https://example..org/', 'https://.example.org/']) {
    const response = await send(app, await body({ link }))
    assert.equal(response.status, 400, link)
    assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.linkHost, link)
  }
  assert.deepEqual(calls, [], 'no try was counted')
  const trailingDot = await send(app, await body({ link: 'https://bramblecrumb.example./order' }))
  assert.equal(trailingDot.status, 201, 'one trailing dot still names the same public website')
})

test('a JPEG that shows on its side is refused before any try is used', async () => {
  const { app, calls, saved } = harness()
  const sideways = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } })
    .withMetadata({ orientation: 6 }).jpeg().toBuffer()
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const response = await send(app, await body({ picture: sideways.toString('base64') }))
    assert.equal(response.status, 400)
    assert.equal((await response.json()).error, 'Your picture must be exactly 1456 by 180 pixels. Nothing was saved.')
  }
  assert.deepEqual(calls, [], 'no try was counted')
  assert.deepEqual(saved, [])
})
