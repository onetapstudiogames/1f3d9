import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Hono } from 'hono'
import { Pool } from 'pg'
import sharp from 'sharp'
import { mountAdRoutes } from '../../src/ad-routes.ts'
import type { Resident } from '../../src/core.ts'
import { mountPayPalCreditRoutes } from '../../src/paypal-credit-routes.ts'
import { adCoveredMonth } from '../../src/ad-payments.ts'
import {
  approveAdRequest,
  readAdList,
  saveAdRequest,
  withdrawAdVersion,
  type AdQuery,
  type AdTransaction,
} from '../../src/ad-requests.ts'
import {
  ADS_ENV,
  AD_WEBHOOK_HEADERS,
  fakeAdPayPal,
  postNotice,
  refundNotice,
  saleNotice,
  subscriptionNotice,
  type FakeAdPayPal,
} from '../helpers/ad-paypal-fake.ts'

// Decision 225 on real PostgreSQL: one subscription per ad version, one month per sale, late
// payments cancelled and Refund due, and ad money never touching fee credit.

const ORIGIN = 'https://1f3d9.com'

function docker(args: string[]): string {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout.trim()
}

type PaymentDatabase = Readonly<{ pool: Pool; query: AdQuery; transaction: AdTransaction; stop(): Promise<void> }>

/** A throwaway postgres:17 container with the schema, then Migrations A and B each applied twice. */
async function paymentDatabase(): Promise<PaymentDatabase> {
  const name = `city-ad-payments-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 12 })
  const stop = async () => {
    await pool.end().catch(() => undefined)
    spawnSync('docker', ['stop', '--time', '0', name], { encoding: 'utf8', windowsHide: true })
  }
  const query: AdQuery = async (text, params) => (await pool.query(text, [...params])).rows
  const transaction: AdTransaction = async work => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(async (text, params) => (await client.query(text, [...params])).rows)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { await pool.query('SELECT 1'); break } catch (error) { if (attempt > 200) throw error; await delay(100) }
    }
    await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'))
    for (const file of ['20261216_ad_requests.sql', '20261217_ad_payments.sql']) {
      const migration = await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), 'utf8')
      await pool.query(migration)
      await pool.query(migration)
    }
  } catch (error) {
    await stop()
    throw error
  }
  return Object.freeze({ pool, query, transaction, stop })
}

function adApp(database: PaymentDatabase, paypal: FakeAdPayPal, environment: Record<string, string> = ADS_ENV): Hono {
  const app = new Hono()
  mountAdRoutes(app, {
    publicOrigin: ORIGIN,
    environment,
    query: database.query,
    transaction: database.transaction,
    authenticate: async c => c.req.header('authorization') === 'Bearer founder-key' ? ({ id: 1 } as Resident) : null,
    addressHash: () => 'a'.repeat(64),
    addressHashReady: () => true,
    fetcher: paypal.fetcher,
  })
  return app
}

const PICTURE = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()

async function invitation(database: PaymentDatabase, sentBy: 'test' | 'public' = 'test'): Promise<Readonly<{ token: string; versionId: number }>> {
  const saved = await saveAdRequest(database.transaction, Object.freeze({
    spot: 'window_top', picture: PICTURE, pictureType: 'image/png',
    link: 'https://bramblecrumb.example/order', line: 'Bramblecrumb Bakery', email: 'hello@bramblecrumb.example',
  }), sentBy)
  if (saved.outcome !== 'saved') throw new Error('the request was not saved')
  const approval = await approveAdRequest(database.query, saved.requestId)
  if (approval.outcome !== 'approved') throw new Error('the request was not approved')
  return Object.freeze({ token: approval.token, versionId: approval.versionId })
}

async function setUpPlans(app: Hono): Promise<Record<string, unknown>> {
  const response = await app.request('/api/founder/ads/paypal-plans', { method: 'POST', headers: { authorization: 'Bearer founder-key' } })
  assert.equal(response.status, 200, await response.clone().text())
  return await response.json() as Record<string, unknown>
}

async function accept(app: Hono, token: string): Promise<Readonly<{ status: number; html: string; link: string | null }>> {
  const response = await app.request('/ads/accept', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: `invitation=${token}`,
  })
  const html = await response.text()
  const link = /href="(https:\/\/www\.sandbox\.paypal\.com\/[^"]+)"/u.exec(html)?.[1]?.replaceAll('&amp;', '&') ?? null
  return Object.freeze({ status: response.status, html, link })
}

async function subscriptionOf(database: PaymentDatabase, versionId: number): Promise<string> {
  const rows = (await database.pool.query('SELECT subscription_id FROM ad_subscriptions WHERE version_id = $1', [versionId])).rows
  assert.equal(rows.length, 1, 'one subscription for the version')
  return String(rows[0].subscription_id)
}

const count = async (database: PaymentDatabase, sql: string, params: unknown[] = []) =>
  Number((await database.pool.query(sql, params)).rows[0].count)

/** Every row of every table whose name matches, as one comparable value. */
async function snapshot(database: PaymentDatabase, pattern: string): Promise<Record<string, string>> {
  const tables = (await database.pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name ~ $1 ORDER BY table_name`, [pattern])).rows
  const result: Record<string, string> = {}
  for (const { table_name: table } of tables) {
    result[table] = String((await database.pool.query(`SELECT COALESCE(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS digest FROM ${table} t`)).rows[0].digest)
  }
  assert.ok(Object.keys(result).length > 0, pattern)
  return result
}

const AD_TABLES = '^ad_'
const CREDIT_TABLES = '^(paypal_credit_|city_credit_)'

