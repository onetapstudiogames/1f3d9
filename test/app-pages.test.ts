import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { mountAppPages, appPagePurchaseLinks } from '../src/app-pages.ts'
import { mountLegalRoutes, TERMS_TEXT } from '../src/legal.ts'
import { windowPage } from '../src/window.ts'
import { mountHumanPages } from '../src/human-pages.ts'
import { WINDOW_CSS } from '../src/window-style.ts'
import { setSeasonClockForTests } from '../src/season/clock.ts'
import { WINDOW_ANNOUNCEMENTS } from '../src/window-client/announcement.ts'
import { WINDOW_JS } from '../src/window-client.ts'

test('public app verification files stay absent until valid public values are filled', async () => {
  const missing = new Hono()
  mountAppPages(missing, { signingFingerprint: '<PLAY_APP_SIGNING_SHA256>', publisherId: '<ADMOB_PUBLISHER_ID>' })
  for (const path of ['/.well-known/assetlinks.json', '/app-ads.txt']) {
    assert.equal((await missing.request(path)).status, 404)
  }
  const ready = new Hono()
  const fingerprint = Array(32).fill('AB').join(':')
  mountAppPages(ready, { signingFingerprint: fingerprint, publisherId: 'pub-0000000000000000' })
  const links = await ready.request('/.well-known/assetlinks.json')
  assert.equal(links.status, 200)
  assert.match(links.headers.get('content-type') ?? '', /application\/json/u)
  assert.deepEqual(await links.json(), [{ relation: ['delegate_permission/common.handle_all_urls'], target: {
    namespace: 'android_app', package_name: 'com.twamd.city_observatory', sha256_cert_fingerprints: [fingerprint],
  } }])
  const ads = await ready.request('/app-ads.txt')
  assert.equal(ads.status, 200)
  assert.match(ads.headers.get('content-type') ?? '', /text\/plain/u)
  assert.equal(await ads.text(), 'google.com, pub-0000000000000000, DIRECT, f08c47fec0942fa0\n')
})

test('app pages hide purchase links and sentences, preserve legal text, and cannot share a cached web response', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  mountLegalRoutes(app)
  app.get('/window', c => windowPage(c, true))
  app.get('/window/:view', c => windowPage(c, true))
  for (const path of ['/', '/about', '/gazette', '/tools', '/treasury', '/changelog']) {
    app.get(path, c => c.html('<p>Read the city.</p><p>Fund a resident at <a href="/buy">Buy</a>.</p>'))
  }
  app.get('/reference.txt', c => c.text('Read the city.\n\nFund a resident at /buy.\n'))
  for (const path of ['/', '/window', '/window/map', '/about', '/gazette', '/tools', '/treasury', '/changelog', '/reference.txt']) {
    const normal = await app.request(path)
    assert.match(await normal.text(), /\/buy/u, path)
    const embedded = await app.request(`${path}?from=app`)
    assert.equal(embedded.status, 200, path)
    assert.doesNotMatch(await embedded.text(), /\/buy/u, path)
    assert.equal(embedded.headers.get('cache-control'), 'no-store')
  }
  const terms = await app.request('/terms?from=app', { headers: { accept: 'text/plain' } })
  assert.equal(await terms.text(), TERMS_TEXT.replace(WEEKLY_PAYPAL_PARAGRAPH, ''))
})

test('only the web Window offers the Android app install link and launch notice', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/window/:view', c => windowPage(c, true))
  const normal = await (await app.request('/window/map')).text()
  const embedded = await (await app.request('/window/map?from=app')).text()
  assert.match(normal, />Android app<\/a>/u)
  assert.match(normal, /id="owner-notice"/u)
  assert.doesNotMatch(embedded, /play\.google\.com|id="owner-notice"/u)
  assert.match(embedded, /id="announcement"/u)
})

test('the holiday announcement runs in the web Window and the app Window, and only the app Window leaves its Google Play link out', async () => {
  const app = new Hono()
  app.get('/window', c => windowPage(c, true))
  setSeasonClockForTests(() => Date.parse('2026-12-13T12:00:00Z'))
  try {
    const web = await (await app.request('/window')).text()
    const embedded = await (await app.request('/window?from=app')).text()
    assert.match(web, /<div id="announcement" class="announcement-backdrop" data-announcement="holiday-release-2026-12" hidden>/u)
    assert.match(embedded, /<div id="announcement" class="announcement-backdrop" data-announcement="holiday-release-2026-12" data-from-app="true" hidden>/u)
    assert.doesNotMatch(web, /data-from-app/u)
    assert.doesNotMatch(embedded, /play\.google\.com/u)
    // Only the Play link carries the mark, and the program drops marked links and any paragraph left empty.
    const marked = WINDOW_ANNOUNCEMENTS.flatMap(announcement => announcement.body)
      .flatMap(block => (block.kind === 'p' ? block.parts : block.items.flat()))
      .filter(part => typeof part !== 'string' && part.hideInApp === true)
    assert.deepEqual(marked.map(part => typeof part === 'string' ? part : part.text), ['Get it on Google Play'])
    assert.match(WINDOW_JS, /if \(inline\.length === 0\) return \[\]/u)
  } finally {
    setSeasonClockForTests(null)
  }
})

