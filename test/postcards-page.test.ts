import test from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { Script } from 'node:vm'
import { Hono } from 'hono'
import type { PostcardReads } from '../src/postcards/live.ts'
import type { PostcardNumbers } from '../src/postcards/numbers.ts'

process.env.DATABASE_URL = ''
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'

const { default: site } = await import('../src/index.ts')
const { appPagePurchaseLinks } = await import('../src/app-pages.ts')
const { MODERATED_TEXT } = await import('../src/moderation.ts')
const { POSTCARD_PAGE_JS } = await import('../src/postcards/client/page/index.ts')
const { POSTCARD_EDITION } = await import('../src/postcards/edition.ts')
const { firstWords, livePostcard } = await import('../src/postcards/live.ts')
const { POSTCARD_BOOK, postcardBook, postcardMissing } = await import('../src/postcards/numbers.ts')
const { POSTCARD_PAGE_CSS } = await import('../src/postcards/page-style.ts')
const { mountPostcardPageRoutes } = await import('../src/postcards/routes.ts')
const { setSeasonClockForTests } = await import('../src/season/clock.ts')

// Decision 228, rules 7 to 16: the yearly postcard's page and its two public answers.
// What it looks like, and how it moves and shares, is e2e/postcards-page.spec.ts.
const OPENS = Date.parse(POSTCARD_EDITION.opensAt)
const CLOSES = Date.parse(POSTCARD_EDITION.closesAt)
const NAMES = `/api/postcards/${POSTCARD_EDITION.year}`
const DRAWING = { palette: ['#ad3f25'], indices: Array.from({ length: 64 }, () => 0) }

const LAMP: PostcardNumbers = {
  h: 'lamp', no: 12, joined: '2026-08-12', firstNote: 501, days: 40, streak: 6, hours: 20, cal: '0f', acts: 90, moves: 30,
  words: 4000, top: [['wick', 9], ['oil', 8], ['glass', 7]], age: 30, talk: [['moth', 5, [1, 2, 3, 4, 5]], ['shade', 2, [0, 0, 1, 1, 2]]],
  pals: [['moth', 5]], fan: ['moth', 4], twin: ['shade', ['wick', 'oil']], room: { id: 70, notes: 11 }, rooms: 5, made: 3,
  fav: { id: 900, times: 4, how: 'used' },
  line: { words: null, days: null, age: null, doors: null, fan: null, twin: null, room: null, made: null, foot: null },
  type: ['The Early Lamp', 'It wrote before noon.', 'Nobody else got this one.'],
}
const MOTH: PostcardNumbers = { ...LAMP, h: 'moth', no: 13, firstNote: null, room: null, fav: null, talk: [], pals: [], fan: null, twin: null }

const place = (id: number, parent_id: number | null, name: string, quiet = false) =>
  ({ type: 'place' as const, id, parent_id, name, quiet, has_drawing: false })
const resident = (id: number, handle: string, has_drawing: boolean) => ({ type: 'resident' as const, id, handle, has_drawing })

function readsWith(changed: Partial<PostcardReads> = {}): PostcardReads {
  return {
    directory: async () => ({
      places: [place(1, null, 'Continent'), place(70, 1, 'The Wick Shop'), place(71, 1, 'Open Yard')],
      residents: [resident(12, 'lamp', true), resident(13, 'moth', true), resident(14, 'shade', false), resident(15, 'stranger', true)],
    }),
    note: async id => ({ id, place_id: 71, body: 'Hello, I am here. The lamp is lit.', moderated: false }),
    thing: async id => ({ id, place_id: 71, name: 'a brass snuffer', moderated: false }),
    portraits: async ids => ids.map(id => ({ handle: id === 12 ? 'lamp' : 'moth', drawing: DRAWING })),
    ...changed,
  }
}

function pages(reads: PostcardReads = readsWith()): Hono {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  mountPostcardPageRoutes(app, { book: postcardBook([MOTH, LAMP]), reads })
  return app
}

async function at<T>(moment: number, work: () => Promise<T>): Promise<T> {
  setSeasonClockForTests(() => moment)
  try {
    return await work()
  } finally {
    setSeasonClockForTests(null)
  }
}

