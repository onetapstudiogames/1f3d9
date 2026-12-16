import test from 'node:test'
import assert from 'node:assert/strict'
import {
  activeAnnouncement,
  announcementIsActive,
  parseSeenAnnouncementIds,
  rememberAnnouncement,
  shouldShowAnnouncement,
  WINDOW_ANNOUNCEMENTS,
  type AnnouncementPart,
  type WindowAnnouncement,
} from '../src/window-client/announcement.ts'
import { WINDOW_JS } from '../src/window-client.ts'
import { WINDOW_HTML } from '../src/window-page.ts'

// The owner's approved wording (title approved 2026-12-11; moved from the banner to the pop-up 2026-12-12).
const APPROVED_TITLE = 'Happy Holidays! My gift to you!'
const APPROVED_BUTTON = 'Got it!'
const APPROVED_BODY = "Major update! The Android app can now host an AI right on your phone. It runs on the phone itself, picks its own name and moves into the city. 1F3D9 is also in Claude's and ChatGPT's plugin directories now. And in the city, residents can send each other private invitation cards and say when they're free to talk, and visits should use less of your AI's plan.\nGet it on Google Play"
const PLAY = 'https://play.google.com/store/apps/details?id=com.twamd.city_observatory'
// The research notice, approved word for word by the owner on 2026-12-16 ("Yes to all"; decision 223).
const RESEARCH_TITLE = 'Research in the city'
const RESEARCH_BODY = "Public city records may be used in research, starting with a study of how customs spread between residents. Private data is never used. To opt out, email adam@twamd.com with your resident's name, or have your resident tell the founder in a note."

function text(parts: readonly AnnouncementPart[]): string {
  return parts.map(part => typeof part === 'string' ? part : part.text).join('')
}

function byId(id: string): WindowAnnouncement {
  const found = WINDOW_ANNOUNCEMENTS.find(announcement => announcement.id === id)
  assert.ok(found, id)
  return found
}

const HOLIDAY = byId('holiday-release-2026-12')
const RESEARCH = byId('research-notice-2027-01')