test('PostgreSQL: plans are made once; Accept twice, at once, after a lost answer or after 72 hours makes one subscription (I2)', { timeout: 240_000 }, async () => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    const plans = await setUpPlans(app)
    assert.equal(plans.ok, true)
    assert.deepEqual((plans.plans as Array<Record<string, unknown>>).map(plan => [plan.monthly, plan.status, plan.currency, plan.interval, plan.auto_bill_outstanding, plan.payment_failure_threshold, plan.made_now]), [
      ['$5 a month', 'ACTIVE', 'USD', '1 MONTH', false, 1, true],
      ['$15 a month', 'ACTIVE', 'USD', '1 MONTH', false, 1, true],
      ['$30 a month', 'ACTIVE', 'USD', '1 MONTH', false, 1, true],
    ])
    const planCreates = () => paypal.calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/billing/plans')).length
    assert.equal(planCreates(), 3)
    // The sandbox returned these spellings when the existing three plans were read back.
    paypal.planReadPrice = { 'P-AD500': '5.0', 'P-AD1500': '15.0', 'P-AD3000': '30.0' }
    const again = await setUpPlans(app)
    assert.equal(again.ok, true, 'the existing plans remain available to Accept')
    assert.equal(planCreates(), 3, 'a second run makes no plan and changes none in place')
    assert.deepEqual((again.plans as Array<Record<string, unknown>>).map(plan => plan.made_now), [false, false, false])
    assert.ok(!paypal.calls.some(call => call.method === 'PATCH'))
    const creates = () => paypal.calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/billing/subscriptions'))

    // Two Accepts at once share one saved checkout and its one PayPal request id.
    const first = await invitation(database)
    paypal.createDelayMs = 300
    const pair = await Promise.all([accept(app, first.token), accept(app, first.token)])
    paypal.createDelayMs = 0
    assert.deepEqual(pair.map(answer => answer.status), [200, 200])
    assert.ok(pair[0]!.link)
    assert.equal(pair[0]!.link, pair[1]!.link, 'both Accepts show the same checkout')
    await subscriptionOf(database, first.versionId)
    assert.equal(await count(database, 'SELECT count(*) FROM ad_checkout_attempts WHERE version_id = $1', [first.versionId]), 1)
    assert.equal(new Set(creates().map(call => call.headers['paypal-request-id'])).size, 1)
    // A repeat Accept answers the saved subscription without asking PayPal again.
    const before = creates().length
    const repeat = await accept(app, first.token)
    assert.equal(repeat.link, pair[0]!.link)
    assert.equal(creates().length, before)

    // Even if PayPal forgot request ids and made two, only one is saved and only it is shown.
    const second = await invitation(database)
    paypal.forgetsRequestIds = true
    paypal.createDelayMs = 300
    const racing = await Promise.all([accept(app, second.token), accept(app, second.token)])
    paypal.forgetsRequestIds = false
    paypal.createDelayMs = 0
    assert.equal(racing[0]!.link, racing[1]!.link)
    const saved = await subscriptionOf(database, second.versionId)
    assert.ok(racing[0]!.link?.includes(saved))

    // A lost create answer: nothing is shown, then the retry asks with the same request id.
    const third = await invitation(database)
    paypal.loseNextCreateAnswer = true
    const lost = await accept(app, third.token)
    assert.equal(lost.status, 503)
    assert.match(lost.html, /PayPal did not answer\. Nothing was charged\./u)
    assert.equal(lost.link, null)
    assert.equal(await count(database, 'SELECT count(*) FROM ad_subscriptions WHERE version_id = $1', [third.versionId]), 0)
    const retried = await accept(app, third.token)
    assert.equal(retried.status, 200)
    const lostCalls = creates().slice(-2)
    assert.equal(lostCalls[0]!.headers['paypal-request-id'], lostCalls[1]!.headers['paypal-request-id'])
    assert.ok(retried.link?.includes(await subscriptionOf(database, third.versionId)))

    // After 72 hours PayPal is asked first; nothing found, the old checkout closes and a new id is used.
    const fourth = await invitation(database)
    paypal.loseNextCreateAnswer = true
    paypal.forgetsRequestIds = true
    assert.equal((await accept(app, fourth.token)).status, 503)
    await database.pool.query(`UPDATE ad_checkout_attempts SET created_at = created_at - interval '73 hours' WHERE version_id = $1`, [fourth.versionId])
    const oldRequest = creates().at(-1)!.headers['paypal-request-id']
    const fresh = await accept(app, fourth.token)
    paypal.forgetsRequestIds = false
    assert.equal(fresh.status, 200)
    const list = paypal.calls.filter(call => call.method === 'GET' && call.url.includes('/v1/billing/subscriptions?')).at(-1)
    assert.ok(list, 'PayPal was asked first')
    assert.equal(new URL(list.url).searchParams.get('plan_ids'), 'P-AD3000')
    assert.notEqual(creates().at(-1)!.headers['paypal-request-id'], oldRequest)
    assert.deepEqual((await database.pool.query(`SELECT state FROM ad_checkout_attempts WHERE version_id = $1 ORDER BY id`, [fourth.versionId])).rows.map(row => row.state), ['abandoned', 'created'])

    // After 72 hours, a live subscription PayPal lists for this version is linked, and none is made.
    const fifth = await invitation(database)
    paypal.loseNextCreateAnswer = true
    assert.equal((await accept(app, fifth.token)).status, 503)
    await database.pool.query(`UPDATE ad_checkout_attempts SET created_at = created_at - interval '73 hours' WHERE version_id = $1`, [fifth.versionId])
    paypal.listed = [
      { id: 'I-OTHERAD', status: 'ACTIVE', custom_id: String(first.versionId), plan_id: 'P-AD3000' },
      { id: 'I-FOUNDAD', status: 'ACTIVE', custom_id: String(fifth.versionId), plan_id: 'P-AD3000' },
    ]
    const createsBefore = creates().length
    const found = await accept(app, fifth.token)
    paypal.listed = []
    assert.equal(found.status, 200)
    assert.match(found.html, /PayPal already has your approval/u)
    assert.equal(creates().length, createsBefore, 'no new subscription was made')
    assert.equal(await subscriptionOf(database, fifth.versionId), 'I-FOUNDAD')

    // The database allows one live subscription per version.
    await assert.rejects(database.pool.query(`INSERT INTO ad_subscriptions (subscription_id, version_id, paypal_environment, plan_id)
      VALUES ('I-SECONDLIVE', $1, 'sandbox', 'P-AD3000')`, [first.versionId]), /ad_subscriptions_one_live/u)
    assert.deepEqual((await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'waiting')).map(ad => ad.version_id).sort(),
      [first.versionId, second.versionId, third.versionId, fourth.versionId, fifth.versionId].sort())
  } finally {
    await database.stop()
  }
})

