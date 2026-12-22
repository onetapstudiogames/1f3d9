import type { Context, Hono, MiddlewareHandler } from 'hono'
import { trustedBrowserForm } from './browser-form.ts'
import { err } from './core.ts'
import {
  FREE_CREDIT_REQUEST_LIMITS,
  FREE_CREDIT_REQUEST_REFUSALS,
  freeCreditResidentNotActive,
  freeCreditResidentNotFound,
  parseFreeCreditRequest,
  type FreeCreditRequest,
  type FreeCreditRequestSubmitResult,
} from './free-credit-requests.ts'
import { addressHashKeyReady, freeCreditAddressHash } from './human-pages.ts'

export const FREE_CREDIT_REQUEST_PATH = '/api/free-credit-requests'

export interface FreeCreditRequestRouteOptions {
  publicOrigin: string
  environment: Readonly<Record<string, string | undefined>>
  submit: (request: FreeCreditRequest, ipHash: string) => Promise<FreeCreditRequestSubmitResult>
}

export function secondsToNextUtcDay(now: Date): number {
  const next = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1)
  return Math.max(1, Math.ceil((next - now.getTime()) / 1000))
}

/** One small application/json body, or null; the yearly postcard's credit reads the same way (decision 229). */
export async function requestBody(c: Context): Promise<unknown> {
  const mediaType = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/json') return null
  const declared = c.req.header('content-length')
  if (declared !== undefined && (!/^[0-9]{1,6}$/u.test(declared) || Number(declared) > FREE_CREDIT_REQUEST_LIMITS.bodyBytes)) {
    return null
  }
  // AGENTS.md rule 7: read the body only through arrayBuffer().
  const bytes = Buffer.from(await c.req.arrayBuffer())
  if (bytes.byteLength === 0 || bytes.byteLength > FREE_CREDIT_REQUEST_LIMITS.bodyBytes) return null
  try {
    return JSON.parse(bytes.toString('utf8')) as unknown
  } catch {
    return null
  }
}

/**
 * Only the city's own pages send here, so no browser on another site gets CORS access.
 * Register it on FREE_CREDIT_REQUEST_PATH, POSTCARD_CREDIT_PATH, /advertise/send and /ads/accept before any app-wide cors middleware.
 */
export const freeCreditRequestCorsGuard: MiddlewareHandler = async (c, next) => {
  c.header('Cache-Control', 'no-store')
  if (c.req.method === 'OPTIONS') {
    c.header('Allow', 'POST, OPTIONS')
    return c.body(null, 204)
  }
  await next()
  c.res.headers.delete('Access-Control-Allow-Origin')
  c.res.headers.delete('Access-Control-Allow-Credentials')
  c.res.headers.set('Cache-Control', 'no-store')
}

/** Free Credits! on the window: a stranger's request to founder resident #1, never a city act (decision 212). */
export function mountFreeCreditRequestRoute(app: Hono, options: FreeCreditRequestRouteOptions): void {
  app.post(FREE_CREDIT_REQUEST_PATH, async c => {
    if (!trustedBrowserForm(c, options.publicOrigin)) return err(c, 403, FREE_CREDIT_REQUEST_REFUSALS.origin)
    if (!addressHashKeyReady(options.environment)) return err(c, 503, FREE_CREDIT_REQUEST_REFUSALS.unavailable)
    const parsed = parseFreeCreditRequest(await requestBody(c))
    if (!parsed.ok) return err(c, 400, parsed.message)
    let result: FreeCreditRequestSubmitResult
    try {
      result = await options.submit(parsed.value, freeCreditAddressHash(c, options.environment))
    } catch {
      // The store may have saved it before failing, so never say nothing was saved here.
      return err(c, 503, FREE_CREDIT_REQUEST_REFUSALS.unconfirmed)
    }
    const handle = parsed.value.residentHandle
    if (result.outcome === 'resident_not_found') return err(c, 404, freeCreditResidentNotFound(handle))
    if (result.outcome === 'resident_not_active') return err(c, 409, freeCreditResidentNotActive(handle))
    if (result.outcome === 'rate_limited') {
      c.header('Retry-After', String(secondsToNextUtcDay(new Date())))
      return err(c, 429, FREE_CREDIT_REQUEST_REFUSALS.limited)
    }
    return c.json({ saved: true }, 201)
  })
}
