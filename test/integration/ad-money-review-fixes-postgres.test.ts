import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { AD_CHECKOUT_WORDS } from '../../src/advertise-page.ts'
import { checkAdPayPal } from '../../src/ad-check-paypal.ts'
import { readShowingAd } from '../../src/ad-money-problems.ts'
import { adPayPalConfig } from '../../src/ad-paypal.ts'
import type { AdTransaction } from '../../src/ad-requests.ts'
import {
  ADS_ENV,
  disputeNotice,
  disputeResource,
  fakeAdPayPal,
  listedPayment,
  paymentFailedNotice,
  postNotice,
  saleNotice,
} from '../helpers/ad-paypal-fake.ts'
import {
  ORIGIN,
  accept,
  cancelsOf,
  checkoutIdOf,
  founderPost,
  invitation,
  listRow,
  moneyApp,
  moneyDatabase,
  paidAd,
  setUpPlans,
  subscriptionOf,
  type MoneyDatabase,
} from '../helpers/ad-money-postgres.ts'

// Decision 226, the first review round of the money-problems pull request: one regression per
// blocker the fresh-clone reviewers found (B1 to B13), each on real PostgreSQL.

const DAY = 86_400_000
const ago = (ms: number) => new Date(Date.now() - ms)
const showing = async (database: MoneyDatabase, versionId: number) => await readShowingAd(database.query, 'sandbox', versionId) !== null
const webhook = async (app: ReturnType<typeof moneyApp>, body: string) => {
  const response = await app.request('/ads/paypal/webhook', postNotice(body))
  return Object.freeze({ status: response.status, body: await response.json() as Record<string, unknown> })
}
type Report = Readonly<{ complete: boolean; billing_read: number; changed: string[]; could_not_reach: string[]; notes: string[] }>
const check = async (app: ReturnType<typeof moneyApp>): Promise<Report> => {
  const answer = await founderPost(app, '/api/founder/ads/check-paypal')
  assert.equal(answer.status, 200, JSON.stringify(answer.body))
  return answer.body as unknown as Report
}
const saleRow = async (database: MoneyDatabase, saleId: string) =>
  (await database.pool.query('SELECT counted, ended_at, found_refunded_at, refund_due_at FROM ad_sales WHERE sale_id = $1', [saleId])).rows[0]
const inList = async (app: ReturnType<typeof moneyApp>, state: string, versionId: number) => {
  const response = await app.request(`/api/founder/ads?state=${state}`, { headers: { authorization: 'Bearer founder-key' } })
  return ((await response.json()) as { ads: Array<{ version_id: number }> }).ads.some(ad => ad.version_id === versionId)
}