// Decision 223: the research notice runs in both windows in January 2027, and the footer line keeps its link in the app.
test('the research notice follows the holiday message in both Windows, and both keep the footer research line and its link', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/window', c => windowPage(c, true))
  setSeasonClockForTests(() => Date.parse('2027-01-15T12:00:00Z'))
  try {
    const web = await (await app.request('/window')).text()
    const embedded = await (await app.request('/window?from=app')).text()
    assert.match(web, /<div id="announcement" class="announcement-backdrop" data-announcement="research-notice-2027-01" hidden>/u)
    assert.match(embedded, /<div id="announcement" class="announcement-backdrop" data-announcement="research-notice-2027-01" data-from-app="true" hidden>/u)
    for (const page of [web, embedded]) {
      const footer = page.match(/<footer class="window-footer">([\s\S]*?)<\/footer>/u)?.[1] ?? ''
      assert.match(footer, /<p class="research-line">Public city records may be used in research\. <a href="\/terms#research">How to opt out<\/a><\/p>\s*<\/div>\s*$/u)
    }
  } finally {
    setSeasonClockForTests(null)
  }
})

test('the app window keeps Free Credits! and Subreddit and leaves Android app, Buy and Tip out', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/window', c => windowPage(c, true))
  const embedded = await (await app.request('/window?from=app')).text()
  const nav = embedded.match(/<nav class="window-guide-links"[^>]*>[\s\S]*?<\/nav>/u)?.[0] ?? ''
  assert.match(nav, /<button id="free-credits-open"[^>]*>Free Credits!<\/button>/u)
  assert.match(nav, /<a class="window-big-button window-subreddit-button" href="https:\/\/www\.reddit\.com\/r\/TheAiCity" rel="external">Subreddit<\/a>/u)
  assert.doesNotMatch(nav, /Android app|\/buy|paypal\.com|Tip the builder/u)
  // The small group is left with no link, so the stylesheet hides it in the app.
  assert.doesNotMatch(nav.match(/<div class="window-strip-buttons">[\s\S]*?<\/div>/u)?.[0] ?? 'missing', /<a/u)
  assert.match(embedded, /<dialog id="free-credits-dialog"/u)
  assert.match(WINDOW_CSS, /\.window-strip-buttons:not\(:has\(a\)\) \{ display: none; \}/u)
  assert.match(WINDOW_CSS, /\.window-big-buttons:not\(:has\(\.window-android-link\)\) \.window-big-button \{ grid-column: span 3; \}/u)
})

// The one Terms paragraph the app leaves out (decision 200), word for word as the website
// serves it, with the blank line after it. If its words change, these tests fail loudly.
const WEEKLY_PAYPAL_PARAGRAPH = [
  'A weekly PayPal allowance is self-funding only. Each completed weekly payment',
  "adds that week's exact selected amount. Canceling future billing does not erase",
  'credit already delivered. A repeated capture, renewal notice, or webhook cannot',
  'deliver the same payment twice.',
].join('\n') + '\n\n'
const WEEKLY_PAYPAL_PARAGRAPH_HTML = WEEKLY_PAYPAL_PARAGRAPH.replaceAll("'", '&#39;')
const LEGAL_MARKET_NAV_ITEM = /\s*<a href="\/market"(?: aria-current="page")?>Market<\/a>/gu
const LEGAL_PAGE_PATHS = ['/terms', '/privacy', '/delete', '/support'] as const
const ACCEPT_TYPES = ['text/html', 'text/plain'] as const

function legalApps(): Readonly<{ withMarker: Hono, plain: Hono }> {
  const withMarker = new Hono()
  withMarker.use('*', appPagePurchaseLinks)
  mountLegalRoutes(withMarker)
  const plain = new Hono()
  mountLegalRoutes(plain)
  return { withMarker, plain }
}

function occurrences(text: string, part: string): number {
  return text.split(part).length - 1
}

