/** The yearly postcard (decision 228): open December 20 to January 1, UTC. A new year needs a new edition and a new numbers file. */
export const POSTCARD_EDITION = Object.freeze({
  year: 2026,
  // 2026 opened late, the day the page was ready. Later years open on December 20.
  opensAt: '2026-12-22T00:00:00Z',
  closesAt: '2027-01-02T00:00:00Z',
  countedThrough: '2026-12-21',
})

/** The id the city's messages and the browser's list of seen announcements use for this postcard. */
export const POSTCARD_SEEN_ID = `postcards-${POSTCARD_EDITION.year}`

/** True from opensAt until closesAt. The page and shared links outlive it; the banner, the envelope and the free credit do not. */
export function postcardsAreOpen(nowMs: number): boolean {
  return Number.isFinite(nowMs)
    && Date.parse(POSTCARD_EDITION.opensAt) <= nowMs
    && nowMs < Date.parse(POSTCARD_EDITION.closesAt)
}
