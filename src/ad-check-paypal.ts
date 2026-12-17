import { createHash } from 'node:crypto'
import {
  findAdDisputes,
  listAdSubscriptionTransactions,
  readAdDispute,
  readAdSubscription,
  type AdDisputeFacts,
  type AdPayPalConfig,
  type AdSubscriptionRead,
} from './ad-paypal.ts'
import { adSubscriptionState, applyAdSale, applyAdSubscriptionNotice, endSaleWhenFullyReturned } from './ad-payments.ts'
import { AD_CHECK_CANCEL_REASON, applyAdDispute, stopAdBillings } from './ad-money-problems.ts'
import type { AdQuery, AdTransaction } from './ad-requests.ts'

// Decision 226: Check PayPal, a founder-pressed action and never a schedule. It reads what PayPal
// says about the ads' own billing and settles what notices missed, through the same steps a
// notice takes, so a payment it finds and a notice that arrives later count once.

export const AD_CHECK_LIMITS = Object.freeze({
  /** The most billings read in one press; the rest are named as not reached. */
  subscriptions: 50,
  /** The most PayPal calls in one press, counting each sign-in to PayPal. */
  paypalCalls: 400,
  /** One press stops starting new reads after this long. */
  milliseconds: 60_000,
  /** Billing that ended is read for this many days after its last change. */
  endedDays: 30,
  /** PayPal lists disputes only for payments from the last 180 days. */
  disputeDays: 180,
})

const DAY_MS = 86_400_000
/** Payments are read from a day before the billing was saved. */
const READ_MARGIN_MS = DAY_MS
const SALE_STATUSES: ReadonlySet<string> = new Set(['COMPLETED', 'PARTIALLY_REFUNDED', 'REFUNDED'])
const STATE_WORDS: Readonly<Record<string, string>> = Object.freeze({
  approval_pending: 'waiting for approval', active: 'active', suspended: 'suspended', cancelled: 'cancelled', expired: 'ended',
})

export type AdCheckReport = Readonly<{
  environment: string
  complete: boolean
  billing_read: number
  changed: readonly string[]
  could_not_reach: readonly string[]
  notes: readonly string[]
  summary: string
}>

export type AdCheckDependencies = Readonly<{
  query: AdQuery
  transaction: AdTransaction
  fetcher: typeof fetch
  /** Milliseconds since the epoch; tests pass a clock. */
  now?: () => number
}>

/** A Check PayPal finding's own event id: the same finding twice is kept once. */
function checkEventId(...parts: string[]): string {
  return `check-${createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 48)}`
}

function paypalWord(value: string): string {
  return /^[A-Z_]{1,40}$/u.test(value) ? value : 'UNKNOWN'
}

type Billing = Readonly<{
  subscriptionId: string
  versionId: number
  state: string
  cancelState: string
  createdAt: Date
}>

async function billingToRead(query: AdQuery, config: AdPayPalConfig): Promise<readonly Billing[]> {
  const rows = await query(`
    /* ads:check-billing */
    SELECT subscription.subscription_id, subscription.version_id, subscription.state, subscription.cancel_state, subscription.created_at
    FROM ad_subscriptions subscription
    WHERE subscription.paypal_environment = $1::text AND (
      subscription.state IN ('approval_pending', 'active', 'suspended')
      OR subscription.updated_at > clock_timestamp() - make_interval(days => $2::integer)
      OR subscription.cancel_state IN ('wanted', 'failed')
      OR EXISTS (
        SELECT 1 FROM ad_sales sale JOIN ad_disputes dispute ON dispute.sale_id = sale.sale_id
        WHERE sale.subscription_id = subscription.subscription_id AND dispute.paypal_environment = subscription.paypal_environment
          AND dispute.state = 'open'
      )
    )
    ORDER BY subscription.updated_at DESC, subscription.subscription_id
    LIMIT $3::integer
  `, [config.environment, AD_CHECK_LIMITS.endedDays, AD_CHECK_LIMITS.subscriptions * 10])
  return Object.freeze(rows.map(row => Object.freeze({
    subscriptionId: String(row.subscription_id),
    versionId: Number(row.version_id),
    state: String(row.state),
    cancelState: String(row.cancel_state),
    createdAt: row.created_at instanceof Date ? row.created_at : new Date(String(row.created_at)),
  })))
}

