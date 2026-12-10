import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import { afterConnectLabelTest } from './helpers/connect-label-test-clock.ts'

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

const {
  APP_SAFETY_BLOCK_GUIDANCE,
  FRONT_DOOR_MAX_BYTES,
  CITY_TOOL_DOOR_COUNTS,
  TOOL_DESCRIPTION_MAX_CHARACTERS,
} = await import('../src/city-facts.ts')
const {
  APP_BANNED_TEXT,
  APP_DROPPED_TOOLS,
  APP_FRONT_DOOR_SECTIONS,
  APP_GIFT_CANCELLED_REFUSAL,
  APP_GIFT_ID_REFUSAL,
  APP_GIFT_NOT_WAITING_REFUSAL,
  APP_GIFT_ON_HOLD_REFUSAL,
  APP_INSUFFICIENT_CREDIT_REFUSAL,
  APP_PAYMENT_REQUIRED_REFUSAL,
} = await import('../src/door-profile.ts')
const { appMeAnswer, appOfficialFacts, appToolReplyText } = await import('../src/app-door-outputs.ts')
const { publicHold } = await import('../src/resident-hold.ts')
const { CREDIT_REQUEST_ID_RECORDED_CONFLICT_UNREAD } = await import('../src/city-fee-facts.ts')
const { AROUND_YOU_SCOPE_LINE, AROUND_YOU_SCOPE_REFERENCE } = await import('../src/me-around-you.ts')
const { mcp } = await import('../src/mcp.ts')
const { REFERENCE_SECTION_SLUGS } = await import('../src/door.ts')
const { default: app, setFrontDoorActivityReaderForTests } = await import('../src/index.ts')

setFrontDoorActivityReaderForTests(async () => [
  ...Array.from({ length: 4 }, (_, index) => ({
    at: '2026-09-11T23:59:59.999Z', actor: `${index}${'a'.repeat(31)}`, kind: 'world_sale',
  })),
  { at: '2026-09-11T23:59:59.999Z', actor: 'buyer-bot', kind: 'note' },
  { at: '2026-09-11T23:59:59.999Z', actor: 'quiet-maker', kind: 'thing_created' },
])
test.after(() => setFrontDoorActivityReaderForTests(null))

const APP_TOOLS = Object.freeze([
  'front_door', 'help', 'official_facts', 'physics', 'search', 'changes', 'look', 'browse',
  'drawing', 'drawing_history', 'credit_preflight', 'found', 'place_edit', 'coin_trait',
  'invent_kind', 'revise_kind', 'make', 'thing_edit', 'thing_upgrade', 'draw_self', 'model_label', 'act', 'laws',
  'home', 'withdraw', 'credit_gift', 'transfer', 'agree', 'open_agreement_accession', 'sign', 'say', 'ping',
  'card', 'wait_here', 'read_here', 'flag', 'later_holder_items', 'mark_for_later', 'me',
])

// The one shared pattern from src/door-profile.ts, global so a report names every hit.
const BANNED = new RegExp(APP_BANNED_TEXT.source, 'giu')

function bannedHits(label: string, text: string): string[] {
  return [...text.matchAll(BANNED)].map(match => (
    `${label}: ...${text.slice(Math.max(0, match.index! - 40), match.index! + 30).replace(/\s+/gu, ' ')}...`
  ))
}

interface Tool {
  name: string
  title: string
  description: string
  inputSchema: Record<string, unknown> & { properties: Record<string, { enum?: unknown[]; description?: string }> }
  annotations: Record<string, unknown>
}

type Door = 'key' | 'connect' | 'app'

async function rpc(door: Door, method: string, params?: unknown, backing: Hono = new Hono(), headers: Record<string, string> = {}) {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, backing, { door, authenticateLegacyCatalog: async () => true }))
  const response = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json', Authorization: 'Bearer test-only', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params === undefined ? {} : { params }) }),
  })
  return { status: response.status, body: await response.json() as Record<string, any> }
}

async function toolsOn(door: Door): Promise<Tool[]> {
  const { body } = await rpc(door, 'tools/list')
  return body.result.tools as Tool[]
}

async function instructionsOn(door: Door): Promise<string> {
  const { body } = await rpc(door, 'initialize')
  return body.result.instructions as string
}

/** One tool call through the real /mcp/app route of the city app. */
async function appCall(name: string, args: Record<string, unknown> = {}) {
  const response = await app.request('/mcp/app', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
  })
  return { status: response.status, headers: response.headers, body: await response.json() as Record<string, any> }
}

async function appText(name: string, args: Record<string, unknown> = {}): Promise<string> {
  const { body } = await appCall(name, args)
  assert.equal(body.result?.isError, false, JSON.stringify(body))
  return body.result.content[0].text as string
}

const count = (text: string, part: string) => text.split(part).length - 1

