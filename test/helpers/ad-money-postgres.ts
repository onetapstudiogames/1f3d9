// A throwaway PostgreSQL for the ad money tests (decisions 225 and 226), the way
// test/integration/ad-payments-postgres.test.ts makes one: postgres:17 in Docker, the schema,
// then each ad migration applied twice. The container is removed when it stops (--rm).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { Hono } from 'hono'
import { Pool } from 'pg'
import sharp from 'sharp'
import { mountAdRoutes } from '../../src/ad-routes.ts'
import type { Resident } from '../../src/core.ts'
import { approveAdRequest, saveAdRequest, type AdQuery, type AdTransaction } from '../../src/ad-requests.ts'
import { ADS_ENV, postNotice, saleNotice, type FakeAdPayPal } from './ad-paypal-fake.ts'

export const ORIGIN = 'https://1f3d9.com'
export const FOUNDER = Object.freeze({ authorization: 'Bearer founder-key' })

function docker(args: string[]): string {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout.trim()
}

export type MoneyDatabase = Readonly<{ pool: Pool; query: AdQuery; transaction: AdTransaction; stop(): Promise<void> }>

export const AD_MIGRATIONS = Object.freeze(['20261216_ad_requests.sql', '20261217_ad_payments.sql', '20261218_ad_money_problems.sql'])

export async function moneyDatabase(): Promise<MoneyDatabase> {
  const name = `city-ad-money-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 16 })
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
    for (const file of AD_MIGRATIONS) {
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

export function moneyApp(database: MoneyDatabase, paypal: FakeAdPayPal, environment: Record<string, string> = ADS_ENV): Hono {
  const app = new Hono()
  mountAdRoutes(app, {
    publicOrigin: ORIGIN,
    environment,
    query: database.query,
    transaction: database.transaction,
    authenticate: async c => {
      const header = c.req.header('authorization')
      if (header === 'Bearer founder-key') return { id: 1 } as Resident
      return header === 'Bearer resident-key' ? { id: 7 } as Resident : null
    },
    addressHash: () => 'a'.repeat(64),
    addressHashReady: () => true,
    fetcher: paypal.fetcher,
  })
  return app
}

const PICTURE = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()

export async function invitation(database: MoneyDatabase): Promise<Readonly<{ token: string; versionId: number }>> {
  const saved = await saveAdRequest(database.transaction, Object.freeze({
    spot: 'window_top', picture: PICTURE, pictureType: 'image/png',
    link: 'https://bramblecrumb.example/order', line: 'Bramblecrumb Bakery', email: 'hello@bramblecrumb.example',
  }), 'test')
  if (saved.outcome !== 'saved') throw new Error('the request was not saved')
  const approval = await approveAdRequest(database.query, saved.requestId)
  if (approval.outcome !== 'approved') throw new Error('the request was not approved')
  return Object.freeze({ token: approval.token, versionId: approval.versionId })
}

export async function setUpPlans(app: Hono): Promise<void> {
  const response = await app.request('/api/founder/ads/paypal-plans', { method: 'POST', headers: FOUNDER })
  assert.equal(response.status, 200, await response.clone().text())
}

/** Accept on the invitation page; PayPal's link is shown. */
export async function accept(app: Hono, token: string): Promise<void> {
  const response = await app.request('/ads/accept', {
    method: 'POST',
    headers: { origin: ORIGIN, 'content-type': 'application/x-www-form-urlencoded' },
    body: `invitation=${token}`,
  })
  assert.equal(response.status, 200, await response.clone().text())
}

export async function subscriptionOf(database: MoneyDatabase, versionId: number): Promise<string> {
  const rows = (await database.pool.query('SELECT subscription_id FROM ad_subscriptions WHERE version_id = $1', [versionId])).rows
  assert.equal(rows.length, 1, 'one subscription for the version')
  return String(rows[0].subscription_id)
}

export async function checkoutIdOf(database: MoneyDatabase, versionId: number): Promise<string> {
  const rows = (await database.pool.query('SELECT paypal_request_id FROM ad_checkout_attempts WHERE version_id = $1', [versionId])).rows
  return String(rows[0].paypal_request_id).slice('ad-checkout-'.length)
}

export type PaidAd = Readonly<{ token: string; versionId: number; subscriptionId: string; saleId: string }>

let saleCount = 0

/** An invitation, accepted and paid once: one counted month from now. */
export async function paidAd(database: MoneyDatabase, app: Hono): Promise<PaidAd> {
  const ad = await invitation(database)
  await accept(app, ad.token)
  const subscriptionId = await subscriptionOf(database, ad.versionId)
  saleCount += 1
  const saleId = `SALE${String(saleCount).padStart(6, '0')}`
  const answer = await app.request('/ads/paypal/webhook', postNotice(saleNotice({
    // A minute ago, so the month has started by the database's clock too.
    eventId: `WH-${saleId}`, saleId, subscriptionId, total: '30.00', at: new Date(Date.now() - 60_000),
  })))
  assert.equal(answer.status, 200, await answer.clone().text())
  assert.equal((await answer.json() as { outcome: string }).outcome, 'counted')
  return Object.freeze({ ...ad, subscriptionId, saleId })
}

export async function founderPost(app: Hono, path: string): Promise<Readonly<{ status: number; body: Record<string, unknown> }>> {
  const response = await app.request(path, { method: 'POST', headers: FOUNDER })
  return Object.freeze({ status: response.status, body: await response.json() as Record<string, unknown> })
}

export type ListRow = Readonly<Record<string, unknown> & { needs_you: string[]; refund_due: boolean; refunded: boolean; state: string }>

export async function listRow(app: Hono, versionId: number): Promise<ListRow | undefined> {
  for (const state of ['needs_you', 'waiting', 'invited', 'showing', 'ended']) {
    const response = await app.request(`/api/founder/ads?state=${state}`, { headers: FOUNDER })
    const body = await response.json() as { ads: ListRow[] }
    const found = body.ads.find(ad => ad.version_id === versionId)
    if (found) return Object.freeze({ ...found, list: state })
  }
  return undefined
}

export async function needsYou(app: Hono): Promise<Readonly<{ ads: ListRow[]; unmatched_notices: string[] }>> {
  const response = await app.request('/api/founder/ads?state=needs_you', { headers: FOUNDER })
  return await response.json() as { ads: ListRow[]; unmatched_notices: string[] }
}

/** Every row of every table whose name matches, as one comparable value. */
export async function snapshot(database: MoneyDatabase, pattern: string): Promise<Record<string, string>> {
  const tables = (await database.pool.query(`SELECT table_name FROM information_schema.tables
    WHERE table_schema = 'public' AND table_type = 'BASE TABLE' AND table_name ~ $1 ORDER BY table_name`, [pattern])).rows
  const result: Record<string, string> = {}
  for (const { table_name: table } of tables) {
    result[table] = String((await database.pool.query(`SELECT COALESCE(md5(string_agg(t::text, '|' ORDER BY t::text)), '') AS digest FROM ${table} t`)).rows[0].digest)
  }
  return result
}

export const cancelsOf = (paypal: FakeAdPayPal, subscriptionId?: string) => paypal.calls.filter(call => {
  const path = new URL(call.url).pathname
  return /\/cancel$/u.test(path) && (subscriptionId === undefined || path.includes(`/${subscriptionId}/`))
})
