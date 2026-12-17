import { PayPalWebhookSignatureError, verifyPayPalWebhook } from './paypal-credit.ts'
import { adDisputeFacts, adPayPalCents, adPayPalConfig, type AdDisputeFacts, type AdPayPalConfig } from './ad-paypal.ts'
import { applyAdDispute, stopAdBillings } from './ad-money-problems.ts'
import {
  applyAdRefund,
  applyAdSale,
  applyAdSubscriptionNotice,
  recordOtherAdNotice,
  type AdNoticeOutcome,
  type AdSubscriptionState,
} from './ad-payments.ts'
import type { AdQuery, AdTransaction } from './ad-requests.ts'

// Decision 225: the ads' own PayPal listener at /ads/paypal/webhook, outside /api. It checks the
// signature against ADS_PAYPAL_WEBHOOK_ID before it reads anything in the notice, and it never
// reads or writes fee credit: a credit notice here, or an ad notice at the credit listener,
// changes nothing in the other's tables.

export const AD_WEBHOOK_MAX_BYTES = 1_048_576

const SIGNATURE_HEADERS = Object.freeze([
  'paypal-auth-algo', 'paypal-cert-url', 'paypal-transmission-id', 'paypal-transmission-sig', 'paypal-transmission-time',
])
const EVENT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u
const EVENT_TYPE = /^[A-Z][A-Z0-9._-]{2,127}$/u
const SALE_ID = /^[A-Za-z0-9._:-]{1,255}$/u
const PAYPAL_ID = /^[A-Za-z0-9._:-]{1,128}$/u
const SUBSCRIPTION_EVENTS: Readonly<Record<string, AdSubscriptionState>> = Object.freeze({
  'BILLING.SUBSCRIPTION.ACTIVATED': 'active',
  'BILLING.SUBSCRIPTION.SUSPENDED': 'suspended',
  'BILLING.SUBSCRIPTION.CANCELLED': 'cancelled',
  'BILLING.SUBSCRIPTION.EXPIRED': 'expired',
})
const CANCEL_REASON = 'This payment cannot buy an ad month, so the billing is cancelled and the payment will be refunded in full.'
const DISPUTE_EVENTS: ReadonlySet<string> = new Set(['CUSTOMER.DISPUTE.CREATED', 'CUSTOMER.DISPUTE.UPDATED', 'CUSTOMER.DISPUTE.RESOLVED'])
const PAYMENT_FAILED = 'BILLING.SUBSCRIPTION.PAYMENT.FAILED'

export const AD_WEBHOOK_REFUSALS = Object.freeze({
  unsigned: "This address takes only PayPal's signed notices about ad payments. Nothing was changed.",
  notVerified: "PayPal did not confirm this notice's signature. Nothing was changed.",
  size: `Send one JSON notice of at most ${AD_WEBHOOK_MAX_BYTES} bytes. Nothing was changed.`,
  shape: 'This notice is not one JSON object. Nothing was changed.',
  notSetUp: 'Ad payments are not set up yet. Nothing was changed; PayPal should send this notice again later.',
  unavailable: 'Ad payments could not take this notice right now. Nothing was changed; PayPal should send it again.',
  notLinked: 'This notice is for a PayPal subscription the city has not saved yet. Nothing was changed; PayPal should send it again.',
})

export type AdWebhookAnswer = Readonly<{ status: 200 | 400 | 401 | 503; body: Readonly<Record<string, unknown>> }>

export type AdWebhookDependencies = Readonly<{
  environment: Readonly<Record<string, string | undefined>>
  query: AdQuery
  transaction: AdTransaction
  fetcher?: typeof fetch
}>

const refuse = (status: 400 | 401 | 503, error: string): AdWebhookAnswer => Object.freeze({ status, body: Object.freeze({ error }) })

