// A pretend ad store for the window's ad spots (decision 227). It answers only the three
// queries the /ad/ addresses make, by their tags, from a list the test changes as it goes,
// and records every query so a test can prove none was made.
import type { AdQuery, AdSpot } from '../../src/ad-requests.ts'

export type FakeShowingAd = {
  versionId: number
  spot: AdSpot
  link: string
  line: string
  /** The advertiser's email; a made-up one when a test leaves it out. */
  email?: string
  picture: Buffer
  type: 'image/png' | 'image/jpeg'
  /** Paid in this PayPal environment; the fake shows it only when asked for that one. */
  environment: 'live' | 'sandbox'
  showing: boolean
}

export type FakeShowingStore = Readonly<{
  query: AdQuery
  ads: FakeShowingAd[]
  calls: { tag: string; params: readonly unknown[] }[]
}>

export function fakeShowingStore(ads: FakeShowingAd[] = []): FakeShowingStore {
  const calls: { tag: string; params: readonly unknown[] }[] = []
  const shows = (ad: FakeShowingAd, environment: unknown) => ad.showing && ad.environment === environment
  const query: AdQuery = async (text, params) => {
    const tag = text.match(/\/\* (ads:[a-z-]+) \*\//u)?.[1] ?? 'other'
    calls.push({ tag, params })
    if (tag === 'ads:showing-spot') {
      return ads.filter(ad => ad.spot === params[1] && shows(ad, params[0]))
        .sort((one, other) => one.versionId - other.versionId).map(ad => ({ id: ad.versionId }))
    }
    if (tag === 'ads:showing-one') {
      const ad = ads.find(candidate => candidate.versionId === params[1] && shows(candidate, params[0]))
      return ad ? [{ id: ad.versionId, spot: ad.spot, link: ad.link, line: ad.line, email: ad.email ?? `ads${ad.versionId}@advertiser.example` }] : []
    }
    if (tag === 'ads:version-picture') {
      const ad = ads.find(candidate => candidate.versionId === params[0])
      return ad ? [{ picture: ad.picture.toString('base64'), picture_type: ad.type }] : []
    }
    throw new Error(`the pretend ad store has no answer for ${tag}`)
  }
  return Object.freeze({ query, ads, calls })
}
