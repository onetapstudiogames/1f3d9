import { stopAdBilling, type AdBillingStop, type AdDisputeFacts, type AdPayPalConfig, type AdPayPalEnvironmentName, type AdSubscriptionRead } from './ad-paypal.ts'
import { endSaleWhenFullyReturned, markAdCancel, takeAdVersionTurn, type AdNoticeOutcome } from './ad-payments.ts'
import { adShowingWhere, withdrawAdVersion, type AdQuery, type AdSpot, type AdTransaction } from './ad-requests.ts'

// Decision 226: take-down and refund rules as promised. Ad money is TWAMD's business income:
// this file reads and writes only the ad_* tables and never a fee-credit table. Nothing here
// runs on a schedule: every change follows a PayPal notice or a press by founder #1.

/** What a take-down tells PayPal when it cancels the billing; PayPal keeps at most 128 characters. */
export const AD_TAKE_DOWN_REASON = 'The ad was taken down, so its billing is cancelled and its paid month will be refunded in full.'
export const AD_WITHDRAW_REASON = 'The ad invitation was withdrawn, so its billing is cancelled; any payment will be refunded in full.'
export const AD_CHECK_CANCEL_REASON = 'This ad billing is cancelled by the seller; any payment owed back will be refunded in full.'

export type AdOwedSale = Readonly<{ saleId: string; amountCents: number }>

type LockedVersion = Readonly<{ status: string; takenDown: boolean }>

async function lockVersion(query: AdQuery, versionId: number): Promise<LockedVersion | null> {
  // The same turn and row a PayPal sale takes, so a take-down and a sale for this ad take turns.
  await takeAdVersionTurn(query, versionId)
  const row = (await query(`
    /* ads:version-lock */
    SELECT status, taken_down_at IS NOT NULL AS taken_down FROM ad_versions WHERE id = $1::bigint FOR UPDATE
  `, [versionId]))[0]
  return row ? Object.freeze({ status: String(row.status), takenDown: row.taken_down === true }) : null
}

/** Every live billing of this version that has no cancel asked for yet now wants one. */
async function wantBillingStopped(query: AdQuery, versionId: number): Promise<void> {
  await query(`
    /* ads:billing-wanted */
    UPDATE ad_subscriptions SET cancel_state = 'wanted', updated_at = clock_timestamp()
    WHERE version_id = $1::bigint AND state IN ('approval_pending', 'active', 'suspended') AND cancel_state = 'none'
  `, [versionId])
}

/**
 * Inside the caller's transaction, with the version locked: the ad stops at once, its
 * invitation closes, every paid month not yet over is Refund due, and its billing wants a cancel.
 */
async function takeDownLocked(query: AdQuery, versionId: number): Promise<readonly AdOwedSale[]> {
  const now = (await query('/* ads:take-down-time */ SELECT clock_timestamp() AS now', []))[0]?.now
  await query(`
    /* ads:take-down */
    UPDATE ad_versions SET taken_down_at = $2::timestamptz WHERE id = $1::bigint AND taken_down_at IS NULL
  `, [versionId, now])
  await query(`
    /* ads:take-down-invitation */
    UPDATE ad_invitations SET closed_at = $2::timestamptz WHERE version_id = $1::bigint AND closed_at IS NULL
  `, [versionId, now])
  // A month already ended (a full refund or a dispute lost to the buyer) is marked too, so if
  // PayPal later undoes that end (a dispute decided for the seller after all), it is owed back.
  const owed = await query(`
    /* ads:take-down-owed */
    UPDATE ad_sales sale SET refund_due_at = $2::timestamptz
    FROM ad_subscriptions subscription
    WHERE subscription.subscription_id = sale.subscription_id AND subscription.version_id = $1::bigint
      AND sale.counted AND sale.refund_due_at IS NULL AND sale.covered_to > $2::timestamptz
    RETURNING sale.sale_id, sale.amount_cents, sale.ended_at IS NULL AS open
  `, [versionId, now])
  if (owed.length > 0) await query('/* ads:version-refund-due */ UPDATE ad_versions SET refund_due = true WHERE id = $1::bigint', [versionId])
  await wantBillingStopped(query, versionId)
  return Object.freeze(owed.filter(row => row.open === true)
    .map(row => Object.freeze({ saleId: String(row.sale_id), amountCents: Number(row.amount_cents) })))
}

export type AdTakeDown =
  | Readonly<{ outcome: 'taken_down'; refundDue: readonly AdOwedSale[] }>
  | Readonly<{ outcome: 'already' }>
  | Readonly<{ outcome: 'not_found' }>

