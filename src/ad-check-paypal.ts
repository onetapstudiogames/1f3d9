import { createHash } from 'node:crypto'
import {
  findAdDisputes,
  listAdSubscriptionTransactions,
  readAdDispute,
  readAdSubscription,
  type AdDisputeFacts,
  type AdPayPalConfig,
  type AdSubscriptionRead,
  type AdTransactionRead,
} from './ad-paypal.ts'
import {
  adSubscriptionState,
  applyAdSale,
  applyAdSubscriptionNotice,
  endSaleWhenFullyReturned,
  type AdNoticeOutcome,
} from './ad-payments.ts'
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
/** Payments where no money arrived yet: Check PayPal leaves them alone. */
const NO_MONEY_STATUSES: ReadonlySet<string> = new Set(['PENDING', 'DECLINED'])
const OUT_OF_TIME = 'the press ran out of time or PayPal calls; press Check PayPal again'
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
    SELECT * FROM (
      SELECT subscription.subscription_id, subscription.version_id, subscription.state, subscription.cancel_state,
        subscription.created_at, subscription.updated_at,
        subscription.cancel_state IN ('wanted', 'failed') AS cancel_owed,
        EXISTS (
          SELECT 1 FROM ad_sales sale JOIN ad_disputes dispute ON dispute.sale_id = sale.sale_id
          WHERE sale.subscription_id = subscription.subscription_id AND dispute.paypal_environment = subscription.paypal_environment
            AND dispute.state = 'open'
        ) AS dispute_open
      FROM ad_subscriptions subscription
      WHERE subscription.paypal_environment = $1::text
    ) subscription
    WHERE subscription.state IN ('approval_pending', 'active', 'suspended')
      OR subscription.updated_at > clock_timestamp() - make_interval(days => $2::integer)
      OR subscription.cancel_owed OR subscription.dispute_open
    -- Outstanding work first: a cancel the city still owes (the one tried longest ago first, and a
    -- failed try moves it back), then an open dispute, then the billing changed most recently.
    ORDER BY subscription.cancel_owed DESC, CASE WHEN subscription.cancel_owed THEN subscription.updated_at END ASC,
      subscription.dispute_open DESC, subscription.updated_at DESC, subscription.subscription_id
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

/**
 * PayPal's transaction list says a payment was refunded in full: that ends its month like the
 * refund notice would. It is kept even when the month already ended for another reason (a lost
 * dispute, say), so a later word that undoes that other reason never brings the month back.
 * It runs in the same database step that saves the payment, so a refunded payment is never shown.
 */
async function markFoundRefunded(query: AdQuery, config: AdPayPalConfig, saleId: string): Promise<boolean> {
  await query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [`ad-sale:${saleId}`])
  const marked = await query(`
    /* ads:check-refunded */
    UPDATE ad_sales sale SET found_refunded_at = clock_timestamp()
    FROM ad_subscriptions subscription
    WHERE sale.sale_id = $1::text AND subscription.subscription_id = sale.subscription_id
      AND subscription.paypal_environment = $2::text AND sale.found_refunded_at IS NULL
    RETURNING sale.sale_id
  `, [saleId, config.environment])
  if (marked.length === 0) return false
  await endSaleWhenFullyReturned(query, saleId, config.environment)
  return true
}

type Run = {
  readonly dependencies: AdCheckDependencies
  readonly config: AdPayPalConfig
  fetcher: typeof fetch
  readonly deadline: number
  calls: number
  /** True once a call was refused because the press ran out of time or calls. */
  spent: boolean
  readonly changed: string[]
  readonly unreached: string[]
  readonly notes: string[]
}

/** True unless the press still has time and at least this many PayPal calls left. */
function outOfTime(run: Run, calls = 1): boolean {
  const now = run.dependencies.now?.() ?? Date.now()
  return now >= run.deadline || run.calls + calls > AD_CHECK_LIMITS.paypalCalls
}

/** Why a read failed: the press ran out, or PayPal did not answer. */
function whyNot(run: Run): string {
  return run.spent ? OUT_OF_TIME : 'PayPal did not answer'
}

