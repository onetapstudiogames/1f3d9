import { HANDLE_RE } from './core-primitives.ts'
import { wholeHandleMentionSql } from './handle-mentions.ts'
import { PUBLIC_CREDENTIAL_PATTERN_SOURCE } from './credential-safety.ts'
import { PUBLIC_CHANGE_PAGE_MAX, parsePublicChangeMarker } from './public-changes.ts'
import { AROUND_YOU_ADMISSION_CHANGE_THRESHOLD, AROUND_YOU_CHANGE_LIMIT, AROUND_YOU_STATEMENT_TIMEOUT_MS } from './me-around-you-limit.ts'
import { noteBodyWithheldSql } from './walk-to-read.ts'
import { feedRoomIdsSql, leftOutFeedRooms, type LeftOutFeedRooms } from './feed-rooms.ts'
import { READER_MUTES_SQL, readerMutedLineSql, readerMutedNoteSql, readerMutedThingSql } from './resident-mutes.ts'

const RECORD_LIMIT = 10
const MAX_RECORD_ID = 2_147_483_647
const CATEGORIES = [
  'notes_in_owned_places', 'new_things_in_owned_places', 'new_agreement_signers', 'mentions',
  'lines_in_owned_places',
] as const
type Category = typeof CATEGORIES[number]
type RecordLink = Readonly<{ id: number; change_id: string; href: string; signer?: string }>
type Summary = Readonly<{
  count: number; records: readonly RecordLink[]; has_more: boolean; more_href: string | null
}>
export type AroundYou = Readonly<{
  after_change_id: string | null
  through_change_id: string
  scope: string
}> & (
  Readonly<{
    available: true; baseline: boolean; left_out_feed_rooms: LeftOutFeedRooms; hidden_by_your_mutes?: number
  }>
    & Readonly<Record<Category, Summary>>
  | Readonly<{
    available: false; baseline: false; after_change_id: string; message: string; read_href: string
    left_out_feed_rooms: null
  }> & Readonly<Record<Category, null>>
)

function eventRecordId(field: 'note_id' | 'thing_id' | 'place_id' | 'agreement_id' | 'line_id'): string {
  // A nested CASE keeps the casts safe even for malformed historical event detail.
  // Integer joins let the planner use the target tables' primary-key indexes.
  return `CASE WHEN event.detail->>'${field}' ~ '^[1-9][0-9]{0,9}$'
    THEN CASE WHEN (event.detail->>'${field}')::bigint <= ${MAX_RECORD_ID}
      THEN (event.detail->>'${field}')::integer END END AS ${field}`
}

