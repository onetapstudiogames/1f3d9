import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import { AD_CHECKOUT_WORDS, ADVERTISE_RULES } from '../src/advertise-page.ts'
import { adDisputeState, adPayPalConfig, stopAdBilling } from '../src/ad-paypal.ts'
import { mountAdRoutes } from '../src/ad-routes.ts'
import { AD_PAID_KEEP_DAYS } from '../src/ad-requests.ts'
import type { Resident } from '../src/core.ts'
import { PRIVACY_TEXT, TERMS_TEXT } from '../src/legal.ts'
import { ADS_ENV, fakeAdPayPal } from './helpers/ad-paypal-fake.ts'

// Decision 226 without a database: the dispute rule, the cancel rule, the return page's words,
// the written rules, who may press the owner's buttons, and that nothing runs on a schedule.

test('a dispute is lost only when decided for the buyer, won when decided for the seller or ended, otherwise open (J4)', () => {
  const cases: ReadonlyArray<readonly [string, string | null, string]> = [
    ['OPEN', null, 'open'],
    ['WAITING_FOR_SELLER_RESPONSE', null, 'open'],
    ['UNDER_REVIEW', null, 'open'],
    ['RESOLVED', 'RESOLVED_BUYER_FAVOUR', 'lost'],
    ['RESOLVED', 'ACCEPTED', 'lost'],
    ['RESOLVED', 'RESOLVED_SELLER_FAVOUR', 'won'],
    ['RESOLVED', 'CANCELED_BY_BUYER', 'won'],
    ['RESOLVED', 'DENIED', 'won'],
    ['RESOLVED', 'RESOLVED_WITH_PAYOUT', 'won'],
    // A resolution the city does not know stays under Needs you for the owner to read.
    ['RESOLVED', 'NONE', 'open'],
    ['RESOLVED', null, 'open'],
    ['OPEN', 'RESOLVED_BUYER_FAVOUR', 'open'],
  ]
  for (const [status, outcome, state] of cases) assert.equal(adDisputeState(status, outcome), state, `${status} ${outcome}`)
})

test('billing is cancelled only when PayPal says it is ACTIVE or SUSPENDED (J1)', async () => {
  const config = adPayPalConfig(ADS_ENV)!
  const expected: Readonly<Record<string, string>> = {
    ACTIVE: 'cancelled', SUSPENDED: 'cancelled', CANCELLED: 'ended_cancelled', EXPIRED: 'ended_expired',
    APPROVAL_PENDING: 'not_yet', APPROVED: 'not_yet',
  }
  for (const [status, outcome] of Object.entries(expected)) {
    const paypal = fakeAdPayPal()
    paypal.subscriptionStatus['I-AD1'] = status
    assert.equal(await stopAdBilling(config, { subscriptionId: 'I-AD1', reason: 'Taken down.' }, paypal.fetcher), outcome, status)
    const cancels = paypal.calls.filter(call => call.url.endsWith('/v1/billing/subscriptions/I-AD1/cancel'))
    assert.equal(cancels.length, outcome === 'cancelled' ? 1 : 0, status)
    if (cancels[0]) assert.deepEqual(JSON.parse(cancels[0].body), { reason: 'Taken down.' })
  }
  // PayPal out of reach: the cancel is not told as done.
  const down = fakeAdPayPal()
  down.unreachable = true
  await assert.rejects(stopAdBilling(config, { subscriptionId: 'I-AD1', reason: 'Taken down.' }, down.fetcher))
})

test('the return page gives a withdrawal, a take-down, a late payment and a Refund due by hand their own words (carry-over a)', () => {
  const words = AD_CHECKOUT_WORDS
  for (const key of ['withdrawn_due', 'withdrawn_due_billing', 'withdrawn_refunded'] as const) {
    assert.match(words[key], /the builder withdrew the invitation/u, key)
  }
  for (const key of ['taken_down_due', 'taken_down_due_billing', 'taken_down_refunded'] as const) {
    assert.match(words[key], /The builder took this ad down/u, key)
  }
  for (const key of ['late_due', 'late_due_billing', 'late_refunded'] as const) assert.match(words[key], /the invitation ran out/u, key)
  for (const key of ['owner_due', 'owner_refunded'] as const) assert.match(words[key], /a paid month of this ad/iu, key)
  for (const [key, text] of Object.entries(words)) {
    assert.doesNotMatch(text, /invitation closed/u, `${key} no longer calls every case "closed"`)
    assert.doesNotMatch(text, /[\u2013\u2014\u2018\u2019\u201C\u201D]/u, key)
  }
  assert.equal(new Set(Object.values(words)).size, Object.keys(words).length, 'every state has its own words')
  for (const key of ['late_due', 'withdrawn_due', 'taken_down_due'] as const) assert.match(words[key], /The city cancelled the billing/u)
  for (const key of ['late_due_billing', 'withdrawn_due_billing', 'taken_down_due_billing'] as const) {
    assert.match(words[key], /cancel the billing in PayPal/u)
    assert.doesNotMatch(words[key], /The city cancelled/u)
  }
})

