import type { Context, Hono } from 'hono'
import { declaredBodyLength } from './bounded-body.ts'
import { trustedBrowserForm } from './browser-form.ts'
import { err } from './core.ts'
import { stampSeason } from './season/stamp.ts'
import { adPrice, readOpenAdInvitation, type AdInvitation } from './ad-requests.ts'
import {
  AD_ACCEPT_PATH,
  AD_CHECKOUT_PATH,
  AD_INVITE_CSP,
  AD_WEBHOOK_PATH,
  renderAdAcceptPage,
  renderAdCheckoutPage,
  type AdAcceptAnswer,
  type AdPayable,
} from './advertise-page.ts'
import {
  AdPayPalFailure,
  adPayPalConfig,
  createAdPlan,
  createAdProduct,
  createAdSubscription,
  findAdSubscriptions,
  readAdPlan,
  type AdPayPalConfig,
} from './ad-paypal.ts'
import {
  AD_PRICES_CENTS,
  abandonAdCheckout,
  adSubscriptionState,
  adVersionBilledElsewhere,
  claimAdCheckout,
  closeEndedAdCheckout,
  markAdCheckoutSent,
  markAdPlanChecked,
  readAdCheckoutOutcome,
  readAdPlans,
  saveAdCheckoutSubscription,
  saveAdPlan,
  type AdCheckout,
} from './ad-payments.ts'
import { AD_WEBHOOK_MAX_BYTES, AD_WEBHOOK_REFUSALS, hasAdWebhookSignature, receiveAdPayPalNotice } from './ad-paypal-webhook.ts'
import { adsOpen, founderOnly, inApp, notInApp, pageHeaders } from './ad-route-helpers.ts'
import type { AdRouteDependencies } from './ad-routes.ts'

// Decision 225: Accept on the invitation page, the PayPal return page, the ads' own PayPal
// listener, and founder #1's plan setup. Paying is TWAMD's business, outside the city.

const ACCEPT_BODY_BYTES = 256
const INVITATION_TOKEN = /^[A-Za-z0-9_-]{43}$/u
const LIVE_STATES: ReadonlySet<string> = new Set(['approval_pending', 'active', 'suspended'])
const ENDED_STATES: ReadonlySet<string> = new Set(['cancelled', 'expired'])
/** How far before a stale checkout's own time PayPal is asked to look. */
const LIST_MARGIN_MS = 5 * 60_000

/**
 * Accept works only with the ads' PayPal keys set, and while the shop is closed only for an
 * invitation whose request came from founder #1's private test path (decision 225).
 */
export function adInvitationPayable(
  environment: Readonly<Record<string, string | undefined>>,
  invitation: AdInvitation,
  config: AdPayPalConfig | null,
): AdPayable {
  if (config === null) return 'not_set_up'
  return adsOpen(environment) || invitation.sentBy === 'test' ? 'yes' : 'not_open'
}

async function acceptToken(c: Context): Promise<string | null> {
  const mediaType = (c.req.header('content-type') ?? '').split(';', 1)[0]?.trim().toLowerCase()
  if (mediaType !== 'application/x-www-form-urlencoded') return null
  if (declaredBodyLength(c.req.header('content-length'), ACCEPT_BODY_BYTES) === 'unusable') return null
  // AGENTS.md rule 7: read the body only through text().
  const body = await c.req.text()
  if (Buffer.byteLength(body, 'utf8') > ACCEPT_BODY_BYTES) return null
  const form = new URLSearchParams(body)
  const token = form.get('invitation')
  return [...form.keys()].length === 1 && token !== null && INVITATION_TOKEN.test(token) ? token : null
}

/** The PayPal link while approval waits; "approved" only once PayPal billing is active or suspended. */
function answered(checkout: AdCheckout): AdAcceptAnswer {
  // Decision 226: withdrawn or taken down while PayPal made it: no link, the invitation is closed.
  if (checkout.closed) return Object.freeze({ kind: 'closed' })
  if (checkout.subscriptionState === 'approval_pending' && checkout.approvalUrl !== null) {
    return Object.freeze({ kind: 'go', approvalUrl: checkout.approvalUrl })
  }
  if (checkout.subscriptionState === 'active' || checkout.subscriptionState === 'suspended') return Object.freeze({ kind: 'approved' })
  return Object.freeze({ kind: 'unknown' })
}

/**
 * After 72 hours PayPal no longer answers a repeated request id with the same subscription, so
 * before a new one is made PayPal is asked for any live subscription it made for this version.
 * Null means none was found and the old checkout was closed.
 */
