import type { Hono } from 'hono'
import { err } from './core.ts'
import { POSTCARD_EDITION, POSTCARD_SEEN_ID, postcardsAreOpen } from './postcards/edition.ts'
import { POSTCARDS_PATH } from './postcards/page.ts'
import { allowedPublicQuery } from './public-pagination.ts'
import { seasonNowMs } from './season/clock.ts'
import {
  EARLIER_ANNOUNCEMENTS,
  WINDOW_ANNOUNCEMENT,
  type AnnouncementPart,
  type WindowAnnouncement,
} from './window-client/announcement.ts'

// GET /api/news: the owner's messages and the open yearly postcard, for the
// Android app. Public, no database. Everything in it is plain text. A message
// that has not started is never in the answer, and a link or paragraph marked
// hideInApp is left out, as is any paragraph or list that leaves empty.

const NEWS_CACHE = 'public, max-age=60, s-maxage=300, stale-while-revalidate=60'
const MESSAGE_LIMIT = 10
const ALL_ANNOUNCEMENTS: readonly WindowAnnouncement[] = Object.freeze(
  [...(WINDOW_ANNOUNCEMENT ? [WINDOW_ANNOUNCEMENT] : []), ...EARLIER_ANNOUNCEMENTS],
)

type NewsBlock = { kind: 'p'; text: string } | { kind: 'ul'; items: string[] }
type NewsLink = { text: string; url: string }

function shownParts(parts: readonly AnnouncementPart[]): readonly AnnouncementPart[] {
  return parts.filter(part => typeof part === 'string' || !part.hideInApp)
}

function plainText(parts: readonly AnnouncementPart[]): string {
  return shownParts(parts).map(part => typeof part === 'string' ? part : part.text).join('').trim()
}

function newsMessage(announcement: WindowAnnouncement) {
  const shown = announcement.body.filter(block => !(block.kind === 'p' && block.hideInApp))
  const body = shown.flatMap((block): NewsBlock[] => {
    if (block.kind === 'p') {
      const text = plainText(block.parts)
      return text ? [{ kind: 'p', text }] : []
    }
    const items = block.items.map(plainText).filter(Boolean)
    return items.length > 0 ? [{ kind: 'ul', items }] : []
  })
  const links = shown
    .flatMap(block => block.kind === 'p' ? block.parts : block.items.flat())
    .flatMap((part): NewsLink[] => (
      typeof part === 'string' || part.hideInApp ? [] : [{ text: part.text, url: part.href }]
    ))
  return {
    id: announcement.id,
    title: announcement.title,
    body,
    links,
    button: announcement.button,
    starts_at: announcement.startsAt,
    ends_at: announcement.endsAt,
  }
}

export function newsPayload(nowMs: number, announcements: readonly WindowAnnouncement[] = ALL_ANNOUNCEMENTS) {
  return {
    messages: announcements
      .filter(announcement => Date.parse(announcement.startsAt) <= nowMs)
      .sort((a, b) => Date.parse(b.startsAt) - Date.parse(a.startsAt))
      .slice(0, MESSAGE_LIMIT)
      .map(newsMessage),
    postcard: postcardsAreOpen(nowMs)
      ? {
          id: POSTCARD_SEEN_ID,
          year: POSTCARD_EDITION.year,
          path: POSTCARDS_PATH,
          opens_at: POSTCARD_EDITION.opensAt,
          closes_at: POSTCARD_EDITION.closesAt,
        }
      : null,
  }
}

export function mountNewsRoutes(app: Hono): void {
  app.get('/api/news', c => {
    const allowed = allowedPublicQuery(c.req.queries(), [])
    if (!allowed.ok) return err(c, 400, allowed.error)
    c.header('Cache-Control', NEWS_CACHE)
    return c.json(newsPayload(seasonNowMs()))
  })
}
