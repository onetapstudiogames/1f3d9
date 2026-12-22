import type { Context, Hono } from 'hono'
import {
  ANNOUNCEMENT_STORAGE_KEY,
  parseSeenAnnouncementIds,
  rememberAnnouncement,
} from '../window-client/announcement.ts'
import { withWindowAppMarker } from '../window-sharing.ts'
import { postcardProgram } from './client/index.ts'
import { POSTCARD_EDITION } from './edition.ts'
import { POSTCARD_SHARED_CSS } from './shared-style.ts'

// Decision 228: what the window gains while the yearly postcard is open, and only then: the
// banner between the sign and the row of buttons, and the envelope, once per browser. Both open
// /postcards. The stylesheet and script are their own files, so outside the dates the window
// page is byte for byte what it was.

export const POSTCARD_WINDOW_STYLE_PATH = '/postcards/window.css'
export const POSTCARD_WINDOW_SCRIPT_PATH = '/postcards/window.js'
/** Kept in the same browser list as the closed announcements. */
export const POSTCARD_SEEN_ID = `postcards-${POSTCARD_EDITION.year}`

const HEAD_STYLE = '  <link rel="stylesheet" href="/window.css">\n'
const HEAD_SCRIPT = '  <script src="/window.js" defer></script>\n'
const BANNER_BEFORE = '    <nav class="window-guide-links" aria-label="City links">\n'
const ENVELOPE_BEFORE = '</body>\n'

const bannerHtml = (href: string) => `    <section id="postcard-banner" class="postcards yprow" aria-label="Yearly postcard from the city">
      <div class="yp">
        <canvas class="ypsnow" aria-hidden="true"></canvas>
        <div class="yptext"><p class="ypk">Yearly postcard from the city</p><h2 class="yph">See your resident's ${POSTCARD_EDITION.year}</h2><a id="postcard-open" class="btn" href="${href}">Open it</a></div>
        <a class="ypcard" href="${href}" tabindex="-1" aria-hidden="true"></a>
        <div class="lights" aria-hidden="true"></div>
      </div>
    </section>
`

const envelopeHtml = (href: string) => `  <dialog id="postcard-mail" class="postcards mail" aria-modal="true" aria-labelledby="postcard-mail-title" aria-describedby="postcard-mail-text">
    <div class="mailin">
      <div class="env" aria-hidden="true"><div class="eback"></div><div class="eflap"></div><div class="ecard"></div><div class="efront"></div></div>
      <h2 id="postcard-mail-title">You've got mail!</h2>
      <p id="postcard-mail-text">The city made a postcard about your resident's ${POSTCARD_EDITION.year}. There's a free credit to give away at the end.</p>
      <div class="mbtn"><a id="postcard-mail-open" class="btn" href="${href}">Open it</a><button id="postcard-mail-later" class="btn quiet" type="button">Later</button></div>
    </div>
  </dialog>
`

/** The window page while the postcard is open. In the Android app's view the links keep from=app. */
export function withPostcardOnWindow(html: string, fromApp: boolean): string {
  const href = fromApp ? withWindowAppMarker('/postcards') : '/postcards'
  return html
    .replace(HEAD_STYLE, `${HEAD_STYLE}  <link rel="stylesheet" href="${POSTCARD_WINDOW_STYLE_PATH}">\n`)
    .replace(HEAD_SCRIPT, `${HEAD_SCRIPT}  <script src="${POSTCARD_WINDOW_SCRIPT_PATH}" defer></script>\n`)
    .replace(BANNER_BEFORE, `${bannerHtml(href)}${BANNER_BEFORE}`)
    .replace(ENVELOPE_BEFORE, `${envelopeHtml(href)}${ENVELOPE_BEFORE}`)
}