/** False when PayPal's read contradicts what the city saved for this billing: nothing more is done with it. */
async function settleSubscriptionState(run: Run, billing: Billing, read: AdSubscriptionRead): Promise<boolean> {
  const state = adSubscriptionState(read.status)
  if (state === null) {
    run.notes.push(`Billing ${billing.subscriptionId}: PayPal says ${paypalWord(read.status)}, which the city does not keep; nothing changed.`)
    return true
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
    // Decision 226: PayPal's word does not match the billing the city saved, so none of its
    // payments, cancels or disputes is settled from it.
    run.unreached.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: PayPal's record does not match it `
      + `(${applied.reason}), so nothing was read or changed for it; look at it in PayPal.`)
    return false
  }
  if (applied.outcome === 'updated' && state !== billing.state && !(billing.state === 'cancelled' || billing.state === 'expired')) {
    run.changed.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: now ${STATE_WORDS[state]}.`)
  }
  return true
}

/** Oldest first; a payment with no time first of all, since it cannot be placed. */
function byTime(a: AdTransactionRead, b: AdTransactionRead): number {
  const at = a.at?.getTime() ?? -Infinity
  const bt = b.at?.getTime() ?? -Infinity
  if (at !== bt) return at < bt ? -1 : 1
  return a.saleId < b.saleId ? -1 : a.saleId > b.saleId ? 1 : 0
}

/** True when the city already ended this payment's month or kept a notice of this kind for it. */
async function alreadyKnown(run: Run, saleId: string, kind: 'refund' | 'reversal'): Promise<boolean> {
  const rows = await run.dependencies.query(`
    /* ads:check-known-return */
    SELECT 1 FROM ad_sales sale WHERE sale.sale_id = $1::text AND sale.ended_at IS NOT NULL AND $3::text = 'reversal'
    UNION ALL
    SELECT 1 FROM ad_money_events event
    WHERE event.sale_id = $1::text AND event.paypal_environment = $2::text AND event.kind = $3::text AND NOT event.held
  `, [saleId, run.config.environment, kind])
  return rows.length > 0
}

/**
 * The payments PayPal lists for one billing, applied oldest first through the same steps as a
 * notice (decision 226), so a renewal is never taken for a late first payment. When PayPal lists
 * more than one press reads, or a payment Check PayPal cannot place or settle, the payments the
 * city does not know yet are not applied from that point on, and the press says so.
 */
async function settlePayments(run: Run, billing: Billing): Promise<void> {
  const now = new Date(run.dependencies.now?.() ?? Date.now())
  let listed
  try {
    listed = await listAdSubscriptionTransactions(run.config, {
      subscriptionId: billing.subscriptionId, from: new Date(billing.createdAt.getTime() - READ_MARGIN_MS), to: now,
    }, run.fetcher)
  } catch {
    run.unreached.push(`Payments of billing ${billing.subscriptionId}: ${whyNot(run)}; nothing changed for them.`)
    return
  }
  if (!listed.complete) {
    run.unreached.push(`Payments of billing ${billing.subscriptionId}: PayPal listed more than the city reads in one press, `
      + 'so none of them was applied; look at them in PayPal.')
    return
  }
  let stoppedAt: string | null = null
  let notApplied = 0
  for (const payment of [...listed.transactions].sort(byTime)) {
    if (NO_MONEY_STATUSES.has(payment.status)) continue
    const usable = SALE_STATUSES.has(payment.status) && payment.amountCents !== null && payment.currency !== null && payment.at !== null
    if (!usable) {
      if (SALE_STATUSES.has(payment.status) || !await alreadyKnown(run, payment.saleId, 'reversal')) {
        run.unreached.push(SALE_STATUSES.has(payment.status)
          ? `Payment ${payment.saleId} of billing ${billing.subscriptionId}: PayPal's record has no usable amount or time; look at it in PayPal.`
          : `Payment ${payment.saleId} of billing ${billing.subscriptionId}: PayPal lists it as ${paypalWord(payment.status)}, `
            + 'which Check PayPal does not settle (a reversal ends a month only from its notice or a lost dispute); look at it in PayPal.')
        stoppedAt ??= payment.saleId
      }
      continue
    }
    if (stoppedAt !== null) {
      const saved = await run.dependencies.query('/* ads:check-sale-known */ SELECT 1 FROM ad_sales WHERE sale_id = $1::text',
        [payment.saleId])
      if (saved.length === 0) notApplied += 1
      continue
    }
    const refunded = payment.status === 'REFUNDED'
    let foundRefunded = false
    // A payment PayPal lists as refunded in full is saved and marked refunded in one database step.
    const transaction: AdTransaction = async work => await run.dependencies.transaction(async query => {
      const result = await work(query)
      const outcome = (result as AdNoticeOutcome).outcome
      if (refunded && outcome !== 'mismatch' && outcome !== 'not_linked') {
        foundRefunded = await markFoundRefunded(query, run.config, payment.saleId)
      }
      return result
    })
    const applied = await applyAdSale(transaction, run.config.environment, {
      eventId: checkEventId('sale', payment.saleId),
      eventType: 'CHECK.SALE.FOUND',
      saleId: payment.saleId,
      subscriptionId: billing.subscriptionId,
      amountCents: payment.amountCents!,
      currency: payment.currency!,
      saleAt: payment.at!,
      customId: null,
    })
    if (applied.outcome === 'counted') {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: found and counted; paid through ${applied.coveredTo}.`)
    } else if (applied.outcome === 'refund_due') {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: found; it buys no month, so it is Refund due.`)
    } else if (applied.outcome === 'mismatch') {
      run.notes.push(`Payment ${payment.saleId}: does not match the ad (${applied.reason}); nothing changed.`)
    }
    if (foundRefunded) {
      run.changed.push(`Payment ${payment.saleId} for ad ${billing.versionId}: PayPal says it was refunded in full; recorded, and its month ended.`)
    } else if (payment.status === 'PARTIALLY_REFUNDED' && applied.outcome !== 'mismatch' && !await alreadyKnown(run, payment.saleId, 'refund')) {
      run.unreached.push(`Payment ${payment.saleId} for ad ${billing.versionId}: PayPal says part of it was refunded, and no refund notice `
        + 'for it arrived; the city records a partial refund only from that notice, so look at it in PayPal.')
    }
  }
  if (notApplied > 0) {
    run.unreached.push(`Payments of billing ${billing.subscriptionId}: ${notApplied} ${notApplied === 1 ? 'payment' : 'payments'} after `
      + `payment ${stoppedAt} ${notApplied === 1 ? 'was' : 'were'} not applied, so a month is never decided from part of the history.`)
  }
}

