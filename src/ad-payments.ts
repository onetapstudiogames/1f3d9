import { randomBytes } from 'node:crypto'
import type { AdQuery, AdTransaction } from './ad-requests.ts'
import type { AdPayPalEnvironmentName } from './ad-paypal.ts'

// Decision 225: what an ad payment keeps. Ad money is TWAMD's business income: this file reads
// and writes only the ad_* tables and never a fee-credit table.

/** PayPal answers a repeated request id with the same subscription for this long. */
export const AD_CHECKOUT_REUSE_HOURS = 72
export const AD_PRICES_CENTS: readonly number[] = Object.freeze([500, 1500, 3000])

const PAYPAL_ID = /^[A-Za-z0-9._:-]{1,128}$/u
const CHECKOUT_ID = /^[0-9a-f]{32}$/u

export type AdPlanRow = Readonly<{ priceCents: number; productId: string; planId: string }>

export async function readAdPlans(query: AdQuery, environment: AdPayPalEnvironmentName): Promise<readonly AdPlanRow[]> {
  const rows = await query(`
    /* ads:plans */
    SELECT price_cents, product_id, plan_id FROM ad_paypal_plans WHERE paypal_environment = $1 ORDER BY price_cents
  `, [environment])
  return Object.freeze(rows.map(row => Object.freeze({
    priceCents: Number(row.price_cents), productId: String(row.product_id), planId: String(row.plan_id),
  })))
}

/** Keeps the first plan saved for a price; a plan is never replaced or changed in place. */
export async function saveAdPlan(
  query: AdQuery,
  environment: AdPayPalEnvironmentName,
  plan: AdPlanRow,
): Promise<AdPlanRow> {
  await query(`
    /* ads:plan-save */
    INSERT INTO ad_paypal_plans (paypal_environment, price_cents, product_id, plan_id)
    VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING
  `, [environment, plan.priceCents, plan.productId, plan.planId])
  const saved = (await readAdPlans(query, environment)).find(row => row.priceCents === plan.priceCents)
  if (!saved) throw new TypeError('the ad plan was not saved')
  return saved
}

/**
 * The month a counted sale buys: from the later of the sale and the time already paid through,
 * to the same day and UTC time next month, or that month's last day when it is shorter.
 */
export function adCoveredMonth(saleAt: Date, paidThrough: Date | null): Readonly<{ from: Date; to: Date }> {
  const from = paidThrough !== null && paidThrough.getTime() > saleAt.getTime() ? paidThrough : saleAt
  const year = from.getUTCFullYear()
  const month = from.getUTCMonth()
  const lastDay = new Date(Date.UTC(year, month + 2, 0)).getUTCDate()
  const to = new Date(Date.UTC(
    year, month + 1, Math.min(from.getUTCDate(), lastDay),
    from.getUTCHours(), from.getUTCMinutes(), from.getUTCSeconds(), from.getUTCMilliseconds(),
  ))
  return Object.freeze({ from: new Date(from.getTime()), to })
}

function date(value: unknown): Date | null {
  const parsed = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return parsed !== null && Number.isFinite(parsed.getTime()) ? parsed : null
}

export type AdSubscriptionState = 'approval_pending' | 'active' | 'suspended' | 'cancelled' | 'expired'
const SUBSCRIPTION_STATES: ReadonlySet<string> = new Set(['approval_pending', 'active', 'suspended', 'cancelled', 'expired'])

/** PayPal's subscription status in the city's words, or null for one the city does not keep. */
export function adSubscriptionState(status: string): AdSubscriptionState | null {
  switch (status) {
    case 'APPROVAL_PENDING': return 'approval_pending'
    case 'APPROVED':
    case 'ACTIVE': return 'active'
    case 'SUSPENDED': return 'suspended'
    case 'CANCELLED': return 'cancelled'
    case 'EXPIRED': return 'expired'
    default: return null
  }
}