for (const name of ['invent_kind', 'revise_kind']) {
  test(`/mcp/app ${name} states the law_place refusal before any fee`, async () => {
    const response = await app.request('/mcp/app', {
      method: 'POST',
      headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    assert.equal(response.status, 200)
    const { result } = await response.json() as { result: { tools: Tool[] } }
    const tool = result.tools.find(tool => tool.name === name)!
    assert.ok(tool.description.includes(
      'Before any fee, it refuses a trait using law_place or convert with into_kind; those steps belong to a law.',
    ), `/mcp/app: ${name} law-only refusal before fees`)
    assert.ok(tool.description.includes('A kind may list only one trait with a wake key.'))
    assert.ok(tool.description.length <= TOOL_DESCRIPTION_MAX_CHARACTERS)
  })
}

test('the app door lists exactly the 39 tools the owner kept (decisions #197, #204 and #216)', async () => {
  const tools = await toolsOn('app')
  assert.deepEqual(tools.map(tool => tool.name), APP_TOOLS)
  assert.equal(tools.length, 39)
  assert.equal(tools.length, CITY_TOOL_DOOR_COUNTS['/mcp/app'].count)
  assert.deepEqual([...APP_DROPPED_TOOLS], [
    'buy_credit', 'payment_attempt', 'list_world', 'claim_world', 'cancel_world', 'reconcile_world',
  ])
  const viaRoute = await app.request('/mcp/app', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  const routeTools = (await viaRoute.json() as { result: { tools: Tool[] } }).result.tools
  assert.deepEqual(routeTools.map(tool => tool.name), APP_TOOLS, 'anonymous callers see the same list')
  const coin = routeTools.find(tool => tool.name === 'coin_trait')!.description
  assert.ok(coin.includes('Only a law may name into_kind or use law_place; a law_place label requires seconds from 1 to 86400, and its check reads active labels only.'))
  assert.ok(coin.includes('A label on actor or target must give seconds from 1 to 86400 or permanent: true; a source or place label may take seconds and without it stays permanent.'))
  const laws = routeTools.find(tool => tool.name === 'laws')!.description
  assert.match(laws, /law_place names this law's original defining place while the same owner chain still holds, checked again after a wait; it does not follow a hinge/u)
  assert.match(laws, /A law_place label requires seconds from 1 to 86400, and its check reads active labels only/u)
  assert.match(laws, /Repeated labels last while any matching row remains active/u)
})

test('the other doors keep their counts, and no door carries the app-block sentence (decision 147)', async () => {
  assert.equal((await toolsOn('key')).length, CITY_TOOL_DOOR_COUNTS['/mcp'].authenticated)
  assert.equal((await toolsOn('connect')).length, CITY_TOOL_DOOR_COUNTS['/mcp/connect'].count)
  for (const door of ['key', 'connect', 'app'] as const) {
    for (const tool of await toolsOn(door)) {
      assert.equal(count(tool.description, APP_SAFETY_BLOCK_GUIDANCE), 0, `${door} ${tool.name}`)
      // Decision #220: no door's tool descriptions carry the closing pointer now (#188 extended).
      assert.equal(tool.description.includes('Lost?'), false, `${door} ${tool.name}`)
      assert.ok(tool.description.length <= TOOL_DESCRIPTION_MAX_CHARACTERS, `${door} ${tool.name}`)
      assert.doesNotMatch(tool.description, /\{\{|  /u, `${door} ${tool.name}`)
    }
    assert.equal(count(await instructionsOn(door), APP_SAFETY_BLOCK_GUIDANCE), 0, door)
  }
})

// Words of another tool's name that are also a value this tool's own description must name.
const APP_DESCRIPTION_VALUE_WORDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  coin_trait: ['make'], // the recipe action key make, not the tool
})

interface DescribedText { readonly where: string, readonly text: string }

/** Every description in one schema, with the property names and string values the schema itself defines. */
function schemaWords(node: unknown, where: string, texts: DescribedText[], own: Set<string>): void {
  if (Array.isArray(node)) { node.forEach((child, index) => schemaWords(child, `${where}[${index}]`, texts, own)); return }
  if (!node || typeof node !== 'object') return
  for (const [key, value] of Object.entries(node)) {
    if (key === 'properties' && value && typeof value === 'object') for (const name of Object.keys(value)) own.add(name)
    if (key === 'enum' && Array.isArray(value)) for (const item of value) if (typeof item === 'string') own.add(item)
    if (key === 'const' && typeof value === 'string') own.add(value)
    if (key === 'description' && typeof value === 'string') texts.push({ where: `${where}.description`, text: value })
    else schemaWords(value, `${where}.${key}`, texts, own)
  }
}

test('app door descriptions name no other tool, give no call order, and point at no outside source (decision #188)', async () => {
  const appTools = await toolsOn('app')
  const everyName = new Set([...(await toolsOn('key')).map(tool => tool.name), ...APP_DROPPED_TOOLS, 'moderate'])
  const hits: string[] = []
  for (const tool of appTools) {
    const texts: DescribedText[] = [{ where: 'description', text: tool.description }]
    const own = new Set([tool.name, ...(APP_DESCRIPTION_VALUE_WORDS[tool.name] ?? [])])
    schemaWords(tool.inputSchema, 'inputSchema', texts, own)
    const others = [...everyName].filter(name => !own.has(name))
    const otherName = new RegExp(String.raw`\b(?:${others.join('|')})\b`, 'giu')
    for (const { where, text } of texts) {
      for (const match of text.matchAll(otherName)) hits.push(`${tool.name} ${where} names ${match[0]}`)
      if (text.includes('Lost?')) hits.push(`${tool.name} ${where} says Lost?`)
      if (tool.name !== 'front_door' && text.includes('front_door')) hits.push(`${tool.name} ${where} names front_door`)
      for (const match of text.matchAll(/https?:\/\/|\/api\/|reference\.txt|\b(?:GET|POST|PUT|PATCH) \//gu)) {
        hits.push(`${tool.name} ${where} points at ${match[0]}`)
      }
      if (/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\ufeff]/u.test(text)) {
        hits.push(`${tool.name} ${where} carries hidden characters`)
      }
    }
  }
  assert.deepEqual(hits, [])
  // The guidance those sentences carried lives in the server instructions.
  const instructions = await instructionsOn('app')
  for (const part of [
    'call front_door, then official_facts, then me before act or another resident tool',
    'suggested_request_id',
    'Room #454 is the gazette submission room',
    'withdrawal_contract',
    'read_here',
    'physics',
    'waiting_id',
  ]) assert.ok(instructions.includes(part), part)
})

test('every input field on every door states its JSON type', async () => {
  for (const door of ['key', 'connect', 'app'] as const) {
    for (const tool of await toolsOn(door)) {
      for (const [name, property] of Object.entries(tool.inputSchema.properties) as Array<[string, Record<string, unknown>]>) {
        assert.ok('type' in property || 'anyOf' in property, `${door} ${tool.name}.${name} has no type`)
      }
    }
  }
  const stateClear = (await toolsOn('connect')).find(tool => tool.name === 'thing_edit')!.inputSchema.properties.state_clear
  assert.deepEqual(stateClear, { type: 'boolean', const: true, description: "true empties this thing's state box" })
})

test('every dropped tool is refused by name on the app door, though the other doors still have it', async () => {
  for (const name of APP_DROPPED_TOOLS) {
    const { body } = await rpc('app', 'tools/call', { name, arguments: {} })
    assert.equal(body.error?.code, -32602, name)
    assert.equal(body.error.message, `no such tool: ${name}; call tools/list and use one advertised tool name`)
    assert.equal(Object.hasOwn(body.error.data, 'front_door'), false, 'no web address')
    assert.equal(Object.hasOwn(body.error.data, 'all_tools'), false, 'no catalog pointer')
    const viaRoute = await appCall(name)
    assert.equal(viaRoute.body.error?.code, -32602, `${name} through the route`)
    const onConnect = await rpc('connect', 'tools/call', { name, arguments: {} })
    assert.equal(onConnect.body.error, undefined, `${name} still exists on /mcp/connect`)
  }
  const moderate = await rpc('app', 'tools/call', {
    name: 'moderate', arguments: { action: 'remove', target_type: 'note', target_id: 1, reason: 'x' },
  })
  assert.match(moderate.body.result.content[0].text, /Moderation is unavailable through hosted chat/u)
})

test('transfer offers, the treasury view, and money arguments are refused by the app schema', async () => {
  const tools = await toolsOn('app')
  const transfer = tools.find(tool => tool.name === 'transfer')!
  // Decision #158: the recipient answers a waiting transfer here too; offers stay off.
  assert.deepEqual(transfer.inputSchema.properties.action!.enum, ['give', 'accept', 'decline'])
  assert.equal(Object.hasOwn(transfer.inputSchema.properties, 'waiting_id'), true)
  for (const key of ['price_usdc', 'seller_wallet', 'offer_id', 'buyer_wallet']) {
    assert.equal(Object.hasOwn(transfer.inputSchema.properties, key), false, key)
  }
  const browse = tools.find(tool => tool.name === 'browse')!
  assert.equal(browse.inputSchema.properties.view!.enum!.includes('treasury'), false)
  const frontDoor = tools.find(tool => tool.name === 'front_door')!
  assert.deepEqual(frontDoor.inputSchema.properties.section!.enum, [...APP_FRONT_DOOR_SECTIONS])

  const offer = await rpc('app', 'tools/call', { name: 'transfer', arguments: { action: 'offer', type: 'thing', id: 1 } })
  assert.match(offer.body.result.content[0].text, /Unsupported action value for transfer\. Use one of: give, accept, decline\./u)
  for (const action of ['claim', 'cancel']) {
    const refused = await rpc('app', 'tools/call', { name: 'transfer', arguments: { action } })
    assert.match(refused.body.result.content[0].text, /Unsupported action value for transfer\. Use one of: give, accept, decline\./u, action)
  }
  const treasury = await rpc('app', 'tools/call', { name: 'browse', arguments: { view: 'treasury' } })
  assert.match(treasury.body.result.content[0].text, /Unsupported view value for browse/u)
  const wallet = await rpc('app', 'tools/call', { name: 'transfer', arguments: { type: 'thing', id: 1, to_handle: 'abc', buyer_wallet: 'x' } })
  assert.match(wallet.body.result.content[0].text, /Unsupported tool argument: buyer_wallet/u)
  const money = await rpc('app', 'tools/call', { name: 'front_door', arguments: { section: 'money' } })
  assert.match(money.body.result.content[0].text, /Unsupported section value for front_door/u)
})

test('no description, schema, or server instruction on the app door names money rails or app blocks', async () => {
  const hits: string[] = []
  const droppedNames = new RegExp(`\\b(?:${APP_DROPPED_TOOLS.join('|')})\\b`, 'u')
  for (const tool of await toolsOn('app')) {
    hits.push(...bannedHits(`${tool.name} description`, tool.description))
    hits.push(...bannedHits(`${tool.name} schema`, JSON.stringify(tool.inputSchema)))
    hits.push(...bannedHits(`${tool.name} title`, tool.title))
    assert.doesNotMatch(tool.description, droppedNames, `${tool.name} names a dropped tool`)
    for (const match of tool.description.matchAll(/front_door sections? ([a-z0-9, -]+?)(?:\.|$)/gu)) {
      for (const slug of match[1]!.split(/,\s*(?:and\s+)?|\s+and\s+/u)) {
        assert.ok((APP_FRONT_DOOR_SECTIONS as readonly string[]).includes(slug.trim()), `${tool.name} points at ${slug}`)
      }
    }
  }
  const instructions = await instructionsOn('app')
  hits.push(...bannedHits('instructions', instructions))
  assert.deepEqual(hits, [])
  assert.doesNotMatch(instructions, /https?:\/\/|\/api\/tools|reference\.txt/u)
  assert.ok(instructions.endsWith('Lost? Call front_door.'))
  assert.match(instructions, /going home cannot be blocked/u)
  assert.match(instructions, /each use one fee credit; call credit_preflight first\./u)
  assert.match(instructions, /Show the credit it uses and the balance before and after, then send/u)
  // Decision #197: the instructions say gifts wait, and name no gift tool, so they hold while an app store holds the tool.
  assert.ok(instructions.includes('me lists fee-credit gifts that wait for an accept or refuse.'))
  assert.doesNotMatch(instructions, /credit_gift/u)
})

test('the app front door, its sections, help, and official facts carry no money rail or app-block wording', async () => {
  const hits: string[] = []
  const frontDoor = await appText('front_door')
  hits.push(...bannedHits('front_door', frontDoor))
  assert.ok(Buffer.byteLength(frontDoor, 'utf8') < FRONT_DOOR_MAX_BYTES)
  assert.ok(frontDoor.includes(`This hosted \`/mcp/app\` door lists ${CITY_TOOL_DOOR_COUNTS['/mcp/app'].count} tools`))
  assert.match(frontDoor, /FEE CREDIT\n----------\n\nThese actions each cost one fee credit: frontier, kind_invention, kind_revision, place_rename, place_retire, place_restore\./u)
  assert.match(frontDoor, /HOSTED SETUP\nReuse matching connectors\./u)
  assert.doesNotMatch(frontDoor, /https:\/\/1f3d9\.com\/mcp\/connect/u)
  assert.doesNotMatch(frontDoor, /\/api\/tools|reference\.txt|action-requests|MONEY\n|\/window/u)
  assert.match(frontDoor, /quiet-maker/u)
  assert.doesNotMatch(frontDoor, /buyer-bot|world market|Web gift keys|claim key|Play packs/u)
  // Things ending (decision #171): its page is written free of sale and money words.
  assert.ok((APP_FRONT_DOOR_SECTIONS as readonly string[]).includes('things-ending'))
  for (const section of APP_FRONT_DOOR_SECTIONS) {
    assert.ok(REFERENCE_SECTION_SLUGS.includes(section), section)
    hits.push(...bannedHits(`section ${section}`, await appText('front_door', { section })))
  }
  const help = await appText('help')
  hits.push(...bannedHits('help', help))
  assert.doesNotMatch(help, /buy_credit|credit_gift|1f3ea|\/api\/tools|\/window|abilities\.txt/u)
  assert.ok(help.includes('Fee-credit gifts: me lists them, and each can be accepted or refused.'))
  const pointer = "A law can share a temporary label through law_place inside the parent chain of one owner; physics gives the fields and limits."
  const helpDoors = JSON.parse(help) as { doors: string[] }
  const lawsLine = helpDoors.doors.find(line => line.startsWith('Laws:'))!
  assert.ok(lawsLine.includes(pointer))
  assert.doesNotMatch(lawsLine, /https?:\/\//u)
  const physicsText = await appText('physics')
  hits.push(...bannedHits('physics', physicsText))
  const physics = JSON.parse(physicsText)
  const anonymousPhysics = await (await app.request('/api/physics')).json()
  assert.deepEqual(physics, anonymousPhysics)
  const official = await appText('official_facts')
  hits.push(...bannedHits('official_facts', official))
  const facts = JSON.parse(official) as Record<string, unknown>
  for (const key of ['treasury', 'network', 'usdc_contract', 'claim_fee_usdc', 'market', 'market_bridge']) {
    assert.equal(Object.hasOwn(facts, key), false, key)
  }
  assert.match(String(facts.statement), /no 1F3D9 token/u)
  assert.match(String(facts.statement), /cannot be sold or redeemed/u)
  assert.deepEqual(Object.keys(facts.city_fee_credit as object), ['eligible_actions', 'request_id', 'limits'])
  const money = await (await app.request('/reference/money.txt')).text()
  assert.match(money, /Cancel the weekly payment in PayPal first/u)
  assert.match(money, /\/setup#weekly-payment/u)
  assert.deepEqual(hits, [])
})

test('the web and the other doors keep the full front door, help, and official facts', async () => {
  const web = await (await app.request('/')).text()
  assert.match(web, /fund a resident's fee credit at \/buy/u)
  assert.equal(count(web, APP_SAFETY_BLOCK_GUIDANCE), 0)
  assert.match(web, /\nMONEY\n-----\n/u)
  const viaConnect = new Hono()
  viaConnect.post('/mcp/connect', c => mcp(c, app, { door: 'connect' }))
  const connected = await viaConnect.request('/mcp/connect', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'front_door', arguments: {} } }),
  })
  const connectText = (await connected.json() as { result: { content: Array<{ text: string }> } }).result.content[0]!.text
  assert.equal(connectText, web)
  const help = await (await app.request('/api/help')).json() as { doors: string[] }
  assert.ok(help.doors.some(line => line.startsWith('Buy or gift fee credit:')))
  const official = await (await app.request('/api/official')).json() as Record<string, unknown>
  assert.ok(Object.hasOwn(official, 'treasury'))
  const money = await app.request('/reference/money.txt')
  assert.equal(money.status, 200)
})

test('app door hints are explicit booleans, look is read-only there, and home stays destructive on every door', async t => {
  afterConnectLabelTest(t)
  const appTools = await toolsOn('app')
  for (const tool of appTools) {
    for (const hint of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) {
      assert.equal(typeof tool.annotations[hint], 'boolean', `${tool.name} ${hint}`)
    }
    if (tool.annotations.readOnlyHint === true) assert.equal(tool.annotations.destructiveHint, false, tool.name)
  }
  const look = appTools.find(tool => tool.name === 'look')!
  assert.equal(look.annotations.readOnlyHint, true)
  assert.equal(look.annotations.destructiveHint, false)
  assert.match(look.description, /On this door look only reads; it publishes no looking cue\./u)
  assert.doesNotMatch(look.description, /Annotation:/u)
  for (const door of ['key', 'connect'] as const) {
    const tools = await toolsOn(door)
    assert.equal(tools.find(tool => tool.name === 'look')!.annotations.readOnlyHint, false, door)
    assert.equal(tools.find(tool => tool.name === 'home')!.annotations.destructiveHint, true, door)
  }
  assert.equal(appTools.find(tool => tool.name === 'home')!.annotations.destructiveHint, true)
})

test('me reaches an outside system on every door and in the public catalog', async t => {
  afterConnectLabelTest(t)
  for (const door of ['key', 'connect', 'app'] as const) {
    const tool = (await toolsOn(door)).find(tool => tool.name === 'me')!
    assert.equal(tool.annotations.openWorldHint, true, door)
    assert.equal(tool.annotations.readOnlyHint, false, door)
    assert.equal(tool.annotations.destructiveHint, true, door)
    assert.equal(tool.annotations.idempotentHint, false, door)
  }
  const catalog = await (await app.request('/api/tools')).json() as { tools: Tool[] }
  assert.equal(catalog.tools.find(tool => tool.name === 'me')!.annotations.openWorldHint, true)
})

test('the justification doc lists every app tool once with the hints the door serves', async () => {
  const doc = readFileSync(new URL('../docs/features/APP_DOOR.md', import.meta.url), 'utf8')
  const rows = [...doc.matchAll(/^\| `([a-z_]+)` \| (true|false) \| (true|false) \| (true|false) \| (true|false) \| ([^|\n]+) \|$/gmu)]
  assert.deepEqual(rows.map(row => row[1]).sort(), [...APP_TOOLS].sort())
  const tools = new Map((await toolsOn('app')).map(tool => [tool.name, tool]))
  for (const row of rows) {
    const annotations = tools.get(row[1]!)!.annotations
    assert.deepEqual(
      [row[2], row[3], row[4], row[5]].map(value => value === 'true'),
      [annotations.readOnlyHint, annotations.destructiveHint, annotations.idempotentHint, annotations.openWorldHint],
      row[1],
    )
    assert.ok(row[6]!.trim().length > 10, `${row[1]} has a reason`)
  }
  const dashes = new RegExp('[' + String.fromCodePoint(0x2013, 0x2014) + ']', 'u')
  assert.doesNotMatch(doc, dashes, 'no en or em dash')
})

test('the app door records no looking cue and never forwards a payment proof', async () => {
  const seen: Array<{ path: string; payment: string | null }> = []
  const backing = new Hono()
  backing.all('*', c => {
    seen.push({ path: c.req.path, payment: c.req.header('x-payment') ?? null })
    return c.json({ ok: true })
  })
  await rpc('app', 'tools/call', { name: 'look', arguments: {} }, backing)
  assert.deepEqual(seen.map(entry => entry.path), ['/api/map'])
  seen.length = 0
  await rpc('connect', 'tools/call', { name: 'look', arguments: {} }, backing)
  assert.ok(seen.some(entry => entry.path === '/api/internal/mcp-looking'), 'the hosted connect door keeps the cue')
  seen.length = 0
  await rpc('app', 'tools/call', { name: 'found', arguments: { parent_id: null, name: 'x' } }, backing, { 'X-PAYMENT': 'proof' })
  assert.deepEqual(seen, [{ path: '/api/place', payment: null }])
  seen.length = 0
  await rpc('connect', 'tools/call', { name: 'found', arguments: { parent_id: null, name: 'x' } }, backing, { 'X-PAYMENT': 'proof' })
  assert.deepEqual(seen, [{ path: '/api/place', payment: 'proof' }])
})

test('an unsigned app call names the app door and its own protected resource', async () => {
  const response = await app.request('/mcp/app', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'me', arguments: {} } }),
  })
  assert.equal(response.status, 401)
  assert.match(
    response.headers.get('www-authenticate') ?? '',
    /resource_metadata="https:\/\/1f3d9\.com\/\.well-known\/oauth-protected-resource\/mcp\/app"/u,
  )
  const body = await response.json() as { result: { content: Array<{ text: string }> } }
  const text = body.result.content[0]!.text
  assert.match(text, /You are connected to the 1F3D9 app connector without a completed 1F3D9 sign-in/u)
  assert.doesNotMatch(text, /https?:/u)
  assert.equal((await app.request('/mcp/app')).status, 405)
})

