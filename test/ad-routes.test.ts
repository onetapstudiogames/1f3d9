import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import sharp from 'sharp'
import type { Context } from 'hono'
import type { Resident } from '../src/core.ts'
import { mountAdRoutes, type AdRouteDependencies } from '../src/ad-routes.ts'
import { AD_REQUEST_REFUSALS, adInvitationTokenHash, type AdQuery } from '../src/ad-requests.ts'
import { AD_NOT_IN_APP } from '../src/advertise-page.ts'
import { checkAdPictureHeader } from '../src/ad-picture.ts'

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
  liveTokens?: readonly string[]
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
    if (tag === 'ads:tokens') {
      const live = new Set((options.liveTokens ?? []).map(adInvitationTokenHash))
      return [{ found: (params[0] as string[]).some(hash => live.has(hash)) }]
    }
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
  // The paid-records deletion's own step (decision 226) comes just before the save's.
  assert.deepEqual(calls, ['ads:sweep', 'ads:admit', 'other', 'other', 'ads:sweep', 'ads:waiting', 'ads:save'], 'no run long enough for a token, so no lookup')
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
    [{ link: 'https://WWW.TinyURL.com./abc' }, AD_REQUEST_REFUSALS.linkShortener],
    [{ link: 'https://WWW.TinyURL.com../abc' }, AD_REQUEST_REFUSALS.linkHost],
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