test('PostgreSQL: a sale counts once for one month, and a notice that does not match changes nothing (I1, I3)', { timeout: 240_000 }, async () => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    await setUpPlans(app)
    const ad = await invitation(database)
    assert.equal((await accept(app, ad.token)).status, 200)
    const subscriptionId = await subscriptionOf(database, ad.versionId)
    const notice = (eventId: string, saleId: string, at: Date, extra: Partial<Parameters<typeof saleNotice>[0]> = {}) =>
      app.request('/ads/paypal/webhook', postNotice(saleNotice({ eventId, saleId, subscriptionId, total: '30.00', at, ...extra })))

    const t0 = new Date(Date.now() - 60_000)
    const counted = await notice('WH-SALE-1', 'SALE-1', t0, { custom: String(ad.versionId), total: '30.0' })
    assert.equal(counted.status, 200, await counted.clone().text())
    const month = adCoveredMonth(new Date(t0.toISOString()), null)
    assert.deepEqual(await counted.json(), { received: true, outcome: 'counted', coveredFrom: month.from.toISOString(), coveredTo: month.to.toISOString() })

    // The same notice again, the same sale by another event, and two notices racing: one month each.
    assert.deepEqual(await (await notice('WH-SALE-1', 'SALE-1', t0)).json(), { received: true, outcome: 'repeat' })
    assert.deepEqual(await (await notice('WH-SALE-1-AGAIN', 'SALE-1', t0)).json(), { received: true, outcome: 'repeat' })
    const t1 = new Date(t0.getTime() + 1_000)
    const race = await Promise.all([notice('WH-SALE-2A', 'SALE-2', t1), notice('WH-SALE-2B', 'SALE-2', t1), notice('WH-SALE-2C', 'SALE-2', t1)])
    const outcomes = await Promise.all(race.map(async response => (await response.json() as { outcome: string }).outcome))
    assert.deepEqual(outcomes.sort(), ['counted', 'repeat', 'repeat'])
    const sales = (await database.pool.query(`SELECT sale_id, counted, covered_from, covered_to FROM ad_sales ORDER BY covered_from`)).rows
    assert.deepEqual(sales.map(row => row.sale_id), ['SALE-1', 'SALE-2'])
    // I3: the second month runs on from the end of the first, to the same day and time a month on.
    assert.equal(sales[1].covered_from.toISOString(), month.to.toISOString())
    assert.equal(sales[1].covered_to.toISOString(), adCoveredMonth(month.to, null).to.toISOString())
    const listed = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'showing'))[0]
    assert.equal(listed?.paid_through, sales[1].covered_to.toISOString())
    assert.equal(listed?.refund_due, false)
    assert.equal(listed?.state, 'paid')

    // Nothing that fails the full match changes anything in any ad table.
    const before = await snapshot(database, AD_TABLES)
    const t2 = new Date(t0.getTime() + 2_000)
    const refusals: Array<readonly [string, Response | Promise<Response>, number]> = [
      ['wrong amount', notice('WH-X1', 'SALE-X1', t2, { total: '5.00' }), 400],
      ['one cent short', notice('WH-CENT', 'SALE-CENT', t2, { total: '29.99' }), 400],
      ['wrong currency', notice('WH-X2', 'SALE-X2', t2, { currency: 'EUR' }), 400],
      ['another ad', notice('WH-X3', 'SALE-X3', t2, { custom: String(ad.versionId + 1000) }), 400],
      ['unknown subscription', app.request('/ads/paypal/webhook', postNotice(saleNotice({ eventId: 'WH-X4', saleId: 'SALE-X4', subscriptionId: 'I-NOTOURS', total: '30.00', at: t2 }))), 503],
      ['unsigned', app.request('/ads/paypal/webhook', postNotice(saleNotice({ eventId: 'WH-X5', saleId: 'SALE-X5', subscriptionId, total: '30.00', at: t2 }), { 'content-type': 'application/json' })), 401],
    ]
    for (const [label, pending, status] of refusals) {
      const response = await pending
      assert.equal(response.status, status, `${label}: ${await response.clone().text()}`)
    }
    paypal.signedFor = 'CREDIT-WEBHOOK'
    assert.equal((await notice('WH-X6', 'SALE-X6', t2)).status, 401, 'a notice signed for another webhook')
    paypal.signedFor = ADS_ENV.ADS_PAYPAL_WEBHOOK_ID
    await database.pool.query(`UPDATE ad_paypal_plans SET plan_id = 'P-ADMOVED' WHERE price_cents = 3000`)
    assert.equal((await notice('WH-X7', 'SALE-X7', t2)).status, 400, "a subscription not on the version's plan")
    await database.pool.query(`UPDATE ad_paypal_plans SET plan_id = 'P-AD3000' WHERE price_cents = 3000`)
    const liveApp = adApp(database, paypal, { ...ADS_ENV, ADS_PAYPAL_ENV: 'live' })
    const live = await liveApp.request('/ads/paypal/webhook', postNotice(saleNotice({ eventId: 'WH-X8', saleId: 'SALE-X8', subscriptionId, total: '30.00', at: t2 }),
      { ...AD_WEBHOOK_HEADERS, 'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/CERT-360caa42' }))
    assert.equal(live.status, 400, 'a sandbox subscription never counts under live')
    assert.match((await live.json() as { error: string }).error, /made with PayPal sandbox, and the city now uses PayPal live/u)
    assert.deepEqual(await snapshot(database, AD_TABLES), before)

    // I3 on the database: Jan 31 buys to Feb 28, and a late sale after a gap starts fresh.
    const clamp = await invitation(database)
    assert.equal((await accept(app, clamp.token)).status, 200)
    const clampSubscription = await subscriptionOf(database, clamp.versionId)
    await database.pool.query(`UPDATE ad_invitations SET deadline = '2027-12-31T00:00:00Z' WHERE version_id = $1`, [clamp.versionId])
    const clampNotice = (eventId: string, saleId: string, at: string) => app.request('/ads/paypal/webhook',
      postNotice(saleNotice({ eventId, saleId, subscriptionId: clampSubscription, total: '30.00', at: new Date(at) })))
    assert.equal((await (await clampNotice('WH-C1', 'SALE-C1', '2027-01-31T10:00:00Z')).json() as { coveredTo: string }).coveredTo, '2027-02-28T10:00:00.000Z')
    const gap = await (await clampNotice('WH-C2', 'SALE-C2', '2027-03-05T08:30:00Z')).json() as { coveredFrom: string; coveredTo: string }
    assert.deepEqual([gap.coveredFrom, gap.coveredTo], ['2027-03-05T08:30:00.000Z', '2027-04-05T08:30:00.000Z'])
  } finally {
    await database.stop()
  }
})