test('Privacy and the Advertise page say the 180-day rule the code keeps, and name every field a notice keeps (J6)', () => {
  const flat = (text: string) => text.replace(/\s+/gu, ' ')
  assert.equal(AD_PAID_KEEP_DAYS, 180)
  const privacy = flat(PRIVACY_TEXT)
  for (const words of [
    'for each change PayPal reports to a subscription, its PayPal event id, type, time and subscription id',
    'For each refund or reversal, it keeps its PayPal event id, event type and refund id',
    'Every one of these records also keeps whether it was made with PayPal practice or live.',
    'for each dispute, its PayPal dispute id, the payment it names, its state, PayPal\'s outcome and PayPal\'s last update time',
    'once 180 days have passed since its last payment (or since its invitation ended, if nothing was paid), no refund is due, no dispute is open, and its PayPal billing is not active or suspended.',
    'A PayPal notice the city could not match to an ad is deleted 180 days after it arrived; a dispute about a payment the city does not know is kept while it is open',
  ]) assert.ok(privacy.includes(words), words)
  assert.doesNotMatch(privacy, /they are kept to prove each payment and settle refunds and disputes/u)
  const rule = ADVERTISE_RULES.find(item => item.startsWith('<b>Privacy.</b>')) ?? ''
  assert.ok(rule.includes(`deleted ${AD_PAID_KEEP_DAYS} days after your last payment (or after the invitation ended or was withdrawn, if you never paid), and kept longer while a refund or dispute is open or the billing still runs.`))
  // Review fix B14: a failed-payment notice keeps its time (ad_money_events.occurred_at), and Privacy says so.
  assert.ok(privacy.includes('such as a failed payment, its event id and type, the time PayPal gives for it when it gives one, and the subscription or dispute id it names.'))
  const terms = flat(TERMS_TEXT)
  assert.ok(terms.includes("A full refund, a reversal, or a PayPal dispute decided for the buyer ends that payment's month at once; a partial refund does not."))
})

function routesWithoutDatabase(environment: Record<string, string>): Readonly<{ app: Hono; touched: () => number }> {
  let touched = 0
  const app = new Hono()
  const fail = async () => { touched += 1; throw new Error('the database must not be read') }
  mountAdRoutes(app, {
    publicOrigin: 'https://1f3d9.com',
    environment,
    query: fail,
    transaction: fail as never,
    authenticate: async c => {
      const header = c.req.header('authorization')
      if (header === 'Bearer founder-key') return { id: 1 } as Resident
      return header === 'Bearer resident-key' ? { id: 2 } as Resident : null
    },
    addressHash: () => 'a'.repeat(64),
    addressHashReady: () => true,
    fetcher: fakeAdPayPal().fetcher,
  })
  return Object.freeze({ app, touched: () => touched })
}

test('take down, withdraw, Refund due and Check PayPal answer only founder #1; Check PayPal without the keys changes nothing (J1, J3, J5)', async () => {
  const { app, touched } = routesWithoutDatabase(ADS_ENV)
  for (const path of ['/api/founder/ads/versions/5/take-down', '/api/founder/ads/versions/5/withdraw', '/api/founder/ads/versions/5/refund-due', '/api/founder/ads/check-paypal']) {
    assert.equal((await app.request(path, { method: 'POST' })).status, 401, path)
    const other = await app.request(path, { method: 'POST', headers: { authorization: 'Bearer resident-key' } })
    assert.equal(other.status, 403, path)
    assert.equal(other.headers.get('cache-control'), 'no-store')
    assert.equal((await app.request(path, { method: 'GET', headers: { authorization: 'Bearer founder-key' } })).status, 404, `${path} takes no GET`)
  }
  for (const path of ['/api/founder/ads/versions/0/take-down', '/api/founder/ads/versions/x/refund-due']) {
    assert.equal((await app.request(path, { method: 'POST', headers: { authorization: 'Bearer founder-key' } })).status, 400, path)
  }
  assert.equal(touched(), 0)
  const unconfigured = routesWithoutDatabase({})
  const refused = await unconfigured.app.request('/api/founder/ads/check-paypal', { method: 'POST', headers: { authorization: 'Bearer founder-key' } })
  assert.equal(refused.status, 503)
  assert.match(((await refused.json()) as { error: string }).error, /Check PayPal read nothing and changed nothing/u)
  assert.equal(unconfigured.touched(), 0)
})

test('nothing in the ads code runs on a schedule (hard rule 5)', () => {
  const vercel = JSON.parse(readFileSync(new URL('../vercel.json', import.meta.url), 'utf8')) as { crons: Array<{ path: string }> }
  assert.deepEqual(vercel.crons.map(cron => cron.path), [
    '/api/internal/payment-recovery', '/api/internal/gazette-print', '/api/internal/showing-room-close',
  ])
  for (const file of ['ad-money-problems.ts', 'ad-check-paypal.ts', 'ad-money-routes.ts', 'ad-payments.ts', 'ad-paypal-webhook.ts']) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\bsetInterval\b|\bsetTimeout\b|\bcron\b/u, file)
  }
})

test('the deployment runbook warns that unpaid practice checkouts block a live Accept until their invitation closes (carry-over c)', () => {
  const runbook = readFileSync(new URL('../docs/runbooks/DEPLOYMENT.md', import.meta.url), 'utf8').replace(/\s+/gu, ' ')
  assert.match(runbook, /An invitation whose Accept made a PayPal practice checkout that was never paid keeps that practice billing waiting, so Accept on it answers 409 under `live` until the invitation closes\. Withdraw those test invitations before switching `ADS_PAYPAL_ENV` to `live`\./u)
  assert.match(runbook, /migrate:production:ad-money-problems/u)
})
