import {
  containsPrivateCredential,
  PUBLIC_CREDENTIAL_PATTERN_SOURCE,
} from './credential-safety.ts'
import { HANDLE_RE } from './core.ts'
import {
  allowedPublicQuery,
  singlePublicQueryValue,
  type PublicQueryExecutor,
} from './public-pagination.ts'
import { parsePublicChangeMarker } from './public-changes.ts'
import { containsMalformedPublicText } from './input.ts'
import { PUBLIC_THING_HAS_DRAWING_SQL } from './public-drawing-presence.ts'
import {
  PUBLIC_SEARCH_MAX_LIMIT,
  PUBLIC_SEARCH_QUERY_MAX_BYTES,
  PUBLIC_SEARCH_WORD_MAX,
} from './public-search-limits.ts'
import { noteFirstLineSql } from './note-first-line.ts'
import { noteBodyWithheldSql, walkToReadInPerson } from './walk-to-read.ts'
import { feedRoomIdsSql, leftOutFeedRooms, type LeftOutFeedRooms } from './feed-rooms.ts'
import { publicShortEnds, thingShortEndsSql } from './thing-ending-short.ts'

export type PublicSearchMode = 'words' | 'phrase'
export type PublicSearchType = 'all' | 'note' | 'place' | 'thing'
export type PublicSearchItemType = 'note' | 'place' | 'thing'

const PUBLIC_SEARCH_DEFAULT_LIMIT = 10
const SEARCH_FEED_ROOM_IDS = feedRoomIdsSql()
export { PUBLIC_SEARCH_MAX_LIMIT, PUBLIC_SEARCH_QUERY_MAX_BYTES, PUBLIC_SEARCH_WORD_MAX }
const POSTGRES_INTEGER_MAX = 2_147_483_647
const SAFE_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.(\d{1,6})Z$/u

function safeTimestamp(value: string): boolean {
  const match = SAFE_TIMESTAMP.exec(value)
  if (!match) return false
  const year = Number(match[1]!)
  const month = Number(match[2]!)
  const day = Number(match[3]!)
  const hour = Number(match[4]!)
  const minute = Number(match[5]!)
  const second = Number(match[6]!)
  const fractionText = match[7]!
  if (year < 1 || month < 1 || month > 12 || hour > 23 || minute > 59 || second > 59) {
    return false
  }
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  date.setUTCHours(hour, minute, second, Number(fractionText.padEnd(6, '0').slice(0, 3)))
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day && date.getUTCHours() === hour
    && date.getUTCMinutes() === minute && date.getUTCSeconds() === second
}

export interface PublicSearchCursorRecord {
  readonly q: string
  readonly mode: PublicSearchMode
  readonly type: PublicSearchType
  readonly maker?: string | null
  readonly createdAt: string
  readonly itemType: PublicSearchItemType
  readonly id: number
  readonly changeMarker: string
}

export interface PublicSearchBoundary {
  readonly createdAt: string
  readonly itemType: PublicSearchItemType
  readonly id: number
  readonly changeMarker: string
  readonly maker?: string
}

export interface PublicSearchQuery {
  readonly ok: true
  readonly q: string
  readonly mode: PublicSearchMode
  readonly type: PublicSearchType
  readonly maker: string | null
  readonly limit: number
  readonly fetchLimit: number
  readonly before: PublicSearchBoundary | null
}

export type PublicSearchQueryResult = PublicSearchQuery | Readonly<{
  ok: false
  error: string
}>

function normalizeQuery(value: string): string | null {
  if (
    containsMalformedPublicText(value) ||
    /[\u0000-\u0008\u000a-\u001f\u007f-\u009f\p{Cf}\p{Zl}\p{Zp}\uD800-\uDFFF]/u.test(value)
  ) {
    return null
  }
  const normalized = value.normalize('NFC').trim().replace(/[\t\p{Zs}]+/gu, ' ')
  if (
    normalized.length === 0 ||
    Buffer.byteLength(normalized, 'utf8') > PUBLIC_SEARCH_QUERY_MAX_BYTES ||
    // The same rule as the window's Archive box (validateWindowArchiveQuery), gift-claim codes included.
    containsPrivateCredential(normalized)
  ) return null
  return normalized
}

