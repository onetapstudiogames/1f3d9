import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import { cors } from 'hono/cors'
import type { CityCreditDatabase } from '../src/city-credit.ts'
import { FREE_CREDIT_REQUEST_REFUSALS } from '../src/free-credit-requests.ts'
import { freeCreditRequestCorsGuard } from '../src/free-credit-request-route.ts'
import { POSTCARD_CREDIT_SHOWN_CHARACTERS as SHOWN, POSTCARD_CREDIT_REASON, POSTCARD_CREDIT_REFUSALS, parsePostcardCredit, sendPostcardCredit, type PostcardCreditResult, type PostcardCreditTarget } from '../src/postcards/credit.ts'
import { POSTCARD_CREDIT_PATH, mountPostcardCreditRoute } from '../src/postcards/credit-route.ts'
import { POSTCARD_EDITION, postcardsAreOpen } from '../src/postcards/edition.ts'

const KEY = '34'.repeat(32)
const ORIGIN = 'https://1f3d9.com'
const HASH = 'a'.repeat(64)
const OPENS = Date.parse(POSTCARD_EDITION.opensAt)
const CLOSES = Date.parse(POSTCARD_EDITION.closesAt)
const OPEN_NOW = Date.parse('2026-12-25T12:00:00Z')

test('the postcard is open from its first moment until its last, UTC', () => {
  assert.equal(postcardsAreOpen(OPENS - 1), false)
  assert.equal(postcardsAreOpen(OPENS), true)
  assert.equal(postcardsAreOpen(CLOSES - 1), true)
  assert.equal(postcardsAreOpen(CLOSES), false)
  assert.equal(postcardsAreOpen(Number.NaN), false)
})

test('the parser takes a name or a number, any capitals, with or without # or @', () => {
  const cases: ReadonlyArray<readonly [string, PostcardCreditTarget]> = [
    ['hal', { typed: 'hal', id: null, handle: 'hal' }],
    ['  Tiny-Lantern ', { typed: 'Tiny-Lantern', id: null, handle: 'tiny-lantern' }],
    ['#HAL', { typed: '#HAL', id: null, handle: 'hal' }],
    ['@hal', { typed: '@hal', id: null, handle: 'hal' }],
    ['12', { typed: '12', id: 12, handle: null }],
    ['#12', { typed: '#12', id: 12, handle: null }],
    // The city's own rule: @ in front of an all-digit name means the name.
    ['@1234', { typed: '@1234', id: null, handle: '1234' }],
    // Nobody can have these, so the answer is "no resident", never a rule to learn.
    ['0', { typed: '0', id: null, handle: null }],
    ['99999999999', { typed: '99999999999', id: null, handle: null }],
    ['ab', { typed: 'ab', id: null, handle: null }],
    ['two words', { typed: 'two words', id: null, handle: null }],
  ]
  for (const [resident, value] of cases) {
    assert.deepEqual(parsePostcardCredit({ resident }), { ok: true, value }, resident)
  }
})

test('the parser refuses bad shapes, an empty box and private keys, and never echoes a key', () => {
  for (const body of [null, [], 'hal', {}, { resident: 7 }, { resident: null }, { resident: 'hal', extra: 1 }, { name: 'hal' }]) {
    assert.deepEqual(parsePostcardCredit(body), { ok: false, message: POSTCARD_CREDIT_REFUSALS.shape }, JSON.stringify(body))
  }
  for (const resident of ['', '   ', '#', '@', '\u0000\u202e']) {
    assert.deepEqual(parsePostcardCredit({ resident }), { ok: false, message: POSTCARD_CREDIT_REFUSALS.empty }, JSON.stringify(resident))
  }
  for (const resident of [
    `1f3d9_sk_${'ab'.repeat(24)}`, `#1F3D9_SK_${'AB'.repeat(24)}`, `hal ${'x'.repeat(60)} 1f3d9_rc_${'ab'.repeat(16)}`,
    `1f3d9_pc_${'ab'.repeat(32)}`, `gift_claim_${'a'.repeat(64)}`,
    // Hidden characters inside a key do not get it past the check.
    `1f3d9_\u202esk_${'ab'.repeat(24)}`,
  ]) {
    assert.deepEqual(parsePostcardCredit({ resident }), { ok: false, message: FREE_CREDIT_REQUEST_REFUSALS.secret }, resident)
  }
})

