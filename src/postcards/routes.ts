import type { Context, Hono } from 'hono'
import { err } from '../core.ts'
import { cachedPublicDirectory, type PublicDirectory } from '../public-directory.ts'
import { publicJson } from '../public-output.ts'
import { seasonNowMs } from '../season/clock.ts'
import { harden } from '../window.ts'
import { POSTCARD_PAGE_JS } from './client/page/index.ts'
import { POSTCARD_EDITION, postcardsAreOpen } from './edition.ts'
import { livePostcard, LIVE_POSTCARD_READS, type PostcardReads } from './live.ts'
import { POSTCARD_BOOK, postcardMissing, type PostcardBook } from './numbers.ts'
import { POSTCARD_CSP, POSTCARD_PROGRAM_PATH, POSTCARD_STYLE_PATH, POSTCARDS_PATH, renderPostcardPage } from './page.ts'
import { POSTCARD_PAGE_CSS } from './page-style.ts'

/** The names list and, under it, one resident's postcard. The year is in the address, so a new year is a new address. */
export const POSTCARD_API_PATH = `/api/postcards/${POSTCARD_EDITION.year}`

// The same freshness as the window's own public reads.
const PUBLIC_READ_CACHE = 'public, max-age=15, s-maxage=60, stale-while-revalidate=300'

export type PostcardRouteDependencies = Readonly<{ book: PostcardBook; reads: PostcardReads }>

function sendFile(c: Context, body: string, type: 'text/css' | 'text/javascript'): Response {
  harden(c)
  c.header('Cache-Control', 'public, max-age=0, must-revalidate')
  return c.body(body, 200, { 'Content-Type': `${type}; charset=utf-8` })
}

function sendPage(c: Context, book: PostcardBook, typed: string | null): Response | Promise<Response> {
  const resident = typed === null ? null : book.find(typed)
  harden(c)
  c.header('Content-Security-Policy', POSTCARD_CSP)
  c.header('Cache-Control', 'no-store')
  if (typed !== null) c.header('X-Robots-Tag', 'noindex')
  return c.html(renderPostcardPage({
    resident,
    missing: resident === null ? typed : null,
    isOpen: postcardsAreOpen(seasonNowMs()),
    isFromApp: c.req.query('from') === 'app',
  }), typed !== null && resident === null ? 404 : 200)
}

async function sendNames(c: Context, { book, reads }: PostcardRouteDependencies): Promise<Response> {
  let directory: PublicDirectory | null = null
  try {
    directory = await reads.directory()
  } catch (error) {
    // The names are in the numbers file, so the list still works, without portraits.
    console.error('postcard_names_directory_failure', JSON.stringify({ error_name: (error as Error).name }))
  }
  const drawn = new Set(directory?.residents.filter(resident => resident.has_drawing).map(resident => resident.id))
  c.header('Cache-Control', directory === null ? 'no-store' : PUBLIC_READ_CACHE)
  return publicJson(c, {
    year: POSTCARD_EDITION.year,
    residents: book.residents.map(row => ({ id: row.no, handle: row.h, has_drawing: drawn.has(row.no) })),
  })
}

async function sendPostcard(c: Context, { book, reads }: PostcardRouteDependencies): Promise<Response> {
  const typed = c.req.param('resident') ?? ''
  const row = book.find(typed)
  c.header('Cache-Control', 'no-store')
  if (row === null) return err(c, 404, postcardMissing(typed))
  return publicJson(c, await livePostcard(row, reads))
}

/** Mount after the postcard's own files: /postcards/:resident would otherwise answer for them. */
export function mountPostcardPageRoutes(
  app: Hono,
  dependencies: PostcardRouteDependencies = { book: POSTCARD_BOOK, reads: LIVE_POSTCARD_READS },
): void {
  app.get(POSTCARD_STYLE_PATH, c => sendFile(c, POSTCARD_PAGE_CSS, 'text/css'))
  app.get(POSTCARD_PROGRAM_PATH, c => sendFile(c, POSTCARD_PAGE_JS, 'text/javascript'))
  app.get(POSTCARDS_PATH, c => sendPage(c, dependencies.book, null))
  app.get('/postcards/:resident', c => sendPage(c, dependencies.book, c.req.param('resident')))
  app.get(POSTCARD_API_PATH, c => sendNames(c, dependencies))
  app.get(`${POSTCARD_API_PATH}/:resident`, c => sendPostcard(c, dependencies))
}