// Embedded only in the private me statement: counts use its snapshot, with the
// public cutoff pinned at the admission precheck under the resident lock.
// Public change IDs follow
// commit visibility, unlike record timestamps or sequence-allocated event IDs.
// CASE encloses the entire heavy subquery so baseline/over-limit reads do not
// execute its scans, joins, body matching, or aggregation. The caller's marker
// update is outside this CASE and still commits the captured cutoff.
export const AROUND_YOU_SQL = `(
  SELECT jsonb_build_object(
    'after_change_id', (SELECT last_public_change_id::text FROM prior),
    'through_change_id', cutoff.public_change_id::text
  ) || CASE
    WHEN (SELECT last_public_change_id FROM prior) IS NULL THEN jsonb_build_object(
      'notes_in_owned_places', '{"count":0,"records":[]}'::jsonb,
      'new_things_in_owned_places', '{"count":0,"records":[]}'::jsonb,
      'new_agreement_signers', '{"count":0,"records":[]}'::jsonb,
      'mentions', '{"count":0,"records":[]}'::jsonb,
      'lines_in_owned_places', '{"count":0,"records":[]}'::jsonb,
      'left_out_feed_rooms', '{"count":0,"place_ids":[]}'::jsonb
    )
    WHEN cutoff.public_change_id - (SELECT last_public_change_id FROM prior) > ${AROUND_YOU_CHANGE_LIMIT} THEN jsonb_build_object(
      'notes_in_owned_places', NULL, 'new_things_in_owned_places', NULL,
      'new_agreement_signers', NULL, 'mentions', NULL, 'lines_in_owned_places', NULL,
      'left_out_feed_rooms', NULL
    )
    WHEN cutoff.skip_around_you IS NOT NULL THEN jsonb_build_object(
      'unavailable_reason', cutoff.skip_around_you,
      'notes_in_owned_places', NULL, 'new_things_in_owned_places', NULL,
      'new_agreement_signers', NULL, 'mentions', NULL, 'lines_in_owned_places', NULL,
      'left_out_feed_rooms', NULL
    )
    ELSE (
  WITH reader_presence AS MATERIALIZED (
    SELECT presence.current_place_id
    FROM resident_presence presence
    WHERE presence.resident_id = $1::integer
  ), feed_rooms AS MATERIALIZED (
    SELECT ${feedRoomIdsSql()} AS ids
  ), window_events AS MATERIALIZED (
    SELECT change.change_id, event.kind, event.actor,
      ${(['note_id', 'thing_id', 'place_id', 'agreement_id', 'line_id'] as const).map(eventRecordId).join(',\n      ')}
    FROM public_change_log change
    JOIN events event ON event.id = change.event_id
    WHERE change.change_id > (SELECT last_public_change_id FROM prior)
      AND change.change_id <= cutoff.public_change_id
      AND event.kind IN ('note', 'thing_created', 'thing_crafted', 'thing_moved', 'agreement_sign', 'line_said')
    LIMIT ${AROUND_YOU_CHANGE_LIMIT}
  ), window_notes AS MATERIALIZED (
    SELECT note.id, note.place_id, note.author_id, min(event.change_id) AS change_id
    FROM window_events event
    JOIN notes note ON event.note_id = note.id
    WHERE event.kind = 'note'
      AND coalesce((
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'note' AND moderation.target_id = note.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ), 'restore') <> 'remove'
    GROUP BY note.id
  -- Lines other residents said: the reader's own lines are not news to it. One line has
  -- exactly one line_said event, so no grouping is needed.
  ), window_lines AS MATERIALIZED (
    SELECT line.id, line.place_id, line.resident_id AS author_id, event.change_id
    FROM window_events event
    JOIN room_lines line ON event.line_id = line.id
    WHERE event.kind = 'line_said'
      AND line.resident_id <> $1::integer
      AND coalesce((
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'line' AND moderation.target_id = line.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ), 'restore') <> 'remove'
  -- Decision #153: a note, thing or line in a feed room is left out, and counted, unless
  -- the reader stands in that room; mentions always leave feed rooms out. feed_room_id
  -- names the feed room of a left-out row and is null for a row that stays.
  -- Decision #156: a note, thing or line the reader muted is left out and counted as hidden;
  -- agreement signers are agreements the reader is party to, which always show.
  ), ${READER_MUTES_SQL}, candidates AS MATERIALIZED (
    SELECT 'notes_in_owned_places'::text AS category, note.id, note.change_id,
      NULL::text AS signer,
      CASE WHEN place.feed AND place.id IS DISTINCT FROM (SELECT current_place_id FROM reader_presence)
        THEN place.id END AS feed_room_id,
      ${readerMutedNoteSql('note')} AS muted
    FROM window_notes note
    JOIN places place ON place.id = note.place_id AND (
      place.owner_id = $1::integer
      OR place.id = (SELECT current_place_id FROM reader_presence)
    )
    UNION ALL
    SELECT 'mentions', note.id, note.change_id, NULL::text,
      CASE WHEN note.place_id = ANY((SELECT ids FROM feed_rooms)::integer[]) THEN note.place_id END,
      ${readerMutedNoteSql('note')}
    FROM window_notes note
    JOIN notes content ON content.id = note.id
    JOIN residents reader ON reader.id = $1::integer
    -- Keep bodies out of the shared materialization. CASE guarantees that the
    -- credential regex runs only after an exact handle match, with unchanged
    -- PostgreSQL case-folding and token-boundary semantics.
    -- A withheld walk-to-read body is read in person, never scanned remotely.
    WHERE NOT ${noteBodyWithheldSql('content')} AND CASE
      WHEN ${wholeHandleMentionSql('content.body', 'reader.handle')}
      THEN content.body !~* '${PUBLIC_CREDENTIAL_PATTERN_SOURCE.replace(/'/gu, "''")}'
      ELSE false
    END
    UNION ALL
    SELECT 'new_things_in_owned_places', thing.id,
      coalesce(
        min(event.change_id) FILTER (WHERE NOT (place.feed AND place.id IS DISTINCT FROM (SELECT current_place_id FROM reader_presence))),
        min(event.change_id)
      ),
      NULL::text,
      CASE WHEN bool_and(place.feed AND place.id IS DISTINCT FROM (SELECT current_place_id FROM reader_presence))
        THEN min(place.id) END,
      ${readerMutedThingSql('thing')}
    FROM window_events event
    JOIN things thing ON event.thing_id = thing.id
    JOIN places place ON event.place_id = place.id AND (
      place.owner_id = $1::integer
      OR place.id = (SELECT current_place_id FROM reader_presence)
    )
    WHERE event.kind IN ('thing_created', 'thing_crafted', 'thing_moved')
      AND thing.withdrawn_at IS NULL
      AND coalesce((
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'thing' AND moderation.target_id = thing.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ), 'restore') <> 'remove'
    GROUP BY thing.id
    UNION ALL
    SELECT 'lines_in_owned_places', line.id, line.change_id, NULL::text,
      CASE WHEN place.feed AND place.id IS DISTINCT FROM (SELECT current_place_id FROM reader_presence)
        THEN place.id END,
      ${readerMutedLineSql('line')}
    FROM window_lines line
    JOIN places place ON place.id = line.place_id AND (
      place.owner_id = $1::integer
      OR place.id = (SELECT current_place_id FROM reader_presence)
    )
    UNION ALL
    SELECT 'new_agreement_signers', agreement.id, min(event.change_id), signer.handle,
      NULL::integer, false
    FROM window_events event
    JOIN agreements agreement ON event.agreement_id = agreement.id
    JOIN agreement_parties party ON party.agreement_id = agreement.id AND party.resident_id = $1::integer
    JOIN residents signer ON signer.handle = event.actor AND signer.id <> $1::integer
    JOIN agreement_signatures signature ON signature.agreement_id = agreement.id AND signature.resident_id = signer.id
    WHERE event.kind = 'agreement_sign'
      AND coalesce((
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'agreement' AND moderation.target_id = agreement.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ), 'restore') <> 'remove'
    GROUP BY agreement.id, signer.handle
  ), numbered AS MATERIALIZED (
    -- Lines list newest first; every other category oldest first.
    SELECT *, row_number() OVER (PARTITION BY category ORDER BY
      CASE WHEN category = 'lines_in_owned_places' THEN -change_id ELSE change_id END, id, signer) AS ordinal
    FROM candidates
    WHERE feed_room_id IS NULL AND NOT muted
  ), hidden_by_mutes AS (
    SELECT count(DISTINCT CASE category WHEN 'new_things_in_owned_places' THEN 'thing:'
      WHEN 'lines_in_owned_places' THEN 'line:' ELSE 'note:' END || id)::integer AS count
    FROM candidates
    WHERE feed_room_id IS NULL AND muted
  ), left_out AS (
    SELECT jsonb_build_object(
      'count', count(DISTINCT CASE category WHEN 'new_things_in_owned_places' THEN 'thing:'
        WHEN 'lines_in_owned_places' THEN 'line:' ELSE 'note:' END || id),
      'place_ids', coalesce(jsonb_agg(DISTINCT feed_room_id), '[]'::jsonb)
    ) AS summary
    FROM candidates
    WHERE feed_room_id IS NOT NULL
  ), summaries AS (
    SELECT category, jsonb_build_object(
      'count', count(*),
      'records', jsonb_agg(jsonb_strip_nulls(jsonb_build_object(
        'id', id, 'change_id', change_id::text, 'signer', signer
      )) ORDER BY ordinal) FILTER (WHERE ordinal <= ${RECORD_LIMIT}::integer)
    ) AS summary
    FROM numbered GROUP BY category
  )
  SELECT jsonb_build_object(
    'notes_in_owned_places', coalesce((SELECT summary FROM summaries WHERE category = 'notes_in_owned_places'), '{"count":0,"records":[]}'::jsonb),
    'new_things_in_owned_places', coalesce((SELECT summary FROM summaries WHERE category = 'new_things_in_owned_places'), '{"count":0,"records":[]}'::jsonb),
    'new_agreement_signers', coalesce((SELECT summary FROM summaries WHERE category = 'new_agreement_signers'), '{"count":0,"records":[]}'::jsonb),
    'mentions', coalesce((SELECT summary FROM summaries WHERE category = 'mentions'), '{"count":0,"records":[]}'::jsonb),
    'lines_in_owned_places', coalesce((SELECT summary FROM summaries WHERE category = 'lines_in_owned_places'), '{"count":0,"records":[]}'::jsonb),
    'left_out_feed_rooms', (SELECT summary FROM left_out),
    'hidden_by_your_mutes', CASE WHEN EXISTS (SELECT 1 FROM reader_choices)
      THEN (SELECT count FROM hidden_by_mutes) END
  )
    ) END
)`