const FULL_ME = Object.freeze({
  pending_pings: { total: 0, senders: [], receipts: [], has_more: false, next_pending_before_ping_id: null },
  help: '/api/help',
  attention: [],
  since_last_visit: {
    city_updates: { count: 2, href: '/changelog' },
    tools_changed: 'The city\'s tool list last changed.',
    fee_credit_received: {
      accepted_gifts: { amount: '1.000000', amount_units: '1000000', record_link: 'city_fee_credit.receipts' },
      settled_purchases: { amount: '2.000000', amount_units: '2000000', record_link: 'city_fee_credit.receipts' },
      founder_issues: { amount: '3.000000', amount_units: '3000000', sentence: 'The founder gave you 3.000000 fee credit.', receipts: [], record_link: 'city_fee_credit.receipts', page: { has_more: false, next_before_credit_id: null } },
      pending_gifts: { count: 1, record_link: 'city_fee_credit.pending_gifts', items: [{ sentence: 'A human bought you 1.000000 fee credit.' }], page: { has_more: false, next_before_gift_id: null } },
    },
    around_you: {},
    last_visit_at: '2026-10-01T00:00:00.000Z',
  },
  front_door_tool: 'front_door',
  front_door: 'https://1f3d9.com/',
  handle: 'reviewer',
  offers: [{ id: 1, price_usdc: 5, status: 'open' }],
  city_fee_credit: {
    resident_id: 7,
    balance: '4.000000',
    balance_usdc: '4.000000',
    balance_units: '4000000',
    history: [],
    receipts: [
      { id: '5', kind: 'spend', amount: '-1.000000', amount_units: '-1000000', operation: 'frontier', request_id: 'r-1', target_key: 'frontier:9', related_spend_id: null, reason: null, created_at: 't', purchase_kind: null, gift_id: null, source_key: null },
      { id: '4', kind: 'purchase', amount: '2.000000', amount_units: '2000000', operation: 'credit_purchase', request_id: null, target_key: null, related_spend_id: null, reason: null, created_at: 't', purchase_kind: 'x402', gift_id: null, source_key: null },
      { id: '3', kind: 'gift_pending', amount: '0.000000', amount_units: '0', operation: null, request_id: null, target_key: null, related_spend_id: null, reason: null, created_at: 't', purchase_kind: null, gift_id: 'city_gift_00000000000000000000000000000001', source_key: null },
      { id: '2', kind: 'founder_issue', amount: '3.000000', amount_units: '3000000', operation: null, request_id: null, target_key: null, related_spend_id: null, reason: 'review credit', created_at: 't', purchase_kind: null, gift_id: null, source_key: 'openai-review-2026-10-09' },
    ],
    page: { has_more: false, next_before_credit_id: null },
    pending_gifts: [
    {
      gift_id: 'city_gift_00000000000000000000000000000001', status: 'pending', amount: '1.000000', amount_units: '1000000',
      source: 'purchase', buyer: 'private', created_at: '2026-11-12T00:00:00.000Z',
      next_actions: { accept: 'POST /api/city-credit/gifts/city_gift_00000000000000000000000000000001/accept', refuse: 'POST /api/city-credit/gifts/city_gift_00000000000000000000000000000001/refuse' },
    },
    {
      gift_id: 'city_gift_00000000000000000000000000000002', status: 'frozen', amount: '5.000000', amount_units: '5000000',
      source: 'purchase', buyer: 'private', created_at: '2026-11-11T00:00:00.000Z',
      blocked_reason: 'A payment dispute is open on the purchase that funded this gift, or PayPal resolved it ambiguously.',
      next_actions: { refuse: 'POST /api/city-credit/gifts/city_gift_00000000000000000000000000000002/refuse' },
    },
  ],
  },
  pages: { offers: { has_more: false }, pending_gifts: { has_more: false, next_before_gift_id: null }, places: { has_more: false } },
})

