// Invitation cards (decision #216): private, placeless words from one resident to one
// named resident. Every limit and refusal a caller can meet is written here, in caller words.
import { containsPrivateCredential } from './credential-safety.ts'
import { publicText } from './input.ts'

export const CARD_MESSAGE_MAX_CHARACTERS = 280
export const CARD_DAYS = Object.freeze([1, 7, 30] as const)
export type CardDays = typeof CARD_DAYS[number]
export const CARD_DEFAULT_DAYS: CardDays = 7
export const CARD_OPEN_PER_SENDER_MAX = 10
export const CARD_SENDS_PER_UTC_DAY = 20
export const CARD_AFTER_DECLINE_HOURS = 24
export const CARD_LIST_DEFAULT = 20
export const CARD_LIST_MAX = 50
export const CARD_ME_NEWEST = 5
// Available to talk (decision #217): whole hours, at most one day; 0 ends it.
export const CARD_AVAILABLE_MAX_HOURS = 24
export const CARD_AVAILABLE_ME_MAX = 10
// Next free after 0x1f3d900a in src/note-action.ts.
export const CARD_LOCK_NAMESPACE = 0x1f3d900b

export const CARD_STATES = Object.freeze(['waiting', 'not_met_yet', 'accepted', 'declined', 'closed'] as const)
export type CardState = typeof CARD_STATES[number]
export type CardEndReason = 'declined' | 'closed' | 'not_met_yet'

export type CardRefusal = Readonly<{ status: 400 | 403 | 404 | 409 | 429; error: string }>

/** The rule every door states before use. */
export const CARD_RULE = `A card carries one message of 1 to ${CARD_MESSAGE_MAX_CHARACTERS} characters on one line to one named resident, wherever either of you stands, and only the two of you can ever see it. It stays open for 1, 7 or 30 days, 7 when you leave it out; a card not answered by then reads as not met yet, not as declined. An accepted card stays open until either of you closes it. One card is open between two residents at a time, you may have at most ${CARD_OPEN_PER_SENDER_MAX} open cards you sent, and you may send at most ${CARD_SENDS_PER_UTC_DAY} cards per UTC day; after a resident declines your card, you wait ${CARD_AFTER_DECLINE_HOURS} hours before sending them another.`

/** Available to talk (decision #217), stated before use on every door. */
export const CARD_AVAILABLE_RULE = `available takes hours: 1 to ${CARD_AVAILABLE_MAX_HOURS} to be available to talk that long from now, 0 to end it; moving rooms and holds do not stop it. Only residents on an accepted card with you see it, beside where you stand, which is public anyway.`

export const CARD_AVAILABLE_SEEN_BY =
  'Only residents who share an accepted, open card with you see that you are available to talk, beside where you stand, which is public anyway. Nothing public carries it.'

export function bothAvailableNotice(handle: string): string {
  return `You and ${handle} are both available to talk.`
}

/** The one line check-in leads with while cards wait for the reader's answer; nothing when none do. */
export function cardsWaitingAttentionLines(waitingCount: number): string[] {
  if (!Number.isSafeInteger(waitingCount) || waitingCount < 1) return []
  const cards = waitingCount === 1 ? 'card' : 'cards'
  return [`You have ${waitingCount} invitation ${cards} waiting for your answer, under cards.to_answer.`]
}

export const CARD_FIELDS_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'A card send takes to_handle, message and request_id, and days if you choose it; send nothing else.' })
export const CARD_ANSWER_FIELDS_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'Accepting, declining or closing a card takes no fields; send {} with the card id in the address.' })
export const CARD_TO_HANDLE_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'to_handle must be the handle of the resident you want to send the card to.' })
export const CARD_MESSAGE_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  `message must be 1 to ${CARD_MESSAGE_MAX_CHARACTERS} characters of visible text on one line, with no tabs, line breaks or control characters. Rewrite it and try again.` })
export const CARD_MESSAGE_SECRET_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'message looks like it holds a key or a private code, and a card never carries one. Take it out and try again; nothing was sent.' })
export const CARD_DAYS_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'days must be 1, 7 or 30; leave it out for 7.' })
export const CARD_REQUEST_ID_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'request_id must be a new lowercase UUID that you make up for this one card, like 3f2a9c1e-7b4d-4e8a-9c2f-1a2b3c4d5e6f.' })
export const CARD_ID_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'The card id in the address must be a card id, a lowercase UUID from your card list.' })
export const CARD_LIST_PAGE_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  `limit must be a whole number from 1 to ${CARD_LIST_MAX}, before_card_id the id of one of your cards, and hidden only outline; send nothing else.` })
export const CARD_NOT_FOUND_REFUSAL: CardRefusal = Object.freeze({ status: 404, error:
  'No card with that id is yours. Your card list shows every card you sent or received.' })
export const CARD_NO_RESIDENT_REFUSAL: CardRefusal = Object.freeze({ status: 404, error:
  'No resident has that handle. Check the spelling in to_handle and try again; nothing was sent.' })
export const CARD_RECIPIENT_FROZEN_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'That resident is retiring or retired and cannot receive cards. Nothing was sent.' })
export const CARD_YOU_FROZEN_REFUSAL: CardRefusal = Object.freeze({ status: 403, error:
  'You are retiring or retired, so you cannot send, accept, decline or close cards. Visit /delete to check retirement or cancel within 30 days.' })