async function checkPayPalFirst(
  dependencies: AdRouteDependencies,
  config: AdPayPalConfig,
  checkout: AdCheckout,
): Promise<AdCheckout | null> {
  const found = await findAdSubscriptions(config, {
    planId: checkout.planId,
    versionId: checkout.versionId,
    createdAfter: new Date(checkout.createdAt.getTime() - LIST_MARGIN_MS),
    createdBefore: new Date(),
  }, dependencies.fetcher ?? fetch)
  for (const subscription of found) {
    const state = adSubscriptionState(subscription.status)
    // One still waiting for approval with no approve link was never shown, so nobody can approve
    // it: it is passed over and a new checkout is made.
    if (state === 'approval_pending' && subscription.approvalUrl === null) continue
    if (state !== null && LIVE_STATES.has(state)) {
      return await saveAdCheckoutSubscription(dependencies.transaction, checkout, {
        subscriptionId: subscription.subscriptionId, approvalUrl: subscription.approvalUrl, state,
      }, config.environment)
    }
  }
  await abandonAdCheckout(dependencies.query, checkout.id)
  return null
}

/**
 * One Accept. The checkout is saved with its own PayPal request id before PayPal is called; a
 * repeated Accept gets the saved subscription; a lost answer is asked again with the same id.
 * A link is shown only once its subscription is saved, so no second subscription is ever shown.
 */
async function startAdCheckout(
  dependencies: AdRouteDependencies,
  config: AdPayPalConfig,
  versionId: number,
  planId: string,
): Promise<AdAcceptAnswer> {
  // Billing made with the other PayPal environment holds this version's one live subscription.
  if (await adVersionBilledElsewhere(dependencies.query, versionId, config.environment)) return Object.freeze({ kind: 'other_setup' })
  const claim = () => claimAdCheckout(dependencies.query, { versionId, environment: config.environment, planId })
  let checkout = await claim()
  // Billing PayPal cancelled or ended before any payment: that checkout closes and a new one starts.
  if (checkout.state === 'created' && checkout.subscriptionState !== null && ENDED_STATES.has(checkout.subscriptionState)) {
    await closeEndedAdCheckout(dependencies.query, checkout.id)
    checkout = await claim()
    if (checkout.state === 'created' && checkout.subscriptionState !== null && ENDED_STATES.has(checkout.subscriptionState)) {
      return Object.freeze({ kind: 'closed' })
    }
  }
  if (checkout.state === 'created') return answered(checkout)
  if (checkout.stale) {
    const linked = await checkPayPalFirst(dependencies, config, checkout)
    if (linked) return answered(linked)
    checkout = await claim()
    if (checkout.state === 'created') return answered(checkout)
  }
  const returnTo = new URL(AD_CHECKOUT_PATH, dependencies.publicOrigin)
  returnTo.searchParams.set('id', checkout.checkoutId)
  const cancelTo = new URL(returnTo.href)
  cancelTo.searchParams.set('left', 'paypal')
  const firstSend = await markAdCheckoutSent(dependencies.query, checkout.id)
  try {
    const subscription = await createAdSubscription(config, {
      planId: checkout.planId, versionId, requestId: checkout.requestId,
      returnUrl: returnTo.href, cancelUrl: cancelTo.href,
    }, dependencies.fetcher ?? fetch)
    return answered(await saveAdCheckoutSubscription(dependencies.transaction, checkout, {
      subscriptionId: subscription.subscriptionId, approvalUrl: subscription.approvalUrl, state: 'approval_pending',
    }, config.environment))
  } catch (error) {
    // Only a refusal of the first send shows PayPal made nothing; after an earlier send whose
    // answer was lost, a refusal (a rate limit, say) cannot, so the request id is kept.
    if (error instanceof AdPayPalFailure && error.definite && firstSend) {
      await abandonAdCheckout(dependencies.query, checkout.id)
      return Object.freeze({ kind: 'refused' })
    }
    // The result is unknown: the checkout stays open and the next Accept asks with the same id.
    return Object.freeze({ kind: 'unknown' })
  }
}

const ACCEPT_STATUS: Readonly<Record<AdAcceptAnswer['kind'], 200 | 400 | 403 | 404 | 409 | 503>> = Object.freeze({
  go: 200, approved: 200, unknown: 503, refused: 503, origin: 403, closed: 404, not_set_up: 503, not_open: 403, other_setup: 409,
})

async function accept(c: Context, dependencies: AdRouteDependencies): Promise<AdAcceptAnswer> {
  if (!trustedBrowserForm(c, dependencies.publicOrigin)) return Object.freeze({ kind: 'origin' })
  const token = await acceptToken(c)
  const invitation = token === null ? null : await readOpenAdInvitation(dependencies.query, token)
  if (invitation === null) return Object.freeze({ kind: 'closed' })
  const config = adPayPalConfig(dependencies.environment)
  const payable = adInvitationPayable(dependencies.environment, invitation, config)
  if (payable !== 'yes' || config === null) return Object.freeze({ kind: payable === 'yes' ? 'not_set_up' : payable })
  // Only a plan PayPal read back exactly right is offered.
  const plan = (await readAdPlans(dependencies.query, config.environment)).find(row => row.priceCents === invitation.priceCents)
  if (!plan || !plan.checkedOk) return Object.freeze({ kind: 'not_set_up' })
  return await startAdCheckout(dependencies, config, invitation.versionId, plan.planId)
}

