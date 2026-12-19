import assert from 'node:assert/strict'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import sharp from 'sharp'
import { mountAdRoutes } from '../../src/ad-routes.ts'
import { approveAdRequest, saveAdRequest, type AdSpot } from '../../src/ad-requests.ts'
import { AD_WEBHOOK_HEADERS, ADS_ENV, fakeAdPayPal, postNotice, refundNotice, saleNotice } from '../helpers/ad-paypal-fake.ts'
import {
  ORIGIN,
  founderPost,
  moneyApp,
  moneyDatabase,
  setUpPlans,
  subscriptionOf,
  type MoneyDatabase,
} from '../helpers/ad-money-postgres.ts'

// Decision 227 on real PostgreSQL: the window's pick, picture and click read the one showing
// rule, so only an approved ad paid with real money (PayPal live) for a month covering now
// shows, and a take-down stops the next pick, picture and click, also while picks race it.

const LIVE_ENV = Object.freeze({ ...ADS_ENV, ADS_PAYPAL_ENV: 'live', ADS_OPEN: 'on' })
const SANDBOX_ENV = Object.freeze({ ...ADS_ENV, ADS_OPEN: 'on' })
const LIVE_HEADERS = Object.freeze({ ...AD_WEBHOOK_HEADERS, 'paypal-cert-url': 'https://api.paypal.com/v1/notifications/certs/CERT-360caa42' })
const PRICE: Readonly<Record<string, string>> = Object.freeze({ window_top: '30.00', talk: '5.00', place_pages: '15.00' })
const PICTURE = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()

type Ad = Readonly<{ versionId: number; token: string }>
let made = 0

async function invited(database: MoneyDatabase, spot: AdSpot, line?: (n: number) => string): Promise<Ad> {
  made += 1
  const saved = await saveAdRequest(database.transaction, Object.freeze({
    spot, picture: PICTURE, pictureType: 'image/png',
    link: `https://advertiser${made}.example/page`, line: line ? line(made) : `Advertiser ${made}`, email: `ads${made}@advertiser.example`,
  }), 'test')
  if (saved.outcome !== 'saved') throw new Error('the request was not saved')
  const approval = await approveAdRequest(database.query, saved.requestId)
  if (approval.outcome !== 'approved') throw new Error('the request was not approved')
  return Object.freeze({ versionId: approval.versionId, token: approval.token })
}

async function paid(
  database: MoneyDatabase, app: Hono, spot: AdSpot, headers: Readonly<Record<string, string>> = LIVE_HEADERS, line?: (n: number) => string,
): Promise<Ad & { saleId: string }> {
  const ad = await invited(database, spot, line)
  const accepted = await app.request('/ads/accept', {
    method: 'POST', headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' }, body: `invitation=${ad.token}`,
  })
  assert.equal(accepted.status, 200, await accepted.clone().text())
  const subscriptionId = await subscriptionOf(database, ad.versionId)
  const saleId = `SHOW-SALE-${made}`
  const answer = await app.request('/ads/paypal/webhook', postNotice(saleNotice({
    eventId: `WH-${saleId}`, saleId, subscriptionId, total: PRICE[spot]!, at: new Date(Date.now() - 60_000),
  }), headers))
  assert.equal((await answer.json() as { outcome: string }).outcome, 'counted')
  return Object.freeze({ ...ad, saleId })
}

async function pick(app: Hono, spot: AdSpot): Promise<number | null> {
  const response = await app.request(`/ad/pick?spot=${spot}`)
  assert.equal(response.status, 200)
  const body = await response.json() as { ad: { version: number } | null }
  return body.ad?.version ?? null
}

const shows = async (app: Hono, versionId: number) => {
  const picture = (await app.request(`/ad/${versionId}.png`)).status
  const click = (await app.request(`/ad/${versionId}/go`)).status
  assert.ok((picture === 200) === (click === 302), `picture ${picture} and click ${click} agree`)
  return picture === 200
}

