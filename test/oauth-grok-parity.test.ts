import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import { syncBuiltinESMExports } from 'node:module'
import { resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import test from 'node:test'
import { Hono } from 'hono'
import { mountOAuthRoutes } from '../src/oauth.ts'
import { authorizationUrl, environment, exchangeCode, ORIGIN } from './oauth-flow-tests/fixture.ts'
import { EXISTING_KEY, MemoryOAuthStore } from './oauth-flow-tests/memory-oauth-store.ts'

const grokReturn = 'https://grok.com/connectors-oauth-exchange-code/'
const cursorId = 'https://cursor.com/oauth/mcp-client.json'
const grokId = 'https://grok.com/oauth/mcp-client.json'
const clients = [
  { name: 'ChatGPT', id: 'https://chatgpt.com/oauth/client.json', callback: 'https://chatgpt.com/connector/oauth/test' },
  { name: 'Claude', id: 'https://claude.ai/oauth/client.json', callback: 'https://claude.ai/api/mcp/auth_callback' },
  { name: 'Claude Code', id: 'https://claude.ai/oauth/claude-code-client-metadata', callback: 'http://localhost:54928/callback' },
  { name: 'Gemini', id: '', callback: 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-4815162342c0ffee15deadbe' },
  { name: 'Grok registration', id: '', callback: grokReturn },
  { name: 'Grok Cursor', id: cursorId, callback: grokReturn },
]

async function answers(mount: typeof mountOAuthRoutes, { name, id, callback }: typeof clients[number]) {
  const app = new Hono()
  const memory = new MemoryOAuthStore()
  const limits: [string, number][] = []
  const responses: Record<string, { status: number, headers: [string, string][], body: Buffer }> = {}
  mount(app, {
    environment: {
      ...environment, HOSTED_CHAT_CIMD_ORIGINS: '["https://chatgpt.com","https://claude.ai","https://cursor.com"]',
      GEMINI_DCR_SIGNING_KEY: '12'.repeat(32),
    },
    store: { ...memory.api, consumeOAuthRateLimit: async input => {
      limits.push([input.attemptKind, input.maximum])
      return memory.api.consumeOAuthRateLimit(input)
    } },
    fetcher: async input => {
      assert.equal(input, id)
      return Response.json({
        client_id: id, client_name: name,
        redirect_uris: name === 'Claude Code' ? ['http://localhost/callback', 'http://127.0.0.1/callback'] : [callback],
        token_endpoint_auth_method: name === 'ChatGPT' ? 'private_key_jwt' : 'none',
        ...(name === 'ChatGPT' ? { token_endpoint_auth_methods_supported: ['private_key_jwt', 'none'] } : {}),
      })
    },
    diagnostics: () => {},
  })
  async function capture(label: string, response: Response, expected: number) {
    assert.equal(response.status, expected, name + ' ' + label)
    responses[label] = { status: response.status, headers: [...response.headers], body: Buffer.from(await response.clone().arrayBuffer()) }
    return response
  }
  const registration = await capture('register', await app.request('/oauth/register', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ redirect_uris: [callback] }),
  }), id && callback !== grokReturn ? 400 : 201)
  const client_id = id || (await registration.json()).client_id
  const resource = ORIGIN + (callback === grokReturn ? '/mcp/app' : '/mcp/connect')
  const request = { client_id, resource, redirect_uri: callback }
  await capture('invalid request', await app.request(authorizationUrl({ ...request, code_challenge_method: 'plain' })), 400)
  const consent = await capture('consent', await app.request(authorizationUrl(request)), 200)
  const csrf = (await consent.text()).match(/name="csrf" value="([^"]+)"/u)![1]!
  const linked = await capture('approve', await app.request('/oauth/authorize', {
    method: 'POST', headers: { origin: ORIGIN, cookie: consent.headers.get('set-cookie')!.split(';')[0]! },
    body: new URLSearchParams({ action: 'link', csrf, resident_key: EXISTING_KEY }),
  }), name === 'Gemini' ? 200 : 303)
  const destination = linked.headers.get('location') ?? (await linked.text()).match(/href="([^"]+)">Return to Gemini/u)![1]!
  const code = new URL(destination).searchParams.get('code')!
  await capture('wrong verifier', await exchangeCode(app, code, { ...request, code_verifier: 'x'.repeat(43) }), 400)
  const pair = await capture('exchange', await exchangeCode(app, code, request), 200)
  const renew = (refresh_token: string) => app.request('/oauth/token', {
    method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id, resource, refresh_token }),
  })
  await capture('unknown refresh', await renew('unknown'), 400)
  await capture('refresh', await renew((await pair.json()).refresh_token), 200)
  return { responses, limits }
}

test('sign-in answers and rate limits match across revisions and the two pinned Grok documents', async t => {
  const before = process.env.GROK_OAUTH_PARITY_BASE
  const reference: typeof mountOAuthRoutes = before
    ? (await import(pathToFileURL(resolve(before, 'src/oauth.ts')).href)).mountOAuthRoutes
    : mountOAuthRoutes
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 10, 28, 12) })
  let sequence = 0
  const bytes = t.mock.method(crypto, 'randomBytes', (size: number) => Buffer.alloc(size, ++sequence))
  const uuid = t.mock.method(crypto, 'randomUUID', () => '12345678-1234-4321-8123-123456789abc')
  syncBuiltinESMExports()
  t.after(() => {
    bytes.mock.restore()
    uuid.mock.restore()
    syncBuiltinESMExports()
  })
  for (const client of clients) {
    sequence = 0
    const expected = await answers(reference, client)
    if (before) {
      sequence = 0
      assert.deepEqual(await answers(mountOAuthRoutes, client), expected, client.name)
    }
    if (client.id === cursorId) {
      sequence = 0
      assert.deepEqual(await answers(mountOAuthRoutes, { ...client, id: grokId }), expected, 'official Grok document')
    }
  }

  const unknownPage = async (routes: typeof mountOAuthRoutes, patch: Record<string, string>) => {
    const app = new Hono()
    routes(app, { environment, store: new MemoryOAuthStore().api, diagnostics: () => {},
      fetcher: async () => { throw new Error('unexpected document read') },
    })
    sequence = 0
    const response = await app.request(authorizationUrl({
      client_id: grokId, redirect_uri: grokReturn, resource: ORIGIN + '/mcp/app', ...patch,
    }))
    assert.equal(response.status, 400)
    return { headers: [...response.headers], body: Buffer.from(await response.arrayBuffer()) }
  }
  const refused = await unknownPage(reference, { client_id: 'unknown-client' })
  for (const patch of [
    { client_id: grokId + '?other' }, { redirect_uri: 'https://console.x.ai/connectors-oauth-exchange-code/' },
    { resource: ORIGIN + '/mcp/connect' },
  ] as Record<string, string>[]) {
    assert.deepEqual(await unknownPage(mountOAuthRoutes, patch), refused)
  }
})