function mountAcceptAndReturn(app: Hono, dependencies: AdRouteDependencies): void {
  app.post(AD_ACCEPT_PATH, async c => {
    if (inApp(c)) return notInApp(c)
    pageHeaders(c, AD_INVITE_CSP)
    let answer: AdAcceptAnswer
    try {
      answer = await accept(c, dependencies)
    } catch {
      answer = Object.freeze({ kind: 'unknown' })
    }
    return c.html(stampSeason(renderAdAcceptPage(answer), 'window'), ACCEPT_STATUS[answer.kind])
  })
  app.get(AD_CHECKOUT_PATH, async c => {
    if (inApp(c)) return notInApp(c)
    pageHeaders(c, AD_INVITE_CSP)
    const outcome = await readAdCheckoutOutcome(dependencies.query, c.req.query('id') ?? '')
    if (outcome === null) return c.html(stampSeason(renderAdCheckoutPage('unknown'), 'window'), 404)
    const state = outcome === 'waiting' && c.req.query('left') === 'paypal' ? 'left' : outcome
    return c.html(stampSeason(renderAdCheckoutPage(state), 'window'))
  })
}

function mountListener(app: Hono, dependencies: AdRouteDependencies): void {
  app.post(AD_WEBHOOK_PATH, async c => {
    c.header('Cache-Control', 'no-store')
    // Unsigned notices stop here, before the body is read, with or without a Content-Length.
    if (!hasAdWebhookSignature(c.req.raw.headers)) return err(c, 401, AD_WEBHOOK_REFUSALS.unsigned)
    // Not set up: 503 before the body is read or its size checked, with or without a Content-Length.
    if (adPayPalConfig(dependencies.environment) === null) return err(c, 503, AD_WEBHOOK_REFUSALS.notSetUp)
    if (declaredBodyLength(c.req.header('content-length'), AD_WEBHOOK_MAX_BYTES) === 'unusable') {
      return err(c, 400, AD_WEBHOOK_REFUSALS.size)
    }
    let rawBody: Buffer
    try {
      // AGENTS.md rule 7: arrayBuffer() only; its size is checked before anything reads it.
      rawBody = Buffer.from(await c.req.arrayBuffer())
    } catch {
      return err(c, 400, AD_WEBHOOK_REFUSALS.size)
    }
    const answer = await receiveAdPayPalNotice(rawBody, c.req.raw.headers, dependencies)
    return c.json(answer.body, answer.status)
  })
}

const PLANS_NOT_SET_UP = 'ad payments are not set up: set ADS_PAYPAL_CLIENT_ID, ADS_PAYPAL_CLIENT_SECRET, ADS_PAYPAL_WEBHOOK_ID and ADS_PAYPAL_ENV (sandbox or live) on the server; nothing was made'
const PLANS_UNFINISHED = 'PayPal did not finish making or reading the ad plans; plans already made stay saved, so run this again'

/** Founder #1 makes the three monthly plans for the server's own ADS_PAYPAL_ENV, then reads each back. */
async function setUpPlans(dependencies: AdRouteDependencies, config: AdPayPalConfig): Promise<Record<string, unknown>> {
  const fetcher = dependencies.fetcher ?? fetch
  const existing = await readAdPlans(dependencies.query, config.environment)
  const made: number[] = []
  let productId = existing[0]?.productId ?? null
  for (const priceCents of AD_PRICES_CENTS) {
    if (existing.some(row => row.priceCents === priceCents)) continue
    productId ??= await createAdProduct(config, `ad-product-${config.environment}`, fetcher)
    const planId = await createAdPlan(config, { productId, priceCents, requestId: `ad-plan-${config.environment}-${priceCents}` }, fetcher)
    await saveAdPlan(dependencies.query, config.environment, { priceCents, productId, planId })
    made.push(priceCents)
  }
  const plans = []
  for (const row of await readAdPlans(dependencies.query, config.environment)) {
    const report = await readAdPlan(config, { planId: row.planId, priceCents: row.priceCents }, fetcher)
    await markAdPlanChecked(dependencies.query, config.environment, row.planId, report.ok)
    plans.push({ monthly: adPrice(row.priceCents), made_now: made.includes(row.priceCents), ...report })
  }
  return {
    environment: config.environment,
    plans,
    ok: plans.length === AD_PRICES_CENTS.length && plans.every(plan => plan.ok),
    note: 'each plan must read ACTIVE, USD, 1 MONTH, auto_bill_outstanding false and payment_failure_threshold 1; a plan is never changed in place, and Accept offers only a plan whose last read-back was ok',
  }
}

/** Decision 225: paying for an ad. */
export function mountAdPaymentRoutes(app: Hono, dependencies: AdRouteDependencies): void {
  mountAcceptAndReturn(app, dependencies)
  mountListener(app, dependencies)
  app.post('/api/founder/ads/paypal-plans', async c => {
    const refused = await founderOnly(c, dependencies.authenticate)
    if (refused) return refused
    const config = adPayPalConfig(dependencies.environment)
    if (config === null) return err(c, 503, PLANS_NOT_SET_UP)
    try {
      return c.json(await setUpPlans(dependencies, config))
    } catch (error) {
      if (!(error instanceof AdPayPalFailure)) throw error
      return err(c, 503, PLANS_UNFINISHED)
    }
  })
}