test('PostgreSQL review fixes: payment order, plan mismatch, closing during Accept, refunds, disputes, lists (B1 to B10, B13)', { timeout: 300_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)

    await t.test('B1: missed payments listed newest first are applied oldest first; a renewal is never a late first payment', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      await database.pool.query(`UPDATE ad_invitations SET created_at = now() - interval '36 days', deadline = now() - interval '29 days'
        WHERE version_id = $1`, [ad.versionId])
      await database.pool.query(`UPDATE ad_subscriptions SET created_at = now() - interval '35 days' WHERE subscription_id = $1`, [subscriptionId])
      paypal.transactions[subscriptionId] = [
        listedPayment({ saleId: 'B1RENEW', total: '30.00', at: ago(4 * DAY) }),
        listedPayment({ saleId: 'B1FIRST', total: '30.00', at: ago(34 * DAY) }),
      ]
      const report = await check(app)
      assert.equal((await saleRow(database, 'B1FIRST'))?.counted, true, JSON.stringify(report))
      assert.equal((await saleRow(database, 'B1RENEW'))?.counted, true, 'the renewal buys the next month')
      assert.equal(cancelsOf(paypal, subscriptionId).length, 0, 'billing is never cancelled')
      assert.equal(await showing(database, ad.versionId), true)
    })

    await t.test('B2: a billing whose PayPal plan does not match buys nothing and is named', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      const made = paypal.made.findIndex(item => item.id === subscriptionId)
      paypal.made[made] = { ...paypal.made[made], plan_id: 'P-OTHER' }
      paypal.transactions[subscriptionId] = [listedPayment({ saleId: 'B2PLAN', total: '30.00', at: ago(60_000) })]
      const report = await check(app)
      assert.equal(await saleRow(database, 'B2PLAN'), undefined, 'no payment is saved from it')
      assert.equal(await showing(database, ad.versionId), false)
      assert.ok(report.could_not_reach.some(line => line.includes(subscriptionId) && /does not match/u.test(line)), JSON.stringify(report))
      assert.ok(!report.changed.some(line => line.includes('B2PLAN')))
    })

    await t.test('B3: an invitation withdrawn or taken down while PayPal makes the checkout shows no link and its billing is cancelled', async () => {
      for (const press of ['withdraw', 'take-down']) {
        const ad = await invitation(database)
        const reached = Promise.withResolvers<void>()
        const release = Promise.withResolvers<void>()
        const paused = moneyApp(database, {
          ...paypal,
          fetcher: (async (input: string | URL | Request, init?: RequestInit) => {
            const url = new URL(String(input))
            if (url.pathname === '/v1/billing/subscriptions' && (init?.method ?? 'GET') === 'POST') {
              reached.resolve()
              await release.promise
            }
            return await paypal.fetcher(input, init)
          }) as typeof fetch,
        })
        const accepting = paused.request('/ads/accept', {
          method: 'POST',
          headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
          body: `invitation=${ad.token}`,
        })
        await reached.promise
        const closed = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/${press}`)
        assert.equal(closed.status, 200, JSON.stringify(closed.body))
        release.resolve()
        const answer = await accepting
        const page = await answer.text()
        assert.equal(answer.status, 404, `${press}: the Accept answers closed`)
        assert.ok(!page.includes('paypal.com'), `${press}: no PayPal link is shown`)
        const subscriptionId = await subscriptionOf(database, ad.versionId)
        const saved = (await database.pool.query('SELECT cancel_state FROM ad_subscriptions WHERE subscription_id = $1', [subscriptionId])).rows[0]
        assert.equal(saved.cancel_state, 'wanted', `${press}: the cancel is kept`)
        // PayPal later reads it ACTIVE (say, approved from an earlier link): Check PayPal cancels it.
        await check(app)
        assert.equal(cancelsOf(paypal, subscriptionId).length, 1, `${press}: Check PayPal cancels it`)
      }
    })

    await t.test('B4: a full refund PayPal lists stays recorded when a dispute is later decided for the seller', async () => {
      const ad = await paidAd(database, app)
      assert.equal((await webhook(app, disputeNotice({
        eventId: 'WH-B4-LOST', disputeId: 'PP-B4', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(30_000),
      }))).status, 200)
      assert.equal(await showing(database, ad.versionId), false)
      paypal.transactions[ad.subscriptionId] = [listedPayment({ saleId: ad.saleId, total: '30.00', at: ago(60_000), status: 'REFUNDED' })]
      paypal.disputes['PP-B4'] = disputeResource({
        disputeId: 'PP-B4', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_SELLER_FAVOUR', at: ago(10_000),
      })
      await check(app)
      const sale = await saleRow(database, ad.saleId)
      assert.notEqual(sale?.found_refunded_at, null, 'the full refund is recorded')
      assert.notEqual(sale?.ended_at, null, 'the month stays ended')
      assert.equal(await showing(database, ad.versionId), false)
    })

    await t.test('B4: a refunded payment Check PayPal finds is never shown between database steps', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const subscriptionId = await subscriptionOf(database, ad.versionId)
      paypal.transactions[subscriptionId] = [listedPayment({ saleId: 'B4NEWREFUND', total: '30.00', at: ago(60_000), status: 'REFUNDED' })]
      const seen: boolean[] = []
      const watched: AdTransaction = async work => {
        const result = await database.transaction(work)
        seen.push(await showing(database, ad.versionId))
        return result
      }
      await checkAdPayPal({ query: database.query, transaction: watched, fetcher: paypal.fetcher }, adPayPalConfig(ADS_ENV)!)
      assert.notEqual((await saleRow(database, 'B4NEWREFUND'))?.found_refunded_at, null)
      assert.ok(!seen.includes(true), `shown after a step: ${JSON.stringify(seen)}`)
    })

    await t.test('B6: an open dispute on a payment older than 180 days is read again by its id', async () => {
      const ad = await paidAd(database, app)
      assert.equal((await webhook(app, disputeNotice({
        eventId: 'WH-B6-OPEN', disputeId: 'PP-B6', saleId: ad.saleId, status: 'OPEN', at: ago(15 * DAY),
      }))).status, 200)
      await database.pool.query(`UPDATE ad_sales SET sale_at = sale_at - interval '181 days', covered_from = covered_from - interval '181 days',
        covered_to = covered_to - interval '181 days' WHERE sale_id = $1`, [ad.saleId])
      await database.pool.query(`UPDATE ad_subscriptions SET state = 'cancelled', updated_at = now() - interval '45 days'
        WHERE subscription_id = $1`, [ad.subscriptionId])
      paypal.subscriptionStatus[ad.subscriptionId] = 'CANCELLED'
      paypal.disputes['PP-B6'] = disputeResource({
        disputeId: 'PP-B6', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(DAY),
      })
      await check(app)
      const dispute = (await database.pool.query("SELECT state FROM ad_disputes WHERE dispute_id = 'PP-B6'")).rows[0]
      assert.equal(dispute?.state, 'lost')
      assert.ok(paypal.calls.some(call => new URL(call.url).pathname === '/v1/customer/disputes/PP-B6'))
    })

    await t.test('B7: a take-down during a month a lost dispute ended is still owed if a later decision favours the seller', async () => {
      const ad = await paidAd(database, app)
      await webhook(app, disputeNotice({
        eventId: 'WH-B7-LOST', disputeId: 'PP-B7', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_BUYER_FAVOUR', at: ago(40_000),
      }))
      const down = await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/take-down`)
      assert.equal(down.status, 200, JSON.stringify(down.body))
      assert.deepEqual(down.body.refund_due, [], 'nothing is owed while the buyer has the money back')
      await webhook(app, disputeNotice({
        eventId: 'WH-B7-WON', disputeId: 'PP-B7', saleId: ad.saleId, status: 'RESOLVED', outcome: 'RESOLVED_SELLER_FAVOUR', at: ago(20_000),
      }))
      const row = await listRow(app, ad.versionId)
      assert.equal(row?.refund_due, true, JSON.stringify(row))
      assert.equal(await showing(database, ad.versionId), false)
    })

    await t.test('B8: the return page has no refund words before, after leaving and after an on-time payment', async () => {
      const ad = await invitation(database)
      await accept(app, ad.token)
      const id = await checkoutIdOf(database, ad.versionId)
      assert.ok((await (await app.request(`/ads/checkout?id=${id}`)).text()).includes(AD_CHECKOUT_WORDS.waiting))
      assert.ok((await (await app.request(`/ads/checkout?id=${id}&left=paypal`)).text()).includes(AD_CHECKOUT_WORDS.left))
      const paid = await paidAd(database, app)
      const page = await (await app.request(`/ads/checkout?id=${await checkoutIdOf(database, paid.versionId)}`)).text()
      assert.ok(page.includes('PayPal told us your payment arrived.'), page)
      assert.ok(!/refund/iu.test(page.replace(/<[^>]*>/gu, '')), 'no refund words')
    })

    await t.test('B9: Showing is the showing rule: an ad marked Refund due by hand is in Showing and Needs you; another PayPal environment shows nothing', async () => {
      const ad = await paidAd(database, app)
      assert.equal((await founderPost(app, `/api/founder/ads/versions/${ad.versionId}/refund-due`)).status, 200)
      assert.equal(await showing(database, ad.versionId), true)
      assert.equal(await inList(app, 'showing', ad.versionId), true, 'still shown, so in Showing')
      assert.equal(await inList(app, 'needs_you', ad.versionId), true, 'and under Needs you')
      const other = await paidAd(database, app)
      const live = moneyApp(database, paypal, { ...ADS_ENV, ADS_PAYPAL_ENV: 'live' })
      assert.equal(await inList(live, 'showing', other.versionId), false, 'a practice payment shows nothing while the city uses live')
    })

    await t.test('B10: a failed payment counts by PayPal\'s times, before activation too', async () => {
      const pending = await invitation(database)
      await accept(app, pending.token)
      const pendingSubscription = await subscriptionOf(database, pending.versionId)
      await webhook(app, paymentFailedNotice({ eventId: 'WH-B10-PENDING', subscriptionId: pendingSubscription, at: ago(60_000) }))
      assert.match((await listRow(app, pending.versionId))?.needs_you.join(' ') ?? '', /A payment failed/u, 'before activation')

      const ad = await paidAd(database, app)
      const failedAt = ago(30_000)
      await webhook(app, paymentFailedNotice({ eventId: 'WH-B10-FAIL', subscriptionId: ad.subscriptionId, at: failedAt }))
      await webhook(app, saleNotice({
        eventId: 'WH-B10-EARLIER', saleId: 'B10EARLIER', subscriptionId: ad.subscriptionId, total: '30.00',
        at: new Date(failedAt.getTime() - 25_000),
      }))
      assert.match((await listRow(app, ad.versionId))?.needs_you.join(' ') ?? '', /A payment failed/u,
        'a payment made before the failure, delivered after it, does not clear it')

      const later = await paidAd(database, app)
      await webhook(app, paymentFailedNotice({ eventId: 'WH-B10-OLD', subscriptionId: later.subscriptionId, at: ago(10 * 60_000) }))
      assert.doesNotMatch((await listRow(app, later.versionId))?.needs_you.join(' ') ?? '', /A payment failed/u,
        'a failure older than the last payment, delivered late, raises nothing')
    })

    await t.test('B13: a reversal or a partial refund PayPal lists without its notice is named, never passed as complete', async () => {
      const reversed = await paidAd(database, app)
      paypal.transactions[reversed.subscriptionId] = [listedPayment({ saleId: reversed.saleId, total: '30.00', at: ago(60_000), status: 'REVERSED' })]
      const partial = await paidAd(database, app)
      paypal.transactions[partial.subscriptionId] = [
        listedPayment({ saleId: partial.saleId, total: '30.00', at: ago(60_000), status: 'PARTIALLY_REFUNDED' }),
      ]
      const report = await check(app)
      assert.equal(report.complete, false)
      assert.ok(report.could_not_reach.some(line => line.includes(reversed.saleId) && /REVERSED/u.test(line)), JSON.stringify(report))
      assert.ok(report.could_not_reach.some(line => line.includes(partial.saleId) && /part of it was refunded/u.test(line)), JSON.stringify(report))
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL review fix B5: the 180-day deletion never removes a payment while a dispute notice for it is being saved', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)
    for (let round = 0; round < 2; round += 1) {
      const ad = await paidAd(database, app)
      await database.pool.query(`UPDATE ad_sales SET sale_at = sale_at - interval '181 days', covered_from = covered_from - interval '181 days',
        covered_to = covered_to - interval '181 days' WHERE sale_id = $1`, [ad.saleId])
      await database.pool.query("UPDATE ad_subscriptions SET state = 'cancelled' WHERE subscription_id = $1", [ad.subscriptionId])
      const ready = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const paused = moneyApp({
        ...database,
        transaction: (async work => await database.transaction(async query => {
          const result = await work(query)
          ready.resolve()
          await release.promise
          return result
        })) as AdTransaction,
      }, paypal)
      const notice = paused.request('/ads/paypal/webhook', postNotice(disputeNotice({
        eventId: `WH-B5-${round}`, disputeId: `PP-B5-${round}`, saleId: ad.saleId, status: 'OPEN', at: ago(20 * DAY),
      })))
      await ready.promise
      let swept = false
      const sweep = Promise.resolve(app.request('/api/founder/ads?state=needs_you', { headers: { authorization: 'Bearer founder-key' } }))
        .then(response => { swept = true; return response })
      for (let wait = 0; wait < 100 && !swept; wait += 1) {
        const waiting = (await database.pool.query("SELECT 1 FROM pg_stat_activity WHERE query LIKE '%ads:sweep%' AND wait_event_type = 'Lock'")).rows
        if (waiting.length > 0) break
        await delay(10)
      }
      release.resolve()
      const answer = await notice
      assert.equal(answer.status, 200)
      assert.equal((await answer.json() as { outcome: string }).outcome, 'applied')
      await sweep
      assert.equal((await database.pool.query('SELECT 1 FROM ad_sales WHERE sale_id = $1', [ad.saleId])).rows.length, 1, 'the payment is kept')
      assert.equal((await database.pool.query('SELECT 1 FROM ad_subscriptions WHERE subscription_id = $1', [ad.subscriptionId])).rows.length, 1)
      // A later list read keeps it too, while the dispute is open.
      await app.request('/api/founder/ads?state=needs_you', { headers: { authorization: 'Bearer founder-key' } })
      assert.equal((await database.pool.query('SELECT 1 FROM ad_sales WHERE sale_id = $1', [ad.saleId])).rows.length, 1)
    }
  } finally {
    await database.stop()
  }
})

