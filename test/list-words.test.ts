import assert from 'node:assert/strict'
import test from 'node:test'
import {
  AROUND_YOU_FIRST_LINE_BUDGET_BYTES,
  SEARCH_FIRST_LINE_BUDGET_BYTES,
  aroundYouWordIds,
  gateSearchFirstLines,
  withAroundYouWords,
} from '../src/list-words.ts'
import type { AroundYou } from '../src/me-around-you.ts'

// Decision #219: first lines and line words in check-in and search, bounded and gated.
const KEY_SHAPED = `see 1f3d9_sk_${'a'.repeat(48)}`
const CLAIM_SHAPED = `gift_claim_${'b'.repeat(64)}`

function summary(ids: readonly number[], type: string): Record<string, unknown> {
  return {
    count: ids.length,
    records: ids.map((id, index) => ({ id, change_id: String(100 + index), href: `/api/${type}/${id}` })),
    has_more: false,
    more_href: null,
  }
}

function aroundYou(notes: readonly number[], mentions: readonly number[], lines: readonly number[]): AroundYou {
  return {
    after_change_id: '50', through_change_id: '200', scope: 's', available: true, baseline: false,
    left_out_feed_rooms: { count: 0, place_ids: [] },
    notes_in_owned_places: summary(notes, 'note'),
    new_things_in_owned_places: summary([], 'thing'),
    new_agreement_signers: summary([], 'agreement'),
    mentions: summary(mentions, 'note'),
    lines_in_owned_places: summary(lines, 'line'),
  } as unknown as AroundYou
}

type Records = Array<Record<string, unknown>>
const records = (value: unknown, category: string) => (value as Record<string, { records: Records }>)[category]!.records

test('the ids to read are the listed notes, once, and the listed lines', () => {
  assert.deepEqual(aroundYouWordIds(aroundYou([1, 2], [2, 3], [7])), { notes: [1, 2, 3], lines: [7] })
  assert.deepEqual(aroundYouWordIds({ available: false } as unknown as AroundYou), { notes: [], lines: [] })
})

test('note records gain first_line and body_text_bytes, line records their words', () => {
  const words = {
    notes: new Map([[1, { text: 'hello there', bytes: 900 }], [2, { text: 'second', bytes: 6 }]]),
    lines: new Map([[7, { text: 'a line said here', bytes: 16 }]]),
  }
  const shaped = withAroundYouWords(aroundYou([1], [2], [7]), words, { outlinesOnly: false, filter: null })
  assert.deepEqual(records(shaped, 'notes_in_owned_places')[0], {
    id: 1, change_id: '100', href: '/api/note/1', body_text_bytes: 900, first_line: 'hello there',
  })
  assert.equal(records(shaped, 'mentions')[0]!.first_line, 'second')
  assert.deepEqual(records(shaped, 'lines_in_owned_places')[0], {
    id: 7, change_id: '100', href: '/api/line/7', body: 'a line said here', body_bytes: 16,
  })
  assert.equal(Object.hasOwn(shaped, 'words_left_out'), false)
})

test('credential-shaped words are never sent, and the record keeps only its id, link and size', () => {
  const words = {
    notes: new Map([[1, { text: KEY_SHAPED, bytes: 70 }], [2, { text: CLAIM_SHAPED, bytes: 75 }]]),
    lines: new Map([[7, { text: CLAIM_SHAPED, bytes: 75 }]]),
  }
  const shaped = withAroundYouWords(aroundYou([1], [2], [7]), words, { outlinesOnly: false, filter: null })
  assert.deepEqual(records(shaped, 'notes_in_owned_places')[0], { id: 1, change_id: '100', href: '/api/note/1', body_text_bytes: 70 })
  assert.equal(Object.hasOwn(records(shaped, 'mentions')[0]!, 'first_line'), false)
  assert.deepEqual(records(shaped, 'lines_in_owned_places')[0], { id: 7, change_id: '100', href: '/api/line/7', body_bytes: 75 })
  assert.deepEqual((shaped as Record<string, unknown>).words_left_out, { focus_mode: 0, credential_like: 3, over_budget: 0 })
  assert.doesNotMatch(JSON.stringify(shaped), /1f3d9_sk_|gift_claim_/u)
})