/** True only when every PayPal transmission header is present, before anything else is read. */
export function hasAdWebhookSignature(headers: Headers): boolean {
  return SIGNATURE_HEADERS.every(name => (headers.get(name) ?? '').trim() !== '')
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function jsonObject(rawBody: Buffer): JsonObject | null {
  const text = rawBody.toString('utf8')
  if (!Buffer.from(text, 'utf8').equals(rawBody)) return null
  try {
    const parsed = JSON.parse(text) as unknown
    return isObject(parsed) ? parsed : null
  } catch {
    return null
  }
}

type ParsedNotice =
  | Readonly<{ kind: 'sale'; eventId: string; eventType: string; saleId: string; subscriptionId: string; amountCents: number; currency: string; saleAt: Date; customId: string | null }>
  | Readonly<{ kind: 'refund' | 'reversal'; eventId: string; eventType: string; saleId: string; refundId: string | null; amountCents: number; currency: string; occurredAt: Date }>
  | Readonly<{ kind: 'subscription'; eventId: string; eventType: string; subscriptionId: string; planId: string | null; state: AdSubscriptionState; occurredAt: Date }>
  | Readonly<{ kind: 'dispute'; eventId: string; eventType: string } & AdDisputeFacts>
  | Readonly<{ kind: 'other'; eventId: string; eventType: string; resourceId?: string | null; occurredAt?: Date | null }>
  | Readonly<{ kind: 'unusable'; field: string }>

function time(value: unknown): Date | null {
  if (typeof value !== 'string' || value.length > 64) return null
  const parsed = new Date(value)
  return Number.isFinite(parsed.getTime()) ? parsed : null
}

function saleAmount(resource: JsonObject): Readonly<{ total: unknown; currency: unknown }> {
  if (isObject(resource.amount)) return { total: resource.amount.total, currency: resource.amount.currency }
  const gross = isObject(resource.amount_with_breakdown) && isObject(resource.amount_with_breakdown.gross_amount)
    ? resource.amount_with_breakdown.gross_amount
    : {}
  return { total: gross.value, currency: gross.currency_code }
}

/** Reads a notice PayPal already verified. Every field that decides anything is checked here. */
function parseNotice(event: JsonObject): ParsedNotice {
  const eventId = typeof event.id === 'string' && EVENT_ID.test(event.id) ? event.id : null
  if (eventId === null) return { kind: 'unusable', field: 'event id' }
  const eventType = typeof event.event_type === 'string' && EVENT_TYPE.test(event.event_type) ? event.event_type : null
  if (eventType === null) return { kind: 'unusable', field: 'event type' }
  const resource = isObject(event.resource) ? event.resource : {}
  if (eventType === 'PAYMENT.SALE.COMPLETED') {
    const state = resource.state ?? resource.status
    if (typeof state !== 'string' || state.toLowerCase() !== 'completed') return { kind: 'unusable', field: 'completed sale state' }
    const saleId = typeof resource.id === 'string' && SALE_ID.test(resource.id) ? resource.id : null
    if (saleId === null) return { kind: 'unusable', field: 'sale id' }
    const subscriptionId = typeof resource.billing_agreement_id === 'string' && PAYPAL_ID.test(resource.billing_agreement_id)
      ? resource.billing_agreement_id
      : null
    if (subscriptionId === null) return { kind: 'unusable', field: 'subscription id' }
    const amount = saleAmount(resource)
    const amountCents = adPayPalCents(amount.total, 'sale')
    if (amountCents === null || typeof amount.currency !== 'string') return { kind: 'unusable', field: 'amount' }
    const saleAt = time(resource.create_time)
    if (saleAt === null) return { kind: 'unusable', field: 'sale time' }
    // PayPal may echo the subscription's custom_id on the sale; an empty one says nothing.
    const custom = [resource.custom, resource.custom_id].find(value => typeof value === 'string' && value !== '') as string | undefined
    return { kind: 'sale', eventId, eventType, saleId, subscriptionId, amountCents, currency: amount.currency, saleAt, customId: custom ?? null }
  }
  if (eventType === 'PAYMENT.SALE.REFUNDED' || eventType === 'PAYMENT.SALE.REVERSED') {
    const saleId = typeof resource.sale_id === 'string' && SALE_ID.test(resource.sale_id) ? resource.sale_id : null
    // Without its sale a refund cannot be matched, and one PayPal has not completed returns
    // nothing yet; each is kept like any other notice.
    const refundState = resource.state ?? resource.status
    if (saleId === null || (refundState !== undefined && (typeof refundState !== 'string' || refundState.toLowerCase() !== 'completed'))) {
      return { kind: 'other', eventId, eventType }
    }
    const refundId = typeof resource.id === 'string' && SALE_ID.test(resource.id) ? resource.id : null
    const amount = isObject(resource.amount) ? resource.amount : {}
    const amountCents = adPayPalCents(amount.total, 'refund')
    if (amountCents === null || typeof amount.currency !== 'string') return { kind: 'unusable', field: 'amount' }
    const occurredAt = time(resource.create_time) ?? time(resource.update_time) ?? time(event.create_time)
    if (occurredAt === null) return { kind: 'unusable', field: 'refund time' }
    return {
      kind: eventType === 'PAYMENT.SALE.REVERSED' ? 'reversal' : 'refund',
      eventId, eventType, saleId, refundId, amountCents, currency: amount.currency, occurredAt,
    }
  }
  // Decision 226: a dispute keeps PayPal's latest word on it; a failed payment names its billing.
  if (DISPUTE_EVENTS.has(eventType)) {
    const facts = adDisputeFacts(resource)
    if (facts !== null) return { kind: 'dispute', eventId, eventType, ...facts }
    const disputeId = typeof resource.dispute_id === 'string' && PAYPAL_ID.test(resource.dispute_id) ? resource.dispute_id : null
    return { kind: 'other', eventId, eventType, resourceId: disputeId }
  }
  if (eventType === PAYMENT_FAILED) {
    const subscriptionId = typeof resource.id === 'string' && PAYPAL_ID.test(resource.id) ? resource.id : null
    return { kind: 'other', eventId, eventType, resourceId: subscriptionId, occurredAt: time(event.create_time) }
  }
  const state = SUBSCRIPTION_EVENTS[eventType]
  if (state !== undefined) {
    const subscriptionId = typeof resource.id === 'string' && PAYPAL_ID.test(resource.id) ? resource.id : null
    if (subscriptionId === null) return { kind: 'unusable', field: 'subscription id' }
    const planId = typeof resource.plan_id === 'string' && PAYPAL_ID.test(resource.plan_id) ? resource.plan_id : null
    // Its time orders it against other notices for the same subscription.
    const occurredAt = time(resource.status_update_time) ?? time(event.create_time)
    if (occurredAt === null) return { kind: 'unusable', field: 'notice time' }
    return { kind: 'subscription', eventId, eventType, subscriptionId, planId, state, occurredAt }
  }
  return { kind: 'other', eventId, eventType }
}

async function applyNotice(
  notice: Exclude<ParsedNotice, { kind: 'unusable' }>,
  config: AdPayPalConfig,
  dependencies: AdWebhookDependencies,
): Promise<AdNoticeOutcome> {
  switch (notice.kind) {
    case 'sale': return await applyAdSale(dependencies.transaction, config.environment, notice)
    case 'refund':
    case 'reversal': return await applyAdRefund(dependencies.transaction, config.environment, notice)
    case 'subscription': {
      const applied = await applyAdSubscriptionNotice(dependencies.transaction, config.environment, notice)
      // Decision 226: billing this city never saved is kept once, never retried for days;
      // Check PayPal reads the state of all billing the city did save.
      if (applied.outcome !== 'not_linked') return applied
      return await recordOtherAdNotice(dependencies.query, config.environment, {
        eventId: notice.eventId, eventType: notice.eventType, resourceId: notice.subscriptionId, occurredAt: notice.occurredAt,
      })
    }
    case 'dispute': return await applyAdDispute(dependencies.transaction, config.environment, notice)
    case 'other': return await recordOtherAdNotice(dependencies.query, config.environment, notice)
  }
}

/**
 * After a payment that buys no month is saved: ask PayPal to stop the billing, and record the
 * answer. The payment is already saved, so nothing here can undo it: if PayPal's answer cannot
 * be recorded, the owner's list keeps saying the cancel is not confirmed.
 */
async function cancelBilling(subscriptionId: string, config: AdPayPalConfig, dependencies: AdWebhookDependencies): Promise<boolean> {
  const [result] = await stopAdBillings(dependencies.query, config, [subscriptionId], CANCEL_REASON, dependencies.fetcher ?? fetch)
  return result?.outcome === 'cancelled' || result?.outcome === 'ended_cancelled' || result?.outcome === 'ended_expired'
}

async function verified(rawBody: Buffer, headers: Headers, config: AdPayPalConfig, dependencies: AdWebhookDependencies): Promise<AdWebhookAnswer | null> {
  try {
    const ok = await verifyPayPalWebhook(config.paypal, { rawBody, headers }, dependencies.fetcher ?? fetch)
    return ok ? null : refuse(401, AD_WEBHOOK_REFUSALS.notVerified)
  } catch (error) {
    return error instanceof PayPalWebhookSignatureError
      ? refuse(401, AD_WEBHOOK_REFUSALS.notVerified)
      : refuse(503, AD_WEBHOOK_REFUSALS.unavailable)
  }
}

/**
 * One notice at the ad listener. Unsigned: 401 before anything else, set up or not. Not set up:
 * 503. Then the signature, then the notice. A notice for a subscription the city has not saved
 * yet answers 503 so PayPal sends it again; nothing here ever answers 500.
 */
export async function receiveAdPayPalNotice(
  rawBody: Buffer,
  headers: Headers,
  dependencies: AdWebhookDependencies,
): Promise<AdWebhookAnswer> {
  if (!hasAdWebhookSignature(headers)) return refuse(401, AD_WEBHOOK_REFUSALS.unsigned)
  const config = adPayPalConfig(dependencies.environment)
  if (config === null) return refuse(503, AD_WEBHOOK_REFUSALS.notSetUp)
  if (rawBody.byteLength === 0 || rawBody.byteLength > AD_WEBHOOK_MAX_BYTES) return refuse(400, AD_WEBHOOK_REFUSALS.size)
  const event = jsonObject(rawBody)
  if (event === null) return refuse(400, AD_WEBHOOK_REFUSALS.shape)
  const refused = await verified(rawBody, headers, config, dependencies)
  if (refused) return refused
  // Only now, after PayPal confirmed the untouched bytes, is the notice read.
  const notice = parseNotice(event)
  if (notice.kind === 'unusable') return refuse(400, `This PayPal notice has no usable ${notice.field}. Nothing was changed.`)
  try {
    const applied = await applyNotice(notice, config, dependencies)
    if (applied.outcome === 'not_linked') return refuse(503, AD_WEBHOOK_REFUSALS.notLinked)
    if (applied.outcome === 'mismatch') return refuse(400, `This PayPal notice does not match an ad: ${applied.reason}. Nothing was changed.`)
    if (applied.outcome === 'refund_due') {
      const cancelled = await cancelBilling(applied.cancelSubscriptionId, config, dependencies)
      return Object.freeze({ status: 200, body: Object.freeze({ received: true, outcome: 'refund_due', billing_cancelled: cancelled }) })
    }
    return Object.freeze({ status: 200, body: Object.freeze({ received: true, ...applied }) })
  } catch {
    return refuse(503, AD_WEBHOOK_REFUSALS.unavailable)
  }
}