/**
 * One founder press, in one database step: the ad is no longer shown, its picture and link stop
 * answering, its invitation closes, every paid month not yet over is Refund due, and its PayPal
 * billing wants a cancel (the caller asks PayPal after this step). A second press changes nothing.
 */
export async function takeDownAdVersion(transaction: AdTransaction, versionId: number): Promise<AdTakeDown> {
  return await transaction(async query => {
    const version = await lockVersion(query, versionId)
    if (version === null) return Object.freeze({ outcome: 'not_found' as const })
    if (version.takenDown) return Object.freeze({ outcome: 'already' as const })
    return Object.freeze({ outcome: 'taken_down' as const, refundDue: await takeDownLocked(query, versionId) })
  })
}

export type AdWithdraw =
  | Readonly<{ outcome: 'done' }>
  | Readonly<{ outcome: 'not_found' }>
  | Readonly<{ outcome: 'not_open' }>
  | Readonly<{ outcome: 'already_taken_down' }>
  | Readonly<{ outcome: 'taken_down'; refundDue: readonly AdOwedSale[] }>

/**
 * Withdraw closes an open invitation, and any billing a checkout started for it wants a cancel,
 * so a payment that still arrives is cancelled and Refund due. Withdrawing an ad that already
 * has a paid month is a take-down: billing cancelled and that month Refund due.
 */
export async function withdrawOrTakeDownAdVersion(transaction: AdTransaction, versionId: number): Promise<AdWithdraw> {
  return await transaction(async query => {
    const version = await lockVersion(query, versionId)
    if (version === null) return Object.freeze({ outcome: 'not_found' as const })
    if (version.takenDown) return Object.freeze({ outcome: 'already_taken_down' as const })
    const withdrawn = await withdrawAdVersion(query, versionId)
    if (withdrawn === 'done') {
      await wantBillingStopped(query, versionId)
      return Object.freeze({ outcome: 'done' as const })
    }
    if (withdrawn === 'not_found') return Object.freeze({ outcome: 'not_found' as const })
    if (version.status !== 'accepted') return Object.freeze({ outcome: 'not_open' as const })
    return Object.freeze({ outcome: 'taken_down' as const, refundDue: await takeDownLocked(query, versionId) })
  })
}

export type AdRefundDueByHand =
  | Readonly<{ outcome: 'marked' | 'already'; sale: AdOwedSale }>
  | Readonly<{ outcome: 'no_paid_month' }>
  | Readonly<{ outcome: 'not_found' }>

/**
 * Founder #1 marks a paid month Refund due by hand, for a spot down 3 days in a row: the paid
 * month that has started most recently (the one covering now, or the last one). The ad keeps
 * showing until the refund arrives. Pressing it again for the same month changes nothing.
 */
export async function markAdRefundDue(transaction: AdTransaction, versionId: number): Promise<AdRefundDueByHand> {
  return await transaction(async query => {
    if (await lockVersion(query, versionId) === null) return Object.freeze({ outcome: 'not_found' as const })
    const target = (await query(`
      /* ads:refund-due-target */
      SELECT sale.sale_id, sale.amount_cents, sale.refund_due_at IS NOT NULL OR sale.ended_at IS NOT NULL AS settled
      FROM ad_sales sale JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
      WHERE subscription.version_id = $1::bigint AND sale.counted AND sale.covered_from <= clock_timestamp()
      ORDER BY sale.covered_from DESC, sale.sale_id DESC LIMIT 1
    `, [versionId]))[0]
    if (!target) return Object.freeze({ outcome: 'no_paid_month' as const })
    const sale = Object.freeze({ saleId: String(target.sale_id), amountCents: Number(target.amount_cents) })
    if (target.settled === true) return Object.freeze({ outcome: 'already' as const, sale })
    await query(`
      /* ads:refund-due-by-hand */
      UPDATE ad_sales SET refund_due_at = clock_timestamp() WHERE sale_id = $1::text AND refund_due_at IS NULL
    `, [sale.saleId])
    await query('/* ads:version-refund-due */ UPDATE ad_versions SET refund_due = true WHERE id = $1::bigint', [versionId])
    return Object.freeze({ outcome: 'marked' as const, sale })
  })
}

/**
 * One PayPal dispute, kept once by the notice's event id with PayPal's latest word on it. An
 * older word never undoes a newer one. A lost dispute ends the month its payment bought; an open
 * one leaves the ad showing; one decided for the seller clears. A dispute that arrives before its
 * payment is kept and applies when that payment arrives in the same PayPal environment.
 */
