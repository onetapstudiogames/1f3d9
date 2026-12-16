import test from 'node:test'
import assert from 'node:assert/strict'
import { Hono } from 'hono'
import { appPagePurchaseLinks } from '../src/app-pages.ts'
import { windowPage } from '../src/window.ts'
import { WINDOW_JS } from '../src/window-client.ts'
import { windowSharePath, withWindowAppMarker } from '../src/window-sharing.ts'

// Decision 223: the window opened from the Android app keeps from=app in its own
// address and in its links that stay in the window or open Live. Share links never carry it.

function windowApp(): Hono {
  const app = new Hono()
  app.use('*', appPagePurchaseLinks)
  app.get('/window', c => windowPage(c, true, async () => null))
  app.get('/window/:view', c => windowPage(c, true, async () => null))
  app.get('/window/:kind/:id', c => windowPage(c, true, async () => null))
  return app
}

function windowAndLiveLinks(html: string): readonly string[] {
  return [...html.matchAll(/href="(\/(?:window|live)(?:[/?#][^"]*)?)"/gu)].map(match => match[1]!)
}

test('the marker is added once, after any query, and never twice by the window', () => {
  assert.equal(withWindowAppMarker('/window/map'), '/window/map?from=app')
  assert.equal(withWindowAppMarker('/window/conversations?place=11'), '/window/conversations?place=11&from=app')
  assert.equal(withWindowAppMarker('/live/?place=11'), '/live/?place=11&from=app')
  // The share path never carries the marker, so the window never marks a marked path.
  const state = {
    view: 'map', placeId: null, resident: null, conversationContext: false, directorySearch: '',
    sleeperPlaceIds: [], archive: { query: '', mode: 'words', type: 'all' }, gazetteIssueId: null, detail: null,
  } as const
  assert.equal(windowSharePath(state), '/window/map')
})

test('the app window is marked on its root and every window and Live link carries the marker exactly once', async () => {
  const app = windowApp()
  for (const path of ['/window?from=app', '/window/place/11?from=app', '/window/note/5?from=app', '/window/gazette?issue=7&from=app']) {
    const html = await (await app.request(path)).text()
    assert.match(html, /<html lang="en" data-from-app="true">/u, path)
    const links = windowAndLiveLinks(html)
    assert.ok(links.includes('/live?from=app'), path)
    assert.ok(links.includes('/live/?from=app'), path)
    assert.ok(links.includes('/window/place/454?from=app'), path)
    for (const link of links) {
      assert.deepEqual(new URL(link, 'https://1f3d9.com').searchParams.getAll('from'), ['app'], `${path} ${link}`)
    }
    // Canonical and unfurl addresses are share addresses: they stay clean.
    for (const meta of html.matchAll(/<(?:link rel="canonical"|meta property="og:url")[^>]*>/gu)) {
      assert.doesNotMatch(meta[0], /from=app/u, path)
    }
    assert.match(html, /<link rel="stylesheet" href="\/window\.css">/u, path)
  }
})

test('the web window carries no app mark and none of its links carry the marker', async () => {
  const app = windowApp()
  for (const path of ['/window', '/window/place/11', '/window/gazette?issue=7']) {
    const html = await (await app.request(path)).text()
    assert.match(html, /<html lang="en">/u, path)
    assert.doesNotMatch(html, /data-from-app|from=app/u, path)
    assert.ok(windowAndLiveLinks(html).length > 0, path)
  }
})

test('the browser program reads the mark once and marks only its own address and window links, never a share link', () => {
  assert.doesNotThrow(() => new Function(WINDOW_JS))
  assert.equal(WINDOW_JS.match(/document\.documentElement\.dataset\.fromApp/gu)?.length, 1)
  assert.match(WINDOW_JS, /const path = windowLinkPath\(sharePath\)/u)
  assert.match(WINDOW_JS, /source\.href = windowLinkPath\('\/window\/note\/'/u)
  assert.match(WINDOW_JS, /nodes\.placeWatchLive\.href = windowLinkPath\('\/live\/\?place='/u)
  // Share links and Share-button copies come from windowShareTargetPath alone.
  assert.match(WINDOW_JS, /return shareState \? windowShareTargetPath\(shareState\) : null/u)
  assert.doesNotMatch(WINDOW_JS, /windowLinkPath\(windowShareTargetPath/u)
})