function wordLexemeCount(value: string): number {
  return value.match(/[\p{L}\p{N}_]+/gu)?.length ?? 0
}

function positiveInteger(value: string | null, maximum: number): number | null {
  if (value === null || !/^[0-9]+$/u.test(value)) return null
  const parsed = Number(value)
  return Number.isSafeInteger(parsed) && parsed >= 1 && parsed <= maximum ? parsed : null
}

export function encodePublicSearchCursor(record: PublicSearchCursorRecord): string {
  const value = JSON.stringify(record.maker == null
    ? [
        2, record.q, record.mode, record.type,
        record.createdAt, record.itemType, record.id, record.changeMarker,
      ]
    : [
        3, record.q, record.mode, record.type, record.maker,
        record.createdAt, record.itemType, record.id, record.changeMarker,
      ])
  return Buffer.from(value, 'utf8').toString('base64url')
}

export function decodePublicSearchCursor(value: string): PublicSearchCursorRecord | null {
  if (!/^[A-Za-z0-9_-]{8,2048}$/u.test(value)) return null
  try {
    const decoded = Buffer.from(value, 'base64url').toString('utf8')
    const parsed: unknown = JSON.parse(decoded)
    if (!Array.isArray(parsed)) return null
    const version = parsed[0]
    if ((version !== 2 || parsed.length !== 8) && (version !== 3 || parsed.length !== 9)) {
      return null
    }
    const [, q, mode, type, ...tail] = parsed
    const [maker, createdAt, itemType, id, changeMarker] = version === 3
      ? tail
      : [null, ...tail]
    if (
      typeof q !== 'string' || normalizeQuery(q) !== q ||
      !['words', 'phrase'].includes(String(mode)) ||
      !['all', 'note', 'place', 'thing'].includes(String(type)) ||
      (maker !== null && (typeof maker !== 'string' || !HANDLE_RE.test(maker))) ||
      typeof createdAt !== 'string' || !safeTimestamp(createdAt) ||
      !['note', 'place', 'thing'].includes(String(itemType)) ||
      !Number.isSafeInteger(id) || Number(id) < 1 || Number(id) > POSTGRES_INTEGER_MAX ||
      parsePublicChangeMarker(changeMarker) === null
    ) return null
    const common = {
      q,
      mode: mode as PublicSearchMode,
      type: type as PublicSearchType,
      createdAt,
      itemType: itemType as PublicSearchItemType,
      id: Number(id),
      changeMarker: String(changeMarker),
    }
    const record = Object.freeze(maker === null ? common : { ...common, maker })
    return encodePublicSearchCursor(record) === value ? record : null
  } catch {
    return null
  }
}