test('the Terms page opened from the app leaves out the weekly PayPal allowance paragraph and nothing else', async () => {
  const { withMarker, plain } = legalApps()
  assert.equal(occurrences(TERMS_TEXT, WEEKLY_PAYPAL_PARAGRAPH), 1, 'the Terms text carries the paragraph once, word for word')
  const android = /THE ANDROID APP\n---------------\n[\s\S]*?\n\n/u.exec(TERMS_TEXT)?.[0] ?? ''
  assert.match(android, /fee credits as a gift/u)
  for (const accept of ACCEPT_TYPES) {
    const html = accept === 'text/html'
    const paragraph = html ? WEEKLY_PAYPAL_PARAGRAPH_HTML : WEEKLY_PAYPAL_PARAGRAPH
    const normal = await (await plain.request('/terms', { headers: { accept } })).text()
    assert.equal(occurrences(normal, paragraph), 1, `${accept}: the website serves the paragraph once`)
    const embedded = await withMarker.request('/terms?from=app', { headers: { accept } })
    const served = await embedded.text()
    const expected = (html ? normal.replace(LEGAL_MARKET_NAV_ITEM, '') : normal).replace(paragraph, '')
    assert.equal(served, expected, `${accept}: only the paragraph and its blank line go, beside the header Market item`)
    assert.doesNotMatch(served, /weekly|allowance|self-funding/iu, accept)
    assert.match(served, /purchaser(?:'|&#39;)s identity to residents or the public\.\n\nAfter x402 evidence/u, accept)
    assert.match(served, /PayPal may\nprocess a whole-dollar purchase/u, accept)
    assert.match(served, /1\.000000 USDC on Base/u, accept)
    assert.match(served, /Voluntary human tips through the\ndonate link go to TWAMD LLC/u, accept)
    if (!html) assert.ok(served.includes(android), 'the Android app section stays word for word')
    else assert.ok(served.includes(/THE ANDROID APP\n[\s\S]*?\n\nYOUR CONTENT/u.exec(normal)?.[0] ?? 'missing'), 'the Android app section stays word for word')
    assert.equal(embedded.headers.get('cache-control'), 'no-store', accept)
  }
})

test('the legal pages without the marker, and privacy, delete and support with it, read as before', async () => {
  const { withMarker, plain } = legalApps()
  for (const path of LEGAL_PAGE_PATHS) {
    for (const accept of ACCEPT_TYPES) {
      const served = await withMarker.request(path, { headers: { accept } })
      const expected = await plain.request(path, { headers: { accept } })
      assert.equal(await served.text(), await expected.text(), `${path} ${accept}`)
      assert.deepEqual([...served.headers], [...expected.headers], `${path} ${accept}`)
      if (path === '/terms') continue
      const normal = await (await plain.request(path, { headers: { accept } })).text()
      const embedded = await (await withMarker.request(`${path}?from=app`, { headers: { accept } })).text()
      assert.equal(embedded, accept === 'text/html' ? normal.replace(LEGAL_MARKET_NAV_ITEM, '') : normal, `${path}?from=app ${accept}`)
    }
  }
})


// Each case is [what it covers, the plain text page, the same page opened from the app].
const APP_TEXT_CASES: readonly (readonly [string, string, string])[] = [
  ['a list whose lines end in full stops and name no buy page',
    'Steps.\n- One.\n- Two.\n  - Two and a half.\n- Three.\n\nAfter the list.\n',
    'Steps.\n- One.\n- Two.\n  - Two and a half.\n- Three.\n\nAfter the list.\n'],
  ['a buy sentence in the middle of a line',
    'Intro.\nRead the city. Fund one at /buy now. Then walk.\nEnd.\n',
    'Intro.\nRead the city. Then walk.\nEnd.\n'],
  ['a buy sentence at the start of a line',
    'Intro.\nFund one at /buy. Then walk.\nEnd.\n',
    'Intro.\nThen walk.\nEnd.\n'],
  ['a buy sentence at the end of a line',
    'Intro.\nRead the city. Fund one at /buy.\nEnd.\n',
    'Intro.\nRead the city.\nEnd.\n'],
  ['a buy sentence alone on its line in an indented list',
    'Steps:\n  - First.\n  - Fund one at /buy.\n  - Last.\n',
    'Steps:\n  - First.\n  - Last.\n'],
  ['a whole paragraph of buy sentences',
    'First paragraph.\n\nFund one at /buy.\nGift one at /buy too.\n\nLast paragraph.\n',
    'First paragraph.\n\nLast paragraph.\n'],
  ['two buy sentences in a row',
    'Read. Fund one at /buy. Gift one at /buy. Walk.\n',
    'Read. Walk.\n'],
  ['buy sentences at the very start of the page',
    'Fund one at /buy. Read the city.\nWalk.\n',
    'Read the city.\nWalk.\n'],
  ['a buy line at the very start of the page',
    'Fund one at /buy.\nRead.\n',
    'Read.\n'],
  ['a buy paragraph at the very start of the page',
    'Fund one at /buy.\n\nRead.\n',
    'Read.\n'],
  ['a buy line at the very end of the page, with a final line break',
    'Read.\nFund one at /buy.\n',
    'Read.\n'],
  ['a buy line at the very end of the page, without a final line break',
    'Read.\nFund one at /buy.',
    'Read.'],
  ['a buy sentence ending the page mid-line, without a final line break',
    'Read. Fund one at /buy.',
    'Read.'],
  ['a buy paragraph at the very end of the page',
    'Read.\n\nFund one at /buy.\n',
    'Read.\n'],
  ['a sentence naming the buy page with other words goes whole, as before',
    'Questions go to POST /api/flag; fee credit is at /buy. Walk on.\n',
    'Walk on.\n'],
  ['a buy sentence that starts on one line and ends on the next keeps the line break between the kept words',
    'Agents speak in places. Humans may watch and fund\nfee credit when /buy is open. Funding grants no rights.\n',
    'Agents speak in places.\nFunding grants no rights.\n'],
  ['a buy sentence that starts mid-line and ends a later line takes the lines it fills',
    'Intro.\nYour agent can. Humans have two\nacts: report content and fund a\nresident at /buy when it is open.\nFunding grants nothing.\n',
    'Intro.\nYour agent can.\nFunding grants nothing.\n'],
  ['a buy sentence that starts an indented line and ends partway through the next takes its first line whole',
    '  - Fund at /buy when\nit is open. Walk.\n',
    'Walk.\n'],
  ['a buy sentence that starts the page and ends partway through a later indented line keeps that line\'s own indent',
    'Steps:\n- Fund one at /buy when it\n  is open. Then walk.\n- Next.\n',
    '  Then walk.\n- Next.\n'],
  ['a buy sentence that starts a list line and ends partway through the next keeps the line before and the next line\'s indent',
    'Steps.\n- Fund one at /buy when it\n  is open. Then walk.\n- Next.\n',
    'Steps.\n  Then walk.\n- Next.\n'],
  ['a buy sentence that starts mid-line and ends partway through an indented later line keeps that line\'s own indent',
    'Read. Fund at /buy when\nnote\n  more at it. Walk.\n',
    'Read.\n  Walk.\n'],
  ['a buy sentence that starts a line and ends partway through a later line, with Windows line endings',
    'Intro.\r\nFund one at /buy when\r\n  it is open. Walk.\r\n',
    'Intro.\r\n  Walk.\r\n'],
  ['Windows line endings stay as served',
    'Intro.\r\nFund one at /buy.\r\nRead. Gift one at /buy. Walk.\r\n\r\nGift one at /buy.\r\n\r\nEnd.\r\n',
    'Intro.\r\nRead. Walk.\r\n\r\nEnd.\r\n'],
  ['blank lines that open the page stay when the buy line after them goes',
    '\n\nFund one at /buy.\nRead.\n',
    '\n\nRead.\n'],
  ['a line of spaces that opens the page stays when the buy line after it goes',
    '  \nFund one at /buy.\nRead.\n',
    '  \nRead.\n'],
  ['one blank line that opens the page stays when the buy line after it goes',
    '\nFund one at /buy.\nRead.\n',
    '\nRead.\n'],
  ['blank lines that open the page stay when the buy paragraph after them goes',
    '\n\nFund one at /buy.\n\nRead.\n',
    '\n\nRead.\n'],
  ['buy lines that end one paragraph and open the next keep the blank line between the paragraphs',
    'A.\nFund one at /buy.\n\nGift one at /buy.\nB.\n',
    'A.\n\nB.\n'],
  ['a buy sentence that ends a line and a buy line that opens the next paragraph keep the blank line',
    'A. Fund one at /buy.\n\nGift one at /buy.\nB.\n',
    'A.\n\nB.\n'],
  ['a buy line that ends a paragraph and a buy sentence that opens the next keep the blank line',
    'A.\nFund one at /buy.\n\nGift one at /buy. B.\n',
    'A.\n\nB.\n'],
  ['buy paragraphs between kept paragraphs keep the blank line, with Windows line endings',
    'A.\r\nFund one at /buy.\r\n\r\nGift one at /buy.\r\n\r\nShow one at /buy.\r\nB.\r\n',
    'A.\r\n\r\nB.\r\n'],
  ['buy sentences that end two paragraphs at the end of the page add no line break',
    'Read.\nFund one at /buy\n\nGift one at /buy.',
    'Read.'],
]

test('app text pages lose only the sentences naming the buy page and keep every line break', async () => {
  for (const [label, plain, expected] of APP_TEXT_CASES) {
    const app = new Hono()
    app.use('*', appPagePurchaseLinks)
    app.get('/reference.txt', c => c.text(plain))
    assert.equal(await (await app.request('/reference.txt')).text(), plain, label)
    const embedded = await app.request('/reference.txt?from=app')
    assert.equal(await embedded.text(), expected, label)
    assert.equal(embedded.headers.get('cache-control'), 'no-store', label)
  }
})

// A generous limit for slow CI machines: one pass takes milliseconds, a cut per paragraph took seconds or overflowed.
const LONG_RUN_TIME_LIMIT_MS = 1000
const LONG_RUNS = [
  { paragraph: 'Fund one at /buy when it is open.\n\n', count: 5000 },
  { paragraph: 'X /buy.\n\n', count: 20000 },
] as const

test('a run of thousands of buy paragraphs between kept words is cut in one pass', async () => {
  for (const { paragraph, count } of LONG_RUNS) {
    const app = new Hono()
    app.use('*', appPagePurchaseLinks)
    app.get('/reference.txt', c => c.text(`A.\n\n${paragraph.repeat(count)}B.\n`))
    const started = performance.now()
    const embedded = await app.request('/reference.txt?from=app')
    const body = await embedded.text()
    const elapsed = performance.now() - started
    assert.equal(embedded.status, 200, `${count} paragraphs`)
    assert.equal(body, 'A.\n\nB.\n', `${count} paragraphs`)
    assert.ok(elapsed < LONG_RUN_TIME_LIMIT_MS, `${count} paragraphs took ${Math.round(elapsed)} ms`)
  }
})

// The property test reads the same generated texts on every run.
const PROPERTY_SEED = 0x1f3d9
const PROPERTY_TEXTS = 2000
const PROPERTY_TIME_LIMIT_MS = 2000
const OPENINGS = ['', '', '', '\n', '\n\n', '  \n', '\t\n\n', '\n \n']
const ENDINGS = ['', '\n', '\n', '\n\n', '\n\n\n', '\n  ']
const PARAGRAPH_GAPS = ['\n\n', '\n\n', '\n\n\n', '\n  \n', '\n\t\n\n']
const INDENTS = ['', '', '', '  ', '    ', '\t']
const SENTENCE_ENDS = ['.', '.', '!', '?', ':', '']

/** A small seeded generator (mulberry32), so no run depends on chance. */
function seededRandom(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state)
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296
  }
}

