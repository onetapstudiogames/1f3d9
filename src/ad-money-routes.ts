import type { Context, Hono } from 'hono'
import { err } from './core.ts'
import { positiveId } from './input.ts'
import { adPayPalConfig } from './ad-paypal.ts'
import { checkAdPayPal } from './ad-check-paypal.ts'
import {
  AD_TAKE_DOWN_REASON,
  AD_WITHDRAW_REASON,
  adBillingToStop,
  markAdRefundDue,
  stopAdBillings,
  takeDownAdVersion,
  withdrawOrTakeDownAdVersion,
  type AdBillingStopResult,
  type AdOwedSale,
} from './ad-money-problems.ts'
import { founderOnly } from './ad-route-helpers.ts'
import { sweepPaidAdRecords } from './ad-requests.ts'
import type { AdRouteDependencies } from './ad-routes.ts'

// Decision 226: founder #1's take-down, withdraw after payment, Refund due by hand and Check
// PayPal. Each is a press by the owner; nothing here runs on a schedule.

const VERSION_ID_REFUSAL = 'ad version id must be a positive integer from the founder ad list'
const notFound = (id: number) => `ad version ${id} was not found; it may have been deleted after it ended. Read the founder ad list again.`
const CHECK_NOT_SET_UP = 'ad payments are not set up: set ADS_PAYPAL_CLIENT_ID, ADS_PAYPAL_CLIENT_SECRET, ADS_PAYPAL_WEBHOOK_ID and ADS_PAYPAL_ENV (sandbox or live) on the server; Check PayPal read nothing and changed nothing'
const BILLING_WORDS: Readonly<Record<AdBillingStopResult['outcome'], string>> = Object.freeze({
  cancelled: 'cancelled in PayPal now',
  ended_cancelled: 'PayPal had already cancelled it; no cancel was needed',
  ended_expired: 'PayPal had already ended it; no cancel was needed',
  not_yet: 'still waiting for approval, so nothing bills yet; the city cancels it if a payment arrives',
  failed: 'the cancel failed; press Check PayPal to try again, or cancel it in PayPal',
})

function dollars(cents: number): string {
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

function owedWords(owed: readonly AdOwedSale[]): readonly Readonly<Record<string, string>>[] {
  return Object.freeze(owed.map(sale => Object.freeze({ payment: sale.saleId, amount: dollars(sale.amountCents) })))
}

/** After the database step: ask PayPal to stop this version's billing, and say what happened. */
async function stopVersionBilling(
  dependencies: AdRouteDependencies,
  versionId: number,
  reason: string,
): Promise<readonly Readonly<Record<string, string>>[]> {
  const config = adPayPalConfig(dependencies.environment)
  if (config === null) {
    const rows = await dependencies.query(`
      /* ads:billing-unconfigured */
      SELECT subscription_id FROM ad_subscriptions
      WHERE version_id = $1::bigint AND cancel_state IN ('wanted', 'failed') AND state IN ('approval_pending', 'active', 'suspended')
    `, [versionId])
    return Object.freeze(rows.map(row => Object.freeze({
      subscription: String(row.subscription_id),
      billing: 'not asked: ad payments are not set up on the server; cancel it in PayPal',
    })))
  }
  const results = await stopAdBillings(dependencies.query, config, await adBillingToStop(dependencies.query, config.environment, versionId),
    reason, dependencies.fetcher ?? fetch)
  return Object.freeze(results.map(result => Object.freeze({ subscription: result.subscriptionId, billing: BILLING_WORDS[result.outcome] })))
}

async function versionRoute(
  c: Context,
  dependencies: AdRouteDependencies,
  work: (id: number) => Promise<Response>,
): Promise<Response> {
  const refused = await founderOnly(c, dependencies.authenticate)
  if (refused) return refused
  const id = positiveId(c.req.param('id'))
  if (id === null) return err(c, 400, VERSION_ID_REFUSAL)
  return await work(id)
}

function mountTakeDownAndWithdraw(app: Hono, dependencies: AdRouteDependencies): void {
  app.post('/api/founder/ads/versions/:id/take-down', c => versionRoute(c, dependencies, async id => {
    const result = await takeDownAdVersion(dependencies.transaction, id)
    if (result.outcome === 'not_found') return err(c, 404, notFound(id))
    if (result.outcome === 'already') {
      return c.json({ version_id: id, state: 'taken down', changed: false, note: 'This ad was already taken down. Nothing changed.' })
    }
    return c.json({
      version_id: id,
      state: 'taken down',
      changed: true,
      refund_due: owedWords(result.refundDue),
      billing: await stopVersionBilling(dependencies, id, AD_TAKE_DOWN_REASON),
      note: 'The ad stopped showing and its invitation closed. Refund each Refund due payment in full in PayPal.',
    })
  }))
  app.post('/api/founder/ads/versions/:id/withdraw', c => versionRoute(c, dependencies, async id => {
    // Decision 226: paid records whose time has come go first, in their own database step.
    await sweepPaidAdRecords(dependencies.transaction)
    const result = await withdrawOrTakeDownAdVersion(dependencies.transaction, id)
    if (result.outcome === 'not_found') return err(c, 404, notFound(id))
    if (result.outcome === 'not_open') return err(c, 409, `ad version ${id} has no open invitation; it was already withdrawn or ran out`)
    if (result.outcome === 'already_taken_down') return err(c, 409, `ad version ${id} was already taken down; nothing changed`)
    if (result.outcome === 'done') {
      return c.json({ version_id: id, state: 'withdrawn', billing: await stopVersionBilling(dependencies, id, AD_WITHDRAW_REASON) })
    }
    return c.json({
      version_id: id,
      state: 'taken down',
      refund_due: owedWords(result.refundDue),
      billing: await stopVersionBilling(dependencies, id, AD_TAKE_DOWN_REASON),
      note: 'This ad already had a paid month, so withdrawing it took it down: it stopped showing. Refund each Refund due payment in full in PayPal.',
    })
  }))
}

/** Decision 226: take down, withdraw after payment, Refund due by hand and Check PayPal. */
export function mountAdMoneyRoutes(app: Hono, dependencies: AdRouteDependencies): void {
  mountTakeDownAndWithdraw(app, dependencies)
  app.post('/api/founder/ads/versions/:id/refund-due', c => versionRoute(c, dependencies, async id => {
    const result = await markAdRefundDue(dependencies.transaction, id)
    if (result.outcome === 'not_found') return err(c, 404, notFound(id))
    if (result.outcome === 'no_paid_month') return err(c, 409, `ad version ${id} has no paid month that has started; nothing changed`)
    const payment = Object.freeze({ payment: result.sale.saleId, amount: dollars(result.sale.amountCents) })
    if (result.outcome === 'already') {
      return c.json({ version_id: id, changed: false, refund_due: payment,
        note: 'That paid month is already Refund due or already returned. Nothing changed.' })
    }
    return c.json({ version_id: id, changed: true, refund_due: payment,
      note: 'Refund this payment in full in PayPal. The ad keeps showing until the refund arrives; a full refund ends that month.' })
  }))
  app.post('/api/founder/ads/check-paypal', async c => {
    const refused = await founderOnly(c, dependencies.authenticate)
    if (refused) return refused
    const config = adPayPalConfig(dependencies.environment)
    if (config === null) return err(c, 503, CHECK_NOT_SET_UP)
    return c.json(await checkAdPayPal({
      query: dependencies.query, transaction: dependencies.transaction, fetcher: dependencies.fetcher ?? fetch,
    }, config))
  })
}