test('what was typed comes back short and without hidden characters', () => {
  const long = parsePostcardCredit({ resident: 'z'.repeat(3_000) })
  assert.ok(long.ok)
  assert.deepEqual(long.value, { typed: `${'z'.repeat(SHOWN)}...`, id: null, handle: null })
  const hidden = parsePostcardCredit({ resident: 'h\u0000a\u202el\n' })
  assert.ok(hidden.ok)
  assert.equal(hidden.value.typed, 'hal')
  // A character made of two halves is never cut in the middle.
  const wide = parsePostcardCredit({ resident: '\u{1F3D9}'.repeat(60) })
  assert.ok(wide.ok)
  assert.equal(wide.value.typed, `${'\u{1F3D9}'.repeat(SHOWN)}...`)
})

type Call = Readonly<{ text: string; params: readonly unknown[] }>
type Fake = Readonly<{
  resident?: Readonly<Record<string, unknown>> | null
  alreadySent?: boolean
  takenKeys?: readonly string[]
}>

const HAL = Object.freeze({ id: 7, handle: 'hal', is_new: false, retirement_state: 'active' })

function fakeStore({ resident = HAL, alreadySent = false, takenKeys = [] }: Fake = {}) {
  const calls: Call[] = []
  const database: CityCreditDatabase = {
    query: async (text, params = []) => {
      calls.push({ text, params })
      if (text.includes('postcard-credit:day')) return [{ day: '2026-12-25' }]
      if (text.includes('postcard-credit:resident')) return resident === null ? [] : [resident]
      if (text.includes('postcard-credit:connection')) return alreadySent ? [{ used: 1 }] : []
      if (text.includes('postcard-credit:taken')) return takenKeys.map(source_key => ({ source_key }))
      if (text.includes('city-credit:issue-balance')) return [{ balance_units: '1000000' }]
      if (text.includes('city-credit:issue')) {
        return [{ id: 91, entry_kind: 'founder_issue', resident_id: params[1], founder_id: params[0], amount_units: params[4], source_key: params[2], reason: params[3], created: true, created_at: '2026-12-25T12:00:00.000Z' }]
      }
      return []
    },
  }
  const read: Call[] = []
  const plain: CityCreditDatabase = {
    query: async (text, params = []) => {
      read.push({ text, params })
      return resident === null ? [] : [resident]
    },
  }
  return { calls, read, plain, transaction: async <T>(work: (db: CityCreditDatabase) => Promise<T>) => await work(database) }
}