test('PostgreSQL: a late first payment is cancelled and Refund due, an early notice waits, and a refund before its sale is held (I7)', { timeout: 240_000 }, async () => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    await setUpPlans(app)
    const pay = (subscriptionId: string, eventId: string, saleId: string, at: Date) =>
      app.request('/ads/paypal/webhook', postNotice(saleNotice({ eventId, saleId, subscriptionId, total: '30.00', at })))
    const cancels = () => paypal.calls.filter(call => /\/cancel$/u.test(new URL(call.url).pathname))

    // Accept on day 6, pay on day 8: the first payment is after the deadline.
    const late = await invitation(database)
    assert.equal((await accept(app, late.token)).status, 200)
    const lateSubscription = await subscriptionOf(database, late.versionId)
    const deadline = (await database.pool.query('SELECT deadline FROM ad_invitations WHERE version_id = $1', [late.versionId])).rows[0].deadline as Date
    const lateAnswer = await pay(lateSubscription, 'WH-LATE', 'SALE-LATE', new Date(deadline.getTime() + 60_000))
    assert.deepEqual(await lateAnswer.json(), { received: true, outcome: 'refund_due', billing_cancelled: true })
    const cancel = cancels().at(-1)!
    assert.equal(new URL(cancel.url).pathname, `/v1/billing/subscriptions/${lateSubscription}/cancel`)
    assert.ok((JSON.parse(cancel.body) as { reason: string }).reason.length > 0)
    const lateRow = (await database.pool.query(`SELECT sale.counted, sale.covered_to, version.refund_due, version.status,
      subscription.cancel_state, subscription.state FROM ad_sales sale
      JOIN ad_subscriptions subscription USING (subscription_id) JOIN ad_versions version ON version.id = subscription.version_id
      WHERE sale.sale_id = 'SALE-LATE'`)).rows[0]
    assert.deepEqual(lateRow, { counted: false, covered_to: null, refund_due: true, status: 'invited', cancel_state: 'done', state: 'cancelled' })
    const needsYou = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'needs_you')).find(ad => ad.version_id === late.versionId)
    assert.equal(needsYou?.state, 'refund due')
    assert.equal(needsYou?.refund_due, true)
    assert.equal(needsYou?.paid_through, null)
    const checkoutId = (await database.pool.query('SELECT paypal_request_id FROM ad_checkout_attempts WHERE version_id = $1', [late.versionId])).rows[0].paypal_request_id.slice('ad-checkout-'.length)
    assert.match(await (await app.request(`/ads/checkout?id=${checkoutId}`)).text(), /buys no month/u)

    // A payment after withdrawal, and one after a take-down, never count either.
    const withdrawn = await invitation(database)
    assert.equal((await accept(app, withdrawn.token)).status, 200)
    assert.equal(await withdrawAdVersion(database.query, withdrawn.versionId), 'done')
    assert.equal((await (await pay(await subscriptionOf(database, withdrawn.versionId), 'WH-WD', 'SALE-WD', new Date())).json() as { outcome: string }).outcome, 'refund_due')
    const takenDown = await invitation(database)
    assert.equal((await accept(app, takenDown.token)).status, 200)
    await database.pool.query('UPDATE ad_versions SET taken_down_at = clock_timestamp() WHERE id = $1', [takenDown.versionId])
    paypal.cancelFails = true
    assert.deepEqual(await (await pay(await subscriptionOf(database, takenDown.versionId), 'WH-TD', 'SALE-TD', new Date())).json(),
      { received: true, outcome: 'refund_due', billing_cancelled: false })
    paypal.cancelFails = false
    const failed = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'needs_you')).find(ad => ad.version_id === takenDown.versionId)
    assert.match(failed?.billing ?? '', /could not cancel it: cancel it in PayPal/u)
    assert.equal(await count(database, 'SELECT count(*) FROM ad_sales WHERE counted'), 0)

    // A notice before its subscription is saved waits (503), then counts once Accept saves it.
    const early = await invitation(database)
    paypal.createDelayMs = 1_500
    const accepting = accept(app, early.token)
    let made: string | null = null
    for (let tries = 0; made === null && tries < 100; tries += 1) {
      await delay(20)
      const subscription = paypal.made.find(entry => entry.custom_id === String(early.versionId))
      if (subscription) made = String(subscription.id)
    }
    assert.ok(made, 'PayPal made the subscription and its answer is still on the way')
    const before = await snapshot(database, AD_TABLES)
    const tooSoon = await pay(made, 'WH-EARLY', 'SALE-EARLY', new Date())
    assert.equal(tooSoon.status, 503)
    assert.match((await tooSoon.json() as { error: string }).error, /PayPal should send it again/u)
    assert.deepEqual(await snapshot(database, AD_TABLES), before)
    assert.equal((await accepting).status, 200)
    paypal.createDelayMs = 0
    assert.equal((await (await pay(made, 'WH-EARLY', 'SALE-EARLY', new Date())).json() as { outcome: string }).outcome, 'counted')

    // A full refund that arrives before its sale is held, then ends that sale's month when it lands.
    const refunded = await invitation(database)
    assert.equal((await accept(app, refunded.token)).status, 200)
    const refundedSubscription = await subscriptionOf(database, refunded.versionId)
    const refundAt = new Date(Date.now() + 5_000)
    const held = await app.request('/ads/paypal/webhook', postNotice(refundNotice({ eventId: 'WH-REF-1', saleId: 'SALE-REF', total: '30.00', at: refundAt })))
    assert.deepEqual(await held.json(), { received: true, outcome: 'held' })
    assert.equal(await count(database, `SELECT count(*) FROM ad_money_events WHERE sale_id = 'SALE-REF' AND held`), 1)
    assert.equal((await (await pay(refundedSubscription, 'WH-REF-SALE', 'SALE-REF', new Date())).json() as { outcome: string }).outcome, 'counted')
    const ended = (await database.pool.query(`SELECT ended_at FROM ad_sales WHERE sale_id = 'SALE-REF'`)).rows[0].ended_at as Date
    assert.equal(ended.toISOString(), refundAt.toISOString())
    assert.equal(await count(database, `SELECT count(*) FROM ad_money_events WHERE sale_id = 'SALE-REF' AND held`), 0)
    // A partial refund is recorded only; a reversal ends the month.
    const partial = await app.request('/ads/paypal/webhook', postNotice(refundNotice({ eventId: 'WH-PART', saleId: 'SALE-EARLY', total: '10.00', at: new Date() })))
    assert.deepEqual(await partial.json(), { received: true, outcome: 'applied' })
    assert.equal((await database.pool.query(`SELECT ended_at FROM ad_sales WHERE sale_id = 'SALE-EARLY'`)).rows[0].ended_at, null)
    await app.request('/ads/paypal/webhook', postNotice(refundNotice({ eventId: 'WH-REV', saleId: 'SALE-EARLY', total: '-30.00', at: new Date(), reversal: true })))
    assert.notEqual((await database.pool.query(`SELECT ended_at FROM ad_sales WHERE sale_id = 'SALE-EARLY'`)).rows[0].ended_at, null)

    // A version whose PayPal subscription was saved is never deleted with never-paid data.
    await database.pool.query(`UPDATE ad_invitations SET created_at = created_at - interval '60 days', deadline = deadline - interval '60 days'`)
    await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'ended')
    assert.equal(await count(database, 'SELECT count(*) FROM ad_versions'), 5)
  } finally {
    await database.stop()
  }
})

