import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import { appPagePurchaseLinks } from '../src/app-pages.ts'
import {
  AD_PANEL_SPOTS,
  AD_PLACE_NOTE,
  WINDOW_ADVERTISE_LINK_HTML,
  WINDOW_FOOTER_ADS_HTML,
  WINDOW_FOOTER_CLOSED_HTML,
} from '../src/ad-window.ts'
import { AD_SHOWING_COUNTS_PRIVACY, mountLegalRoutes, PRIVACY_TEXT, privacyText } from '../src/legal.ts'
import { setSeasonClockForTests } from '../src/season/clock.ts'
import { windowPage } from '../src/window.ts'
import { WINDOW_ANDROID_LINK_HTML } from '../src/window-page.ts'

// Decision 227: what the window and Privacy show with the shop open, and that nothing changes
// with it closed or in the Android app's view.

// An ordinary day: the yearly postcard's parts have their own test (postcards-window.test.ts).
setSeasonClockForTests(() => Date.parse('2026-07-08T12:00:00Z'))

const OPEN = Object.freeze({ ADS_OPEN: 'on' })
const PATHS = ['/window', '/window/map', '/window/talk', '/window/place/11', '/window/gazette?issue=7', '/window/note/5']
// Anything only the shop adds to a window page.
const AD_MARKS = [/ad-spot/u, /data-ad-spot/u, /\/ad\//u, /window-advertise-link/u, />Advertise</u, /Advertise here/u, /sold by TWAMD/u]

function windowApp(environment: Readonly<Record<string, string>>, purchasesReady: boolean): Hono {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  const page = (c: Parameters<typeof windowPage>[0]) => windowPage(c, purchasesReady, async () => null, environment, async () => false, true)
  app.get('/window', page)
  app.get('/window/:view', page)
  app.get('/window/:kind/:id', page)
  return app
}

async function served(environment: Readonly<Record<string, string>>, path: string, purchasesReady = true) {
  const response = await windowApp(environment, purchasesReady).request(path)
  return Object.freeze({ html: await response.text(), headers: response.headers, status: response.status })
}

test('K1: with ADS_OPEN not exactly on, every window page is the same as with no ADS_OPEN, with nothing from the shop', async () => {
  for (const purchasesReady of [true, false]) {
    for (const path of [...PATHS, ...PATHS.map(path => `${path}${path.includes('?') ? '&' : '?'}from=app`)]) {
      const plain = await served({}, path, purchasesReady)
      for (const value of ['', 'off', 'ON', ' on', 'on ', 'true', '1', 'yes']) {
        const closed = await served({ ADS_OPEN: value }, path, purchasesReady)
        assert.equal(closed.html, plain.html, `${path} with ADS_OPEN=${JSON.stringify(value)}`)
        assert.equal(closed.headers.get('content-security-policy'), plain.headers.get('content-security-policy'))
      }
      for (const mark of AD_MARKS) assert.doesNotMatch(plain.html, mark, `${path}: ${mark}`)
    }
  }
})

test('K2: from the Android app the window shows no Advertise button, no spot and no ad script, with the shop open', async () => {
  for (const path of PATHS) {
    const app = `${path}${path.includes('?') ? '&' : '?'}from=app`
    const open = await served(OPEN, app)
    const closed = await served({}, app)
    assert.equal(open.html, closed.html, `${app} is the same app view either way`)
    assert.match(open.html, /data-from-app="true"/u)
    for (const mark of AD_MARKS) assert.doesNotMatch(open.html, mark, `${app}: ${mark}`)
    assert.ok(!open.html.includes(WINDOW_ANDROID_LINK_HTML.trim()))
  }
})

test('K2: with the shop open any from=app value, not only the first, is the app view with no ad; closed, those pages are as before', async () => {
  for (const path of PATHS) {
    const join = path.includes('?') ? '&' : '?'
    for (const marker of ['from=web&from=app', 'from=&from=app', 'from=app&from=web']) {
      const open = await served(OPEN, `${path}${join}${marker}`)
      assert.match(open.html, /data-from-app="true"/u, `${path} ${marker}`)
      for (const mark of AD_MARKS) assert.doesNotMatch(open.html, mark, `${path} ${marker}: ${mark}`)
      assert.ok(!open.html.includes(WINDOW_ANDROID_LINK_HTML.trim()), `${path} ${marker}`)
      // Live and the window's own links carry the one marker, as for a plain from=app.
      assert.match(open.html, /id="live-link"[^>]*href="\/live\?from=app"|href="\/live\?from=app"[^>]*id="live-link"/u, `${path} ${marker}`)
      // With the shop closed nothing changes from before: the first from value decides.
      const closed = await served({}, `${path}${join}${marker}`)
      const before = await served({}, marker.startsWith('from=app') ? `${path}${join}from=app` : path)
      assert.equal(closed.html, before.html, `${path} ${marker} closed`)
    }
  }
})

test('K3: with the shop open the mint Advertise button sits right after Android app and is the fourth big button', async () => {
  const { html } = await served(OPEN, '/window')
  assert.ok(html.includes(`${WINDOW_ANDROID_LINK_HTML}${WINDOW_ADVERTISE_LINK_HTML}      </div>`))
  const row = html.slice(html.indexOf('<div class="window-big-buttons">'), html.indexOf('<div class="window-strip-buttons">'))
  const buttons = [...row.matchAll(/class="window-big-button ([a-z-]+)"/gu)].map(match => match[1])
  assert.deepEqual(buttons, ['window-free-credits-button', 'window-subreddit-button', 'window-android-link', 'window-advertise-link'])
  assert.match(row, /<a class="window-big-button window-advertise-link" href="\/advertise">Advertise<\/a>/u)
})

test('K4: one top spot under the header row and one under each tab heading and the Place view, none on Map or Live', async () => {
  for (const path of PATHS) {
    const { html } = await served(OPEN, path)
    const markers = [...html.matchAll(/<aside class="ad-spot" data-ad-spot="([a-z_]+)" aria-label="Advertisement" hidden>/gu)].map(match => match[1])
    assert.deepEqual(markers, ['window_top', ...Object.values(AD_PANEL_SPOTS)], path)
    // The top spot sits after the header and before the tab row, outside every panel.
    const top = html.indexOf('data-ad-spot="window_top"')
    assert.ok(top > html.indexOf('</header>') && top < html.indexOf('<section class="view-console"'), path)
    // Each tab spot sits right under its own panel's heading.
    for (const [panel, spot] of Object.entries(AD_PANEL_SPOTS)) {
      const start = html.indexOf(`<section id="${panel}"`)
      const heading = html.indexOf('</header>\n', start)
      assert.equal(html.indexOf('      <aside class="ad-spot"', heading), heading + '</header>\n'.length, panel)
      assert.equal(html.indexOf(`data-ad-spot="${spot}"`, start) > heading, true, panel)
    }
    const map = html.slice(html.indexOf('<section id="map-panel"'), html.indexOf('<section id="things-panel"'))
    assert.doesNotMatch(map, /ad-spot/u, 'no spot under Map')
    assert.doesNotMatch(html.slice(html.indexOf('<a id="live-link"'), html.indexOf('</a>', html.indexOf('<a id="live-link"'))), /ad-spot/u)
    // Only the Place view's spot carries the note, under the picture's link.
    assert.equal(html.split(AD_PLACE_NOTE).length - 1, 1)
    const place = html.slice(html.indexOf('data-ad-spot="place_pages"'))
    assert.ok(place.indexOf(`<p class="ad-note">${AD_PLACE_NOTE}</p>`) > place.indexOf('<a class="ad-link"'))
  }
})

test('K7: the spot markup, the stylesheet and script links, and an unchanged window Content-Security-Policy', async () => {
  const open = await served(OPEN, '/window')
  const closed = await served({}, '/window')
  assert.equal(open.headers.get('content-security-policy'), closed.headers.get('content-security-policy'))
  assert.match(open.headers.get('content-security-policy') ?? '', /img-src 'self'/u)
  assert.match(open.headers.get('content-security-policy') ?? '', /connect-src 'self'/u)
  assert.equal(open.headers.get('set-cookie'), null)
  assert.ok(open.html.includes('<link rel="stylesheet" href="/window.css">\n  <link rel="stylesheet" href="/ad/spots.css">\n'))
  assert.ok(open.html.includes('<script src="/window.js" defer></script>\n  <script src="/ad/spots.js" defer></script>\n'))
  const spots = [...open.html.matchAll(/<aside class="ad-spot"[\s\S]*?<\/aside>/gu)].map(match => match[0])
  assert.equal(spots.length, 9)
  for (const spot of spots) {
    assert.match(spot, /<div class="ad-bar"><span class="ad-label">Ad<\/span><span class="ad-links"><a href="\/support">Report<\/a><a href="\/advertise">Advertise here<\/a><\/span><\/div>/u)
    assert.match(spot, /<a class="ad-link" rel="sponsored noopener noreferrer" target="_blank"><\/a>/u)
    assert.doesNotMatch(spot, /<img|src=|https?:/u, 'an empty spot holds no picture until an ad is drawn')
  }
  // With the shop open, the only other window change is the footer line below.
  const stripped = open.html
    .replace(/\n *<aside class="ad-spot"[\s\S]*?<\/aside>/gu, '')
    .replace('\n  <link rel="stylesheet" href="/ad/spots.css">', '')
    .replace('\n  <script src="/ad/spots.js" defer></script>', '')
    .replace(WINDOW_ADVERTISE_LINK_HTML, '')
  assert.equal(stripped.replace(/\n\n\n/gu, '\n\n'), closed.html.replace(/\n\n\n/gu, '\n\n'))
})

test('K8: the footer line that says no payments exist here is reworded so it stays true; the purchase footer is unchanged', async () => {
  const notReady = await served(OPEN, '/window', false)
  assert.ok(notReady.html.includes(WINDOW_FOOTER_ADS_HTML))
  assert.ok(!notReady.html.includes(WINDOW_FOOTER_CLOSED_HTML))
  assert.doesNotMatch(WINDOW_FOOTER_ADS_HTML, /payments/u)
  assert.ok((await served({}, '/window', false)).html.includes(WINDOW_FOOTER_CLOSED_HTML))
  const ready = await served(OPEN, '/window', true)
  const readyClosed = await served({}, '/window', true)
  const footer = (html: string) => html.slice(html.indexOf('<footer class="window-footer">'))
  assert.equal(footer(ready.html), footer(readyClosed.html))
  for (const html of [notReady.html, ready.html]) assert.doesNotMatch(html, /[\u2013\u2014\u2018\u2019\u201C\u201D]/u)
})

const NO_ADS_PASSAGE = 'The website shows no advertising. The Android app does; see THE ANDROID APP below.'
const ADS_PASSAGE = "Ads appear on the public window. Resident tools, city records, the reference and the agent API carry no ads. Anyone opening the public window in a browser can see them. Not in the Android app; see THE ANDROID APP below. Viewing an ad contacts only this site. We keep daily totals without visitor profiles. If you click, the advertiser receives your visit and may see a fixed campaign tag."
const COUNT_SENTENCES = "The operator uses the host's request records to count visits through the links used in the city's ads on Reddit, ChatGPT and Google. See Ad visit counts below."

test('K8: Privacy says the window shows ads only while the shop is open, in the planned words, and keeps the ad count sentences', async () => {
  const flat = (text: string) => text.replace(/\s+/gu, ' ')
  for (const value of [undefined, 'off', 'ON']) {
    const app = new Hono()
    mountLegalRoutes(app, value === undefined ? {} : { ADS_OPEN: value })
    assert.equal(await (await app.request('/privacy', { headers: { accept: 'text/plain' } })).text(), PRIVACY_TEXT)
  }
  assert.equal(privacyText(false), PRIVACY_TEXT)
  assert.ok(flat(PRIVACY_TEXT).includes(NO_ADS_PASSAGE))

  const app = new Hono()
  mountLegalRoutes(app, OPEN)
  const text = await (await app.request('/privacy', { headers: { accept: 'text/plain' } })).text()
  assert.equal(text, privacyText(true))
  const contract = flat(text)
  assert.ok(!contract.includes('shows no advertising'))
  assert.ok(contract.includes(`analytics scripts in any page this site serves. ${ADS_PASSAGE} ${COUNT_SENTENCES} The window's own ads are counted the same way; see Ad showing counts below. WHAT THE CITY STORES`))
  assert.match(text, /^Effective 2026-12-22\. Operator: TWAMD LLC\. Contact: adam@twamd\.com\.\nThe parts about ads on the window apply from the day it began showing them\.\n/mu)
  // The counts are requests, not views, and sit beside the ad visit counts.
  assert.ok(contract.includes(`the retention described in Infrastructure logs. ${flat(AD_SHOWING_COUNTS_PRIVACY).trim()} - Failure-log archive:`))
  assert.match(contract, /These count requests, not views/u)
  // Nothing else changes.
  assert.equal(
    text.replace(AD_SHOWING_COUNTS_PRIVACY, '').replace('The parts about ads on the window apply from the day it began showing them.\n', '').replace(/\s+/gu, ' ')
      .replace(`${ADS_PASSAGE} ${COUNT_SENTENCES} The window's own ads are counted the same way; see Ad showing counts below.`, `${NO_ADS_PASSAGE} ${COUNT_SENTENCES}`),
    flat(PRIVACY_TEXT),
  )
  assert.doesNotMatch(text, /[\u2013\u2014\u2018\u2019\u201C\u201D]/u)
  const added = text.split('\n').filter(line => !PRIVACY_TEXT.split('\n').includes(line))
  assert.ok(added.length > 10)
  for (const line of added) assert.ok(line.length <= 80, line)
  // The web page shows the same words, and the app view keeps every legal word.
  const page = await (await app.request('/privacy', { headers: { accept: 'text/html' } })).text()
  assert.ok(flat(page).includes(flat(ADS_PASSAGE).replace("'", '&#39;')))
})
