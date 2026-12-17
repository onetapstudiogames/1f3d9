import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import type { Context } from 'hono'
import type { Resident } from '../src/core.ts'
import { mountAdRoutes } from '../src/ad-routes.ts'
import { adInvitationTokenHash, type AdQuery } from '../src/ad-requests.ts'
import { AD_ACCEPT_WORDS, AD_NOT_IN_APP, AD_PAYING_REFUSALS } from '../src/advertise-page.ts'
import { ADS_ENV, fakeAdPayPal, type FakeAdPayPal } from './helpers/ad-paypal-fake.ts'

// Decision 225: Accept on the invitation page (I5, I6).

const ORIGIN = 'https://1f3d9.com'
const TOKEN = 'Tok3n_Private-Part_0123456789abcdefghijklmn'

type Harness = Readonly<{ app: Hono; paypal: FakeAdPayPal; params: unknown[][]; tags: string[] }>

function harness(options: Readonly<{ environment?: Record<string, string | undefined>; sentBy?: 'public' | 'test'; plans?: boolean }> = {}): Harness {
  const params: unknown[][] = []
  const tags: string[] = []
  let attempt: Record<string, unknown> | null = null
  const query: AdQuery = async (text, values) => {
    const tag = text.match(/\/\* (ads:[a-z-]+) \*\//u)?.[1] ?? 'other'
    tags.push(tag)
    params.push([...values])
    if (tag === 'ads:invitation') {
      return values[0] === adInvitationTokenHash(TOKEN)
        ? [{ id: 9, sent_by: options.sentBy ?? 'test', spot: 'window_top', price_cents: 3000, line: 'Tea shop', deadline: new Date('2030-01-08T10:00:00Z') }]
        : []
    }
    if (tag === 'ads:plans') return options.plans === false ? [] : [{ price_cents: 3000, product_id: 'PROD-AD-1', plan_id: 'P-AD3000', checked_ok: true }]
    if (tag === 'ads:checkout-sent') return attempt?.sent ? [] : (attempt = { ...attempt, sent: true }, [{ id: 1 }])
    if (tag === 'ads:checkout-claim') {
      attempt ??= { id: 1, paypal_request_id: values[3], state: 'pending', plan_id: values[2], version_id: values[0], subscription_id: null, approval_url: null, created_at: new Date(), subscription_state: null, stale: false }
      return [{ id: 1 }]
    }
    if (tag === 'ads:checkout-read') return attempt ? [attempt] : []
    if (tag === 'ads:checkout-save' && attempt?.state === 'pending') {
      attempt = { ...attempt, state: 'created', subscription_id: values[1], approval_url: values[2], subscription_state: 'approval_pending' }
      return [{ id: 1 }]
    }
    return []
  }
  const paypal = fakeAdPayPal()
  const app = new Hono()
  mountAdRoutes(app, {
    publicOrigin: ORIGIN,
    environment: options.environment ?? ADS_ENV,
    query,
    transaction: async work => await work(query),
    authenticate: async (_c: Context) => null as Resident | null,
    addressHash: () => 'a'.repeat(64),
    addressHashReady: () => true,
    fetcher: paypal.fetcher,
  })
  return { app, paypal, params, tags }
}

const acceptRequest = (headers: Record<string, string> = { origin: ORIGIN }, body = `invitation=${TOKEN}`): RequestInit => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
  body,
})

test('the invitation link never reaches PayPal, a record, an error or a log line (I6)', async () => {
  const logged: string[] = []
  const originals = { log: console.log, error: console.error, warn: console.warn, info: console.info }
  for (const name of ['log', 'error', 'warn', 'info'] as const) console[name] = (...parts: unknown[]) => { logged.push(parts.map(String).join(' ')) }
  try {
    const { app, paypal, params } = harness()
    const response = await app.request('/ads/accept', acceptRequest())
    const html = await response.text()
    assert.equal(response.status, 200)
    assert.match(html, /<a class="btn wide" href="https:\/\/www\.sandbox\.paypal\.com\/webapps\/billing\/subscriptions\?ba_token=BA-I-AD0000000001" rel="noreferrer noopener">Continue to PayPal<\/a>/u)
    const create = paypal.calls.find(call => call.method === 'POST' && call.url.endsWith('/v1/billing/subscriptions'))
    assert.ok(create)
    const sent = JSON.parse(create.body) as { custom_id: string; application_context: { return_url: string; cancel_url: string } }
    assert.equal(sent.custom_id, '9')
    const returnUrl = new URL(sent.application_context.return_url)
    const cancelUrl = new URL(sent.application_context.cancel_url)
    assert.equal(returnUrl.origin + returnUrl.pathname, `${ORIGIN}/ads/checkout`)
    assert.match(returnUrl.searchParams.get('id') ?? '', /^[0-9a-f]{32}$/u)
    assert.equal(cancelUrl.searchParams.get('id'), returnUrl.searchParams.get('id'))
    assert.equal(cancelUrl.searchParams.get('left'), 'paypal')
    assert.equal(create.headers['paypal-request-id'], `ad-checkout-${returnUrl.searchParams.get('id')}`)
    for (const call of paypal.calls) assert.ok(!JSON.stringify(call).includes(TOKEN), call.url)
    assert.ok(!JSON.stringify(params).includes(TOKEN), 'only the hash reaches the database')
    assert.ok(params.some(values => values.includes(adInvitationTokenHash(TOKEN))))
    assert.ok(!html.includes(TOKEN))
    for (const answer of [
      await app.request('/ads/accept', acceptRequest({ origin: 'https://evil.example' })),
      await app.request('/ads/accept', acceptRequest({ origin: ORIGIN }, `invitation=${TOKEN}&extra=1`)),
      await app.request('/ads/accept', acceptRequest({ origin: ORIGIN, 'content-type': 'application/json' }, JSON.stringify({ invitation: TOKEN }))),
    ]) assert.ok(!(await answer.text()).includes(TOKEN))
    assert.ok(!logged.join('\n').includes(TOKEN), 'no log line')
  } finally {
    Object.assign(console, originals)
  }
})

