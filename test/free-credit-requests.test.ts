import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import {
  FREE_CREDIT_REQUEST_REFUSALS,
  FREE_CREDIT_REQUESTS_PER_IP_DAY,
  handleFreeCreditRequest,
  parseFreeCreditRequest,
  readFreeCreditRequestList,
  submitFreeCreditRequest,
  type FreeCreditRequest,
  type FreeCreditRequestSubmitResult,
} from '../src/free-credit-requests.ts'
import {
  FREE_CREDIT_REQUEST_PATH,
  freeCreditRequestCorsGuard,
  mountFreeCreditRequestRoute,
} from '../src/free-credit-request-route.ts'
import { FREE_CREDITS_RULES, WINDOW_FREE_CREDITS_HTML } from '../src/window-free-credits.ts'

const KEY = '34'.repeat(32)
const ORIGIN = 'https://1f3d9.com'
const GOOD = { post_url: 'https://www.reddit.com/r/TheAiCity/comments/abc/i_shared_the_city/', resident_handle: 'tiny-lantern' }

type Call = Readonly<{ text: string; params: readonly unknown[] }>

function recordingQuery(rows: (text: string) => readonly Record<string, unknown>[]) {
  const calls: Call[] = []
  const query = async (text: string, params: readonly unknown[]) => {
    calls.push({ text, params })
    return rows(text)
  }
  return { calls, query }
}

test('the parser keeps public http and https links and the exact resident name', () => {
  for (const post_url of ['https://x.com/someone/status/123', 'http://blog.example.org/post?id=7#top', '  https://www.reddit.com/r/a/  ']) {
    const parsed = parseFreeCreditRequest({ ...GOOD, post_url })
    assert.ok(parsed.ok, post_url)
    assert.equal(parsed.value.postUrl, new URL(post_url.trim()).href)
  }
  const parsed = parseFreeCreditRequest({ ...GOOD, resident_handle: '  tiny-lantern ' })
  assert.ok(parsed.ok)
  assert.equal(parsed.value.residentHandle, 'tiny-lantern')
})