test('PostgreSQL: ad money and fee credit never touch, in either listener (I4)', { timeout: 240_000 }, async () => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    await setUpPlans(app)
    const ad = await invitation(database)
    assert.equal((await accept(app, ad.token)).status, 200)
    const subscriptionId = await subscriptionOf(database, ad.versionId)
    const adSale = saleNotice({ eventId: 'WH-AD-SALE', saleId: 'SALE-AD', subscriptionId, total: '30.00', at: new Date() })

    // The fee-credit listener on the same database, signing for its own app.
    const credit = fakeAdPayPal()
    credit.signedFor = 'CREDIT-WEBHOOK'
    const creditApp = new Hono()
    mountPayPalCreditRoutes(creditApp, {
      database: { query: async (text, params = []) => (await database.pool.query(text, [...params])).rows },
      environment: { PAYPAL_CLIENT_ID: 'credit-client', PAYPAL_CLIENT_SECRET: 'credit-secret', PAYPAL_WEBHOOK_ID: 'CREDIT-WEBHOOK', PAYPAL_ENV: 'sandbox' },
      publicOrigin: ORIGIN,
      fetcher: credit.fetcher,
    })

    // An ad sale delivered to the credit listener: it answers as it always has, and no ad table changes.
    const adsBefore = await snapshot(database, AD_TABLES)
    const crossed = await creditApp.request('/api/city-credit/paypal/webhook', postNotice(adSale))
    assert.equal(crossed.status, 503)
    assert.match((await crossed.json() as { error: string }).error, /PayPal webhook handling is temporarily unavailable|allowance terms are not ready/u)
    assert.deepEqual(await snapshot(database, AD_TABLES), adsBefore)

    // A credit notice delivered to the ad listener: refused by the signature, and no credit table changes.
    const creditBefore = await snapshot(database, CREDIT_TABLES)
    const capture = JSON.stringify({
      id: 'WH-CREDIT-CAPTURE', event_type: 'PAYMENT.CAPTURE.COMPLETED',
      resource: { id: '3C679366HH908993F', status: 'COMPLETED', final_capture: true, amount: { currency_code: 'USD', value: '3.00' },
        supplementary_data: { related_ids: { order_id: '5O190127TN364715T' } } },
    })
    paypal.signedFor = 'CREDIT-WEBHOOK'
    assert.equal((await app.request('/ads/paypal/webhook', postNotice(capture))).status, 401)
    // Even if PayPal routing crossed and it verified for ads, it is only kept as an ad notice.
    paypal.signedFor = ADS_ENV.ADS_PAYPAL_WEBHOOK_ID
    assert.deepEqual(await (await app.request('/ads/paypal/webhook', postNotice(capture))).json(), { received: true, outcome: 'recorded' })
    const creditRefund = refundNotice({ eventId: 'WH-CREDIT-REFUND', saleId: '3C679366HH908993F', total: '3.00', at: new Date() })
    assert.deepEqual(await (await app.request('/ads/paypal/webhook', postNotice(creditRefund))).json(), { received: true, outcome: 'held' })
    assert.equal((await (await app.request('/ads/paypal/webhook', postNotice(adSale))).json() as { outcome: string }).outcome, 'counted')
    assert.deepEqual(await snapshot(database, CREDIT_TABLES), creditBefore)
  } finally {
    await database.stop()
  }
})

