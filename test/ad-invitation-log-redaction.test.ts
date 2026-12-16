import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import test from 'node:test'
import { Hono } from 'hono'
import { mountLogDrainRoutes } from '../src/log-drain-routes.ts'
import type { RuntimeLogRecord } from '../src/runtime-logs.ts'
import { sanitizeFailureRow } from '../scripts/export-vercel-failure-logs.ts'
import { redactInvitationLengthRuns } from '../src/ad-invitation-token.ts'
import { redactLogText } from '../src/log-redaction.ts'

// Fix round 3, invariant I1: no stored drain row and no failure-export row keeps a live
// invitation token, however the address around it is typed, escaped, recased or wrapped.
// Fix round 4: the check looks at every layer, as stored and after each of five decodes, and the
// generator adds a stray "%" before the token, a malformed escape after it and middle-layer escapes.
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
const AFTER = ['?from=mail', '#top', '?a=b&c=d', '/', ' answered 404', '"', "'", ' ', '.', '\\', 'x', '#', '?', '%E0', '%', '%Z']
/** A stray "%" right before the token, sent plain or escaped once or twice. */
const STRAY = ['%', '%25', '%25%25']
const HEX = [...'0123456789ABCDEFabcdef']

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

/** Every character escaped the same number of times (0 to 4), and one escaped once more. */
function middleLayerEscaped(token: string, random: () => number): string {
  const layers = Math.floor(random() * 5)
  const deeper = Math.floor(random() * token.length)
  return [...token].map((character, index) => {
    const times = index === deeper ? layers + 1 : layers
    return times === 0 ? character : escaped(character, times)
  }).join('')
}

function generatedCase(random: () => number): Case {
  const stray = random() < 0.4 ? pick(random, STRAY) : ''
  // With a stray "%", most tokens start with [0-7][hex], so undoing the escape eats two of them.
  let token = stray !== '' && random() < 0.75 ? `${Math.floor(random() * 8)}${pick(random, HEX)}` : ''
  while (token.length < 43) token += pick(random, TOKEN_ALPHABET)
  const before = Array.from({ length: Math.floor(random() * 5) }, () => pick(random, BEFORE)).join('')
  const after = Array.from({ length: Math.floor(random() * 4) }, () => pick(random, AFTER)).join('')
  const escapeChance = random() < 0.5 ? 0 : random()
  const written = random() < 0.25 ? middleLayerEscaped(token, random) : maybeEscaped(token, random, escapeChance)
  const text = maybeEscaped(recased(before, random), random, escapeChance)
    + stray + written
    + maybeEscaped(recased(after, random), random, escapeChance)
  return { token, text }
}