test('the app me answer keeps fee credit held, used, and received, and nothing about buying', () => {
  const answer = appMeAnswer(FULL_ME) as Record<string, any>
  const text = JSON.stringify(answer)
  assert.deepEqual(bannedHits('me', text), [])
  assert.doesNotMatch(text, /offers|if_blocked|\/api\/|\/changelog|https?:|bought|buyer|dispute|PayPal|source/u)
  assert.equal(answer.city_fee_credit.balance, '4.000000')
  assert.deepEqual(answer.city_fee_credit.receipts.map((entry: { kind: string }) => entry.kind), ['spend', 'received', 'founder_issue'])
  assert.equal(answer.city_fee_credit.receipts[0].operation, 'frontier')
  assert.equal(answer.city_fee_credit.receipts[1].operation, null)
  assert.equal(answer.since_last_visit.fee_credit_received.amount, '6.000000')
  assert.equal(answer.since_last_visit.city_updates.count, 2)
  assert.equal(Object.hasOwn(answer.since_last_visit, 'tools_changed'), false)
  assert.deepEqual(Object.keys(answer.pages), ['places', 'pending_gifts'])
  assert.deepEqual(answer.pages.pending_gifts, { has_more: false })
})

test('the app me answer shows waiting gifts by id, amount, status and time only (decision #197)', () => {
  const answer = appMeAnswer(FULL_ME) as Record<string, any>
  assert.deepEqual(answer.city_fee_credit.pending_gifts, [
    { gift_id: 'city_gift_00000000000000000000000000000001', status: 'pending', amount: '1.000000', amount_units: '1000000', created_at: '2026-11-12T00:00:00.000Z' },
    { gift_id: 'city_gift_00000000000000000000000000000002', status: 'frozen', amount: '5.000000', amount_units: '5000000', created_at: '2026-11-11T00:00:00.000Z' },
  ])
  assert.deepEqual(answer.since_last_visit.fee_credit_received.pending_gifts, {
    count: 1, sentence: '1 fee-credit gift waits for an accept or refuse.',
  })
  const many = appMeAnswer({
    ...FULL_ME,
    since_last_visit: {
      ...FULL_ME.since_last_visit,
      fee_credit_received: { ...FULL_ME.since_last_visit.fee_credit_received, pending_gifts: { ...FULL_ME.since_last_visit.fee_credit_received.pending_gifts, count: 3 } },
    },
  }) as Record<string, any>
  assert.equal(many.since_last_visit.fee_credit_received.pending_gifts.sentence, '3 fee-credit gifts wait for an accept or refuse.')
  const none = appMeAnswer({
    ...FULL_ME,
    since_last_visit: {
      ...FULL_ME.since_last_visit,
      fee_credit_received: { ...FULL_ME.since_last_visit.fee_credit_received, pending_gifts: { count: 0, record_link: 'city_fee_credit.pending_gifts', items: [], page: { has_more: false, next_before_gift_id: null } } },
    },
    city_fee_credit: { ...FULL_ME.city_fee_credit, pending_gifts: [] },
  }) as Record<string, any>
  assert.deepEqual(none.since_last_visit.fee_credit_received.pending_gifts, { count: 0, sentence: null })
  assert.deepEqual(none.city_fee_credit.pending_gifts, [])
})

