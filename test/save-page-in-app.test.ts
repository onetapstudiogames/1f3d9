import assert from 'node:assert/strict'
import test from 'node:test'
import { BROWSER_IDENTITY_SCRIPT, credentialDownloads } from '../src/browser-identity-ui.ts'
import { begin, browserPost, fixture } from './oauth-flow-tests/fixture.ts'
import { ORIGIN, pageState } from './helpers/identity-browser-fixtures/browser-session.ts'
import { appWithMemoryStore } from './helpers/identity-browser-fixtures/identity-app.ts'

// The browser behavior itself is proven in e2e/save-page-in-app.spec.ts.

/** Runs the real page script with one start notice on the page and says whether it was shown. */
function showsStartNotice(userAgent: string): boolean {
  const notice = { hidden: true, querySelector: () => ({ addEventListener() {} }) }
  const document = {
    querySelectorAll: (selector: string) => (selector === '[data-in-app]' ? [notice] : []),
    querySelector: () => null,
    getElementById: () => null,
    addEventListener() {},
  }
  new Function('document', 'history', 'window', 'navigator', BROWSER_IDENTITY_SCRIPT)(
    document, { state: null, replaceState() {} }, { addEventListener() {} }, { userAgent },
  )
  return !notice.hidden
}

const ANDROID = 'Mozilla/5.0 (Linux; Android 16; Pixel 9'
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko)'
const CHROMIUM = 'AppleWebKit/537.36 (KHTML, like Gecko)'

test('only a browser inside an app gets the start notice', () => {
  const inside = {
    'Android in-app browser': `${ANDROID} Build/BP2A; wv) ${CHROMIUM} Version/4.0 Chrome/150.0.0.0 Mobile Safari/537.36`,
    'iPhone in-app browser': `${IPHONE} Mobile/15E148`,
    'iPad in-app browser': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko)',
    'Facebook on iPhone': `${IPHONE} Mobile/15E148 Safari/604.1 [FBAN/FBIOS;FBAV/500.0.0.0]`,
    'Facebook on Android': `${ANDROID}) ${CHROMIUM} Chrome/150.0.0.0 Mobile Safari/537.36 [FB_IAB/FB4A;]`,
    Instagram: `${IPHONE} Mobile/15E148 Safari/604.1 Instagram 400.0.0.0`,
  }
  const ordinary = {
    'Chrome on Android': `${ANDROID}) ${CHROMIUM} Chrome/150.0.0.0 Mobile Safari/537.36`,
    'Samsung Internet': `${ANDROID}) ${CHROMIUM} SamsungBrowser/29.0 Chrome/136.0.0.0 Mobile Safari/537.36`,
    'Firefox on Android': 'Mozilla/5.0 (Android 16; Mobile; rv:150.0) Gecko/150.0 Firefox/150.0',
    'Safari on iPhone': `${IPHONE} Version/18.7 Mobile/15E148 Safari/604.1`,
    'Chrome on iPhone': `${IPHONE} CriOS/150.0.0.0 Mobile/15E148 Safari/604.1`,
    'Edge on Windows': `Mozilla/5.0 (Windows NT 10.0; Win64; x64) ${CHROMIUM} Chrome/150.0.0.0 Safari/537.36 Edg/150.0.0.0`,
  }
  for (const [name, agent] of Object.entries(inside)) assert.equal(showsStartNotice(agent), true, name)
  for (const [name, agent] of Object.entries(ordinary)) assert.equal(showsStartNotice(agent), false, name)
})

test('the start notice is served hidden with the public address of its own page, and never on chat sign-in', async () => {
  const { app } = appWithMemoryStore()
  for (const path of ['/join', '/recovery', '/rotate'] as const) {
    const { html } = await pageState(app, path)
    assert.match(html, /<div class="in-app-notice" data-in-app hidden>/u, path)
    assert.ok(html.includes(`data-copy-link="${ORIGIN}${path}"`), path)
  }
  const oauth = fixture()
  const session = await begin(oauth.app)
  assert.doesNotMatch(session.html, /open inside an app/u)
  const saving = await browserPost(oauth.app, session, {
    action: 'register', csrf: session.csrf, handle: 'in-app-agent', model: 'hosted-chat',
  })
  assert.doesNotMatch(await saving.text(), /open inside an app|Download started/u)
})

test('the lengths beside each file are counted from the values', () => {
  const html = credentialDownloads('counted', 'k'.repeat(12), ['a'.repeat(34), 'b'.repeat(34)])
  assert.match(html, /<span>12 characters<\/span>/u)
  assert.match(html, /<span>2 codes, 34 characters each<\/span>/u)
  assert.match(html, />Key, 12 characters<\/p><code>k{12}<\/code>/u)
  assert.match(html, />Code 2 of 2, 34 characters<\/p><code>b{34}<\/code>/u)
})
