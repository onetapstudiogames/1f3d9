import {
  paypalReadiness,
  requestPayPalAccessToken,
  type PayPalEnvironment,
} from './paypal-credit.ts'

// Decision 225: ads have their own PayPal app, read only from the four ADS_PAYPAL_* settings.
// The fee-credit app's PAYPAL_* settings are never read here, and nothing here touches fee credit.

export type AdPayPalEnvironmentName = 'sandbox' | 'live'

export type AdPayPalConfig = Readonly<{
  environment: AdPayPalEnvironmentName
  /** The ads keys under the names verifyPayPalWebhook and requestPayPalAccessToken read. */
  paypal: PayPalEnvironment
}>

/** The ads PayPal app, or null until all four ADS_PAYPAL_* settings are valid. */
export function adPayPalConfig(environment: Readonly<Record<string, string | undefined>>): AdPayPalConfig | null {
  const paypal = Object.freeze({
    PAYPAL_CLIENT_ID: environment.ADS_PAYPAL_CLIENT_ID,
    PAYPAL_CLIENT_SECRET: environment.ADS_PAYPAL_CLIENT_SECRET,
    PAYPAL_WEBHOOK_ID: environment.ADS_PAYPAL_WEBHOOK_ID,
    PAYPAL_ENV: environment.ADS_PAYPAL_ENV,
  })
  const readiness = paypalReadiness(paypal)
  return readiness.ready ? Object.freeze({ environment: readiness.environment, paypal }) : null
}

const API_ORIGIN: Readonly<Record<AdPayPalEnvironmentName, string>> = Object.freeze({
  sandbox: 'https://api-m.sandbox.paypal.com',
  live: 'https://api-m.paypal.com',
})
const APPROVAL_HOST: Readonly<Record<AdPayPalEnvironmentName, string>> = Object.freeze({
  sandbox: 'www.sandbox.paypal.com',
  live: 'www.paypal.com',
})
const TIMEOUT_MS = 8_000
const MAX_RESPONSE_BYTES = 1_048_576
const PAYPAL_ID = /^[A-Za-z0-9._:-]{1,128}$/u
const REQUEST_ID = /^ad-[a-z]+(?:-[a-z0-9]+)+$/u
/** The longest list check: PayPal's largest page size, a few pages. */
const LIST_PAGE_SIZE = 20
const LIST_PAGES = 5

/**
 * A PayPal call that did not succeed. definite is true when PayPal answered with a refusal,
 * so nothing was made; false when the answer was lost or unreadable, so something may have been.
 */
export class AdPayPalFailure extends Error {
  readonly definite: boolean

  constructor(message: string, definite: boolean) {
    super(message)
    this.name = 'AdPayPalFailure'
    this.definite = definite
  }
}

type JsonObject = Record<string, unknown>

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function paypalId(value: unknown): string | null {
  return typeof value === 'string' && PAYPAL_ID.test(value) ? value : null
}

async function call(
  config: AdPayPalConfig,
  method: 'GET' | 'POST',
  path: string,
  label: string,
  fetcher: typeof fetch,
  options: Readonly<{ requestId?: string; body?: unknown }> = {},
): Promise<JsonObject | null> {
  if (options.requestId !== undefined && !REQUEST_ID.test(options.requestId)) {
    throw new AdPayPalFailure(`${label}: the PayPal request id is not one the city makes`, true)
  }
  let response: Response
  try {
    const token = await requestPayPalAccessToken(config.paypal, fetcher)
    response = await fetcher(`${API_ORIGIN[config.environment]}${path}`, {
      method,
      headers: {
        authorization: `Bearer ${token.accessToken}`,
        accept: 'application/json',
        ...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(options.requestId === undefined ? {} : { 'paypal-request-id': options.requestId }),
        ...(method === 'POST' ? { prefer: 'return=representation' } : {}),
      },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      redirect: 'error',
      signal: AbortSignal.timeout(TIMEOUT_MS),
    })
  } catch {
    throw new AdPayPalFailure(`${label}: PayPal did not answer`, false)
  }
  const text = await response.text().catch(() => null)
  if (text === null || Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) {
    throw new AdPayPalFailure(`${label}: PayPal's answer could not be read`, false)
  }
  if (response.status >= 400 && response.status < 500) {
    throw new AdPayPalFailure(`${label}: PayPal refused with status ${response.status}`, true)
  }
  if (!response.ok) throw new AdPayPalFailure(`${label}: PayPal failed with status ${response.status}`, false)
  if (text.trim() === '') return null
  try {
    const decoded = JSON.parse(text) as unknown
    if (isObject(decoded)) return decoded
  } catch {
    // Falls through to the same failure as a non-object answer.
  }
  throw new AdPayPalFailure(`${label}: PayPal's answer could not be read`, false)
}