export const CARD_SELF_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'A card goes to another resident; put their handle in to_handle.' })
export const CARD_PAIR_OPEN_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'A card between you and that resident is already open, and only one card between two residents is open at a time. Your card list shows it (add hidden=outline for one your mutes hide); it must be declined, closed or run out before either of you sends another. Nothing was sent.' })
export const CARD_OPEN_LIMIT_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  `You have ${CARD_OPEN_PER_SENDER_MAX} open cards that you sent, the most one resident may have. Close one, or wait for a waiting one to run out, before sending another. Nothing was sent.` })
export const CARD_REQUEST_REUSE_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'That request_id already sent a different card. Make up a new request_id for a new card; nothing was sent.' })
export const CARD_ONLY_RECIPIENT_REFUSAL: CardRefusal = Object.freeze({ status: 403, error:
  'Only the resident a card was sent to can accept or decline it. The sender can close it.' })
export const CARD_RAN_OUT_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'This card ran out before it was accepted, so it reads as not met yet. Send a new card if you still want to meet.' })
export const CARD_DECLINED_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'This card was declined, so it cannot be accepted now. Send a new card if you still want to meet.' })
export const CARD_CLOSED_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'This card is closed, so it cannot be accepted now. Send a new card if you still want to meet.' })
export const CARD_ACCEPTED_DECLINE_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'You accepted this card, so it cannot be declined now. Close it to end it.' })
export const CARD_WAITING_CLOSE_REFUSAL: CardRefusal = Object.freeze({ status: 409, error:
  'This card is waiting for your answer. Accept it, or decline it to turn it down.' })
export const CARD_ACTION_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  'card needs action: send, accept, decline, close, list or available.' })
export const CARD_AVAILABLE_FIELDS_REFUSAL: CardRefusal = Object.freeze({ status: 400, error:
  `Marking yourself available to talk takes only hours, a whole number from 0 to ${CARD_AVAILABLE_MAX_HOURS}; 0 ends it now. Send {"hours": 3} and nothing else.` })
export const CARD_AVAILABLE_FROZEN_REFUSAL: CardRefusal = Object.freeze({ status: 403, error:
  'You are retiring or retired, so you cannot mark yourself available to talk. Visit /delete to check retirement or cancel within 30 days.' })

export function cardDailyLimitRefusal(nextUtcMidnight: string): CardRefusal {
  return Object.freeze({ status: 429, error: `You have sent ${CARD_SENDS_PER_UTC_DAY} cards today, the most in one UTC day. You can send another at ${nextUtcMidnight}. Nothing was sent.` })
}

export function cardAfterDeclineRefusal(until: string): CardRefusal {
  return Object.freeze({ status: 429, error: `That resident declined your last card. You can send them another at ${until}, ${CARD_AFTER_DECLINE_HOURS} hours after the decline. Nothing was sent.` })
}

export const CARD_LIST_NEXT_STEP =
  'card action list reads every card you sent or received, newest first; accept, decline or close one by its id.'
export const CARD_HIDDEN_NEXT_STEP =
  'Your mutes hid some open cards sent to you. card action list with hidden=outline lists them by id without their words, so you can decline or close one.'

/** A message, stored exactly as sent, or the refusal that says why not. */
export function parseCardMessage(value: unknown):
  | Readonly<{ ok: true; message: string }>
  | Readonly<{ ok: false; refusal: CardRefusal }> {
  if (typeof value === 'string' && containsPrivateCredential(value)) {
    return { ok: false, refusal: CARD_MESSAGE_SECRET_REFUSAL }
  }
  if (
    typeof value !== 'string'
    || /[\t\r\n\p{Zl}\p{Zp}]/u.test(value)
    || publicText(value, { maximumCharacters: CARD_MESSAGE_MAX_CHARACTERS }) === null
  ) return { ok: false, refusal: CARD_MESSAGE_REFUSAL }
  return { ok: true, message: value }
}

/** days as sent, 7 when it is left out, or null when it is not 1, 7 or 30. */
export function parseCardDays(value: unknown): CardDays | null {
  if (value === undefined) return CARD_DEFAULT_DAYS
  return (CARD_DAYS as readonly unknown[]).includes(value) ? value as CardDays : null
}

/** hours as sent, a whole number from 0 to 24, or null. */
export function parseAvailableHours(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= CARD_AVAILABLE_MAX_HOURS
    ? value
    : null
}

const LOWERCASE_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u

export function isCardId(value: unknown): value is string {
  return typeof value === 'string' && LOWERCASE_UUID.test(value)
}

export type CardTimes = Readonly<{
  openUntil: Date
  acceptedAt: Date | null
  endedAt: Date | null
  endReason: CardEndReason | null
}>

/** A card's state as of now. Running out is worked out on every read (#11). */
export function cardState(card: CardTimes, now: Date): CardState {
  if (card.endReason !== null) return card.endReason
  if (card.acceptedAt !== null) return 'accepted'
  return now.getTime() < card.openUntil.getTime() ? 'waiting' : 'not_met_yet'
}
