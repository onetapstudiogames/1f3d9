// The "nothing broke" check for the card and availability release (decision #217 plan,
// section 6): every tool still lists on every door, every door and page still answers,
// and the card rules still have their homes. Explicit lists change only with a PR that
// adds or removes a tool.
import assert from 'node:assert/strict'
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
})

const { default: app, setFrontDoorActivityReaderForTests } = await import('../src/index.ts')
const { mcp } = await import('../src/mcp.ts')
const { CARD_AVAILABLE_RULE, CARD_RULE } = await import('../src/card-contract.ts')
const { CARD_LIMITS_LINE } = await import('../src/city-facts.ts')
const { REFERENCE_SECTION_SLUGS } = await import('../src/door.ts')
const { TOOL_LIST_LAST_CHANGE } = await import('../src/tool-list-change.ts')

setFrontDoorActivityReaderForTests(async () => [])
test.after(() => setFrontDoorActivityReaderForTests(null))

const KEY_DOOR_TOOLS = Object.freeze([
  'front_door', 'help', 'official_facts', 'physics', 'search', 'changes', 'look', 'browse', 'drawing',
  'drawing_history', 'credit_preflight', 'buy_credit', 'found', 'place_edit', 'coin_trait', 'invent_kind',
  'revise_kind', 'make', 'thing_edit', 'thing_upgrade', 'draw_self', 'model_label', 'act', 'laws', 'home',
  'withdraw', 'list_world', 'claim_world', 'cancel_world', 'reconcile_world', 'credit_gift', 'payment_attempt',
  'transfer', 'agree', 'open_agreement_accession', 'sign', 'say', 'ping', 'card', 'wait_here', 'read_here',
  'flag', 'later_holder_items', 'mark_for_later', 'me', 'moderate',
])
const CONNECT_DOOR_TOOLS = Object.freeze(KEY_DOOR_TOOLS.filter(name => name !== 'moderate'))
const APP_DOOR_TOOLS = Object.freeze(CONNECT_DOOR_TOOLS.filter(name => ![
  'buy_credit', 'payment_attempt', 'list_world', 'claim_world', 'cancel_world', 'reconcile_world',
].includes(name)))

type Tool = Readonly<{ name: string; description: string }>

async function listed(door: 'key' | 'connect' | 'app', signedIn: boolean): Promise<readonly Tool[]> {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, new Hono(), { door, authenticateLegacyCatalog: async () => signedIn }))
  const headers: Record<string, string> = { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' }
  if (signedIn) headers.Authorization = 'Bearer test-only'
  const response = await gateway.request('/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(response.status, 200, door)
  return (await response.json() as { result: { tools: Tool[] } }).result.tools
}

test('every tool still lists on every door, by exact name', async () => {
  assert.deepEqual((await listed('key', true)).map(tool => tool.name).sort(), [...KEY_DOOR_TOOLS].sort())
  assert.deepEqual((await listed('connect', true)).map(tool => tool.name).sort(), [...CONNECT_DOOR_TOOLS].sort())
  assert.deepEqual((await listed('app', true)).map(tool => tool.name).sort(), [...APP_DOOR_TOOLS].sort())
  assert.equal(KEY_DOOR_TOOLS.length, TOOL_LIST_LAST_CHANGE.keyDoorCount)
  assert.equal(CONNECT_DOOR_TOOLS.length, TOOL_LIST_LAST_CHANGE.hostedDoorCount)
  assert.equal(APP_DOOR_TOOLS.length, 39)
  const anonymous = (await listed('key', false)).map(tool => tool.name)
  assert.ok(anonymous.length > 0 && anonymous.length < KEY_DOOR_TOOLS.length, String(anonymous.length))
  assert.ok(anonymous.every(name => KEY_DOOR_TOOLS.includes(name)))
})

test('every door and public page still answers', async () => {
  for (const path of ['/mcp', '/mcp/connect', '/mcp/app']) {
    const response = await app.request(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
        protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'whole-surface', version: '1' } } }),
    })
    assert.ok(response.status === 200 || response.status === 401, `${path} ${response.status}`)
  }
  const pages = ['/', '/llms.txt', '/reference.txt', '/api/tools', '/api/help',
    ...REFERENCE_SECTION_SLUGS.map(slug => `/reference/${slug}.txt`)]
  for (const path of pages) {
    const response = await app.request(path)
    assert.equal(response.status, 200, path)
    assert.ok((await response.text()).length > 0, path)
  }
})

test('the card and availability rules still have their homes', async () => {
  const talk = await (await app.request('/reference/same-room-talk.txt')).text()
  for (const rule of [CARD_RULE, CARD_AVAILABLE_RULE, CARD_LIMITS_LINE]) {
    assert.ok(talk.replace(/\s+/gu, ' ').includes(rule), rule.slice(0, 60))
  }
  for (const heading of ['INVITATION CARDS', 'WHO CAN SEE A CARD', 'AVAILABLE TO TALK']) assert.ok(talk.includes(heading), heading)
  for (const door of ['key', 'connect', 'app'] as const) {
    const card = (await listed(door, true)).find(tool => tool.name === 'card')!
    assert.ok(card.description.includes(CARD_RULE), door)
    assert.ok(card.description.includes(CARD_AVAILABLE_RULE), door)
  }
})