export type AdCheckout = Readonly<{
  id: number
  requestId: string
  /** The non-secret id the PayPal return and cancel addresses carry. */
  checkoutId: string
  state: 'pending' | 'created'
  planId: string
  versionId: number
  subscriptionId: string | null
  approvalUrl: string | null
  subscriptionState: AdSubscriptionState | null
  createdAt: Date
  /** Older than 72 hours: PayPal no longer answers its request id with the same subscription. */
  stale: boolean
}>

async function readAdCheckout(query: AdQuery, id: number): Promise<AdCheckout | null> {
  const rows = await query(`
    /* ads:checkout-read */
    SELECT attempt.id, attempt.paypal_request_id, attempt.state, attempt.plan_id, attempt.version_id,
      attempt.subscription_id, attempt.approval_url, attempt.created_at, subscription.state AS subscription_state,
      attempt.created_at < clock_timestamp() - make_interval(hours => $2::integer) AS stale
    FROM ad_checkout_attempts attempt
    LEFT JOIN ad_subscriptions subscription ON subscription.subscription_id = attempt.subscription_id
    WHERE attempt.id = $1::bigint AND attempt.state IN ('pending', 'created')
  `, [id, AD_CHECKOUT_REUSE_HOURS])
  const row = rows[0]
  const createdAt = date(row?.created_at)
  if (!row || createdAt === null) return null
  const requestId = String(row.paypal_request_id)
  return Object.freeze({
    id: Number(row.id),
    requestId,
    checkoutId: requestId.slice('ad-checkout-'.length),
    state: row.state === 'created' ? 'created' : 'pending',
    planId: String(row.plan_id),
    versionId: Number(row.version_id),
    subscriptionId: row.subscription_id === null ? null : String(row.subscription_id),
    approvalUrl: row.approval_url === null ? null : String(row.approval_url),
    subscriptionState: SUBSCRIPTION_STATES.has(String(row.subscription_state)) ? row.subscription_state as AdSubscriptionState : null,
    createdAt,
    stale: row.stale === true,
  })
}

/**
 * The open checkout for this version in this PayPal environment, saved with its own PayPal
 * request id before PayPal is ever called. A repeated or simultaneous Accept gets the same one.
 */
export async function claimAdCheckout(
  query: AdQuery,
  input: Readonly<{ versionId: number; environment: AdPayPalEnvironmentName; planId: string }>,
): Promise<AdCheckout> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const rows = await query(`
      /* ads:checkout-claim */
      WITH existing AS MATERIALIZED (
        SELECT id FROM ad_checkout_attempts
        WHERE version_id = $1::bigint AND paypal_environment = $2::text AND state IN ('pending', 'created')
      ), inserted AS (
        INSERT INTO ad_checkout_attempts (version_id, paypal_environment, plan_id, paypal_request_id)
        SELECT $1::bigint, $2::text, $3::text, $4::text WHERE NOT EXISTS (SELECT 1 FROM existing)
        ON CONFLICT DO NOTHING
        RETURNING id
      )
      SELECT id FROM inserted UNION ALL SELECT id FROM existing
    `, [input.versionId, input.environment, input.planId, `ad-checkout-${randomBytes(16).toString('hex')}`])
    const claimed = rows[0] ? await readAdCheckout(query, Number(rows[0].id)) : null
    if (claimed) return claimed
  }
  throw new TypeError('the ad checkout could not be claimed')
}

/**
 * Saves PayPal's subscription on a pending checkout, then answers the checkout as saved. When a
 * simultaneous Accept saved one first, that one is answered and this one is never shown.
 */