/** PayPal may omit trailing zeros. Read exact cents without rounding. Refunds can carry a minus sign. */
export function adPayPalCents(value: unknown, kind: 'plan' | 'sale' | 'refund'): number | null {
  if (typeof value !== 'string') return null
  const match = /^(-?)([0-9]{1,7})(?:\.([0-9]{1,2}))?$/u.exec(value)
  if (!match || (match[1] === '-' && kind !== 'refund')) return null
  return Number(match[2]) * 100 + Number((match[3] ?? '').padEnd(2, '0'))
}

function dollars(priceCents: number): string {
  return `${Math.floor(priceCents / 100)}.${String(priceCents % 100).padStart(2, '0')}`
}

/** The one PayPal product the ad plans belong to. */
export async function createAdProduct(
  config: AdPayPalConfig,
  requestId: string,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const answer = await call(config, 'POST', '/v1/catalogs/products', 'Making the ads product', fetcher, {
    requestId,
    body: {
      name: '1F3D9 window ads',
      description: 'A picture and link on the public 1F3D9 window, billed monthly. Business income of TWAMD LLC.',
      type: 'SERVICE',
    },
  })
  const id = paypalId(answer?.id)
  if (id === null) throw new AdPayPalFailure("Making the ads product: PayPal's answer had no product id", false)
  return id
}

/** One monthly plan at one price: active, USD, no outstanding balance billing, one failed payment suspends. */
export async function createAdPlan(
  config: AdPayPalConfig,
  input: Readonly<{ productId: string; priceCents: number; requestId: string }>,
  fetcher: typeof fetch = fetch,
): Promise<string> {
  const answer = await call(config, 'POST', '/v1/billing/plans', 'Making an ad plan', fetcher, {
    requestId: input.requestId,
    body: {
      product_id: input.productId,
      name: `1F3D9 window ad, $${dollars(input.priceCents)} a month`,
      status: 'ACTIVE',
      billing_cycles: [{
        frequency: { interval_unit: 'MONTH', interval_count: 1 },
        tenure_type: 'REGULAR',
        sequence: 1,
        total_cycles: 0,
        pricing_scheme: { fixed_price: { currency_code: 'USD', value: dollars(input.priceCents) } },
      }],
      payment_preferences: { auto_bill_outstanding: false, payment_failure_threshold: 1 },
    },
  })
  const id = paypalId(answer?.id)
  if (id === null) throw new AdPayPalFailure("Making an ad plan: PayPal's answer had no plan id", false)
  return id
}

export type AdPlanReport = Readonly<{
  plan_id: string
  status: string | null
  currency: string | null
  price: string | null
  interval: string | null
  auto_bill_outstanding: boolean | null
  payment_failure_threshold: number | null
  ok: boolean
}>

/** What PayPal says a plan is, and whether that is exactly what an ad plan at this price must be. */
export async function readAdPlan(
  config: AdPayPalConfig,
  input: Readonly<{ planId: string; priceCents: number }>,
  fetcher: typeof fetch = fetch,
): Promise<AdPlanReport> {
  const plan = await call(config, 'GET', `/v1/billing/plans/${encodeURIComponent(input.planId)}`, 'Reading an ad plan', fetcher) ?? {}
  const cycles = Array.isArray(plan.billing_cycles) ? plan.billing_cycles.filter(isObject) : []
  const cycle = cycles.length === 1 ? cycles[0]! : {}
  const frequency = isObject(cycle.frequency) ? cycle.frequency : {}
  const scheme = isObject(cycle.pricing_scheme) && isObject(cycle.pricing_scheme.fixed_price) ? cycle.pricing_scheme.fixed_price : {}
  const preferences = isObject(plan.payment_preferences) ? plan.payment_preferences : {}
  const status = typeof plan.status === 'string' ? plan.status : null
  const currency = typeof scheme.currency_code === 'string' ? scheme.currency_code : null
  const price = typeof scheme.value === 'string' ? scheme.value : null
  const interval = typeof frequency.interval_unit === 'string' && Number.isInteger(frequency.interval_count)
    ? `${String(frequency.interval_count)} ${frequency.interval_unit}`
    : null
  const autoBill = typeof preferences.auto_bill_outstanding === 'boolean' ? preferences.auto_bill_outstanding : null
  const threshold = Number.isInteger(preferences.payment_failure_threshold) ? Number(preferences.payment_failure_threshold) : null
  return Object.freeze({
    plan_id: input.planId,
    status,
    currency,
    price,
    interval,
    auto_bill_outstanding: autoBill,
    payment_failure_threshold: threshold,
    ok: plan.id === input.planId && status === 'ACTIVE' && currency === 'USD' && adPayPalCents(price, 'plan') === input.priceCents
      && interval === '1 MONTH' && cycle.tenure_type === 'REGULAR' && cycle.total_cycles === 0
      && autoBill === false && threshold === 1,
  })
}

