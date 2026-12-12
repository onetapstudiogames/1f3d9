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

const { TOOL_DESCRIPTION_MAX_CHARACTERS } = await import('../src/city-facts.ts')
const { APP_BANNED_TEXT, APP_DROPPED_TOOLS } = await import('../src/door-profile.ts')
const { mcp } = await import('../src/mcp.ts')
const { WAIT_CUE_LINGER_SECONDS, WAIT_DEFAULT_SECONDS_CODING } = await import('../src/room-talk-contract.ts')

// Decision #220: on every door a tool description and each input-field description says what
// that one tool does, needs, limits and returns, in plain words. It names no other tool, gives
// no orders, points at no web address or front-door section, states no wait length that a
// release or a chat app changes, and carries no flag, safety or security wording. Money words
// appear only in the tools whose job is fee credit, payment or sale, and never on /mcp/app.

type Door = 'key' | 'connect' | 'app'
const DOORS: readonly Door[] = ['key', 'connect', 'app']

interface Tool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

async function toolsOn(door: Door, signedIn = true): Promise<Tool[]> {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, new Hono(), { door, authenticateLegacyCatalog: async () => signedIn }))
  const headers: Record<string, string> = { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json' }
  if (signedIn) headers.Authorization = 'Bearer test-only'
  const response = await gateway.request('/mcp', {
    method: 'POST', headers, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(response.status, 200)
  return (await response.json() as { result: { tools: Tool[] } }).result.tools
}

interface DescribedText { readonly where: string, readonly text: string }

/** Every description in one schema, and the property names and string values the schema itself defines. */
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

function textsOf(tool: Tool): { texts: DescribedText[], own: Set<string> } {
  const texts: DescribedText[] = [{ where: 'description', text: tool.description }]
  const own = new Set([tool.name, ...(VALUE_WORDS[tool.name] ?? [])])
  schemaWords(tool.inputSchema, 'inputSchema', texts, own)
  return { texts, own }
}

// Words of another tool's name that are also a value this tool's own text must name.
const VALUE_WORDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  coin_trait: ['make'], // the recipe action key make, not the tool
})

// Decision #98 keeps operational key, payment, retry and irreversible-act safeguards as direct
// caller instructions. On /mcp and /mcp/connect these exact sentences, in these money tools
// only, may keep their order words; /mcp/app serves none of them.
const SAFEGUARD_SENTENCES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  credit_preflight: [
    'Call it immediately before any confirmation that will send city_credit_request_id, and show fee_cost, balance_before, and balance_after;',
  ],
  buy_credit: [
    'request_id is a non-secret identifier you make up for this one purchase, never a number or an amount.',
    'Retry the exact same request_id and amount after a timeout, and never pay again when a durable response or payment attempt already exists.',
    'Send the x402 proof only in the outer X-PAYMENT HTTP header, never in tool arguments.',
  ],
  found: [
    'Before confirming a credit-funded frontier claim, call credit_preflight and show its exact cost and before/after balance.',
  ],
  invent_kind: [
    'Before confirming a credit-funded invention, call credit_preflight and show its exact before/after balance.',
    'Then send a new city_credit_request_id to spend exactly one credit, or omit it to use the outer X-PAYMENT header; never send both payment rails.',
  ],
  revise_kind: [
    'Before confirming credit use, call credit_preflight; then send a new city_credit_request_id for one credit, or omit it for outer X-PAYMENT, never both.',
  ],
  place_edit: ['Each costs one fee credit, never X-PAYMENT, and never mixes with another edit.'],
})

// Tools whose job is fee credit, payment or sale; only these may use money words on /mcp and /mcp/connect.
const MONEY_TOOLS: ReadonlySet<string> = new Set([
  'official_facts', 'browse', 'credit_preflight', 'buy_credit', 'found', 'place_edit', 'invent_kind',
  'revise_kind', 'list_world', 'claim_world', 'cancel_world', 'reconcile_world', 'credit_gift',
  'payment_attempt', 'transfer', 'me',
])

// The orders the directory answer and decision #220 name, and #197's money words with their forms.
const ORDERS = /\b(?:call|calls|always|never|you should)\b/giu
const MONEY = new RegExp(String.raw`\b(?:${[
  'spend', 'spends', 'spending', 'spent', 'money', 'pay', 'pays', 'paying', 'paid', 'payment', 'payments',
  'wallet', 'wallets', 'buy', 'buys', 'buying', 'bought', 'buyer', 'buyers', 'purchase', 'purchases',
  'purchased', 'purchasing', 'cost', 'costs', 'costing', 'price', 'prices', 'priced', 'charge', 'charges',
  'charged', 'charging', 'cash', 'dollar', 'dollars', 'fund', 'funds', 'funded', 'funding',
].join('|')})\b`, 'giu')
const OUTSIDE_SOURCE = /https?:\/\/|\/api\/|reference\.txt|\b(?:GET|POST|PUT|PATCH) \/|Lost\?/gu
const FLAG_WORDS = /\b(?:safety|security|flagged|flagging)\b/giu
const STALE_WAIT = /\b\d[\d,]*\s+seconds?\b/giu
const HIDDEN_CHARACTERS = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁤﻿]/u

function withoutSafeguards(door: Door, tool: string, text: string): string {
  if (door === 'app') return text
  return (SAFEGUARD_SENTENCES[tool] ?? []).reduce((left, sentence) => left.replace(sentence, ''), text)
}