async function settleCancel(run: Run, billing: Billing, read: AdSubscriptionRead): Promise<void> {
  const row = (await run.dependencies.query(
    '/* ads:check-cancel-state */ SELECT cancel_state FROM ad_subscriptions WHERE subscription_id = $1::text',
    [billing.subscriptionId],
  ))[0]
  if (row?.cancel_state !== 'wanted' && row?.cancel_state !== 'failed') return
  // A cancel is a sign-in and one call: started only when both fit, so running out is never a failed cancel.
  if (outOfTime(run, 2)) {
    run.unreached.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: the cancel was not tried; ${OUT_OF_TIME}.`)
    return
  }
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
  let facts: AdDisputeFacts
  try {
    facts = await readAdDispute(run.config, disputeId, run.fetcher)
  } catch {
    run.unreached.push(`Dispute ${disputeId}: ${whyNot(run)}; nothing changed for it.`)
    return
  }
  await settleDispute(run, facts)
}

/** Reads each dispute by its id, unless already read; false once the press ran out, said once. */
async function readDisputes(run: Run, billing: Billing, disputeIds: readonly string[], read: Set<string>): Promise<boolean> {
  for (const disputeId of disputeIds) {
    if (read.has(disputeId)) continue
    if (outOfTime(run, 2)) {
      run.unreached.push(`Disputes of billing ${billing.subscriptionId}: ${OUT_OF_TIME}.`)
      return false
    }
    read.add(disputeId)
    await readDispute(run, disputeId)
  }
  return true
}

async function settleDisputes(run: Run, billing: Billing): Promise<void> {
  // Every dispute the city keeps open for this billing is read again by its id, however old its
  // payment, since PayPal finds disputes only for payments of the last 180 days.
  const open = await run.dependencies.query(`
    /* ads:check-open-disputes */
    SELECT DISTINCT dispute.dispute_id FROM ad_disputes dispute JOIN ad_sales sale ON sale.sale_id = dispute.sale_id
    WHERE sale.subscription_id = $1::text AND dispute.paypal_environment = $2::text AND dispute.state = 'open'
    ORDER BY dispute.dispute_id
  `, [billing.subscriptionId, run.config.environment])
  const read = new Set<string>()
  if (!await readDisputes(run, billing, open.map(row => String(row.dispute_id)), read)) return
  const sales = await run.dependencies.query(`
    /* ads:check-sales */
    SELECT sale_id FROM ad_sales WHERE subscription_id = $1::text AND sale_at > clock_timestamp() - make_interval(days => $2::integer)
    ORDER BY sale_at
  `, [billing.subscriptionId, AD_CHECK_LIMITS.disputeDays])
  for (const sale of sales) {
    if (outOfTime(run, 2)) {
      run.unreached.push(`Disputes of billing ${billing.subscriptionId}: ${OUT_OF_TIME}.`)
      return
    }
    let found
    try {
      found = await findAdDisputes(run.config, String(sale.sale_id), run.fetcher)
    } catch {
      run.unreached.push(`Disputes of payment ${String(sale.sale_id)}: ${whyNot(run)}; nothing changed for them.`)
      continue
    }
    if (!found.complete) run.unreached.push(`Disputes of payment ${String(sale.sale_id)}: PayPal listed more than the city reads in one press.`)
    if (!await readDisputes(run, billing, found.disputeIds, read)) return
  }
}

/** True when PayPal's record of the billing was read. */
async function checkOne(run: Run, billing: Billing): Promise<boolean> {
  let read: AdSubscriptionRead
  try {
    read = await readAdSubscription(run.config, billing.subscriptionId, run.fetcher)
  } catch {
    run.unreached.push(`Billing ${billing.subscriptionId} for ad ${billing.versionId}: ${whyNot(run)}; nothing changed for it.`)
    return false
  }
  if (!await settleSubscriptionState(run, billing, read)) return true
  await settlePayments(run, billing)
  await settleCancel(run, billing, read)
  await settleDisputes(run, billing)
  return true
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
    calls: 0, spent: false, changed: [], unreached: [], notes: [],
  }
  // Every PayPal call, each sign-in included, is counted and checked against the time and call
  // limits before it starts, so one press never passes either. A call past either limit never
  // reaches PayPal: it is answered here as a failure, which every reader treats as nothing
  // changed, and the press reports that it ran out.
  run.fetcher = async (input, init) => {
    if (outOfTime(run)) {
      run.spent = true
      return new Response(null, { status: 503 })
    }
    run.calls += 1
    return await dependencies.fetcher(input, init)
  }
  const billings = await billingToRead(dependencies.query, config)
  const toRead = billings.slice(0, AD_CHECK_LIMITS.subscriptions)
  let attempted = 0
  let read = 0
  for (const billing of toRead) {
    if (outOfTime(run, 2)) break
    attempted += 1
    if (await checkOne(run, billing)) read += 1
  }
  // What this press did not read is named, so the owner can look at it in PayPal.
  const notRead = billings.slice(attempted)
  if (notRead.length > 0) {
    const named = notRead.slice(0, 20).map(billing => billing.subscriptionId).join(', ')
    run.unreached.push(`${notRead.length} ${notRead.length === 1 ? 'billing was' : 'billings were'} not read in this press, which reads `
      + `at most ${AD_CHECK_LIMITS.subscriptions} (a cancel still owed first, then an open dispute, then the most recently changed) `
      + `within ${AD_CHECK_LIMITS.milliseconds / 1000} seconds and ${AD_CHECK_LIMITS.paypalCalls} PayPal calls`
      + `${attempted < toRead.length ? ', and this press ran out of time or calls' : ''}: ${named}${notRead.length > 20 ? ' and more' : ''}.`)
  }
  const held = await dependencies.query(`
    /* ads:check-held-disputes */
    SELECT DISTINCT dispute.dispute_id FROM ad_disputes dispute
    WHERE dispute.paypal_environment = $1::text AND dispute.state = 'open'
      AND NOT EXISTS (SELECT 1 FROM ad_sales sale WHERE sale.sale_id = dispute.sale_id)
    ORDER BY dispute.dispute_id LIMIT $2::integer
  `, [config.environment, AD_CHECK_LIMITS.subscriptions + 1])
  const heldIds = held.map(row => String(row.dispute_id))
  for (const [index, disputeId] of heldIds.slice(0, AD_CHECK_LIMITS.subscriptions).entries()) {
    if (outOfTime(run, 2)) {
      const left = heldIds.slice(index, AD_CHECK_LIMITS.subscriptions)
      run.unreached.push(`Open disputes for payments the city does not know: ${OUT_OF_TIME}; not read: ${left.slice(0, 20).join(', ')}`
        + `${left.length > 20 ? ' and more' : ''}.`)
      break
    }
    await readDispute(run, disputeId)
  }
  if (heldIds.length > AD_CHECK_LIMITS.subscriptions) {
    run.unreached.push(`More than ${AD_CHECK_LIMITS.subscriptions} open disputes name payments the city does not know; this press read `
      + `${AD_CHECK_LIMITS.subscriptions} of them by id, so answer the rest in PayPal.`)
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
