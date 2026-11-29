import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import type { AddressInfo } from 'node:net'
import test from 'node:test'
import { APP_ACCESS_TOKEN, installFakeEnvironment, SECRET } from './helpers/routes-fixtures/environment.ts'
import { installFakeFetch } from './helpers/routes-fixtures/fake-fetch.ts'
import { fixtureState } from './helpers/routes-fixtures/state.ts'

installFakeEnvironment()
installFakeFetch()
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
process.env.HOSTED_CHAT_CIMD_ORIGINS = '["https://chat.example.test"]'
const { default: app } = await import('../src/index.ts')

const APP = '/mcp/app'
const GROK = 'grok-connectors-manager/0.1.0'
const grokHeaders = { 'User-Agent': GROK }
const ordinaryHeaders = { 'User-Agent': 'generic-agent/1' }
const noAgentCases: [string, Record<string, string>][] = [
  ['missing', {}], ['empty', { 'User-Agent': '' }], ['spaces', { 'User-Agent': '   ' }],
  ['tabs', { 'User-Agent': '\t\t' }],
]
const cleanChallenge = 'Bearer resource_metadata="https://1f3d9.com/.well-known/oauth-protected-resource/mcp/app", scope="city:resident"'
const initialize = { method: 'initialize' }
const list = { method: 'tools/list' }
const help = { method: 'tools/call', params: { name: 'help', arguments: {} } }
const me = { method: 'tools/call', params: { name: 'me', arguments: {} } }

function rpc(path: string, message: { method: string; params?: object }, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, ...message }),
  })
}

for (const message of [
  initialize, list, help, me,
  { method: 'ping' }, { method: 'notifications/initialized' }, { method: 'unknown' },
  { method: 'tools/call', params: { name: 'unknown' } },
]) {
  const name = 'params' in message ? message.params.name : ''
  test(`unsigned Grok receives the app resident challenge for ${message.method} ${name}`.trim(), async () => {
    const previousCalls = fixtureState.current.calls.length
    const response = await rpc(APP, message, grokHeaders)
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('WWW-Authenticate'), cleanChallenge)
    if (message.method === 'tools/call') {
      const { result } = await response.json()
      assert.deepEqual(result._meta['mcp/www_authenticate'], [cleanChallenge])
      const logs = fixtureState.current.calls.slice(previousCalls).filter(call => call.query?.includes('mcp-call-log:insert'))
      assert.equal(logs.length, 1)
      assert.deepEqual(logs[0]?.params?.slice(4, 6), ['refused', 'auth_required'])
    }
  })
}

async function publicAnswers(path: string, headers: Record<string, string> = {}) {
  const replies = []
  for (const message of [initialize, list, help]) {
    const response = await rpc(path, message, headers)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('WWW-Authenticate'), null)
    const body = await response.text()
    if (message.method === 'tools/call') assert.equal(JSON.parse(body).result.isError, false)
    replies.push({ headers: Object.fromEntries(response.headers), body })
  }
  return replies
}

test('Grok keeps the same anonymous reads on /mcp and /mcp/connect', async () => {
  for (const path of ['/mcp', '/mcp/connect']) {
    assert.deepEqual(await publicAnswers(path, grokHeaders), await publicAnswers(path), path)
    const response = await rpc(path, me, grokHeaders)
    const resident = await rpc(path, me)
    assert.equal(response.status, path === '/mcp/connect' ? 401 : 200)
    assert.equal(response.headers.get('WWW-Authenticate'), resident.headers.get('WWW-Authenticate'))
  }
})

test('the other app callers keep their anonymous replies byte for byte', async () => {
  const expected = await publicAnswers(APP, ordinaryHeaders)
  for (const agent of [
    'openai-mcp/1.0.0', 'Claude-User', 'Python-urllib/3.12', 'Mozilla/5.0',
    'Gemini', 'Muse', 'probe grok-connectors-manager/0.1.0', 'grok-connectors-manager',
  ]) {
    assert.deepEqual(await publicAnswers(APP, { 'User-Agent': agent }), expected, agent)
  }
})

test('a Grok request with a valid resident key follows the usual app-door handling', async () => {
  const authorized = { ...grokHeaders, Authorization: `Bearer ${SECRET}` }
  assert.deepEqual(await publicAnswers(APP, authorized), await publicAnswers(APP, { ...ordinaryHeaders, Authorization: authorized.Authorization }))
  const notice = await rpc(APP, {
    method: 'tools/call', params: { name: 'later_holder_items', arguments: { mode: 'later_holder_notice' } },
  }, authorized)
  assert.equal(notice.status, 200)
  const { result } = await notice.json()
  assert.equal(result.isError, false)
  assert.equal(JSON.parse(result.content[0].text).count, 1)
})

