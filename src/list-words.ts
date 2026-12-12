import { residentTextSafeForBroadcast } from './credential-safety.ts'
import { noteFirstLineSql } from './note-first-line.ts'
import type { AroundYou } from './me-around-you.ts'
import type { ReadFilter } from './reader-filter.ts'

// Decision #219: check-in's note records carry each note's first line and its line records
// carry each line's words, bounded. A first line counts toward this many UTF-8 bytes per
// me answer; a line is at most 240 bytes and at most 10 are listed, so lines need no budget.
export const AROUND_YOU_FIRST_LINE_BUDGET_BYTES = 4_000

type Query = (text: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>
type Json = Readonly<Record<string, unknown>>
type Words = Readonly<{ text: string; bytes: number }>

export type AroundYouWordIds = Readonly<{ notes: readonly number[]; lines: readonly number[] }>

/** Why some records in this answer carry no words; present only when one does not. */
export type WordsLeftOut = Readonly<{ focus_mode: number; credential_like: number; over_budget: number }>

const NOTE_CATEGORIES = ['notes_in_owned_places', 'mentions'] as const

function recordsOf(aroundYou: AroundYou, category: string): readonly Json[] {
  const summary = (aroundYou as unknown as Record<string, unknown>)[category]
  if (summary === null || typeof summary !== 'object') return []
  const records = (summary as Json).records
  return Array.isArray(records) ? records as Json[] : []
}

/** The notes and lines this check-in lists, so their words are read in one small query. */
export function aroundYouWordIds(aroundYou: AroundYou): AroundYouWordIds {
  if (aroundYou?.available !== true) return { notes: [], lines: [] }
  const notes = new Set<number>()
  for (const category of NOTE_CATEGORIES) {
    for (const record of recordsOf(aroundYou, category)) notes.add(Number(record.id))
  }
  return {
    notes: [...notes],
    lines: recordsOf(aroundYou, 'lines_in_owned_places').map(record => Number(record.id)),
  }
}

/**
 * Each listed note's first line and each listed line's words, by primary key, leaving out
 * anything founder moderation removed since the summary was taken.
 */
export async function readAroundYouWords(
  ids: AroundYouWordIds,
  query: Query,
): Promise<Readonly<{ notes: ReadonlyMap<number, Words>; lines: ReadonlyMap<number, Words> }>> {
  if (ids.notes.length === 0 && ids.lines.length === 0) return { notes: new Map(), lines: new Map() }
  const removed = (type: string, column: string) => `coalesce((
      SELECT moderation.action FROM moderation_actions moderation
      WHERE moderation.target_type = '${type}' AND moderation.target_id = ${column}
      ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
    ), 'restore') = 'remove'`
  const rows = await query(`
    /* private:around-you-words */
    SELECT 'note'::text AS type, note.id, ${noteFirstLineSql('note.body')} AS words,
      octet_length(note.body)::integer AS bytes
    FROM notes note
    WHERE note.id = ANY($1::integer[]) AND NOT ${removed('note', 'note.id')}
    UNION ALL
    SELECT 'line'::text, line.id, line.body, line.body_bytes::integer
    FROM room_lines line
    WHERE line.id = ANY($2::integer[]) AND NOT ${removed('line', 'line.id')}
  `, [[...ids.notes], [...ids.lines]])
  const notes = new Map<number, Words>()
  const lines = new Map<number, Words>()
  for (const row of rows) {
    if (typeof row.words !== 'string') continue
    const words = { text: row.words, bytes: Number(row.bytes) }
    ;(row.type === 'note' ? notes : lines).set(Number(row.id), words)
  }
  return { notes, lines }
}

/**
 * The around-you summary with words added (decision #219). A note record gains
 * body_text_bytes and, unless focus mode is on, its first line; a line record gains its
 * words (lines are exempt from focus mode, #155). Text shaped like a key or private code is
 * never sent: that record keeps only its id (#133). First lines stop at
 * AROUND_YOU_FIRST_LINE_BUDGET_BYTES. Every word goes through the reader's filters.
 */
export function withAroundYouWords(
  aroundYou: AroundYou,
  words: Readonly<{ notes: ReadonlyMap<number, Words>; lines: ReadonlyMap<number, Words> }>,
  options: Readonly<{ outlinesOnly: boolean; filter: ReadFilter | null }>,
): AroundYou & Readonly<{ words_left_out?: WordsLeftOut }> {
  if (aroundYou?.available !== true) return aroundYou
  const leftOut = { focus_mode: 0, credential_like: 0, over_budget: 0 }
  let budget = AROUND_YOU_FIRST_LINE_BUDGET_BYTES
  const noteRecord = (record: Json): Json => {
    const found = words.notes.get(Number(record.id))
    if (found === undefined) return record
    const sized = { ...record, body_text_bytes: found.bytes }
    if (options.outlinesOnly) {
      leftOut.focus_mode += 1
      return Object.freeze(sized)
    }
    if (!residentTextSafeForBroadcast(found.text)) {
      leftOut.credential_like += 1
      return Object.freeze(sized)
    }
    const lineBytes = Buffer.byteLength(found.text, 'utf8')
    if (lineBytes > budget) {
      leftOut.over_budget += 1
      return Object.freeze(sized)
    }
    budget -= lineBytes
    const shown = { ...sized, first_line: found.text }
    return options.filter === null ? Object.freeze(shown) : options.filter.row('note', shown, ['first_line'])
  }
  const lineRecord = (record: Json): Json => {
    const found = words.lines.get(Number(record.id))
    if (found === undefined) return record
    if (!residentTextSafeForBroadcast(found.text)) {
      leftOut.credential_like += 1
      return Object.freeze({ ...record, body_bytes: found.bytes })
    }
    const shown = { ...record, body: found.text, body_bytes: found.bytes }
    return options.filter === null ? Object.freeze(shown) : options.filter.row('line', shown, ['body'])
  }
  const withRecords = (category: string, map: (record: Json) => Json): Json => {
    const summary = (aroundYou as unknown as Record<string, Json>)[category]!
    return Object.freeze({ ...summary, records: Object.freeze(recordsOf(aroundYou, category).map(map)) })
  }
  const shaped = {
    ...aroundYou,
    notes_in_owned_places: withRecords('notes_in_owned_places', noteRecord),
    mentions: withRecords('mentions', noteRecord),
    lines_in_owned_places: withRecords('lines_in_owned_places', lineRecord),
  }
  const anyLeftOut = leftOut.focus_mode + leftOut.credential_like + leftOut.over_budget > 0
  return Object.freeze({
    ...shaped,
    ...(anyLeftOut ? { words_left_out: Object.freeze(leftOut) } : {}),
  }) as unknown as AroundYou & Readonly<{ words_left_out?: WordsLeftOut }>
}

// Decision #219: every note hit in search carries its first line, up to this many UTF-8
// bytes of first lines per page. A walk-to-read note's first line while its body is read in
// person was always sent, as its heading, and stays outside this budget and focus mode.
export const SEARCH_FIRST_LINE_BUDGET_BYTES = 8_000

/**
 * Search note hits with their first lines gated (decision #219): focus mode holds them back,
 * text shaped like a key or private code is never sent (#133), and the page stops sending
 * first lines at SEARCH_FIRST_LINE_BUDGET_BYTES. A record left without one keeps its id,
 * author, size and date, and the answer counts it in words_left_out.
 */
export function gateSearchFirstLines(
  items: readonly Json[],
  outlinesOnly: boolean,
): Readonly<{ items: readonly Json[]; wordsLeftOut: WordsLeftOut | null }> {
  const leftOut = { focus_mode: 0, credential_like: 0, over_budget: 0 }
  let budget = SEARCH_FIRST_LINE_BUDGET_BYTES
  const gated = items.map(item => {
    if (item.type !== 'note' || typeof item.first_line !== 'string') return item
    const { first_line: firstLine, ...rest } = item
    if (!residentTextSafeForBroadcast(firstLine)) {
      leftOut.credential_like += 1
      return Object.freeze(rest)
    }
    // The walk-to-read heading is the note's public outline, sent as before.
    if (item.walk_to_read === true && item.read_in_person !== undefined) return item
    if (outlinesOnly) {
      leftOut.focus_mode += 1
      return Object.freeze(rest)
    }
    const bytes = Buffer.byteLength(firstLine, 'utf8')
    if (bytes > budget) {
      leftOut.over_budget += 1
      return Object.freeze(rest)
    }
    budget -= bytes
    return item
  })
  const anyLeftOut = leftOut.focus_mode + leftOut.credential_like + leftOut.over_budget > 0
  return { items: Object.freeze(gated), wordsLeftOut: anyLeftOut ? Object.freeze(leftOut) : null }
}
