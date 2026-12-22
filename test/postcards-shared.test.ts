import test from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'

process.env.DATABASE_URL = ''
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'

const { default: app } = await import('../src/index.ts')
const { POSTCARD_EDITION, postcardsAreOpen } = await import('../src/postcards/edition.ts')
const { postcardProgram } = await import('../src/postcards/client/index.ts')
const { POSTCARD_SHARED_CSS } = await import('../src/postcards/shared-style.ts')

test('the postcard is open from its first moment until the moment it closes', () => {
  const opens = Date.parse(POSTCARD_EDITION.opensAt)
  const closes = Date.parse(POSTCARD_EDITION.closesAt)
  assert.equal(postcardsAreOpen(opens - 1), false)
  assert.equal(postcardsAreOpen(opens), true)
  assert.equal(postcardsAreOpen(closes - 1), true)
  assert.equal(postcardsAreOpen(closes), false)
  assert.equal(postcardsAreOpen(Number.NaN), false)
})

test('the shared drawing code is one valid script with nothing the page policy blocks', () => {
  const program = postcardProgram(['  void cover\n'])
  assert.doesNotThrow(() => new Script(program))
  // Inline style attributes and markup strings carrying them are refused by style-src 'self'.
  assert.doesNotMatch(program, /innerHTML|insertAdjacentHTML|setAttribute\('style'|eval\(|new Function/u)
  assert.doesNotMatch(program.replaceAll('http://www.w3.org/2000/svg', ''), /https?:\/\//u)
  // The window allows no data: pictures, so the cover's letters use the served strip.
  assert.match(program, /letters\('the city', 88, 25, '\/postcards\/letters\.png'\)/u)
})

test('every file the shared code and styles ask for is served by the city', async () => {
  assert.doesNotMatch(POSTCARD_SHARED_CSS, /https?:|data:|@import/u)
  const asked = [...`${POSTCARD_SHARED_CSS}${postcardProgram([])}`.matchAll(/["'](\/postcards\/[^"']+)["']/gu)].map(match => match[1]!)
  assert.equal(asked.length, 3)
  for (const path of [...asked, '/postcards/preview.png']) {
    const response = await app.request(path)
    assert.equal(response.status, 200, path)
    const bytes = Buffer.from(await response.arrayBuffer())
    if (path.endsWith('.woff2')) {
      assert.equal(response.headers.get('content-type'), 'font/woff2', path)
      assert.equal(bytes.toString('latin1', 0, 4), 'wOF2', path)
      continue
    }
    assert.equal(response.headers.get('content-type'), 'image/png', path)
    const size = [bytes.readUInt32BE(16), bytes.readUInt32BE(20)]
    assert.deepEqual(size, path.endsWith('preview.png') ? [1200, 630] : [130, 34], path)
  }
})

test('the shared styles touch nothing outside a postcards element', () => {
  const rules = POSTCARD_SHARED_CSS.replace(/@font-face \{[^}]*\}/gu, '').replace(/@keyframes [^\n]*/gu, '')
  const selectors = [...rules.matchAll(/(?:^|[}{])\s*([^{}@]+)\{/gu)].map(match => match[1]!.trim())
  assert.ok(selectors.length > 20)
  for (const selector of selectors) assert.match(selector, /^(?:\.postcards|:where\(\.postcards)/u, selector)
  // The window's own type asks for "Roboto Condensed"; these fonts must not answer to that name.
  assert.doesNotMatch(POSTCARD_SHARED_CSS, /Roboto|Caveat Brush/u)
})
