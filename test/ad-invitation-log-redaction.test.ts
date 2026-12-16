import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { Hono } from 'hono'
import { mountLogDrainRoutes } from '../src/log-drain-routes.ts'
import type { RuntimeLogRecord } from '../src/runtime-logs.ts'
import { sanitizeFailureRow } from '../scripts/export-vercel-failure-logs.ts'

// Fix round 3, invariant I1: no stored drain row and no failure-export row keeps a live
// invitation token, however the address around it is typed, escaped, recased or wrapped.
const LOG_DRAIN_SECRET = 'ab'.repeat(32)
const TOKEN_ALPHABET = [...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_']
const CASES = 10_000
const BATCH = 500

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const BEFORE = [
  '/ads/', '/ads/./', '/ads\\', '\\ads\\', '/ADS/', 'invite/', 'invi te/', 'invte/', 'inv%20ite/',
  'Invite/', 'invite\\', ' ', '"', "'", '/', '//', '/join?return=', 'https://1f3d9.com', 'GET ',
  '/window/', 'see ', 'x', 'q=', '.', './',
]
const AFTER = ['?from=mail', '#top', '?a=b&c=d', '/', ' answered 404', '"', "'", ' ', '.', '\\', 'x', '#', '?']

function pick<T>(random: () => number, list: readonly T[]): T {
  return list[Math.floor(random() * list.length)]!
}

function escaped(character: string, layers: number): string {
  let text = `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`
  for (let layer = 1; layer < layers; layer += 1) text = text.replaceAll('%', '%25')
  return text
}

function recased(text: string, random: () => number): string {
  return [...text].map(character => random() < 0.3 ? character.toUpperCase() : random() < 0.3 ? character.toLowerCase() : character).join('')
}

function maybeEscaped(text: string, random: () => number, chance: number): string {
  return [...text].map(character => random() < chance ? escaped(character, 1 + Math.floor(random() * 5)) : character).join('')
}

type Case = Readonly<{ token: string; text: string }>

function generatedCase(random: () => number): Case {
  let token = ''
  for (let index = 0; index < 43; index += 1) token += pick(random, TOKEN_ALPHABET)
  const before = Array.from({ length: Math.floor(random() * 5) }, () => pick(random, BEFORE)).join('')
  const after = Array.from({ length: Math.floor(random() * 4) }, () => pick(random, AFTER)).join('')
  const escapeChance = random() < 0.5 ? 0 : random()
  const text = maybeEscaped(recased(before, random), random, escapeChance)
    + maybeEscaped(token, random, escapeChance)
    + maybeEscaped(recased(after, random), random, escapeChance)
  return { token, text }
}

/** Undoes every escape layer it can, one ASCII escape at a time, until nothing changes. */
function fullyUnescaped(text: string): string {
  let current = text
  for (let layer = 0; layer < 20; layer += 1) {
    const next = current.replace(/%([0-7][0-9A-Fa-f])/gu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    if (next === current) break
    current = next
  }
  return current
}

function assertNoToken(stored: unknown, token: string, where: string): void {
  const text = typeof stored === 'string' ? stored : JSON.stringify(stored ?? '')
  assert.ok(!text.includes(token), `${where} kept the token as written`)
  assert.ok(!fullyUnescaped(text).includes(token), `${where} kept the token once unescaped`)
}

test('I1: 10,000 generated invitation addresses leave no token in a stored drain row or a failure export row', async () => {
  const random = seededRandom(0x1f3d9001)
  const cases = Array.from({ length: CASES }, () => generatedCase(random))
  const batches: RuntimeLogRecord[][] = []
  const app = new Hono()
  mountLogDrainRoutes(app, {
    environment: { LOG_DRAIN_SECRET },
    insert: async records => { batches.push([...records]); return records.length },
  })
  for (let start = 0; start < cases.length; start += BATCH) {
    const lines = cases.slice(start, start + BATCH).map((generated, offset) => JSON.stringify({
      id: `ad-invite-property-${start + offset}`,
      deploymentId: 'dpl_city123',
      source: 'lambda',
      host: '1f3d9.com',
      timestamp: 1_773_792_000_123,
      projectId: 'prj_city123',
      level: 'info',
      message: generated.text,
      proxy: { timestamp: 1_773_792_000_100, method: 'GET', path: generated.text, statusCode: 404, userAgent: ['property test'] },
    }))
    const body = lines.join('\n')
    const response = await app.request('/api/internal/log-drain', {
      method: 'POST',
      headers: {
        'content-type': 'application/x-ndjson',
        'x-vercel-signature': createHmac('sha1', LOG_DRAIN_SECRET).update(body, 'utf8').digest('hex'),
      },
      body,
    })
    assert.equal(response.status, 200)
  }
  const stored = new Map(batches.flat().map(record => [record.id, record]))
  assert.equal(stored.size, CASES, 'every row was stored')
  for (const [index, generated] of cases.entries()) {
    const row = stored.get(`ad-invite-property-${index}`)!
    assertNoToken(row.requestPath, generated.token, `drain request_path, case ${index}: ${generated.text}`)
    assertNoToken(row.message, generated.token, `drain message, case ${index}: ${generated.text}`)
    const exported = sanitizeFailureRow('1f3d9', {
      requestId: `request-${index}`,
      timestamp: 1_765_000_000_000,
      requestMethod: 'GET',
      requestPath: generated.text,
      statusCode: 404,
      requestReferer: `https://1f3d9.com${generated.text}`,
      logs: [{ message: `request_failure ${JSON.stringify({ event: 'request_failure', path: generated.text })}` }],
    })
    assertNoToken(exported, generated.token, `failure export, case ${index}: ${generated.text}`)
  }
})