const initialized = { method: 'notifications/initialized' }
const badHeaders = [
  '', 'Bearer', 'private-marker', 'Bearer xxx.yyy.zzz',
  'Bearer 1f3d9_at_' + 'ef'.repeat(32), 'Bearer 1f3d9_sk_' + 'ef'.repeat(24),
]

test('a missing or empty User-Agent gets the Grok app challenge on every method', async t => {
  t.mock.method(console, 'info', () => {})
  const original = fixtureState.current
  fixtureState.current = { ...original, authValid: false }
  t.after(() => { fixtureState.current = original })
  for (const [, headers] of noAgentCases) {
    for (const message of [initialize, initialized, list, help, me, { method: 'ping' }, { method: 'unknown' }]) {
      for (const authorization of [undefined, ...badHeaders]) {
        const response = await rpc(APP, message, authorization === undefined ? headers : { ...headers, authorization })
        const expected = authorization === undefined ? cleanChallenge : `${cleanChallenge}, error="invalid_token"`
        assert.equal(response.status, 401, message.method)
        assert.equal(response.headers.get('www-authenticate'), expected)
        if (message.method === 'tools/call') {
          assert.deepEqual((await response.json()).result._meta['mcp/www_authenticate'], [expected])
        }
      }
    }
  }
})

test('two empty User-Agent lines get one no_agent challenge through the deployed listener', async t => {
  const { default: listener } = await import('../api/index.ts')
  const sink = t.mock.method(console, 'info', () => {})
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address() as AddressInfo
    const req = request({
      hostname: '127.0.0.1', port, path: APP, method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': ['', ''] },
    })
    const response = once(req, 'response')
    req.end(JSON.stringify({ jsonrpc: '2.0', id: 7, ...initialize }))
    const [reply] = await response
    reply.resume()
    assert.equal(reply.statusCode, 401)
    assert.equal(reply.headers['www-authenticate'], cleanChallenge)
    const records = sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request')
    assert.equal(records.length, 1)
    assert.deepEqual(JSON.parse(String(records[0]!.arguments[1])), {
      method: 'initialize', credential_shape: 'absent', length_bucket: '0',
      challenged: true, lookup: 'not_needed', caller: 'no_agent',
    })
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('unusable credentials challenge every Grok method, including public and resident tools', async t => {
  t.mock.method(console, 'info', () => {})
  const original = fixtureState.current
  fixtureState.current = { ...original, authValid: false }
  t.after(() => { fixtureState.current = original })
  for (const authorization of badHeaders) {
    for (const message of [initialize, initialized, list, help, me, { method: 'ping' }, { method: 'unknown' }]) {
      const response = await rpc(APP, message, { ...grokHeaders, authorization })
      assert.equal(response.status, 401, message.method)
      const challenge = response.headers.get('www-authenticate')
      assert.equal(challenge, `${cleanChallenge}, error="invalid_token"`)
      if (message.method === 'tools/call') {
        assert.deepEqual((await response.json()).result._meta['mcp/www_authenticate'], [challenge])
      }
    }
  }
})

for (const [label, agentHeaders] of [
  ['named Grok', grokHeaders], ...noAgentCases,
] as const) {
  test(`one Grok diagnostic records only closed fields for each app request (${label})`, async t => {
    const sink = t.mock.method(console, 'info', () => {})
    const cases = [
      [undefined, 'absent', '0', 'not_needed'], ['', 'empty', '0', 'not_needed'],
      ['Bearer', 'bearer_no_token', '1-32', 'not_needed'],
      ['Bearer private-marker.payload.signature', 'jwt_shape', '33-128', 'not_needed'],
      ['private-marker', 'other', '1-32', 'not_needed'], ['p'.repeat(129), 'other', '129+', 'not_needed'],
      ['Bearer 1f3d9_at_short', 'city_pass_shape', '1-32', 'not_needed'],
      ['Bearer 1f3d9_at_' + 'EF'.repeat(32), 'city_pass_shape', '33-128', 'not_needed'],
      ['Bearer 1f3d9_at_' + 'ef'.repeat(32), 'city_pass_shape', '33-128', 'no_match'],
      [`Bearer ${APP_ACCESS_TOKEN}`, 'city_pass_shape', '33-128', 'match'],
      [`Bearer ${SECRET}`, 'resident_key_shape', '33-128', 'match'],
    ] as const
    for (const [authorization, shape, length, lookup] of cases) {
      const headers = authorization === undefined ? agentHeaders : { ...agentHeaders, authorization }
      for (const message of [initialize, initialized, list, help, me, { method: 'ping' }, { method: 'private-marker' }]) {
        const before = sink.mock.callCount()
        const response = await rpc(APP, message, headers)
        const records = sink.mock.calls.slice(before).filter(call => call.arguments[0] === 'grok_app_request')
        assert.equal(records.length, 1)
        assert.equal(records[0]!.arguments.length, 2)
        assert.deepEqual(JSON.parse(String(records[0]!.arguments[1])), {
          caller: label === 'named Grok' ? 'grok_agent' : 'no_agent',
          method: message.method === 'private-marker' ? 'unknown' : message.method,
          credential_shape: shape, length_bucket: length, challenged: response.status === 401, lookup,
        })
      }
    }
    const before = sink.mock.callCount()
    await rpc(APP, initialize, ordinaryHeaders)
    await rpc('/mcp', initialize, agentHeaders)
    await rpc('/mcp/connect', initialize, agentHeaders)
    assert.ok(sink.mock.calls.slice(before).every(call => call.arguments[0] !== 'grok_app_request'))
  })
}

test('an unavailable provider log cannot change the Grok answer', async t => {
  t.mock.method(console, 'info', () => { throw new Error('log offline') })
  assert.equal((await rpc(APP, initialize, { ...grokHeaders, authorization: 'Bearer' })).status, 401)
  assert.equal((await rpc(APP, initialize, { ...grokHeaders, authorization: `Bearer ${SECRET}` })).status, 200)
})

test('Grok discovery resolves each city credential with one read, no writes and no timer left running', async t => {
  t.mock.method(console, 'info', () => {})
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const scheduled = t.mock.method(globalThis, 'setTimeout')
  const cleared = t.mock.method(globalThis, 'clearTimeout')
  for (const [token, table] of [[SECRET, 'residents'], [APP_ACCESS_TOKEN, 'oauth_tokens']] as const) {
    for (const message of [initialize, initialized, list]) {
      const start = fixtureState.current.calls.length
      const response = await rpc(APP, message, { ...grokHeaders, authorization: `Bearer ${token}` })
      assert.equal(response.status, message === initialized ? 202 : 200)
      const calls = fixtureState.current.calls.slice(start)
      assert.equal(calls.length, 1)
      const query = calls[0]!.query ?? ''
      assert.match(query, /^\s*SELECT\b/iu)
      assert.ok(query.includes(`FROM ${table}`))
      assert.doesNotMatch(query, /\b(?:insert|update|delete)\b/iu)
      assert.equal(scheduled.mock.callCount(), 1)
      assert.equal(scheduled.mock.calls[0]!.arguments[1], 2_000)
      assert.equal(cleared.mock.callCount(), 1)
      assert.equal(cleared.mock.calls[0]!.arguments[0], scheduled.mock.calls[0]!.result)
      scheduled.mock.resetCalls()
      cleared.mock.resetCalls()
    }
  }
})

test('the diagnostic includes a normal backing challenge when the Grok lookup is unavailable', async t => {
  const original = fixtureState.current
  fixtureState.current = { ...original, authValid: false }
  t.after(() => { fixtureState.current = original })
  const fetch = globalThis.fetch
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const query = typeof init?.body === 'string' ? JSON.parse(init.body)?.query : ''
    if (/^\s*select[\s\S]*where secret_hash/iu.test(query)) throw new Error('lookup offline')
    return fetch(input, init)
  })
  const sink = t.mock.method(console, 'info', () => {})
  const authorization = `Bearer ${SECRET}`
  const setup = await rpc(APP, initialize, { ...grokHeaders, authorization })
  assert.equal(setup.status, 200)
  const control = await rpc(APP, me, { ...ordinaryHeaders, authorization })
  const response = await rpc(APP, me, { ...grokHeaders, authorization })
  assert.equal(response.status, 401)
  assert.equal(response.headers.get('www-authenticate'), control.headers.get('www-authenticate'))
  const logs = sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request')
  const fields = { caller: 'grok_agent', credential_shape: 'resident_key_shape', length_bucket: '33-128', lookup: 'failed' }
  assert.deepEqual(logs.map(call => JSON.parse(String(call.arguments[1]))), [
    { ...fields, method: 'initialize', challenged: false },
    { ...fields, method: 'tools/call', challenged: true },
  ])
})
