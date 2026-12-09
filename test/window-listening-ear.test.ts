// Decision 215: the window's Place view shows a small still ear beside a resident while it
// is listening (wait_here). These tests hold the pure helpers and the program's shape; the
// browser behaviour itself is in e2e/window-listening-ear.spec.ts.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  listeningEarKey,
  listeningEarShows,
  nextListeningEndMs,
  normalizeListening,
} from '../src/window-client/listening.ts'
import { WINDOW_JS } from '../src/window-client.ts'
import { WINDOW_CSS } from '../src/window-style.ts'
import { PART_28_PEOPLE_AND_DETAIL_LINKS } from '../src/window-client/program/28-people-and-detail-links.ts'
import { PART_53_LISTENING } from '../src/window-client/program/53-listening.ts'

const NOW_MS = Date.parse('2026-12-09T12:00:00.000Z')
const LATER = '2026-12-09T12:00:30.000Z'

function cue(placeId: unknown, residentId: unknown, until: unknown = LATER) {
  return { place_id: placeId, resident_id: residentId, handle: 'leafwalker', listening_until: until }
}

test('the ear keeps only listening rows with real ids and a real end time', () => {
  const rows = normalizeListening({
    line_marker: '7',
    listening: [
      cue(12, 7),
      cue(0, 7),
      cue(12, -1),
      cue('12', 7),
      cue(12, 7.5),
      cue(12, 8, null),
      cue(12, 9, 'not a time'),
      'not a row',
      null,
    ],
  })
  assert.deepEqual(rows, [{ placeId: 12, residentId: 7, untilMs: Date.parse(LATER) }])
  assert.ok(Object.isFrozen(rows))
  assert.ok(Object.isFrozen(rows?.[0]))
  assert.equal(normalizeListening({ listening: Array.from({ length: 250 }, (_, i) => cue(1, i + 1)) })?.length, 200)
  for (const bad of [null, undefined, [], 'x', {}, { listening: null }, { listening: {} }]) {
    assert.equal(normalizeListening(bad), null, JSON.stringify(bad))
  }
  assert.deepEqual(normalizeListening({ listening: [] }), [])
})

test('an ear shows only for the same resident in the place it stands in, until its cue ends', () => {
  const rows = normalizeListening({ listening: [cue(12, 7)] }) ?? []
  assert.equal(listeningEarShows(rows, 7, 12, NOW_MS), true)
  assert.equal(listeningEarShows(rows, 7, 11, NOW_MS), false, 'a resident shown in another room gets no ear')
  assert.equal(listeningEarShows(rows, 8, 12, NOW_MS), false)
  assert.equal(listeningEarShows(rows, 7, null, NOW_MS), false)
  assert.equal(listeningEarShows(rows, 7, 12, Date.parse(LATER)), false, 'gone when listening_until passes')
  assert.equal(listeningEarShows([], 7, 12, NOW_MS), false)
})

test('the ear knows when the next cue ends and what a human could see', () => {
  const rows = normalizeListening({
    listening: [cue(12, 7, LATER), cue(11, 8, '2026-12-09T12:00:10.000Z'), cue(11, 9, '2026-12-09T11:59:00.000Z')],
  }) ?? []
  assert.equal(nextListeningEndMs(rows, NOW_MS), Date.parse('2026-12-09T12:00:10.000Z'))
  assert.equal(nextListeningEndMs(rows, Date.parse(LATER)), null)
  assert.equal(listeningEarKey(rows, NOW_MS), '11:8,12:7')
  const moved = normalizeListening({
    listening: [cue(12, 7, '2026-12-09T12:05:00.000Z'), cue(11, 8, '2026-12-09T12:00:10.000Z')],
  }) ?? []
  assert.equal(listeningEarKey(moved, NOW_MS), listeningEarKey(rows, NOW_MS),
    'a later end time alone changes nothing a human sees')
})

test('the helpers are injected into the browser program', () => {
  for (const helper of ['normalizeListening', 'listeningEarShows', 'nextListeningEndMs', 'listeningEarKey']) {
    assert.match(WINDOW_JS, new RegExp('const ' + helper + ' = '), helper)
  }
  assert.ok(WINDOW_JS.includes(PART_53_LISTENING))
})

test('only the Place view checks, never a hidden tab, and a failed check removes every ear', () => {
  assert.match(PART_53_LISTENING, /function listeningEarActive\(\) \{\s+return state\.view === 'place' && !document\.hidden\s+\}/u)
  assert.match(PART_53_LISTENING, /readTalkNowJson\(/u, 'the ear shares Talk\'s one read of GET /api/talk/now')
  assert.doesNotMatch(PART_53_LISTENING, /fetch\(/u, 'the ear makes no read of its own')
  // Decision 129's place_marker refresh belongs to Talk; the Place view must not start it.
  assert.doesNotMatch(PART_53_LISTENING, /placeMarker|place_marker|refreshCity|talkCityViewIsBehind/u)
  assert.match(PART_53_LISTENING, /if \(!rows\) \{[\s\S]*?listeningFailures \+= 1[\s\S]*?setListening\(NO_LISTENING\)/u)
  assert.match(WINDOW_JS, /syncTalkTimer\(\)\s+syncListeningTimer\(\)/u, 'every render settles the ear timer')
})

test('the ear is a still glyph with a text label, drawn only after the quiet check', () => {
  assert.match(PART_53_LISTENING, /setAttribute\('role', 'img'\)/u)
  assert.match(PART_53_LISTENING, /setAttribute\('aria-label', 'Listening'\)/u)
  assert.match(PART_53_LISTENING, /ear\.title = 'Listening'/u)
  const rule = /\.listening-ear \{[^}]*\}/u.exec(WINDOW_CSS)?.[0] ?? ''
  assert.match(rule, /animation: none;/u)
  assert.match(rule, /transition: none;/u)
  const people = PART_28_PEOPLE_AND_DETAIL_LINKS
  const quiet = people.indexOf('if (isQuietPlace(residentPlace))')
  const ear = people.indexOf('listeningEarNode(')
  assert.ok(quiet > 0 && ear > quiet, 'a quiet room returns its notice before any ear is drawn')
})