test('PostgreSQL K5: only an approved ad paid with real money for a month covering now is picked, pictured or clicked; practice never', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    let turn = 0
    const live = moneyApp(database, paypal, LIVE_ENV)
    const practice = moneyApp(database, paypal, SANDBOX_ENV)
    await setUpPlans(live)
    await setUpPlans(practice)
    // The live app's pick, with a draw that walks through the list in turn.
    const walking = new Hono()
    mountAdRoutes(walking, {
      publicOrigin: ORIGIN, environment: LIVE_ENV, query: database.query, transaction: database.transaction,
      authenticate: async () => null, addressHash: () => 'a'.repeat(64), addressHashReady: () => true,
      fetcher: paypal.fetcher, pickIndex: count => turn++ % count,
    })

    const first = await paid(database, live, 'talk')
    const second = await paid(database, live, 'talk')
    const practiceAd = await paid(database, practice, 'talk', AD_WEBHOOK_HEADERS)
    const unpaid = await invited(database, 'talk')
    const ended = await paid(database, live, 'talk')
    await database.pool.query(`UPDATE ad_sales SET covered_from = clock_timestamp() - interval '40 days', covered_to = clock_timestamp() - interval '10 days' WHERE sale_id = $1`, [ended.saleId])
    const notYet = await paid(database, live, 'talk')
    await database.pool.query(`UPDATE ad_sales SET covered_from = clock_timestamp() + interval '2 days', covered_to = clock_timestamp() + interval '32 days' WHERE sale_id = $1`, [notYet.saleId])
    const refunded = await paid(database, live, 'talk')
    const refund = await live.request('/ads/paypal/webhook', postNotice(refundNotice({
      eventId: `WH-REFUND-${refunded.saleId}`, saleId: refunded.saleId, total: '5.00', at: new Date(Date.now() - 30_000),
    }), LIVE_HEADERS))
    assert.equal(refund.status, 200)
    const otherSpot = await paid(database, live, 'place_pages')

    const picked = new Set<number>()
    for (let index = 0; index < 24; index += 1) {
      const version = await pick(walking, 'talk')
      assert.ok(version !== null)
      picked.add(version)
    }
    assert.deepEqual([...picked].sort((one, other) => one - other), [first.versionId, second.versionId], 'both live ads, and only they')
    assert.equal(await pick(walking, 'place_pages'), otherSpot.versionId)
    assert.equal(await pick(walking, 'archive'), null, 'an empty spot')

    assert.equal(await shows(live, first.versionId), true)
    assert.equal(await shows(live, second.versionId), true)
    for (const ad of [practiceAd, unpaid, ended, notYet, refunded]) assert.equal(await shows(live, ad.versionId), false, `version ${ad.versionId}`)
    const picture = await live.request(`/ad/${first.versionId}.png`)
    assert.equal(picture.headers.get('content-type'), 'image/png')
    const kept = (await database.pool.query('SELECT picture FROM ad_versions WHERE id = $1', [first.versionId])).rows[0].picture as Buffer
    assert.deepEqual(Buffer.from(await picture.arrayBuffer()), Buffer.from(kept), 'the rebuilt copy the city kept')
    const click = await live.request(`/ad/${first.versionId}/go`)
    assert.equal(click.headers.get('location'), (await database.pool.query('SELECT link FROM ad_versions WHERE id = $1', [first.versionId])).rows[0].link)

    // With the PayPal practice keys on, nothing shows at all, not even the practice ad.
    assert.equal(await pick(practice, 'talk'), null)
    for (const ad of [first, practiceAd]) assert.equal(await shows(practice, ad.versionId), false)
    // With the shop closed, nothing answers at all.
    const closed = moneyApp(database, paypal, { ...ADS_ENV, ADS_PAYPAL_ENV: 'live' })
    for (const path of ['/ad/pick?spot=talk', `/ad/${first.versionId}.png`, `/ad/${first.versionId}/go`]) {
      assert.equal((await closed.request(path)).status, 404, path)
    }
  } finally {
    await database.stop()
  }
})

test('PostgreSQL K6: a take-down stops the next pick, picture and click, and picks racing it never answer it once it is done', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const paypal = fakeAdPayPal()
    const live = moneyApp(database, paypal, LIVE_ENV)
    await setUpPlans(live)
    for (let round = 0; round < 5; round += 1) {
      const ad = await paid(database, live, 'window_top')
      assert.equal(await pick(live, 'window_top'), ad.versionId)
      assert.equal(await shows(live, ad.versionId), true)
      let down = false
      const takeDown = founderPost(live, `/api/founder/ads/versions/${ad.versionId}/take-down`).then(result => {
        down = true
        return result
      })
      // Picks keep starting, 2 ms apart, before, during and after the take-down.
      const answers: Promise<Readonly<{ startedAfterDown: boolean; version: number | null }>>[] = []
      for (let index = 0; index < 60 && !(down && index > 40); index += 1) {
        const startedAfterDown = down
        answers.push(Promise.resolve(live.request('/ad/pick?spot=window_top')).then(async response => {
          assert.equal(response.status, 200, 'never a 500 while a take-down runs')
          const version = (await response.json() as { ad: { version: number } | null }).ad?.version ?? null
          return Object.freeze({ startedAfterDown, version })
        }))
        await delay(2)
      }
      const result = await takeDown
      for (let index = 0; index < 5; index += 1) answers.push(Promise.resolve(live.request('/ad/pick?spot=window_top')).then(async response => Object.freeze({
        startedAfterDown: true, version: (await response.json() as { ad: { version: number } | null }).ad?.version ?? null,
      })))
      const settled = await Promise.all(answers)
      assert.equal(result.status, 200, JSON.stringify(result.body))
      for (const answer of settled) if (answer.startedAfterDown) assert.equal(answer.version, null, 'a pick that started after the take-down never answers it')
      assert.ok(settled.some(answer => answer.startedAfterDown))
      assert.equal(await pick(live, 'window_top'), null, 'the next pick')
      assert.equal((await live.request(`/ad/${ad.versionId}.png`)).status, 404, 'the next picture')
      assert.equal((await live.request(`/ad/${ad.versionId}.png`, { method: 'HEAD' })).status, 404, 'the next recheck')
      assert.equal((await live.request(`/ad/${ad.versionId}/go`)).status, 404, 'the next click')
    }
  } finally {
    await database.stop()
  }
})

test('PostgreSQL K5 and K6: a paid ad whose line repeats its link or email is picked with an empty line, never as written', { timeout: 300_000 }, async () => {
  const database = await moneyDatabase()
  try {
    const live = moneyApp(database, fakeAdPayPal(), LIVE_ENV)
    await setUpPlans(live)
    // Saved straight to the store, as an older request approved before the Advertise page refused such lines.
    const repeats = await paid(database, live, 'talk', LIVE_HEADERS, n => `Order https://advertiser${n}.example/page ads${n}@advertiser.example`)
    const body = await (await live.request('/ad/pick?spot=talk')).json()
    assert.deepEqual(body, { ad: { version: repeats.versionId, line: '' } })
    const ordinary = await paid(database, live, 'place_pages', LIVE_HEADERS, () => 'Fresh bread every morning')
    assert.deepEqual(await (await live.request('/ad/pick?spot=place_pages')).json(), { ad: { version: ordinary.versionId, line: 'Fresh bread every morning' } })
  } finally {
    await database.stop()
  }
})