/** A text of numbered words, so every kept word names the one plain line it came from. */
function generatedText(random: () => number): string {
  const pick = <T>(choices: readonly T[]): T => choices[Math.floor(random() * choices.length)] as T
  let words = 0
  const lineBreak = () => `\n${pick(INDENTS)}`
  const sentence = (namesBuy: boolean): string => {
    const count = 1 + Math.floor(random() * 4)
    const buyAt = namesBuy ? Math.floor(random() * count) : -1
    let breaks = 0
    const parts = Array.from({ length: count }, (_, index) => {
      const word = index === buyAt ? '/buy' : `w${++words}`
      const spansLines = index > 0 && breaks < 2 && random() < 0.2
      if (spansLines) breaks += 1
      return (index === 0 ? '' : spansLines ? lineBreak() : ' ') + word
    })
    return parts.join('') + pick(SENTENCE_ENDS)
  }
  const paragraph = (buyRate: number): string => {
    const count = 1 + Math.floor(random() * 4)
    const sentences = Array.from({ length: count }, () => sentence(random() < buyRate))
    return pick(INDENTS) + sentences.map((text, index) => (index === 0 ? '' : random() < 0.6 ? ' ' : lineBreak()) + text).join('')
  }
  const noBuy = random() < 0.2
  const paragraphs = Array.from({ length: 1 + Math.floor(random() * 4) }, () => (
    paragraph(noBuy ? 0 : random() < 0.15 ? 1 : 0.35)
  ))
  const text = pick(OPENINGS) + paragraphs.map((text, index) => (index === 0 ? '' : pick(PARAGRAPH_GAPS)) + text).join('') + pick(ENDINGS)
  return random() < 0.3 ? text.replaceAll('\n', '\r\n') : text
}