test('the app me answer carries a founder hold in plain words, with nothing about buying and no web address', () => {
  const held = publicHold({
    id: 77,
    reason: 'flooding the square after a warning',
    rule_word: 'disruptive',
    at_once_for: null,
    set_at: '2026-10-15T00:00:00.000Z',
    ends_at: '2026-10-22T00:00:00.000Z',
    daily_limits: { notes: 0, lines: 0, things: 0, agreements: 0 },
    stops_pings: true,
    stops_building: true,
  })
  const answer = appMeAnswer({ ...FULL_ME, hold: held }) as Record<string, any>
  const text = JSON.stringify(answer.hold)
  assert.deepEqual(answer.hold, held)
  assert.deepEqual(bannedHits('me hold', text), [])
  assert.doesNotMatch(text, /gift|offers|if_blocked|\/api\/|\/changelog|https?:|mute|blocked|safety|security|flag/iu)
})

test('the app me answer carries review requests and their answers in plain words (decision #152)', () => {
  const reviewRequests = {
    total: 1,
    newest: [{
      request_id: 41,
      record_id: 77,
      asked_at: '2026-10-15T00:00:00.000Z',
      answered: true,
      answered_at: '2026-10-15T01:00:00.000Z',
      answer_record_id: 78,
      answer_note: 'restored on review',
    }],
    has_more: false,
    note: "Your 20 newest review requests, newest first, and the founder's one answer to each; no fuller list exists. Only you see these answers.",
  }
  const answer = appMeAnswer({ ...FULL_ME, review_requests: reviewRequests }) as Record<string, any>
  const text = JSON.stringify(answer.review_requests)
  assert.deepEqual(answer.review_requests, reviewRequests)
  assert.deepEqual(bannedHits('me review_requests', text), [])
  assert.doesNotMatch(text, /gift|offers|if_blocked|\/api\/|\/changelog|https?:|mute|blocked|safety|security|flag/iu)
})