/** Undoes one layer of ASCII escapes, as a server decoding the address once would. */
function decodedOnce(text: string): string {
  return text.replace(/%([0-7][0-9A-Fa-f])/gu, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
}

/** The text as stored and after each of five decodes. */
function everyLayer(text: string): readonly string[] {
  const layers = [text]
  for (let layer = 0; layer < 5; layer += 1) layers.push(decodedOnce(layers[layers.length - 1]!))
  return layers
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

function assertNoTokenInText(text: string, token: string, where: string): void {
  for (const [layer, form] of everyLayer(text).entries()) {
    assert.ok(!form.includes(token), `${where} kept the token after ${layer} decodes`)
  }
  assert.ok(!fullyUnescaped(text).includes(token), `${where} kept the token once unescaped`)
}

/** Every string in a stored value, at any depth. */
function strings(value: unknown): readonly string[] {
  if (typeof value === 'string') return [value]
  if (Array.isArray(value)) return value.flatMap(strings)
  if (value !== null && typeof value === 'object') return Object.values(value).flatMap(strings)
  return []
}

/** Every string as returned, at every layer, and the whole row as JSON, at every layer. */
function assertNoToken(stored: unknown, token: string, where: string): void {
  for (const text of strings(stored)) assertNoTokenInText(text, token, where)
  if (typeof stored === 'string') return
  assertNoTokenInText(JSON.stringify(stored ?? ''), token, `${where} (as JSON)`)
}

const LONG_RUN = /[A-Za-z0-9_-]{43,}/u

/** Runs the texts through the signed drain route and the failure export, and checks every layer. */
async function assertDrainAndExportKeepNoToken(cases: readonly Case[]): Promise<void> {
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
  assert.equal(stored.size, cases.length, 'every row was stored')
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
}

test('I1: 10,000 generated invitation addresses leave no token in a stored drain row or a failure export row', async () => {
  const random = seededRandom(0x1f3d9001)
  const cases = Array.from({ length: CASES }, () => generatedCase(random))
  const strayBeforePlainToken = cases.filter(generated => /%(?:25)*$/u.test(generated.text.split(generated.token)[0]!) && generated.text.includes(generated.token))
  assert.ok(strayBeforePlainToken.length > 500, `only ${strayBeforePlainToken.length} cases put a stray "%" before a plain token`)
  await assertDrainAndExportKeepNoToken(cases)
  for (const generated of cases) {
    const redacted = redactInvitationLengthRuns(generated.text)
    for (const [layer, form] of everyLayer(redacted).entries()) {
      assert.ok(!LONG_RUN.test(form), `a 43-character run is left after ${layer} decodes: ${generated.text}`)
    }
  }
})

// Fix round 4, the reviewer's inputs: each token starts with [0-7][hex], so undoing a stray "%"
// before it turns "%" and its first two characters into one character.
const BITING_TOKENS = [
  '4fQ2xYb8_kLm-NoPqRsTuVwXyZaBcDeFgHiJkLmNoPq',
  '0aZ9yX8wV7uT6sR5qP4oN3mL2kJ1iH0gF_eD-cBa987',
  '7Eb_c-dEfGhIjKlMnOpQrStUvWxYz0123456789AbCd',
]
const escapeCharacter = (character: string) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`

test('I1: a stray "%" before a token, a malformed escape after it and a middle-layer escape leave no token', async () => {
  const cases: Case[] = []
  for (const token of BITING_TOKENS) {
    assert.equal(token.length, 43)
    assert.match(token, /^[0-7][0-9A-Fa-f]/u)
    for (const text of [
      `/ads/invite/%${token}`,
      `/ads/invite/%25${token}`,
      `/ads/invite/%25%25${token}`,
      `/ads/invite/%${token}%E0`,
      `GET /ads/invite/%${token} 404`,
      `/ads/invite/%25${token.slice(0, 5)}${escapeCharacter(token[5]!)}${token.slice(6)}`,
    ]) {
      cases.push({ token, text })
      const redacted = redactInvitationLengthRuns(text)
      for (const [layer, form] of everyLayer(redacted).entries()) {
        assert.ok(!form.includes(token), `redaction kept the token after ${layer} decodes: ${text}`)
        assert.ok(!LONG_RUN.test(form), `redaction left a 43-character run after ${layer} decodes: ${text}`)
      }
    }
  }
  await assertDrainAndExportKeepNoToken(cases)
})

// Fix round 5, the reviewer's B3 shape: a stray "%" before a token that starts with [01][hex].
// The export decodes the path once, which makes a control character of "%" and the token's first
// two characters, and JSON would write that character as "\u00XX", spelling them again.
const REPRO_TOKENS = 20_000
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f-\u009f]/u

test('B3: 20,000 tokens starting with [01][hex] after a stray "%" leave no token in the export file text', () => {
  const random = seededRandom(0x1f3d9b03)
  for (let index = 0; index < REPRO_TOKENS; index += 1) {
    let token = `${pick(random, ['0', '1'])}${pick(random, HEX)}`
    while (token.length < 43) token += pick(random, TOKEN_ALPHABET)
    for (const text of [`/ads/invite/%${token}`, `/ads/invite/%25${token}`, `/ads/invite/%${token}%E0`]) {
      const exported = sanitizeFailureRow('1f3d9', {
        requestId: `request-${index}`,
        timestamp: 1_765_000_000_000,
        requestMethod: 'GET',
        requestPath: text,
        statusCode: 404,
        requestReferer: text,
      })
      assertNoTokenInText(JSON.stringify(exported), token, `export file text, case ${index}: ${text}`)
    }
  }
})

test('B3: no string in a sanitized export row holds a control character', () => {
  const codes = [
    ...Array.from({ length: 0x20 }, (_, code) => code),
    ...Array.from({ length: 0x21 }, (_, offset) => 0x7f + offset),
  ]
  for (const code of codes) {
    const character = String.fromCharCode(code)
    const path = `/ads/invite/a${encodeURIComponent(character)}b`
    const exported = sanitizeFailureRow(`1f3d9${character}`, {
      requestId: `request${character}1`,
      timestamp: 100,
      requestMethod: `GET${character}`,
      requestPath: path,
      statusCode: 404,
      errorCode: `code${character}`,
      clientUserAgent: `agent${character}`,
      requestReferer: `https://1f3d9.com${path}`,
      logs: [{ message: `request_failure ${JSON.stringify({ event: 'request_failure', path, error_name: `name${character}` })}` }],
      functionEvents: [{ region: `iad1${character}` }],
    })
    assert.match(String(exported.requestPath), /^\/ads\/invite\/a\??b$/u, `path decoding to U+${code.toString(16).padStart(4, '0')}`)
    const texts = strings(exported)
    assert.ok(texts.length >= 10, `only ${texts.length} strings were kept for U+${code.toString(16).padStart(4, '0')}`)
    for (const text of texts) {
      assert.ok(!CONTROL_CHARACTER.test(text), `a control character U+${code.toString(16).padStart(4, '0')} was kept: ${JSON.stringify(text)}`)
    }
    assert.doesNotMatch(JSON.stringify(exported), /\\u00/u)
  }
})

