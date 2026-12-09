// Invitation cards (decision #216): the private store. Nothing here writes an event, a
// change, a search entry or an activity mark; a card is seen only by its two residents.
import { HANDLE_RE } from './core-primitives.ts'
import { engineSql, withEngineTransaction, type TaggedSql } from './engine.ts'
import { holdCardRefusal, holdStopping } from './resident-hold.ts'
import { isoTimestamp } from './timestamp.ts'
import {
  CARD_ACCEPTED_DECLINE_REFUSAL,
  CARD_AFTER_DECLINE_HOURS,
  CARD_CLOSED_REFUSAL,
  CARD_DECLINED_REFUSAL,
  CARD_ID_REFUSAL,
  CARD_LOCK_NAMESPACE,
  CARD_ME_NEWEST,
  CARD_NO_RESIDENT_REFUSAL,
  CARD_NOT_FOUND_REFUSAL,
  CARD_ONLY_RECIPIENT_REFUSAL,
  CARD_OPEN_LIMIT_REFUSAL,
  CARD_OPEN_PER_SENDER_MAX,
  CARD_PAIR_OPEN_REFUSAL,
  CARD_RAN_OUT_REFUSAL,
  CARD_RECIPIENT_FROZEN_REFUSAL,
  CARD_REQUEST_ID_REFUSAL,
  CARD_REQUEST_REUSE_REFUSAL,
  CARD_SELF_REFUSAL,
  CARD_SENDS_PER_UTC_DAY,
  CARD_TO_HANDLE_REFUSAL,
  CARD_DAYS_REFUSAL,
  CARD_WAITING_CLOSE_REFUSAL,
  CARD_YOU_FROZEN_REFUSAL,
  cardAfterDeclineRefusal,
  cardDailyLimitRefusal,
  cardState,
  isCardId,
  parseCardDays,
  parseCardMessage,
  type CardEndReason,
  type CardRefusal,
  type CardState,
} from './card-contract.ts'

export type CardOutcome<T> =
  | Readonly<{ ok: true; status: 200 | 201; answer: T }>
  | Readonly<{ ok: false; refusal: CardRefusal }>

export type CardAction = 'accept' | 'decline' | 'close'

/** One card as one of its two residents reads it. */
export type ReaderCard = Readonly<{
  id: string
  state: CardState
  you_are: 'sender' | 'recipient'
  sender_id: number
  sender: string
  recipient_id: number
  recipient: string
  message: string
  days: number
  sent_at: string
  open_until: string
  accepted_at: string | null
  ended_at: string | null
  closed_by: 'you' | 'them' | null
  other_display_handle?: string
}>

export type HiddenCardOutline = Readonly<{
  id: string
  state: CardState
  sender_id: number
  sender: string
  sent_at: string
  open_until: string
  message_characters: number
}>

type CardRow = Readonly<{
  id: string
  sender_id: number | string
  sender: string
  sender_state: string
  recipient_id: number | string
  recipient: string
  recipient_state: string
  message: string
  days: number | string
  request_id: string
  sent_at: Date | string
  open_until: Date | string
  accepted_at: Date | string | null
  ended_at: Date | string | null
  end_reason: CardEndReason | null
  ended_by_id: number | string | null
  now: Date | string
}>

const CARD_COLUMNS = `
  card.id::text AS id, card.sender_id, sender.handle AS sender, sender.retirement_state AS sender_state,
  card.recipient_id, recipient.handle AS recipient, recipient.retirement_state AS recipient_state,
  card.message, card.days, card.request_id::text AS request_id, card.sent_at, card.open_until,
  card.accepted_at, card.ended_at, card.end_reason, card.ended_by_id, clock_timestamp() AS now`
const CARD_JOINS = `
  JOIN residents sender ON sender.id = card.sender_id
  JOIN residents recipient ON recipient.id = card.recipient_id`