export async function applyAdDispute(
  transaction: AdTransaction,
  environment: AdPayPalEnvironmentName,
  notice: Readonly<{ eventId: string; eventType: string }> & AdDisputeFacts,
): Promise<AdNoticeOutcome> {
  return await transaction(async query => {
    // The same turn-taking as a sale and its refunds.
    for (const saleId of notice.saleIds) await query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [`ad-sale:${saleId}`])
    if ((await query('/* ads:event-seen */ SELECT 1 FROM ad_money_events WHERE event_id = $1::text', [notice.eventId])).length > 0) {
      return Object.freeze({ outcome: 'repeat' as const })
    }
    // The ad's own turn, as a sale and the 180-day deletion take it, before anything is written,
    // so a dispute is never kept for a payment the deletion is removing at the same moment.
    const versions = await query(`
      /* ads:dispute-versions */
      SELECT DISTINCT subscription.version_id FROM ad_sales sale
      JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
      WHERE sale.sale_id = ANY($1::text[]) ORDER BY subscription.version_id
    `, [notice.saleIds])
    for (const row of versions) await takeAdVersionTurn(query, Number(row.version_id))
    const known = await query(`
      /* ads:dispute-sales */
      SELECT sale.sale_id, subscription.paypal_environment FROM ad_sales sale
      JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
      WHERE sale.sale_id = ANY($1::text[])
    `, [notice.saleIds])
    const elsewhere = known.find(row => row.paypal_environment !== environment)
    if (elsewhere) {
      return Object.freeze({
        outcome: 'mismatch' as const,
        reason: `its payment was made with PayPal ${String(elsewhere.paypal_environment)}, and the city now uses PayPal ${environment}`,
      })
    }
    for (const saleId of notice.saleIds) {
      await query(`
        /* ads:dispute-save */
        INSERT INTO ad_disputes (dispute_id, sale_id, paypal_environment, state, outcome, paypal_updated_at)
        VALUES ($1::text, $2::text, $3::text, $4::text, $5::text, $6::timestamptz)
        ON CONFLICT (dispute_id, sale_id) DO UPDATE
          SET state = EXCLUDED.state, outcome = EXCLUDED.outcome, paypal_updated_at = EXCLUDED.paypal_updated_at
          WHERE ad_disputes.paypal_environment = EXCLUDED.paypal_environment
            AND ad_disputes.paypal_updated_at <= EXCLUDED.paypal_updated_at
      `, [notice.disputeId, saleId, environment, notice.state, notice.outcome, notice.updatedAt.toISOString()])
    }
    await query(`
      /* ads:event */
      INSERT INTO ad_money_events (event_id, paypal_environment, event_type, kind, resource_id, occurred_at)
      VALUES ($1::text, $2::text, $3::text, 'other', $4::text, $5::timestamptz)
      ON CONFLICT (event_id) DO NOTHING
    `, [notice.eventId, environment, notice.eventType, notice.disputeId, notice.updatedAt.toISOString()])
    for (const row of known) await endSaleWhenFullyReturned(query, String(row.sale_id), environment)
    return Object.freeze({ outcome: known.length > 0 ? 'applied' as const : 'held' as const })
  })
}

// Decision 226: the one rule for whether an ad shows lives in ad-requests.ts, beside the
// owner's Showing list, which reads the same rule. Every spot pick, picture and click reads only this.
const SHOWING_WHERE = adShowingWhere('$1::text')

/** email is read only to keep it out of the line a pick answers (decision 227); never sent on. */
export type ShowingAd = Readonly<{ versionId: number; spot: AdSpot; link: string; line: string; email: string }>

/** The ad behind a picture or click address, only while it shows; null otherwise. */
export async function readShowingAd(query: AdQuery, environment: AdPayPalEnvironmentName, versionId: number): Promise<ShowingAd | null> {
  const row = (await query(`
    /* ads:showing-one */
    SELECT version.id, version.spot, version.link, version.line, version.email FROM ad_versions version
    WHERE version.id = $2::bigint AND ${SHOWING_WHERE}
  `, [environment, versionId]))[0]
  if (!row) return null
  return Object.freeze({
    versionId: Number(row.id), spot: String(row.spot) as AdSpot, link: String(row.link), line: String(row.line), email: String(row.email),
  })
}

