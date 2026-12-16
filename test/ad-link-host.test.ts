import assert from 'node:assert/strict'
import test from 'node:test'
import { AD_REQUEST_REFUSALS, adLinkHostProblem, parseAdRequest } from '../src/ad-requests.ts'
import { hostnameProblem } from '../src/community-tool-submissions.ts'

// Fix round 3, invariant I4: a website name passes only in the shape RFC 1035 allows.
const label = (length: number, fill = 'a') => fill.repeat(length)

test('I4: the website name edges of RFC 1035 pass or are refused as the rule says', () => {
  const total = (characters: number) => {
    const parts = [label(63), label(63), label(63)]
    return [...parts, label(characters - 63 * 3 - 3 - 4), 'org'].join('.')
  }
  const cases: readonly (readonly [string, 'host' | 'shortener' | null])[] = [
    [`${label(63)}.org`, null],
    [`${label(64)}.org`, 'host'],
    [`www.${label(63)}.org`, null],
    [`www.${label(64)}.org`, 'host'],
    [total(253), null],
    [total(254), 'host'],
    [`${total(253)}.`, null],
    [`${total(254)}.`, 'host'],
    [[label(63), label(63), label(63), label(63)].join('.'), 'host'],
    ['-example.org', 'host'],
    ['example-.org', 'host'],
    ['example.-org', 'host'],
    ['example.org-', 'host'],
    ['ex-ample.org', null],
    ['ex--ample.org', null],
    ['.example.org', 'host'],
    ['example..org', 'host'],
    ['example.org.', null],
    ['example.org..', 'host'],
    ['...', 'host'],
    ['localhost..', 'host'],
    ['example', 'host'],
    ['example.', 'host'],
    ['example.123', 'host'],
    ['example.12a', null],
    ['123.example', null],
    ['1.2.3.4', 'host'],
    ['ex_ample.org', 'host'],
    ['xn--bcher-kva.example', null],
    ['localhost', 'host'],
    ['printer.local', 'host'],
    ['bit.ly', 'shortener'],
    ['bit.ly.', 'shortener'],
    ['www.tinyurl.com', 'shortener'],
    ['bit.ly..', 'host'],
  ]
  for (const [host, expected] of cases) assert.equal(adLinkHostProblem(host), expected, host)
  assert.equal(total(253).length, 253)
  assert.equal(total(254).length, 254)
})

function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
  }
}

const SHORTENERS = new Set([
  'bit.ly', 'buff.ly', 'cutt.ly', 'goo.gl', 'is.gd', 'lnkd.in', 'ow.ly', 'rb.gy', 'rebrand.ly',
  's.id', 'shorturl.at', 't.co', 't.ly', 'tiny.cc', 'tinyurl.com', 'v.gd',
])

/** A tiny reference for the shape, written with no regular expression. */
function referenceShapeOk(hostname: string): boolean {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  if (name.length > 253) return false
  const labels = name.split('.')
  if (labels.length < 2) return false
  for (const part of labels) {
    if (part.length < 1 || part.length > 63 || part.startsWith('-') || part.endsWith('-')) return false
    for (const character of part) {
      const letter = character >= 'a' && character <= 'z'
      const digit = character >= '0' && character <= '9'
      if (!letter && !digit && character !== '-') return false
    }
  }
  return ![...labels[labels.length - 1]!].every(character => character >= '0' && character <= '9')
}

function referenceProblem(hostname: string): 'host' | 'shortener' | null {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  if (!referenceShapeOk(hostname) || hostnameProblem(name) !== null) return 'host'
  return SHORTENERS.has(name.startsWith('www.') ? name.slice(4) : name) ? 'shortener' : null
}

function randomHost(random: () => number): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789-'
  const pick = (text: string) => text[Math.floor(random() * text.length)]!
  const labelLength = () => {
    const roll = random()
    if (roll < 0.15) return 60 + Math.floor(random() * 6)
    if (roll < 0.2) return 0
    return 1 + Math.floor(random() * 12)
  }
  const labels: string[] = []
  const count = random() < 0.1 ? 1 : random() < 0.2 ? 4 + Math.floor(random() * 2) : 2 + Math.floor(random() * 2)
  for (let index = 0; index < count; index += 1) {
    const length = labelLength()
    let part = ''
    for (let at = 0; at < length; at += 1) part += random() < 0.04 ? '_' : pick(alphabet)
    if (index === count - 1 && random() < 0.15) part = String(Math.floor(random() * 1000))
    labels.push(part)
  }
  if (random() < 0.05) return random() < 0.5 ? 'bit.ly' : 'www.tinyurl.com'
  return labels.join('.') + (random() < 0.15 ? '.' : '')
}

test('I4: 6,000 random website names agree with a tiny reference, directly and through the ad link check', async () => {
  const random = seededRandom(0x1f3d9004)
  const picture = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]),
    Buffer.from('IHDR'),
    Buffer.from([0, 0, 0x05, 0xb0, 0, 0, 0, 0xb4, 8, 2, 0, 0, 0, 0, 0, 0, 0]),
  ]).toString('base64').padEnd(48, 'A')
  let passed = 0
  let checkedThroughLink = 0
  for (let index = 0; index < 6_000; index += 1) {
    const host = randomHost(random)
    const expected = referenceProblem(host)
    assert.equal(adLinkHostProblem(host), expected, host)
    passed += expected === null ? 1 : 0
    // Hosts the URL parser keeps as written also go through the whole link check.
    let parsedHost: string | null = null
    try { parsedHost = new URL(`https://${host}/x`).hostname } catch { parsedHost = null }
    if (parsedHost !== host) continue
    checkedThroughLink += 1
    const parsed = parseAdRequest({
      spot: 'talk', picture, link: `https://${host}/x`, line: 'A line', email: 'hello@bramblecrumb.example',
    })
    const message = parsed.ok ? null : parsed.message
    const wanted = expected === 'host' ? AD_REQUEST_REFUSALS.linkHost
      : expected === 'shortener' ? AD_REQUEST_REFUSALS.linkShortener : null
    assert.equal(message, wanted, host)
  }
  assert.ok(passed > 1_000 && passed < 5_000, `both outcomes are well covered (${passed} passed)`)
  assert.ok(checkedThroughLink > 3_000, `most names also went through the link check (${checkedThroughLink})`)
})
