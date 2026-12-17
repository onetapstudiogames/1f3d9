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
    const again = await setUpPlans(app)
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
    assert.deepEqual((await readAdList(database.query, 'waiting')).map(ad => ad.version_id).sort(),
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
    const counted = await notice('WH-SALE-1', 'SALE-1', t0, { custom: String(ad.versionId) })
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
    const listed = (await readAdList(database.query, 'showing'))[0]
    assert.equal(listed?.paid_through, sales[1].covered_to.toISOString())
    assert.equal(listed?.refund_due, false)
    assert.equal(listed?.state, 'paid')

    // Nothing that fails the full match changes anything in any ad table.
    const before = await snapshot(database, AD_TABLES)
    const t2 = new Date(t0.getTime() + 2_000)
    const refusals: Array<readonly [string, Response | Promise<Response>, number]> = [
      ['wrong amount', notice('WH-X1', 'SALE-X1', t2, { total: '5.00' }), 400],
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
    const needsYou = (await readAdList(database.query, 'needs_you')).find(ad => ad.version_id === late.versionId)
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
    const failed = (await readAdList(database.query, 'needs_you')).find(ad => ad.version_id === takenDown.versionId)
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

    // A version whose checkout reached PayPal is never deleted with never-paid data.
    await database.pool.query(`UPDATE ad_invitations SET created_at = created_at - interval '60 days', deadline = deadline - interval '60 days'`)
    await readAdList(database.query, 'ended')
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
