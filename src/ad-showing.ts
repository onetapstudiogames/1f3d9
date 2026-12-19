import { randomInt } from 'node:crypto'
import type { Context, Hono } from 'hono'
import { err } from './core.ts'
import { adsOpen, hasAppMarker, notInApp } from './ad-route-helpers.ts'
import { listShowingAds, readShowingAd } from './ad-money-problems.ts'
import { adPayPalConfig } from './ad-paypal.ts'
import { AD_SPOTS, adLineRepeatsPrivate, type AdQuery, type AdSpot } from './ad-requests.ts'
import type { AdPictureType } from './ad-picture.ts'
import { AD_SPOTS_CSS, AD_SPOTS_JS } from './ad-window.ts'

// Decision 227: showing ads on the window. Every pick, picture and click reads only the one
// showing rule (readShowingAd and listShowingAds, decision 226), and only for real money:
// practice (PayPal sandbox) ads never show. With the shop closed, from the Android app, or
// for anything that is not a showing ad, every /ad/ address answers a plain not-found.

export const AD_PICK_PATH = '/ad/pick'
export const AD_SPOTS_SCRIPT_PATH = '/ad/spots.js'
export const AD_SPOTS_STYLE_PATH = '/ad/spots.css'
export const AD_NOT_FOUND = 'Not found.'
export const AD_SHOWING_UNAVAILABLE = 'Ads are not available right now. Try again later.'
export const AD_SPOT_REFUSAL = `spot must be one of ${Object.keys(AD_SPOTS).join(', ')}`

/** A version id as written in an address: 1 to 10 digits, no leading zero. */
const VERSION_ID = /^[1-9][0-9]{0,9}$/u
const PICTURE_FILE = /^([1-9][0-9]{0,9})\.png$/u
const VERSION_ID_MAX = 2_147_483_647

/** The rebuilt pictures of at most this many versions are kept in memory; a version never changes. */
const PICTURE_CACHE_MAX = 64

export type AdShowingDependencies = Readonly<{
  environment: Readonly<Record<string, string | undefined>>
  query: AdQuery
  /** A whole number from 0 up to count - 1, each equally likely; tests pass a seeded one. */
  pickIndex?: (count: number) => number
}>

type Picture = Readonly<{ bytes: Buffer; type: AdPictureType }>

/** The PayPal environment whose paid ads show: only real money, and only while the shop is open. */
export function adShowingEnvironment(environment: Readonly<Record<string, string | undefined>>): 'live' | null {
  return adsOpen(environment) && adPayPalConfig(environment)?.environment === 'live' ? 'live' : null
}

/** One of the ids, each equally likely. */
export function pickAd(ids: readonly number[], pickIndex: (count: number) => number): number | null {
  if (ids.length === 0) return null
  const index = pickIndex(ids.length)
  return Number.isSafeInteger(index) && index >= 0 && index < ids.length ? ids[index]! : null
}

function versionId(text: string | undefined): number | null {
  if (text === undefined || !VERSION_ID.test(text)) return null
  const id = Number(text)
  return id <= VERSION_ID_MAX ? id : null
}

function adSpot(text: string | undefined): AdSpot | null {
  return text !== undefined && Object.hasOwn(AD_SPOTS, text) ? text as AdSpot : null
}

function quiet(c: Context): void {
  c.header('Cache-Control', 'no-store')
  c.header('X-Robots-Tag', 'noindex, nofollow')
}

function notFound(c: Context): Response {
  quiet(c)
  return c.text(AD_NOT_FOUND, 404)
}

function unavailable(c: Context): Response {
  quiet(c)
  return c.text(AD_SHOWING_UNAVAILABLE, 503)
}

async function readVersionPicture(query: AdQuery, id: number): Promise<Picture | null> {
  const row = (await query(`
    /* ads:version-picture */
    -- Base64 on the wire, as readAdPicture reads it, so every database client reads it alike.
    SELECT encode(picture, 'base64') AS picture, picture_type FROM ad_versions WHERE id = $1::bigint
  `, [id]))[0]
  if (!row || typeof row.picture !== 'string') return null
  return Object.freeze({
    bytes: Buffer.from(row.picture.replace(/\s+/gu, ''), 'base64'),
    type: row.picture_type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
  })
}