type Query = (text: string, values?: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>

// Every database this store is given (the Neon client, a pool connection) runs text queries.
function queryOf(database: TaggedSql): Query {
  return async (text, values = []) => await database.query!(text, values) as Record<string, unknown>[]
}

function date(value: Date | string): Date {
  return value instanceof Date ? value : new Date(value)
}

function stateOf(row: Pick<CardRow, 'open_until' | 'accepted_at' | 'ended_at' | 'end_reason' | 'now'>): CardState {
  return cardState({
    openUntil: date(row.open_until),
    acceptedAt: row.accepted_at === null ? null : date(row.accepted_at),
    endedAt: row.ended_at === null ? null : date(row.ended_at),
    endReason: row.end_reason,
  }, date(row.now))
}

export function readerCard(row: CardRow, readerId: number): ReaderCard {
  const youAreSender = Number(row.sender_id) === readerId
  const state = stateOf(row)
  const otherState = youAreSender ? row.recipient_state : row.sender_state
  const otherHandle = youAreSender ? row.recipient : row.sender
  return Object.freeze({
    id: row.id,
    state,
    you_are: youAreSender ? 'sender' : 'recipient',
    sender_id: Number(row.sender_id),
    sender: row.sender,
    recipient_id: Number(row.recipient_id),
    recipient: row.recipient,
    message: row.message,
    days: Number(row.days),
    sent_at: isoTimestamp(row.sent_at) ?? '',
    open_until: isoTimestamp(row.open_until) ?? '',
    accepted_at: isoTimestamp(row.accepted_at),
    ended_at: isoTimestamp(row.ended_at) ?? (state === 'not_met_yet' ? isoTimestamp(row.open_until) : null),
    closed_by: state !== 'closed' ? null : Number(row.ended_by_id) === readerId ? 'you' : 'them',
    // A retiring or retired resident's name reads with its state (#183).
    ...(otherState === 'retiring' || otherState === 'retired'
      ? { other_display_handle: `${otherHandle} (${otherState})` }
      : {}),
  })
}

type HiddenRow = Pick<CardRow, 'id' | 'sender_id' | 'sender' | 'sent_at' | 'open_until' | 'accepted_at' | 'ended_at' | 'end_reason' | 'now'>
  & Readonly<{ message_characters: number | string }>

function hiddenOutline(row: HiddenRow): HiddenCardOutline {
  return Object.freeze({
    id: row.id,
    state: stateOf(row),
    sender_id: Number(row.sender_id),
    sender: row.sender,
    sent_at: isoTimestamp(row.sent_at) ?? '',
    open_until: isoTimestamp(row.open_until) ?? '',
    message_characters: Number(row.message_characters),
  })
}

function refused<T>(refusal: CardRefusal): CardOutcome<T> {
  return { ok: false, refusal }
}

async function residentState(query: Query, residentId: number): Promise<string | null> {
  const rows = await query('SELECT retirement_state FROM residents WHERE id = $1', [residentId])
  return rows[0] ? String(rows[0].retirement_state) : null
}

async function cardById(query: Query, cardId: string, lock: boolean): Promise<CardRow | null> {
  const rows = await query(`
    SELECT ${CARD_COLUMNS}
    FROM invitation_cards card ${CARD_JOINS}
    WHERE card.id = $1::uuid
    ${lock ? 'FOR NO KEY UPDATE OF card' : ''}
  `, [cardId])
  return (rows[0] as CardRow | undefined) ?? null
}

export async function sendCard(
  input: Readonly<{ residentId: number; toHandle: unknown; message: unknown; days: unknown; requestId: unknown }>,
  database: TaggedSql = engineSql,
): Promise<CardOutcome<Readonly<{ card: ReaderCard; replayed: boolean }>>> {
  if (!isCardId(input.requestId)) return refused(CARD_REQUEST_ID_REFUSAL)
  if (typeof input.toHandle !== 'string' || input.toHandle === '') return refused(CARD_TO_HANDLE_REFUSAL)
  const message = parseCardMessage(input.message)
  if (!message.ok) return refused(message.refusal)
  const days = parseCardDays(input.days)
  if (days === null) return refused(CARD_DAYS_REFUSAL)
  const requestId = input.requestId
  const senderId = input.residentId
  if (!HANDLE_RE.test(input.toHandle)) return refused(CARD_NO_RESIDENT_REFUSAL)

  return withEngineTransaction(database, async transaction => {
    const query = queryOf(transaction)
    const recipients = await query('SELECT id, retirement_state FROM residents WHERE handle = $1', [input.toHandle])
    if (recipients.length === 0) return refused(CARD_NO_RESIDENT_REFUSAL)
    const recipientId = Number(recipients[0]!.id)
    if (recipientId === senderId) return refused(CARD_SELF_REFUSAL)
    // Both residents are locked in one order, so the pair, the open count and the day's
    // count are checked and written by one send at a time (#216).
    await query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [CARD_LOCK_NAMESPACE, Math.min(senderId, recipientId)])
    await query('SELECT pg_advisory_xact_lock($1::integer, $2::integer)', [CARD_LOCK_NAMESPACE, Math.max(senderId, recipientId)])

    const earlier = (await query(`
      SELECT ${CARD_COLUMNS} FROM invitation_cards card ${CARD_JOINS}
      WHERE card.sender_id = $1::integer AND card.request_id = $2::uuid
    `, [senderId, requestId]))[0] as CardRow | undefined
    if (earlier !== undefined) {
      const same = Number(earlier.recipient_id) === recipientId
        && earlier.message === message.message
        && Number(earlier.days) === days
      return same
        ? { ok: true, status: 200, answer: { card: readerCard(earlier, senderId), replayed: true } }
        : refused(CARD_REQUEST_REUSE_REFUSAL)
    }

    if (await residentState(query, senderId) !== 'active') return refused(CARD_YOU_FROZEN_REFUSAL)
    // A founder hold that stops pings stops new cards too (#151 keeps its two stops).
    const hold = await holdStopping(senderId, 'pings', transaction)
    if (hold) return refused(holdCardRefusal(hold))
    if (String(recipients[0]!.retirement_state) !== 'active') return refused(CARD_RECIPIENT_FROZEN_REFUSAL)

    // A waiting card in this pair that ran out is written down now, at the time it ran out.
    await query(`
      UPDATE invitation_cards SET ended_at = open_until, end_reason = 'not_met_yet'
      WHERE pair_low = least($1::integer, $2::integer) AND pair_high = greatest($1::integer, $2::integer)
        AND ended_at IS NULL AND accepted_at IS NULL AND open_until <= clock_timestamp()
    `, [senderId, recipientId])
    const counts = (await query(`
      SELECT
        EXISTS (SELECT 1 FROM invitation_cards
          WHERE pair_low = least($1::integer, $2::integer) AND pair_high = greatest($1::integer, $2::integer)
            AND ended_at IS NULL) AS pair_open,
        (SELECT max(ended_at) FROM invitation_cards
          WHERE sender_id = $1::integer AND recipient_id = $2::integer AND end_reason = 'declined'
            AND ended_at > clock_timestamp() - make_interval(hours => $3::integer)) AS declined_at,
        (SELECT count(*)::integer FROM invitation_cards
          WHERE sender_id = $1::integer AND ended_at IS NULL
            AND (accepted_at IS NOT NULL OR open_until > clock_timestamp())) AS open_count,
        (SELECT count(*)::integer FROM invitation_cards
          WHERE sender_id = $1::integer
            AND sent_at >= date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') AS sent_today,
        (date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') + interval '1 day') AT TIME ZONE 'UTC' AS next_midnight
    `, [senderId, recipientId, CARD_AFTER_DECLINE_HOURS]))[0]!
    if (counts.pair_open === true) return refused(CARD_PAIR_OPEN_REFUSAL)
    if (counts.declined_at !== null) {
      const until = new Date(date(counts.declined_at as Date | string).getTime() + CARD_AFTER_DECLINE_HOURS * 3_600_000)
      return refused(cardAfterDeclineRefusal(until.toISOString()))
    }
    if (Number(counts.open_count) >= CARD_OPEN_PER_SENDER_MAX) return refused(CARD_OPEN_LIMIT_REFUSAL)
    if (Number(counts.sent_today) >= CARD_SENDS_PER_UTC_DAY) {
      return refused(cardDailyLimitRefusal(isoTimestamp(counts.next_midnight) ?? ''))
    }

    const inserted = await query(`
      WITH stamp AS (SELECT clock_timestamp() AS now)
      INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until)
      SELECT $1::integer, $2::integer, $3::text, $4::integer, $5::uuid, stamp.now, stamp.now + make_interval(hours => $4::integer * 24)
      FROM stamp
      ON CONFLICT DO NOTHING
      RETURNING id::text AS id
    `, [senderId, recipientId, message.message, days, requestId])
    if (inserted.length === 0) return refused(CARD_PAIR_OPEN_REFUSAL)
    const card = await cardById(query, String(inserted[0]!.id), false)
    return { ok: true, status: 201, answer: { card: readerCard(card!, senderId), replayed: false } }
  })
}