test('Accept says paying is not available until the ads keys and plans exist, and with the shop closed works only for the test path (I5)', async () => {
  const notSetUp = harness({ environment: { PAYPAL_CLIENT_ID: 'credit', PAYPAL_CLIENT_SECRET: 's', PAYPAL_WEBHOOK_ID: 'w', PAYPAL_ENV: 'live' } })
  const page = await notSetUp.app.request(`/ads/invite/${TOKEN}`)
  assert.equal(page.status, 200)
  const pageHtml = await page.text()
  assert.ok(pageHtml.includes(AD_PAYING_REFUSALS.not_set_up))
  assert.doesNotMatch(pageHtml, /<form/u)
  const refused = await notSetUp.app.request('/ads/accept', acceptRequest())
  assert.equal(refused.status, 503)
  assert.ok((await refused.text()).includes(AD_PAYING_REFUSALS.not_set_up))
  assert.deepEqual(notSetUp.paypal.calls, [])

  const noPlans = harness({ plans: false })
  assert.equal((await noPlans.app.request('/ads/accept', acceptRequest())).status, 503)
  assert.deepEqual(noPlans.paypal.calls, [])

  // Shop closed (ADS_OPEN unset): a request sent by the public cannot be paid yet.
  const publicAd = harness({ sentBy: 'public' })
  assert.ok((await (await publicAd.app.request(`/ads/invite/${TOKEN}`)).text()).includes(AD_PAYING_REFUSALS.not_open))
  const closed = await publicAd.app.request('/ads/accept', acceptRequest())
  assert.equal(closed.status, 403)
  assert.ok((await closed.text()).includes(AD_PAYING_REFUSALS.not_open))
  assert.deepEqual(publicAd.paypal.calls, [])
  for (const value of ['ON', 'yes', '']) {
    const notOn = harness({ sentBy: 'public', environment: { ...ADS_ENV, ADS_OPEN: value } })
    assert.equal((await notOn.app.request('/ads/accept', acceptRequest())).status, 403, value)
  }
  const open = harness({ sentBy: 'public', environment: { ...ADS_ENV, ADS_OPEN: 'on' } })
  assert.equal((await open.app.request('/ads/accept', acceptRequest())).status, 200)

  // The test path's invitation shows Accept as a form back to the city, which loads nothing from PayPal.
  const testAd = harness()
  const testPage = await testAd.app.request(`/ads/invite/${TOKEN}`)
  const testHtml = await testPage.text()
  assert.match(testHtml, /<form method="post" action="\/ads\/accept"><input type="hidden" name="invitation" value="[^"]+"><button class="btn wide" type="submit">Accept and pay with PayPal<\/button><\/form>/u)
  assert.doesNotMatch(testHtml, /paypal\.com/u)
  assert.match(testPage.headers.get('content-security-policy') ?? '', /form-action 'self'/u)
  assert.doesNotMatch(testPage.headers.get('content-security-policy') ?? '', /paypal/u)
})

test('Accept refuses another site, a closed invitation and the app, and a lost PayPal answer asks again with the same id (I2, I5)', async () => {
  const { app, paypal } = harness()
  const foreign = await app.request('/ads/accept', acceptRequest({ origin: 'https://evil.example' }))
  assert.equal(foreign.status, 403)
  assert.ok((await foreign.text()).includes(AD_ACCEPT_WORDS.origin))
  const wrong = await app.request('/ads/accept', acceptRequest({ origin: ORIGIN }, `invitation=${'B'.repeat(43)}`))
  assert.equal(wrong.status, 404)
  assert.ok((await wrong.text()).includes(AD_ACCEPT_WORDS.closed))
  for (const path of ['/ads/accept?from=app', '/ads/checkout?from=app&id=00000000000000000000000000000000']) {
    const response = await app.request(path, path.startsWith('/ads/accept') ? acceptRequest() : {})
    assert.equal(response.status, 404)
    assert.equal(await response.text(), AD_NOT_IN_APP)
  }
  assert.equal(paypal.calls.length, 0)

  paypal.loseNextCreateAnswer = true
  const lost = await app.request('/ads/accept', acceptRequest())
  assert.equal(lost.status, 503)
  assert.ok((await lost.text()).includes(AD_ACCEPT_WORDS.unknown))
  const again = await app.request('/ads/accept', acceptRequest())
  assert.equal(again.status, 200)
  const creates = paypal.calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/billing/subscriptions'))
  assert.equal(creates.length, 2)
  assert.equal(creates[0]!.headers['paypal-request-id'], creates[1]!.headers['paypal-request-id'])
  assert.equal(paypal.made.length, 1, 'PayPal made one subscription')
  const third = await app.request('/ads/accept', acceptRequest())
  assert.equal(third.status, 200)
  assert.equal(paypal.calls.filter(call => call.method === 'POST' && call.url.endsWith('/v1/billing/subscriptions')).length, 2, 'a saved checkout is answered without PayPal')
})