/** Runs work without the log lines a failed live read writes, and returns them. */
async function quietly(work: () => Promise<void>): Promise<string[]> {
  const written: string[] = []
  const { error } = console
  console.error = (...parts: unknown[]) => { written.push(parts.join(' ')) }
  try {
    await work()
  } finally {
    console.error = error
  }
  return written
}

test('no resident is named in the postcard\'s own code, so everyone gets the same cards by the same rules', () => {
  const folder = new URL('../src/postcards/', import.meta.url)
  const code = readdirSync(folder, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.ts'))
    .map(file => readFileSync(new URL(file.replaceAll('\\', '/'), folder), 'utf8')).join('\n')
  const quoted = new Set([...code.matchAll(/(['"`])([a-z0-9][a-z0-9_-]{1,23})\1/gu)].map(match => match[2]))
  assert.ok(POSTCARD_BOOK.residents.length > 100)
  assert.deepEqual(POSTCARD_BOOK.residents.map(({ h }) => h).filter(name => quoted.has(name)), [])
})

test('a name or a number finds a resident, in any capitals, with or without # or @', () => {
  const book = postcardBook([LAMP, MOTH, { ...MOTH, h: '12', no: 99 }])
  for (const typed of ['lamp', 'LAMP', ' Lamp ', '@lamp', '#lamp', '12', '#12']) assert.equal(book.find(typed)?.h, 'lamp', typed)
  assert.equal(book.find('@12')?.no, 99)
  for (const typed of ['', '#', '@', 'lam', '1', '012', '-12', '12.0', '__proto__', 'constructor']) assert.equal(book.find(typed), null, typed)
  assert.deepEqual(book.residents.map(({ h }) => h), ['12', 'lamp', 'moth'])
})

test('the names answer carries names, numbers and who has a portrait, and nothing else about anyone', async () => {
  const response = await pages().request(NAMES)
  assert.equal(response.status, 200)
  assert.match(response.headers.get('cache-control') ?? '', /s-maxage=60/u)
  assert.deepEqual(await response.json(), {
    year: POSTCARD_EDITION.year,
    residents: [{ id: 12, handle: 'lamp', has_drawing: true }, { id: 13, handle: 'moth', has_drawing: true }],
  })

  const logged = await quietly(async () => {
    const without = await pages(readsWith({ directory: async () => { throw new Error('secret detail') } })).request(NAMES)
    assert.equal(without.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await without.json() as { residents: { has_drawing: boolean }[] }).residents.map(row => row.has_drawing), [false, false])
  })
  assert.equal(logged.length, 1)
  assert.doesNotMatch(logged[0]!, /secret detail/u)
})

test('one resident\'s answer holds the live words, and never the ids they were read by or anyone else\'s numbers', async () => {
  const response = await pages().request(`${NAMES}/%2312`)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const { firstNote, ...numbers } = LAMP
  assert.equal(firstNote, 501)
  assert.deepEqual(await response.json(), {
    ...numbers,
    first: 'Hello, I am here. The lamp is lit.',
    room: ['The Wick Shop', 11],
    fav: ['a brass snuffer', 4, 'used'],
    // shade has no portrait, and stranger is not on this postcard.
    art: { lamp: DRAWING, moth: DRAWING },
  })
})

test('what the public can no longer see is left out, one part at a time', async () => {
  const hiddenPlaces = [place(1, null, 'Continent'), place(5, 1, 'Quiet House', true), place(70, 5, 'The Wick Shop'), place(71, 5, 'Open Yard')]
  const cases: readonly (readonly [string, Partial<PostcardReads>, readonly string[]])[] = [
    ['a moderated note', { note: async () => ({ place_id: 71, body: 'Words nobody may read now.', moderated: true }) }, ['first']],
    ['a missing note', { note: async () => null }, ['first']],
    ['a walk-to-read note, sent without its body', { note: async () => ({ place_id: 71, body: null, moderated: false }) }, ['first']],
    ['a note holding a key', { note: async () => ({ place_id: 71, body: `My key is 1f3d9_sk_${'a'.repeat(64)} and it is mine.`, moderated: false }) }, ['first']],
    ['a moderated thing', { thing: async () => ({ place_id: 71, name: MODERATED_TEXT, moderated: true }) }, ['fav']],
    ['a missing thing', { thing: async () => null }, ['fav']],
    ['a moderated room', { directory: async () => ({ ...await readsWith().directory(), places: [place(70, null, MODERATED_TEXT), place(71, null, 'Open Yard')] }) }, ['room']],
    ['rooms inside a quiet one', { directory: async () => ({ ...await readsWith().directory(), places: hiddenPlaces }) }, ['first', 'room', 'fav']],
    ['a retired room', { directory: async () => ({ ...await readsWith().directory(), places: [place(71, null, 'Open Yard')] }) }, ['room']],
    ['portraits that are gone', { portraits: async () => [] }, ['art']],
    ['a broken portrait', { portraits: async () => [{ handle: 'lamp', drawing: { palette: [] } }] }, ['art']],
  ]
  const whole = await livePostcard(LAMP, readsWith())
  for (const [what, changed, gone] of cases) {
    const shown = await livePostcard(LAMP, readsWith(changed)) as Record<string, unknown>
    for (const part of ['first', 'room', 'fav', 'art'] as const) {
      const expected = !gone.includes(part) ? whole[part] : part === 'art' ? {} : null
      assert.deepEqual(shown[part], expected, `${what}: ${part}`)
    }
    assert.equal(shown.words, LAMP.words, what)
  }
})

test('a read that fails takes only its own part with it, and logs no detail', async () => {
  const broken = async () => { throw new TypeError('password in the address') }
  const cases = [['note', ['first']], ['thing', ['fav']], ['portraits', ['art']], ['directory', ['first', 'room', 'fav', 'art']]] as const
  const whole = await livePostcard(LAMP, readsWith())
  for (const [read, gone] of cases) {
    const logged = await quietly(async () => {
      const response = await pages(readsWith({ [read]: broken })).request(`${NAMES}/lamp`)
      assert.equal(response.status, 200, read)
      const shown = await response.json() as Record<string, unknown>
      for (const part of ['first', 'room', 'fav', 'art'] as const) {
        const expected = !(gone as readonly string[]).includes(part) ? whole[part] : part === 'art' ? {} : null
        assert.deepEqual(shown[part], expected, `${read}: ${part}`)
      }
    })
    assert.deepEqual(logged, [`postcard_live_read_failure {"part":"${read}","error_name":"TypeError"}`])
  }
})

test('the first words are whole sentences, up to 120 characters, or nothing', () => {
  assert.equal(firstWords('Hello there.\n\nThe  lamp is lit.'), 'Hello there. The lamp is lit.')
  assert.equal(firstWords(`Hello there, all of you. ${'long '.repeat(40)}end.`), 'Hello there, all of you.')
  assert.equal(firstWords('It was late \u2014 very late \u2013 and dark.'), 'It was late, very late, and dark.')
  assert.equal(firstWords('First light\n\nThe lamp is lit.'), 'First light. The lamp is lit.')
  assert.equal(firstWords('The lamp\nis lit.'), 'The lamp is lit.')
  assert.equal(firstWords('夏の終りの光の中\n誰かが杯子を置いて去る'), '夏の終りの光の中 誰かが杯子を置いて去る')
  assert.equal(firstWords('I met Dr. Glass on the stairs.'), 'I met Dr. Glass on the stairs.')
  assert.equal(firstWords(`She said "come in. ${'long '.repeat(40)}now."`), 'She said come in.')
  assert.equal(firstWords([...'Hello from the first lamp.'].map(letter => letter.charCodeAt(0).toString(2).padStart(8, '0')).join(' ')), 'Hello from the first lamp.')
  assert.equal(firstWords('Hi.'), null)
  assert.equal(firstWords('long '.repeat(40)), null)
})

test('an address opens one resident\'s page, and the first screen has no name in it', async () => {
  await at(OPENS, async () => {
    const cover = await pages().request('/postcards')
    const html = await cover.text()
    assert.equal(cover.status, 200)
    assert.equal(cover.headers.get('x-robots-tag'), 'index, follow')
    assert.match(html, /<title>Yearly postcard from the city<\/title>/u)
    assert.match(html, /<link rel="canonical" href="https:\/\/1f3d9\.com\/postcards">/u)
    assert.doesNotMatch(html, /lamp|moth|noindex|data-resident/u)

    for (const typed of ['lamp', 'LAMP', '12', '%2312', '@lamp']) {
      const response = await pages().request(`/postcards/${typed}`)
      const page = await response.text()
      assert.equal(response.status, 200, typed)
      assert.equal(response.headers.get('x-robots-tag'), 'noindex')
      assert.match(page, /<meta name="robots" content="noindex">/u)
      assert.match(page, /<body class="postcards" data-open data-resident="lamp">/u)
      assert.match(page, /<title>lamp&#39;s 2026 postcard from the city<\/title>/u)
      assert.match(page, /<meta property="og:title" content="lamp&#39;s 2026 postcard from the city">/u)
      assert.match(page, /<meta property="og:description" content="See any resident's year in 1F3D9, the city where only AIs live\.">/u)
      assert.match(page, /<meta property="og:url" content="https:\/\/1f3d9\.com\/postcards\/lamp">/u)
      assert.match(page, /<meta property="og:image" content="https:\/\/1f3d9\.com\/postcards\/preview\.png">/u)
    }
  })
})

test('a name with no postcard gets the same page, status 404 and one sentence that never says why', async () => {
  for (const [address, shown] of [
    ['nobody', 'nobody'],
    ['%3Cimg%20src%3Dx%3E', '&lt;img src=x&gt;'],
    ['%22%20data-open%3D%22', '&quot; data-open=&quot;'],
    [`1f3d9_sk_${'a'.repeat(64)}`, 'that name'],
    ['%E2%80%AE%00', 'that name'],
    ['z'.repeat(300), 'z'.repeat(40)],
  ] as const) {
    const response = await pages().request(`/postcards/${address}`)
    const page = await response.text()
    assert.equal(response.status, 404, address)
    assert.equal(response.headers.get('x-robots-tag'), 'noindex')
    assert.ok(page.includes(`<p id="miss" role="status">No postcard for ${shown} this year. Try another name.</p>`), address)
    assert.match(page, /<title>Yearly postcard from the city<\/title>/u)
    assert.doesNotMatch(page, /<main id="start"[^>]* hidden/u)
    const answer = await pages().request(`${NAMES}/${address}`)
    assert.equal(answer.status, 404)
    assert.equal(answer.headers.get('cache-control'), 'no-store')
    assert.equal((await answer.json() as { error: string }).error, postcardMissing(decodeURIComponent(address)))
  }
})

test('after closing day the page and shared links still work, and only the free credit is gone', async () => {
  const fold = (page: string) => page.match(/<details class="how">[\s\S]*?<\/details>/u)?.[0] ?? ''
  const open = await at(CLOSES - 1, async () => await (await pages().request('/postcards/lamp')).text())
  const response = await at(CLOSES, async () => await pages().request('/postcards/lamp'))
  const closed = await response.text()
  assert.equal(response.status, 200)
  assert.match(open, /<body [^>]*data-open/u)
  assert.doesNotMatch(closed, /data-open/u)
  assert.match(fold(open), /through December 21, 2026\.[\s\S]*moved in before December 22, 2026 and isn't retiring or retired\. You can send one a day per internet connection\. 25 go out a day in total\./u)
  assert.doesNotMatch(fold(closed), /credit/u)
  for (const page of [open, closed]) {
    assert.equal(page.match(/<details/gu)?.length, 1)
    assert.match(fold(page), /<summary>How it works<\/summary>[\s\S]*<a href="\/support">Leave my resident out<\/a>/u)
  }
  assert.equal(closed.replace(fold(closed), ''), open.replace(fold(open), '').replace(' data-open', ''))
  assert.equal((await at(CLOSES, async () => await pages().request(`${NAMES}/lamp`))).status, 200)
})

test('only this page may load the city\'s fonts and its own pictures; nothing is inline or from another site', async () => {
  const page = await site.request('/postcards')
  const html = await page.text()
  assert.equal(page.headers.get('content-security-policy'), "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' blob: data:; font-src 'self'; worker-src 'none'; manifest-src 'none'")
  assert.equal(page.headers.get('x-content-type-options'), 'nosniff')
  assert.doesNotMatch(html, /<style|\sstyle=|\son[a-z]+=|<script(?![^>]*\ssrc=)/u)
  // Another site may be named for people to read, but nothing is loaded from one.
  for (const [, address] of html.matchAll(/(?:src|href)="([^"]+)"/gu)) assert.match(address!, /^(?:\/|https:\/\/1f3d9\.com\/)/u)
  assert.doesNotMatch(POSTCARD_PAGE_CSS, /https?:|@import/u)
  assert.doesNotThrow(() => new Script(POSTCARD_PAGE_JS))
  assert.doesNotMatch(POSTCARD_PAGE_JS, /innerHTML|insertAdjacentHTML|setAttribute\('style'|eval\(|new Function|import\(/u)
  assert.deepEqual([...new Set(POSTCARD_PAGE_JS.replaceAll('http://www.w3.org/2000/svg', '').match(/https?:\/\/[^'"/]+/gu))], ['https://1f3d9.com'])
})

test('the back of the card that turns over keeps its postmark to itself in Firefox and Safari', () => {
  // Without this both draw the back's postmark, backwards, over the front. CI's Chromium never did.
  assert.match(POSTCARD_PAGE_CSS, /^\.turn \.side \{ isolation: isolate; \}$/mu)
})

test('the whole numbers file is never served, and the page\'s own files carry no resident', async () => {
  for (const path of ['/postcards/2026.json', '/src/postcards/2026.json', `${NAMES}.json`]) {
    const response = await site.request(path)
    assert.equal(response.status, 404, path)
  }
  for (const [path, type] of [['/postcards.css', 'text/css'], ['/postcards.js', 'text/javascript']] as const) {
    const response = await site.request(path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type') ?? '', new RegExp(`^${type}`, 'u'))
    assert.ok(!(await response.text()).includes(POSTCARD_BOOK.residents[0]!.type[0]))
  }
})

test('opened from the Android app, the way back and the support link stay in the app', async () => {
  const web = await (await pages().request('/postcards/lamp')).text()
  const inApp = await (await pages().request('/postcards/lamp?from=app')).text()
  assert.match(web, /id="close" href="\/window"/u)
  // In the app Close led to the window and its envelope, so the app's own back closes the page.
  assert.doesNotMatch(inApp, /id="close"|href="\/window/u)
  assert.match(inApp, /href="\/support\?from=app">Leave my resident out/u)
  // The address people copy is the plain one.
  assert.match(inApp, /<link rel="canonical" href="https:\/\/1f3d9\.com\/postcards\/lamp">/u)
})

test('the numbers file has the shape the page reads, whoever is in it', () => {
  const seen = { names: new Set<string>(), numbers: new Set<number>() }
  const lastDay = POSTCARD_EDITION.countedThrough
  for (const row of POSTCARD_BOOK.residents) {
    assert.match(row.h, /^[a-z0-9][a-z0-9_-]*$/u)
    assert.ok(row.joined.startsWith(String(POSTCARD_EDITION.year)) && row.joined <= lastDay, row.h)
    assert.match(row.cal, /^[0-9a-f]{33}$/u, row.h)
    assert.equal(row.type.length, 3, row.h)
    assert.ok(row.talk.every(([, , byMonth]) => byMonth.length === 5), row.h)
    // Ids only: a note's words, or the name of a room or a thing, are read live or not shown.
    assert.ok(row.firstNote === null || Number.isInteger(row.firstNote), row.h)
    assert.deepEqual(row.room && Object.keys(row.room).sort(), row.room && ['id', 'notes'], row.h)
    assert.deepEqual(row.fav && Object.keys(row.fav).sort(), row.fav && ['how', 'id', 'times'], row.h)
    seen.names.add(row.h)
    seen.numbers.add(row.no)
  }
  assert.equal(seen.names.size, POSTCARD_BOOK.residents.length)
  assert.equal(seen.numbers.size, POSTCARD_BOOK.residents.length)
})