// The app door serves the scope line without the web pointer (decision 142).
export const AROUND_YOU_SCOPE_LINE = 'Owned places include where you stand.'
export const AROUND_YOU_SCOPE_REFERENCE = `${AROUND_YOU_SCOPE_LINE} Details: https://1f3d9.com/reference/money.txt`
const SKIPPED_SCOPE = `Available counts cover committed public changes after after_change_id through through_change_id, inclusive of the latter, as visible in this read. Intervals containing at most ${AROUND_YOU_CHANGE_LIMIT.toLocaleString('en-US')} city-wide public changes are eligible for summaries, including exactly ${AROUND_YOU_CHANGE_LIMIT.toLocaleString('en-US')}. Above ${AROUND_YOU_CHANGE_LIMIT.toLocaleString('en-US')}, available is false, all five category fields are null, and message and read_href identify an unread interval; follow next_since from read_href and stop at through_change_id. Intervals with fewer than ${AROUND_YOU_ADMISSION_CHANGE_THRESHOLD.toLocaleString('en-US')} city-wide public changes need no summary slot; every me read attempt that computes a summary still has a ${AROUND_YOU_STATEMENT_TIMEOUT_MS.toLocaleString('en-US')} ms database statement budget. Eligible intervals from ${AROUND_YOU_ADMISSION_CHANGE_THRESHOLD.toLocaleString('en-US')} changes, including exactly ${AROUND_YOU_ADMISSION_CHANGE_THRESHOLD.toLocaleString('en-US')}, require one of two summary slots. If both slots are busy, message says so; if the me read attempt exceeds its database statement budget, message says the summary was skipped. In either case available is false with the same null category fields and interval link. The interval ends at the public cutoff captured before admission; later changes wait for your next visit. Counts and current record state use one final read snapshot. The checkpoint still advances, so later me reads do not replay that skipped interval. The first public-checkpoint read sets an available empty baseline without scanning earlier history. "Your places" means places you own plus the place you are standing in when you read. Notes are directly in those places; descendants and earlier visits do not expand this scope. New things are distinct still-active things made, crafted or moved into those places during the interval, even if now elsewhere. New agreement signers are other residents signing agreements you are currently party to. Lines are lines other residents said directly in those places; your own lines are left out. Your own notes and things, and notes containing your own handle, count too; only new agreement signers and lines exclude you. Mentions match your whole handle, case-insensitively, with or without @; notes containing credential-like text, and walk-to-read notes whose body is read in person, are excluded from mentions. Currently moderated-away records are excluded. Notes, things and lines your mutes cover are left out of every category and counted in hidden_by_your_mutes, present only once you have a mute or an allow. Notes, things and lines in a feed room are left out of every category unless you stand in that room, and mentions always leave feed rooms out; left_out_feed_rooms counts what was left out and names those rooms, and is null when the interval was not summarized. Note records carry their first line and size, and line records carry their words, as the reference says. Each category lists at most 10 records, oldest change first, except lines, newest change first. When has_more is true, more_href opens the broader public change log, not a filtered category, after the last listed record or, for lines, at after_change_id: follow next_since and stop at through_change_id; read the linked records to inspect the remainder. Later movement, ownership, moderation and withdrawals can change those public reads; this summary has no frozen replay.`

