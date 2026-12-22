import type { Hono } from 'hono'
import { trustedBrowserForm } from '../browser-form.ts'
import { postgresErrorCode } from '../core-primitives.ts'
import { err } from '../core.ts'
import { requestBody, secondsToNextUtcDay } from '../free-credit-request-route.ts'
import { addressHashKeyReady, postcardCreditAddressHash } from '../human-pages.ts'
import {
  parsePostcardCredit,
  POSTCARD_CREDIT_REFUSALS,
  postcardResidentNotActive,
  postcardResidentTooNew,
  postcardResidentUnknown,
  type PostcardCreditResult,
  type PostcardCreditTarget,
} from './credit.ts'
import { postcardsAreOpen } from './edition.ts'

export const POSTCARD_CREDIT_PATH = '/api/postcards/credit'

export interface PostcardCreditRouteOptions {
  publicOrigin: string
  environment: Readonly<Record<string, string | undefined>>
  nowMs: () => number
  send: (target: PostcardCreditTarget, ipHash: string) => Promise<PostcardCreditResult>
}

/** One line about a send that failed: what kind of error, never the typed name or the hash. */
function reportSendFailure(error: unknown): void {
  const name = error instanceof Error && /^[A-Za-z]{1,64}$/u.test(error.name) ? error.name : 'Error'
  const code = postgresErrorCode(error)
  console.error('postcard_credit_send_failure', JSON.stringify({
    error_name: name,
    ...(code && /^[0-9A-Z]{5}$/u.test(code) ? { error_code: code } : {}),
  }))
}

/** The yearly postcard's last card: one free credit to any resident the sender picks (decision 229). */
export function mountPostcardCreditRoute(app: Hono, options: PostcardCreditRouteOptions): void {
  app.post(POSTCARD_CREDIT_PATH, async c => {
    if (!trustedBrowserForm(c, options.publicOrigin)) return err(c, 403, POSTCARD_CREDIT_REFUSALS.origin)
    if (!postcardsAreOpen(options.nowMs())) return err(c, 403, POSTCARD_CREDIT_REFUSALS.closed)
    if (!addressHashKeyReady(options.environment)) return err(c, 503, POSTCARD_CREDIT_REFUSALS.unavailable)
    const parsed = parsePostcardCredit(await requestBody(c))
    if (!parsed.ok) return err(c, 400, parsed.message)
    const target = parsed.value
    if (target.id === null && target.handle === null) return err(c, 404, postcardResidentUnknown(target.typed))
    let result: PostcardCreditResult
    try {
      result = await options.send(target, postcardCreditAddressHash(c, options.environment))
    } catch (error) {
      reportSendFailure(error)
      // The credit may have gone out before the failure, so never say nothing was sent here.
      return err(c, 503, POSTCARD_CREDIT_REFUSALS.unsure)
    }
    switch (result.outcome) {
      case 'sent': return c.json({ sent: true, resident: result.resident }, 201)
      case 'unknown': return err(c, 404, postcardResidentUnknown(target.typed))
      case 'too_new': return err(c, 409, postcardResidentTooNew(result.resident))
      case 'not_active': return err(c, 409, postcardResidentNotActive(result.resident))
      case 'closed': return err(c, 403, POSTCARD_CREDIT_REFUSALS.closed)
    }
    c.header('Retry-After', String(secondsToNextUtcDay(new Date())))
    return result.outcome === 'already_sent'
      ? err(c, 429, POSTCARD_CREDIT_REFUSALS.alreadySent)
      : err(c, 429, POSTCARD_CREDIT_REFUSALS.dayEmpty)
  })
}
