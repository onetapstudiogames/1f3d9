import test from 'node:test'
import assert from 'node:assert/strict'
import { Script } from 'node:vm'
import { Hono } from 'hono'

process.env.DATABASE_URL = ''
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'

const { default: app } = await import('../src/index.ts')
const { appPagePurchaseLinks } = await import('../src/app-pages.ts')
const { POSTCARD_EDITION } = await import('../src/postcards/edition.ts')
const { POSTCARD_SEEN_ID, POSTCARD_WINDOW_CSS, POSTCARD_WINDOW_JS } = await import('../src/postcards/window-banner.ts')
const { setSeasonClockForTests } = await import('../src/season/clock.ts')
const { ANNOUNCEMENT_STORAGE_KEY, WINDOW_ANNOUNCEMENT, announcementIsActive } = await import('../src/window-client/announcement.ts')
const { windowPage } = await import('../src/window.ts')

// Decision 228, rules 17 to 20: what the window gains while the yearly postcard is open.
const OPENS = Date.parse(POSTCARD_EDITION.opensAt)
const CLOSES = Date.parse(POSTCARD_EDITION.closesAt)
const CLOSED_CSP = "default-src 'none'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; font-src 'none'; worker-src 'none'; manifest-src 'none'"
const PATHS = ['/window', '/window/talk', '/window/place/11', '/window/note/5', '/window/gazette?issue=7']

function windowApp(environment: Readonly<Record<string, string>>): Hono {
  const pages = new Hono()
  pages.use('*', appPagePurchaseLinks)
  const page = (c: Parameters<typeof windowPage>[0]) => windowPage(c, true, async () => null, environment, async () => false, true)
  pages.get('/window', page)
  pages.get('/window/:view', page)
  pages.get('/window/:kind/:id', page)
  return pages
}

async function served(at: number, path: string, environment: Readonly<Record<string, string>> = {}) {
  setSeasonClockForTests(() => at)
  try {
    const response = await windowApp(environment).request(path)
    assert.equal(response.status, 200, path)
    return { html: await response.text(), csp: response.headers.get('content-security-policy') }
  } finally {
    setSeasonClockForTests(null)
  }
}

const withoutPostcard = (html: string) => html
  .replace('  <link rel="stylesheet" href="/postcards/window.css">\n', '')
  .replace('  <script src="/postcards/window.js" defer></script>\n', '')
  .replace(/ {4}<section id="postcard-banner"[\s\S]*?<\/section>\n/u, '')
  .replace(/ {2}<dialog id="postcard-mail"[\s\S]*?<\/dialog>\n/u, '')

test('outside the dates the window has nothing of the postcard and its usual policy; inside it gains only these parts', async () => {
  for (const environment of [{}, { ADS_OPEN: 'on' }] as const) {
    for (const path of [...PATHS, ...PATHS.map(path => `${path}${path.includes('?') ? '&' : '?'}from=app`)]) {
      for (const at of [OPENS - 1, CLOSES]) {
        const closed = await served(at, path, environment)
        assert.doesNotMatch(closed.html, /postcard/iu, path)
        assert.equal(closed.csp, CLOSED_CSP, path)
      }
      for (const at of [OPENS, CLOSES - 1]) {
        const open = await served(at, path, environment)
        assert.equal(open.html.match(/id="postcard-banner"/gu)?.length, 1, path)
        assert.equal(open.html.match(/id="postcard-mail"/gu)?.length, 1, path)
        assert.equal(open.csp, CLOSED_CSP.replace("font-src 'none'", "font-src 'self'"), path)
        const stripped = withoutPostcard(open.html)
        assert.doesNotMatch(stripped, /postcard/iu, path)
      }
      // The same UTC day differs only in the postcard's own parts.
      const last = await served(CLOSES - 1, path, environment)
      const after = await served(CLOSES, path, environment)
      const day = (html: string) => html.slice(html.indexOf('<body>'))
        .replace(/<img data-season-icon[^>]*>/gu, '').replace(/<span class="city-slogan"[\s\S]*?<\/span>/u, '')
      assert.equal(day(withoutPostcard(last.html)), day(after.html), path)
    }
  }
})