/** The ads a spot may pick from now. */
export async function listShowingAds(query: AdQuery, environment: AdPayPalEnvironmentName, spot: AdSpot): Promise<readonly number[]> {
  const rows = await query(`
    /* ads:showing-spot */
    SELECT version.id FROM ad_versions version WHERE version.spot = $2::text AND ${SHOWING_WHERE} ORDER BY version.id
  `, [environment, spot])
  return Object.freeze(rows.map(row => Number(row.id)))
}

/** Billing in this PayPal environment the city still wants stopped, for one version or all. */
export async function adBillingToStop(
  query: AdQuery,
  environment: AdPayPalEnvironmentName,
  versionId: number | null,
): Promise<readonly string[]> {
  const rows = await query(`
    /* ads:billing-to-stop */
    SELECT subscription_id FROM ad_subscriptions
    WHERE paypal_environment = $1::text AND cancel_state IN ('wanted', 'failed')
      AND state IN ('approval_pending', 'active', 'suspended') AND ($2::bigint IS NULL OR version_id = $2::bigint)
    ORDER BY subscription_id
  `, [environment, versionId])
  return Object.freeze(rows.map(row => String(row.subscription_id)))
}

export type AdBillingStopResult = Readonly<{ subscriptionId: string; outcome: AdBillingStop | 'failed' }>

/**
 * Asks PayPal to stop each billing (only ACTIVE or SUSPENDED billing is cancelled) and records
 * what PayPal said. A failed call is left as "cancel failed" for the list and Check PayPal; a
 * failed record leaves it wanted, so the list never says it is done when that is not known.
 */
export async function stopAdBillings(
  query: AdQuery,
  config: AdPayPalConfig,
  subscriptionIds: readonly string[],
  reason: string,
  fetcher: typeof fetch,
  known: Readonly<Record<string, AdSubscriptionRead>> = {},
): Promise<readonly AdBillingStopResult[]> {
  const results: AdBillingStopResult[] = []
  for (const subscriptionId of subscriptionIds) {
    let outcome: AdBillingStop | 'failed' = 'failed'
    try {
      outcome = await stopAdBilling(config, { subscriptionId, reason, known: known[subscriptionId] }, fetcher)
    } catch {
      // Left as failed: the list says so and Check PayPal tries again.
    }
    try {
      await markAdCancel(query, subscriptionId, outcome)
    } catch {
      // Left as it was: the list keeps saying the cancel is not confirmed.
    }
    results.push(Object.freeze({ subscriptionId, outcome }))
  }
  return Object.freeze(results)
}

const ENVIRONMENT_WORDS: Readonly<Record<string, string>> = Object.freeze({ sandbox: 'PayPal practice', live: 'PayPal live' })

function dollars(cents: number): string {
  return `$${Math.floor(cents / 100)}.${String(cents % 100).padStart(2, '0')}`
}

/**
 * PayPal notices kept for a payment the city does not know yet, in plain words for Needs you:
 * open disputes, and refunds or reversals held for their payment. Each applies if its payment
 * arrives; otherwise it is deleted 180 days after it arrived (an open dispute is kept while open).
 */
export async function readUnmatchedAdNotices(query: AdQuery): Promise<readonly string[]> {
  const rows = await query(`
    /* ads:unmatched */
    SELECT 'dispute' AS kind, dispute.dispute_id AS id, dispute.sale_id, dispute.paypal_environment,
      NULL::integer AS amount_cents, dispute.recorded_at
    FROM ad_disputes dispute
    WHERE dispute.state = 'open' AND NOT EXISTS (SELECT 1 FROM ad_sales sale WHERE sale.sale_id = dispute.sale_id)
    UNION ALL
    SELECT event.kind, event.event_id, event.sale_id, event.paypal_environment, event.amount_cents, event.recorded_at
    FROM ad_money_events event WHERE event.held
    ORDER BY recorded_at DESC LIMIT 50
  `, [])
  return Object.freeze(rows.map(row => {
    const where = ENVIRONMENT_WORDS[String(row.paypal_environment)] ?? 'PayPal'
    if (row.kind === 'dispute') {
      return `An open dispute (${String(row.id)}, ${where}) names payment ${String(row.sale_id)}, which the city does not know. It applies if that payment arrives; answer it in PayPal.`
    }
    const what = row.kind === 'reversal' ? 'reversal' : `refund of ${dollars(Number(row.amount_cents))}`
    return `A ${what} (${where}) for payment ${String(row.sale_id)}, which the city does not know, is kept and applies if that payment arrives.`
  }))
}