export async function saveAdCheckoutSubscription(
  transaction: AdTransaction,
  checkout: AdCheckout,
  subscription: Readonly<{ subscriptionId: string; approvalUrl: string | null; state: AdSubscriptionState }>,
  environment: AdPayPalEnvironmentName,
): Promise<AdCheckout> {
  if (!PAYPAL_ID.test(subscription.subscriptionId)) throw new TypeError('the PayPal subscription id is invalid')
  return await transaction(async query => {
    const saved = await query(`
      /* ads:checkout-save */
      UPDATE ad_checkout_attempts SET state = 'created', subscription_id = $2::text, approval_url = $3::text,
        updated_at = clock_timestamp()
      WHERE id = $1::bigint AND state = 'pending'
      RETURNING id
    `, [checkout.id, subscription.subscriptionId, subscription.approvalUrl])
    if (saved.length === 1) {
      await query(`
        /* ads:subscription-save */
        INSERT INTO ad_subscriptions (subscription_id, version_id, paypal_environment, plan_id, state)
        VALUES ($1::text, $2::bigint, $3::text, $4::text, $5::text)
      `, [subscription.subscriptionId, checkout.versionId, environment, checkout.planId, subscription.state])
    }
    const current = await readAdCheckout(query, checkout.id)
    if (!current || current.state !== 'created') throw new TypeError('the ad checkout was not saved')
    return current
  })
}

/** A checkout PayPal refused, or one with no subscription found after 72 hours, is closed. */
export async function abandonAdCheckout(query: AdQuery, checkoutId: number): Promise<void> {
  await query(`
    /* ads:checkout-abandon */
    UPDATE ad_checkout_attempts SET state = 'abandoned', updated_at = clock_timestamp()
    WHERE id = $1::bigint AND state = 'pending'
  `, [checkoutId])
}

export type AdCheckoutOutcome = 'paid' | 'refund_due' | 'waiting'

/** What the PayPal return page says for its checkout id, or null for an unknown id. */
export async function readAdCheckoutOutcome(query: AdQuery, checkoutId: string): Promise<AdCheckoutOutcome | null> {
  if (!CHECKOUT_ID.test(checkoutId)) return null
  const rows = await query(`
    /* ads:checkout-outcome */
    SELECT version.refund_due,
      EXISTS (SELECT 1 FROM ad_sales sale WHERE sale.subscription_id = attempt.subscription_id AND sale.counted) AS paid
    FROM ad_checkout_attempts attempt JOIN ad_versions version ON version.id = attempt.version_id
    WHERE attempt.paypal_request_id = $1::text
  `, [`ad-checkout-${checkoutId}`])
  const row = rows[0]
  if (!row) return null
  if (row.refund_due === true) return 'refund_due'
  return row.paid === true ? 'paid' : 'waiting'
}

export type AdSaleNotice = Readonly<{
  eventId: string
  eventType: string
  saleId: string
  subscriptionId: string
  amountCents: number
  currency: string
  saleAt: Date
  /** The subscription's custom_id when PayPal sends it on the sale. */
  customId: string | null
}>

export type AdNoticeOutcome =
  | Readonly<{ outcome: 'counted'; coveredFrom: string; coveredTo: string }>
  | Readonly<{ outcome: 'refund_due'; cancelSubscriptionId: string }>
  | Readonly<{ outcome: 'applied' | 'held' | 'updated' | 'recorded' | 'repeat' }>
  | Readonly<{ outcome: 'not_linked' }>
  | Readonly<{ outcome: 'mismatch'; reason: string }>

const mismatch = (reason: string): AdNoticeOutcome => Object.freeze({ outcome: 'mismatch', reason })
const REPEAT: AdNoticeOutcome = Object.freeze({ outcome: 'repeat' })
const NOT_LINKED: AdNoticeOutcome = Object.freeze({ outcome: 'not_linked' })

async function eventSeen(query: AdQuery, eventId: string): Promise<boolean> {
  return (await query('/* ads:event-seen */ SELECT 1 FROM ad_money_events WHERE event_id = $1::text', [eventId])).length > 0
}

async function lockSale(query: AdQuery, saleId: string): Promise<void> {
  // A sale and a refund for it, or two notices for one sale, take turns.
  await query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [`ad-sale:${saleId}`])
}