/** PayPal's transaction list says a payment was refunded in full: that ends its month like the refund notice would. */
async function markFoundRefunded(transaction: AdTransaction, config: AdPayPalConfig, saleId: string): Promise<boolean> {
  return await transaction(async query => {
    await query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [`ad-sale:${saleId}`])
    const marked = await query(`
      /* ads:check-refunded */
      UPDATE ad_sales sale SET found_refunded_at = clock_timestamp()
      FROM ad_subscriptions subscription
      WHERE sale.sale_id = $1::text AND subscription.subscription_id = sale.subscription_id
        AND subscription.paypal_environment = $2::text AND sale.ended_at IS NULL AND sale.found_refunded_at IS NULL
      RETURNING sale.sale_id
    `, [saleId, config.environment])
    if (marked.length === 0) return false
    await endSaleWhenFullyReturned(query, saleId, config.environment)
    return true
  })
}

type Run = {
  readonly dependencies: AdCheckDependencies
  readonly config: AdPayPalConfig
  fetcher: typeof fetch
  readonly deadline: number
  calls: number
  readonly changed: string[]
  readonly unreached: string[]
  readonly notes: string[]
}

function outOfTime(run: Run): boolean {
  const now = run.dependencies.now?.() ?? Date.now()
  return now >= run.deadline || run.calls >= AD_CHECK_LIMITS.paypalCalls
}

async function settleSubscriptionState(run: Run, billing: Billing, read: AdSubscriptionRead): Promise<void> {
  const state = adSubscriptionState(read.status)
  if (state === null) {
    run.notes.push(`Billing ${billing.subscriptionId}: PayPal says ${paypalWord(read.status)}, which the city does not keep; nothing changed.`)
    return
  }
  const at = read.statusUpdatedAt ?? new Date(run.dependencies.now?.() ?? Date.now())
  const applied = await applyAdSubscriptionNotice(run.dependencies.transaction, run.config.environment, {
    eventId: checkEventId('subscription', billing.subscriptionId, read.status, at.toISOString()),
    eventType: `CHECK.SUBSCRIPTION.${paypalWord(read.status)}`,
    subscriptionId: billing.subscriptionId,
    planId: read.planId,
    state,
    occurredAt: at,
  })
  if (applied.outcome === 'mismatch') {
    run.notes.push(`Billing ${billing.subscriptionId}: ${applied.reason}; nothing changed.`)
  } else if (applied.outcome === 'updated' && state !== billing.state && !(billing.state === 'cancelled' || billing.state === 'expired')) {
    run.changed.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: now ${STATE_WORDS[state]}.`)
  }
}

async function settlePayments(run: Run, billing: Billing): Promise<void> {
  const now = new Date(run.dependencies.now?.() ?? Date.now())
  let listed
  try {
    listed = await listAdSubscriptionTransactions(run.config, {
      subscriptionId: billing.subscriptionId, from: new Date(billing.createdAt.getTime() - READ_MARGIN_MS), to: now,
    }, run.fetcher)
  } catch {
    run.unreached.push(`Payments of billing ${billing.subscriptionId}: PayPal did not answer; nothing changed for them.`)
    return
  }
  if (!listed.complete) run.unreached.push(`Payments of billing ${billing.subscriptionId}: PayPal listed more than the city reads in one press.`)
  for (const payment of listed.transactions) {
    if (!SALE_STATUSES.has(payment.status)) continue
    if (payment.amountCents === null || payment.currency === null || payment.at === null) {
      run.notes.push(`Payment ${payment.saleId}: PayPal's record has no usable amount or time; nothing changed.`)
      continue
    }
    const applied = await applyAdSale(run.dependencies.transaction, run.config.environment, {
      eventId: checkEventId('sale', payment.saleId),
      eventType: 'CHECK.SALE.FOUND',
      saleId: payment.saleId,
      subscriptionId: billing.subscriptionId,
      amountCents: payment.amountCents,
      currency: payment.currency,
      saleAt: payment.at,
      customId: null,
    })
    if (applied.outcome === 'counted') {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: found and counted; paid through ${applied.coveredTo}.`)
    } else if (applied.outcome === 'refund_due') {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: found; it buys no month, so it is Refund due.`)
    } else if (applied.outcome === 'mismatch') {
      run.notes.push(`Payment ${payment.saleId}: does not match the ad (${applied.reason}); nothing changed.`)
    }
    if (payment.status === 'REFUNDED' && await markFoundRefunded(run.dependencies.transaction, run.config, payment.saleId)) {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: PayPal says it was refunded in full; recorded, and its month ended.`)
    } else if (payment.status === 'PARTIALLY_REFUNDED') {
      run.notes.push(`Payment ${payment.saleId}: PayPal says part of it was refunded; a partial refund changes nothing.`)
    }
  }
}

async function settleCancel(run: Run, billing: Billing, read: AdSubscriptionRead): Promise<void> {
  const row = (await run.dependencies.query(
    '/* ads:check-cancel-state */ SELECT cancel_state FROM ad_subscriptions WHERE subscription_id = $1::text',
    [billing.subscriptionId],
  ))[0]
  if (row?.cancel_state !== 'wanted' && row?.cancel_state !== 'failed') return
  const [result] = await stopAdBillings(run.dependencies.query, run.config, [billing.subscriptionId], AD_CHECK_CANCEL_REASON,
    run.fetcher, { [billing.subscriptionId]: read })
  const words: Readonly<Record<string, string>> = {
    cancelled: 'cancelled now',
    ended_cancelled: 'PayPal had already cancelled it, so no cancel was needed',
    ended_expired: 'PayPal had already ended it, so no cancel was needed',
  }
  if (result?.outcome === 'failed') {
    run.unreached.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: the cancel failed again; cancel it in PayPal.`)
  } else if (result?.outcome === 'not_yet') {
    run.notes.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: still waiting for approval; the city cancels it if a payment arrives.`)
  } else if (result) {
    run.changed.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: ${words[result.outcome]}.`)
  }
}