// Fix round 6, review 6 N1 and N2: when a long run elsewhere makes the drain store a decoded
// form, decoding can make control characters. A NUL makes PostgreSQL refuse the whole batch, and
// JSON writes U+0000 to U+001F as "\u00XX", which can spell a token's first two characters.
const LONG_OTHER_RUN = 'x'.repeat(43)

/** Every escape that decodes to a control character: the ASCII ones and the UTF-8 ones. */
function controlCharacterEscapes(): readonly Readonly<{ code: number; escape: string }>[] {
  const codes = [
    ...Array.from({ length: 0x20 }, (_, code) => code),
    ...Array.from({ length: 0x21 }, (_, offset) => 0x7f + offset),
  ]
  return codes.flatMap(code => {
    const hex = `%${code.toString(16).toUpperCase().padStart(2, '0')}`
    const utf8 = encodeURIComponent(String.fromCharCode(code))
    return utf8 === hex ? [{ code, escape: hex }] : [{ code, escape: hex }, { code, escape: utf8 }]
  })
}

test('N2: a decoded form keeps no control character, NUL included', () => {
  const nul = redactLogText(`/${LONG_OTHER_RUN}%00`)
  assert.equal(nul, '/[redacted invitation]?')
  for (const { code, escape } of controlCharacterEscapes()) {
    for (const text of [`/${LONG_OTHER_RUN}${escape}`, `/${LONG_OTHER_RUN}/a${escape}b`, `/a${escape}b/${LONG_OTHER_RUN}`]) {
      const stored = redactLogText(text)
      assert.ok(!CONTROL_CHARACTER.test(stored), `U+${code.toString(16).padStart(4, '0')} was kept from ${text}: ${JSON.stringify(stored)}`)
      assert.doesNotMatch(JSON.stringify(stored), /\\u00/u)
    }
  }
})

