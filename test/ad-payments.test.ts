import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { adCoveredMonth } from '../src/ad-payments.ts'
import { adPayPalConfig, readAdPlan } from '../src/ad-paypal.ts'
import { ADVERTISE_RULES } from '../src/advertise-page.ts'
import { PRIVACY_TEXT, TERMS_TEXT } from '../src/legal.ts'
import { ADS_ENV, fakeAdPayPal } from './helpers/ad-paypal-fake.ts'

test('PayPal ad plans match the price in cents even when PayPal omits trailing zeros', async () => {
  const config = adPayPalConfig(ADS_ENV)!
  for (const priceCents of [500, 1500, 3000]) {
    const planId = 'P-AD' + priceCents
    const whole = String(priceCents / 100)
    for (const suffix of ['.0', '.00', '', '.01', '.1', '.000', '.', 'e0', ' ', '\n']) {
      const price = whole + suffix
      const paypal = fakeAdPayPal()
      paypal.planReadPrice = { [planId]: price }
      const plan = await readAdPlan(config, { priceCents, planId }, paypal.fetcher)
      assert.equal(plan.price, price, 'report the price text PayPal actually sent')
      assert.equal(plan.ok, ['.0', '.00', ''].includes(suffix), JSON.stringify(price))
    }
  }
})

// Decision 225, I3: one counted sale buys one month, clamped to the end of a short month.
test('a counted sale covers to the same day and UTC time next month, clamped to month end (I3)', () => {
  const cases: ReadonlyArray<readonly [string, string | null, string, string]> = [
    // [sale, paid through, covered from, covered to]
    ['2027-01-31T10:00:00.000Z', null, '2027-01-31T10:00:00.000Z', '2027-02-28T10:00:00.000Z'],
    ['2028-01-31T23:59:59.000Z', null, '2028-01-31T23:59:59.000Z', '2028-02-29T23:59:59.000Z'],
    ['2027-03-31T00:00:00.000Z', null, '2027-03-31T00:00:00.000Z', '2027-04-30T00:00:00.000Z'],
    ['2027-12-15T08:30:15.250Z', null, '2027-12-15T08:30:15.250Z', '2028-01-15T08:30:15.250Z'],
    ['2027-02-28T10:00:00.000Z', null, '2027-02-28T10:00:00.000Z', '2027-03-28T10:00:00.000Z'],
    // Paid ahead: the month runs on from the paid-through time, not from the sale.
    ['2027-02-27T09:00:00.000Z', '2027-02-28T10:00:00.000Z', '2027-02-28T10:00:00.000Z', '2027-03-28T10:00:00.000Z'],
    // A late sale after a gap starts fresh from the sale.
    ['2027-03-05T08:30:00.000Z', '2027-02-28T10:00:00.000Z', '2027-03-05T08:30:00.000Z', '2027-04-05T08:30:00.000Z'],
  ]
  for (const [sale, paidThrough, from, to] of cases) {
    const month = adCoveredMonth(new Date(sale), paidThrough === null ? null : new Date(paidThrough))
    assert.deepEqual([month.from.toISOString(), month.to.toISOString()], [from, to], sale)
  }
})

test('the ads PayPal app is read only from ADS_PAYPAL_*, never from the fee-credit PAYPAL_* settings (I4, I5)', () => {
  const credit = { PAYPAL_CLIENT_ID: 'credit-id', PAYPAL_CLIENT_SECRET: 'credit-secret', PAYPAL_WEBHOOK_ID: 'CREDIT-WEBHOOK', PAYPAL_ENV: 'live' }
  assert.equal(adPayPalConfig(credit), null, 'the credit keys never set up ad payments')
  assert.equal(adPayPalConfig({}), null)
  for (const missing of Object.keys(ADS_ENV)) {
    assert.equal(adPayPalConfig({ ...ADS_ENV, [missing]: undefined }), null, missing)
  }
  assert.equal(adPayPalConfig({ ...ADS_ENV, ADS_PAYPAL_ENV: 'production' }), null)
  const config = adPayPalConfig({ ...credit, ...ADS_ENV })
  assert.equal(config?.environment, 'sandbox')
  assert.deepEqual(config?.paypal, {
    PAYPAL_CLIENT_ID: 'ads-sandbox-client',
    PAYPAL_CLIENT_SECRET: 'ads-sandbox-secret',
    PAYPAL_WEBHOOK_ID: 'ADS-WEBHOOK-1',
    PAYPAL_ENV: 'sandbox',
  })
})

// I4: ad code never reads or writes a fee-credit table or calls a fee-credit function.
test('ad code names no fee-credit table and imports only PayPal plumbing from the credit code (I4)', () => {
  const adFiles = readdirSync(new URL('../src/', import.meta.url)).filter(name => /^ad-.*\.ts$/u.test(name))
  assert.ok(adFiles.includes('ad-payments.ts') && adFiles.includes('ad-paypal-webhook.ts'))
  const allowedCreditImports = new Set(['PayPalWebhookSignatureError', 'paypalReadiness', 'requestPayPalAccessToken', 'verifyPayPalWebhook', 'type PayPalEnvironment'])
  for (const file of adFiles) {
    const source = readFileSync(new URL(`../src/${file}`, import.meta.url), 'utf8')
    assert.doesNotMatch(source, /\b(?:paypal_credit_\w+|city_credit_\w+|play_credit_\w+|credit_gift\w*)\b/u, `${file} names a fee-credit table`)
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*'\.\/([^']+)'/gu)) {
      const module = match[2]!
      assert.ok(!/^(?:city-credit|prepaid-credit|paypal-credit-|play-credit|credit-)/u.test(module), `${file} imports ${module}`)
      if (module === 'paypal-credit.ts') {
        for (const name of match[1]!.split(',').map(part => part.trim()).filter(Boolean)) {
          assert.ok(allowedCreditImports.has(name), `${file} imports ${name} from paypal-credit.ts`)
        }
      }
    }
  }
})

// B11 and B12: the written rules say what the code keeps and refunds. Since decision 226 the
// written deletion time is the one the code keeps (J6).
test('the written rules keep an ad with PayPal billing set up and refund only a late first payment (B11, B12)', () => {
  const flat = (text: string) => text.replace(/\s+/gu, ' ')
  const privacyRule = ADVERTISE_RULES.find(rule => rule.startsWith('<b>Privacy.</b>')) ?? ''
  assert.match(privacyRule, /Once PayPal billing is set up for an ad, its data is deleted 180 days after your last payment \(or after the invitation ended or was withdrawn, if you never paid\), and kept longer while a refund or dispute is open or the billing still runs\./u)
  assert.match(flat(PRIVACY_TEXT), /A request whose PayPal subscription was saved, and its payment records, are not deleted on the 30-day timing above/u)
  assert.doesNotMatch(flat(PRIVACY_TEXT), /whose checkout reached PayPal/u)
  const terms = flat(TERMS_TEXT)
  assert.match(terms, /A first payment that arrives after the invitation closed or after it was withdrawn, or any payment after the ad was taken down, buys no month/u)
  assert.doesNotMatch(terms, /A payment that arrives after the invitation closed/u, 'a renewal after the invitation closed still buys its month')
})