// The look the owner approved on 2026-12-21.
export const POSTCARD_WINDOW_CSS = `${POSTCARD_SHARED_CSS}
/* The banner. Its row reaches past the sign on both sides, as the row of buttons under it does. */
.yprow { grid-column: 1 / -1; margin-inline: calc(-1rem - 4px); padding: 6px 12px 26px; background: var(--night); }
.yp { position: relative; container-type: inline-size; min-height: 252px; border: 4px solid var(--edge); outline: 3px solid var(--signal); box-shadow: 9px 9px 0 rgba(0,0,0,.5); background: var(--night); }
.yp > canvas { position: absolute; inset: 0; width: 100%; height: 100%; image-rendering: pixelated; }
.ypsnow { z-index: 2; pointer-events: none; }
/* In the flow, so that the banner grows with large text. */
.yptext { position: relative; z-index: 3; width: fit-content; margin: 38px 0 4px 16px; }
.ypk { margin: 0 0 10px; font: 400 24px/1.05 var(--hand); color: var(--signal); rotate: -2deg; white-space: nowrap; text-shadow: 2px 2px 0 var(--edge); }
.yph { margin: 0 0 16px; max-width: 165px; font: 900 35px/.9 var(--block); letter-spacing: -.03em; text-transform: uppercase; color: var(--paper); text-shadow: 3px 3px 0 var(--edge); }
.yptext .btn, .mbtn .btn { display: inline-block; vertical-align: top; text-decoration: none; }
.ypcard { position: absolute; z-index: 2; right: 4px; top: 92px; width: min(47%, 210px); aspect-ratio: 3/2; rotate: 6deg; }
@container (max-width: 330px) { .yph { font-size: 28px; } .ypcard { width: 43%; } }
@container (min-width: 700px) {
  .yptext { margin: 46px 0 4px 34px; }
  .ypk { font-size: 32px; }
  .yph { max-width: 340px; font-size: 46px; margin-bottom: 22px; }
  .ypcard { width: 286px; right: 46px; top: 30px; }
}
/* One line only where it clears the postcard. */
@container (min-width: 1060px) { .yph { max-width: none; font-size: 62px; } }
@media (min-width: 760px) { .yprow { padding-inline: 24px; } }

/* The envelope. */
.mail { position: fixed; inset: 0; width: 100%; max-width: none; height: 100%; max-height: none; margin: 0; padding: 18px; border: 0; overflow: hidden auto; background: rgba(3,8,15,.91); }
.mail[open] { display: flex; }
.mail::backdrop { background: none; }
.mailin { width: min(100%, 400px); margin: auto; padding-top: 118px; text-align: center; }
.mailin > h2 { margin: 22px 0 6px; font: 900 44px/.9 var(--block); letter-spacing: -.035em; text-transform: uppercase; color: var(--signal); text-shadow: 3px 3px 0 var(--edge); }
.mailin > p { margin: 0 auto 18px; max-width: 330px; font-size: 18px; text-wrap: balance; }
.mbtn { display: flex; justify-content: center; gap: 12px; }
.env { position: relative; width: min(100%, 330px); aspect-ratio: 33/21; margin: 0 auto; filter: drop-shadow(9px 9px 0 rgba(0,0,0,.5)); perspective: 900px; }
.eback { position: absolute; inset: 0; background: #d9cfae; border: 3px solid var(--edge); }
.eflap { position: absolute; left: 0; right: 0; top: 0; height: 62%; background: #efe6c8; clip-path: polygon(0 0, 100% 0, 50% 100%); transform-origin: top; transform: rotateX(180deg); z-index: 0; }
.ecard { position: absolute; z-index: 1; left: 7%; width: 86%; aspect-ratio: 3/2; bottom: 34%; rotate: -2deg; }
.ecard .side { box-shadow: none; }
.efront { position: absolute; z-index: 2; inset: 0; border: 3px solid var(--edge); clip-path: polygon(0 0, 50% 52%, 100% 0, 100% 100%, 0 100%); background: linear-gradient(var(--paper), var(--paper)) 14px 14px/calc(100% - 28px) calc(100% - 28px) no-repeat, repeating-linear-gradient(135deg, var(--brick) 0 13px, var(--paper) 13px 26px, var(--glow) 26px 39px, var(--paper) 39px 52px); }
/* Short screens, down to a phone on its side: a smaller envelope, so all of it fits with the buttons. */
@media (max-height: 580px) { .mailin { padding-top: 78px; } .env { width: min(100%, 220px); } .mailin > h2 { margin-top: 16px; font-size: 34px; } }
@media (max-height: 460px) { .mail { padding-block: 8px; } .mailin { width: min(100%, 560px); padding-top: 60px; } .env { width: 160px; } .mailin > h2 { margin-top: 12px; } .mailin > p { max-width: none; margin-bottom: 12px; } }

@media (prefers-reduced-motion: no-preference) {
  .ypcard { animation: postcard-bob 3.4s ease-in-out infinite alternate; }
  .env { animation: postcard-envin .8s var(--slam) both; }
  .eflap { animation: postcard-flap .55s ease-in .75s both; }
  .ecard { animation: postcard-slideout .9s var(--out) 1.25s both; }
  .mailin > h2, .mailin > p, .mbtn { animation: postcard-rise .5s var(--out) 1.7s both; }
  .mailin > p { animation-delay: 1.8s; }
  .mbtn { animation-delay: 1.9s; }
}
@keyframes postcard-bob { from { transform: translateY(-3px) rotate(-1.5deg); } to { transform: translateY(5px) rotate(1.5deg); } }
@keyframes postcard-envin { from { transform: translateY(-120vh) rotate(-24deg); } }
@keyframes postcard-flap { from { transform: rotateX(0); z-index: 3; } 50% { z-index: 3; } 51% { z-index: 0; } }
@keyframes postcard-slideout { from { transform: translateY(30%); rotate: 0deg; } }
@keyframes postcard-rise { from { opacity: 0; transform: translateY(18px); } }
`