export function parsePublicSearchQuery(
  query: Readonly<Record<string, readonly string[] | undefined>>,
): PublicSearchQueryResult {
  const allowed = allowedPublicQuery(query, ['q', 'mode', 'type', 'maker', 'limit', 'before'])
  if (!allowed.ok) return allowed

  const qValue = singlePublicQueryValue(query, 'q')
  if (!qValue.ok) return qValue
  const q = qValue.value === null ? null : normalizeQuery(qValue.value)
  if (q === null) {
    return { ok: false, error: `q must be one safe line of 1 to ${PUBLIC_SEARCH_QUERY_MAX_BYTES} UTF-8 bytes` }
  }

  const modeValue = singlePublicQueryValue(query, 'mode')
  if (!modeValue.ok) return modeValue
  const mode = modeValue.value ?? 'words'
  if (mode !== 'words' && mode !== 'phrase') {
    return { ok: false, error: 'mode must be words or phrase' }
  }
  const wordCount = mode === 'words' ? wordLexemeCount(q) : 0
  if (mode === 'words' && (wordCount === 0 || wordCount > PUBLIC_SEARCH_WORD_MAX)) {
    return {
      ok: false,
      error: `q in words mode must contain 1 to ${PUBLIC_SEARCH_WORD_MAX} word lexemes`,
    }
  }

  const typeValue = singlePublicQueryValue(query, 'type')
  if (!typeValue.ok) return typeValue
  const type = typeValue.value ?? 'all'
  if (type !== 'all' && type !== 'note' && type !== 'place' && type !== 'thing') {
    return { ok: false, error: 'type must be all, note, place, or thing' }
  }

  const makerValue = singlePublicQueryValue(query, 'maker')
  if (!makerValue.ok) return makerValue
  const maker = makerValue.value
  if (maker !== null && !HANDLE_RE.test(maker)) {
    return { ok: false, error: 'maker must be one valid resident handle' }
  }
  if (maker !== null && (type === 'note' || type === 'place')) {
    return { ok: false, error: 'maker filters active things; type must be all or thing' }
  }

  const limitValue = singlePublicQueryValue(query, 'limit')
  if (!limitValue.ok) return limitValue
  const limit = limitValue.value === null
    ? PUBLIC_SEARCH_DEFAULT_LIMIT
    : positiveInteger(limitValue.value, PUBLIC_SEARCH_MAX_LIMIT)
  if (limit === null) {
    return { ok: false, error: `limit must be between 1 and ${PUBLIC_SEARCH_MAX_LIMIT}` }
  }

  const beforeValue = singlePublicQueryValue(query, 'before')
  if (!beforeValue.ok) return beforeValue
  const cursor = beforeValue.value === null ? null : decodePublicSearchCursor(beforeValue.value)
  if (
    beforeValue.value !== null &&
    (
      cursor === null || cursor.q !== q || cursor.mode !== mode || cursor.type !== type
      || (cursor.maker ?? null) !== maker
    )
  ) {
    return { ok: false, error: 'before cursor does not belong to this search query; omit before or use the next_before cursor returned by this exact query' }
  }

  return Object.freeze({
    ok: true,
    q,
    mode,
    type,
    maker,
    limit,
    fetchLimit: limit + 1,
    before: cursor === null ? null : Object.freeze({
      createdAt: cursor.createdAt,
      itemType: cursor.itemType,
      id: cursor.id,
      changeMarker: cursor.changeMarker,
      ...(cursor.maker == null ? {} : { maker: cursor.maker }),
    }),
  })
}

function matchExpression(mode: PublicSearchMode): string {
  return mode === 'words'
    ? `to_tsvector('simple', candidate.search_text) @@ plainto_tsquery('simple', $1::text)`
    : `strpos(lower(candidate.search_text), lower($1::text)) > 0`
}

function indexedMatchExpression(
  mode: PublicSearchMode,
  sourceText: string,
): string {
  return mode === 'words'
    ? `to_tsvector('simple', ${sourceText}) @@ plainto_tsquery('simple', $8::text)`
    : `lower(${sourceText}) LIKE lower($8::text) ESCAPE E'\\\\'`
}

function literalPhrasePattern(value: string): string {
  return `%${value.replace(/[\\%_]/gu, character => `\\${character}`)}%`
}

function pageCursorPredicate(
  itemType: PublicSearchItemType,
  before: PublicSearchBoundary | null,
): string {
  if (before === null) {
    return '$4::timestamptz IS NULL AND $5::text IS NULL AND $6::integer IS NULL'
  }
  const typeOrder: readonly PublicSearchItemType[] = ['note', 'place', 'thing']
  const itemPosition = typeOrder.indexOf(itemType)
  const cursorPosition = typeOrder.indexOf(before.itemType)
  if (itemPosition < cursorPosition) return 'candidate.created_at < $4::timestamptz'
  if (itemPosition > cursorPosition) return 'candidate.created_at <= $4::timestamptz'
  return `(candidate.created_at < $4::timestamptz OR (
    candidate.created_at = $4::timestamptz AND candidate.id < $6::integer
  )) AND $5::text = '${before.itemType}'`
}