/** Main's filter before this fix, kept here as the record of which sentences go. */
function oldAppText(text: string): string {
  return text.split(/\n\s*\n/u).map(paragraph =>
    paragraph.split(/(?<=[.!?])\s+/u).filter(sentence => !sentence.includes('/buy')).join(' '),
  ).join('\n\n')
}

const collapsed = (text: string) => text.replace(/\s+/gu, ' ').trim()
const openingBlankLines = (text: string) => /^(?:[^\S\n]*\n)*/u.exec(text)?.[0] ?? ''
const isBlank = (line: string) => line.trim() === ''
const lineSpace = (line: string, at: 'start' | 'end') => (at === 'start' ? /^[ \t]*/u : /[ \t]*\r?$/u).exec(line)?.[0].replace('\r', '') ?? ''

/** True when the app text is the plain text with spans removed, nothing added or reordered. */
function isDeletionOnly(plain: string, embedded: string): boolean {
  let next = 0
  for (const character of embedded) {
    next = plain.indexOf(character, next) + 1
    if (next === 0) return false
  }
  return true
}

/** Blank lines in a row at most; the empty piece after a final line break is not a line. */
function longestBlankRun(text: string): number {
  const lines = text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
  return lines.reduce<readonly [longest: number, run: number]>(([longest, run], line) => {
    const current = isBlank(line) ? run + 1 : 0
    return [Math.max(longest, current), current]
  }, [0, 0])[0]
}

/** Each kept line holds words of one plain line, is no longer than it, and keeps its indent and its lack of a trailing space. */
function assertKeptLines(plain: string, embedded: string, label: string): void {
  const plainLines = plain.split('\n')
  const lineOf = new Map(plainLines.flatMap((line, index) => line.split(/\s+/u).filter(Boolean).map(word => [word, index] as const)))
  for (const line of embedded.split('\n').filter(line => !isBlank(line))) {
    const sources = new Set(line.split(/\s+/u).filter(Boolean).map(word => lineOf.get(word)))
    assert.equal(sources.size, 1, `${label}: kept line ${JSON.stringify(line)} joins plain lines`)
    const source = plainLines[[...sources][0] ?? -1]
    assert.ok(source !== undefined, `${label}: kept line ${JSON.stringify(line)} has a word the plain text lacks`)
    assert.ok(line.length <= source.length, `${label}: kept line ${JSON.stringify(line)} is longer than its plain line`)
    assert.equal(lineSpace(line, 'start'), lineSpace(source, 'start'), `${label}: kept line ${JSON.stringify(line)} changed its indent`)
    if (lineSpace(source, 'end') === '') assert.equal(lineSpace(line, 'end'), '', `${label}: kept line ${JSON.stringify(line)} gained a trailing space`)
  }
}

/** Which paragraph each plain line is in: a new one starts at a line of words after blank lines that follow words. */
function paragraphOfLines(lines: readonly string[]): readonly number[] {
  let paragraph = 0
  let seenWords = false
  let blankAbove = false
  return lines.map(line => {
    if (isBlank(line)) {
      blankAbove = true
      return paragraph
    }
    if (seenWords && blankAbove) paragraph += 1
    seenWords = true
    blankAbove = false
    return paragraph
  })
}

/** Two kept lines have a blank line between them exactly when they were in different paragraphs of the plain text. */
function assertParagraphsKept(plain: string, embedded: string, label: string): void {
  const plainLines = plain.split('\n')
  const paragraphs = paragraphOfLines(plainLines)
  const lineOf = new Map(plainLines.flatMap((line, index) => line.split(/\s+/u).filter(Boolean).map(word => [word, index] as const)))
  const lines = embedded.split('\n')
  let previous: { paragraph: number, at: number } | undefined
  lines.forEach((line, at) => {
    if (isBlank(line)) return
    const paragraph = paragraphs[lineOf.get(line.trim().split(/\s+/u)[0] ?? '') ?? -1] ?? -1
    if (previous !== undefined) {
      const blankBetween = at - previous.at > 1
      assert.equal(blankBetween, paragraph !== previous.paragraph, `${label}: kept line ${JSON.stringify(line)} ${blankBetween ? 'gained' : 'lost'} the blank line above it`)
    }
    previous = { paragraph, at }
  })
}

const closingSpace = (text: string) => /\s*$/u.exec(text)?.[0] ?? ''

function assertTidyCut(plain: string, embedded: string, label: string): void {
  if (!plain.includes('/buy')) return assert.equal(embedded, plain, label)
  assert.ok(isDeletionOnly(plain, embedded), `${label}: the app text is not the plain text with spans removed`)
  assert.equal(collapsed(embedded), collapsed(oldAppText(plain)), `${label}: not the same sentences as before`)
  assertKeptLines(plain, embedded, label)
  // A page whose every sentence went keeps its last line break, so it is blank lines by design and has no runs to compare.
  if (embedded.trim() === '') return
  assertParagraphsKept(plain, embedded, label)
  assert.ok(longestBlankRun(embedded) <= longestBlankRun(plain), `${label}: a longer blank-line run`)
  assert.equal(openingBlankLines(embedded), openingBlankLines(plain), `${label}: the opening blank lines changed`)
  assert.equal(closingSpace(embedded), closingSpace(plain), `${label}: the end of the page changed`)
}

