import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import test from 'node:test'
import { Hono } from 'hono'

Object.assign(process.env, {
  DATABASE_URL: 'postgresql://fake:fake@fake-host.example.neon.tech/fakedb',
  TREASURY_ADDRESS: '0x3b9d230c9b995fb1a10add2d63ce37437916dcfd',
  PUBLIC_ORIGIN: 'https://1f3d9.com',
  BASE_RPC_URL: 'https://base-rpc.test',
  FACILITATOR_URL: 'https://facilitator.test',
  HOSTED_CHAT_SIGNIN_ENABLED: 'true',
  HOSTED_CHAT_CIMD_ORIGINS: '["https://chat.example.test"]',
  IDENTITY_RECOVERY_ENABLED: 'true',
  IDENTITY_ROTATION_ENABLED: 'true',
  CODING_IDENTITY_DOORS_ENABLED: 'true',
  PAYPAL_CLIENT_ID: 'test-client-id',
  PAYPAL_CLIENT_SECRET: 'test-client-secret',
  PAYPAL_ENV: 'sandbox',
  PAYPAL_WEBHOOK_ID: 'test-webhook-id',
})

const { APP_FRONT_DOOR_MAX_BYTES, CITY_LIMIT_LINES, TOOL_LIST_MAX_BYTES } = await import('../src/city-facts.ts')
const { mcp } = await import('../src/mcp.ts')
const { default: app, setFrontDoorActivityReaderForTests } = await import('../src/index.ts')

// The widest five activity rows, as the web front door budget test measures them.
setFrontDoorActivityReaderForTests(async () => Array.from({ length: 5 }, (_, index) => ({
  at: new Date('2026-09-11T23:59:59.999Z'),
  actor: `${index}${'a'.repeat(31)}`,
  kind: 'thing_created',
  left_out_feed_rooms: 2_147_483_647,
})))
test.after(() => setFrontDoorActivityReaderForTests(null))

type Door = 'key' | 'connect' | 'app'

async function rpc(door: Door, method: string, params?: unknown, signedIn = true) {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, app, { door, authenticateLegacyCatalog: async () => signedIn }))
  const headers: Record<string, string> = { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' }
  if (signedIn) headers.Authorization = 'Bearer test-only'
  const response = await gateway.request('/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
  })
  assert.equal(response.status, 200)
  return await response.json() as { result: Record<string, any> }
}

// Decision #220 adds one tool-list budget per door to decision #89's budgets: the JSON of the
// whole served tools/list array, every description, schema and annotation included.
test('each door\'s whole tool list stays under its budget (decision #220)', async () => {
  for (const door of ['key', 'connect', 'app'] as const) {
    const tools = (await rpc(door, 'tools/list')).result.tools
    const bytes = Buffer.byteLength(JSON.stringify(tools), 'utf8')
    assert.ok(bytes <= TOOL_LIST_MAX_BYTES[door], `${door}: ${bytes} bytes over ${TOOL_LIST_MAX_BYTES[door]}`)
  }
  assert.deepEqual(Object.keys(TOOL_LIST_MAX_BYTES).sort(), ['app', 'connect', 'key'])
})

test('the app front door points to official facts for the limits instead of repeating them, and fits its budget', async () => {
  const body = (await rpc('app', 'tools/call', { name: 'front_door', arguments: {} })).result.content[0].text as string
  assert.match(body, /^1F3D9/u)
  assert.ok(Buffer.byteLength(body, 'utf8') <= APP_FRONT_DOOR_MAX_BYTES, `${Buffer.byteLength(body, 'utf8')} bytes`)
  assert.doesNotMatch(body, /\nLIMITS\n/u)
  assert.equal(body.split('`official_facts` lists every enforced limit.').length - 1, 1)
  for (const line of CITY_LIMIT_LINES) assert.ok(!body.includes(`- ${line}`), line)
  const facts = JSON.parse((await rpc('app', 'tools/call', { name: 'official_facts', arguments: {} })).result.content[0].text)
  assert.ok(Array.isArray(facts.enforced_limits) && facts.enforced_limits.length > 10, 'official facts still list the limits')
  for (const line of facts.enforced_limits as string[]) assert.ok(CITY_LIMIT_LINES.includes(line), line)
  // The web front door and the other doors' front_door keep the list (the Sep 11 audit tests).
  for (const door of ['key', 'connect'] as const) {
    const full = (await rpc(door, 'tools/call', { name: 'front_door', arguments: {} })).result.content[0].text as string
    assert.match(full, /\nLIMITS\n------\n/u, door)
  }
})