test('the banner sits under the sign, above the row of buttons, and its files load after the window\'s own', async () => {
  const { html } = await served(OPENS, '/window', { ADS_OPEN: 'on' })
  const order = ['class="watch-state"', 'id="postcard-banner"', 'class="window-guide-links"', '</header>', 'data-ad-spot="window_top"', 'id="postcard-mail"', '</body>'].map(part => html.indexOf(part))
  assert.ok(order.every((at, index) => at > (order[index - 1] ?? 0)), order.join())
  assert.ok(html.includes('<link rel="stylesheet" href="/window.css">\n  <link rel="stylesheet" href="/postcards/window.css">\n'))
  assert.ok(html.includes('<script src="/window.js" defer></script>\n  <script src="/postcards/window.js" defer></script>\n'))
})

test('the banner and the envelope use the approved words, open /postcards, and carry no inline style or script', async () => {
  const { html } = await served(OPENS, '/window')
  const banner = /<section id="postcard-banner"[\s\S]*?<\/section>/u.exec(html)![0]
  const envelope = /<dialog id="postcard-mail"[\s\S]*?<\/dialog>/u.exec(html)![0]
  const words = (part: string) => part.replace(/<[^>]*>/gu, ' ').replace(/\s+/gu, ' ').trim()
  assert.equal(words(banner), "Yearly postcard from the city See your resident's 2026 Open it")
  assert.equal(words(envelope), "You've got mail! The city made a postcard about your resident's 2026. There's a free credit to give away at the end. Open it Later")
  for (const part of [banner, envelope]) {
    assert.doesNotMatch(part, /style=|<script|onclick|[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
    assert.ok([...part.matchAll(/href="([^"]*)"/gu)].every(match => match[1] === '/postcards'))
  }
  assert.match(envelope, /aria-modal="true" aria-labelledby="postcard-mail-title"/u)
})

test('in the Android app view both links keep from=app', async () => {
  const { html } = await served(OPENS, '/window?from=app')
  const links = [...html.matchAll(/href="(\/postcards(?!\/window)[^"]*)"/gu)].map(match => match[1])
  assert.deepEqual(links, ['/postcards?from=app', '/postcards?from=app', '/postcards?from=app'])
})

test('the holiday pop-up ends the moment the postcard opens, so the two never show at once', async () => {
  assert.equal(WINDOW_ANNOUNCEMENT!.endsAt, POSTCARD_EDITION.opensAt)
  assert.equal(announcementIsActive(OPENS - 1, WINDOW_ANNOUNCEMENT), true)
  assert.match((await served(OPENS - 1, '/window')).html, /data-announcement="holiday-release-2026-12"/u)
  for (const at of [OPENS, CLOSES - 1]) assert.doesNotMatch((await served(at, '/window')).html, /data-announcement=/u)
})

test('the script and stylesheet are served, valid, and remember the envelope in the announcements list', async () => {
  for (const [path, type, body] of [
    ['/postcards/window.css', 'text/css; charset=utf-8', POSTCARD_WINDOW_CSS],
    ['/postcards/window.js', 'text/javascript; charset=utf-8', POSTCARD_WINDOW_JS],
  ] as const) {
    const response = await app.request(path)
    assert.equal(response.status, 200, path)
    assert.equal(response.headers.get('content-type'), type)
    assert.equal(await response.text(), body)
    assert.doesNotMatch(body.replaceAll('http://www.w3.org/2000/svg', ''), /https?:|data:|@import|innerHTML/u)
  }
  assert.doesNotThrow(() => new Script(POSTCARD_WINDOW_JS))
  assert.equal(POSTCARD_SEEN_ID, 'postcards-2026')
  assert.ok(POSTCARD_WINDOW_JS.includes(`SEEN_KEY = ${JSON.stringify(ANNOUNCEMENT_STORAGE_KEY)}`))
  assert.ok(POSTCARD_WINDOW_JS.includes('SEEN_ID = "postcards-2026"'))
  // The postcard's own page puts the same id in the same list, so the window does not offer it again.
  const { POSTCARD_PAGE_JS } = await import('../src/postcards/client/page/index.ts')
  assert.ok(POSTCARD_PAGE_JS.includes(`const key = ${JSON.stringify(ANNOUNCEMENT_STORAGE_KEY)}`))
  assert.ok(POSTCARD_PAGE_JS.includes('"postcards-2026")))'))
  // Everything that moves is held back from visitors who ask for less motion.
  const still = POSTCARD_WINDOW_CSS.replace(/@media \(prefers-reduced-motion: no-preference\) \{[\s\S]*?\n\}/gu, '').replace(/@media \(prefers-reduced-motion: no-preference\)[^\n]*/gu, '')
  assert.doesNotMatch(still, /animation/u)
})
