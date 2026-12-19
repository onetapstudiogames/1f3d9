import type { AdSpot } from './ad-requests.ts'
import { WINDOW_ANDROID_LINK_HTML } from './window-page.ts'

// Decision 227: what the window gains while the shop is open (ADS_OPEN=on), never from the
// Android app: the Advertise button beside Android app, one top spot under the header row on
// every view, and one spot under the heading of seven tabs and the Place view. Spots start
// hidden and empty; /ad/spots.js fills one only when /ad/pick answers an ad. The stylesheet and
// script are their own files, so with the shop closed the window and /window.js are unchanged.

/** The window tabs with a spot under their heading, by the panel that holds it. */
export const AD_PANEL_SPOTS: Readonly<Record<string, AdSpot>> = Object.freeze({
  'things-panel': 'things',
  'place-panel': 'place_pages',
  'conversations-panel': 'conversations',
  'talk-panel': 'talk',
  'happenings-panel': 'happenings',
  'agreements-panel': 'agreements',
  'archive-panel': 'archive',
  'gazette-panel': 'gazette',
})

export const AD_PLACE_NOTE = "Not from this place's owner."

export const WINDOW_ADVERTISE_LINK_HTML = `        <a class="window-big-button window-advertise-link" href="/advertise">Advertise</a>
`

export const WINDOW_FOOTER_CLOSED_HTML = '<p><strong>Look, never touch.</strong> No registration, credentials, payments, or city-changing controls exist here.</p>'
export const WINDOW_FOOTER_ADS_HTML = '<p><strong>Look, never touch.</strong> No registration, credentials, or city-changing controls exist here. Ads, each marked Ad, are sold by TWAMD LLC outside the city and change nothing in it.</p>'

const HEAD_STYLE = '  <link rel="stylesheet" href="/window.css">\n'
const HEAD_SCRIPT = '  <script src="/window.js" defer></script>\n'
const TOP_SPOT_BEFORE = '  <section class="view-console" aria-label="City window controls">'

export function adSpotHtml(spot: AdSpot, indent: string): string {
  const note = spot === 'place_pages' ? `\n${indent}  <p class="ad-note">${AD_PLACE_NOTE}</p>` : ''
  return `${indent}<aside class="ad-spot" data-ad-spot="${spot}" aria-label="Advertisement" hidden>
${indent}  <div class="ad-bar"><span class="ad-label">Ad</span><span class="ad-links"><a href="/support">Report</a><a href="/advertise">Advertise here</a></span></div>
${indent}  <a class="ad-link" rel="sponsored noopener noreferrer" target="_blank"></a>${note}
${indent}</aside>`
}

function afterPanelHeading(html: string, panelId: string, spot: AdSpot): string {
  const panel = html.indexOf(`<section id="${panelId}"`)
  const heading = panel < 0 ? -1 : html.indexOf('</header>\n', panel)
  if (heading < 0) return html
  const at = heading + '</header>\n'.length
  return `${html.slice(0, at)}${adSpotHtml(spot, '      ')}\n${html.slice(at)}`
}

/** The window with the shop open: the button, the spots, their stylesheet and script, and the footer. */
export function withAdsOnWindow(html: string): string {
  const withSpots = Object.entries(AD_PANEL_SPOTS).reduce(
    (page, [panelId, spot]) => afterPanelHeading(page, panelId, spot),
    html,
  )
  return withSpots
    .replace(HEAD_STYLE, `${HEAD_STYLE}  <link rel="stylesheet" href="/ad/spots.css">\n`)
    .replace(HEAD_SCRIPT, `${HEAD_SCRIPT}  <script src="/ad/spots.js" defer></script>\n`)
    .replace(WINDOW_ANDROID_LINK_HTML, `${WINDOW_ANDROID_LINK_HTML}${WINDOW_ADVERTISE_LINK_HTML}`)
    .replace(TOP_SPOT_BEFORE, `${adSpotHtml('window_top', '  ')}\n\n${TOP_SPOT_BEFORE}`)
    .replace(WINDOW_FOOTER_CLOSED_HTML, WINDOW_FOOTER_ADS_HTML)
}