test('K5 and K6: a line that repeats the link or the email is refused before a try; an ordinary line is saved', async () => {
  const { app, calls, saved } = harness()
  for (const line of [
    'Order https://bramblecrumb.example/order hello@bramblecrumb.example',
    'Order at https://bramblecrumb.example/order',
    'Order at bramblecrumb.example/order today',
    'ORDER AT HTTPS://BRAMBLECRUMB.EXAMPLE/ORDER',
    'Write to hello@bramblecrumb.example',
    'Write to HELLO@Bramblecrumb.Example',
  ]) {
    const response = await send(app, await body({ line }))
    assert.equal(response.status, 400, line)
    assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.linePrivate, line)
  }
  // The link as sent counts too, before the URL parser tidies it.
  const sent = await send(app, await body({ link: 'https://Bramblecrumb.example/order', line: 'See https://Bramblecrumb.example/order' }))
  assert.equal((await sent.json()).error, AD_REQUEST_REFUSALS.linePrivate)
  assert.deepEqual(calls, [], 'no try was counted')
  // Naming the shop, or its site without the link's path, is ordinary.
  const ordinary = await send(app, await body({ line: 'Bramblecrumb Bakery at bramblecrumb.example: order ahead' }))
  assert.equal(ordinary.status, 201)
  assert.equal(saved.at(-1)?.line, 'Bramblecrumb Bakery at bramblecrumb.example: order ahead')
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
  // The paid-records deletion's own step first (decision 226), then the send's.
  assert.deepEqual(calls, ['other', 'other', 'ads:sweep', 'ads:waiting', 'ads:save'])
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
  const open = harness({ invitation: { id: 9, sent_by: 'test', spot: 'window_top', price_cents: 3000, line: 'Tea <b>shop</b>', deadline } })
  const page = await open.app.request(`/ads/invite/${'A'.repeat(43)}`)
  assert.equal(page.status, 200)
  assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
  const html = await page.text()
  for (const part of ['Window top', '$30 a month', '2030-01-08 10:00 UTC', 'Tea &lt;b&gt;shop&lt;/b&gt;', 'Keep this link to yourself. Anyone with it can open this invitation.']) assert.ok(html.includes(part), part)
  // Decision 225: with no ads PayPal keys, Accept is not offered.
  assert.ok(html.includes('Paying is not available yet. Nothing is charged.'))
  assert.doesNotMatch(html, /<form/u)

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
  // Decision 226 adds take down, Refund due and Check PayPal to the checklist.
  assert.ok(Array.isArray(answer.checklist) && answer.checklist.length === 7)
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
  const token = 'Q3h5a2J2c1V0b2tlbl9vbmx5X2Zvcl90ZXN0aW5nX2E'
  const { app, calls, saved } = harness({ liveTokens: [token] })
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
  assert.deepEqual(calls, cases.map(() => 'ads:tokens'), 'only the token lookup ran; no try was counted')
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

// Fix round 3, invariant I2: a live invitation token anywhere in the link, line or email is found
// by its hash before a try, however the address around it is written; look-alikes are not refused.
test('I2: a live invitation token in any field is refused with no try, and a look-alike with no live token is saved', async () => {
  const token = 'Q3h5a2J2c1V0b2tlbl9vbmx5X2Zvcl90ZXN0aW5nX2E'
  const escapeOnce = (text: string) => [...text].map(character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`).join('')
  const escapeTwice = (text: string) => escapeOnce(text).replaceAll('%', '%25')
  // Each form fits all three fields: the line holds at most 100 characters.
  const forms = [
    `/ads/./invite/${token}`,
    `/ads\\invite/${token}`,
    `/ads/invite/xyz${token}abc`,
    `/ads/invite/${escapeOnce(token.slice(0, 12))}${token.slice(12)}`,
    `/ads/invite/${escapeTwice(token.slice(0, 8))}${token.slice(8)}`,
  ]
  const cases: Record<string, unknown>[] = [
    { link: `https://1f3d9.com/ads/invite/${escapeOnce(token)}` },
    { link: `https://1f3d9.com/ads/invite/${escapeTwice(token)}` },
  ]
  for (const form of forms) {
    cases.push({ link: `https://1f3d9.com${form}` }, { line: `see ${form}` }, { email: `x${form}@bramblecrumb.example` })
  }
  const { app, calls, saved } = harness({ liveTokens: [token] })
  for (const override of cases) {
    const before = calls.length
    const response = await send(app, await body(override))
    assert.equal(response.status, 400, JSON.stringify(override))
    assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.secret, JSON.stringify(override))
    assert.deepEqual(calls.slice(before), ['ads:tokens'], `no try: ${JSON.stringify(override)}`)
  }
  assert.equal(cases.length, 17)
  const founderSend = await send(app, await body({ link: `https://1f3d9.com/ads/./invite/${token}` }), { authorization: 'Bearer founder-key' }, '/api/founder/ads/test-send')
  assert.equal(founderSend.status, 400, 'the founder test path is held to the same rule')
  assert.ok(!calls.includes('ads:admit'))
  assert.deepEqual(saved, [])

  for (const link of ['https://example.org/ads/invite/', 'https://example.org/ads/invite/abc']) {
    const looksLike = harness({ liveTokens: [token] })
    const response = await send(looksLike.app, await body({ link }))
    assert.equal(response.status, 201, link)
    assert.equal(looksLike.saved.length, 1, link)
  }
  const unknown = harness({ liveTokens: [token] })
  const notMade = 'R'.repeat(43)
  const response = await send(unknown.app, await body({ link: `https://1f3d9.com/ads/invite/${notMade}` }))
  assert.equal(response.status, 201, 'a token-shaped run for no invitation is not refused for that reason')
})

// Fix round 4, the reviewer's B2: a token that shows only after one decode (not as sent and not
// after every decode) is found too. The token starts with [0-7][hex], so a second decode eats it.
test('I2: a token visible only in a middle layer is refused with no try on both send paths', async () => {
  const token = '4fQ2xYb8_kLm-NoPqRsTuVwXyZaBcDeFgHiJkLmNoPq'
  const middle = `%25${token.slice(0, 5)}%${token.charCodeAt(5).toString(16).toUpperCase()}${token.slice(6)}`
  assert.ok(!middle.includes(token))
  assert.ok(decodeURIComponent(middle).includes(token))
  assert.ok(!decodeURIComponent(decodeURIComponent(middle)).includes(token))
  const { app, calls, saved } = harness({ liveTokens: [token] })
  for (const [override, headers, path] of [
    [{ line: `see ${middle}` }, {}, '/advertise/send'],
    [{ link: `https://example.org/${middle}` }, {}, '/advertise/send'],
    [{ line: `see ${middle}` }, { authorization: 'Bearer founder-key' }, '/api/founder/ads/test-send'],
    [{ link: `https://example.org/${middle}` }, { authorization: 'Bearer founder-key' }, '/api/founder/ads/test-send'],
  ] as const) {
    const before = calls.length
    const response = await send(app, await body(override), headers, path)
    assert.equal(response.status, 400, `${path} ${JSON.stringify(override)}`)
    assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.secret)
    assert.ok(calls.slice(before).includes('ads:tokens'))
    assert.ok(!calls.slice(before).includes('ads:admit'), `no try: ${path} ${JSON.stringify(override)}`)
  }
  assert.deepEqual(saved, [])
})

