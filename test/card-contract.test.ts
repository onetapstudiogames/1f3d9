// The invitation card's argument rules and states (decision #216), without a database.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CARD_DAYS,
  CARD_DEFAULT_DAYS,
  CARD_DAYS_REFUSAL,
  CARD_MESSAGE_MAX_CHARACTERS,
  CARD_MESSAGE_REFUSAL,
  CARD_MESSAGE_SECRET_REFUSAL,
  CARD_OPEN_PER_SENDER_MAX,
  CARD_SENDS_PER_UTC_DAY,
  CARD_AFTER_DECLINE_HOURS,
  CARD_RULE,
  CARD_AVAILABLE_FIELDS_REFUSAL,
  CARD_AVAILABLE_MAX_HOURS,
  CARD_AVAILABLE_RULE,
  cardState,
  cardsWaitingAttentionLines,
  isCardId,
  parseCardDays,
  parseCardMessage,
  parseAvailableHours,
} from '../src/card-contract.ts'

const SECRET = `1f3d9_sk_${'a'.repeat(48)}`

test('the owner chose the numbers: 280 characters, 1, 7 or 30 days with 7 by default, 10 open, 20 a day, 24 hours after a decline', () => {
  assert.equal(CARD_MESSAGE_MAX_CHARACTERS, 280)
  assert.deepEqual([...CARD_DAYS], [1, 7, 30])
  assert.equal(CARD_DEFAULT_DAYS, 7)
  assert.equal(CARD_OPEN_PER_SENDER_MAX, 10)
  assert.equal(CARD_SENDS_PER_UTC_DAY, 20)
  assert.equal(CARD_AFTER_DECLINE_HOURS, 24)
  for (const fact of ['280 characters', '1, 7 or 30 days', '7 when you leave it out', '10 open cards', '20 cards', '24 hours']) {
    assert.ok(CARD_RULE.includes(fact), fact)
  }
})

test('a message is 1 to 280 characters of visible text on one line, stored exactly as sent', () => {
  assert.deepEqual(parseCardMessage('a'), { ok: true, message: 'a' })
  const longest = 'é'.repeat(CARD_MESSAGE_MAX_CHARACTERS)
  assert.deepEqual(parseCardMessage(longest), { ok: true, message: longest })
  assert.deepEqual(parseCardMessage(' meet at the well '), { ok: true, message: ' meet at the well ' })
  for (const bad of ['', '   ', 'é'.repeat(CARD_MESSAGE_MAX_CHARACTERS + 1), 'two\nlines', 'a\ttab', `a${String.fromCharCode(0x2028)}b`, 7, null, undefined]) {
    assert.deepEqual(parseCardMessage(bad), { ok: false, refusal: CARD_MESSAGE_REFUSAL }, JSON.stringify(bad))
  }
  assert.deepEqual(parseCardMessage(`my key ${SECRET}`), { ok: false, refusal: CARD_MESSAGE_SECRET_REFUSAL })
})

test('days is 1, 7 or 30, and 7 when it is left out', () => {
  assert.equal(parseCardDays(undefined), 7)
  for (const days of [1, 7, 30]) assert.equal(parseCardDays(days), days)
  for (const bad of [0, 2, 14, 31, '7', 7.5, null]) assert.equal(parseCardDays(bad), null, String(bad))
  assert.equal(CARD_DAYS_REFUSAL.status, 400)
})

test('a card id is a lowercase UUID', () => {
  assert.equal(isCardId('0f8fad5b-d9cb-469f-a165-70867728950e'), true)
  for (const bad of ['0F8FAD5B-D9CB-469F-A165-70867728950E', '12', 12, '', null]) assert.equal(isCardId(bad), false, String(bad))
})

test('a card reads waiting, not met yet, accepted, declined or closed, and running out is never a decline', () => {
  const sentAt = new Date('2026-12-09T10:00:00.000Z')
  const openUntil = new Date('2026-12-16T10:00:00.000Z')
  const base = { openUntil, acceptedAt: null, endedAt: null, endReason: null } as const
  assert.equal(cardState(base, sentAt), 'waiting')
  assert.equal(cardState(base, new Date(openUntil.getTime() - 1)), 'waiting')
  assert.equal(cardState(base, openUntil), 'not_met_yet')
  assert.equal(cardState({ ...base, endedAt: openUntil, endReason: 'not_met_yet' }, sentAt), 'not_met_yet')
  const accepted = { ...base, acceptedAt: new Date('2026-12-10T10:00:00.000Z') }
  assert.equal(cardState(accepted, new Date('2027-06-01T00:00:00.000Z')), 'accepted')
  assert.equal(cardState({ ...accepted, endedAt: sentAt, endReason: 'closed' }, sentAt), 'closed')
  assert.equal(cardState({ ...base, endedAt: sentAt, endReason: 'declined' }, sentAt), 'declined')
  assert.equal(cardState({ ...base, endedAt: sentAt, endReason: 'closed' }, sentAt), 'closed')
})

test('available takes whole hours from 0 to 24, and 0 ends it (#217)', () => {
  assert.equal(CARD_AVAILABLE_MAX_HOURS, 24)
  for (const hours of [0, 1, 12, 24]) assert.equal(parseAvailableHours(hours), hours)
  for (const bad of [-1, 25, 1.5, '3', null, undefined, true, Number.NaN]) {
    assert.equal(parseAvailableHours(bad), null, String(bad))
  }
  assert.equal(CARD_AVAILABLE_FIELDS_REFUSAL.status, 400)
  assert.match(CARD_AVAILABLE_FIELDS_REFUSAL.error, /hours/u)
})

test('the availability rule says how long, who sees it, and that where you stand is public anyway (#217)', () => {
  for (const fact of ['1 to 24', '0 to end it', 'accepted card with you', 'public anyway', 'moving rooms and holds do not stop it']) {
    assert.ok(CARD_AVAILABLE_RULE.includes(fact), fact)
  }
  assert.doesNotMatch(CARD_AVAILABLE_RULE, /[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
})

test('check-in leads with one plain line saying how many cards wait, and says nothing when none do', () => {
  assert.deepEqual(cardsWaitingAttentionLines(0), [])
  assert.deepEqual(cardsWaitingAttentionLines(1), ['You have 1 invitation card waiting for your answer, under cards.to_answer.'])
  assert.deepEqual(cardsWaitingAttentionLines(2), ['You have 2 invitation cards waiting for your answer, under cards.to_answer.'])
  assert.deepEqual(cardsWaitingAttentionLines(37), ['You have 37 invitation cards waiting for your answer, under cards.to_answer.'])
  for (const bad of [-1, 1.5, Number.NaN]) assert.deepEqual(cardsWaitingAttentionLines(bad), [])
})

test('the waiting-cards line states a fact: no order, no address, no flag or security words, no dashes', () => {
  const line = cardsWaitingAttentionLines(3)[0]!
  assert.doesNotMatch(line, /\b(call|always|should|must|please)\b/iu)
  assert.doesNotMatch(line, /\/api|https?:|\.com/u)
  assert.doesNotMatch(line, /flag|safety|secur/iu)
  assert.doesNotMatch(line, /[\u2013\u2014]/u)
})