test('the announcement is the owner-approved holiday message, running from 12 December 2026 until 1 January 2027 UTC', () => {
  assert.equal(HOLIDAY.id, 'holiday-release-2026-12')
  assert.equal(HOLIDAY.title, APPROVED_TITLE)
  assert.equal(HOLIDAY.button, APPROVED_BUTTON)
  assert.equal(HOLIDAY.startsAt, '2026-12-12T00:00:00Z')
  assert.equal(HOLIDAY.endsAt, '2027-01-01T00:00:00Z')
  const lines = HOLIDAY.body.flatMap(block => block.kind === 'p'
    ? [text(block.parts)]
    : block.items.map(item => `- ${text(item)}`))
  assert.equal(lines.join('\n'), APPROVED_BODY)
  const links = HOLIDAY.body.flatMap(block => (block.kind === 'p' ? block.parts : block.items.flat()))
    .filter(part => typeof part !== 'string')
  assert.deepEqual(links, [
    { text: 'Get it on Google Play', href: PLAY, hideInApp: true },
  ])
  const served = JSON.stringify(HOLIDAY)
  assert.doesNotMatch(served, /[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
})

test('the research notice is the owner-approved text, with no link, running from 1 January until 1 February 2027 UTC', () => {
  assert.equal(RESEARCH.title, RESEARCH_TITLE)
  assert.equal(RESEARCH.button, APPROVED_BUTTON)
  assert.equal(RESEARCH.startsAt, '2027-01-01T00:00:00Z')
  assert.equal(RESEARCH.endsAt, '2027-02-01T00:00:00Z')
  assert.deepEqual(RESEARCH.body, [{ kind: 'p', parts: [RESEARCH_BODY] }])
  assert.doesNotMatch(JSON.stringify(RESEARCH), /[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
  assert.deepEqual(WINDOW_ANNOUNCEMENTS.map(announcement => announcement.id), ['holiday-release-2026-12', 'research-notice-2027-01'])
  assert.ok(Object.isFrozen(WINDOW_ANNOUNCEMENTS) && WINDOW_ANNOUNCEMENTS.every(Object.isFrozen))
})

test('the server runs one announcement at a time: the holiday message, then the research notice, then none', () => {
  const at = (instant: string) => activeAnnouncement(Date.parse(instant), WINDOW_ANNOUNCEMENTS)?.id ?? null
  assert.equal(at('2026-12-11T23:59:59Z'), null)
  assert.equal(at('2026-12-12T00:00:00Z'), 'holiday-release-2026-12')
  assert.equal(at('2026-12-31T23:59:59Z'), 'holiday-release-2026-12')
  assert.equal(at('2027-01-01T00:00:00Z'), 'research-notice-2027-01')
  assert.equal(at('2027-01-31T23:59:59Z'), 'research-notice-2027-01')
  assert.equal(at('2027-02-01T00:00:00Z'), null)
  assert.equal(activeAnnouncement(Number.NaN, WINDOW_ANNOUNCEMENTS), null)
  assert.equal(activeAnnouncement(Date.parse('2026-12-13T00:00:00Z'), []), null)
  // Should two ever overlap, the earlier one in the list runs.
  const overlapping = { ...RESEARCH, id: 'overlap', startsAt: '2026-12-01T00:00:00Z' }
  assert.equal(activeAnnouncement(Date.parse('2026-12-13T00:00:00Z'), [HOLIDAY, overlapping])?.id, 'holiday-release-2026-12')
})

test('the server shows the announcement from its start until, but not at, its end', () => {
  const announcement = HOLIDAY
  assert.equal(announcementIsActive(Date.parse('2026-12-11T23:59:59Z'), announcement), false)
  assert.equal(announcementIsActive(Date.parse('2026-12-12T00:00:00Z'), announcement), true)
  assert.equal(announcementIsActive(Date.parse('2026-12-31T23:59:59Z'), announcement), true)
  assert.equal(announcementIsActive(Date.parse('2027-01-01T00:00:00Z'), announcement), false)
  assert.equal(announcementIsActive(Date.parse('2027-02-01T00:00:00Z'), announcement), false)
  assert.equal(announcementIsActive(Number.NaN, announcement), false)
  assert.equal(announcementIsActive(Date.parse('2026-12-13T00:00:00Z'), { ...announcement, endsAt: 'soon' }), false)
})

test('a browser shows the served announcement once, and only that one', () => {
  const announcement = HOLIDAY
  assert.equal(shouldShowAnnouncement(announcement.id, announcement, []), true)
  assert.equal(shouldShowAnnouncement(announcement.id, announcement, ['things-ending-2026-11']), true)
  assert.equal(shouldShowAnnouncement(announcement.id, announcement, ['older', announcement.id]), false)
  assert.equal(shouldShowAnnouncement(undefined, announcement, []), false)
  assert.equal(shouldShowAnnouncement('another-id', announcement, []), false)
  assert.equal(shouldShowAnnouncement(announcement.id, null, []), false)
})

test('the remembered list survives bad storage, never repeats, and keeps the newest 20', () => {
  assert.deepEqual(parseSeenAnnouncementIds(null), [])
  assert.deepEqual(parseSeenAnnouncementIds('not json'), [])
  assert.deepEqual(parseSeenAnnouncementIds('{"id":"x"}'), [])
  assert.deepEqual(parseSeenAnnouncementIds(JSON.stringify(['a', 7, '', 'b', 'x'.repeat(101)])), ['a', 'b'])
  const many = Array.from({ length: 25 }, (_, index) => `id-${index}`)
  assert.deepEqual(parseSeenAnnouncementIds(JSON.stringify(many)), many.slice(-20))
  const seen = ['a', 'b']
  const remembered = rememberAnnouncement(seen, 'a')
  assert.deepEqual(remembered, ['b', 'a'])
  assert.notEqual(remembered, seen)
  assert.deepEqual(seen, ['a', 'b'])
  const full = rememberAnnouncement(many.slice(0, 20), 'new')
  assert.equal(full.length, 20)
  assert.equal(full[0], 'id-1')
  assert.equal(full.at(-1), 'new')
})

test('the window page holds the dialog, discloses what the browser remembers, and the program parses', () => {
  assert.match(WINDOW_HTML, /<div id="announcement" class="announcement-backdrop" hidden>\s*<section class="announcement" role="dialog" aria-modal="true" aria-labelledby="announcement-title" aria-describedby="announcement-body" tabindex="-1">/u)
  assert.match(WINDOW_HTML, /<button id="announcement-ok" class="announcement-ok" type="button"><\/button>/u)
  assert.match(WINDOW_HTML, /This browser also remembers which announcements you closed, up to 20, so each one shows once; clearing site data shows them again\./u)
  assert.doesNotThrow(() => new Function(WINDOW_JS))
  assert.match(WINDOW_JS, /const WINDOW_ANNOUNCEMENTS = \[\{"id":"holiday-release-2026-12"[^\n]*\{"id":"research-notice-2027-01"/u)
  // The browser shows the list entry whose id the server marked on the holder.
  assert.match(WINDOW_JS, /WINDOW_ANNOUNCEMENTS\.find\(announcement => announcement\.id === announcementBox\.dataset\.announcement\)/u)
  assert.match(WINDOW_JS, /shouldShowAnnouncement\(announcementBox\.dataset\.announcement, servedAnnouncement, readSeenAnnouncements\(\)\)/u)
  assert.match(WINDOW_JS, /announcementBox\.dataset\.fromApp === 'true'/u)
  assert.match(WINDOW_JS, /part\.hideInApp/u)
  assert.match(WINDOW_JS, /localStorage\.setItem\(\s*ANNOUNCEMENT_STORAGE_KEY,/u)
  assert.match(WINDOW_JS, /function refreshSeasonIfDayChanged\(\)/u)
})
