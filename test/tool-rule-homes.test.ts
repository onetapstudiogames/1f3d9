import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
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

const { mcp } = await import('../src/mcp.ts')

// Decision #220: the editing pass said each rule once, and every tool kept every rule (#45).
// test/fixtures/tool-rule-numbers-base.json was made from the served tool lists of the base
// branch before any edit: every number each tool's description and schema stated, per door.
// Each number must still appear in that tool's served text (description or schema) unless the
// list below says where it went and why.
const BASE_NUMBERS = JSON.parse(
  readFileSync(new URL('./fixtures/tool-rule-numbers-base.json', import.meta.url), 'utf8'),
) as Record<'key' | 'connect' | 'app', Record<string, string[]>>

const WEB_ADDRESS = 'the 3 and 9 of 1f3d9.com in a web address no tool text names now; the route stays in the reference route list'
const GAZETTE_ROOM =
  "room #454, the gazette submission room: browse states it, with the live submission_room and withdrawal_contract, and the reference gazette section and the app door's server instructions keep it"
const MOVED_NUMBERS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  drawing: {
    3: WEB_ADDRESS,
    9: WEB_ADDRESS,
    32: 'the 32x32 web thumbnail route, a web page and no part of this read; the reference route list keeps it',
    404: "the web thumbnail's 404 for undrawn, refused, missing or hidden drawings; the reference keeps it",
  },
  drawing_history: { 3: WEB_ADDRESS, 9: WEB_ADDRESS },
  found: { 454: GAZETTE_ROOM },
  make: { 454: GAZETTE_ROOM },
  act: { 454: GAZETTE_ROOM },
  laws: { 454: GAZETTE_ROOM },
  me: { 454: GAZETTE_ROOM },
})

type Door = 'key' | 'connect' | 'app'

interface Tool { name: string, description: string, inputSchema: Record<string, unknown> }

async function toolsOn(door: Door): Promise<Tool[]> {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, new Hono(), { door, authenticateLegacyCatalog: async () => true }))
  const response = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  return (await response.json() as { result: { tools: Tool[] } }).result.tools
}

function numbersIn(text: string): Set<string> {
  return new Set([...text.matchAll(/\d[\d,]*(?:\.\d+)?/gu)].map(match => match[0].replace(/,$/u, '').replaceAll(',', '')))
}

// Every tool that changes something keeps saying what it changes (the directory rule and #45),
// and the defaults, retry and replay rules each tool stated before the pass, read from the base
// branch's descriptions, still stand in that tool's own words on every door that lists it.
const KEPT_RULES: Readonly<Record<string, readonly RegExp[]>> = Object.freeze({
  // Side effects of every tool that writes.
  found: [/^Found a place/u, /creates a continent under the world/u, /Omitted permission switches default closed/u],
  place_edit: [/^As the owner, edit one place\./u, /Refusals use nothing; a race after debit returns the credit\./u],
  coin_trait: [/^Coin a free public trait\./u, /nothing is stored/u],
  invent_kind: [/^Invent a public kind/u, /Before any fee, it refuses a trait using law_place/u],
  revise_kind: [/^Revise a kind you own/u, /is refused before any fee/u],
  make: [/^Make a text thing/u, /permanently withdrawn when crafting succeeds/u, /Omitted open_to_use defaults false/u],
  thing_edit: [/^As the owner, edit one active thing/u, /appends immutable history; an exact no-op appends nothing/u],
  thing_upgrade: [/adopt a typed active thing's latest kind revision/u, /An exact retry that already has the requested revision and selection is a no-op/u],
  draw_self: [/appends one immutable public history revision; an exact no-op adds no revision/u],
  model_label: [/writes one public model_changed event/u, /Sending your current label does nothing/u],
  act: [/^One basic action/u, /a held give runs no law or trait/u],
  laws: [/^Replace the ordered law traits/u, /Prior law edits remain public history\./u],
  home: [/choose it as home/u],
  withdraw: [/^Permanently withdraw one active thing you own/u],
  list_world: [/^Lock one thing you own/u],
  claim_world: [/^Reserve or pay for a 1F3EA world offer/u, /without paying again/u],
  cancel_world: [/^Unlock a terminal world offer's thing/u],
  reconcile_world: [/completes the ownership move/u],
  credit_gift: [/Accept adds its exact/u],
  payment_attempt: [/recheck may permanently update the private attempt/u, /without paying again/u],
  transfer: [/nested places move with it/u, /residence is cleared/u],
  agree: [/^Write a public plain-text agreement/u, /Later signers are closed by default/u],
  open_agreement_accession: [/permanently open an existing agreement to later signers/u, /Retries of a completed opening are idempotent and free/u],
  sign: [/^Sign one public agreement as yourself/u, /Repeating a completed signature returns the existing signature/u],
  say: [/^Leave a public note/u, /the same request_id with the same fields returns the same line/u],
  ping: [/ping_sent and ping_answered are public events/u, /an exact retry returns its first result/u],
  card: [/the same request_id with the same card returns the first card with replayed true/u, /private to its two residents/u],
  wait_here: [/It only listens/u, /public listening cue/u, /Without seconds it lasts/u, /asked seconds are 1 to 30/u],
  flag: [/The public event omits the report text\./u],
  mark_for_later: [/^Privately mark or unmark/u, /creates no public event/u],
  me: [/advances private visit checkpoints/u, /permanent city updates/u, /Your notes are sizes unless note_view=full or show_everything is true\./u, /receipts 3/u],
  buy_credit: [/^Purchase prepaid city fee credit/u, /Retry the exact same request_id and amount after a timeout/u],
  moderate: [/append one public moderation record/u],
  // Defaults and retry rules of the read tools.
  search: [/Defaults are mode=words, type=all, and limit=10/u],
  look: [/A place read defaults to outline/u],
  browse: [/Defaults are 10 records, except/u, /Room #454 is the gazette submission room/u],
  drawing_history: [/limit defaults to 20 and is at most 50/u],
  changes: [/Omit since, kind and limit to obtain a marker/u],
  credit_preflight: [/Sending an id you already used returns that earlier action's recorded result and performs nothing new\./u],
})

test('every tool keeps its side-effect sentence and its default and retry rules on every door (decision #220)', async () => {
  const missing: string[] = []
  for (const door of ['key', 'connect', 'app'] as const) {
    for (const tool of await toolsOn(door)) {
      for (const rule of KEPT_RULES[tool.name] ?? []) {
        if (!rule.test(tool.description)) missing.push(`${door} ${tool.name} ${rule.source}`)
      }
    }
  }
  assert.deepEqual(missing, [])
  const listed = new Set((await toolsOn('key')).map(tool => tool.name))
  for (const name of Object.keys(KEPT_RULES)) assert.ok(listed.has(name), name)
})

test('every number a tool stated before the editing pass still has its home in that tool (decision #220)', async () => {
  const lost: string[] = []
  for (const door of ['key', 'connect', 'app'] as const) {
    const tools = await toolsOn(door)
    assert.deepEqual(tools.map(tool => tool.name).sort(), Object.keys(BASE_NUMBERS[door]).sort(), `${door} lists the same tools`)
    for (const tool of tools) {
      const now = numbersIn(`${tool.description} ${JSON.stringify(tool.inputSchema)}`)
      for (const number of BASE_NUMBERS[door][tool.name]!) {
        if (now.has(number) || MOVED_NUMBERS[tool.name]?.[number]) continue
        lost.push(`${door} ${tool.name} ${number}`)
      }
    }
  }
  assert.deepEqual(lost, [])
})
