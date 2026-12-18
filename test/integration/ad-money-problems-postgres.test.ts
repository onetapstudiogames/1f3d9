import assert from 'node:assert/strict'
import test from 'node:test'
import { AD_CHECKOUT_WORDS } from '../../src/advertise-page.ts'
import { checkAdPayPal } from '../../src/ad-check-paypal.ts'
import { listShowingAds, readShowingAd } from '../../src/ad-money-problems.ts'
import { adPayPalConfig } from '../../src/ad-paypal.ts'
import {
  ADS_ENV,
  disputeNotice,
  disputeResource,
  fakeAdPayPal,
  listedPayment,
  paymentFailedNotice,
  postNotice,
  refundNotice,
  saleNotice,
  subscriptionNotice,
} from '../helpers/ad-paypal-fake.ts'
import {
  FOUNDER,
  accept,
  cancelsOf,
  checkoutIdOf,
  founderPost,
  invitation,
  listRow,
  moneyApp,
  moneyDatabase,
  needsYou,
  paidAd,
  setUpPlans,
  snapshot,
  subscriptionOf,
  type MoneyDatabase,
} from '../helpers/ad-money-postgres.ts'

// Decision 226 on real PostgreSQL: take-down, withdraw after payment, Refund due by hand,
// refunds, reversals and disputes, Check PayPal, and the 180-day deletion.

/** A time just past, so it has passed by the database's clock too. */
const ago = (ms: number) => new Date(Date.now() - ms)
const showing = async (database: MoneyDatabase, versionId: number) => await readShowingAd(database.query, 'sandbox', versionId) !== null
const returnPage = async (app: ReturnType<typeof moneyApp>, database: MoneyDatabase, versionId: number) =>
  await (await app.request(`/ads/checkout?id=${await checkoutIdOf(database, versionId)}`)).text()
const webhook = async (app: ReturnType<typeof moneyApp>, body: string) => {
  const response = await app.request('/ads/paypal/webhook', postNotice(body))
  return Object.freeze({ status: response.status, body: await response.json() as Record<string, unknown> })
}