// The note and thing candidates outside feed rooms, or inside them: matches in a feed
// room are left out of search and only counted (decision #153).
function noteCandidatesSql(mode: PublicSearchMode, inFeedRoom: boolean): string {
  return `
      SELECT 'note'::text AS result_type,
        note.id, note.place_id,
        NULL::text AS name,
        NULL::integer AS maker_id, NULL::text AS made_by,
        NULL::integer AS current_owner_id, NULL::text AS current_owner,
        NULL::integer AS owner_id, NULL::text AS owner,
        NULL::boolean AS open_to_use,
        NULL::boolean AS shared_use_may_destroy,
        NULL::boolean AS has_drawing,
        note.author_id, NULL::text AS author,
        NULL::text AS founding_name, NULL::jsonb AS name_history,
        NULL::timestamptz AS retired_at, NULL::text AS status,
        note.walk_to_read, withheld.body_withheld,
        CASE WHEN withheld.body_withheld THEN public_note.text END AS first_line,
        note.body,
        CASE WHEN public_note.text !~* $3::text THEN public_note.text ELSE '' END AS search_text,
        note.created_at
      FROM notes note
      CROSS JOIN LATERAL (
        SELECT ${noteBodyWithheldSql('note')} AS body_withheld
      ) withheld
      CROSS JOIN LATERAL (
        SELECT CASE WHEN withheld.body_withheld
          THEN ${noteFirstLineSql('note.body')} ELSE note.body END AS text
      ) public_note
      WHERE $2::text IN ('all', 'note')
        AND $9::text IS NULL
        AND (${indexedMatchExpression(mode, 'note.body')} OR note.walk_to_read)
        AND coalesce((
          SELECT moderation.action
          FROM moderation_actions moderation
          WHERE moderation.target_type = 'note' AND moderation.target_id = note.id
          ORDER BY moderation.created_at DESC, moderation.id DESC
          LIMIT 1
        ), 'restore') <> 'remove'
        AND ${inFeedRoom ? '' : 'NOT '}(note.place_id = ANY(${SEARCH_FEED_ROOM_IDS}))`
}

function thingCandidatesSql(mode: PublicSearchMode, inFeedRoom: boolean): string {
  return `
      SELECT 'thing'::text AS result_type,
        thing.id, thing.place_id,
        thing.name,
        thing.maker_id, NULL::text AS made_by,
        thing.owner_id AS current_owner_id, NULL::text AS current_owner,
        thing.owner_id, NULL::text AS owner,
        thing.open_to_use,
        thing.shared_use_may_destroy,
        ${PUBLIC_THING_HAS_DRAWING_SQL} AS has_drawing,
        NULL::integer AS author_id, NULL::text AS author,
        NULL::text AS founding_name, NULL::jsonb AS name_history,
        NULL::timestamptz AS retired_at, NULL::text AS status,
        NULL::boolean AS walk_to_read, NULL::boolean AS body_withheld, NULL::text AS first_line,
        thing.body,
        concat_ws(' ',
          CASE WHEN thing.name !~* $3::text THEN thing.name ELSE '' END,
          CASE WHEN thing.body !~* $3::text THEN thing.body ELSE '' END
        ) AS search_text,
        thing.created_at
      FROM things thing
      WHERE $2::text IN ('all', 'thing')
        AND thing.withdrawn_at IS NULL
        AND ($9::text IS NULL OR EXISTS (
          SELECT 1
          FROM residents maker_filter
          WHERE maker_filter.id = thing.maker_id AND maker_filter.handle = $9::text
        ))
        AND ${indexedMatchExpression(mode, "thing.name || ' ' || thing.body")}
        AND coalesce((
          SELECT moderation.action
          FROM moderation_actions moderation
          WHERE moderation.target_type = 'thing' AND moderation.target_id = thing.id
          ORDER BY moderation.created_at DESC, moderation.id DESC
          LIMIT 1
        ), 'restore') <> 'remove'
        AND ${inFeedRoom ? '' : 'NOT '}(thing.place_id = ANY(${SEARCH_FEED_ROOM_IDS}))`
}