// The approved look (city-ops scratch/ads-mockup-20261215, mock.css): the same season colour
// variables as the window, so every season dress repaints the frame. It is not a season banner.
export const AD_SPOTS_CSS = `/* Decision 227: the window's ad spots and its Advertise button. */
.window-advertise-link { color: var(--night); background: #8fd6b0; border-color: var(--paper); }
@media (max-width: 480px) {
  .window-big-buttons:has(.window-advertise-link) .window-big-button { grid-column: span 3; }
}
.ad-spot {
  box-sizing: border-box;
  width: min(760px, calc(100% - 2rem));
  margin: 14px auto;
  padding: 6px 8px 8px;
  color: var(--paper);
  background: var(--night);
  border: 2px solid var(--line);
  box-shadow: 4px 4px 0 rgba(0, 0, 0, 0.45);
}
.ad-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin: 0 0 6px;
  font: 700 14px/1.2 Consolas, "IBM Plex Mono", ui-monospace, monospace;
}
.ad-label { padding: 4px 9px; color: var(--ink); background: var(--paper-light); font-size: 15px; letter-spacing: 0.06em; white-space: nowrap; }
.ad-links { display: flex; gap: 14px; white-space: nowrap; }
.ad-links a { color: var(--signal); text-underline-offset: 3px; }
.ad-link { display: block; line-height: 0; }
.ad-link img { display: block; width: 100%; max-width: 728px; height: auto; aspect-ratio: 1456 / 180; margin: 0 auto; }
.ad-note { margin: 6px 0 0; font-size: 0.95rem; line-height: 1.3; }
@media (max-width: 480px) {
  .ad-spot { width: calc(100% - 2rem); margin: 10px auto; padding: 5px 6px 6px; }
}
`

// The window's ad script. One draw per spot per page load, or per first opening of its tab;
// a tab opened again, or the page shown again after another browser tab, only rechecks the ad
// it shows (a HEAD request for its picture, which the counts leave out) and empties the spot
// if the ad ended. Opening any tab, Map included, rechecks the top ad the same way. Every
// request is same-origin. Nothing is stored in the browser.
export const AD_SPOTS_JS = `(() => {
  'use strict'
  if (document.documentElement.dataset.fromApp === 'true') return
  if (new URLSearchParams(window.location.search).getAll('from').includes('app')) return
  const spots = Array.from(document.querySelectorAll('aside.ad-spot[data-ad-spot]'))
  if (spots.length === 0) return
  const drawn = new Map()
  const panelOf = spot => spot.closest('.view-panel')
  const onScreen = spot => { const panel = panelOf(spot); return !panel || !panel.hidden }

  function empty(spot) {
    spot.hidden = true
    const link = spot.querySelector('a.ad-link')
    if (!link) return
    link.removeAttribute('href')
    link.replaceChildren()
  }

  function show(spot, ad) {
    const link = spot.querySelector('a.ad-link')
    if (!link) return
    const picture = document.createElement('img')
    picture.width = 1456
    picture.height = 180
    picture.alt = ad.line
    picture.decoding = 'async'
    if (spot.dataset.adSpot !== 'window_top') picture.loading = 'lazy'
    picture.addEventListener('error', () => { if (drawn.get(spot) === ad.version) { drawn.set(spot, null); empty(spot) } }, { once: true })
    picture.src = '/ad/' + ad.version + '.png'
    link.href = '/ad/' + ad.version + '/go'
    link.replaceChildren(picture)
    spot.hidden = false
  }

  async function draw(spot) {
    drawn.set(spot, null)
    try {
      const response = await fetch('/ad/pick?spot=' + encodeURIComponent(spot.dataset.adSpot), {
        cache: 'no-store', credentials: 'omit', headers: { accept: 'application/json' },
      })
      if (!response.ok) return
      const body = await response.json()
      const ad = body && body.ad
      if (!ad || !Number.isSafeInteger(ad.version) || ad.version < 1 || typeof ad.line !== 'string') return
      drawn.set(spot, ad.version)
      show(spot, ad)
    } catch {
      // A failed or slow draw leaves the spot empty.
    }
  }

  async function recheck(spot) {
    const version = drawn.get(spot)
    if (!version) return
    let showing = false
    try {
      const response = await fetch('/ad/' + version + '.png', { method: 'HEAD', cache: 'no-store', credentials: 'omit' })
      showing = response.ok
    } catch {
      showing = false
    }
    if (!showing && drawn.get(spot) === version) {
      drawn.set(spot, null)
      empty(spot)
    }
  }

  const visit = spot => { if (drawn.has(spot)) void recheck(spot); else void draw(spot) }
  for (const spot of spots) if (onScreen(spot)) void draw(spot)
  // Opening any tab, Map included, also rechecks the top ad, which sits outside every tab.
  const watcher = new MutationObserver(records => {
    for (const record of records) {
      const panel = record.target
      if (record.oldValue === null || panel.hidden) continue
      for (const spot of spots) if (panelOf(spot) === panel || (!panelOf(spot) && drawn.has(spot))) visit(spot)
    }
  })
  for (const panel of document.querySelectorAll('.view-panel')) {
    watcher.observe(panel, { attributes: true, attributeFilter: ['hidden'], attributeOldValue: true })
  }
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return
    for (const spot of spots) if (onScreen(spot) && drawn.has(spot)) void recheck(spot)
  })
})()
`