async function recordEvent(
  query: AdQuery,
  environment: AdPayPalEnvironmentName,
  event: Readonly<{ eventId: string; eventType: string; kind: string; saleId: string | null; amountCents: number | null; held: boolean; occurredAt: Date | null }>,
): Promise<void> {
  await query(`
    /* ads:event */
    INSERT INTO ad_money_events (event_id, paypal_environment, event_type, kind, sale_id, amount_cents, held, occurred_at)
    VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::integer, $7::boolean, $8::timestamptz)
    ON CONFLICT (event_id) DO NOTHING
  `, [event.eventId, environment, event.eventType, event.kind, event.saleId, event.amountCents, event.held,
    event.occurredAt?.toISOString() ?? null])
}

/** A full refund or a reversal ends the month its sale bought, at the time given. */
async function endSaleWhenFullyReturned(query: AdQuery, saleId: string, at: Date): Promise<void> {
  await query(`
    /* ads:sale-end */
    UPDATE ad_sales sale SET ended_at = COALESCE(sale.ended_at, $2::timestamptz)
    WHERE sale.sale_id = $1::text AND (
      EXISTS (SELECT 1 FROM ad_money_events event WHERE event.sale_id = sale.sale_id AND NOT event.held AND event.kind = 'reversal')
      OR (SELECT COALESCE(sum(event.amount_cents), 0) FROM ad_money_events event
        WHERE event.sale_id = sale.sale_id AND NOT event.held AND event.kind = 'refund') >= sale.amount_cents
    )
  `, [saleId, at.toISOString()])
}

type SaleTarget = Readonly<{
  environment: string
  planId: string
  versionPlanId: string | null
  versionId: number
  status: string
  priceCents: number
  takenDown: boolean
  deadline: Date | null
}>

async function lockSaleTarget(query: AdQuery, subscriptionId: string): Promise<SaleTarget | null> {
  const rows = await query(`
    /* ads:sale-target */
    SELECT subscription.paypal_environment, subscription.plan_id, subscription.version_id, version.status,
      version.price_cents, version.taken_down_at IS NOT NULL AS taken_down, invitation.deadline,
      plan.plan_id AS version_plan_id
    FROM ad_subscriptions subscription
    JOIN ad_versions version ON version.id = subscription.version_id
    LEFT JOIN ad_invitations invitation ON invitation.version_id = version.id
    LEFT JOIN ad_paypal_plans plan
      ON plan.paypal_environment = subscription.paypal_environment AND plan.price_cents = version.price_cents
    WHERE subscription.subscription_id = $1::text
    FOR UPDATE OF subscription, version
  `, [subscriptionId])
  const row = rows[0]
  if (!row) return null
  return Object.freeze({
    environment: String(row.paypal_environment),
    planId: String(row.plan_id),
    versionPlanId: row.version_plan_id === null ? null : String(row.version_plan_id),
    versionId: Number(row.version_id),
    status: String(row.status),
    priceCents: Number(row.price_cents),
    takenDown: row.taken_down === true,
    deadline: date(row.deadline),
  })
}

function saleMismatch(target: SaleTarget, notice: AdSaleNotice, environment: AdPayPalEnvironmentName): string | null {
  if (target.environment !== environment) {
    return `its subscription was made with PayPal ${target.environment}, and the city now uses PayPal ${environment}`
  }
  if (target.versionPlanId === null || target.planId !== target.versionPlanId) return "its subscription is not on that ad's plan"
  if (notice.currency !== 'USD') return 'it is not in US dollars'
  if (notice.amountCents !== target.priceCents) return "its amount is not that ad's monthly price"
  if (notice.customId !== null && notice.customId !== String(target.versionId)) return 'it names a different ad'
  return null
}

/**
 * One PayPal sale, in one database step. It counts only for a subscription this city made for an
 * ad version, in this PayPal environment, on that version's plan, at that plan's amount, in US
 * dollars; the same sale id never counts twice. A first payment after the invitation's deadline
 * or withdrawal, or any payment after a take-down, buys no month: it is Refund due and its
 * billing must be cancelled (decision 225).
 */
