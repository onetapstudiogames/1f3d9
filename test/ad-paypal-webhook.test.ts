import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Resident } from '../src/core.ts'
import { mountAdRoutes } from '../src/ad-routes.ts'
import type { AdQuery } from '../src/ad-requests.ts'
import { AD_WEBHOOK_REFUSALS } from '../src/ad-paypal-webhook.ts'
import { ADS_ENV, AD_WEBHOOK_HEADERS, fakeAdPayPal, postNotice, saleNotice, type FakeAdPayPal } from './helpers/ad-paypal-fake.ts'
import { MemoryPayPalDatabase, configuredApp } from './helpers/paypal-credit-route-fixtures/route-harness.ts'

// Decision 225, I4 and I5: the ads' own PayPal listener at /ads/paypal/webhook.

type Listener = Readonly<{ app: Hono; sql: string[]; paypal: FakeAdPayPal }>

function listener(environment: Record<string, string | undefined> = ADS_ENV, failQueries = false): Listener {
  const sql: string[] = []
  const query: AdQuery = async text => {
    sql.push(text)
    if (failQueries) throw new Error('the database is down')
    return []
  }
  const paypal = fakeAdPayPal()
  const app = new Hono()
  mountAdRoutes(app, {
    publicOrigin: 'https://1f3d9.com',
    environment,
    query,
    transaction: async work => await work(query),
    authenticate: async (_c: Context) => null as Resident | null,
    addressHash: () => 'a'.repeat(64),
    addressHashReady: () => true,
    fetcher: paypal.fetcher,
  })
  return { app, sql, paypal }
}

const SALE = saleNotice({ eventId: 'WH-1', saleId: 'SALE-1', subscriptionId: 'I-AD0000000001', total: '30.00', at: new Date('2027-01-31T10:00:00Z') })

test('a signed ad sale must have an unsigned, exact dollar amount before any database work', async () => {
  for (const total of ['-30.0', '-30.00', '+30', '30.001', '3e1', '30.', ' 30', '30\n', '10000000', 30, null]) {
    const { app, sql } = listener()
    const event = JSON.parse(SALE)
    const resource = { ...event.resource, amount: { ...event.resource.amount, total } }
    const response = await app.request('/ads/paypal/webhook', postNotice(JSON.stringify({ ...event, resource })))
    assert.equal(response.status, 400, JSON.stringify(total))
    assert.deepEqual(sql, [])
  }
})

function chunked(text: string): RequestInit {
  const bytes = new TextEncoder().encode(text)
  return {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: new ReadableStream({ start(controller) { controller.enqueue(bytes); controller.close() } }),
    duplex: 'half',
  } as RequestInit
}

test('an unsigned notice is refused 401 with or without Content-Length, set up or not, and nothing is read (I5)', async () => {
  for (const environment of [ADS_ENV, {}, { PAYPAL_CLIENT_ID: 'credit', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_ENV: 'live' }]) {
    const { app, sql, paypal } = listener(environment)
    for (const init of [postNotice(SALE, { 'content-type': 'application/json' }), chunked(SALE), chunked('x'.repeat(2_000_000)), { method: 'POST' }]) {
      const response = await app.request('/ads/paypal/webhook', init)
      assert.equal(response.status, 401)
      assert.deepEqual(await response.json(), { error: AD_WEBHOOK_REFUSALS.unsigned })
      assert.equal(response.headers.get('cache-control'), 'no-store')
    }
    assert.deepEqual(sql, [])
    assert.deepEqual(paypal.calls, [])
  }
})

test('a signed-looking notice answers 503 until the ads keys are set, and nothing is read (I5)', async () => {
  const { app, sql, paypal } = listener({ ADS_OPEN: undefined })
  const response = await app.request('/ads/paypal/webhook', postNotice(SALE))
  assert.equal(response.status, 503)
  assert.deepEqual(await response.json(), { error: AD_WEBHOOK_REFUSALS.notSetUp })
  // B13: the same 503 for a signed-looking body over the limit, with or without a Content-Length.
  const tooBig = `{"id":"${'x'.repeat(1_048_577)}"}`
  for (const init of [postNotice(tooBig), { ...chunked(tooBig), headers: AD_WEBHOOK_HEADERS }]) {
    const big = await app.request('/ads/paypal/webhook', init)
    assert.equal(big.status, 503)
    assert.deepEqual(await big.json(), { error: AD_WEBHOOK_REFUSALS.notSetUp })
  }
  assert.deepEqual(sql, [])
  assert.deepEqual(paypal.calls, [])
})