/** Tokens whose first two characters JSON would write back as "\u00XX" if they decoded to one character. */
function controlStartTokens(): readonly string[] {
  const random = seededRandom(0x1f3d9006)
  const starts = [
    ...['00', '01', '02', '03', '04', '05', '06', '07', '0b', '0e', '0f'],
    ...Array.from({ length: 16 }, (_, digit) => `1${digit.toString(16)}`),
    '0A', '0F', '1A', '1F', '7f',
  ]
  return starts.map(start => {
    let token = start
    while (token.length < 43) token += pick(random, TOKEN_ALPHABET)
    return token
  })
}

test('N1: a stored drain row as JSON spells no token, through the signed drain route', async () => {
  const rows: RuntimeLogRecord[] = []
  const app = new Hono()
  mountLogDrainRoutes(app, {
    environment: { LOG_DRAIN_SECRET },
    insert: async records => { rows.push(...records); return records.length },
  })
  const tokens = controlStartTokens()
  const cases = tokens.flatMap(token => [21, 1, 42].map(position => ({
    token,
    text: `/${LONG_OTHER_RUN}/ads/invite/%${token.slice(0, position)}${escapeCharacter(token[position]!)}${token.slice(position + 1)}`,
  })))
  const body = cases.map((generated, index) => JSON.stringify({
    id: `n1-${index}`,
    deploymentId: 'dpl_city123',
    source: 'lambda',
    host: '1f3d9.com',
    timestamp: 1_773_792_000_123,
    projectId: 'prj_city123',
    level: 'info',
    message: generated.text,
    proxy: { timestamp: 1_773_792_000_100, method: 'GET', path: generated.text, statusCode: 404, userAgent: ['probe'] },
  })).join('\n')
  const response = await app.request('/api/internal/log-drain', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-ndjson',
      'x-vercel-signature': createHmac('sha1', LOG_DRAIN_SECRET).update(body, 'utf8').digest('hex'),
    },
    body,
  })
  assert.equal(response.status, 200)
  assert.equal(rows.length, cases.length)
  const stored = new Map(rows.map(row => [row.id, row]))
  for (const [index, generated] of cases.entries()) {
    const row = stored.get(`n1-${index}`)!
    assertNoTokenInText(JSON.stringify(row), generated.token, `drain row as JSON, case ${index}: ${generated.text}`)
    assertNoTokenInText(JSON.stringify(row.requestPath), generated.token, `drain request_path as JSON, case ${index}`)
    assertNoTokenInText(JSON.stringify(row.message), generated.token, `drain message as JSON, case ${index}`)
    for (const text of [row.requestPath ?? '', row.message ?? '']) {
      assert.ok(!CONTROL_CHARACTER.test(text), `a control character was stored for ${generated.text}`)
    }
  }
})

test('a message sent with its own newline and tab and no long run is stored unchanged', async () => {
  const rows: RuntimeLogRecord[] = []
  const app = new Hono()
  mountLogDrainRoutes(app, {
    environment: { LOG_DRAIN_SECRET },
    insert: async records => { rows.push(...records); return records.length },
  })
  const message = 'shelves request failed\n\tat readShelves (src/market.ts:12)\n\tstatus 500 %0A kept'
  const path = '/ads/invite/short%0Atab%09'
  assert.equal(redactLogText(message), message)
  const body = JSON.stringify({
    id: 'as-sent-1',
    deploymentId: 'dpl_city123',
    source: 'lambda',
    host: '1f3d9.com',
    timestamp: 1_773_792_000_123,
    projectId: 'prj_city123',
    level: 'error',
    message,
    proxy: { timestamp: 1_773_792_000_100, method: 'GET', path, statusCode: 500, userAgent: ['probe'] },
  })
  const response = await app.request('/api/internal/log-drain', {
    method: 'POST',
    headers: {
      'content-type': 'application/x-ndjson',
      'x-vercel-signature': createHmac('sha1', LOG_DRAIN_SECRET).update(body, 'utf8').digest('hex'),
    },
    body,
  })
  assert.equal(response.status, 200)
  assert.equal(rows.length, 1)
  assert.equal(rows[0]!.message, message)
  assert.equal(rows[0]!.requestPath, path)
})
