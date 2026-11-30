import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { APP_ACCESS_TOKEN, installFakeEnvironment, SECRET } from './helpers/routes-fixtures/environment.ts'
import { installFakeFetch } from './helpers/routes-fixtures/fake-fetch.ts'
import { fixtureState, initialState } from './helpers/routes-fixtures/state.ts'

installFakeEnvironment()
installFakeFetch()
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
process.env.HOSTED_CHAT_CIMD_ORIGINS = '["https://chat.example.test"]'
const { default: app } = await import('../src/index.ts')
// For cross-revision proof, point this at a checkout of the PR base with dependencies installed.
// Without a base checkout, compare with named Grok or an ordinary caller on this checkout.
const base = process.env.GROK_PARITY_BASE
const reference: typeof app = base
  ? (await import(pathToFileURL(resolve(base, 'src/index.ts')).href)).default
  : app
const grok = 'grok-connectors-manager/0.1.0'
const codexWork = 'codex-mcp-client/0.0.0'
const checkedAgents = [grok, undefined, '', '   ', codexWork] as const
const callerOf = (agent: string | undefined) => agent === grok ? 'grok_agent'
  : agent === codexWork ? 'codex_client' : 'no_agent'
const methods = [
  { method: 'initialize' }, { method: 'notifications/initialized' }, { method: 'tools/list' },
  { method: 'tools/call', params: { name: 'help', arguments: {} } },
  { method: 'tools/call', params: { name: 'me', arguments: {} } },
]
const credentials = {
  absent: undefined, junk: 'Bearer junk', key: `Bearer ${SECRET}`, pass: `Bearer ${APP_ACCESS_TOKEN}`,
}
const callers = [
  'openai-mcp/1.0.0', 'openai-mcp/1.0.0 (Codex)', 'Claude-User', 'Python-urllib/3.12',
  'codex-mcp-client/0.172.0', 'OpenAuth', 'generic-agent/1', '\u00a0', ',', ...checkedAgents,
]

async function answer(server: typeof app, path: string, agent: string | undefined, header: string | undefined, message: typeof methods[number]) {
  fixtureState.current = initialState()
  const response = await server.request(path, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(agent === undefined ? {} : { 'user-agent': agent }),
      ...(header === undefined ? {} : { authorization: header }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 7, ...message }),
  })
  return { status: response.status, headers: [...response.headers], body: Buffer.from(await response.arrayBuffer()) }
}

for (const agent of checkedAgents) {
  for (const message of methods.filter(message => message.params?.name !== 'me')) {
    test(`a stalled lookup for User-Agent ${JSON.stringify(agent)} returns the ordinary ${message.method} answer after two seconds`, async t => {
      const sink = t.mock.method(console, 'info', () => {})
      t.mock.timers.enable({ apis: ['setTimeout'] })
      const stalled = Promise.withResolvers<Response>()
      const fetch = globalThis.fetch
      let reads = 0
      t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        const query = typeof init?.body === 'string' ? JSON.parse(init.body)?.query : ''
        if (/^\s*SELECT[\s\S]+WHERE secret_hash =/iu.test(query)) {
          reads++
          return stalled.promise
        }
        return fetch(input, init)
      })

      async function timedReply(server: typeof app, userAgent: string | undefined) {
        sink.mock.resetCalls()
        const pending = answer(server, '/mcp/app', userAgent, credentials.key, message)
        await nextTurn()
        t.mock.timers.tick(1_999)
        await nextTurn()
        assert.equal(sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request').length, 0)
        t.mock.timers.tick(1)
        await nextTurn()
        const actual = await Promise.race([pending, Promise.resolve('still pending')])
        assert.notEqual(actual, 'still pending', 'the request must finish at the two-second deadline')
        return actual
      }
      const control = await timedReply(reference, grok)
      const actual = await timedReply(app, agent)
      assert.deepEqual(actual, control)

      stalled.reject(new Error('late private lookup error'))
      await nextTurn()
      assert.equal(reads, 2)
      const records = sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request')
      assert.equal(records.length, 1)
      assert.deepEqual(JSON.parse(String(records[0]!.arguments[1])), {
        method: message.method, credential_shape: 'resident_key_shape', length_bucket: '33-128',
        challenged: false, lookup: 'timeout', caller: callerOf(agent),
      })
    })
  }
}

test('app, connect and key doors preserve status, headers and body bytes across the caller matrix', async t => {
  const headEngine = await import('../src/engine.ts')
  const baseEngine: typeof headEngine = base
    ? await import(pathToFileURL(resolve(base, 'src/engine.ts')).href)
    : headEngine
  for (const engine of new Set([headEngine, baseEngine])) {
    engine.setEngineTransactionRunnerForTests(async (db, work) => work(db, false))
    t.after(() => engine.setEngineTransactionRunnerForTests(null))
  }
  const sink = t.mock.method(console, 'info', () => {})
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 28, 12) })
  const uuid = t.mock.method(crypto, 'randomUUID', () => '12345678-1234-4321-8123-123456789abc')
  syncBuiltinESMExports()
  t.after(() => {
    uuid.mock.restore()
    syncBuiltinESMExports()
  })
  let comparisons = 0
  async function compare(path: string, agent: string | undefined, kind: keyof typeof credentials) {
    const checked = path === '/mcp/app' && checkedAgents.some(checkedAgent => checkedAgent === agent)
    const controlAgent = checked ? grok : base ? agent : 'control/1'
    const records = () => sink.mock.calls.filter(call => call.arguments[0] === 'grok_app_request')
      .map(call => JSON.parse(String(call.arguments[1])))
    for (const message of methods) {
      sink.mock.resetCalls()
      const control = await answer(reference, path, controlAgent, credentials[kind], message)
      const controlRecords = records()
      sink.mock.resetCalls()
      const actual = await answer(app, path, agent, credentials[kind], message)
      const label = [path, JSON.stringify(agent) ?? 'absent', kind, message.params?.name ?? message.method].join(' ')
      assert.equal(controlRecords.length, checked ? 1 : 0, label)
      assert.deepEqual(records(), controlRecords.map(fields => ({
        ...fields, caller: callerOf(agent),
      })), label)
      assert.equal(actual.status, control.status, label)
      assert.deepEqual(actual.headers, control.headers, label)
      assert.ok(actual.body.equals(control.body), label)
      if (path === '/mcp/app' && (kind === 'key' || kind === 'pass') && message.params?.name === 'me') {
        assert.equal(JSON.parse(actual.body.toString()).result.isError, false, label)
      }
      comparisons++
    }
  }

  for (const path of ['/mcp/app', '/mcp/connect', '/mcp']) {
    for (const agent of callers) {
      for (const kind of ['absent', 'junk', 'key', 'pass'] as const) {
        await compare(path, agent, kind)
      }
    }
  }
  assert.equal(comparisons, 840)

  // Fail only the added passive SELECT. The existing resident route can still authenticate.
  const fetch = globalThis.fetch
  let failures = 0
  t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    const query = typeof init?.body === 'string' ? JSON.parse(init.body)?.query : ''
    if (/^\s*SELECT[\s\S]+(?:WHERE secret_hash =|FROM oauth_tokens token)/iu.test(query)) {
      failures++
      throw new Error('passive lookup offline')
    }
    return fetch(input, init)
  })
  for (const agent of checkedAgents) {
    for (const kind of ['key', 'pass'] as const) await compare('/mcp/app', agent, kind)
  }
  assert.equal(failures, 100)
  assert.equal(comparisons, 890)
})