// Fix round 3, invariant I3: a picture whose header cannot be read, or fails a pre-decode check, is
// refused before a try; only pictures that pass the header read may use one.
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

/** The header read, written independently of the city's own: bytes, then sharp's metadata only. */
async function passesHeaderRead(bytes: Buffer): Promise<boolean> {
  if (!checkAdPictureHeader(bytes).ok) return false
  try {
    const metadata = await sharp(bytes, { limitInputPixels: 1456 * 180, failOn: 'warning', pages: 1, animated: false }).metadata()
    const format = bytes[0] === 0x89 ? 'png' : 'jpeg'
    return (metadata.pages ?? 1) === 1 && metadata.format === format && (metadata.orientation ?? 1) < 5
      && metadata.width === 1456 && metadata.height === 180
  } catch {
    return false
  }
}

async function patternedPictures(): Promise<readonly Buffer[]> {
  const raw = Buffer.alloc(1456 * 180 * 3)
  for (let index = 0; index < raw.length; index += 1) raw[index] = (index * 7 + Math.floor(index / 4368) * 13) % 256
  const image = () => sharp(raw, { raw: { width: 1456, height: 180, channels: 3 } })
  return [await image().png({ compressionLevel: 9 }).toBuffer(), await image().jpeg({ quality: 60 }).toBuffer()]
}

test('I3: 2,400 damaged PNG and JPEG copies answer 201 or 400, and a try is used exactly when the header read passed', { timeout: 600_000 }, async () => {
  const [png, jpeg] = await patternedPictures()
  const bad = Buffer.from(png!)
  bad[29]! ^= 1
  const random = seededRandom(0x1f3d9224)
  const copies: Buffer[] = [bad]
  // Half the damage lands anywhere in the file and half in its first 1,024 bytes, where the header is.
  const position = (length: number) => Math.floor(random() * (random() < 0.5 ? length : Math.min(length, 1_024)))
  for (const original of [png!, jpeg!]) {
    for (let index = 0; index < 1_200; index += 1) {
      if (random() < 0.7) {
        const flipped = Buffer.from(original)
        flipped[position(flipped.length)]! ^= 1 << Math.floor(random() * 8)
        copies.push(flipped)
      } else {
        copies.push(Buffer.from(original.subarray(0, position(original.length))))
      }
    }
  }
  const { app, calls } = harness()
  let passed = 0
  let tries = 0
  for (const [index, copy] of copies.entries()) {
    const before = calls.length
    const response = await send(app, await body({ picture: copy.toString('base64') || 'AAAA' }))
    assert.ok(response.status === 201 || response.status === 400, `copy ${index} answered ${response.status}`)
    const usedTry = calls.slice(before).includes('ads:admit')
    const headerPassed = await passesHeaderRead(copy)
    assert.equal(usedTry, headerPassed, `copy ${index}: a try is used exactly when the header read passed`)
    if (index === 0) assert.equal(usedTry, false, 'the reviewer\'s bad[29] ^= 1 PNG uses no try')
    passed += headerPassed ? 1 : 0
    tries += usedTry ? 1 : 0
  }
  assert.equal(copies.length, 2_401)
  assert.equal(tries, passed)
  assert.ok(passed > 1_000 && copies.length - passed >= 100, `both outcomes are well covered (${passed} passed the header read)`)
})