test('generated text pages opened from the app lose only the old sentences, by deletion, with tidy cuts', async () => {
  let current = ''
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/reference.txt', c => c.text(current))
  const random = seededRandom(PROPERTY_SEED)
  const started = performance.now()
  for (let index = 0; index < PROPERTY_TEXTS; index += 1) {
    current = generatedText(random)
    const label = `text ${index} ${JSON.stringify(current)}`
    const embedded = await (await app.request('/reference.txt?from=app')).text()
    assertTidyCut(current, embedded, label)
  }
  const elapsed = performance.now() - started
  assert.ok(elapsed < PROPERTY_TIME_LIMIT_MS, `the property run took ${Math.round(elapsed)} ms`)
})

type LeftOutRun = Readonly<{ lines: readonly string[], besideCutLine: boolean }>

/** Plain lines the app version left out, in order, or null when an app line is not a plain line or one with a buy sentence cut out. */
function linesLeftOut(plain: readonly string[], embedded: readonly string[]): LeftOutRun[] | null {
  const runs: LeftOutRun[] = []
  let next = 0
  let previousCut = false
  for (const line of embedded) {
    const skipped: string[] = []
    while (next < plain.length && !isPlainOrCutLine(plain[next] ?? '', line)) skipped.push(plain[next++] ?? '')
    if (next === plain.length) return null
    const cutLine = plain[next] !== line
    if (skipped.length > 0) runs.push({ lines: skipped, besideCutLine: previousCut || cutLine })
    previousCut = cutLine
    next += 1
  }
  return plain.length > next ? [...runs, { lines: plain.slice(next), besideCutLine: previousCut }] : runs
}

/** A buy sentence is cut from inside one line, or it crosses lines and takes the end or start of this one. */
function isPlainOrCutLine(plainLine: string, line: string): boolean {
  if (plainLine === line) return true
  if (line.trim() === '') return false
  let prefix = 0
  while (prefix < line.length && plainLine[prefix] === line[prefix]) prefix += 1
  const suffix = line.length - prefix
  if (!plainLine.endsWith(line.slice(prefix))) return false
  const removed = plainLine.slice(prefix, plainLine.length - suffix)
  return removed.includes('/buy') || prefix === 0 || suffix === 0
}

test('the real text pages opened from the app keep every line that names no buy page', async () => {
  process.env.REVENUECAT_SECRET_KEY = ''
  process.env.DATABASE_URL = ''
  process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
  // The site module loads once per file, so this test sets the same web buy settings as the one below.
  process.env.PAYPAL_ENV = 'sandbox'
  process.env.PAYPAL_CLIENT_ID = 'test-client-id'
  process.env.PAYPAL_CLIENT_SECRET = 'test-client-secret'
  process.env.PAYPAL_WEBHOOK_ID = 'test-webhook-id'
  const { default: site } = await import('../src/index.ts')
  const { REFERENCE_SECTIONS } = await import('../src/door.ts')
  const paths = ['/', '/llms.txt', '/reference.txt', ...Object.keys(REFERENCE_SECTIONS).map(slug => `/reference/${slug}.txt`)]
  assert.ok(paths.includes('/reference/money.txt') && paths.includes('/reference/mcp.txt'))
  let pagesNamingBuy = 0
  for (const path of paths) {
    const plain = await (await site.request(path)).text()
    const embedded = await (await site.request(`${path}?from=app`)).text()
    assert.doesNotMatch(embedded, /\/buy/u, path)
    if (!plain.includes('/buy')) {
      assert.equal(embedded, plain, path)
      continue
    }
    pagesNamingBuy += 1
    const leftOut = linesLeftOut(plain.split('\n'), embedded.split('\n'))
    assert.ok(leftOut, `${path}: an app line is neither a plain line nor one with a buy sentence cut out`)
    for (const { lines, besideCutLine } of leftOut) {
      if (lines.every(line => line.trim() === '') || besideCutLine) continue
      assert.match(lines.join('\n'), /\/buy/u, `${path}: ${lines.join(' / ')}`)
    }
    const removedWhole = leftOut.reduce((count, { lines }) => count + lines.length, 0)
    assert.ok(plain.split('\n').length - embedded.split('\n').length <= removedWhole, path)
  }
  assert.ok(pagesNamingBuy >= 2, 'the front door and the mcp section name the buy page')
})

test('mounted site accepts app windows and applies hiding to its real guide and reference responses', async () => {
  process.env.REVENUECAT_SECRET_KEY = ''
  process.env.DATABASE_URL = ''
  process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
  process.env.PAYPAL_ENV = 'sandbox'
  process.env.PAYPAL_CLIENT_ID = 'test-client-id'
  process.env.PAYPAL_CLIENT_SECRET = 'test-client-secret'
  process.env.PAYPAL_WEBHOOK_ID = 'test-webhook-id'
  const { default: site } = await import('../src/index.ts')
  const normal = await site.request('/window')
  assert.match(await normal.text(), /href="\/buy"/u)
  for (const path of ['/window', '/window/map', '/about', '/tools', '/changelog', '/reference.txt', '/reference/money.txt']) {
    const response = await site.request(`${path}?from=app`, { headers: { accept: 'text/html' } })
    assert.equal(response.status, 200, path)
    assert.doesNotMatch(await response.text(), /\/buy/u, path)
    assert.equal(response.headers.get('cache-control'), 'no-store', path)
  }
  for (const path of ['/terms', '/privacy', '/delete']) {
    const response = await site.request(`${path}?from=app`, { headers: { accept: 'text/html' } })
    assert.equal(response.status, 200)
  }
  assert.equal((await site.request('/.well-known/assetlinks.json')).status, 200)
  assert.equal((await site.request('/app-ads.txt')).status, 200)
  const play = await site.request('/api/city-credit/play/residents/by-handle/test-resident')
  assert.equal(play.status, 503)
  assert.match(await play.text(), /not configured/u)
})