test('the listener bounds the body, checks the signature before reading the notice, and never answers 500 (I5)', async () => {
  // Oversized, with and without a Content-Length; and a body that is not one JSON object.
  const big = `{"id":"${'x'.repeat(1_100_000)}"}`
  for (const init of [postNotice(big), { ...chunked(big), headers: AD_WEBHOOK_HEADERS }, postNotice('[1]'), postNotice('{')]) {
    const { app, sql, paypal } = listener()
    const response = await app.request('/ads/paypal/webhook', init)
    assert.equal(response.status, 400, await response.clone().text())
    assert.deepEqual(sql, [])
    assert.ok(!paypal.calls.some(call => call.url.includes('verify-webhook-signature')))
  }
  const declaredTooBig = listener()
  assert.equal((await declaredTooBig.app.request('/ads/paypal/webhook', {
    method: 'POST', headers: { ...AD_WEBHOOK_HEADERS, 'content-length': '2000000' }, body: SALE,
  })).status, 400)

  // PayPal says FAILURE, or a header is malformed: 401 and the notice is never read.
  const failing = listener()
  failing.paypal.signedFor = 'CREDIT-WEBHOOK'
  assert.equal((await failing.app.request('/ads/paypal/webhook', postNotice(SALE))).status, 401)
  assert.equal((await failing.app.request('/ads/paypal/webhook', postNotice(SALE, { ...AD_WEBHOOK_HEADERS, 'paypal-cert-url': 'https://evil.example/cert' }))).status, 401)
  assert.deepEqual(failing.sql, [])

  // PayPal's verification is down, or the database is: 503 so PayPal sends it again.
  const down = listener()
  down.paypal.verificationDown = true
  assert.equal((await down.app.request('/ads/paypal/webhook', postNotice(SALE))).status, 503)
  assert.deepEqual(down.sql, [])
  const broken = listener(ADS_ENV, true)
  const unavailable = await broken.app.request('/ads/paypal/webhook', postNotice(SALE))
  assert.equal(unavailable.status, 503)
  assert.deepEqual(await unavailable.json(), { error: AD_WEBHOOK_REFUSALS.unavailable })

  // A verified notice missing what decides anything is refused, not guessed at.
  const partial = listener()
  const noSubscription = JSON.stringify({ id: 'WH-2', event_type: 'PAYMENT.SALE.COMPLETED', resource: { id: 'S', state: 'completed', amount: { total: '30.00', currency: 'USD' }, create_time: '2027-01-01T00:00:00Z' } })
  const refused = await partial.app.request('/ads/paypal/webhook', postNotice(noSubscription))
  assert.equal(refused.status, 400)
  assert.deepEqual(await refused.json(), { error: 'This PayPal notice has no usable subscription id. Nothing was changed.' })
  assert.deepEqual(partial.sql, [])
})

test('a fee-credit notice at the ad listener touches no fee-credit table, and an ad notice at the credit listener is answered as before (I4)', async () => {
  const capture = JSON.stringify({
    id: 'WH-CREDIT', event_type: 'PAYMENT.CAPTURE.COMPLETED',
    resource: { id: '3C679366HH908993F', status: 'COMPLETED', final_capture: true, amount: { currency_code: 'USD', value: '3.00' },
      supplementary_data: { related_ids: { order_id: '5O190127TN364715T' } } },
  })
  // Signed for the credit app: refused by the ads webhook id before anything is read.
  const refusedHere = listener()
  refusedHere.paypal.signedFor = 'sandbox-webhook-id'
  assert.equal((await refusedHere.app.request('/ads/paypal/webhook', postNotice(capture))).status, 401)
  assert.deepEqual(refusedHere.sql, [])
  // Even verified for ads (crossed routing), it is kept only as an ad notice.
  const crossed = listener()
  assert.deepEqual(await (await crossed.app.request('/ads/paypal/webhook', postNotice(capture))).json(), { received: true, outcome: 'recorded' })
  assert.ok(crossed.sql.length > 0)
  for (const text of crossed.sql) {
    assert.doesNotMatch(text, /paypal_credit_|city_credit_|play_credit_/u)
    assert.match(text, /ad_money_events/u)
  }

  // The credit listener with an ad sale: the same 503 it gives any unknown allowance sale, and no ad table.
  const { app, database } = configuredApp(new MemoryPayPalDatabase())
  const response = await app.request('/api/city-credit/paypal/webhook', postNotice(SALE))
  assert.equal(response.status, 503)
  const body = await response.json() as Record<string, unknown>
  assert.equal(body.error, 'PayPal allowance terms are not ready; PayPal should retry this event. PayPal should retry this exact event.')
  assert.ok(database.calls.length > 0)
  for (const call of database.calls) assert.doesNotMatch(call.text, /\bad_[a-z_]+\b/u)
})