function approvalLink(config: AdPayPalConfig, subscription: JsonObject): string | null {
  const links = Array.isArray(subscription.links) ? subscription.links.filter(isObject) : []
  const link = links.find(candidate => candidate.rel === 'approve')
  if (!link || typeof link.href !== 'string' || (link.method !== undefined && link.method !== 'GET')) return null
  try {
    const url = new URL(link.href)
    if (url.protocol !== 'https:' || url.hostname !== APPROVAL_HOST[config.environment] || url.username || url.password
      || url.href.length > 2_048 || /[\s\u0000-\u001F\u007F]/u.test(url.href)) return null
    return url.href
  } catch {
    return null
  }
}

export type AdSubscriptionAnswer = Readonly<{
  subscriptionId: string
  status: string
  customId: string | null
  planId: string | null
  approvalUrl: string | null
}>

function subscriptionAnswer(config: AdPayPalConfig, value: unknown): AdSubscriptionAnswer | null {
  if (!isObject(value)) return null
  const subscriptionId = paypalId(value.id)
  if (subscriptionId === null || typeof value.status !== 'string') return null
  return Object.freeze({
    subscriptionId,
    status: value.status,
    customId: typeof value.custom_id === 'string' ? value.custom_id : null,
    planId: paypalId(value.plan_id),
    approvalUrl: approvalLink(config, value),
  })
}

/**
 * Makes the PayPal subscription for one ad version. custom_id is the version id; the return
 * and cancel addresses carry only the checkout's own id, never the invitation link (decision 225).
 */
export async function createAdSubscription(
  config: AdPayPalConfig,
  input: Readonly<{ planId: string; versionId: number; requestId: string; returnUrl: string; cancelUrl: string }>,
  fetcher: typeof fetch = fetch,
): Promise<AdSubscriptionAnswer & Readonly<{ approvalUrl: string }>> {
  const answer = subscriptionAnswer(config, await call(config, 'POST', '/v1/billing/subscriptions', 'Starting the PayPal checkout', fetcher, {
    requestId: input.requestId,
    body: {
      plan_id: input.planId,
      custom_id: String(input.versionId),
      application_context: {
        user_action: 'SUBSCRIBE_NOW',
        shipping_preference: 'NO_SHIPPING',
        return_url: input.returnUrl,
        cancel_url: input.cancelUrl,
      },
    },
  }))
  // A subscription PayPal says is on another plan, or for another ad, is never linked.
  if (answer === null || answer.status !== 'APPROVAL_PENDING' || answer.approvalUrl === null
    || (answer.customId !== null && answer.customId !== String(input.versionId))
    || (answer.planId !== null && answer.planId !== input.planId)) {
    throw new AdPayPalFailure("Starting the PayPal checkout: PayPal's answer was not a subscription waiting for approval", false)
  }
  return Object.freeze({ ...answer, approvalUrl: answer.approvalUrl })
}

/**
 * The subscriptions PayPal lists for one plan, made within the given times, that carry this
 * version id and no other plan. Used only after 72 hours, when PayPal no longer answers a
 * repeated request id.
 */
export async function findAdSubscriptions(
  config: AdPayPalConfig,
  input: Readonly<{ planId: string; versionId: number; createdAfter: Date; createdBefore: Date }>,
  fetcher: typeof fetch = fetch,
): Promise<readonly AdSubscriptionAnswer[]> {
  const found: AdSubscriptionAnswer[] = []
  for (let page = 1; page <= LIST_PAGES; page += 1) {
    const query = new URLSearchParams({
      plan_ids: input.planId,
      created_after: input.createdAfter.toISOString(),
      created_before: input.createdBefore.toISOString(),
      page_size: String(LIST_PAGE_SIZE),
      page: String(page),
    })
    const answer = await call(config, 'GET', `/v1/billing/subscriptions?${query}`, 'Checking PayPal for an earlier checkout', fetcher)
    const listed = Array.isArray(answer?.subscriptions) ? answer.subscriptions : null
    if (listed === null) throw new AdPayPalFailure("Checking PayPal for an earlier checkout: PayPal's answer had no list", false)
    for (const item of listed) {
      const subscription = subscriptionAnswer(config, item)
      if (subscription && subscription.customId === String(input.versionId)
        && (subscription.planId === null || subscription.planId === input.planId)) found.push(subscription)
    }
    if (listed.length < LIST_PAGE_SIZE) return Object.freeze(found)
  }
  throw new AdPayPalFailure('Checking PayPal for an earlier checkout: PayPal listed more subscriptions than the city reads', false)
}

/** Stops future billing. PayPal answers 204 with no body. */
export async function cancelAdSubscription(
  config: AdPayPalConfig,
  input: Readonly<{ subscriptionId: string; reason: string }>,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await call(config, 'POST', `/v1/billing/subscriptions/${encodeURIComponent(input.subscriptionId)}/cancel`,
    'Cancelling ad billing', fetcher, { body: { reason: input.reason.slice(0, 128) } })
}