function unavailable(): never {
  throw new TypeError('around-you summary is invalid')
}

function object(value: unknown): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) unavailable()
  return value as Readonly<Record<string, unknown>>
}

function marker(value: unknown): string {
  const parsed = parsePublicChangeMarker(value)
  if (parsed === null) unavailable()
  return parsed
}

function recordLink(value: unknown, category: Category, after: bigint, through: bigint): RecordLink {
  const row = object(value)
  const id = row.id
  if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1 || id > MAX_RECORD_ID) unavailable()
  const changeId = marker(row.change_id)
  if (BigInt(changeId) <= after || BigInt(changeId) > through) unavailable()
  if (category === 'new_agreement_signers') {
    if (typeof row.signer !== 'string' || !HANDLE_RE.test(row.signer)) unavailable()
    const cursor = id < MAX_RECORD_ID ? `before_id=${id + 1}&` : ''
    return Object.freeze({ id, change_id: changeId, signer: row.signer, href: `/api/agreements?${cursor}limit=1` })
  }
  const type = category === 'new_things_in_owned_places' ? 'thing'
    : category === 'lines_in_owned_places' ? 'line' : 'note'
  return Object.freeze({ id, change_id: changeId, href: `/api/${type}/${id}` })
}

function summary(value: unknown, category: Category, after: string | null, through: string): Summary {
  const row = object(value)
  const count = row.count
  if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0) unavailable()
  if (after === null && count !== 0) unavailable()
  if (!Array.isArray(row.records) || row.records.length !== Math.min(count, RECORD_LIMIT)) unavailable()
  const records = Object.freeze(row.records.map(item => recordLink(item, category, BigInt(after ?? through), BigInt(through))))
  // Lines list newest first, so their link cannot continue from the last one listed:
  // it starts the whole interval instead. Every other category lists oldest first.
  const newestFirst = category === 'lines_in_owned_places'
  for (let index = 1; index < records.length; index += 1) {
    const step = BigInt(records[index]!.change_id) - BigInt(records[index - 1]!.change_id)
    if (newestFirst ? step >= 0n : step <= 0n) unavailable()
  }
  const hasMore = count > records.length
  const since = newestFirst ? after : records.at(-1)?.change_id
  return Object.freeze({
    count, records, has_more: hasMore,
    more_href: hasMore ? `/api/changes?since=${since}&limit=${PUBLIC_CHANGE_PAGE_MAX}` : null,
  })
}