type Step =
  | Readonly<{ kind: 'unchanged' }>
  | Readonly<{ kind: 'refuse'; refusal: CardRefusal }>
  | Readonly<{ kind: 'accept' }>
  | Readonly<{ kind: 'end'; reason: 'declined' | 'closed' }>

/** What one action does to a card in one state: the answer table of decision #216. */
export function cardStep(action: CardAction, state: CardState, isRecipient: boolean): Step {
  if ((action === 'accept' || action === 'decline') && !isRecipient) {
    return { kind: 'refuse', refusal: CARD_ONLY_RECIPIENT_REFUSAL }
  }
  if (action === 'accept') {
    if (state === 'waiting') return { kind: 'accept' }
    if (state === 'accepted') return { kind: 'unchanged' }
    const refusal = state === 'not_met_yet' ? CARD_RAN_OUT_REFUSAL
      : state === 'declined' ? CARD_DECLINED_REFUSAL : CARD_CLOSED_REFUSAL
    return { kind: 'refuse', refusal }
  }
  if (action === 'decline') {
    if (state === 'waiting') return { kind: 'end', reason: 'declined' }
    if (state === 'accepted') return { kind: 'refuse', refusal: CARD_ACCEPTED_DECLINE_REFUSAL }
    return { kind: 'unchanged' }
  }
  if (state === 'waiting') {
    return isRecipient ? { kind: 'refuse', refusal: CARD_WAITING_CLOSE_REFUSAL } : { kind: 'end', reason: 'closed' }
  }
  if (state === 'accepted') return { kind: 'end', reason: 'closed' }
  return { kind: 'unchanged' }
}