/** Picture bytes by version id only; whether the ad still shows is never kept here. */
function pictureCache(query: AdQuery): (id: number) => Promise<Picture | null> {
  const kept = new Map<number, Picture>()
  return async id => {
    const hit = kept.get(id)
    if (hit) {
      kept.delete(id)
      kept.set(id, hit)
      return hit
    }
    const picture = await readVersionPicture(query, id)
    if (picture === null) return null
    kept.set(id, picture)
    if (kept.size > PICTURE_CACHE_MAX) kept.delete(kept.keys().next().value!)
    return picture
  }
}

/**
 * The /ad/ addresses. Checked in this order on every request: the shop is open, the request is
 * not from the Android app, the address is well formed, and the ad shows now.
 */
export function mountAdShowingRoutes(app: Hono, dependencies: AdShowingDependencies): void {
  const pickIndex = dependencies.pickIndex ?? ((count: number) => randomInt(count))
  const picture = pictureCache(dependencies.query)
  const closed = (c: Context): Response | null => {
    if (!adsOpen(dependencies.environment)) return notFound(c)
    if (hasAppMarker(c)) return notInApp(c)
    return null
  }

  app.get(AD_PICK_PATH, async c => {
    const refused = closed(c)
    if (refused) return refused
    quiet(c)
    const spot = adSpot(c.req.query('spot'))
    if (spot === null) return err(c, 400, AD_SPOT_REFUSAL)
    const environment = adShowingEnvironment(dependencies.environment)
    if (environment === null) return c.json({ ad: null })
    try {
      const chosen = pickAd(await listShowingAds(dependencies.query, environment, spot), pickIndex)
      // Read again: an ad taken down since the list is never answered.
      const ad = chosen === null ? null : await readShowingAd(dependencies.query, environment, chosen)
      if (ad === null) return c.json({ ad: null })
      // An older line that repeats the link or the email is answered empty, never as written.
      const line = adLineRepeatsPrivate(ad.line, ad.link, ad.email) ? '' : ad.line
      return c.json({ ad: { version: ad.versionId, line } })
    } catch {
      return unavailable(c)
    }
  })

  app.get(AD_SPOTS_SCRIPT_PATH, c => {
    const refused = closed(c)
    if (refused) return refused
    c.header('Cache-Control', 'no-store')
    return c.body(AD_SPOTS_JS, 200, { 'Content-Type': 'text/javascript; charset=utf-8' })
  })

  app.get(AD_SPOTS_STYLE_PATH, c => {
    const refused = closed(c)
    if (refused) return refused
    c.header('Cache-Control', 'no-store')
    return c.body(AD_SPOTS_CSS, 200, { 'Content-Type': 'text/css; charset=utf-8' })
  })

  app.get('/ad/:file', async c => {
    const refused = closed(c)
    if (refused) return refused
    const id = versionId(PICTURE_FILE.exec(c.req.param('file'))?.[1])
    const environment = adShowingEnvironment(dependencies.environment)
    if (id === null || environment === null) return notFound(c)
    let bytes: Picture | null
    try {
      bytes = await readShowingAd(dependencies.query, environment, id) === null ? null : await picture(id)
    } catch {
      return unavailable(c)
    }
    if (bytes === null) return notFound(c)
    quiet(c)
    return c.body(new Uint8Array(bytes.bytes), 200, {
      'Content-Type': bytes.type,
      'Content-Security-Policy': "default-src 'none'",
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
    })
  })

  app.get('/ad/:version/go', async c => {
    const refused = closed(c)
    if (refused) return refused
    const id = versionId(c.req.param('version'))
    const environment = adShowingEnvironment(dependencies.environment)
    if (id === null || environment === null) return notFound(c)
    let link: string | null
    try {
      link = (await readShowingAd(dependencies.query, environment, id))?.link ?? null
    } catch {
      return unavailable(c)
    }
    if (link === null) return notFound(c)
    quiet(c)
    c.header('Referrer-Policy', 'no-referrer')
    return c.redirect(link, 302)
  })

  app.all('/ad/*', c => closed(c) ?? notFound(c))
}