export async function applyAdSale(
  transaction: AdTransaction,
  environment: AdPayPalEnvironmentName,
  notice: AdSaleNotice,
): Promise<AdNoticeOutcome> {
  return await transaction(async query => {
    await lockSale(query, notice.saleId)
    if (await eventSeen(query, notice.eventId)) return REPEAT
    const target = await lockSaleTarget(query, notice.subscriptionId)
    if (!target) return NOT_LINKED
    const problem = saleMismatch(target, notice, environment)
    if (problem) return mismatch(problem)
    const event = {
      eventId: notice.eventId, eventType: notice.eventType, kind: 'sale', saleId: notice.saleId,
      amountCents: notice.amountCents, held: false, occurredAt: notice.saleAt,
    }
    if ((await query('/* ads:sale-known */ SELECT 1 FROM ad_sales WHERE sale_id = $1::text', [notice.saleId])).length > 0) {
      await recordEvent(query, environment, event)
      return REPEAT
    }
    const before = (await query(`
      /* ads:paid-through */
      SELECT count(*) FILTER (WHERE sale.counted)::integer AS counted,
        max(LEAST(sale.covered_to, COALESCE(sale.ended_at, sale.covered_to))) FILTER (WHERE sale.counted) AS paid_through
      FROM ad_sales sale JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
      WHERE subscription.version_id = $1::bigint AND subscription.paypal_environment = $2::text
    `, [target.versionId, environment]))[0]
    const first = Number(before?.counted ?? 0) === 0
    const late = target.deadline === null || notice.saleAt.getTime() > target.deadline.getTime()
    const counts = !target.takenDown && (!first || (target.status === 'invited' && !late))
    const month = counts ? adCoveredMonth(notice.saleAt, date(before?.paid_through)) : null
    await query(`
      /* ads:sale-save */
      INSERT INTO ad_sales (sale_id, subscription_id, amount_cents, currency, sale_at, counted, covered_from, covered_to)
      VALUES ($1::text, $2::text, $3::integer, 'USD', $4::timestamptz, $5::boolean, $6::timestamptz, $7::timestamptz)
    `, [notice.saleId, notice.subscriptionId, notice.amountCents, notice.saleAt.toISOString(), counts,
      month?.from.toISOString() ?? null, month?.to.toISOString() ?? null])
    await query(`
      /* ads:sale-subscription */
      UPDATE ad_subscriptions SET updated_at = clock_timestamp(),
        state = CASE WHEN state = 'approval_pending' THEN 'active' ELSE state END,
        cancel_state = CASE WHEN $2::boolean OR cancel_state = 'done' THEN cancel_state ELSE 'wanted' END
      WHERE subscription_id = $1::text
    `, [notice.subscriptionId, counts])
    await query(counts
      ? `/* ads:version-accepted */ UPDATE ad_versions SET status = 'accepted', status_at = clock_timestamp()
          WHERE id = $1::bigint AND status = 'invited'`
      : '/* ads:version-refund-due */ UPDATE ad_versions SET refund_due = true WHERE id = $1::bigint',
    [target.versionId])
    await recordEvent(query, environment, event)
    const released = await query(`
      /* ads:release-held */
      UPDATE ad_money_events SET held = false WHERE sale_id = $1::text AND held RETURNING occurred_at, recorded_at
    `, [notice.saleId])
    if (released.length > 0) {
      const times = released.map(row => (date(row.occurred_at) ?? date(row.recorded_at) ?? notice.saleAt).getTime())
      await endSaleWhenFullyReturned(query, notice.saleId, new Date(Math.max(...times)))
    }
    if (!counts) return Object.freeze({ outcome: 'refund_due', cancelSubscriptionId: notice.subscriptionId })
    return Object.freeze({ outcome: 'counted', coveredFrom: month!.from.toISOString(), coveredTo: month!.to.toISOString() })
  })
}

export type AdRefundNotice = Readonly<{
  eventId: string
  eventType: string
  kind: 'refund' | 'reversal'
  saleId: string
  amountCents: number
  currency: string
  occurredAt: Date
}>

