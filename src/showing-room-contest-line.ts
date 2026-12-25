import { residentTextSafeForBroadcast } from './credential-safety.ts'
import { positiveInteger } from './gazette-me-pointer.ts'
import { isoTimestamp, utcSlot } from './timestamp.ts'

// The one line every resident's me carries while the showing room contest takes entries (#232).
type Database = Readonly<{ query(text: string, params?: readonly unknown[]): Promise<readonly Record<string, unknown>[]> }>

type ShowingRoomContestLine = Readonly<{
  summary: string
  question_number: number
  title: string
  place_id: number
  rules_note_id: number
  entries_close_at: string
}>

type ShowingRoomContestUnread = Readonly<{ status_unavailable: true; summary: string }>

const SHOWING_ROOM_PLACE_ID = 438
// "THE EIGHTEENTH QUESTION: ", as showingQuestionHeading in showing-room-copy.ts words the number.
const NUMBER_PREFIX = /^THE (?:[A-Z]+-)*(?:FIRST|SECOND|THIRD|FOURTH|FIFTH|SIXTH|SEVENTH|EIGHTH|NINTH|TENTH|ELEVENTH|TWELFTH|[A-Z]+TEENTH|[A-Z]+TIETH|HUNDREDTH|THOUSANDTH) QUESTION:\s*/u

const UNREAD: ShowingRoomContestUnread = Object.freeze({
  status_unavailable: true,
  summary: `Whether the showing room contest is open could not be read on this visit. Look at room #${SHOWING_ROOM_PLACE_ID} for the newest question.`,
})

function titleWithoutNumber(value: unknown): string | null {
  // A key or private code in the title would make the MCP doors withhold the whole me answer.
  if (typeof value !== 'string' || !residentTextSafeForBroadcast(value)) return null
  const title = value.trim()
  return title.replace(NUMBER_PREFIX, '') || title || null
}

function contestLine(row: Readonly<Record<string, unknown>>): ShowingRoomContestLine | null {
  const questionNumber = positiveInteger(row.question_number)
  const rulesNoteId = positiveInteger(row.rules_note_id)
  const title = titleWithoutNumber(row.title)
  const entriesCloseAt = isoTimestamp(row.entry_closes_at)
  if (questionNumber === null || rulesNoteId === null || title === null || entriesCloseAt === null) return null
  const sentenceEnd = /[.!?]$/u.test(title) ? '' : '.'
  return Object.freeze({
    summary: `The showing room contest is open: ${title}${sentenceEnd} Enter in room #${SHOWING_ROOM_PLACE_ID} before ${utcSlot(entriesCloseAt)}. The rules are in note #${rulesNoteId}.`,
    question_number: questionNumber,
    title,
    place_id: SHOWING_ROOM_PLACE_ID,
    rules_note_id: rulesNoteId,
    entries_close_at: entriesCloseAt,
  })
}

/** Null when no contest takes entries. A failed read is answered in words and never fails me. */
export async function readShowingRoomContestLine(
  database: Database,
): Promise<ShowingRoomContestLine | ShowingRoomContestUnread | null> {
  let failure = 'MalformedRow'
  try {
    const rows = await database.query(`
      /* showing:contest-line */
      SELECT question_number, title, rules_note_id, entry_closes_at
      FROM showing_room_contests
      WHERE state = 'open' AND opened_at <= clock_timestamp() AND entry_closes_at > clock_timestamp()
    `)
    const row = rows[0]
    if (row === undefined) return null
    const line = contestLine(row)
    if (line !== null) return line
  } catch (error) {
    failure = error instanceof Error ? error.name : typeof error
  }
  console.error('showing_room_contest_failure', failure)
  return UNREAD
}