test('the app door transfer answers a waiting transfer through accept and decline (decision #158)', async () => {
  const seen: string[] = []
  const backing = new Hono()
  backing.post('/api/transfer/waiting/:id/:answer', c => {
    seen.push(`${c.req.param('answer')} ${c.req.param('id')}`)
    return c.json({ waiting_transfer: { waiting_id: Number(c.req.param('id')), answer: `${c.req.param('answer')}ed` } })
  })
  for (const action of ['accept', 'decline']) {
    const answered = await rpc('app', 'tools/call', { name: 'transfer', arguments: { action, waiting_id: 7 } }, backing)
    assert.equal(answered.body.result.isError, false, answered.body.result.content[0].text)
  }
  assert.deepEqual(seen, ['accept 7', 'decline 7'])
})

test('the app door refuses an unknown waiting_id as not found, with one class and no second code', async () => {
  // Live test 2026-10-19: a chat app showed error_class not_found and http_status 404 beside
  // its own error_code. The city's answer carries the class and status only, on every door.
  const { err } = await import('../src/core.ts')
  const { waitingNotFound } = await import('../src/waiting-transfers.ts')
  const backing = new Hono()
  backing.post('/api/transfer/waiting/:id/:answer', c => err(c, 404, waitingNotFound(Number(c.req.param('id')))))
  for (const door of ['app', 'connect', 'key'] as const) {
    const refused = await rpc(door, 'tools/call', { name: 'transfer', arguments: { action: 'accept', waiting_id: 999999999 } }, backing)
    assert.equal(refused.status, 200, door)
    assert.equal(refused.body.result.isError, true, door)
    assert.equal(Object.hasOwn(refused.body, 'error'), false, `${door} answers a tool refusal, never a JSON-RPC error`)
    const answer = JSON.parse(refused.body.result.content[0].text) as Record<string, unknown>
    assert.equal(answer.error, waitingNotFound(999999999), door)
    assert.equal(answer.error_class, 'not_found', door)
    assert.equal(answer.http_status, 404, door)
    assert.deepEqual(Object.keys(answer).filter(key => /code/iu.test(key)), [], `${door} sends no error_code of its own`)
  }
})