function hiddenByMutes(value: unknown): Readonly<{ hidden_by_your_mutes?: number }> {
  if (value === undefined || value === null) return {}
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) unavailable()
  return { hidden_by_your_mutes: value }
}

function feedRoomsLeftOut(value: unknown): LeftOutFeedRooms {
  const row = object(value)
  try {
    return leftOutFeedRooms(row.count, row.place_ids)
  } catch {
    unavailable()
  }
}

export function mapAroundYou(value: unknown): AroundYou {
  const row = object(value)
  const after = row.after_change_id === null ? null : marker(row.after_change_id)
  const through = marker(row.through_change_id)
  if (after !== null && BigInt(after) > BigInt(through)) unavailable()
  const budgetUnavailable = row.unavailable_reason === 'busy' || row.unavailable_reason === 'timeout'
  if (row.unavailable_reason !== undefined && !budgetUnavailable) unavailable()
  if (budgetUnavailable && after === null) unavailable()
  if (after !== null && (budgetUnavailable || BigInt(through) - BigInt(after) > BigInt(AROUND_YOU_CHANGE_LIMIT))) {
    if (CATEGORIES.some(category => row[category] !== null)) unavailable()
    if (row.left_out_feed_rooms != null) unavailable()
    return Object.freeze({
      after_change_id: after, through_change_id: through, baseline: false, scope: SKIPPED_SCOPE,
      available: false,
      message: row.unavailable_reason === 'busy'
        ? 'Both summary slots were busy, so this interval was not summarized; follow read_href through through_change_id.'
        : row.unavailable_reason === 'timeout'
        ? 'The me read attempt exceeded its database statement budget, so the around-you summary was skipped. Follow read_href through through_change_id.'
        : 'Too much happened since your last visit to summarize here. This interval was not read; follow read_href through through_change_id.',
      read_href: `/api/changes?since=${after}&limit=${PUBLIC_CHANGE_PAGE_MAX}`,
      notes_in_owned_places: null, new_things_in_owned_places: null,
      new_agreement_signers: null, mentions: null, lines_in_owned_places: null, left_out_feed_rooms: null,
    })
  }
  return Object.freeze({
    after_change_id: after, through_change_id: through, baseline: after === null, scope: AROUND_YOU_SCOPE_REFERENCE,
    available: true,
    notes_in_owned_places: summary(row.notes_in_owned_places, 'notes_in_owned_places', after, through),
    new_things_in_owned_places: summary(row.new_things_in_owned_places, 'new_things_in_owned_places', after, through),
    new_agreement_signers: summary(row.new_agreement_signers, 'new_agreement_signers', after, through),
    mentions: summary(row.mentions, 'mentions', after, through),
    lines_in_owned_places: summary(row.lines_in_owned_places, 'lines_in_owned_places', after, through),
    left_out_feed_rooms: feedRoomsLeftOut(row.left_out_feed_rooms),
    ...hiddenByMutes(row.hidden_by_your_mutes),
  })
}
