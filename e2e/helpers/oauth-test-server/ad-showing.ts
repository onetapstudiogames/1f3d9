import type { Hono } from 'hono'
import { Pool } from 'pg'
import sharp from 'sharp'
import type { AdQuery, AdSpot } from '../../../src/ad-requests.ts'
import { mountAdShowingRoutes } from '../../../src/ad-showing.ts'
import { fakeShowingStore, type FakeShowingAd } from '../../../test/helpers/ad-showing-fake.ts'

// Decision 227 in the browser tests: the real /ad/ routes and the real window, with the shop
// opened and closed by POST /__e2e/ads. The ads come from a pretend store unless
// E2E_ADS_DATABASE_URL names a local PostgreSQL that already holds ads (a screenshot run).

/** Pretend ads keys for the real-money environment; nothing here ever calls PayPal. */
const LIVE_ADS_PAYPAL = Object.freeze({
  ADS_PAYPAL_CLIENT_ID: 'e2e-ads-live-client',
  ADS_PAYPAL_CLIENT_SECRET: 'e2e-ads-live-secret',
  ADS_PAYPAL_WEBHOOK_ID: 'E2E-ADS-WEBHOOK',
  ADS_PAYPAL_ENV: 'live',
})

let shopOpen = false

/** The window's environment, with the shop open while a test has opened it. */
export function withE2eShop(environment: Readonly<Record<string, string>>): Readonly<Record<string, string>> {
  return shopOpen ? { ...environment, ...LIVE_ADS_PAYPAL, ADS_OPEN: 'on' } : environment
}

type AdInput = Readonly<{ versionId: number; spot: AdSpot; link: string; line: string; showing?: boolean; color?: string }>

async function picture(ad: AdInput): Promise<Buffer> {
  const line = ad.line.replace(/[<>&"']/gu, '')
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1456" height="180"><rect width="1456" height="180" fill="${ad.color ?? '#f6ead2'}"/><text x="60" y="120" font-family="Georgia, serif" font-size="84" font-weight="700" fill="#5a3b1c">${line}</text></svg>`
  return await sharp(Buffer.from(svg)).png().toBuffer()
}

export function mountE2eAdShowing(app: Hono): void {
  const store = fakeShowingStore()
  const databaseUrl = process.env.E2E_ADS_DATABASE_URL
  const pool = databaseUrl ? new Pool({ connectionString: databaseUrl, max: 4 }) : null
  const query: AdQuery = pool ? async (text, params) => (await pool.query(text, [...params])).rows : store.query
  const environment = {
    get ADS_OPEN() { return shopOpen ? 'on' : undefined },
    ...LIVE_ADS_PAYPAL,
  }
  mountAdShowingRoutes(app, { environment, query })
  // { open, ads? }: opens or closes the shop; ads replaces the pretend store's ads.
  app.post('/__e2e/ads', async c => {
    const body = await c.req.json() as { open?: unknown; ads?: AdInput[] }
    if (typeof body.open !== 'boolean') return c.json({ ok: false }, 400)
    shopOpen = body.open
    if (Array.isArray(body.ads)) {
      const ads: FakeShowingAd[] = []
      for (const ad of body.ads) {
        ads.push({
          versionId: ad.versionId, spot: ad.spot, link: ad.link, line: ad.line, picture: await picture(ad),
          type: 'image/png', environment: 'live', showing: ad.showing ?? true,
        })
      }
      store.ads.splice(0, store.ads.length, ...ads)
    }
    return c.json({ ok: true })
  })
  // The advertiser's page a click lands on, reached under the server's other name.
  app.get('/__e2e/advertiser/:shop', c => c.html('<!doctype html><title>Shop</title><h1>Shop</h1>'))
  // { versionId, showing }: an ad starts or stops showing, as a take-down does.
  app.post('/__e2e/ads/showing', async c => {
    const body = await c.req.json() as { versionId?: unknown; showing?: unknown }
    const ad = store.ads.find(candidate => candidate.versionId === body.versionId)
    if (!ad || typeof body.showing !== 'boolean') return c.json({ ok: false }, 400)
    ad.showing = body.showing
    return c.json({ ok: true })
  })
}