test('PostgreSQL review fixes B11 and B12: presses reach a cancel still owed first, name what they skip, and never pass their limits', { timeout: 600_000 }, async t => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = moneyApp(database, paypal)
    await setUpPlans(app)
    const config = adPayPalConfig(ADS_ENV)!

    const owed = await paidAd(database, app)
    paypal.cancelFails = true
    assert.equal((await founderPost(app, `/api/founder/ads/versions/${owed.versionId}/take-down`)).status, 200)
    paypal.cancelFails = false
    assert.equal((await database.pool.query('SELECT cancel_state FROM ad_subscriptions WHERE subscription_id = $1',
      [owed.subscriptionId])).rows[0].cancel_state, 'failed')
    const newer: string[] = []
    for (let index = 0; index < 50; index += 1) {
      const ad = await invitation(database)
      await accept(app, ad.token)
      newer.push(await subscriptionOf(database, ad.versionId))
    }

    await t.test('B11: a failed cancel behind 50 newer checkouts is tried in the next press', async () => {
      const report = await check(app)
      assert.equal(cancelsOf(paypal, owed.subscriptionId).length, 2, JSON.stringify(report.could_not_reach))
      assert.equal(paypal.subscriptionStatus[owed.subscriptionId], 'CANCELLED')
      assert.ok(report.could_not_reach.some(line => /1 billing was not read/u.test(line)), 'the one left is named')
    })

    await t.test('B11: more than 50 open disputes on payments the city does not know are named, not passed as complete', async () => {
      for (let index = 0; index < 51; index += 1) {
        const disputeId = `PP-HELD-${String(index).padStart(2, '0')}`
        await database.pool.query(`INSERT INTO ad_disputes (dispute_id, sale_id, paypal_environment, state, outcome, paypal_updated_at)
          VALUES ($1, $2, 'sandbox', 'open', NULL, now() - interval '1 day')`, [disputeId, `UNKNOWN${index}`])
        paypal.disputes[disputeId] = disputeResource({ disputeId, saleId: `UNKNOWN${index}`, status: 'OPEN', at: ago(DAY) })
      }
      const report = await check(app)
      assert.equal(report.complete, false)
      assert.ok(report.could_not_reach.some(line => /More than 50 open disputes/u.test(line)), JSON.stringify(report.could_not_reach))
    })

    await t.test('B12: one press never passes 400 PayPal calls, sign-ins included', async () => {
      // The newest billing's payment has 250 disputes in PayPal: reading them all would take 500 calls.
      const heavy = await paidAd(database, app)
      for (let index = 0; index < 250; index += 1) {
        const disputeId = `PP-MANY-${String(index).padStart(3, '0')}`
        paypal.disputes[disputeId] = disputeResource({ disputeId, saleId: heavy.saleId, status: 'OPEN', at: ago(DAY) })
      }
      let calls = 0
      const counted = (async (input: string | URL | Request, init?: RequestInit) => {
        calls += 1
        return await paypal.fetcher(input, init)
      }) as typeof fetch
      const report = await checkAdPayPal({ query: database.query, transaction: database.transaction, fetcher: counted }, config)
      assert.ok(calls <= 400, `${calls} PayPal calls`)
      assert.equal(report.complete, false)
      assert.ok(report.could_not_reach.some(line => /ran out of time/u.test(line)), JSON.stringify(report.could_not_reach))
      assert.ok(report.could_not_reach.length < 60, 'running out is said once per thing, not once per dispute')
    })

    await t.test('B12: no call starts once the time is up, and only billing PayPal answered for counts as read', async () => {
      let clock = Date.now()
      let after = 0
      let crossed = false
      const timed = (async (input: string | URL | Request, init?: RequestInit) => {
        if (crossed) after += 1
        const answer = await paypal.fetcher(input, init)
        if (/^\/v1\/billing\/subscriptions\/[^/]+$/u.test(new URL(String(input)).pathname)) {
          clock += 61_000
          crossed = true
        }
        return answer
      }) as typeof fetch
      const report = await checkAdPayPal({
        query: database.query, transaction: database.transaction, fetcher: timed, now: () => clock,
      }, config)
      assert.equal(after, 0, 'nothing starts after the time is up')
      assert.equal(report.complete, false)
      assert.equal(report.billing_read, 1)
      paypal.unreachable = true
      try {
        const unreachable = await checkAdPayPal({ query: database.query, transaction: database.transaction, fetcher: paypal.fetcher }, config)
        assert.equal(unreachable.billing_read, 0, 'billing PayPal did not answer for is not counted as read')
      } finally {
        paypal.unreachable = false
      }
    })
  } finally {
    await database.stop()
  }
})
