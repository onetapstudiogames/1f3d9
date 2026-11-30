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
const { CITY_TOOL_DOOR_COUNTS } = await import('../src/city-facts.ts')

// Decision 210: only the unversioned Codex client that ChatGPT Work runs is asked to sign in.
const APP = '/mcp/app'
const WORK = 'codex-mcp-client/0.0.0'
const workHeaders = { 'User-Agent': WORK }
const ordinaryHeaders = { 'User-Agent': 'generic-agent/1' }
const matchingAgents = [WORK, `${WORK} (x)`, `${WORK}, ${WORK}`, `${WORK}/extra`, `${WORK}_build`]
const controlAgents = [
  'openai-mcp/1.0.0', 'openai-mcp/1.0.0 (Codex)', 'Claude-User', 'Python-urllib/3.12',
  'codex-mcp-client/0.172.0', 'codex-mcp-client/0.170.0', 'codex-mcp-client/0.163.0', 'codex-mcp-client/0.147.0',
  'codex-mcp-client/0.158.0-alpha.2.1', 'codex-mcp-client/0.0.01', 'codex-mcp-client/0.0.0-alpha',
  'codex-mcp-client/0.0.0.1', 'codex-mcp-client/0.0.0+local', 'codex-mcp-client/0.0.0a', 'codex-mcp-client/0.0',
  'Codex-MCP-Client/0.0.0', 'probe codex-mcp-client/0.0.0', 'codex-mcp-client', 'generic-agent/1',
  'codex-mcp-client/0.0.0é', 'codex-mcp-client/0.0.0²',
]
const cleanChallenge = 'Bearer resource_metadata="https://1f3d9.com/.well-known/oauth-protected-resource/mcp/app", scope="city:resident"'
const initialize = { method: 'initialize' }
const initialized = { method: 'notifications/initialized' }
const list = { method: 'tools/list' }
const help = { method: 'tools/call', params: { name: 'help', arguments: {} } }
const me = { method: 'tools/call', params: { name: 'me', arguments: {} } }
const badHeaders = [
  '', 'Bearer', 'private-marker', 'Bearer xxx.yyy.zzz',
  'Bearer 1f3d9_at_' + 'ef'.repeat(32), 'Bearer 1f3d9_sk_' + 'ef'.repeat(24),
]

function rpc(path: string, message: { method: string; params?: object }, headers: Record<string, string> = {}) {
  return app.request(path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, ...message }),
  })
}

async function listedTools(response: Response): Promise<string[]> {
  const body = await response.json()
  return body.result.tools.map((tool: { name: string }) => tool.name)
}

async function publicAnswers(path: string, headers: Record<string, string> = {}) {
  const replies = []
  const listed = path === APP ? CITY_TOOL_DOOR_COUNTS['/mcp/app'].count : undefined
  for (const message of [initialize, list, help]) {
    const response = await rpc(path, message, headers)
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('WWW-Authenticate'), null)
    const body = await response.text()
    if (message.method === 'tools/list' && listed !== undefined) assert.equal(JSON.parse(body).result.tools.length, listed)
    if (message.method === 'tools/call') assert.equal(JSON.parse(body).result.isError, false)
    replies.push({ headers: Object.fromEntries(response.headers), body })
  }
  return replies
}

test('unsigned codex-mcp-client/0.0.0 gets the app sign-in challenge and no body on setup and listing', async t => {
  t.mock.method(console, 'info', () => {})
  for (const agent of matchingAgents) {
    for (const message of [initialize, initialized, list, { method: 'ping' }, { method: 'unknown' }]) {
      const response = await rpc(APP, message, { 'User-Agent': agent })
      assert.equal(response.status, 401, `${agent} ${message.method}`)
      assert.equal(response.headers.get('WWW-Authenticate'), cleanChallenge, `${agent} ${message.method}`)
      assert.equal(response.headers.get('Cache-Control'), 'no-store')
      assert.equal(await response.text(), '', `${agent} ${message.method}`)
    }
  }
})

test('an unusable Authorization header from codex-mcp-client/0.0.0 adds invalid_token on every method', async t => {
  t.mock.method(console, 'info', () => {})
  const original = fixtureState.current
  fixtureState.current = { ...original, authValid: false }
  t.after(() => { fixtureState.current = original })
  const expected = `${cleanChallenge}, error="invalid_token"`
  for (const authorization of badHeaders) {
    for (const message of [initialize, initialized, list, help, me, { method: 'ping' }]) {
      const response = await rpc(APP, message, { ...workHeaders, authorization })
      assert.equal(response.status, 401, `${JSON.stringify(authorization)} ${message.method}`)
      assert.equal(response.headers.get('WWW-Authenticate'), expected)
      if (message.method === 'tools/call') {
        assert.deepEqual((await response.json()).result._meta['mcp/www_authenticate'], [expected])
      }
    }
  }
})

test('an unsigned codex-mcp-client/0.0.0 tool call is refused with the challenge in its answer', async t => {
  t.mock.method(console, 'info', () => {})
  for (const message of [help, me, { method: 'tools/call', params: { name: 'unknown' } }]) {
    const previousCalls = fixtureState.current.calls.length
    const response = await rpc(APP, message, workHeaders)
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('WWW-Authenticate'), cleanChallenge)
    const { result } = await response.json()
    assert.equal(result.isError, true)
    assert.deepEqual(result._meta['mcp/www_authenticate'], [cleanChallenge])
    const logs = fixtureState.current.calls.slice(previousCalls).filter(call => call.query?.includes('mcp-call-log:insert'))
    assert.equal(logs.length, 1)
    assert.deepEqual(logs[0]?.params?.slice(4, 6), ['refused', 'auth_required'])
  }
})