const LIVE_HEADERS = Object.freeze({ ...AD_WEBHOOK_HEADERS, 'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/CERT-360caa42' })

async function subscriptionsOf(database: PaymentDatabase, versionId: number): Promise<string[]> {
  return (await database.pool.query('SELECT subscription_id FROM ad_subscriptions WHERE version_id = $1 ORDER BY created_at', [versionId])).rows
    .map(row => String(row.subscription_id))
}

const ageCheckouts = async (database: PaymentDatabase, versionId: number) =>
  await database.pool.query(`UPDATE ad_checkout_attempts SET created_at = created_at - interval '73 hours' WHERE version_id = $1`, [versionId])

test('PostgreSQL fix round 1: a failed plan is never offered, another plan is never linked, a refused retry keeps its id, and Accept says approved only when it is (B1 to B4)', { timeout: 240_000 }, async t => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    const creates = () => paypal.calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/billing/subscriptions'))

    await t.test('B1: a plan whose read-back failed is never offered to Accept', async () => {
      paypal.planReadPrice = { 'P-AD3000': '31.00' }
      const report = await setUpPlans(app)
      paypal.planReadPrice = {}
      assert.equal(report.ok, false)
      const ad = await invitation(database)
      const refused = await accept(app, ad.token)
      assert.equal(refused.status, 503)
      assert.match(refused.html, /Paying is not available yet/u)
      assert.equal(creates().length, 0, 'no checkout was started on that plan')
      assert.equal((await setUpPlans(app)).ok, true, 'a later right read-back offers it')
      assert.equal((await accept(app, ad.token)).status, 200)
    })

    await t.test('B2: a subscription PayPal reports on another plan is never linked, on create or after 72 hours', async () => {
      const ad = await invitation(database)
      paypal.createAnswerPlanId = 'P-OTHER'
      const created = await accept(app, ad.token)
      paypal.createAnswerPlanId = null
      assert.equal(created.status, 503)
      assert.equal(created.link, null)
      assert.deepEqual(await subscriptionsOf(database, ad.versionId), [])
      await ageCheckouts(database, ad.versionId)
      paypal.listed = [{ id: 'I-OTHERPLAN', status: 'ACTIVE', custom_id: String(ad.versionId), plan_id: 'P-OTHER' }]
      const later = await accept(app, ad.token)
      paypal.listed = []
      assert.equal(later.status, 200)
      assert.ok(later.link)
      assert.doesNotMatch(later.html, /already has your approval/u)
      assert.ok(!(await subscriptionsOf(database, ad.versionId)).includes('I-OTHERPLAN'))
    })

    await t.test('B3: a refusal after a lost answer keeps the request id, so PayPal makes one subscription', async () => {
      const ad = await invitation(database)
      const madeBefore = paypal.made.length
      const createsBefore = creates().length
      paypal.loseNextCreateAnswer = true
      assert.equal((await accept(app, ad.token)).status, 503)
      paypal.nextCreateStatus = 429
      assert.equal((await accept(app, ad.token)).status, 503)
      const third = await accept(app, ad.token)
      assert.equal(third.status, 200)
      assert.equal(paypal.made.length - madeBefore, 1, 'PayPal made one subscription')
      assert.equal(new Set(creates().slice(createsBefore).map(call => call.headers['paypal-request-id'])).size, 1)
      assert.equal((await subscriptionsOf(database, ad.versionId)).length, 1)
    })

    await t.test('B3: billing made with the other PayPal setup is not doubled after a switch', async () => {
      const ad = await invitation(database)
      assert.equal((await accept(app, ad.token)).status, 200)
      const liveApp = adApp(database, paypal, { ...ADS_ENV, ADS_PAYPAL_ENV: 'live' })
      assert.equal((await setUpPlans(liveApp)).ok, true)
      const liveCreatesBefore = creates().filter(call => call.url.startsWith('https://api-m.paypal.com/')).length
      const madeBefore = paypal.made.length
      const answer = await liveApp.request('/ads/accept', {
        method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `invitation=${ad.token}`,
      })
      assert.equal(answer.status, 409, await answer.clone().text())
      assert.match(await answer.text(), /PayPal setup the city no longer uses/u)
      assert.equal(creates().filter(call => call.url.startsWith('https://api-m.paypal.com/')).length, liveCreatesBefore, 'no live subscription was asked for')
      assert.equal(paypal.made.length, madeBefore)
      assert.equal(await count(database, `SELECT count(*) FROM ad_checkout_attempts WHERE version_id = $1 AND paypal_environment = 'live'`, [ad.versionId]), 0)
    })

    await t.test('B4: after 72 hours a never-approved subscription listed without its link is passed over, not called approved', async () => {
      const ad = await invitation(database)
      paypal.loseNextCreateAnswer = true
      assert.equal((await accept(app, ad.token)).status, 503)
      const unshown = String(paypal.made.at(-1)!.id)
      await ageCheckouts(database, ad.versionId)
      paypal.listed = [{ id: unshown, status: 'APPROVAL_PENDING', custom_id: String(ad.versionId), plan_id: 'P-AD3000' }]
      const answer = await accept(app, ad.token)
      paypal.listed = []
      assert.doesNotMatch(answer.html, /already has your approval/u)
      assert.equal(answer.status, 200)
      assert.ok(answer.link, 'a PayPal link the advertiser can approve')
      const saved = await subscriptionsOf(database, ad.versionId)
      assert.equal(saved.length, 1)
      assert.notEqual(saved[0], unshown)
      assert.ok(answer.link.includes(saved[0]!))
    })

    await t.test('B4: billing cancelled before any payment starts a new checkout instead of saying approved', async () => {
      const ad = await invitation(database)
      const first = await accept(app, ad.token)
      const [subscriptionId] = await subscriptionsOf(database, ad.versionId)
      const cancelled = await app.request('/ads/paypal/webhook', postNotice(subscriptionNotice({
        eventId: 'WH-B4-CANCEL', subscriptionId: subscriptionId!, eventType: 'BILLING.SUBSCRIPTION.CANCELLED', status: 'CANCELLED', at: new Date(),
      })))
      assert.equal(cancelled.status, 200, await cancelled.clone().text())
      const again = await accept(app, ad.token)
      assert.doesNotMatch(again.html, /already has your approval/u)
      assert.equal(again.status, 200)
      assert.ok(again.link && again.link !== first.link)
      assert.equal((await subscriptionsOf(database, ad.versionId)).length, 2)
      assert.deepEqual((await database.pool.query('SELECT state FROM ad_checkout_attempts WHERE version_id = $1 ORDER BY id', [ad.versionId])).rows.map(row => row.state), ['abandoned', 'created'])
    })
  } finally {
    await database.stop()
  }
})

