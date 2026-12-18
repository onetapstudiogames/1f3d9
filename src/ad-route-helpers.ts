import type { Context } from 'hono'
import { err, FOUNDER_AUTH_REFUSAL, type Resident } from './core.ts'
import { AD_NOT_IN_APP } from './advertise-page.ts'

// The helpers every ad route shares: the app guard, page headers and the founder #1 check.

const ADS_FOUNDER_ONLY = 'only founder resident #1 may read or answer ad requests'

/** The shop opens only when ADS_OPEN is exactly on; it is not set anywhere yet. */
export function adsOpen(environment: Readonly<Record<string, string | undefined>>): boolean {
  return environment.ADS_OPEN === 'on'
}

export function inApp(c: Context): boolean {
  return c.req.query('from') === 'app'
}

/**
 * Decision 227: any from value that is exactly app, not only the first, so an address carrying
 * the Android app's marker never gets an ad, whatever else it carries.
 */
export function hasAppMarker(c: Context): boolean {
  return c.req.queries('from')?.includes('app') ?? false
}

export function pageHeaders(c: Context, policy: string): void {
  c.header('Cache-Control', 'no-store')
  c.header('Content-Security-Policy', policy)
  c.header('Referrer-Policy', 'no-referrer')
  c.header('X-Robots-Tag', 'noindex, nofollow')
}

export function notInApp(c: Context): Response {
  c.header('Cache-Control', 'no-store')
  return c.text(AD_NOT_IN_APP, 404)
}

function founderHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
  c.header('Vary', 'Authorization')
}

/** Null when the caller is founder #1, otherwise the refusal to answer with. */
export async function founderOnly(
  c: Context,
  authenticate: (context: Context) => Promise<Resident | null>,
): Promise<Response | null> {
  founderHeaders(c)
  const resident = await authenticate(c)
  if (!resident) return err(c, 401, FOUNDER_AUTH_REFUSAL)
  if (resident.id !== 1) return err(c, 403, ADS_FOUNDER_ONLY)
  return null
}