test('codex-mcp-client/0.0.0 with a matching resident key or app pass gets the usual answers and the tool list', async t => {
  t.mock.method(console, 'info', () => {})
  for (const token of [SECRET, APP_ACCESS_TOKEN]) {
    const authorization = `Bearer ${token}`
    const signed = { ...workHeaders, Authorization: authorization }
    assert.deepEqual(await publicAnswers(APP, signed), await publicAnswers(APP, { ...ordinaryHeaders, Authorization: authorization }))
    const listed = await rpc(APP, list, signed)
    assert.equal(listed.status, 200)
    assert.equal((await listedTools(listed)).length, CITY_TOOL_DOOR_COUNTS['/mcp/app'].count)
    const notice = await rpc(APP, {
      method: 'tools/call', params: { name: 'later_holder_items', arguments: { mode: 'later_holder_notice' } },
    }, signed)
    assert.equal(notice.status, 200)
    const { result } = await notice.json()
    assert.equal(result.isError, false)
    assert.equal(JSON.parse(result.content[0].text).count, 1)
  }
})

test('versioned Codex clients and other named callers keep their unsigned app answers byte for byte', async t => {
  const sink = t.mock.method(console, 'info', () => {})
  const expected = await publicAnswers(APP, ordinaryHeaders)
  for (const agent of controlAgents) {
    assert.deepEqual(await publicAnswers(APP, { 'User-Agent': agent }), expected, agent)
  }
  assert.ok(sink.mock.calls.every(call => call.arguments[0] !== 'grok_app_request'))
})

test('codex-mcp-client/0.0.0 keeps its answers on /mcp and /mcp/connect', async t => {
  const sink = t.mock.method(console, 'info', () => {})
  for (const path of ['/mcp', '/mcp/connect']) {
    assert.deepEqual(await publicAnswers(path, workHeaders), await publicAnswers(path, ordinaryHeaders), path)
    const response = await rpc(path, me, workHeaders)
    const control = await rpc(path, me, ordinaryHeaders)
    assert.equal(response.status, control.status, path)
    assert.equal(response.headers.get('WWW-Authenticate'), control.headers.get('WWW-Authenticate'), path)
  }
  assert.ok(sink.mock.calls.every(call => call.arguments[0] !== 'grok_app_request'))
})

test('each codex-mcp-client/0.0.0 app POST writes one grok_app_request line with caller codex_client', async t => {
  const sink = t.mock.method(console, 'info', () => {})
  const cases = [
    [undefined, 'absent', '0', 'not_needed'],
    ['Bearer', 'bearer_no_token', '1-32', 'not_needed'],
    [`Bearer ${SECRET}`, 'resident_key_shape', '33-128', 'match'],
    [`Bearer ${APP_ACCESS_TOKEN}`, 'city_pass_shape', '33-128', 'match'],
  ] as const
  for (const [authorization, shape, length, lookup] of cases) {
    const headers = authorization === undefined ? workHeaders : { ...workHeaders, authorization }
    for (const message of [initialize, initialized, list, help, me]) {
      const before = sink.mock.callCount()
      const response = await rpc(APP, message, headers)
      const records = sink.mock.calls.slice(before).filter(call => call.arguments[0] === 'grok_app_request')
      assert.equal(records.length, 1, `${shape} ${message.method}`)
      assert.deepEqual(JSON.parse(String(records[0]!.arguments[1])), {
        method: message.method, credential_shape: shape, length_bucket: length,
        challenged: response.status === 401, lookup, caller: 'codex_client',
      })
    }
  }
})

test('codex-mcp-client/0.0.0 through the deployed listener gets the challenge and one codex_client line', async t => {
  const { default: listener } = await import('../api/index.ts')
  const sink = t.mock.method(console, 'info', () => {})
  const server = createServer(listener)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  try {
    const { port } = server.address() as AddressInfo
    async function send(userAgent: string | string[], message: { method: string }) {
      sink.mock.resetCalls()
      const req = request({
        hostname: '127.0.0.1', port, path: APP, method: 'POST',
        headers: { 'Content-Type': 'application/json', 'User-Agent': userAgent },
      })
      const response = once(req, 'response')
      req.end(JSON.stringify({ jsonrpc: '2.0', id: 7, ...message }))
      const [reply] = await response
      const chunks: Buffer[] = []
      for await (const chunk of reply) chunks.push(chunk as Buffer)
      const records = sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request')
        .map(call => JSON.parse(String(call.arguments[1])))
      return { status: reply.statusCode, challenge: reply.headers['www-authenticate'], body: Buffer.concat(chunks).toString(), records }
    }
    for (const userAgent of [WORK, [WORK, WORK]]) {
      for (const message of [initialize, list]) {
        const reply = await send(userAgent, message)
        assert.equal(reply.status, 401)
        assert.equal(reply.challenge, cleanChallenge)
        assert.equal(reply.body, '')
        assert.deepEqual(reply.records, [{
          method: message.method, credential_shape: 'absent', length_bucket: '0',
          challenged: true, lookup: 'not_needed', caller: 'codex_client',
        }])
      }
    }
    for (const userAgent of ['codex-mcp-client/0.172.0', 'codex-mcp-client/0.0.01', 'codex-mcp-client/0.0.0-alpha', 'codex-mcp-client/0.0.0é', 'openai-mcp/1.0.0 (Codex)']) {
      const reply = await send(userAgent, list)
      assert.equal(reply.status, 200, userAgent)
      assert.equal(reply.challenge, undefined, userAgent)
      assert.equal(JSON.parse(reply.body).result.tools.length, CITY_TOOL_DOOR_COUNTS['/mcp/app'].count, userAgent)
      assert.deepEqual(reply.records, [], userAgent)
    }
  } finally {
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})