/**
 * A refund or reversal of a sale. One that arrives before its sale is held and applied when the
 * sale arrives. A reversal, or refunds adding up to the whole sale, end that sale's month.
 */
export async function applyAdRefund(
  transaction: AdTransaction,
  environment: AdPayPalEnvironmentName,
  notice: AdRefundNotice,
): Promise<AdNoticeOutcome> {
  return await transaction(async query => {
    await lockSale(query, notice.saleId)
    if (await eventSeen(query, notice.eventId)) return REPEAT
    if (notice.currency !== 'USD') return mismatch('it is not in US dollars')
    const sale = (await query(`
      /* ads:refund-target */
      SELECT subscription.paypal_environment FROM ad_sales sale
      JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
      WHERE sale.sale_id = $1::text
    `, [notice.saleId]))[0]
    if (sale && sale.paypal_environment !== environment) {
      return mismatch(`its sale was made with PayPal ${String(sale.paypal_environment)}, and the city now uses PayPal ${environment}`)
    }
    await recordEvent(query, environment, {
      eventId: notice.eventId, eventType: notice.eventType, kind: notice.kind, saleId: notice.saleId,
      amountCents: notice.amountCents, held: !sale, occurredAt: notice.occurredAt,
    })
    if (!sale) return Object.freeze({ outcome: 'held' })
    await endSaleWhenFullyReturned(query, notice.saleId, notice.occurredAt)
    return Object.freeze({ outcome: 'applied' })
  })
}

/** PayPal's own word on a subscription's state. Cancelled and expired never change back. */
export async function applyAdSubscriptionNotice(
  transaction: AdTransaction,
  environment: AdPayPalEnvironmentName,
  notice: Readonly<{ subscriptionId: string; planId: string | null; state: AdSubscriptionState }>,
): Promise<AdNoticeOutcome> {
  return await transaction(async query => {
    const row = (await query(`
      /* ads:subscription-target */
      SELECT paypal_environment, plan_id FROM ad_subscriptions WHERE subscription_id = $1::text FOR UPDATE
    `, [notice.subscriptionId]))[0]
    if (!row) return NOT_LINKED
    if (row.paypal_environment !== environment) {
      return mismatch(`its subscription was made with PayPal ${String(row.paypal_environment)}, and the city now uses PayPal ${environment}`)
    }
    if (notice.planId !== null && notice.planId !== row.plan_id) return mismatch("it is not on that ad's plan")
    await query(`
      /* ads:subscription-state */
      UPDATE ad_subscriptions SET state = $2::text, updated_at = clock_timestamp()
      WHERE subscription_id = $1::text AND state NOT IN ('cancelled', 'expired')
    `, [notice.subscriptionId, notice.state])
    return Object.freeze({ outcome: 'updated' })
  })
}

/** Any other verified PayPal notice, such as a dispute, is kept once by its event id. */
export async function recordOtherAdNotice(
  query: AdQuery,
  environment: AdPayPalEnvironmentName,
  notice: Readonly<{ eventId: string; eventType: string }>,
): Promise<AdNoticeOutcome> {
  if (await eventSeen(query, notice.eventId)) return REPEAT
  await recordEvent(query, environment, {
    eventId: notice.eventId, eventType: notice.eventType, kind: 'other', saleId: null, amountCents: null, held: false, occurredAt: null,
  })
  return Object.freeze({ outcome: 'recorded' })
}

/** After the city asked PayPal to cancel billing: done, or failed and left for the owner's list. */
export async function markAdCancel(query: AdQuery, subscriptionId: string, cancelled: boolean): Promise<void> {
  await query(`
    /* ads:cancel-mark */
    UPDATE ad_subscriptions SET cancel_state = $2::text, updated_at = clock_timestamp(),
      state = CASE WHEN $2::text = 'done' THEN 'cancelled' ELSE state END
    WHERE subscription_id = $1::text AND cancel_state <> 'done'
  `, [subscriptionId, cancelled ? 'done' : 'failed'])
}