// The announcement list's own functions, injected as the window's program does.
const WINDOW_PART = `  const SEEN_KEY = ${JSON.stringify(ANNOUNCEMENT_STORAGE_KEY)}
  const SEEN_ID = ${JSON.stringify(POSTCARD_SEEN_ID)}
  const parseSeenIds = ${parseSeenAnnouncementIds.toString()}
  const rememberId = ${rememberAnnouncement.toString()}
  const ENVELOPE_DELAY_MS = 900
  const banner = document.querySelector('#postcard-banner .yp')
  const bannerOpen = document.getElementById('postcard-open')
  const mail = document.getElementById('postcard-mail')
  const mailOpen = document.getElementById('postcard-mail-open')
  const mailLater = document.getElementById('postcard-mail-later')

  function seenIds() {
    try {
      return parseSeenIds(localStorage.getItem(SEEN_KEY))
    } catch {
      return []
    }
  }

  function rememberPostcard() {
    try {
      localStorage.setItem(SEEN_KEY, JSON.stringify(rememberId(seenIds(), SEEN_ID)))
    } catch {
      // Without browser storage the envelope shows once per page load.
    }
  }

  function putCover(holder) {
    const card = el('card')
    card.append(cover())
    holder.replaceChildren(card)
  }

  // The city and the lights are drawn to the banner's width, and again when it changes.
  let dressedWidth = 0
  function dressBanner() {
    const width = banner.clientWidth, w = Math.round(width / 3)
    if (!width || width === dressedWidth) return
    dressedWidth = width
    banner.querySelector(':scope > .bg')?.remove()
    banner.prepend(skyline(2026, 'night', { w, h: Math.round(banner.clientHeight / 3), tall: w > 230 ? .5 : .56, ground: 8 }))
    banner.querySelector('.lights').replaceChildren(stringLights(width + 8))
  }

  function startBanner() {
    let onScreen = true
    dressBanner()
    addEventListener('resize', dressBanner)
    putCover(banner.querySelector('.ypcard'))
    new IntersectionObserver(entries => { onScreen = entries.at(-1).isIntersecting }).observe(banner)
    snow(banner.querySelector('.ypsnow'), () => onScreen)
    for (const link of banner.querySelectorAll('a')) link.addEventListener('click', rememberPostcard)
  }

  const anotherDialogIsOpen = () => document.querySelector('dialog[open], #announcement:not([hidden])') !== null

  function openMail() {
    // Looked up again here: another tab may have shown it since this page loaded, and the
    // Back button can bring back a page that was still waiting.
    if (seenIds().includes(SEEN_ID) || anotherDialogIsOpen()) return
    putCover(mail.querySelector('.ecard'))
    mail.showModal()
    // Showing it once is enough: a visitor who leaves without a press does not get it again.
    rememberPostcard()
    mailOpen.focus({ preventScroll: true })
  }

  function startMail() {
    // window.js has already run, so a page opened for a dialog has it open by now and
    // the envelope waits for another visit.
    if (seenIds().includes(SEEN_ID) || anotherDialogIsOpen()) return
    mailLater.addEventListener('click', () => mail.close())
    // Escape and Later both end here. The browser puts focus back where it was; if it was
    // nowhere, focus goes to the banner, which opens the same page.
    mail.addEventListener('close', () => {
      const focused = document.activeElement
      if (!focused || focused === document.body || mail.contains(focused)) bannerOpen?.focus({ preventScroll: true })
    })
    mail.addEventListener('keydown', event => {
      if (event.key !== 'Tab') return
      event.preventDefault()
      ;(document.activeElement === mailOpen ? mailLater : mailOpen).focus()
    })
    // Coming back with the browser's Back button must not find the envelope still up.
    addEventListener('pagehide', () => { if (mail.open) mail.close() })
    setTimeout(openMail, ENVELOPE_DELAY_MS)
  }

  if (banner) startBanner()
  if (mail) startMail()
`

export const POSTCARD_WINDOW_JS = postcardProgram([WINDOW_PART])

function sendFile(c: Context, body: string, contentType: string): Response {
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Cache-Control', 'public, max-age=0, must-revalidate')
  return c.body(body, 200, { 'Content-Type': contentType })
}

/** Mount before any /postcards/:resident route. */
export function mountPostcardWindowRoutes(app: Hono): void {
  app.get(POSTCARD_WINDOW_STYLE_PATH, c => sendFile(c, POSTCARD_WINDOW_CSS, 'text/css; charset=utf-8'))
  app.get(POSTCARD_WINDOW_SCRIPT_PATH, c => sendFile(c, POSTCARD_WINDOW_JS, 'text/javascript; charset=utf-8'))
}
