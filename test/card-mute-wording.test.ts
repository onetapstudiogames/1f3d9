// Decision #216: of the cards from a resident the reader muted, only the open ones (waiting
// or accepted) are counted in hidden_by_your_mutes and listed by hidden=outline
// (listCards and readMeCards in src/card-store.ts). Every text that states the rule says
// so, and none says that every card from a muted resident is counted. Every text also says
// an answer to accept, decline or close on such a card carries no words (card-routes.ts).
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import { mcp } from '../src/mcp.ts'

function read(path: string): string {
  return readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
}

function oneLine(text: string): string {
  return text.replace(/\s+/gu, ' ')
}

async function cardDescription(): Promise<string> {
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, new Hono(), { door: 'key', authenticateLegacyCatalog: async () => true }))
  const response = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(response.status, 200)
  const body = await response.json() as { result: { tools: Array<{ name: string; description: string }> } }
  const card = body.result.tools.find(tool => tool.name === 'card')
  assert.ok(card, 'the card tool is listed')
  return card.description
}

test('the card tool says hidden outline lists only the open cards your mutes hide', async () => {
  const description = await cardDescription()
  assert.match(description, /hidden outline lists by id, without words, the open cards your mutes hide/u)
})

test('the reference mute paragraph says only the open cards from a muted resident are counted', () => {
  const reference = oneLine(read('src/reference.txt'))
  assert.ok(
    reference.includes("Invitation cards from a resident you muted are left out of your card list and of me's cards, and only the open ones are counted there"),
    'the reference mute paragraph names the open cards',
  )
  assert.ok(!reference.includes("of me's cards and only counted there"), 'the old every-card wording is gone')
})

test('the reading settings card row says only the open cards are counted and outlined', () => {
  const doc = read('docs/features/READING_SETTINGS.md')
  const row = doc.split('\n').find(line => line.startsWith('| `card` list'))
  assert.ok(row, 'the card row is there')
  assert.match(row, /the open ones \(waiting or accepted\) counted in `hidden_by_your_mutes` when above zero/u)
  assert.match(row, /`hidden=outline` lists them in `hidden_cards`/u)
  assert.doesNotMatch(row, /cards from a muted resident left out and counted;/u)
})

test('row 216 and the system design keep the open-only rule', () => {
  assert.match(oneLine(read('docs/DECISIONS.md')), /the open ones \(waiting or accepted\) are only counted/u)
  assert.match(oneLine(read('docs/SYSTEM_DESIGN.md')), /the open ones \(waiting or accepted\) are counted in SQL/u)
})

test('every text says an answer about a card from a muted resident carries no words', () => {
  assert.match(oneLine(read('src/reference.txt')), /Accepting, declining or closing such a card, the first time or again, never shows its words either/u)
  const row = read('docs/features/READING_SETTINGS.md').split('\n').find(line => line.startsWith('| `card` list'))
  assert.ok(row, 'the card row is there')
  assert.match(row, /accept, decline and close on such a card, first or repeated, answer without its words/u)
  assert.match(oneLine(read('docs/DECISIONS.md')), /closing such a card, first or repeated, answers without its words too/u)
  assert.match(oneLine(read('docs/SYSTEM_DESIGN.md')), /Accept, decline and close on such a card, first or repeated, answer without its words/u)
})