async function settleDispute(run: Run, facts: AdDisputeFacts): Promise<void> {
  const before = await run.dependencies.query(
    '/* ads:check-dispute-before */ SELECT state FROM ad_disputes WHERE dispute_id = $1::text AND paypal_environment = $2::text',
    [facts.disputeId, run.config.environment],
  )
  const applied = await applyAdDispute(run.dependencies.transaction, run.config.environment, {
    eventId: checkEventId('dispute', facts.disputeId, facts.status, facts.outcome ?? '', facts.updatedAt.toISOString()),
    eventType: `CHECK.DISPUTE.${paypalWord(facts.status)}`,
    ...facts,
  })
  if (applied.outcome === 'mismatch') {
    run.notes.push(`Dispute ${facts.disputeId}: ${applied.reason}; nothing changed.`)
    return
  }
  const after = await run.dependencies.query(
    '/* ads:check-dispute-after */ SELECT state FROM ad_disputes WHERE dispute_id = $1::text AND paypal_environment = $2::text',
    [facts.disputeId, run.config.environment],
  )
  const was = before.map(row => String(row.state)).join(',')
  const now = after.map(row => String(row.state)).join(',')
  if (was !== now) run.changed.push(`Dispute ${facts.disputeId} on payment ${facts.saleIds.join(', ')}: now ${facts.state}.`)
}

async function readDispute(run: Run, disputeId: string): Promise<void> {
  try {
    await settleDispute(run, await readAdDispute(run.config, disputeId, run.fetcher))
  } catch {
    run.unreached.push(`Dispute ${disputeId}: PayPal did not answer; nothing changed for it.`)
  }
}

async function settleDisputes(run: Run, billing: Billing): Promise<void> {
  const sales = await run.dependencies.query(`
    /* ads:check-sales */
    SELECT sale_id FROM ad_sales WHERE subscription_id = $1::text AND sale_at > clock_timestamp() - make_interval(days => $2::integer)
    ORDER BY sale_at
  `, [billing.subscriptionId, AD_CHECK_LIMITS.disputeDays])
  for (const sale of sales) {
    if (outOfTime(run)) {
      run.unreached.push(`Disputes of billing ${billing.subscriptionId}: the press ran out of time; press Check PayPal again.`)
      return
    }
    let found
    try {
      found = await findAdDisputes(run.config, String(sale.sale_id), run.fetcher)
    } catch {
      run.unreached.push(`Disputes of payment ${String(sale.sale_id)}: PayPal did not answer; nothing changed for them.`)
      continue
    }
    if (!found.complete) run.unreached.push(`Disputes of payment ${String(sale.sale_id)}: PayPal listed more than the city reads in one press.`)
    for (const disputeId of found.disputeIds) await readDispute(run, disputeId)
  }
}