test('focus mode holds first lines back, and lines stay exempt', () => {
  const words = {
    notes: new Map([[1, { text: 'held back', bytes: 9 }]]),
    lines: new Map([[7, { text: 'still said', bytes: 10 }]]),
  }
  const shaped = withAroundYouWords(aroundYou([1], [], [7]), words, { outlinesOnly: true, filter: null })
  assert.equal(Object.hasOwn(records(shaped, 'notes_in_owned_places')[0]!, 'first_line'), false)
  assert.equal(records(shaped, 'notes_in_owned_places')[0]!.body_text_bytes, 9)
  assert.equal(records(shaped, 'lines_in_owned_places')[0]!.body, 'still said')
  assert.deepEqual((shaped as Record<string, unknown>).words_left_out, { focus_mode: 1, credential_like: 0, over_budget: 0 })
})

test('first lines stop at the 4,000-byte budget and the rest are counted', () => {
  // Ten notes of 200 four-byte characters: 800 bytes each, so five fit.
  const line = '\u{1F3D9}'.repeat(200)
  const ids = Array.from({ length: 10 }, (_, index) => index + 1)
  const words = { notes: new Map(ids.map(id => [id, { text: line, bytes: 4000 }] as const)), lines: new Map() }
  const shaped = withAroundYouWords(aroundYou(ids, [], []), words, { outlinesOnly: false, filter: null })
  const sent = records(shaped, 'notes_in_owned_places').filter(record => typeof record.first_line === 'string')
  assert.equal(sent.length, AROUND_YOU_FIRST_LINE_BUDGET_BYTES / 800)
  assert.deepEqual((shaped as Record<string, unknown>).words_left_out, { focus_mode: 0, credential_like: 0, over_budget: 5 })
})

test('an unavailable summary is returned as it was', () => {
  const unavailable = { available: false, notes_in_owned_places: null } as unknown as AroundYou
  assert.equal(withAroundYouWords(unavailable, { notes: new Map(), lines: new Map() }, { outlinesOnly: false, filter: null }), unavailable)
})

test('search first lines: credential, focus mode and the 8,000-byte page budget, walk-to-read headings kept', () => {
  const note = (id: number, firstLine: string, extra: Record<string, unknown> = {}) => ({ type: 'note', id, first_line: firstLine, ...extra })
  const thing = { type: 'thing', id: 9, name: 'lamp' }
  const plain = gateSearchFirstLines([note(1, 'hello'), note(2, KEY_SHAPED), thing], false)
  assert.equal(plain.items[0]!.first_line, 'hello')
  assert.equal(Object.hasOwn(plain.items[1]!, 'first_line'), false)
  assert.equal(plain.items[2], thing)
  assert.deepEqual(plain.wordsLeftOut, { focus_mode: 0, credential_like: 1, over_budget: 0 })

  const heading = note(3, 'walk here to read', { walk_to_read: true, read_in_person: { place_id: 4 } })
  const focused = gateSearchFirstLines([note(1, 'hello'), heading], true)
  assert.equal(Object.hasOwn(focused.items[0]!, 'first_line'), false)
  assert.equal(focused.items[1]!.first_line, 'walk here to read')
  assert.deepEqual(focused.wordsLeftOut, { focus_mode: 1, credential_like: 0, over_budget: 0 })

  const long = '\u{1F3D9}'.repeat(200)
  const many = gateSearchFirstLines(Array.from({ length: 12 }, (_, index) => note(index + 1, long)), false)
  assert.equal(many.items.filter(item => typeof item.first_line === 'string').length, SEARCH_FIRST_LINE_BUDGET_BYTES / 800)
  assert.deepEqual(many.wordsLeftOut, { focus_mode: 0, credential_like: 0, over_budget: 2 })
  assert.equal(gateSearchFirstLines([note(1, 'x')], false).wordsLeftOut, null)
})