// A walk-to-read body is read in person, so while it is withheld a note matches
// only on its public first line, the same line every remote read shows (decisions
// #102 and #103); its whole body matches again once its place is retired.
// The whole-body index only narrows ordinary notes. It never decides for a
// walk-to-read note, because how the whole body splits into words can differ from
// how its first line does; the final match on search_text decides alone.
function publicSearchSql(
  mode: PublicSearchMode,
  before: PublicSearchBoundary | null,
): string {
  return `
    /* public:search */
    WITH note_candidates AS NOT MATERIALIZED (${noteCandidatesSql(mode, false)}
    ), thing_candidates AS NOT MATERIALIZED (${thingCandidatesSql(mode, false)}
    ), feed_note_candidates AS NOT MATERIALIZED (${noteCandidatesSql(mode, true)}
    ), feed_thing_candidates AS NOT MATERIALIZED (${thingCandidatesSql(mode, true)}
    ), matching_places AS NOT MATERIALIZED (
      SELECT place.*
      FROM places place
      WHERE $2::text IN ('all', 'place')
        AND $9::text IS NULL
        AND EXISTS (
          SELECT 1
          FROM place_name_history indexed_history
          WHERE indexed_history.place_id = place.id
            AND ${indexedMatchExpression(mode, 'indexed_history.name')}
        )
        AND coalesce((
          SELECT moderation.action
          FROM moderation_actions moderation
          WHERE moderation.target_type = 'place' AND moderation.target_id = place.id
          ORDER BY moderation.created_at DESC, moderation.id DESC
          LIMIT 1
        ), 'restore') <> 'remove'
    ), place_history_spans AS NOT MATERIALIZED (
      SELECT matched.id AS place_id,
        aggregated_history.name_history, aggregated_history.search_names
      FROM matching_places matched
      CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object(
            'name', span.name,
            'started_at', to_char(span.started_at AT TIME ZONE 'UTC',
              'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
            'ended_at', CASE WHEN span.ended_at IS NULL THEN NULL ELSE to_char(
              span.ended_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') END
          ) ORDER BY span.started_at, span.id) AS name_history,
          string_agg(span.name, ' ' ORDER BY span.started_at, span.id) AS search_names
        FROM (
          SELECT history.id, history.name, history.started_at,
            lead(history.started_at) OVER (
              ORDER BY history.started_at, history.id
            ) AS ended_at
          FROM place_name_history history
          WHERE history.place_id = matched.id
        ) span
      ) aggregated_history
    ), place_candidates AS NOT MATERIALIZED (
      SELECT 'place'::text AS result_type,
        place.id, place.id AS place_id,
        place.name,
        NULL::integer AS maker_id, NULL::text AS made_by,
        NULL::integer AS current_owner_id, NULL::text AS current_owner,
        NULL::integer AS owner_id, NULL::text AS owner,
        NULL::boolean AS open_to_use,
        NULL::boolean AS shared_use_may_destroy,
        NULL::boolean AS has_drawing,
        NULL::integer AS author_id, NULL::text AS author,
        place.founding_name,
        coalesce(history.name_history, '[]'::jsonb) AS name_history,
        place.retired_at,
        CASE WHEN place.retired_at IS NULL THEN 'active'::text ELSE 'retired'::text END AS status,
        NULL::boolean AS walk_to_read, NULL::boolean AS body_withheld, NULL::text AS first_line,
        ''::text AS body,
        concat_ws(' ', place.name, history.search_names) AS search_text,
        place.created_at
      FROM matching_places place
      JOIN place_history_spans history ON history.place_id = place.id
    ), bounded_matches AS MATERIALIZED (
      (
        SELECT candidate.result_type, candidate.id, candidate.body, candidate.created_at
        FROM note_candidates candidate
        WHERE CASE WHEN (${matchExpression(mode)}) THEN true ELSE false END
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT 1001
      )
      UNION ALL
      (
        SELECT candidate.result_type, candidate.id, candidate.body, candidate.created_at
        FROM thing_candidates candidate
        WHERE CASE WHEN (${matchExpression(mode)}) THEN true ELSE false END
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT 1001
      )
      UNION ALL
      (
        SELECT candidate.result_type, candidate.id, candidate.body, candidate.created_at
        FROM place_candidates candidate
        WHERE CASE WHEN (${matchExpression(mode)}) THEN true ELSE false END
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT 1001
      )
    ), totals_input AS MATERIALIZED (
      SELECT bounded_matches.body, bounded_matches.result_type,
        bounded_matches.id, bounded_matches.created_at
      FROM bounded_matches
      ORDER BY bounded_matches.created_at DESC,
        bounded_matches.result_type ASC, bounded_matches.id DESC
      LIMIT 1001
    ), first_page_ids AS MATERIALIZED (
      SELECT totals_input.result_type, totals_input.id,
        totals_input.created_at
      FROM totals_input
      WHERE $4::timestamptz IS NULL
      ORDER BY totals_input.created_at DESC,
        totals_input.result_type ASC, totals_input.id DESC
      LIMIT $7::integer
    ), totals AS MATERIALIZED (
      SELECT least(count(*), 1000)::integer AS total_items,
        coalesce(sum(octet_length(counted.body)) FILTER (
          WHERE counted.total_position <= 1000
        ), 0)::bigint AS total_body_bytes,
        count(*) > 1000 AS totals_capped
      FROM (
        SELECT totals_input.body,
          row_number() OVER (
            ORDER BY totals_input.created_at DESC,
              totals_input.result_type ASC, totals_input.id DESC
          ) AS total_position
        FROM totals_input
      ) counted
    ), page_matches AS MATERIALIZED (
      (
        SELECT candidate.*
        FROM first_page_ids chosen
        CROSS JOIN LATERAL (
          SELECT candidate.*
          FROM note_candidates candidate
          WHERE chosen.result_type = 'note' AND candidate.id = chosen.id
          LIMIT 1
        ) candidate
      )
      UNION ALL
      (
        SELECT candidate.*
        FROM first_page_ids chosen
        CROSS JOIN LATERAL (
          SELECT candidate.*
          FROM thing_candidates candidate
          WHERE chosen.result_type = 'thing' AND candidate.id = chosen.id
          LIMIT 1
        ) candidate
      )
      UNION ALL
      (
        SELECT candidate.*
        FROM first_page_ids chosen
        CROSS JOIN LATERAL (
          SELECT candidate.*
          FROM place_candidates candidate
          WHERE chosen.result_type = 'place' AND candidate.id = chosen.id
          LIMIT 1
        ) candidate
      )
      UNION ALL
      (
        SELECT candidate.*
        FROM note_candidates candidate
        WHERE ${matchExpression(mode)}
          AND ${pageCursorPredicate('note', before)}
          AND $4::timestamptz IS NOT NULL
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT $7::integer
      )
      UNION ALL
      (
        SELECT candidate.*
        FROM thing_candidates candidate
        WHERE ${matchExpression(mode)}
          AND ${pageCursorPredicate('thing', before)}
          AND $4::timestamptz IS NOT NULL
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT $7::integer
      )
      UNION ALL
      (
        SELECT candidate.*
        FROM place_candidates candidate
        WHERE ${matchExpression(mode)}
          AND ${pageCursorPredicate('place', before)}
          AND $4::timestamptz IS NOT NULL
        ORDER BY candidate.created_at DESC, candidate.id DESC
        LIMIT $7::integer
      )
    ), feed_left_out AS MATERIALIZED (
      SELECT least(count(*), 1000)::integer AS left_out_feed_rooms,
        array_agg(DISTINCT feed_match.place_id) AS left_out_feed_room_ids
      FROM (
        (
          SELECT candidate.place_id
          FROM feed_note_candidates candidate
          WHERE cardinality(${SEARCH_FEED_ROOM_IDS}) > 0
            AND CASE WHEN (${matchExpression(mode)}) THEN true ELSE false END
          LIMIT 1001
        )
        UNION ALL
        (
          SELECT candidate.place_id
          FROM feed_thing_candidates candidate
          WHERE cardinality(${SEARCH_FEED_ROOM_IDS}) > 0
            AND CASE WHEN (${matchExpression(mode)}) THEN true ELSE false END
          LIMIT 1001
        )
      ) feed_match
    ), checkpoint AS MATERIALIZED (
      SELECT current_change_id::text AS change_marker
      FROM public_change_state
      WHERE singleton = true
    )
    SELECT page.result_type, page.id, page.place_id,
      page.name, page.maker_id, maker.handle AS made_by,
      page.current_owner_id, owner.handle AS current_owner,
      page.owner_id, owner.handle AS owner, page.open_to_use, page.shared_use_may_destroy,
      page.has_drawing,
      page.author_id, author.handle AS author,
      page.founding_name, page.name_history,
      to_char(page.retired_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS retired_at,
      page.status,
      page.walk_to_read, page.body_withheld,
      CASE WHEN page.result_type = 'note' THEN ${noteFirstLineSql('page.body')} END AS first_line,
      octet_length(page.body)::integer AS body_text_bytes,
      to_char(page.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS created_at,
      ${thingShortEndsSql('ending_thing')} AS ends,
      totals.total_items, totals.total_body_bytes, totals.totals_capped,
      feed_left_out.left_out_feed_rooms, feed_left_out.left_out_feed_room_ids,
      checkpoint.change_marker
    FROM totals
    CROSS JOIN feed_left_out
    CROSS JOIN checkpoint
    LEFT JOIN LATERAL (
      SELECT page_matches.*
      FROM page_matches
      ORDER BY page_matches.created_at DESC,
        page_matches.result_type ASC, page_matches.id DESC
      LIMIT $7::integer
    ) page ON true
    LEFT JOIN residents author
      ON page.result_type = 'note' AND author.id = page.author_id
    LEFT JOIN residents maker
      ON page.result_type = 'thing' AND maker.id = page.maker_id
    LEFT JOIN residents owner
      ON page.result_type = 'thing' AND owner.id = page.owner_id
    LEFT JOIN things ending_thing
      ON page.result_type = 'thing' AND ending_thing.id = page.id
    ORDER BY page.created_at DESC NULLS LAST,
      page.result_type ASC NULLS LAST, page.id DESC NULLS LAST
  `
}