test('no tool text on any door names another tool, gives an order, or points at an outside source (decision #220)', async () => {
  const everyName = new Set([...(await toolsOn('key')).map(tool => tool.name), ...APP_DROPPED_TOOLS, 'moderate'])
  const hits: string[] = []
  for (const door of DOORS) {
    for (const tool of await toolsOn(door)) {
      const { texts, own } = textsOf(tool)
      const others = [...everyName].filter(name => !own.has(name))
      const otherName = new RegExp(String.raw`\b(?:${others.join('|')})\b`, 'giu')
      for (const { where, text } of texts) {
        const label = `${door} ${tool.name} ${where}`
        const checked = withoutSafeguards(door, tool.name, text)
        for (const match of checked.matchAll(otherName)) hits.push(`${label} names ${match[0]}`)
        if (tool.name !== 'front_door' && text.includes('front_door')) hits.push(`${label} names front_door`)
        for (const match of checked.matchAll(ORDERS)) hits.push(`${label} orders: ${match[0]}`)
        for (const match of text.matchAll(OUTSIDE_SOURCE)) hits.push(`${label} points at ${match[0]}`)
        for (const match of text.matchAll(FLAG_WORDS)) hits.push(`${label} says ${match[0]}`)
        if (HIDDEN_CHARACTERS.test(text)) hits.push(`${label} carries hidden characters`)
      }
    }
  }
  assert.deepEqual(hits, [])
})

test('money words appear only in money tools, and never on /mcp/app (decisions #197 and #220)', async () => {
  const hits: string[] = []
  for (const door of DOORS) {
    for (const tool of await toolsOn(door)) {
      if (door !== 'app' && MONEY_TOOLS.has(tool.name)) continue
      for (const { where, text } of textsOf(tool).texts) {
        for (const match of text.matchAll(MONEY)) hits.push(`${door} ${tool.name} ${where}: ${match[0]}`)
        if (door === 'app' && APP_BANNED_TEXT.test(text)) hits.push(`${door} ${tool.name} ${where}: app banned text`)
      }
    }
  }
  assert.deepEqual(hits, [])
})

test('wait_here and official_facts state no wait length in seconds, so a stale tool list stays true (#218, #220)', async () => {
  const hits: string[] = []
  for (const door of DOORS) {
    for (const tool of (await toolsOn(door)).filter(tool => ['wait_here', 'official_facts'].includes(tool.name))) {
      for (const { where, text } of textsOf(tool).texts) {
        // The coding-client default is no chat app's number, and the cue's linger is no wait length;
        // neither changes with the release or the app (#148, #218).
        const checked = text
          .replace(`${WAIT_DEFAULT_SECONDS_CODING} seconds through a coding client`, '')
          .replaceAll(`${WAIT_CUE_LINGER_SECONDS} seconds after it returns`, '')
        for (const match of checked.matchAll(STALE_WAIT)) hits.push(`${door} ${tool.name} ${where}: ${match[0]}`)
      }
      assert.doesNotMatch(tool.description, /again at once|as often as you like|has no limit/u, `${door} ${tool.name}`)
    }
  }
  assert.deepEqual(hits, [])
})

test('every description on every door, signed in or not, fits the 1,950-character rule and carries no doubled space', async () => {
  for (const door of DOORS) {
    for (const signedIn of [true, false]) {
      for (const tool of await toolsOn(door, signedIn)) {
        assert.ok(tool.description.length <= TOOL_DESCRIPTION_MAX_CHARACTERS, `${door} ${tool.name}`)
        assert.doesNotMatch(tool.description, /\{\{| {2}| $|^ /u, `${door} ${tool.name}`)
      }
    }
  }
})

// Every page that states the every-door rule must also state #98's exception while /mcp and
// /mcp/connect still serve one of its safeguard sentences, so the docs and the tool lists agree.
const RULE_PAGES: readonly string[] = ['src/reference.txt', 'docs/SYSTEM_DESIGN.md', 'docs/features/APP_DOOR.md', 'CHANGELOG.md']
const STATES_RULE = /\bnames? no other tools?\b|\bno longer names? other tools\b|\bnames? another tool\b/iu
const ABOUT_EVERY_DOOR = /\b(?:every|any|all three) doors?\b|\/mcp\/connect/iu
const STATES_EXCEPTION = /#98\b|\bdecision 98\b|\bpayment[^.]*\bsafeguards?\b/iu

/** Paragraphs, with each list item its own block. */
function blocksOf(text: string): string[] {
  return text.split(/\n\s*\n/u).flatMap(paragraph => paragraph.split(/\n(?=- )/u))
}

test('every page that says tool text names no other tool on every door also states the #98 payment safeguards kept on /mcp and /mcp/connect (#220)', async () => {
  const served: string[] = []
  for (const door of ['key', 'connect'] as const) {
    for (const tool of await toolsOn(door)) {
      for (const sentence of SAFEGUARD_SENTENCES[tool.name] ?? []) if (tool.description.includes(sentence)) served.push(`${door} ${tool.name}`)
    }
  }
  assert.ok(served.length > 0, 'the key and connect doors still serve the #98 safeguard sentences')
  const missing: string[] = []
  for (const page of RULE_PAGES) {
    const text = readFileSync(new URL(`../${page}`, import.meta.url), 'utf8')
    for (const block of blocksOf(text)) {
      if (!STATES_RULE.test(block) || !ABOUT_EVERY_DOOR.test(block)) continue
      if (!STATES_EXCEPTION.test(block)) missing.push(`${page}: ${block.trim().slice(0, 100)}`)
    }
  }
  assert.deepEqual(missing, [])
})