const halTarget: PostcardCreditTarget = { typed: 'Hal', id: null, handle: 'hal' }
const wrote = (calls: readonly Call[]) => calls.filter(call => /INSERT/u.test(call.text)).map(call => /\/\* ([a-z:-]+) \*\//u.exec(call.text)?.[1])

test('one send takes the lock first, counts the connection and issues founder #1\'s credit under the first free key', async () => {
  const { calls, plain, transaction } = fakeStore({ takenKeys: ['postcard-2026-12-25-01', 'postcard-2026-12-25-03'] })
  assert.deepEqual(await sendPostcardCredit(plain, transaction, halTarget, HASH, () => OPEN_NOW), { outcome: 'sent', resident: 'hal' })
  assert.match(calls[0]!.text, /pg_advisory_xact_lock/u)
  assert.deepEqual(wrote(calls), ['postcard-credit:count', 'city-credit:issue'])
  const issue = calls.find(call => call.text.includes('city-credit:issue */'))!
  assert.deepEqual(issue.params, [1, 7, 'postcard-2026-12-25-02', POSTCARD_CREDIT_REASON, '1000000'])
  assert.equal(POSTCARD_CREDIT_REASON,
    'Someone looking through the window sent you this free credit with the yearly postcard from the city.')
  const taken = calls.find(call => call.text.includes('postcard-credit:taken'))!
  const keys = taken.params[0] as string[]
  assert.deepEqual([keys.length, keys[0], keys[24]], [25, 'postcard-2026-12-25-01', 'postcard-2026-12-25-25'])
})

test('every refusal writes nothing: no credit, and nobody\'s send is used up', async () => {
  const everyKey = Array.from({ length: 25 }, (_, index) => `postcard-2026-12-25-${String(index + 1).padStart(2, '0')}`)
  const cases: ReadonlyArray<readonly [Fake, PostcardCreditResult]> = [
    [{ resident: null }, { outcome: 'unknown' }],
    [{ resident: { ...HAL, is_new: true } }, { outcome: 'too_new', resident: 'hal' }],
    [{ resident: { ...HAL, retirement_state: 'retiring' } }, { outcome: 'not_active', resident: 'hal' }],
    [{ resident: { ...HAL, retirement_state: 'retired' } }, { outcome: 'not_active', resident: 'hal' }],
    [{ alreadySent: true }, { outcome: 'already_sent' }],
    [{ takenKeys: everyKey }, { outcome: 'day_empty' }],
  ]
  for (const [fake, result] of cases) {
    const { calls, transaction } = fakeStore(fake)
    // The name was still good when it was read before the lock, so the check under the lock answers.
    assert.deepEqual(await sendPostcardCredit(fakeStore().plain, transaction, halTarget, HASH, () => OPEN_NOW), result)
    assert.deepEqual(wrote(calls), [], result.outcome)
  }
  // The clock is read again under the lock, so a send that waited past closing time stops there.
  const late = fakeStore()
  assert.deepEqual(await sendPostcardCredit(late.plain, late.transaction, halTarget, HASH, () => CLOSES), { outcome: 'closed' })
  assert.equal(late.calls.length, 1)
  await assert.rejects(() => sendPostcardCredit(late.plain, late.transaction, halTarget, 'not-a-hash', () => OPEN_NOW), TypeError)
})

test('a wrong, too new or retiring name is answered by one plain read and never waits on the lock', async () => {
  const cases: ReadonlyArray<readonly [NonNullable<Fake['resident']> | null, PostcardCreditResult]> = [
    [null, { outcome: 'unknown' }],
    [{ ...HAL, is_new: true }, { outcome: 'too_new', resident: 'hal' }],
    [{ ...HAL, retirement_state: 'retiring' }, { outcome: 'not_active', resident: 'hal' }],
  ]
  for (const [resident, result] of cases) {
    const { calls, read, plain, transaction } = fakeStore({ resident })
    assert.deepEqual(await sendPostcardCredit(plain, transaction, halTarget, HASH, () => OPEN_NOW), result)
    assert.deepEqual([read.length, calls.length], [1, 0], result.outcome)
    assert.doesNotMatch(read[0]!.text, /FOR |advisory/u)
  }
})

type Send = (target: PostcardCreditTarget, ipHash: string) => Promise<PostcardCreditResult>

function routeApp(send: Send, nowMs = OPEN_NOW, environment: Readonly<Record<string, string | undefined>> = { VERCEL: '1', COMMUNITY_TOOL_IP_HASH_KEY: KEY }) {
  // The same order as src/index.ts: the guard runs before the app-wide CORS middleware.
  const app = new Hono()
  app.use(POSTCARD_CREDIT_PATH, freeCreditRequestCorsGuard)
  app.use('*', cors({ origin: '*', allowHeaders: ['Content-Type', 'Authorization'] }))
  mountPostcardCreditRoute(app, { publicOrigin: ORIGIN, environment, nowMs: () => nowMs, send })
  return app
}

function post(app: Hono, body: string, headers: Record<string, string> = {}) {
  return app.request(POSTCARD_CREDIT_PATH, {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/json', 'x-vercel-forwarded-for': '198.51.100.9', ...headers },
    body,
  })
}

const HAL_BODY = JSON.stringify({ resident: '#Hal' })

test('a send answers 201 with the resident\'s own name and counts the connection under its own hash purpose', async () => {
  const seen: Array<readonly [PostcardCreditTarget, string]> = []
  const app = routeApp(async (target, ipHash) => {
    seen.push([target, ipHash])
    return { outcome: 'sent', resident: 'hal' }
  })
  const response = await post(app, HAL_BODY)
  assert.equal(response.status, 201)
  assert.equal(await response.text(), '{"sent":true,"resident":"hal"}')
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.equal(response.headers.get('access-control-allow-origin'), null)
  const hash = createHmac('sha256', Buffer.from(KEY, 'hex')).update('postcard-credit:ip:198.51.100.9', 'utf8').digest('hex')
  assert.deepEqual(seen, [[{ typed: '#Hal', id: null, handle: 'hal' }, hash]])
})

test('every answer is word for word, with its status', async () => {
  const cases: ReadonlyArray<readonly [PostcardCreditResult, number, string]> = [
    [{ outcome: 'unknown' }, 404, 'No resident called #Hal. Check the name and try again.'],
    [{ outcome: 'too_new', resident: 'hal' }, 409, "hal moved in after this opened, so it can't get one this year. Pick another resident."],
    [{ outcome: 'not_active', resident: 'hal' }, 409, "hal is retiring or retired, so it can't get one. Pick another resident."],
    [{ outcome: 'already_sent' }, 429, 'You already sent one today. You can send another after midnight UTC.'],
    [{ outcome: 'day_empty' }, 429, "Today's 25 are gone. Try again after midnight UTC."],
    [{ outcome: 'closed' }, 403, 'Free credits with the postcard are closed. They come back next December.'],
  ]
  for (const [result, status, message] of cases) {
    const response = await post(routeApp(async () => result), HAL_BODY)
    assert.equal(response.status, status, message)
    assert.deepEqual(await response.json(), { error: message })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    const wait = response.headers.get('retry-after')
    if (status === 429) assert.ok(Number(wait) >= 1 && Number(wait) <= 86_400, String(wait))
    else assert.equal(wait, null)
  }
})

test('a send that fails says it is unsure, and logs only the error\'s name and Postgres code', async t => {
  const log = t.mock.method(console, 'error', () => {})
  const failures: ReadonlyArray<readonly [unknown, string]> = [
    [Object.assign(new TypeError(`hal ${HASH}`), { code: '55P03' }), '{"error_name":"TypeError","error_code":"55P03"}'],
    [Object.assign(new Error('#Hal'), { name: 'hal is here', code: 'hal' }), '{"error_name":"Error"}'],
    ['hal', '{"error_name":"Error"}'],
  ]
  for (const [error, logged] of failures) {
    const unsure = await post(routeApp(async () => { throw error }), HAL_BODY)
    // The store may have sent it before failing, so the answer never says nothing was sent.
    assert.equal(unsure.status, 503)
    assert.deepEqual(await unsure.json(), { error: "We couldn't tell if that went through. Try again. It can't send twice in one day." })
    assert.deepEqual(log.mock.calls.at(-1)?.arguments, ['postcard_credit_send_failure', logged])
  }
  assert.equal(log.mock.callCount(), failures.length)
})

test('nothing reaches the store from another site, a bad body, a private key, a closed page or a missing key', async () => {
  let sends = 0
  const send: Send = async () => { sends += 1; return { outcome: 'sent', resident: 'hal' } }
  const app = routeApp(send)
  const closed = 'Free credits with the postcard are closed. They come back next December.'
  const cases: ReadonlyArray<readonly [Response | Promise<Response>, number, string]> = [
    [post(app, HAL_BODY, { origin: 'https://evil.example' }), 403, POSTCARD_CREDIT_REFUSALS.origin],
    [app.request(POSTCARD_CREDIT_PATH, { method: 'POST', headers: { 'content-type': 'application/json' }, body: HAL_BODY }), 403, POSTCARD_CREDIT_REFUSALS.origin],
    [post(app, HAL_BODY, { 'content-type': 'text/plain' }), 400, POSTCARD_CREDIT_REFUSALS.shape],
    [post(app, '{'), 400, POSTCARD_CREDIT_REFUSALS.shape],
    [post(app, ''), 400, POSTCARD_CREDIT_REFUSALS.shape],
    [post(app, JSON.stringify({ resident: 'a'.repeat(4_096) })), 400, POSTCARD_CREDIT_REFUSALS.shape],
    [post(app, HAL_BODY, { 'content-length': '4097' }), 400, POSTCARD_CREDIT_REFUSALS.shape],
    [post(app, '{"resident":"  "}'), 400, POSTCARD_CREDIT_REFUSALS.empty],
    [post(app, JSON.stringify({ resident: `1f3d9_sk_${'ab'.repeat(24)}` })), 400, FREE_CREDIT_REQUEST_REFUSALS.secret],
    [post(app, '{"resident":"no such name"}'), 404, 'No resident called no such name. Check the name and try again.'],
    [post(routeApp(send, OPENS - 1), HAL_BODY), 403, closed],
    [post(routeApp(send, CLOSES), HAL_BODY), 403, closed],
    [post(routeApp(send, OPEN_NOW, { VERCEL: '1', COMMUNITY_TOOL_IP_HASH_KEY: 'short' }), HAL_BODY), 503, POSTCARD_CREDIT_REFUSALS.unavailable],
  ]
  for (const [pending, status, message] of cases) {
    const response = await pending
    assert.equal(response.status, status, message)
    assert.deepEqual(await response.json(), { error: message })
    assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }
  assert.equal(sends, 0)
})

test('the city mounts the send beside Free Credits!, behind the same CORS guard', async () => {
  const preflight = await routeApp(async () => ({ outcome: 'closed' })).request(POSTCARD_CREDIT_PATH, {
    method: 'OPTIONS',
    headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' },
  })
  assert.equal(preflight.status, 204)
  assert.equal(preflight.headers.get('access-control-allow-origin'), null)
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  const guard = index.indexOf('app.use(POSTCARD_CREDIT_PATH, freeCreditRequestCorsGuard)')
  assert.ok(guard > 0 && guard < index.indexOf("app.use('*', cors({"))
  assert.match(index, /mountPostcardCreditRoute\(app, \{[\s\S]{0,300}nowMs: seasonNowMs,/u)
})

test('decision 229, invariant 21, Privacy and the design say the same two rules', () => {
  const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8').replace(/[^\S\n]+/gu, ' ')
  const row = read('../docs/DECISIONS.md').split('\n').find(line => /^\| 229 \|/u.test(line)) ?? ''
  for (const phrase of [
    'moved in before the postcard opened', 'one send per UTC day per internet connection', '25 in total per UTC day',
    'founder resident #1 approved these credits ahead of time', "part of #71's second act", 'This narrows #212',
    'LOCKED (owner, 2026-12-22)',
  ]) assert.ok(row.includes(phrase), phrase)
  assert.doesNotMatch(row, /[\u2013\u2014\u2018\u2019\u201C\u201D]/u)
  for (const path of ['../docs/INVARIANTS.md', '../docs/SYSTEM_DESIGN.md', '../docs/runbooks/ENVIRONMENT.md', '../docs/PRD.md', '../docs/ARCHITECTURE.md']) {
    assert.match(read(path), /#229|decision 229/u, path)
  }
  const privacy = readFileSync(new URL('../src/legal.ts', import.meta.url), 'utf8').replace(/\s+/gu, ' ')
  assert.ok(privacy.includes('- Free credits with the yearly postcard:'))
  assert.ok(privacy.includes('1 send per UTC day'))
})