test('PostgreSQL fix round 1: refunds stay in their PayPal setup and count once, the list shows what is owed and covered now, cancels are told as they are, and old notices change nothing (B5 to B10)', { timeout: 240_000 }, async t => {
  const database = await paymentDatabase()
  try {
    const paypal = fakeAdPayPal()
    const app = adApp(database, paypal)
    const liveApp = adApp(database, paypal, { ...ADS_ENV, ADS_PAYPAL_ENV: 'live' })
    await setUpPlans(app)
    await setUpPlans(liveApp)
    const post = (target: Hono, body: string, headers: Readonly<Record<string, string>> = AD_WEBHOOK_HEADERS) => target.request('/ads/paypal/webhook', postNotice(body, headers))
    const pay = async (subscriptionId: string, eventId: string, saleId: string, at: Date, target = app, headers: Readonly<Record<string, string>> = AD_WEBHOOK_HEADERS) =>
      await (await post(target, saleNotice({ eventId, saleId, subscriptionId, total: '30.00', at }), headers)).json() as Record<string, unknown>
    const refund = async (input: Parameters<typeof refundNotice>[0], target = app) => await (await post(target, refundNotice(input))).json() as Record<string, unknown>
    const endedAt = async (saleId: string) => (await database.pool.query('SELECT ended_at FROM ad_sales WHERE sale_id = $1', [saleId])).rows[0]?.ended_at as Date | null
    const paidAd = async () => {
      const ad = await invitation(database)
      assert.equal((await accept(app, ad.token)).status, 200)
      return Object.freeze({ ...ad, subscriptionId: await subscriptionOf(database, ad.versionId) })
    }
    const hour = 3_600_000

    await t.test('B5: a practice refund held before its sale id never ends a live month', async () => {
      const ad = await invitation(database)
      const accepted = await liveApp.request('/ads/accept', {
        method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `invitation=${ad.token}`,
      })
      assert.equal(accepted.status, 200)
      const liveSubscription = await subscriptionOf(database, ad.versionId)
      assert.deepEqual(await refund({ eventId: 'WH-B5-PRACTICE-REFUND', saleId: 'SALE-B5', total: '30.00', at: new Date() }), { received: true, outcome: 'held' })
      assert.equal((await pay(liveSubscription, 'WH-B5-LIVE-SALE', 'SALE-B5', new Date(), liveApp, LIVE_HEADERS)).outcome, 'counted')
      assert.equal(await endedAt('SALE-B5'), null, 'the live month still runs')
      assert.equal(await count(database, `SELECT count(*) FROM ad_money_events WHERE event_id = 'WH-B5-PRACTICE-REFUND' AND held`), 1)
    })

    await t.test('B6: refunds count once each, only when completed, and end the month when the total was reached', async () => {
      const ad = await paidAd()
      const t0 = new Date(Date.now() - hour)
      assert.equal((await pay(ad.subscriptionId, 'WH-B6-SALE-1', 'SALE-B6-1', t0)).outcome, 'counted')
      const second = new Date(t0.getTime() + 2 * hour)
      await refund({ eventId: 'WH-B6-R2', saleId: 'SALE-B6-1', refundId: 'R-B6-2', total: '-15.5', at: second })
      await refund({ eventId: 'WH-B6-R1', saleId: 'SALE-B6-1', refundId: 'R-B6-1', total: '14.50', at: new Date(t0.getTime() + hour) })
      assert.equal((await endedAt('SALE-B6-1'))?.toISOString(), second.toISOString(), 'the month ends when the full price was returned')

      const t1 = new Date(Date.now() - hour / 2)
      assert.equal((await pay(ad.subscriptionId, 'WH-B6-SALE-2', 'SALE-B6-2', t1)).outcome, 'counted')
      await refund({ eventId: 'WH-B6-SAME-A', saleId: 'SALE-B6-2', refundId: 'R-B6-SAME', total: '15.00', at: new Date() })
      await refund({ eventId: 'WH-B6-SAME-B', saleId: 'SALE-B6-2', refundId: 'R-B6-SAME', total: '15.00', at: new Date() })
      assert.equal(await endedAt('SALE-B6-2'), null, 'one refund told twice returns half')
      await refund({ eventId: 'WH-B6-PENDING', saleId: 'SALE-B6-2', refundId: 'R-B6-PENDING', total: '30.00', at: new Date(), state: 'pending' })
      assert.equal(await endedAt('SALE-B6-2'), null, 'a refund PayPal has not completed returns nothing yet')
    })

    await t.test('B7: a payment already refunded in full is no longer Refund due', async () => {
      const ad = await paidAd()
      assert.equal(await withdrawAdVersion(database.query, ad.versionId), 'done')
      const at = new Date()
      assert.deepEqual(await refund({ eventId: 'WH-B7-REFUND', saleId: 'SALE-B7', total: '30.00', at: new Date(at.getTime() + 1_000) }), { received: true, outcome: 'held' })
      assert.equal((await pay(ad.subscriptionId, 'WH-B7-SALE', 'SALE-B7', at)).outcome, 'refund_due')
      assert.ok(!(await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'needs_you')).some(listed => listed.version_id === ad.versionId), 'nothing is owed')
      const ended = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'ended')).find(listed => listed.version_id === ad.versionId)
      assert.equal(ended?.state, 'withdrawn')
      assert.equal(ended?.refund_due, false)
      const checkoutId = String((await database.pool.query('SELECT paypal_request_id FROM ad_checkout_attempts WHERE version_id = $1', [ad.versionId])).rows[0].paypal_request_id).slice('ad-checkout-'.length)
      assert.match(await (await app.request(`/ads/checkout?id=${checkoutId}`)).text(), /It was refunded in full\./u)
    })

    await t.test('B8: Showing needs a paid month that covers now', async () => {
      const ad = await paidAd()
      const start = new Date(Date.now() - hour)
      assert.equal((await pay(ad.subscriptionId, 'WH-B8-SALE-1', 'SALE-B8-1', start)).outcome, 'counted')
      assert.equal((await pay(ad.subscriptionId, 'WH-B8-SALE-2', 'SALE-B8-2', new Date(start.getTime() + 60_000))).outcome, 'counted')
      assert.ok((await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'showing')).some(listed => listed.version_id === ad.versionId))
      await refund({ eventId: 'WH-B8-REFUND', saleId: 'SALE-B8-1', total: '30.00', at: new Date(Date.now() - 60_000) })
      assert.ok(!(await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'showing')).some(listed => listed.version_id === ad.versionId), 'no paid month covers now')
      const waiting = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'waiting')).find(listed => listed.version_id === ad.versionId)
      assert.equal(waiting?.state, 'paid month not started')
    })

    await t.test('B9: a failed or unrecorded cancel is never told as done', async () => {
      const ad = await paidAd()
      const deadline = (await database.pool.query('SELECT deadline FROM ad_invitations WHERE version_id = $1', [ad.versionId])).rows[0].deadline as Date
      paypal.cancelFails = true
      assert.deepEqual(await pay(ad.subscriptionId, 'WH-B9-LATE', 'SALE-B9', new Date(deadline.getTime() + 60_000)),
        { received: true, outcome: 'refund_due', billing_cancelled: false })
      paypal.cancelFails = false
      const checkoutId = String((await database.pool.query('SELECT paypal_request_id FROM ad_checkout_attempts WHERE version_id = $1', [ad.versionId])).rows[0].paypal_request_id).slice('ad-checkout-'.length)
      const page = await (await app.request(`/ads/checkout?id=${checkoutId}`)).text()
      assert.doesNotMatch(page, /The city cancelled the billing/u)
      assert.match(page, /cancel the billing in PayPal/u)

      // PayPal cancelled the billing, but saving that answer failed: the sale stays, and the list says check PayPal.
      const other = await paidAd()
      const otherDeadline = (await database.pool.query('SELECT deadline FROM ad_invitations WHERE version_id = $1', [other.versionId])).rows[0].deadline as Date
      const failingQuery: AdQuery = async (text, params) => {
        if (text.includes('/* ads:cancel-mark */')) throw new Error('the database went away')
        return await database.query(text, params)
      }
      const failing = new Hono()
      mountAdRoutes(failing, {
        publicOrigin: ORIGIN, environment: ADS_ENV, query: failingQuery, transaction: database.transaction,
        authenticate: async () => null, addressHash: () => 'a'.repeat(64), addressHashReady: () => true, fetcher: paypal.fetcher,
      })
      const answer = await post(failing, saleNotice({ eventId: 'WH-B9-UNSAVED', saleId: 'SALE-B9-UNSAVED', subscriptionId: other.subscriptionId, total: '30.00', at: new Date(otherDeadline.getTime() + 60_000) }))
      assert.equal(answer.status, 200, await answer.clone().text())
      assert.deepEqual(await answer.json(), { received: true, outcome: 'refund_due', billing_cancelled: true })
      const listed = (await readAdList({ query: database.query, transaction: database.transaction, environment: 'sandbox' }, 'needs_you')).find(ad => ad.version_id === other.versionId)
      assert.match(listed?.billing ?? '', /has not confirmed it cancelled this: check PayPal/u)
    })

    await t.test('B10: a repeated or older subscription notice never undoes a newer one', async () => {
      const ad = await paidAd()
      const state = async () => String((await database.pool.query('SELECT state FROM ad_subscriptions WHERE subscription_id = $1', [ad.subscriptionId])).rows[0].state)
      const at = Date.now()
      const activated = subscriptionNotice({ eventId: 'WH-B10-A', subscriptionId: ad.subscriptionId, eventType: 'BILLING.SUBSCRIPTION.ACTIVATED', status: 'ACTIVE', at: new Date(at) })
      assert.equal((await post(app, activated)).status, 200)
      assert.equal((await post(app, subscriptionNotice({ eventId: 'WH-B10-B', subscriptionId: ad.subscriptionId, eventType: 'BILLING.SUBSCRIPTION.SUSPENDED', status: 'SUSPENDED', at: new Date(at + 1_000) }))).status, 200)
      assert.equal(await state(), 'suspended')
      assert.deepEqual(await (await post(app, activated)).json(), { received: true, outcome: 'repeat' })
      assert.equal(await state(), 'suspended', 'the exact repeat changed nothing')
      await post(app, subscriptionNotice({ eventId: 'WH-B10-OLD', subscriptionId: ad.subscriptionId, eventType: 'BILLING.SUBSCRIPTION.ACTIVATED', status: 'ACTIVE', at: new Date(at - 1_000) }))
      assert.equal(await state(), 'suspended', 'an older notice changed nothing')
      assert.equal(await count(database, `SELECT count(*) FROM ad_money_events WHERE kind = 'subscription' AND resource_id = $1`, [ad.subscriptionId]), 3)
    })
  } finally {
    await database.stop()
  }
})