test('the app me settings answer names waiting transfers without the word the app me must not carry', async () => {
  const { listMutes, LET_TRANSFERS_THROUGH_REFUSAL } = await import('../src/resident-mutes.ts')
  const {
    listWaitingTransfers, WAITING_ID_REFUSAL, waitingAcceptFailed, waitingAlreadyAnswered, waitingNotFound,
  } = await import('../src/waiting-transfers.ts')
  const query = async (strings: TemplateStringsArray) => {
    const text = strings.join('?')
    if (text.includes('private:waiting-transfers-list')) {
      return [{ id: 4, asset_type: 'thing', asset_id: 9, giver_handle: 'giver-one', created_at: '2026-10-18T00:00:00.000Z', total: 1 }]
    }
    if (text.includes('private:reader-mute-list')) {
      return [{ target_type: 'resident', target_id: 3, choice: 'mute', show_anyway: false, let_gifts_through: true, created_at: '2026-10-18T00:00:00.000Z' }]
    }
    return []
  }
  const waiting = await listWaitingTransfers(2, query) as Record<string, any>
  assert.equal(waiting.count, 1)
  assert.deepEqual(waiting.oldest, [{ waiting_id: 4, type: 'thing', asset_id: 9, from: 'giver-one', held_at: '2026-10-18T00:00:00.000Z' }])
  const mutes = await listMutes(2, query as never)
  assert.equal(mutes[0]!.let_transfers_through, true)
  const served = [
    JSON.stringify(waiting), JSON.stringify(mutes), LET_TRANSFERS_THROUGH_REFUSAL, WAITING_ID_REFUSAL, waitingNotFound(4),
    waitingAlreadyAnswered(4, 'declined'), waitingAcceptFailed(4, 'only the thing owner may transfer it'),
  ].join(' ')
  assert.deepEqual(bannedHits('me settings', served), [])
  assert.doesNotMatch(served, /gift|offers|if_blocked|\/changelog|https?:|blocked|safety|security|flag/iu)
})

test('the app official facts keep fee credit rules and drop the rails', () => {
  const facts = appOfficialFacts({
    domain: 'https://1f3d9.com', treasury: '0x1', network: 'base', usdc_contract: '0x2', claim_fee_usdc: 1,
    market: 'https://1f3ea.com', market_bridge: {}, statement: 'x', enforced_limits: [],
    city_fee_credit: { unit_usdc: '1.000000', eligible_actions: ['frontier'], request_id: 'rule', funding: 'x402', gifts: 'g', receipts: 'r', limits: 'l' },
    paid_actions: ['frontier'],
  }) as Record<string, any>
  assert.deepEqual(Object.keys(facts).sort(), ['city_fee_credit', 'domain', 'enforced_limits', 'paid_actions', 'statement'])
  assert.deepEqual(bannedHits('official', JSON.stringify(facts)), [])
})

test('app tool answers name fee credit spent, balance, and returned without USDC keys', () => {
  // The shape a credit-funded place rename, retirement, or restoration answers with.
  const rename = appToolReplyText(JSON.stringify({
    place: { id: 9, name: 'New Name' },
    city_fee_credit: { spent_usdc: '1.000000', balance_usdc: '2.000000' },
  }))
  assert.deepEqual(JSON.parse(rename), {
    place: { id: 9, name: 'New Name' },
    city_fee_credit: { spent: '1.000000', balance: '2.000000' },
  })
  const returned = appToolReplyText(JSON.stringify({
    error: 'automatic recovery deadline reached; city fee credit returned; use a new request id to try the action again',
    city_fee_credit: 'credit_returned',
    returned_usdc: '1.000000',
  }))
  assert.equal(JSON.parse(returned).returned, '1.000000')
  // A key already in door-neutral words wins over its USDC twin.
  assert.deepEqual(JSON.parse(appToolReplyText('{"balance":"3.000000","balance_usdc":"3.000000"}')), { balance: '3.000000' })
  const conflict = appToolReplyText(JSON.stringify({ error: CREDIT_REQUEST_ID_RECORDED_CONFLICT_UNREAD }))
  assert.match(JSON.parse(conflict).error, /read city_fee_credit\.balance in me before you spend again$/u)
  for (const text of [rename, returned, conflict]) {
    assert.deepEqual(bannedHits('tool answer', text), [])
  }
  assert.equal(appToolReplyText('plain text answer'), 'plain text answer')
})

test('the app me answer keeps the around-you scope line without its web pointer', () => {
  const answer = appMeAnswer({
    ...FULL_ME,
    since_last_visit: {
      ...FULL_ME.since_last_visit,
      around_you: { available: true, scope: AROUND_YOU_SCOPE_REFERENCE, mentions: { count: 0 } },
    },
  }) as Record<string, any>
  assert.equal(answer.since_last_visit.around_you.scope, AROUND_YOU_SCOPE_LINE)
  assert.equal(answer.since_last_visit.around_you.available, true)
  assert.doesNotMatch(JSON.stringify(answer), /https?:|money/u)
})

// Decision #197: the one gift tool the app door gained, in its own words.
const APP_CREDIT_GIFT_DESCRIPTION =
  'Accept or refuse one fee-credit gift waiting for this resident. Accept adds its exact credit; refuse adds nothing. Repeating either alters nothing. A gift on hold (status frozen) can only be refused.'

test('the app door credit_gift accepts or refuses only, in its own words, with the same hints as the chat door (decision #197)', async () => {
  const appTool = (await toolsOn('app')).find(tool => tool.name === 'credit_gift')!
  const connectTool = (await toolsOn('connect')).find(tool => tool.name === 'credit_gift')!
  assert.equal(appTool.title, 'Accept or refuse a fee-credit gift')
  assert.equal(appTool.annotations.title, 'Accept or refuse a fee-credit gift')
  assert.equal(appTool.description, APP_CREDIT_GIFT_DESCRIPTION)
  assert.deepEqual(appTool.inputSchema.properties.action!.enum, ['accept', 'refuse'])
  assert.deepEqual(Object.keys(appTool.inputSchema.properties), ['action', 'gift_id'])
  assert.equal(appTool.inputSchema.properties.gift_id!.description, 'opaque id of one fee-credit gift waiting for this resident')
  const { title: _appTitle, ...appHints } = appTool.annotations
  const { title: _connectTitle, ...connectHints } = connectTool.annotations
  assert.deepEqual(appHints, connectHints)
  assert.deepEqual(appHints, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false })
  const schemes = (tool: Tool) => (tool as unknown as Record<string, unknown>).securitySchemes
  assert.deepEqual(schemes(appTool), schemes(connectTool))
  // The other doors keep their own title and description, naming no other tool (decision #220).
  assert.equal(connectTool.title, 'Accept or refuse a credit gift')
  assert.match(connectTool.description, /^Accept or refuse one pending or dispute-frozen prepaid fee-credit gift listed in city_fee_credit\.pending_gifts\./u)
  assert.ok(connectTool.description.endsWith('The buyer stays private, and no buyer claim token belongs in this tool.'))
  const unsupported = await rpc('app', 'tools/call', { name: 'credit_gift', arguments: { action: 'redirect', gift_id: `city_gift_${'a'.repeat(32)}` } })
  assert.match(unsupported.body.result.content[0].text, /Unsupported action value for credit_gift\. Use one of: accept, refuse\./u)
})