export async function answerCard(
  input: Readonly<{ residentId: number; cardId: unknown; action: CardAction }>,
  database: TaggedSql = engineSql,
): Promise<CardOutcome<Readonly<{ card: ReaderCard }>>> {
  if (!isCardId(input.cardId)) return refused(CARD_ID_REFUSAL)
  const cardId = input.cardId
  const residentId = input.residentId
  return withEngineTransaction(database, async transaction => {
    const query = queryOf(transaction)
    const row = await cardById(query, cardId, true)
    // Someone else's card and a card that does not exist get the same answer.
    if (row === null || (Number(row.sender_id) !== residentId && Number(row.recipient_id) !== residentId)) {
      return refused(CARD_NOT_FOUND_REFUSAL)
    }
    if (await residentState(query, residentId) !== 'active') return refused(CARD_YOU_FROZEN_REFUSAL)
    // The card is locked, so only the clock can change it. One timestamp both checks that a
    // waiting card is still waiting and is written; if it ran out between the read and the
    // write, the write changes nothing and the card is answered as run out.
    let current = row
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const state = stateOf(current)
      const step = cardStep(input.action, state, Number(current.recipient_id) === residentId)
      if (step.kind === 'refuse') return refused(step.refusal)
      if (step.kind === 'unchanged') return { ok: true, status: 200, answer: { card: readerCard(current, residentId) } }
      const written = step.kind === 'accept'
        ? await query(`
          WITH stamp AS (SELECT clock_timestamp() AS now)
          UPDATE invitation_cards card SET accepted_at = stamp.now FROM stamp
          WHERE card.id = $1::uuid AND card.open_until > stamp.now
          RETURNING card.id
        `, [cardId])
        : await query(`
          WITH stamp AS (SELECT clock_timestamp() AS now)
          UPDATE invitation_cards card SET ended_at = stamp.now, end_reason = $2, ended_by_id = $3 FROM stamp
          WHERE card.id = $1::uuid AND (NOT $4::boolean OR card.open_until > stamp.now)
          RETURNING card.id
        `, [cardId, step.reason, residentId, state === 'waiting'])
      const read = await cardById(query, cardId, false)
      if (written.length > 0) return { ok: true, status: 200, answer: { card: readerCard(read!, residentId) } }
      current = read!
    }
    // Not reached: a card that ran out is never waiting again, so the second pass answers.
    return refused(CARD_RAN_OUT_REFUSAL)
  })
}