test('the parser refuses bad shapes, links, hosts, names and secrets with exact sentences', () => {
  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [null, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [[], FREE_CREDIT_REQUEST_REFUSALS.shape],
    [{ post_url: GOOD.post_url }, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [{ ...GOOD, extra: 'x' }, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [{ ...GOOD, resident_handle: 7 }, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [{ ...GOOD, post_url: 'ftp://files.example.com/a' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: 'javascript:alert(1)' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: 'data:text/html,hi' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: 'example.com/post' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: 'https://user:pass@example.com/' }, FREE_CREDIT_REQUEST_REFUSALS.login],
    [{ ...GOOD, post_url: 'https://someone@example.com/post' }, FREE_CREDIT_REQUEST_REFUSALS.login],
    [{ ...GOOD, post_url: 'https://example.com/a b' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: 'https://example.com/a\nb' }, FREE_CREDIT_REQUEST_REFUSALS.link],
    [{ ...GOOD, post_url: `https://example.com/${'a'.repeat(2048)}` }, FREE_CREDIT_REQUEST_REFUSALS.long],
    // 265 characters as pasted, over 2,048 once the browser percent-encodes the path.
    [{ ...GOOD, post_url: `https://example.com/${'\u4e16'.repeat(245)}` }, FREE_CREDIT_REQUEST_REFUSALS.long],
    [{ ...GOOD, post_url: 'https://localhost/post' }, FREE_CREDIT_REQUEST_REFUSALS.host],
    [{ ...GOOD, post_url: 'http://127.0.0.1/post' }, FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    [{ ...GOOD, post_url: 'http://8.8.8.8/post' }, FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    [{ ...GOOD, post_url: 'http://[::1]/post' }, FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    [{ ...GOOD, post_url: 'https://10-0-0-1.example.com/post' }, FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    [{ ...GOOD, post_url: 'https://printer.local/post' }, FREE_CREDIT_REQUEST_REFUSALS.host],
    [{ ...GOOD, post_url: 'https://wiki.internal/post' }, FREE_CREDIT_REQUEST_REFUSALS.host],
    [{ ...GOOD, post_url: `https://example.com/?k=1f3d9_sk_${'ab'.repeat(24)}` }, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [{ ...GOOD, post_url: `https://example.com/?c=1f3d9_rc_${'ab'.repeat(16)}` }, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [{ ...GOOD, post_url: `https://example.com/gift_claim_${'a'.repeat(64)}` }, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [{ ...GOOD, post_url: `https://example.com/?p=1f3d9_pc_${'ab'.repeat(32)}` }, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [{ ...GOOD, resident_handle: `1f3d9_sk_${'ab'.repeat(24)}` }, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [{ ...GOOD, resident_handle: 'Tiny-Lantern' }, FREE_CREDIT_REQUEST_REFUSALS.handle],
    [{ ...GOOD, resident_handle: '@tiny-lantern' }, FREE_CREDIT_REQUEST_REFUSALS.handle],
    [{ ...GOOD, resident_handle: 'ab' }, FREE_CREDIT_REQUEST_REFUSALS.handle],
    [{ ...GOOD, resident_handle: '' }, FREE_CREDIT_REQUEST_REFUSALS.handle],
  ]
  for (const [body, message] of cases) {
    const parsed = parseFreeCreditRequest(body)
    assert.equal(parsed.ok, false, JSON.stringify(body))
    assert.equal(parsed.ok ? '' : parsed.message, message, JSON.stringify(body))
  }
  assert.equal(FREE_CREDIT_REQUEST_REFUSALS.limited,
    'This connection already sent 3 requests today (UTC). Nothing was saved. Try again after midnight UTC.')
  assert.equal(FREE_CREDIT_REQUEST_REFUSALS.long,
    'That link is over 2,048 characters once your browser expands it. Use a shorter public permalink to your post.')
  assert.equal(FREE_CREDIT_REQUEST_REFUSALS.unconfirmed,
    "We couldn't confirm whether your request was saved. Sending it again may make a second request and use another of today's three.")
  // A Unicode path that still fits after expansion is kept in its expanded form.
  const fits = parseFreeCreditRequest({ ...GOOD, post_url: `https://example.com/${'\u00e9'.repeat(200)}` })
  assert.ok(fits.ok)
  assert.equal(fits.value.postUrl, `https://example.com/${'%C3%A9'.repeat(200)}`)
  // Only refusals known to happen before any write say nothing was saved.
  for (const [name, message] of Object.entries(FREE_CREDIT_REQUEST_REFUSALS)) {
    assert.equal(/nothing was saved/iu.test(message), ['origin', 'secret', 'limited', 'unavailable'].includes(name), name)
  }
})

test('the pop-up Rules fold states the link, length, retry and limit rules before sending', () => {
  for (const phrase of [
    'public website', 'no spaces or login details, and no IP address in the website name', '2,048 characters after your browser expands it',
    '3 sends per connection per day (UTC)',
    "If a send can't be confirmed, sending it again may make a second request and use another of today's three.",
  ]) assert.ok(FREE_CREDITS_RULES.includes(phrase), phrase)
  assert.ok(WINDOW_FREE_CREDITS_HTML.includes(`<p>${FREE_CREDITS_RULES}</p>`))
  assert.doesNotMatch(FREE_CREDITS_RULES, /[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
})

test('submit sends one statement with the 3 per day limit and the 90-day sweep, and maps every outcome', async () => {
  const request: FreeCreditRequest = { postUrl: GOOD.post_url, residentHandle: GOOD.resident_handle }
  for (const outcome of ['queued', 'rate_limited', 'resident_not_found', 'resident_not_active'] as const) {
    const { calls, query } = recordingQuery(() => [{ outcome }])
    assert.deepEqual(await submitFreeCreditRequest(query, request, 'a'.repeat(64)), { outcome })
    assert.equal(calls.length, 1)
    assert.match(calls[0]!.text, /\/\* free-credit:submit \*\//u)
    assert.match(calls[0]!.text, /DELETE FROM free_credit_request_limits/u)
    assert.match(calls[0]!.text, /DELETE FROM free_credit_requests old\s+WHERE old\.handled_at < clock_timestamp\(\) - make_interval\(days => \$5::integer\)/u)
    assert.deepEqual(calls[0]!.params, ['a'.repeat(64), FREE_CREDIT_REQUESTS_PER_IP_DAY, request.postUrl, 'tiny-lantern', 90])
  }
  const { query } = recordingQuery(() => [{ outcome: 'maybe' }])
  await assert.rejects(() => submitFreeCreditRequest(query, request, 'a'.repeat(64)), /result is unavailable/u)
  await assert.rejects(() => submitFreeCreditRequest(query, request, 'not-a-hash'), TypeError)
})

test('founder reads and handling sweep handled requests older than 90 days first', async () => {
  const listed = recordingQuery(text => text.includes('free-credit:list') ? [{
    id: 4, post_url: GOOD.post_url, resident_id: 7, resident_handle: 'tiny-lantern',
    created_at: '2026-12-07T01:00:00.000Z', waiting_count: 1,
  }] : [])
  assert.deepEqual(await readFreeCreditRequestList(listed.query), {
    waitingCount: 1,
    omittedCount: 0,
    requests: [{ id: 4, post_url: GOOD.post_url, resident: { id: 7, handle: 'tiny-lantern' }, submitted_at: '2026-12-07T01:00:00.000Z' }],
  })
  assert.match(listed.calls[0]!.text, /free-credit:sweep[\s\S]*DELETE FROM free_credit_requests/u)
  assert.deepEqual(listed.calls[0]!.params, [90])
  assert.match(listed.calls[1]!.text, /WHERE request\.handled_at IS NULL\s+ORDER BY request\.id DESC\s+LIMIT \$1::integer/u)
  assert.deepEqual(listed.calls[1]!.params, [200])
  assert.deepEqual(await readFreeCreditRequestList(recordingQuery(() => []).query), { waitingCount: 0, omittedCount: 0, requests: [] })

  for (const [disposition, outcome] of [
    ['handled', 'credited'], ['already_handled', 'declined'], ['not_found', null], ['needs_credit', null],
  ] as const) {
    const handled = recordingQuery(text => text.includes('free-credit:handle') ? [{ disposition, outcome }] : [])
    assert.deepEqual(await handleFreeCreditRequest(handled.query, 4, 1, 'credited'), { disposition, outcome })
    assert.match(handled.calls[0]!.text, /free-credit:sweep/u)
    assert.match(handled.calls[1]!.text, /entry\.source_key = 'free-credit-request-' \|\| target\.id::text\s+AND entry\.resident_id = target\.resident_id\s+AND entry\.entry_kind = 'founder_issue'/u)
    assert.deepEqual(handled.calls[1]!.params, [4, 1, 'credited'])
  }
  await assert.rejects(() => handleFreeCreditRequest(recordingQuery(() => []).query, 0, 1, 'declined'), TypeError)
})

function routeApp(
  submit: (request: FreeCreditRequest, ipHash: string) => Promise<FreeCreditRequestSubmitResult>,
  environment: Readonly<Record<string, string | undefined>> = { VERCEL: '1', COMMUNITY_TOOL_IP_HASH_KEY: KEY },
) {
  // The same order as src/index.ts: the guard runs before the app-wide CORS middleware.
  const app = new Hono()
  app.use(FREE_CREDIT_REQUEST_PATH, freeCreditRequestCorsGuard)
  app.use('*', cors({ origin: '*', allowHeaders: ['Content-Type', 'Authorization'] }))
  mountFreeCreditRequestRoute(app, { publicOrigin: ORIGIN, environment, submit })
  return app
}

function post(app: Hono, body: string, headers: Record<string, string> = {}) {
  return app.request(FREE_CREDIT_REQUEST_PATH, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-vercel-forwarded-for': '198.51.100.9', ...headers },
    body,
  })
}

test('the route saves one request keyed by a free-credit address hash and answers 201', async () => {
  const seen: Array<readonly [FreeCreditRequest, string]> = []
  const app = routeApp(async (request, ipHash) => {
    seen.push([request, ipHash])
    return { outcome: 'queued' }
  })
  const response = await post(app, JSON.stringify(GOOD))
  assert.equal(response.status, 201)
  assert.deepEqual(await response.json(), { saved: true })
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  const expectedHash = createHmac('sha256', Buffer.from(KEY, 'hex')).update('free-credit:ip:198.51.100.9', 'utf8').digest('hex')
  assert.deepEqual(seen, [[{ postUrl: GOOD.post_url, residentHandle: 'tiny-lantern' }, expectedHash]])
  // The window's own fetch sends the page origin as Referer when Origin is null.
  const byReferer = await post(app, JSON.stringify(GOOD), { origin: 'null', referer: `${ORIGIN}/window` })
  assert.equal(byReferer.status, 201)
})

test('the route refuses before saving and maps every store outcome to caller words', async () => {
  let saves = 0
  let outcome: FreeCreditRequestSubmitResult['outcome'] = 'queued'
  const app = routeApp(async () => {
    saves += 1
    return { outcome }
  })
  const refusals: ReadonlyArray<readonly [Response | Promise<Response>, number, string]> = [
    [post(app, JSON.stringify(GOOD), { origin: 'https://evil.example' }), 403, FREE_CREDIT_REQUEST_REFUSALS.origin],
    [app.request(FREE_CREDIT_REQUEST_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(GOOD) }), 403, FREE_CREDIT_REQUEST_REFUSALS.origin],
    [post(app, JSON.stringify(GOOD), { 'content-type': 'text/plain' }), 400, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [post(app, '{'), 400, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [post(app, ''), 400, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [post(app, JSON.stringify({ ...GOOD, post_url: `https://example.com/${'a'.repeat(4096)}` })), 400, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [post(app, JSON.stringify(GOOD), { 'content-length': '4097' }), 400, FREE_CREDIT_REQUEST_REFUSALS.shape],
    [post(app, JSON.stringify({ ...GOOD, post_url: 'https://localhost/x' })), 400, FREE_CREDIT_REQUEST_REFUSALS.host],
    [post(app, JSON.stringify({ ...GOOD, post_url: 'https://8.8.8.8/x' })), 400, FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    [post(app, JSON.stringify({ ...GOOD, post_url: 'https://me:pw@example.com/x' })), 400, FREE_CREDIT_REQUEST_REFUSALS.login],
  ]
  for (const [pending, status, message] of refusals) {
    const response = await pending
    assert.equal(response.status, status, message)
    assert.equal((await response.json()).error, message)
    assert.equal(response.headers.get('cache-control'), 'no-store')
  }
  assert.equal(saves, 0)

  const unkeyed = routeApp(async () => ({ outcome: 'queued' }), { VERCEL: '1', COMMUNITY_TOOL_IP_HASH_KEY: 'short' })
  const closed = await post(unkeyed, JSON.stringify(GOOD))
  assert.equal(closed.status, 503)
  assert.equal((await closed.json()).error, FREE_CREDIT_REQUEST_REFUSALS.unavailable)

  for (const [next, status, message] of [
    ['resident_not_found', 404, 'No resident is named tiny-lantern. Check the name on the window and try again.'],
    ['resident_not_active', 409, 'tiny-lantern is retiring or retired, so it cannot get fee credit. Pick another resident.'],
    ['rate_limited', 429, FREE_CREDIT_REQUEST_REFUSALS.limited],
  ] as const) {
    outcome = next
    const response = await post(app, JSON.stringify(GOOD))
    assert.equal(response.status, status)
    assert.equal((await response.json()).error, message)
    if (status === 429) {
      const wait = Number(response.headers.get('retry-after'))
      assert.ok(Number.isInteger(wait) && wait >= 1 && wait <= 86_400, String(wait))
    }
  }
  // A store failure may come after the write, so it never says nothing was saved.
  const failing = routeApp(async () => { throw new Error('database down') })
  const failed = await post(failing, JSON.stringify(GOOD))
  assert.equal(failed.status, 503)
  assert.equal((await failed.json()).error, FREE_CREDIT_REQUEST_REFUSALS.unconfirmed)
})

test('a cross-origin preflight gets no CORS allow header, and the city mounts the guard before CORS', async () => {
  const app = routeApp(async () => ({ outcome: 'queued' }))
  const preflight = await app.request(FREE_CREDIT_REQUEST_PATH, {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), null)
  assert.equal(preflight.headers.get('access-control-allow-headers'), null)
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const guard = index.indexOf('app.use(FREE_CREDIT_REQUEST_PATH, freeCreditRequestCorsGuard)')
  const corsUse = index.indexOf("app.use('*', cors({")
  assert.ok(guard > 0 && guard < corsUse)
})

test('decision 212 records the request as a question to the founder and the narrowed rows', () => {
  const decisions = readFileSync(new URL('../docs/DECISIONS.md', import.meta.url), 'utf8')
  const row = decisions.split('\n').find(line => /^\| 212 \|/u.test(line)) ?? ''
  for (const phrase of [
    'so #71 stands unchanged', 'This narrows #45 for the window\'s directory search box only',
    'validateWindowDirectorySearch in src/window-sharing.ts', 'source_key free-credit-request-<id>',
    '3 per connection per UTC day', '#182 and #187', '#191', '#66',
    'a same-origin browser request', 'the existing app template removes the Android app button',
    'pairing and gift-claim codes included', 'credited in the last 7 days for every resident',
    'a link to a public website with no spaces or login details, and no IP address in the website name',
    "each counter covers one UTC day, and old hashes and counts are deleted the next time a submission reaches the private list's database check",
    'A handled request older than 90 days is deleted the next time such a database check runs, the founder reads the waiting list, or the founder handles a request',
    '"For free  credits number 1 is good. Like the tool list"', '"All other suggestions sounded good"',
  ]) assert.ok(row.includes(phrase), phrase)
  assert.doesNotMatch(row, /advert|\bads?\b/iu)
  assert.doesNotMatch(row, /[\u2013\u2014\u2018\u2019\u201C\u201D]/u)
})

test('every retention promise says the founder reads the waiting list, never a vague list read', () => {
  // Reading the credited list deletes nothing, so the promise names the waiting list.
  for (const path of ['../src/legal.ts', '../docs/DECISIONS.md', '../docs/SYSTEM_DESIGN.md', '../docs/runbooks/ENVIRONMENT.md']) {
    const text = readFileSync(new URL(path, import.meta.url), 'utf8').replace(/\s+/gu, ' ')
    assert.ok(text.includes('the founder reads the waiting list'), path)
    assert.doesNotMatch(text, /founder list read/u, path)
  }
})