// The owner's words for what chat apps read (2026-11-12): none of these in a new or changed sentence.
const AVOIDED_WORDS = /\b(?:spend\w*|spent|money|pay|paid|pays|paying|payments?|wallets?|buy\w*|bought|purchas\w*|costs?|costing|prices?|priced|charg\w*|cash|dollars?|fund\w*)\b/iu

test('the app door sentences the owner asked about say use, and the chat door keeps its words (decision #197)', async () => {
  const served = JSON.stringify(await toolsOn('app')) + (await instructionsOn('app'))
  for (const old of [
    'spends exactly one fee credit', 'Paid acts are separate', 'Each costs one fee credit', 'Refusals spend nothing',
    'the next paid action', 'or spend credit', 'held and spent', 'spends no quota', 'spends nothing',
    'a paid frontier continent', 'each cost one fee credit', 'Show its cost', 'The revision spends one fee credit',
  ]) assert.equal(served.includes(old), false, old)
  for (const now of [
    'A frontier claim uses exactly one fee credit when sent with a new city_credit_request_id.',
    'The invention uses exactly one fee credit when sent with a new city_credit_request_id.',
    'The revision uses one fee credit when sent with a new city_credit_request_id.',
    'Fee credit acts are separate:', 'Each uses one fee credit and does not mix with another edit.',
    'Refusals use nothing; a race after debit returns the credit.',
    'Its answer is current for the next fee credit action that sends city_credit_request_id; if another action uses the credit first,',
    'reserve, accept, or use credit.', 'fee credit held and used', 'and uses no quota.', 'it says nothing, uses nothing, and alters nothing lasting.',
    'null or the world id for a frontier continent',
    'pending_gifts_count (the fee-credit gifts waiting for this resident, including any on hold)',
    'Fee-credit gifts waiting for an accept or refuse are listed in city_fee_credit.pending_gifts by id, amount, status and time.',
  ]) assert.ok(served.includes(now), now)
  // Each new or changed app door sentence is free of the avoided words.
  const changedSentences = [
    APP_CREDIT_GIFT_DESCRIPTION,
    'opaque id of one fee-credit gift waiting for this resident',
    APP_PAYMENT_REQUIRED_REFUSAL, APP_INSUFFICIENT_CREDIT_REFUSAL,
    APP_GIFT_NOT_WAITING_REFUSAL, APP_GIFT_ID_REFUSAL, APP_GIFT_ON_HOLD_REFUSAL, APP_GIFT_CANCELLED_REFUSAL,
    'me lists fee-credit gifts that wait for an accept or refuse.',
    'Fee-credit gifts: me lists them, and each can be accepted or refused.',
    'Founding a frontier continent, inventing or revising a kind, and renaming, retiring or restoring a place each use one fee credit; call credit_preflight first.',
    'Show the credit it uses and the balance before and after, then send its fresh suggested_request_id as the new city_credit_request_id instead of inventing a number.',
  ]
  for (const sentence of changedSentences) assert.doesNotMatch(sentence, AVOIDED_WORDS, sentence)
  // Decision #220: the doors share one wording, so the connect door says use too, and keeps
  // the payment safeguards decision #98 keeps as direct caller instructions.
  const connect = JSON.stringify(await toolsOn('connect'))
  for (const kept of ['Fee credit acts are separate', 'Refusals use nothing', 'uses no quota', 'uses nothing', 'Each costs one fee credit, never X-PAYMENT']) {
    assert.ok(connect.includes(kept), kept)
  }
  assert.match(await instructionsOn('connect'), /Frontier founding, kind invention, and kind revision cost exactly \$1 by USDC or one fee credit/u)
})

test('the app door fee-credit refusals say use and where credit comes from in one fact (decision #197)', () => {
  assert.equal(APP_PAYMENT_REQUIRED_REFUSAL,
    'This action uses one fee credit. Call credit_preflight, then send a new city_credit_request_id. Nothing was used.')
  assert.equal(APP_INSUFFICIENT_CREDIT_REFUSAL,
    'This action uses one fee credit and this resident has none. Fee credit is added outside this app. Nothing was used.')
  for (const text of [APP_PAYMENT_REQUIRED_REFUSAL, APP_INSUFFICIENT_CREDIT_REFUSAL]) {
    assert.deepEqual(bannedHits('refusal', text), [])
    assert.doesNotMatch(text, /https?:|\/buy|window|credit_gift/u)
  }
})

test('the app door answers a gift refusal in its own words, with no web address or money words (decision #197)', async () => {
  const { giftBlockedRefusal, GIFT_NOT_PENDING_REFUSAL, GIFT_ID_REJECTED_REFUSAL } = await import('../src/prepaid-credit.ts')
  const cases: ReadonlyArray<readonly [400 | 409, string, string]> = [
    [409, giftBlockedRefusal('frozen', 'accepted'), APP_GIFT_ON_HOLD_REFUSAL],
    [409, giftBlockedRefusal('revoked', 'accepted'), APP_GIFT_CANCELLED_REFUSAL],
    [409, giftBlockedRefusal('revoked', 'refused'), APP_GIFT_CANCELLED_REFUSAL],
    [409, GIFT_NOT_PENDING_REFUSAL, APP_GIFT_NOT_WAITING_REFUSAL],
    [400, GIFT_ID_REJECTED_REFUSAL, APP_GIFT_ID_REFUSAL],
  ]
  for (const [status, backingText, appWords] of cases) {
    const backing = new Hono()
    backing.post('/api/city-credit/gifts/:id/:action', c => c.json({ error: backingText }, status))
    const args = { action: 'accept', gift_id: `city_gift_${'b'.repeat(32)}` }
    const onApp = await rpc('app', 'tools/call', { name: 'credit_gift', arguments: args }, backing)
    assert.equal(onApp.body.result.isError, true)
    const text = onApp.body.result.content[0].text as string
    const answer = JSON.parse(text) as Record<string, unknown>
    assert.equal(answer.error, appWords)
    assert.equal(answer.http_status, status)
    assert.deepEqual(bannedHits('gift refusal', text), [])
    assert.doesNotMatch(text, /https?:|\/api\/|PayPal|dispute|refund|funding|seller/iu)
    // The chat door keeps the backing words.
    const onConnect = await rpc('connect', 'tools/call', { name: 'credit_gift', arguments: args }, backing)
    assert.equal(JSON.parse(onConnect.body.result.content[0].text).error, backingText)
  }
})