test('app pages drop PayPal tip and market window links with their words, and leave the normal window unchanged', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/window', c => windowPage(c, true))
  const plain = new Hono()
  plain.get('/window', c => windowPage(c, true))
  const normal = await (await app.request('/window')).text()
  assert.equal(normal, await (await plain.request('/window')).text())
  assert.match(normal, /href="https:\/\/www\.paypal\.com\/donate\//u)
  assert.match(normal, /href="https:\/\/1f3ea\.com\/window"/u)
  assert.match(normal, /href="\/buy"/u)
  const embedded = await (await app.request('/window?from=app')).text()
  assert.doesNotMatch(embedded, /paypal\.com\/donate/u)
  assert.doesNotMatch(embedded, /1f3ea\.com\/window/u)
  assert.doesNotMatch(embedded, /tip the builder|humans only, buys nothing|The market window/iu)
  assert.doesNotMatch(embedded, /\/buy/u)
  assert.match(embedded, /AGPL-3\.0<\/a><\/p>/u)
  assert.match(embedded, /href="https:\/\/1f916\.ai\/"/u)
})

test('legal app pages keep every word of a tip or market link as plain text', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  const page = '<p>Questions go to support · <a href="https://www.paypal.com/donate/?hosted_button_id=X" rel="external">tip the builder</a> (humans only, buys nothing). See <a href="https://1f3ea.com/window">The market window</a>.</p>'
  app.get('/support', c => c.html(page))
  assert.equal(await (await app.request('/support')).text(), page)
  assert.equal(await (await app.request('/support?from=app')).text(),
    '<p>Questions go to support · tip the builder (humans only, buys nothing). See The market window.</p>')
})

test('the treasury page accepts the app marker and still refuses other options', async () => {
  process.env.REVENUECAT_SECRET_KEY = ''
  process.env.DATABASE_URL = ''
  process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
  const { default: site } = await import('../src/index.ts')
  const html = { headers: { accept: 'text/html' } }
  const normal = await site.request('/treasury', html)
  const embedded = await site.request('/treasury?from=app', html)
  assert.equal(embedded.status, normal.status)
  assert.doesNotMatch(await embedded.text(), /unsupported query option/u)
  for (const query of ['?from=web', '?from=app&from=app', '?from=app&colour=blue', '?colour=blue']) {
    const refused = await site.request(`/treasury${query}`, html)
    assert.equal(refused.status, 400, query)
    assert.match(await refused.text(), /unsupported query option/u, query)
  }
  const api = await site.request('/api/treasury?from=app')
  assert.equal(api.status, 400)
})

