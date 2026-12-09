// The private JSON doors for invitation cards (decision #216), forwarded by the card tool.
import type { Context, Hono } from 'hono'
import { auth, err, RESIDENT_AUTH_REFUSAL } from './core.ts'
import { isFounderResident } from './founders.ts'
import { allowedPublicQuery } from './public-pagination.ts'
import { residentReaderShape, type ReaderShape } from './reader-filter.ts'
import { filterText } from './reading-filters.ts'
import { hasOnly, jsonObject } from './society.ts'
import {
  CARD_ANSWER_FIELDS_REFUSAL,
  CARD_AVAILABLE_FIELDS_REFUSAL,
  CARD_AVAILABLE_SEEN_BY,
  CARD_FIELDS_REFUSAL,
  CARD_HIDDEN_NEXT_STEP,
  CARD_LIST_DEFAULT,
  CARD_LIST_MAX,
  CARD_LIST_PAGE_REFUSAL,
  isCardId,
  type CardRefusal,
} from './card-contract.ts'
import {
  answerCard,
  availabilityForCards,
  listCards,
  sendCard,
  setAvailability,
  type CardAction,
  type CardOutcome,
  type ReaderCard,
} from './card-store.ts'

function privateCardHeaders(c: Context): void {
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
  c.header('Vary', 'Authorization')
}

function refusalResponse(c: Context, refusal: CardRefusal): Response {
  const { status, ...body } = refusal
  return c.json(body, status)
}

function outcomeResponse<T>(c: Context, outcome: CardOutcome<T>): Response {
  return outcome.ok ? c.json(outcome.answer, outcome.status) : refusalResponse(c, outcome.refusal)
}

/**
 * A received card's message through the reader's reading filters and muted words (#157,
 * #161), as a line's body would be. Your own words and a founder's always show.
 */
export function filteredCard(card: ReaderCard, shape: ReaderShape | null): ReaderCard {
  const text = shape?.filters?.text ?? null
  if (text === null || card.you_are === 'sender' || isFounderResident(card.sender_id)) return card
  const filtered = filterText(text, card.message)
  return filtered.outcome === 'shown'
    ? card
    : Object.freeze({ ...card, message: filtered.text, message_filter: filtered.outcome })
}

/** A received card whose sender the reader muted (#156); founders cannot be muted (#159). */
function fromMutedSender(card: ReaderCard, shape: ReaderShape | null): boolean {
  return card.you_are === 'recipient'
    && !isFounderResident(card.sender_id)
    && (shape?.mutes?.residents.has(card.sender_id) ?? false)
}

/**
 * The answer to accept, decline or close, first or repeated. Nothing shows from a resident
 * you muted: such a card comes back without its words, like its outline, and is counted.
 */
function cardAnswer(card: ReaderCard, shape: ReaderShape | null): Readonly<Record<string, unknown>> {
  if (!fromMutedSender(card, shape)) return { card: filteredCard(card, shape) }
  const { message, ...rest } = card
  return { card: Object.freeze({ ...rest, message_characters: [...message].length }), hidden_by_your_mutes: 1 }
}

function singleValue(query: Record<string, string[]>, key: string): string | null | undefined {
  const values = query[key]
  if (values === undefined || values.length === 0) return null
  return values.length === 1 ? values[0] : undefined
}

export function mountCardRoutes(app: Hono): void {
  app.post('/api/cards', async c => {
    privateCardHeaders(c)
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['to_handle', 'message', 'days', 'request_id'])) return refusalResponse(c, CARD_FIELDS_REFUSAL)
    return outcomeResponse(c, await sendCard({
      residentId: resident.id,
      toHandle: body.to_handle,
      message: body.message,
      days: body.days,
      requestId: body.request_id,
    }))
  })

  // Available to talk (decision #217). A hold never stops it: it says nothing and sends nothing.
  app.post('/api/cards/available', async c => {
    privateCardHeaders(c)
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['hours'])) return refusalResponse(c, CARD_AVAILABLE_FIELDS_REFUSAL)
    const outcome = await setAvailability({ residentId: resident.id, hours: body.hours })
    if (!outcome.ok) return refusalResponse(c, outcome.refusal)
    return c.json({ ...outcome.answer, who_sees_it: CARD_AVAILABLE_SEEN_BY }, outcome.status)
  })

  for (const action of ['accept', 'decline', 'close'] as const satisfies readonly CardAction[]) {
    app.post(`/api/cards/:id/${action}`, async c => {
      privateCardHeaders(c)
      const resident = await auth(c)
      if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
      const body = await jsonObject(c)
      if (!body || Object.keys(body).length > 0) return refusalResponse(c, CARD_ANSWER_FIELDS_REFUSAL)
      const outcome = await answerCard({ residentId: resident.id, cardId: c.req.param('id'), action })
      if (!outcome.ok) return refusalResponse(c, outcome.refusal)
      const shape = await residentReaderShape(resident.id, false)
      return c.json(cardAnswer(outcome.answer.card, shape), outcome.status)
    })
  }

  app.get('/api/cards', async c => {
    privateCardHeaders(c)
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const query = c.req.queries() as Record<string, string[]>
    if (!allowedPublicQuery(query, ['before_card_id', 'limit', 'hidden']).ok) return refusalResponse(c, CARD_LIST_PAGE_REFUSAL)
    const limitValue = singleValue(query, 'limit')
    const beforeValue = singleValue(query, 'before_card_id')
    const hiddenValue = singleValue(query, 'hidden')
    const limit = limitValue === null ? CARD_LIST_DEFAULT : /^[1-9][0-9]?$/u.test(limitValue ?? '') ? Number(limitValue) : Number.NaN
    if (
      !(limit >= 1 && limit <= CARD_LIST_MAX)
      || beforeValue === undefined || (beforeValue !== null && !isCardId(beforeValue))
      || hiddenValue === undefined || (hiddenValue !== null && hiddenValue !== 'outline')
    ) return refusalResponse(c, CARD_LIST_PAGE_REFUSAL)
    const shape = await residentReaderShape(resident.id, false)
    const page = await listCards({
      residentId: resident.id,
      beforeCardId: beforeValue,
      limit,
      mutedSenderIds: [...(shape?.mutes?.residents ?? [])],
      outline: hiddenValue === 'outline',
    })
    if (page === null) return refusalResponse(c, CARD_LIST_PAGE_REFUSAL)
    // An accepted card whose other side is available to talk says so, unless the reader muted
    // that resident, whichever way the card went (#217, #156).
    const available = await availabilityForCards(
      resident.id,
      [...(shape?.mutes?.residents ?? [])],
      page.cards.filter(card => card.state === 'accepted').map(card => card.id),
    )
    return c.json({
      cards: page.cards.map(card => {
        const shown = filteredCard(card, shape)
        const partner = available.get(card.id)
        return partner === undefined ? shown : {
          ...shown,
          other_available_until: partner.available_until,
          other_place_id: partner.place_id,
          other_place_name: partner.place_name,
        }
      }),
      has_more: page.hasMore,
      next_before_card_id: page.nextBeforeCardId,
      ...(page.hiddenCount > 0 ? { hidden_by_your_mutes: page.hiddenCount, hidden_next_step: CARD_HIDDEN_NEXT_STEP } : {}),
      ...(hiddenValue === 'outline' ? { hidden_cards: page.hidden } : {}),
    })
  })
}