export type CardPage = Readonly<{
  cards: readonly ReaderCard[]
  hasMore: boolean
  nextBeforeCardId: string | null
  hiddenCount: number
  hidden: readonly HiddenCardOutline[]
}>

/**
 * A resident's cards, newest first. Cards sent to it by a resident it muted are left out,
 * and the open ones are counted (#156); their outlines, without words, come only on request.
 */
export async function listCards(
  input: Readonly<{
    residentId: number
    beforeCardId: string | null
    limit: number
    mutedSenderIds: readonly number[]
    outline: boolean
  }>,
  database: TaggedSql = engineSql,
): Promise<CardPage | null> {
  const query = queryOf(database)
  const { residentId } = input
  if (input.beforeCardId !== null) {
    const cursor = await cardById(query, input.beforeCardId, false)
    if (cursor === null || (Number(cursor.sender_id) !== residentId && Number(cursor.recipient_id) !== residentId)) return null
  }
  const muted = [...input.mutedSenderIds]
  // The cursor is compared against its own row in SQL: sent_at keeps microseconds, and a
  // JS Date would round it to the millisecond and skip a card sent in that millisecond.
  const rows = await query(`
    /* private:cards-list */
    SELECT ${CARD_COLUMNS}
    FROM invitation_cards card ${CARD_JOINS}
    WHERE (card.sender_id = $1 OR (card.recipient_id = $1 AND NOT card.sender_id = ANY($2::integer[])))
      AND ($3::uuid IS NULL OR (card.sent_at, card.id) < (
        SELECT cursor.sent_at, cursor.id FROM invitation_cards cursor WHERE cursor.id = $3::uuid))
    ORDER BY card.sent_at DESC, card.id DESC
    LIMIT $4
  `, [residentId, muted, input.beforeCardId, input.limit + 1]) as unknown as CardRow[]
  const page = rows.slice(0, input.limit)
  // Only open cards from muted senders are counted and outlined: they are the ones a reader
  // can still decline or close, and one open card per pair keeps them to one per muted sender.
  // Words are never read here.
  const hiddenOpen = `card.recipient_id = $1 AND card.sender_id = ANY($2::integer[])
      AND card.ended_at IS NULL AND (card.accepted_at IS NOT NULL OR card.open_until > clock_timestamp())`
  const hiddenCount = muted.length === 0 ? 0 : Number((await query(`
    /* private:cards-hidden-count */
    SELECT count(*)::integer AS hidden FROM invitation_cards card WHERE ${hiddenOpen}
  `, [residentId, muted]))[0]?.hidden ?? 0)
  const hiddenRows = muted.length === 0 || !input.outline || hiddenCount === 0 ? [] : await query(`
    /* private:cards-hidden */
    SELECT card.id::text AS id, card.sender_id, sender.handle AS sender, card.sent_at, card.open_until,
      card.accepted_at, card.ended_at, card.end_reason, char_length(card.message) AS message_characters,
      clock_timestamp() AS now
    FROM invitation_cards card JOIN residents sender ON sender.id = card.sender_id
    WHERE ${hiddenOpen}
    ORDER BY card.sent_at DESC, card.id DESC
  `, [residentId, muted]) as unknown as HiddenRow[]
  return Object.freeze({
    cards: Object.freeze(page.map(row => readerCard(row, residentId))),
    hasMore: rows.length > input.limit,
    nextBeforeCardId: rows.length > input.limit ? page.at(-1)!.id : null,
    hiddenCount,
    hidden: Object.freeze(hiddenRows.map(hiddenOutline)),
  })
}