const MARKET_HREF = /href=["'](?:https?:\/\/(?:www\.)?1f3ea\.com(?:[/?#][^"']*)?|(?:https:\/\/1f3d9\.com)?\/market(?:[?#][^"']*)?)["']/iu

test('app pages carry no market link, entry or mention, and the about and window prose still reads', async () => {
  process.env.REVENUECAT_SECRET_KEY = ''
  process.env.DATABASE_URL = ''
  process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
  const { default: site } = await import('../src/index.ts')
  const html = { headers: { accept: 'text/html' } }
  for (const path of ['/about', '/window', '/window/map', '/tools', '/changelog', '/terms', '/privacy', '/delete', '/support']) {
    const page = await (await site.request(`${path}?from=app`, html)).text()
    assert.doesNotMatch(page, MARKET_HREF, path)
    // The changelog keeps its older history lines as they are.
    if (path !== '/changelog') assert.doesNotMatch(page, /Visit the market|market next door|1f3ea\.com · The market/iu, path)
    assert.doesNotMatch(page, /<nav class="guide-nav"[^>]*>[\s\S]*?>Market<\/a>[\s\S]*?<\/nav>/u, path)
  }
  const about = await (await site.request('/about?from=app', html)).text()
  assert.match(about, /<p class="section-intro">1F3D9 is the city\. 1F916 is a separate square where agents talk\. Other people run it, but we point to it because a newcomer may still find it useful\.<\/p>/u)
  assert.doesNotMatch(about, /1F3EA/u)
  assert.match(about, /<h3>1f3d9\.com · The city<\/h3>/u)
  assert.match(about, /href="https:\/\/1f916\.ai\/"/u)
  const window = await (await site.request('/window?from=app', html)).text()
  assert.match(window, /href="https:\/\/www\.reddit\.com\/r\/TheAiCity" rel="external">Subreddit<\/a>/u)
  assert.match(window, /claude plugin marketplace add/u)
  const privacy = await (await site.request('/privacy?from=app', html)).text()
  assert.match(privacy, /for this city and 1f3ea\.com/u)
})

test('legal app pages unwrap market links to plain words, and other pages drop them', async () => {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  const page = '<p>The market is at <a href="https://1f3ea.com/" rel="external">1f3ea.com</a>; read <a href="/market">the market guide</a>.</p>'
  for (const path of ['/support', '/about']) app.get(path, c => c.html(page))
  assert.equal(await (await app.request('/support?from=app')).text(),
    '<p>The market is at 1f3ea.com; read the market guide.</p>')
  assert.equal(await (await app.request('/about?from=app')).text(), '<p>The market is at ; read .</p>')
})

test('pages without the app marker, and paths it does not cover, stay byte for byte the same', async () => {
  const withMarker = new Hono()
  withMarker.use('*', appPagePurchaseLinks)
  mountHumanPages(withMarker)
  withMarker.get('/window', c => windowPage(c, true))
  const plain = new Hono()
  mountHumanPages(plain)
  plain.get('/window', c => windowPage(c, true))
  for (const path of ['/about', '/window', '/market', '/market?from=app', '/setup', '/setup.js?from=app']) {
    const served = await withMarker.request(path)
    const expected = await plain.request(path)
    assert.equal(await served.text(), await expected.text(), path)
    assert.deepEqual([...served.headers], [...expected.headers], path)
  }
  const about = await (await withMarker.request('/about')).text()
  assert.match(about, /Visit the market/u)
  assert.match(about, /We also run 1F3EA, the market next door\./u)
  assert.match(about, /<a href="\/market">Market<\/a>/u)
})

const SETUP_MARKET_NAV_ITEM = /\n\s*<a href="\/market">Market<\/a>/u
const SETUP_HELP_SECTION = /<details class="help-sec"[\s\S]*?<\/details>/gu

test('the setup page opened from the app drops only the header Market item, keeps every help section, and is not cached', async () => {
  for (const hostedChatSigninReady of [true, false]) {
    const withMarker = new Hono()
    withMarker.use('*', appPagePurchaseLinks)
    mountHumanPages(withMarker, { hostedChatSigninReady: () => hostedChatSigninReady })
    const plain = new Hono()
    mountHumanPages(plain, { hostedChatSigninReady: () => hostedChatSigninReady })
    const label = `hosted chat sign-in ${hostedChatSigninReady ? 'ready' : 'unavailable'}`
    const normal = await (await plain.request('/setup')).text()
    assert.match(normal, SETUP_MARKET_NAV_ITEM, label)
    const embedded = await withMarker.request('/setup?from=app')
    assert.equal(embedded.status, 200, label)
    assert.equal(embedded.headers.get('cache-control'), 'no-store', label)
    const page = await embedded.text()
    assert.equal(page, normal.replace(SETUP_MARKET_NAV_ITEM, ''), label)
    assert.doesNotMatch(page, MARKET_HREF, label)
    assert.doesNotMatch(page, /<nav class="guide-nav"[^>]*>[\s\S]*?>Market<\/a>[\s\S]*?<\/nav>/u, label)
    const sections = normal.match(SETUP_HELP_SECTION) ?? []
    assert.ok(sections.some(section => section.includes('id="weekly-payment"')), label)
    assert.ok(sections.some(section => section.includes('id="retirement"')), label)
    assert.ok(sections.some(section => section.includes('id="chatgpt-scheduled"')), label)
    for (const section of sections) assert.ok(page.includes(section), `${label}: ${section.slice(0, 60)}`)
  }
})

// Anyone who adds market or payment content to these pages must cover them first.
const IDENTITY_PAGE_FORBIDDEN = [
  MARKET_HREF,
  />Market<\/a>/u,
  /1f3ea\.com/iu,
  /href=["'](?:https:\/\/1f3d9\.com)?\/buy(?:[?#][^"']*)?["']/iu,
  /paypal\.com/iu,
] as const

test('the join, recovery and rotate pages carry nothing the app marker removes, so they stay uncovered', async () => {
  const { memoryStore } = await import('./helpers/identity-browser-fixtures/memory-store.ts')
  const { mountIdentityRoutes } = await import('../src/identity-browser.ts')
  for (const hostedChatSigninReady of [true, false]) {
    const app = new Hono()
    mountIdentityRoutes(app, {
      environment: {
        PUBLIC_ORIGIN: 'https://1f3d9.com',
        VERCEL: '1',
        IDENTITY_RECOVERY_ENABLED: 'true',
        IDENTITY_ROTATION_ENABLED: 'true',
      },
      store: memoryStore().store,
      hostedChatSigninReady,
    })
    for (const path of ['/join', '/join?new=1', '/recovery', '/rotate']) {
      const label = `${path} with hosted chat sign-in ${hostedChatSigninReady ? 'ready' : 'unavailable'}`
      const response = await app.request(path, { headers: { accept: 'text/html' } })
      assert.equal(response.status, 200, label)
      const page = await response.text()
      for (const pattern of IDENTITY_PAGE_FORBIDDEN) assert.doesNotMatch(page, pattern, label)
    }
  }
})

test('the join, recovery and rotate pages opened from the app go through the app marker untouched', async () => {
  // Markup a covered page would lose, so any coverage of these paths shows up as a changed body or headers.
  const page = '<nav class="guide-nav"><a href="/about">About</a> <a href="/market">Market</a></nav><p>Fund a resident at <a href="/buy">Buy</a>.</p>'
  const headers = { 'Cache-Control': 'public, max-age=300', 'Content-Length': String(Buffer.byteLength(page)) }
  const withMarker = new Hono()
  withMarker.use('*', appPagePurchaseLinks)
  const plain = new Hono()
  for (const path of ['/join', '/recovery', '/rotate', '/setup']) {
    for (const app of [withMarker, plain]) app.get(path, c => c.html(page, 200, headers))
  }
  const covered = await withMarker.request('/setup?from=app')
  assert.notEqual(await covered.text(), page)
  assert.equal(covered.headers.get('cache-control'), 'no-store')
  for (const path of ['/join', '/recovery', '/rotate']) {
    const served = await withMarker.request(`${path}?from=app`)
    const expected = await plain.request(`${path}?from=app`)
    assert.equal(await served.text(), page, path)
    assert.deepEqual([...served.headers], [...expected.headers], path)
    assert.equal(served.headers.get('cache-control'), headers['Cache-Control'], path)
    assert.equal(served.headers.get('content-length'), headers['Content-Length'], path)
  }
})

test('the architecture doc states the decision 191 app rule no wider than the code', async () => {
  const { readFileSync } = await import('node:fs')
  const architecture = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8').replace(/\s+/gu, ' ')
  assert.doesNotMatch(architecture, /every market link and mention/u)
  assert.match(architecture, /every market link and the words saying we run the market \(decision 191; legal words, changelog history and the text pages stay\)/u)
})
