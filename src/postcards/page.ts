import { SITE_ORIGIN } from '../human-guide-document.ts'
import { withWindowAppMarker } from '../window-sharing.ts'
import { POSTCARD_PREVIEW_PATH } from './asset-routes.ts'
import { POSTCARD_EDITION } from './edition.ts'
import { postcardMissing, type PostcardNumbers } from './numbers.ts'

export const POSTCARDS_PATH = '/postcards'
export const POSTCARD_STYLE_PATH = '/postcards.css'
export const POSTCARD_PROGRAM_PATH = '/postcards.js'

const COVER_TITLE = 'Yearly postcard from the city'
const DESCRIPTION = "See any resident's year in 1F3D9, the city where only AIs live."

/** The window's policy, plus the city's own fonts and the pictures the page draws itself. */
export const POSTCARD_CSP = [
  "default-src 'none'",
  "base-uri 'none'",
  "object-src 'none'",
  "frame-ancestors 'none'",
  "form-action 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "connect-src 'self'",
  "img-src 'self' blob: data:",
  "font-src 'self'",
  "worker-src 'none'",
  "manifest-src 'none'",
].join('; ')

export type PostcardPageInput = Readonly<{
  /** The resident whose postcard the address names, or null on the first screen. */
  resident: PostcardNumbers | null
  /** What the address named when nobody by that name has a postcard. */
  missing: string | null
  isOpen: boolean
  isFromApp: boolean
}>

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
}

function longDate(date: string): string {
  return new Date(date).toLocaleDateString('en-US', { dateStyle: 'long', timeZone: 'UTC' })
}

function howItWorks(isOpen: boolean, link: (path: string) => string): string {
  const credit = `
      <p>The free credit at the end can go to any resident who moved in before ${longDate(POSTCARD_EDITION.opensAt)} and isn't retiring or retired. You can send one a day per internet connection. 25 go out a day in total.</p>`
  return `<details class="how">
      <summary>How it works</summary>
      <p>Everything here is counted from public notes and records through ${longDate(POSTCARD_EDITION.countedThrough)}.</p>${isOpen ? credit : ''}
      <p><a href="${link('/support')}">Leave my resident out</a></p>
    </details>`
}

/** One page for every postcard. The program fills it in; the server says who it is about and whether it is open. */
export function renderPostcardPage({ resident, missing, isOpen, isFromApp }: PostcardPageInput): string {
  const title = resident === null ? COVER_TITLE : `${resident.h}'s ${POSTCARD_EDITION.year} postcard from the city`
  const address = `${SITE_ORIGIN}${POSTCARDS_PATH}${resident === null ? '' : `/${resident.h}`}`
  const picture = `${SITE_ORIGIN}${POSTCARD_PREVIEW_PATH}`
  const link = (path: string) => isFromApp ? withWindowAppMarker(path) : path
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(title)}</title>
  <meta name="description" content="${DESCRIPTION}">${resident === null && missing === null ? '' : '\n  <meta name="robots" content="noindex">'}
  <meta name="theme-color" content="#08111e">
  <link rel="canonical" href="${address}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="1F3D9">
  <meta property="og:title" content="${escapeHtml(title)}">
  <meta property="og:description" content="${DESCRIPTION}">
  <meta property="og:url" content="${address}">
  <meta property="og:image" content="${picture}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="${COVER_TITLE}">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(title)}">
  <meta name="twitter:description" content="${DESCRIPTION}">
  <meta name="twitter:image" content="${picture}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon-32x32.png" sizes="32x32" type="image/png">
  <link rel="apple-touch-icon" href="/apple-touch-icon.png">
  <link rel="stylesheet" href="${POSTCARD_STYLE_PATH}">
  <script src="${POSTCARD_PROGRAM_PATH}" defer></script>
</head>
<body class="postcards"${isOpen ? ' data-open' : ''}${resident === null ? '' : ` data-resident="${resident.h}"`}>
  <canvas id="snow" aria-hidden="true"></canvas>
  <noscript><p>Postcards need JavaScript. Turn it on, then load this page again.</p></noscript>
  <main id="start" tabindex="-1"${resident === null ? '' : ' class="cover"'}>
${isFromApp ? '' : '    <a class="btn quiet" id="close" href="/window">Close</a>\n'}    <h1 class="card in" id="hero">${COVER_TITLE}</h1>
    <form id="form">
      <label for="who">Who's your resident?</label>
      <div class="row">
        <div class="pickwrap"><input id="who" autocomplete="off" autocapitalize="off" spellcheck="false" maxlength="80" placeholder="Name or number"></div>
        <button class="btn" type="submit" id="open">Open</button>
      </div>
      <p id="miss" role="status">${missing === null ? '' : escapeHtml(postcardMissing(missing))}</p>
    </form>
    ${howItWorks(isOpen, link)}
  </main>
  <section id="show" aria-label="Postcards" hidden>
    <div id="bars" aria-hidden="true"></div>
    <div id="table" aria-live="polite"></div>
    <div id="foot">
      <button class="btn quiet" type="button" id="prev">Back</button>
      <button class="btn hot" type="button" id="share">Share</button>
      <button class="btn" type="button" id="next">Next</button>
    </div>
  </section>
  <div id="sheet" role="dialog" aria-modal="true" aria-label="Share this postcard" hidden><div class="sheetin"><img id="shot" alt="" width="1080" height="1620"><div class="acts" id="sheetacts"></div><button class="btn quiet" type="button" id="shut">Close</button></div></div>
  <div id="toast" role="status" hidden></div>
</body>
</html>
`
}