async function checkOne(run: Run, billing: Billing): Promise<void> {
  let read: AdSubscriptionRead
  try {
    read = await readAdSubscription(run.config, billing.subscriptionId, run.fetcher)
  } catch {
    run.unreached.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: PayPal did not answer; nothing changed for it.`)
    return
  }
  await settleSubscriptionState(run, billing, read)
  await settlePayments(run, billing)
  await settleCancel(run, billing, read)
  await settleDisputes(run, billing)
}

/**
 * One press of Check PayPal. Reads every ad billing in this PayPal environment that waits for
 * approval, is active or suspended, changed in the last 30 days, has a cancel the city still
 * wants, or has an open dispute; then its payments and their disputes; and every open dispute
 * whose payment the city does not know. Bounded in billings, PayPal calls and time. When PayPal
 * does not answer, nothing is changed for what it did not answer.
 */
export async function checkAdPayPal(dependencies: AdCheckDependencies, config: AdPayPalConfig): Promise<AdCheckReport> {
  const start = dependencies.now?.() ?? Date.now()
  const run: Run = {
    dependencies, config, fetcher: dependencies.fetcher, deadline: start + AD_CHECK_LIMITS.milliseconds,
    calls: 0, changed: [], unreached: [], notes: [],
  }
  // Every PayPal call is counted, so one press stays bounded.
  run.fetcher = async (input, init) => {
    run.calls += 1
    return await dependencies.fetcher(input, init)
  }
  const billings = await billingToRead(dependencies.query, config)
  const toRead = billings.slice(0, AD_CHECK_LIMITS.subscriptions)
  let read = 0
  for (const billing of toRead) {
    if (outOfTime(run)) break
    await checkOne(run, billing)
    read += 1
  }
  // What this press did not read is named, so the owner can look at it in PayPal.
  const notRead = billings.slice(read)
  if (notRead.length > 0) {
    const named = notRead.slice(0, 20).map(billing => billing.subscriptionId).join(', ')
    run.unreached.push(`${notRead.length} ${notRead.length === 1 ? 'billing was' : 'billings were'} not read in this press, which reads `
      + `the ${AD_CHECK_LIMITS.subscriptions} changed most recently within ${AD_CHECK_LIMITS.milliseconds / 1000} seconds`
      + `${read < toRead.length ? ' and ran out of time' : ''}: ${named}${notRead.length > 20 ? ' and more' : ''}.`)
  }
  const held = await dependencies.query(`
    /* ads:check-held-disputes */
    SELECT DISTINCT dispute.dispute_id FROM ad_disputes dispute
    WHERE dispute.paypal_environment = $1::text AND dispute.state = 'open'
      AND NOT EXISTS (SELECT 1 FROM ad_sales sale WHERE sale.sale_id = dispute.sale_id)
    ORDER BY dispute.dispute_id LIMIT $2::integer
  `, [config.environment, AD_CHECK_LIMITS.subscriptions])
  for (const row of held) {
    if (outOfTime(run)) {
      run.unreached.push('Open disputes for payments the city does not know: the press ran out of time; press Check PayPal again.')
      break
    }
    await readDispute(run, String(row.dispute_id))
  }
  const complete = run.unreached.length === 0
  const summary = `Check PayPal read ${read} ${read === 1 ? 'billing' : 'billings'} in PayPal ${config.environment === 'live' ? 'live' : 'practice'}: `
    + `${run.changed.length} ${run.changed.length === 1 ? 'change' : 'changes'}, `
    + `${run.unreached.length} ${run.unreached.length === 1 ? 'thing' : 'things'} it could not reach.`
  return Object.freeze({
    environment: config.environment,
    complete,
    billing_read: read,
    changed: Object.freeze([...run.changed]),
    could_not_reach: Object.freeze([...run.unreached]),
    notes: Object.freeze([...run.notes]),
    summary,
  })
}