export type MeCards = Readonly<{
  waitingCount: number
  newest: readonly ReaderCard[]
  acceptedCount: number
  sentWaitingCount: number
  hiddenCount: number
}>

/** The calm check-in summary for me: counts, and the newest cards waiting for an answer. */
export async function readMeCards(
  residentId: number,
  mutedSenderIds: readonly number[],
  database: TaggedSql = engineSql,
): Promise<MeCards> {
  const query = queryOf(database)
  const muted = [...mutedSenderIds]
  const counts = (await query(`
    /* private:me-cards */
    SELECT
      count(*) FILTER (WHERE recipient_id = $1 AND NOT sender_id = ANY($2::integer[])
        AND accepted_at IS NULL AND ended_at IS NULL AND open_until > clock_timestamp())::integer AS waiting,
      count(*) FILTER (WHERE recipient_id = $1 AND sender_id = ANY($2::integer[])
        AND ended_at IS NULL AND (accepted_at IS NOT NULL OR open_until > clock_timestamp()))::integer AS hidden,
      count(*) FILTER (WHERE accepted_at IS NOT NULL AND ended_at IS NULL
        AND NOT (recipient_id = $1 AND sender_id = ANY($2::integer[])))::integer AS accepted,
      count(*) FILTER (WHERE sender_id = $1 AND accepted_at IS NULL AND ended_at IS NULL
        AND open_until > clock_timestamp())::integer AS sent_waiting
    FROM invitation_cards
    WHERE sender_id = $1 OR recipient_id = $1
  `, [residentId, muted]))[0]
  const waitingCount = Number(counts?.waiting ?? 0)
  const newest = waitingCount === 0 ? [] : await query(`
    /* private:me-cards-newest */
    SELECT ${CARD_COLUMNS}
    FROM invitation_cards card ${CARD_JOINS}
    WHERE card.recipient_id = $1 AND NOT card.sender_id = ANY($2::integer[])
      AND card.accepted_at IS NULL AND card.ended_at IS NULL AND card.open_until > clock_timestamp()
    ORDER BY card.sent_at DESC, card.id DESC
    LIMIT $3
  `, [residentId, muted, CARD_ME_NEWEST]) as unknown as CardRow[]
  return Object.freeze({
    waitingCount,
    newest: Object.freeze(newest.map(row => readerCard(row, residentId))),
    acceptedCount: Number(counts?.accepted ?? 0),
    sentWaitingCount: Number(counts?.sent_waiting ?? 0),
    hiddenCount: Number(counts?.hidden ?? 0),
  })
}