test('PostgreSQL J1: take down stops the ad at once, cancels only live billing, marks Refund due, and a second press changes nothing', { timeout: 300_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    await t.test('take down: not shown, no picture or click, invitation closed, billing cancelled, Refund due', async () => {
      const ad = await paidAd(database, app)
      assert.equal(await showing(database, ad.versionId), true)
      assert.ok((await listShowingAds(database.query, 'sandbox', 'window_top')).includes(ad.versionId))
      const before = paypal.calls.length
      const down = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/take-down`)
      assert.equal(down.status, 200, JSON.stringify(down.body))
      assert.equal(down.body.changed, true)
      assert.deepEqual(down.body.refund_due, [{ payment: ad.saleId, amount: '$30.00' }])
      assert.deepEqual(down.body.billing, [{ subscription: ad.subscriptionId, billing: 'cancelled in PayPal now' }])
      const calls = paypal.calls.slice(before).filter(call => !call.url.endsWith('/v1/oauth2/token'))
      assert.deepEqual(calls.map(call => `${call.method} ${new URL(call.url).pathname}`), [
        `GET /v1/billing/subscriptions/${ad.subscriptionId}`,
        `POST /v1/billing/subscriptions/${ad.subscriptionId}/cancel`,
      ])
      assert.ok((JSON.parse(calls[1]!.body) as { reason: string }).reason.length > 0)
      assert.equal(await showing(database, ad.versionId), false, 'its picture and click stop at once')
      assert.ok(!(await listShowingAds(database.query, 'sandbox', 'window_top')).includes(ad.versionId), 'never chosen for a spot')
      const row = await listRow(app, ad.versionId)
      assert.equal(row?.state, 'refund due')
      assert.equal(row?.refund_due, true)
      assert.match(row?.needs_you.join(' ') ?? '', /Refund due: refund the payment in full in PayPal/u)
      assert.match(await returnPage(app, database, ad.versionId), new RegExp(AD_CHECKOUT_WORDS.taken_down_due.replace(/[.()]/gu, '\\$&'), 'u'))
      // Its invitation closed, so Accept answers closed.
      const again = await app.request('/ads/accept', { method: 'POST', headers: { origin: 'https://1f3d9.com', 'content-type': 'application/x-www-form-urlencoded' }, body: `invitation=${ad.token}` })
      assert.equal(again.status, 404)

      // A second press changes nothing and calls PayPal for nothing.
      const tables = await snapshot(database, '^ad_')
      const calls2 = paypal.calls.length
      const second = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/take-down`)
      assert.equal(second.status, 200)
      assert.equal(second.body.changed, false)
      assert.equal(paypal.calls.length, calls2)
      assert.deepEqual(await snapshot(database, '^ad_'), tables)

      // The refund arrives: Refund due becomes Refunded.
      assert.equal((await webhook(app, refundNotice({ eventId: 'WH-J1-REFUND', saleId: ad.saleId, total: '30.00', at: ago(30_000) }))).status, 200)
      const refunded = await listRow(app, ad.versionId)
      assert.equal(refunded?.refund_due, false)
      assert.equal(refunded?.refunded, true)
      assert.equal(refunded?.state, 'taken down')
      assert.deepEqual(refunded?.needs_you, [])
      assert.match(await returnPage(app, database, ad.versionId), /The builder took this ad down\. Its paid month was refunded in full\./u)
    })

    await t.test('two take-downs at once: one changes it, one PayPal cancel', async () => {
      const ad = await paidAd(database, app)
      const results = await Promise.all([1, 2, 3].map(() => founderPost(app, `/api/founder/ads/versions/${ad.versionId}/take-down`)))
      assert.deepEqual(results.map(result => result.status), [200, 200, 200])
      assert.equal(results.filter(result => result.body.changed === true).length, 1)
      assert.equal(cancelsOf(paypal, ad.subscriptionId).length, 1)
      const owed = (await database.pool.query('SELECT count(*)::int AS n FROM ad_sales WHERE sale_id = $1 AND refund_due_at IS NOT NULL', [ad.saleId])).rows[0].n
      assert.equal(owed, 1)
    })

    await t.test('take down racing a sale notice: whichever lands first, the payment is owed back, never shown, and billing cancelled', async () => {
      for (let round = 0; round < 6; round += 1) {
        const ad = await invitation(database)
        await accept(app, ad.token)
        const subscriptionId = await subscriptionOf(database, ad.versionId)
        const saleId = `RACE${round}`
        const [down, sale] = await Promise.all([
          founderPost(app, `/api/founder/ads/versions/${ad.versionId}/take-down`),
          webhook(app, saleNotice({ eventId: `WH-RACE-${round}`, saleId, subscriptionId, total: '30.00', at: ago(30_000) })),
        ])
        assert.equal(down.status, 200)
        assert.equal(sale.status, 200)
        assert.equal(await showing(database, ad.versionId), false)
        const row = (await database.pool.query(`SELECT sale.counted, sale.refund_due_at IS NOT NULL AS due, subscription.cancel_state
          FROM ad_sales sale JOIN ad_subscriptions subscription USING (subscription_id) WHERE sale.sale_id = $1`, [saleId])).rows[0]
        assert.ok(row.counted === false || row.due === true, `round ${round}: the payment is owed back either way`)
        assert.equal(row.cancel_state, 'done', `round ${round}`)
        assert.equal((await listRow(app, ad.versionId))?.refund_due, true)
      }
    })

    await t.test('cancel only ACTIVE or SUSPENDED billing; a failed cancel stays listed and Check PayPal retries it', async () => {
      // Billing the buyer already cancelled needs no cancel.
      const buyerCancelled = await paidAd(database, app)
      paypal.subscriptionStatus[buyerCancelled.subscriptionId] = 'CANCELLED'
      const down = await founderPost(app, `/api/founder/ads/versions/${buyerCancelled.versionId}/take-down`)
      assert.deepEqual(down.body.billing, [{ subscription: buyerCancelled.subscriptionId, billing: 'PayPal had already cancelled it; no cancel was needed' }])
      assert.equal(cancelsOf(paypal, buyerCancelled.subscriptionId).length, 0)

      // Billing still waiting for approval has nothing to cancel yet.
      const pending = await invitation(database)
      await accept(app, pending.token)
      const pendingId = await subscriptionOf(database, pending.versionId)
      paypal.subscriptionStatus[pendingId] = 'APPROVAL_PENDING'
      const pendingDown = await founderPost(app, `/api/founder/ads/versions/${pending.versionId}/take-down`)
      assert.match(JSON.stringify(pendingDown.body.billing), /nothing bills yet/u)
      assert.equal(cancelsOf(paypal, pendingId).length, 0)

      // A failed cancel: listed as failed under Needs you, then retried by Check PayPal.
      const failing = await paidAd(database, app)
      paypal.cancelFails = true
      const failed = await founderPost(app, `/api/founder/ads/versions/${failing.versionId}/take-down`)
      paypal.cancelFails = false
      assert.match(JSON.stringify(failed.body.billing), /the cancel failed/u)
      const listed = await listRow(app, failing.versionId)
      assert.match(listed?.needs_you.join(' ') ?? '', /Cancel failed: press Check PayPal/u)
      assert.match(String(listed?.billing), /could not cancel it/u)
      const check = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.equal(check.status, 200, JSON.stringify(check.body))
      assert.ok((check.body.changed as string[]).some(line => line.includes(failing.subscriptionId) && line.includes('cancelled now')), JSON.stringify(check.body))
      assert.equal(cancelsOf(paypal, failing.subscriptionId).length, 2)
      assert.doesNotMatch((await listRow(app, failing.versionId))?.needs_you.join(' ') ?? '', /Cancel failed/u)
      // A pending billing that later starts is cancelled by the next Check PayPal.
      paypal.subscriptionStatus[pendingId] = 'ACTIVE'
      const later = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.ok((later.body.changed as string[]).some(line => line.includes(pendingId) && line.includes('cancelled now')), JSON.stringify(later.body))
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL J2: withdraw after payment takes the ad down; a payment after withdrawal, the deadline or a take-down is cancelled and Refund due', { timeout: 300_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    await t.test('withdraw during checkout, then the buyer pays: never shown, cancelled, Refund due, with its own words', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      paypal.subscriptionStatus[subscriptionId] = 'APPROVAL_PENDING'
      const withdrawn = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/withdraw`)
      assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body))
      assert.equal(withdrawn.body.state, 'withdrawn')
      assert.match(JSON.stringify(withdrawn.body.billing), /nothing bills yet/u)
      paypal.subscriptionStatus[subscriptionId] = 'ACTIVE'
      const paid = await webhook(app, saleNotice({ eventId: 'WH-J2-WD', saleId: 'J2WD', subscriptionId, total: '30.00', at: ago(30_000) }))
      assert.deepEqual(paid.body, { received: true, outcome: 'refund_due', billing_cancelled: true })
      assert.equal(await showing(database, ad.versionId), false)
      assert.equal((await listRow(app, ad.versionId))?.refund_due, true)
      const page = await returnPage(app, database, ad.versionId)
      assert.match(page, /came after the builder withdrew the invitation, so it buys no month\. The city cancelled the billing/u)
      assert.doesNotMatch(page, /ran out|took this ad down/u)
    })

    await t.test('withdraw an ad that has a paid month: it is taken down, billing cancelled, that month Refund due', async () => {
      const ad = await paidAd(database, app)
      const withdrawn = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/withdraw`)
      assert.equal(withdrawn.status, 200, JSON.stringify(withdrawn.body))
      assert.equal(withdrawn.body.state, 'taken down')
      assert.deepEqual(withdrawn.body.refund_due, [{ payment: ad.saleId, amount: '$30.00' }])
      assert.equal(cancelsOf(paypal, ad.subscriptionId).length, 1)
      assert.equal(await showing(database, ad.versionId), false)
      assert.equal((await listRow(app, ad.versionId))?.refund_due, true)
      assert.equal((await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/withdraw`)).status, 409)
    })

    await t.test('a first payment after the deadline, and one after a take-down, each say why', async () => {
      const late = await invitation(database)
      await accept(app, late.token)
      const lateId = await subscriptionOf(database, late.versionId)
      await database.pool.query(`UPDATE ad_invitations SET created_at = created_at - interval '9 days', deadline = clock_timestamp() - interval '1 day'
        WHERE version_id = $1`, [late.versionId])
      assert.equal((await webhook(app, saleNotice({ eventId: 'WH-J2-LATE', saleId: 'J2LATE', subscriptionId: lateId, total: '30.00', at: ago(30_000) }))).body.outcome, 'refund_due')
      assert.match(await returnPage(app, database, late.versionId), /came after the invitation ran out, so it buys no month\. The city cancelled the billing/u)

      const down = await invitation(database)
      await accept(app, down.token)
      const downId = await subscriptionOf(database, down.versionId)
      paypal.subscriptionStatus[downId] = 'APPROVAL_PENDING'
      assert.equal((await founderPost(app, `/api/founder/ads/versions/${down.versionId}/take-down`)).status, 200)
      paypal.subscriptionStatus[downId] = 'ACTIVE'
      assert.equal((await webhook(app, saleNotice({ eventId: 'WH-J2-DOWN', saleId: 'J2DOWN', subscriptionId: downId, total: '30.00', at: ago(30_000) }))).body.outcome, 'refund_due')
      assert.match(await returnPage(app, database, down.versionId), /The builder took this ad down, so its paid month is given back\. The city cancelled the billing/u)
      assert.equal(await showing(database, down.versionId), false)
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL J3: Refund due by hand keeps the ad until the refund; a buyer cancel keeps the paid month with no Refund due', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    const fresh = await invitation(database)
    assert.equal((await founderPost(app, `/api/founder/ads/versions/${fresh.versionId}/refund-due`)).status, 409, 'no paid month yet')

    const ad = await paidAd(database, app)
    const marked = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/refund-due`)
    assert.equal(marked.status, 200, JSON.stringify(marked.body))
    assert.equal(marked.body.changed, true)
    assert.deepEqual(marked.body.refund_due, { payment: ad.saleId, amount: '$30.00' })
    assert.equal(await showing(database, ad.versionId), true, 'it keeps showing until the refund arrives')
    assert.equal(cancelsOf(paypal, ad.subscriptionId).length, 0, 'billing is left alone')
    assert.equal((await listRow(app, ad.versionId))?.refund_due, true)
    assert.match(await returnPage(app, database, ad.versionId), /The builder is refunding a paid month of this ad in full\./u)
    const tables = await snapshot(database, '^ad_')
    assert.equal((await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/refund-due`)).body.changed, false)
    assert.deepEqual(await snapshot(database, '^ad_'), tables, 'a second press changes nothing')
    // The owner refunds in PayPal; the notice ends that month and Refund due becomes Refunded.
    await webhook(app, refundNotice({ eventId: 'WH-J3-REFUND', saleId: ad.saleId, total: '30.00', at: ago(30_000) }))
    assert.equal(await showing(database, ad.versionId), false)
    const refunded = await listRow(app, ad.versionId)
    assert.equal(refunded?.refund_due, false)
    assert.equal(refunded?.refunded, true)

    // A buyer cancel in PayPal: the paid month keeps showing, no refund, no Refund due, nothing needs the owner.
    const cancelled = await paidAd(database, app)
    const notice = await webhook(app, subscriptionNotice({
      eventId: 'WH-J3-CANCEL', subscriptionId: cancelled.subscriptionId, eventType: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED', at: ago(30_000),
    }))
    assert.equal(notice.body.outcome, 'updated')
    assert.equal(await showing(database, cancelled.versionId), true)
    const row = await listRow(app, cancelled.versionId)
    assert.equal(row?.refund_due, false)
    assert.deepEqual(row?.needs_you, [])
    assert.equal(row?.state, 'paid')
    assert.equal(cancelsOf(paypal, cancelled.subscriptionId).length, 0)
  } finally {
    await database.stop()
  }
})

test('PostgreSQL J4: refunds, reversals and disputes end or keep the month as promised, each notice once, early ones held', { timeout: 300_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    await t.test('partial refunds are recorded only; refunds over the payment show under Needs you; a refund id counts once', async () => {
      const ad = await paidAd(database, app)
      await webhook(app, refundNotice({ eventId: 'WH-J4-P1', saleId: ad.saleId, total: '10.00', at: ago(30_000), refundId: 'R-P1' }))
      assert.equal((await webhook(app, refundNotice({ eventId: 'WH-J4-P1-AGAIN', saleId: ad.saleId, total: '10.00', at: ago(30_000), refundId: 'R-P1' }))).status, 200)
      assert.equal((await webhook(app, refundNotice({ eventId: 'WH-J4-P1', saleId: ad.saleId, total: '10.00', at: ago(30_000), refundId: 'R-P1' }))).body.outcome, 'repeat')
      assert.equal(await showing(database, ad.versionId), true, 'a partial refund keeps the ad')
      await webhook(app, refundNotice({ eventId: 'WH-J4-P2', saleId: ad.saleId, total: '15.00', at: ago(30_000), refundId: 'R-P2' }))
      assert.equal(await showing(database, ad.versionId), true, '$25 of $30 is still partial')
      await webhook(app, refundNotice({ eventId: 'WH-J4-P3', saleId: ad.saleId, total: '-20.00', at: ago(30_000), refundId: 'R-P3' }))
      assert.equal(await showing(database, ad.versionId), false, 'the full amount ends the month')
      const row = await listRow(app, ad.versionId)
      assert.match(row?.needs_you.join(' ') ?? '', /Refunds add up to more than the payment/u)
    })

    await t.test('a reversal ends the month at once', async () => {
      const ad = await paidAd(database, app)
      await webhook(app, refundNotice({ eventId: 'WH-J4-REV', saleId: ad.saleId, total: '30.00', at: ago(30_000), reversal: true }))
      assert.equal(await showing(database, ad.versionId), false)
    })

    await t.test('an open dispute keeps the ad under Needs you; won clears it; lost ends the month; an older word never undoes a newer one', async () => {
      const won = await paidAd(database, app)
      const t0 = ago(60_000)
      const created = await webhook(app, disputeNotice({ eventId: 'WH-D1-C', disputeId: 'PP-D-1', saleId: won.saleId, status: 'OPEN', at: t0 }))
      assert.equal(created.body.outcome, 'applied')
      assert.equal(await showing(database, won.versionId), true)
      assert.match((await listRow(app, won.versionId))?.needs_you.join(' ') ?? '', /A PayPal dispute is open/u)
      await webhook(app, disputeNotice({ eventId: 'WH-D1-U', disputeId: 'PP-D-1', saleId: won.saleId, status: 'UNDER_REVIEW', at: new Date(t0.getTime() + 1000), eventType: 'CUSTOMER.DISPUTE.UPDATED' }))
      await webhook(app, disputeNotice({ eventId: 'WH-D1-R', disputeId: 'PP-D-1', saleId: won.saleId, status: 'RESOLVED', outcome: 'RESOLVED_SELLER_FAVOUR', at: new Date(t0.getTime() + 2000) }))
      assert.deepEqual((await listRow(app, won.versionId))?.needs_you, [])
      // The CREATED notice told again late, by a new event id: older, so it changes nothing.
      await webhook(app, disputeNotice({ eventId: 'WH-D1-C-LATE', disputeId: 'PP-D-1', saleId: won.saleId, status: 'OPEN', at: t0 }))
      assert.deepEqual((await listRow(app, won.versionId))?.needs_you, [])
      assert.equal(await showing(database, won.versionId), true)

      const lost = await paidAd(database, app)
      await webhook(app, disputeNotice({ eventId: 'WH-D2-C', disputeId: 'PP-D-2', saleId: lost.saleId, status: 'OPEN', at: t0 }))
      await webhook(app, disputeNotice({ eventId: 'WH-D2-R', disputeId: 'PP-D-2', saleId: lost.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(30_000) }))
      assert.equal(await showing(database, lost.versionId), false, 'a lost dispute ends that month at once')
      assert.equal((await webhook(app, disputeNotice({ eventId: 'WH-D2-R', disputeId: 'PP-D-2', saleId: lost.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(30_000) }))).body.outcome, 'repeat')
    })

    await t.test('a dispute or refund before its sale is held, listed, and applies when the sale arrives, even racing it', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      const held = await webhook(app, disputeNotice({ eventId: 'WH-EARLY-D', disputeId: 'PP-D-EARLY', saleId: 'EARLY1', status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(30_000) }))
      assert.equal(held.body.outcome, 'held')
      assert.ok((await needsYou(app)).unmatched_notices.length === 0, 'a resolved dispute is not open')
      await webhook(app, disputeNotice({ eventId: 'WH-OPEN-D', disputeId: 'PP-D-OPEN', saleId: 'UNKNOWN1', status: 'OPEN', at: ago(30_000) }))
      assert.ok((await needsYou(app)).unmatched_notices.some(line => line.includes('PP-D-OPEN') && line.includes('UNKNOWN1')))
      assert.equal((await webhook(app, saleNotice({ eventId: 'WH-EARLY-S', saleId: 'EARLY1', subscriptionId, total: '30.00', at: ago(30_000) }))).body.outcome, 'counted')
      assert.equal(await showing(database, ad.versionId), false, 'the lost dispute kept before the sale ends its month')

      for (let round = 0; round < 4; round += 1) {
        const race = await invitation(database)
        await accept(app, race.token)
        const raceId = await subscriptionOf(database, race.versionId)
        const saleId = `RACESALE${round}`
        const notices = [
          saleNotice({ eventId: `WH-RS-${round}`, saleId, subscriptionId: raceId, total: '30.00', at: ago(30_000) }),
          round % 2 === 0
            ? refundNotice({ eventId: `WH-RR-${round}`, saleId, total: '30.00', at: ago(30_000) })
            : disputeNotice({ eventId: `WH-RD-${round}`, disputeId: `PP-RD-${round}`, saleId, status: 'RESOLVED', outcome: 'ACCEPTED', at: ago(30_000) }),
        ]
        const answers = await Promise.all((round < 2 ? notices : [...notices].reverse()).map(body => webhook(app, body)))
        assert.ok(answers.every(answer => answer.status === 200), JSON.stringify(answers))
        assert.equal(await showing(database, race.versionId), false, `round ${round}: returned in full either way`)
      }
    })

    await t.test('failed payments and suspended billing show under Needs you; notices for billing never saved are kept once, sales still retried', async () => {
      const ad = await paidAd(database, app)
      await webhook(app, paymentFailedNotice({ eventId: 'WH-PF', subscriptionId: ad.subscriptionId, at: ago(30_000) }))
      assert.match((await listRow(app, ad.versionId))?.needs_you.join(' ') ?? '', /A payment failed in PayPal/u)
      await webhook(app, subscriptionNotice({ eventId: 'WH-SUS', subscriptionId: ad.subscriptionId, eventType: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED', at: ago(30_000) }))
      assert.match((await listRow(app, ad.versionId))?.needs_you.join(' ') ?? '', /PayPal suspended the billing/u)

      const unknown = await webhook(app, subscriptionNotice({ eventId: 'WH-NOTOURS', subscriptionId: 'I-NOTOURS', eventType: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED', at: ago(30_000) }))
      assert.equal(unknown.status, 200)
      assert.equal(unknown.body.outcome, 'recorded')
      assert.equal((await webhook(app, subscriptionNotice({ eventId: 'WH-NOTOURS', subscriptionId: 'I-NOTOURS', eventType: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED', at: ago(30_000) }))).body.outcome, 'repeat')
      assert.equal((await webhook(app, saleNotice({ eventId: 'WH-NOTOURS-SALE', saleId: 'NOTOURS1', subscriptionId: 'I-NOTOURS', total: '30.00', at: ago(30_000) }))).status, 503,
        'a sale for billing not yet linked is still retried')
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL J5: Check PayPal settles missed sales, refunds, cancels, disputes and states once, and changes nothing when PayPal is out of reach', { timeout: 300_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    await t.test('only founder #1, only with the ads keys', async () => {
      assert.equal((await app.request('/api/founder/ads/check-paypal', { method: 'POST' })).status, 401)
      assert.equal((await app.request('/api/founder/ads/check-paypal', { method: 'POST', headers: { authorization: 'Bearer resident-key' } })).status, 403)
      const tables = await snapshot(database, '^ad_')
      const unconfigured = moneyApp(database, paypal, {})
      const refused = await unconfigured.request('/api/founder/ads/check-paypal', { method: 'POST', headers: FOUNDER })
      assert.equal(refused.status, 503)
      assert.match(((await refused.json()) as { error: string }).error, /changed nothing/u)
      assert.deepEqual(await snapshot(database, '^ad_'), tables)
    })

    await t.test('a sale PayPal never delivered counts once, here and later by its notice; a found full refund ends it', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      const at = ago(60_000)
      paypal.transactions[subscriptionId] = [listedPayment({ saleId: 'MISSED1', total: '30.00', at })]
      const report = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.equal(report.status, 200, JSON.stringify(report.body))
      assert.ok((report.body.changed as string[]).some(line => line.includes('MISSED1') && line.includes('found and counted')), JSON.stringify(report.body))
      assert.equal(await showing(database, ad.versionId), true)
      const tables = await snapshot(database, '^ad_(sales|subscriptions|versions)$')
      const late = await webhook(app, saleNotice({ eventId: 'WH-MISSED1', saleId: 'MISSED1', subscriptionId, total: '30.00', at }))
      assert.equal(late.body.outcome, 'repeat')
      assert.deepEqual(await snapshot(database, '^ad_(sales|subscriptions|versions)$'), tables, 'the late notice adds no month')
      const twice = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.ok(!(twice.body.changed as string[]).some(line => line.includes('MISSED1')), JSON.stringify(twice.body))
      paypal.transactions[subscriptionId] = [listedPayment({ saleId: 'MISSED1', total: '30.00', at, status: 'REFUNDED' })]
      const refunded = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.ok((refunded.body.changed as string[]).some(line => line.includes('MISSED1') && line.includes('refunded in full')), JSON.stringify(refunded.body))
      assert.equal(await showing(database, ad.versionId), false)
    })

    await t.test('a missed dispute and a missed suspension are settled', async () => {
      const ad = await paidAd(database, app)
      paypal.transactions[ad.subscriptionId] = [listedPayment({ saleId: ad.saleId, total: '30.00', at: ago(30_000) })]
      paypal.disputes['PP-CHECK-1'] = disputeResource({ disputeId: 'PP-CHECK-1', saleId: ad.saleId, status: 'WAITING_FOR_SELLER_RESPONSE', at: ago(30_000) })
      paypal.subscriptionStatus[ad.subscriptionId] = 'SUSPENDED'
      const report = await founderPost(app, '/api/founder/ads/check-paypal')
      assert.ok((report.body.changed as string[]).some(line => line.includes('PP-CHECK-1') && line.includes('open')), JSON.stringify(report.body))
      assert.ok((report.body.changed as string[]).some(line => line.includes(ad.subscriptionId) && line.includes('suspended')), JSON.stringify(report.body))
      const needs = (await listRow(app, ad.versionId))?.needs_you.join(' ') ?? ''
      assert.match(needs, /A PayPal dispute is open/u)
      assert.match(needs, /PayPal suspended the billing/u)
      paypal.disputes['PP-CHECK-1'] = disputeResource({ disputeId: 'PP-CHECK-1', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(30_000) })
      await founderPost(app, '/api/founder/ads/check-paypal')
      assert.equal(await showing(database, ad.versionId), false, 'a dispute it finds lost ends the month')
    })

    await t.test('Check PayPal racing a webhook for the same sale: one row, one month', async () => {
      for (let round = 0; round < 4; round += 1) {
        const ad = await invitation(database)
        await accept(app, ad.token)
        const subscriptionId = await subscriptionOf(database, ad.versionId)
        const saleId = `CRACE${round}`
        const at = ago(60_000)
        paypal.transactions[subscriptionId] = [listedPayment({ saleId, total: '30.00', at })]
        await Promise.all([
          founderPost(app, '/api/founder/ads/check-paypal'),
          webhook(app, saleNotice({ eventId: `WH-CRACE-${round}`, saleId, subscriptionId, total: '30.00', at })),
        ])
        const sales = (await database.pool.query('SELECT counted, covered_to FROM ad_sales WHERE subscription_id = $1', [subscriptionId])).rows
        assert.equal(sales.length, 1, `round ${round}`)
        assert.equal(sales[0].counted, true)
      }
    })

    await t.test('PayPal out of reach: nothing changes and the report says what it could not reach', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      paypal.transactions[subscriptionId] = [listedPayment({ saleId: 'UNREACHED1', total: '30.00', at: ago(30_000) })]
      const tables = await snapshot(database, '^ad_')
      paypal.unreachable = true
      const report = await founderPost(app, '/api/founder/ads/check-paypal')
      paypal.unreachable = false
      assert.equal(report.status, 200)
      assert.deepEqual(report.body.changed, [])
      assert.equal(report.body.complete, false)
      assert.ok((report.body.could_not_reach as string[]).length > 0)
      assert.match(String(report.body.summary), /0 changes/u)
      assert.deepEqual(await snapshot(database, '^ad_'), tables)
    })

    await t.test('one press is bounded in time: what it did not reach is named', async () => {
      const config = adPayPalConfig(ADS_ENV)!
      let clock = Date.now()
      const report = await checkAdPayPal({
        query: database.query, transaction: database.transaction, fetcher: paypal.fetcher,
        now: () => { clock += 61_000; return clock },
      }, config)
      assert.equal(report.complete, false)
      assert.ok(report.could_not_reach.some(line => /ran out of time/u.test(line)), JSON.stringify(report))
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL J6: paid records go 180 days after the last payment, not while a refund is due, a dispute is open or billing runs', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)
    const age = async (ad: Readonly<{ versionId: number; subscriptionId: string }>, days: number, state = 'cancelled') => {
      await database.pool.query(`UPDATE ad_sales SET sale_at = sale_at - make_interval(days => $2), covered_from = covered_from - make_interval(days => $2),
        covered_to = covered_to - make_interval(days => $2) WHERE subscription_id = $1`, [ad.subscriptionId, days])
      await database.pool.query('UPDATE ad_subscriptions SET state = $2 WHERE subscription_id = $1', [ad.subscriptionId, state])
    }
    const kept = async (versionId: number) => Number((await database.pool.query('SELECT count(*) FROM ad_versions WHERE id = $1', [versionId])).rows[0].count) === 1

    const old = await paidAd(database, app)
    await webhook(app, refundNotice({ eventId: 'WH-OLD-PART', saleId: old.saleId, total: '5.00', at: ago(30_000) }))
    await webhook(app, disputeNotice({ eventId: 'WH-OLD-D', disputeId: 'PP-OLD', saleId: old.saleId, status: 'RESOLVED', outcome: 'RESOLVED_SELLER_FAVOUR', at: ago(30_000) }))
    await age(old, 181)
    const young = await paidAd(database, app)
    await age(young, 179)
    const owed = await paidAd(database, app)
    await founderPost(app, `/api/founder/ads/versions/${owed.versionId}/refund-due`)
    await age(owed, 181)
    const disputed = await paidAd(database, app)
    await webhook(app, disputeNotice({ eventId: 'WH-OPEN-OLD', disputeId: 'PP-OPEN-OLD', saleId: disputed.saleId, status: 'OPEN', at: ago(30_000) }))
    await age(disputed, 181)
    const running = await paidAd(database, app)
    await age(running, 181, 'active')
    // A notice never matched to an ad, 181 days old, and one from today.
    await webhook(app, refundNotice({ eventId: 'WH-ORPHAN-OLD', saleId: 'NEVERKNOWN', total: '5.00', at: ago(30_000) }))
    await webhook(app, refundNotice({ eventId: 'WH-ORPHAN-NEW', saleId: 'NEVERKNOWN2', total: '5.00', at: ago(30_000) }))
    await database.pool.query(`UPDATE ad_money_events SET recorded_at = recorded_at - interval '181 days' WHERE event_id = 'WH-ORPHAN-OLD'`)

    // Deletion on use: reading the list deletes what has run out.
    await needsYou(app)
    assert.equal(await kept(old.versionId), false, '181 days after the last payment, with nothing owed or open')
    for (const table of ['ad_sales', 'ad_disputes']) {
      assert.equal(Number((await database.pool.query(`SELECT count(*) FROM ${table} WHERE sale_id = $1`, [old.saleId])).rows[0].count), 0, table)
    }
    assert.equal(Number((await database.pool.query('SELECT count(*) FROM ad_subscriptions WHERE subscription_id = $1', [old.subscriptionId])).rows[0].count), 0)
    assert.equal(Number((await database.pool.query(`SELECT count(*) FROM ad_money_events WHERE sale_id = $1 OR resource_id IN ($2, 'PP-OLD')`, [old.saleId, old.subscriptionId])).rows[0].count), 0)
    assert.equal(await kept(young.versionId), true, '179 days')
    assert.equal(await kept(owed.versionId), true, 'a refund is due')
    assert.equal(await kept(disputed.versionId), true, 'a dispute is open')
    assert.equal(await kept(running.versionId), true, 'its billing is still active')
    const events = (await database.pool.query(`SELECT event_id FROM ad_money_events WHERE event_id LIKE 'WH-ORPHAN-%' ORDER BY 1`)).rows.map(row => row.event_id)
    assert.deepEqual(events, ['WH-ORPHAN-NEW'])
  } finally {
    await database.stop()
  }
})