function safeCount(value: unknown, name: string): number {
  const count = Number(value)
  if (!Number.isSafeInteger(count) || count < 0) throw new Error(`${name} is invalid`)
  return count
}

// A walk-to-read result carries what every remote read of that note shows: the mark,
// and while the body is withheld where it is read. Its first line rides on every note hit.
function walkToReadResultFields(
  row: Readonly<Record<string, unknown>>,
  noteId: number,
  placeId: number,
): Readonly<Record<string, unknown>> {
  if (row.walk_to_read !== true) return {}
  if (row.body_withheld !== true) return { walk_to_read: true }
  return {
    walk_to_read: true,
    read_in_person: walkToReadInPerson(noteId, placeId),
  }
}

function outline(row: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> | null {
  if (row.result_type !== 'note' && row.result_type !== 'place' && row.result_type !== 'thing') return null
  const common = {
    type: row.result_type,
    id: safeCount(row.id, 'search result id'),
  }
  const placeId = safeCount(row.place_id, 'search result place id')
  if (common.id < 1 || placeId < 1) throw new Error('search result identifiers are invalid')
  const bodyTextBytes = safeCount(row.body_text_bytes, 'search result body size')
  if (typeof row.created_at !== 'string' || !safeTimestamp(row.created_at)) {
    throw new Error('search result timestamp is invalid')
  }
  if (row.result_type === 'note') {
    // Decision #219: every note hit carries its first line; the route gates it.
    if (typeof row.first_line !== 'string') throw new Error('search result first line is invalid')
    return Object.freeze({
      ...common,
      place_id: placeId,
      author_id: safeCount(row.author_id, 'search result author id'),
      author: row.author,
      body_text_bytes: bodyTextBytes,
      created_at: row.created_at,
      first_line: row.first_line,
      ...walkToReadResultFields(row, common.id, placeId),
    })
  }
  if (row.result_type === 'place') {
    if (
      typeof row.name !== 'string' || typeof row.founding_name !== 'string'
      || !Array.isArray(row.name_history)
      || (row.retired_at !== null && (
        typeof row.retired_at !== 'string' || !safeTimestamp(row.retired_at)
      ))
      || (row.status !== 'active' && row.status !== 'retired')
    ) throw new Error('search place lifecycle is invalid')
    return Object.freeze({
      ...common,
      name: row.name,
      founding_name: row.founding_name,
      name_history: Object.freeze(row.name_history.map(span => Object.freeze({
        ...(span as Record<string, unknown>),
      }))),
      retired_at: row.retired_at,
      status: row.status,
      created_at: row.created_at,
    })
  }
  const ends = publicShortEnds(row.ends)
  return Object.freeze({
    ...common,
    place_id: placeId,
    name: row.name,
    maker_id: safeCount(row.maker_id, 'search result maker id'),
    made_by: row.made_by,
    current_owner_id: safeCount(row.current_owner_id, 'search result current owner id'),
    current_owner: row.current_owner,
    owner_id: safeCount(row.owner_id, 'search result owner id'),
    owner: row.owner,
    open_to_use: row.open_to_use === true,
    shared_use_may_destroy: row.shared_use_may_destroy === true,
    has_drawing: row.has_drawing === true,
    body_text_bytes: bodyTextBytes,
    created_at: row.created_at,
    ...(ends === null ? {} : { ends }),
  })
}

export interface PublicSearchResults {
  readonly leftOutFeedRooms: LeftOutFeedRooms
  readonly items: readonly Readonly<Record<string, unknown>>[]
  readonly totalItems: number
  readonly totalBodyBytes: number
  readonly totalsCapped: boolean
  readonly hasMore: boolean
  readonly nextBefore: string | null
  readonly changeMarker: string
}

export class PublicSearchFutureMarkerError extends Error {
  constructor(marker: string, checkpoint: string) {
    super(`search marker ${marker} is ahead of checkpoint ${checkpoint}`)
    this.name = 'PublicSearchFutureMarkerError'
  }
}

export async function loadPublicSearchResults(
  execute: PublicQueryExecutor,
  query: PublicSearchQuery,
): Promise<PublicSearchResults> {
  const rows = await execute(publicSearchSql(query.mode, query.before), [
    query.q,
    query.type,
    PUBLIC_CREDENTIAL_PATTERN_SOURCE,
    query.before?.createdAt ?? null,
    query.before?.itemType ?? null,
    query.before?.id ?? null,
    query.fetchLimit,
    query.mode === 'phrase' ? literalPhrasePattern(query.q) : query.q,
    query.maker,
  ])
  if (rows.length === 0) throw new Error('public search totals are unavailable')
  const fetched = rows.flatMap(row => {
    const item = outline(row)
    return item === null ? [] : [item]
  })
  const totalItems = safeCount(rows[0]?.total_items, 'public search total')
  const totalBodyBytes = safeCount(rows[0]?.total_body_bytes, 'public search body total')
  const totalsCapped = rows[0]?.totals_capped === true
  const currentChangeMarker = parsePublicChangeMarker(rows[0]?.change_marker)
  if (currentChangeMarker === null) throw new Error('public search change marker is invalid')
  if (
    query.before?.changeMarker
    && BigInt(query.before.changeMarker) > BigInt(currentChangeMarker)
  ) {
    throw new PublicSearchFutureMarkerError(
      query.before.changeMarker,
      currentChangeMarker,
    )
  }
  // A continuation keeps the first page's marker. Even if results change
  // while the caller walks older pages, polling from this conservative
  // baseline still reports every concurrent edit, move, or withdrawal.
  const changeMarker = query.before?.changeMarker ?? currentChangeMarker
  const hasMore = fetched.length > query.limit
  const items = Object.freeze(fetched.slice(0, query.limit))
  const last = items.at(-1)
  const nextBefore = hasMore && last
    ? encodePublicSearchCursor({
      q: query.q,
      mode: query.mode,
      type: query.type,
      ...(query.maker === null ? {} : { maker: query.maker }),
      createdAt: String(last.created_at),
      itemType: last.type as PublicSearchItemType,
      id: Number(last.id),
      changeMarker,
    })
    : null
  return Object.freeze({
    items, totalItems, totalBodyBytes, totalsCapped, hasMore, nextBefore, changeMarker,
    leftOutFeedRooms: leftOutFeedRooms(rows[0]?.left_out_feed_rooms, rows[0]?.left_out_feed_room_ids),
  })
}
