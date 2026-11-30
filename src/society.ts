import type { Context } from 'hono'
import type { Hono } from 'hono'
import {
  auth,
  authPassive,
  err,
  HANDLE_RE,
  postgresErrorCode,
  presentedRootKey,
  QUOTAS,
  RESIDENT_AUTH_REFUSAL,
  WALLET_RE,
} from './core.ts'
import { sql } from './db.ts'
import {
  createAgreementAction,
  openAgreementAccessionAction,
  signAgreementAction,
} from './agreement-action.ts'
import { positiveId, publicText, usdcAmount, containsBearerSecret, SECRET_REJECTION, USDC_AMOUNT_MAX } from './input.ts'
import {
  challenge402,
  CLAIM_WINDOW_SECONDS,
  paymentReadinessResponse,
  requirements,
} from './pay.ts'
import {
  findPaymentAttempt,
  findReplayableTargetPaymentAttempt,
  PaymentAttemptConflictError,
} from './payment-attempts.ts'
import {
  completedPaymentResponse,
  paymentJsonResponse,
  resumeDurableX402,
  runDurableX402,
} from './payment-flow.ts'
import {
  closeInvalidSalePaymentTarget,
  closeSalePaymentTarget,
  completeDirectSalePayment,
  PaymentSaleConflictError,
} from './payment-sale-operations.ts'
import { EngineError, residentPresence, runAction } from './engine.ts'
import { holdTransferIfWaiting } from './engine-effects.ts'
import {
  answerWaiting,
  readWaiting,
  WAITING_ID_REFUSAL,
  waitingAcceptFailed,
  waitingAlreadyAnswered,
  waitingAnswer,
  waitingNotFound,
  type WaitingNote,
} from './waiting-transfers.ts'
import { settleRoom, settleRoomAndRecord, settleTimers, type SettleSummary } from './engine-settle.ts'
import { HELD_THING_ERROR } from './refusal-text.ts'
import { frozenGiverAcceptRefusal, frozenRecipientRefusal } from './retirement-errors.ts'
import {
  GAZETTE_ROOM_ID,
  GAZETTE_SUBMISSIONS_CLOSED_ERROR,
} from './gazette.ts'
import { moderatePublicRows } from './moderation-store.ts'
import {
  findRecentTalkNoteReplay,
  runTalkNoteAction,
} from './note-action.ts'
import { placePermission, withPlacePermission } from './place-permission.ts'
import { WORLD_TRANSIT_ONLY_ERROR } from './world-root.ts'
import {
  allowedPublicQuery,
  extractPublicCollectionRows,
  finalizePublicPage,
  parsePublicPage,
  singlePublicQueryValue,
  utf8TextBytes,
} from './public-pagination.ts'
import { publicJson } from './public-output.ts'
import {
  bodyOutline,
  filterFields,
  firstLineBodies,
  filterOne,
  filterRows,
  filtersHidBody,
  HIDDEN_REFUSAL,
  judgeRead,
  markReaderShaped,
  mutedReadAnswer,
  mutesFields,
  parseHidden,
  parseShowEverything,
  readerShape,
  readFilter,
  readingBlock,
  residentReaderShape,
  rowIds,
  sendsOutlinesOnly,
  SHOW_EVERYTHING_REFUSAL,
  splitMuted,
} from './reader-filter.ts'
import { fillMutedPage } from './page-fill.ts'
import { loadPublicNoteRecord } from './public-records.ts'
import { safeReadingCostMeter } from './reading-cost.ts'
import { executeBudgetedExactQuery } from './public-exact-query.ts'
import { PUBLIC_SEARCH_QUERY_MAX_BYTES } from './public-search-limits.ts'
import { AGREEMENT_BYTES, MAX_PARTIES, NOTE_CHARACTERS } from './society-limits.ts'
import { readNoteHere } from './read-here.ts'
import { dailyLimit, holdLimitRefusal } from './resident-hold.ts'
import {
  REPLY_TO_MODERATION_ID_REFUSAL,
  moderationRecordNotFound,
  moderationReplyStanding,
  replyAlreadySentRefusal,
  replyNotNamedRefusal,
} from './moderation-review.ts'
import { NOTE_BODY_PIECE_KEYS, parseNoteBodyPiece, shapeNoteRead } from './note-body-piece.ts'
import { PRIVATE_CLAIM_TOKEN_RE, PUBLIC_CREDENTIAL_PATTERN_SOURCE, sanitizePublicValue } from './credential-safety.ts'
import {
  publicNoteRow,
  WALK_TO_READ_GAZETTE_REFUSAL,
  WALK_TO_READ_TYPE_REFUSAL,
} from './walk-to-read.ts'

import {
  claimMayRefuseForEnd,
  giveEndingRefusal,
  readClaimEndFacts,
  readDoorEndFacts,
} from './thing-ending-doors.ts'
import { ENDING_PURCHASE_REFUSAL, THING_LINKS_REFUSAL } from './thing-ending-refusals.ts'
import { agreementThingLinks, agreementThingLinksSql, parseThingLinks } from './agreement-thing-links.ts'
import { readThingEnding } from './thing-ending-read.ts'
import { recordDueEndQuietly } from './thing-ending-record.ts'

const DOMAIN = process.env.PUBLIC_ORIGIN ?? 'https://1f3d9.com'
export { AGREEMENT_BYTES, MAX_PARTIES, NOTE_CHARACTERS }
const AGREEMENT_ID_REFUSAL = 'agreement id was rejected because it must be a positive whole number; call browse with view agreements, or use GET /api/agreements if your client can open URLs, and retry with a current agreement id'
const OFFER_ID_REFUSAL = 'offer id was rejected because it must be a positive whole number; retry with the offer id returned by the transfer offer'
const NOTE_FIELDS_REFUSAL = 'send place_id and body, plus optional walk_to_read true or false and optional reply_to_moderation_id, and no other field'
const PARTY_HANDLE_REFUSAL = 'party was rejected because it must be a resident handle; call browse with view residents, or use GET /api/residents if your client can open URLs, and retry with a current handle'

const ASSETS = {
  place: { table: 'places', transferable: '' },
  thing: { table: 'things', transferable: ' AND withdrawn_at IS NULL AND held_by IS NULL' },
  kind: { table: 'kinds', transferable: '' },
} as const

type AssetType = keyof typeof ASSETS
type JsonObject = Record<string, unknown>

/** What the ordinary give did: refused with an answer, held for a yes (#158), or moved. */
type GiveOutcome =
  | Readonly<{ kind: 'refused'; response: Response }>
  | Readonly<{ kind: 'held'; note: WaitingNote }>
  | Readonly<{ kind: 'moved'; transfer: Readonly<{ id: number; created_at?: string; home_cleared?: boolean }> }>

const WAITING_ANSWERED_MEANWHILE = 'this waiting transfer was answered meanwhile; nothing moved'
const WAITING_ACCEPT_UNAVAILABLE = 'accepting is unavailable right now and nothing moved; retry once, then contact the city operator'

interface OwnerRow {
  id: number
  owner_id: number | null
  active_offer_id?: number | null
  held_by?: number | null
}

interface OfferRow {
  id: number
  asset_type?: AssetType
  type?: AssetType
  asset_id: number
  owner_id?: number
  seller_id: number
  seller: string
  buyer_id: number
  buyer: string
  price_usdc: number
  seller_wallet: string
  status: string
  reserved_by?: number | null
  buyer_wallet?: string | null
  reserved_at?: string | null
  reserved_until: string | null
  created_at: string
}

function assetType(value: unknown): AssetType | null {
  return typeof value === 'string' && Object.hasOwn(ASSETS, value)
    ? value as AssetType
    : null
}

export async function jsonObject(c: Context): Promise<JsonObject | null> {
  const value = await c.req.json().catch(() => null) as unknown
  return value != null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonObject
    : null
}

export function hasOnly(value: JsonObject, names: readonly string[]): boolean {
  return Object.keys(value).every(name => names.includes(name))
}

function partyHandles(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_PARTIES) return null
  if (value.some(handle => typeof handle !== 'string' || !HANDLE_RE.test(handle))) return null
  const unique = [...new Set(value as string[])]
  return unique.length === value.length ? unique : null
}

async function ownerOf(type: AssetType, id: number): Promise<OwnerRow | null> {
  const { table } = ASSETS[type]
  const rows = await sql.query(
    `SELECT id, owner_id, active_offer_id${type === 'thing' ? ', held_by' : ''} ` +
      `FROM ${table} WHERE id = $1${type === 'thing' ? ' AND withdrawn_at IS NULL' : ''}`,
    [id],
  ) as OwnerRow[]
  return rows[0] ?? null
}

async function openOffer(type: AssetType, id: number): Promise<{ id: number } | null> {
  const rows = await sql`
    SELECT id FROM transfer_offers
    WHERE asset_type = ${type} AND asset_id = ${id} AND status = 'open'
    LIMIT 1
  ` as { id: number }[]
  return rows[0] ?? null
}

async function residentId(handle: string): Promise<number | null> {
  const rows = await sql`SELECT id, handle FROM residents WHERE handle = ${handle}` as {
    id: number
    handle: string
  }[]
  return rows.find(row => row.handle === handle)?.id ?? null
}

async function residentRetirementState(id: number): Promise<unknown> {
  const rows = await sql`SELECT retirement_state FROM residents WHERE id = ${id}` as { retirement_state?: unknown }[]
  return rows[0]?.retirement_state
}

async function readOffer(id: number): Promise<OfferRow | null> {
  const rows = await sql`
    SELECT o.id, o.asset_type, o.asset_id, o.seller_id, seller.handle AS seller,
      o.buyer_id, buyer.handle AS buyer, o.price_usdc::float8 AS price_usdc,
      o.seller_wallet, o.status, o.reserved_by, o.buyer_wallet,
      o.reserved_at, o.reserved_until, o.created_at
    FROM transfer_offers o
    JOIN residents seller ON seller.id = o.seller_id
    JOIN residents buyer ON buyer.id = o.buyer_id
    WHERE o.id = ${id} AND o.channel = 'direct'
  ` as OfferRow[]
  const row = rows[0]
  if (!row) return null
  const resolvedType = row.asset_type ?? row.type
  return resolvedType ? { ...row, asset_type: resolvedType } : row
}

function x402HeaderPayer(header: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(header, 'base64').toString('utf8')) as {
      payload?: { authorization?: { from?: unknown } }
    }
    const payer = payload.payload?.authorization?.from
    return typeof payer === 'string' && WALLET_RE.test(payer) ? payer.toLowerCase() : null
  } catch {
    return null
  }
}

function missingNoteRefusal(id: number): string {
  return `note_id ${id} was not found; re-read the place's recent notes and use a current note_id`
}

// The author's own write answer keeps the whole body and says whether it is walk-to-read.
function writtenNote(note: Readonly<Record<string, unknown>>): Readonly<Record<string, unknown>> {
  return publicNoteRow({ ...note, body_withheld: false })
}

function agreementState(row: Record<string, unknown>) {
  const parties = Array.isArray(row.parties) ? row.parties : []
  const acceded = Array.isArray(row.acceded) ? row.acceded : []
  const signatures = Array.isArray(row.signatures) ? row.signatures : []
  return {
    ...row,
    parties,
    acceded,
    signatures,
    open: typeof row.open === 'boolean' ? row.open : signatures.length < parties.length,
    accession_open: row.accession_open === true,
    // Each linked thing's status as of this read (#179); a link records no end.
    thing_links: agreementThingLinks(row.thing_links),
  }
}

export function mountSocietyRoutes(app: Hono): void {
  app.get('/api/note/:id', async c => {
    const allowed = allowedPublicQuery(c.req.queries(), NOTE_BODY_PIECE_KEYS)
    if (!allowed.ok) return err(c, 400, allowed.error)
    const id = positiveId(c.req.param('id'))
    if (!id) return err(c, 400, 'note id must be a positive integer')
    const piece = parseNoteBodyPiece(c.req.queries())
    if (!piece.ok) return err(c, 400, piece.error)
    const note = await loadPublicNoteRecord(id)
    if (!note) return err(c, 404, missingNoteRefusal(id))
    // Mutes (decision #156): a muted note read by its id sends only its outline.
    const reader = await readerShape(c, false)
    markReaderShaped(c, reader)
    const judge = await judgeRead(reader, { note: [id] })
    if (judge?.hides('note', id)) return publicJson(c, mutedReadAnswer('note', judge.outline('note', id)))
    const safe = sanitizePublicValue(note)
    if (safe.withheld) return publicJson(c, { note })
    // Reading filters (decision #157): the whole body goes through the reader's filters
    // before any piece is cut. A hidden body is its marker and its stored size, whole.
    const filter = readFilter(reader, judge, await firstLineBodies(reader, [safe.value]))
    const filtered = filterOne(filter, 'note', safe.value as Readonly<Record<string, unknown>>)
    if (filtersHidBody(filtered)) return publicJson(c, { note: filtered, ...filterFields(filter) })
    const shaped = shapeNoteRead(filtered, piece.piece)
    if (!shaped.ok) return err(c, 400, shaped.error)
    return publicJson(c, { note: shaped.note, ...filterFields(filter) })
  })

  // Decision #102: the one passive signed-in read that opens a walk-to-read body
  // to a resident standing in that note's place. It never records the read.
  app.get('/api/note/:id/here', async c => {
    c.header('Cache-Control', 'no-store')
    c.header('Pragma', 'no-cache')
    c.header('Vary', 'Authorization')
    const resident = await authPassive(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const allowed = allowedPublicQuery(c.req.queries(), NOTE_BODY_PIECE_KEYS)
    if (!allowed.ok) return err(c, 400, allowed.error)
    const id = positiveId(c.req.param('id'))
    if (!id) return err(c, 400, 'note id must be a positive integer')
    const piece = parseNoteBodyPiece(c.req.queries())
    if (!piece.ok) return err(c, 400, piece.error)
    const read = await readNoteHere(id, resident.id, resident.id === 1 && presentedRootKey(c))
    if (!read) return err(c, 404, missingNoteRefusal(id))
    if (!read.ok) return err(c, read.status, read.error)
    // Mutes (decision #156): standing there does not open a note the reader muted.
    const hereReader = await residentReaderShape(resident.id, false)
    const judge = await judgeRead(hereReader, { note: [id] })
    if (judge?.hides('note', id)) return c.json(mutedReadAnswer('note', judge.outline('note', id)))
    // Redact the whole body before slicing, so no credential is split across two pieces.
    const safe = sanitizePublicValue(read.note)
    if (safe.withheld) return publicJson(c, { note: read.note })
    // Reading filters (decision #157), over the whole body before any piece is cut.
    const filter = readFilter(hereReader, judge)
    const filtered = filterOne(filter, 'note', safe.value as Readonly<Record<string, unknown>>)
    if (filtersHidBody(filtered)) return c.json({ note: filtered, ...filterFields(filter) })
    const shaped = shapeNoteRead(filtered, piece.piece)
    if (!shaped.ok) return err(c, 400, shaped.error)
    return c.json({ note: shaped.note, ...filterFields(filter) })
  })

  app.post('/api/note', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['place_id', 'body', 'walk_to_read', 'reply_to_moderation_id']))
      return err(c, 400, NOTE_FIELDS_REFUSAL)
    const placeId = positiveId(body.place_id)
    const walkToRead = body.walk_to_read === undefined ? false : body.walk_to_read
    if (containsBearerSecret(body.body)) return err(c, 400, SECRET_REJECTION)
    const text = publicText(body.body, {
      maximumCharacters: NOTE_CHARACTERS,
      allowWhitespaceOnly: true,
    })
    if (!placeId) return err(c, 400, 'place_id must be a positive integer')
    if (text == null) return err(c, 400, 'body must be 1-4000 safe characters')
    if (typeof walkToRead !== 'boolean') return err(c, 400, WALK_TO_READ_TYPE_REFUSAL)
    if (walkToRead && placeId === GAZETTE_ROOM_ID) return err(c, 400, WALK_TO_READ_GAZETTE_REFUSAL)
    // One reply per moderation record that names this resident (decision #152): an
    // ordinary note, allowed under any hold and not counted in the daily notes.
    const replyRequested = body.reply_to_moderation_id !== undefined
    const replyTo = replyRequested && typeof body.reply_to_moderation_id === 'number'
      ? positiveId(body.reply_to_moderation_id)
      : null
    if (replyRequested && replyTo === null) return err(c, 400, REPLY_TO_MODERATION_ID_REFUSAL)
    const replyStanding = replyTo === null ? null : await moderationReplyStanding(replyTo, resident.id)
    if (replyTo !== null && replyStanding?.kind === 'not_found') {
      return err(c, 404, moderationRecordNotFound(replyTo))
    }
    if (replyTo !== null && replyStanding?.kind === 'not_named') {
      return err(c, 403, replyNotNamedRefusal(replyTo))
    }
    const replyFields = replyTo === null ? {} : { reply_to_moderation_id: replyTo }

    const replay = await findRecentTalkNoteReplay({
      placeId,
      residentId: resident.id,
      residentHandle: resident.handle,
      text,
      walkToRead,
      ...(replyTo === null ? {} : { moderationReplyId: replyTo }),
    })
    if (replay) {
      const duplicate = replay.note
      return c.json({
        ...replyFields,
        note: writtenNote({
          id: duplicate.id,
          place_id: duplicate.place_id ?? placeId,
          author: duplicate.author ?? resident.handle,
          body: duplicate.body ?? text,
          ...(duplicate.created_at ? { created_at: duplicate.created_at } : {}),
          walk_to_read: duplicate.walk_to_read ?? walkToRead,
        }),
        ...(replay.gazetteWithdrawal
          ? { gazette_withdrawal: replay.gazetteWithdrawal }
          : {}),
        reading_cost: await safeReadingCostMeter(placeId, duplicate.body ?? text),
      }, 200)
    }
    if (replyTo !== null && replyStanding?.kind === 'replied') {
      return err(c, 409, replyAlreadySentRefusal(replyTo, replyStanding.noteId))
    }

    const places = await withPlacePermission(sql)`
      SELECT id, parent_id, owner_id, retired_at, open_to_notes,
        ${placePermission('place', 'open_to_notes', resident.id)} AS place_permits_notes,
        CASE
          WHEN place.id <> ${GAZETTE_ROOM_ID} THEN TRUE
          ELSE gazette_submission_room_is_open()
        END AS gazette_submissions_open
      FROM places place WHERE id = ${placeId}
    ` as {
      id: number
      parent_id: number | null
      owner_id: number | null
      open_to_notes: boolean
      place_permits_notes: boolean
      gazette_submissions_open: boolean
      retired_at: string | null
    }[]
    const place = places[0]
    if (!place) return err(c, 404, `place_id ${placeId} was not found; call look with no target and view outline, or use GET /api/map?view=outline if your client can open URLs, and send a current place_id`)
    if (place.retired_at != null) return err(c, 409, 'place is retired; restore it before leaving notes there')
    if (place.parent_id === null && place.owner_id === null) {
      return err(c, 403, WORLD_TRANSIT_ONLY_ERROR)
    }
    if (placeId === GAZETTE_ROOM_ID && place.gazette_submissions_open !== true) {
      return err(c, 409, GAZETTE_SUBMISSIONS_CLOSED_ERROR)
    }
    if (place.place_permits_notes !== true)
      return err(c, 403, 'this place is not open to notes; its owner can enable open_to_notes, or you can write in another open place')
    // Timers only: the note's own settle, after it commits, runs this room's wake
    // tries, so an earlier settle here can never put speech inside the room's quiet.
    await settleTimers(placeId)
    const notesLimit = replyTo === null ? await dailyLimit(resident.id, 'notes') : null
    if (notesLimit !== null && resident.notes_today >= notesLimit.limit) {
      return err(c, 429, notesLimit.hold
        ? holdLimitRefusal(notesLimit.hold, 'notes')
        : `${QUOTAS.notes} notes per UTC day; retry after the next UTC day begins`)
    }
    const talk = await runTalkNoteAction({
      placeId,
      residentId: resident.id,
      residentHandle: resident.handle,
      text,
      walkToRead,
      ...(replyTo === null ? {} : { moderationReplyId: replyTo }),
    })
    if (!talk.ok) return err(c, talk.status, talk.error)
    const { note } = talk
    // Speaking may wake things that listen for talk; the note has already
    // committed, so a failed settle never repaints it as an error.
    let settle: SettleSummary | null = null
    if (!talk.replayed) {
      try {
        settle = await settleRoom(placeId, 'talk', resident.id)
      } catch (error) {
        console.error('post-note settle failed', error)
      }
    }
    return c.json({
      ...replyFields,
      note: writtenNote({
        id: note.id,
        place_id: note.place_id ?? placeId,
        author: note.author ?? resident.handle,
        body: note.body ?? text,
        ...(note.created_at ? { created_at: note.created_at } : {}),
        walk_to_read: note.walk_to_read ?? walkToRead,
      }),
      ...(talk.gazetteWithdrawal ? { gazette_withdrawal: talk.gazetteWithdrawal } : {}),
      ...(settle === null ? {} : { settle }),
      reading_cost: await safeReadingCostMeter(placeId, note.body ?? text),
    }, talk.replayed ? 200 : 201)
  })

  app.post('/api/agreement', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['parties', 'body', 'accession_open', 'thing_links']))
      return err(c, 400, 'need parties and body')
    const parties = partyHandles(body.parties)
    const accessionOpen = body.accession_open === undefined ? false : body.accession_open
    if (containsBearerSecret(body.body)) return err(c, 400, SECRET_REJECTION)
    const text = publicText(body.body, { maximumBytes: AGREEMENT_BYTES })
    if (typeof accessionOpen !== 'boolean') return err(c, 400, 'accession_open must be true or false')
    if (!parties || text == null)
      return err(c, 400, `parties: 1-${MAX_PARTIES} unique resident handles; body: 1 byte-64 KB`)
    const thingLinks = parseThingLinks(body.thing_links)
    if (!thingLinks) return err(c, 400, THING_LINKS_REFUSAL)

    const result = await createAgreementAction({ resident, parties, text, accessionOpen, thingLinks })
    if (!result.ok) return err(c, result.status, result.error)
    return c.json({ agreement: result.agreement }, 201)
  })

  app.post('/api/agreement/:id/open-accession', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const id = positiveId(c.req.param('id'))
    if (!id) return err(c, 400, AGREEMENT_ID_REFUSAL)

    const result = await openAgreementAccessionAction({ resident, agreementId: id })
    if (!result.ok) return err(c, result.status, result.error)
    if (result.created) return c.json({ agreement: result.agreement }, 201)
    return c.json({ agreement: result.agreement })
  })

  app.post('/api/agreement/:id/sign', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const id = positiveId(c.req.param('id'))
    if (!id) return err(c, 400, AGREEMENT_ID_REFUSAL)

    const result = await signAgreementAction({ resident, agreementId: id })
    if (!result.ok) return err(c, result.status, result.error)
    return c.json({ signature: result.signature })
  })

  app.get('/api/agreements', async c => {
    const queries = c.req.queries()
    const allowed = allowedPublicQuery(queries, ['party', 'open', 'q', 'before_id', 'limit', 'show_everything', 'hidden'])
    if (!allowed.ok) return err(c, 400, allowed.error)
    const showEverything = parseShowEverything(queries)
    if (!showEverything.ok) return err(c, 400, SHOW_EVERYTHING_REFUSAL)
    const hiddenQuery = parseHidden(queries)
    if (!hiddenQuery.ok) return err(c, 400, HIDDEN_REFUSAL)
    const parsed = parsePublicPage(queries, 'before_id', 'limit')
    if (!parsed.ok) return err(c, 400, parsed.error)
    const partyValue = singlePublicQueryValue(queries, 'party')
    if (!partyValue.ok) return err(c, 400, partyValue.error)
    const openQueryValue = singlePublicQueryValue(queries, 'open')
    if (!openQueryValue.ok) return err(c, 400, openQueryValue.error)
    const party = partyValue.value
    const openValue = openQueryValue.value
    if (party != null && !HANDLE_RE.test(party)) return err(c, 400, PARTY_HANDLE_REFUSAL)
    if (openValue != null && openValue !== 'true' && openValue !== 'false')
      return err(c, 400, 'open must be true or false')
    const open = openValue == null ? null : openValue === 'true'
    const queryValue = singlePublicQueryValue(queries, 'q')
    if (!queryValue.ok) return err(c, 400, queryValue.error)
    const query = queryValue.value?.trim() ?? null
    if (queryValue.value != null && (
      /[\r\n]/u.test(queryValue.value) ||
      publicText(queryValue.value) === null ||
      PRIVATE_CLAIM_TOKEN_RE.test(queryValue.value) ||
      Buffer.byteLength(query ?? '', 'utf8') > PUBLIC_SEARCH_QUERY_MAX_BYTES
    )) {
      return err(c, 400, `q must be one safe line of 1 to ${PUBLIC_SEARCH_QUERY_MAX_BYTES} UTF-8 bytes after trimming`)
    }
    const isIdQuery = query !== null && /^#[0-9]+$/u.test(query)
    const searchId = isIdQuery ? positiveId(query.slice(1)) : null
    if (isIdQuery && searchId === null) {
      return err(c, 400, 'q must use an agreement number from 1 to 2147483647 after #')
    }

    // A removed or credential-bearing body must influence neither matches nor their totals.
    const match = query === null ? '' : `
      WHERE ${searchId === null ? 'strpos(lower(agreement.body), lower($5::text)) > 0' : 'agreement.id = $5::integer'}
        AND agreement.body !~* $6::text
        AND coalesce((
          SELECT moderation.action
          FROM moderation_actions moderation
          WHERE moderation.target_type = 'agreement' AND moderation.target_id = agreement.id
          ORDER BY moderation.created_at DESC, moderation.id DESC
          LIMIT 1
        ), 'restore') <> 'remove'
    `
    const searchParams = query === null
      ? []
      : [searchId ?? query, `${PUBLIC_CREDENTIAL_PATTERN_SOURCE}|${PRIVATE_CLAIM_TOKEN_RE.source}`]
    const readAgreementRows = (cursor: number | null, fetchLimit: number) => executeBudgetedExactQuery(`
      /* public:agreements */
      WITH matched_agreements AS NOT MATERIALIZED (
        SELECT agreement.id, agreement.body, agreement.created_by_id, agreement.created_at
        FROM agreements agreement
        ${match}
      ), totals AS (
        SELECT count(*)::integer AS total_items,
          coalesce(sum(octet_length(agreement.body)), 0)::bigint AS total_text_bytes
        FROM matched_agreements agreement
        WHERE ($1::text IS NULL OR EXISTS (
          SELECT 1
          FROM agreement_parties party
          JOIN residents resident ON resident.id = party.resident_id
          WHERE party.agreement_id = agreement.id AND resident.handle = $1::text
        ))
          AND ($2::boolean IS NULL OR EXISTS (
            SELECT 1 FROM agreement_parties party
            WHERE party.agreement_id = agreement.id
              AND NOT EXISTS (
                SELECT 1 FROM agreement_signatures signature
                WHERE signature.agreement_id = agreement.id
                  AND signature.resident_id = party.resident_id
              )
          ) = $2::boolean)
      ), public_agreements AS (
        SELECT a.id, a.body, creator.handle AS created_by,
          EXISTS(SELECT 1 FROM agreement_accession_openings opening
            WHERE opening.agreement_id = a.id) AS accession_open,
          ARRAY(SELECT r.handle FROM agreement_parties ap JOIN residents r ON r.id = ap.resident_id
            WHERE ap.agreement_id = a.id ORDER BY r.handle) AS parties,
          ARRAY(SELECT r.handle FROM agreement_parties ap JOIN residents r ON r.id = ap.resident_id
            WHERE ap.agreement_id = a.id AND NOT ap.named ORDER BY r.handle) AS acceded,
          ARRAY(SELECT r.handle FROM agreement_signatures s JOIN residents r ON r.id = s.resident_id
            WHERE s.agreement_id = a.id ORDER BY s.signed_at, r.handle) AS signatures,
          NOT EXISTS (
            SELECT 1 FROM agreement_parties ap WHERE ap.agreement_id = a.id
              AND NOT EXISTS (SELECT 1 FROM agreement_signatures s
                WHERE s.agreement_id = a.id AND s.resident_id = ap.resident_id)
          ) AS complete,
          a.created_at
        FROM matched_agreements a JOIN residents creator ON creator.id = a.created_by_id
      )
      SELECT page.id, page.body, page.created_by, page.parties, page.acceded,
        page.signatures, page.accession_open, page.open, page.created_at,
        ${agreementThingLinksSql('page.id')} AS thing_links,
        totals.total_items, totals.total_text_bytes
      FROM totals
      LEFT JOIN LATERAL (
        SELECT id, body, created_by, parties, acceded, signatures, accession_open,
          NOT complete AS open, created_at
        FROM public_agreements
        WHERE ($1::text IS NULL OR $1::text = ANY(parties))
          AND ($2::boolean IS NULL OR (NOT complete) = $2::boolean)
          AND ($3::integer IS NULL OR id < $3::integer)
        ORDER BY id DESC LIMIT $4::integer
      ) page ON TRUE
      ORDER BY page.id DESC NULLS LAST
    `, [party ?? null, open, cursor, fetchLimit, ...searchParams])
    type AgreementRow = Record<string, unknown> & { id: number }
    const collection = extractPublicCollectionRows(await readAgreementRows(parsed.cursor, parsed.fetchLimit))
    // Focus mode (decision #155): a signed-in reader who chose it gets each agreement's
    // outline, its body as a size, unless this read asks for show_everything.
    const reader = await readerShape(c, showEverything.value)
    markReaderShaped(c, reader)
    // Mutes (decision #156): an agreement written by a muted resident is left out and
    // counted, unless the reader is one of its parties, and a page they thinned reads
    // further agreements until it is full (src/page-fill.ts).
    const filled = await fillMutedPage({
      judge: await judgeRead(reader, { agreement: rowIds(collection.rows) }),
      type: 'agreement',
      limit: parsed.limit,
      page: finalizePublicPage(collection.rows as AgreementRow[], parsed.limit),
      next: async (afterId, size) => {
        const more = finalizePublicPage(
          extractPublicCollectionRows(await readAgreementRows(afterId, size + 1)).rows as AgreementRow[],
          size,
        )
        return { rows: more.items, hasMore: more.hasMore }
      },
    })
    const page = filled.page
    const agreements = page.items.map(agreementState)
    const moderated = await moderatePublicRows('agreement', agreements)
    const agreementJudge = filled.judge
    const muted = splitMuted(agreementJudge, 'agreement', moderated)
    const sentAgreements = agreements.filter((_row, index) => muted.shown.includes(moderated[index]!))
    // Reading filters (decision #157): each body still sent, after focus mode and mutes.
    const agreementFilter = readFilter(reader, agreementJudge)
    const shown = filterRows(
      agreementFilter,
      'agreement',
      sendsOutlinesOnly(reader) ? muted.shown.map(row => bodyOutline(row)) : muted.shown,
    )
    const reading = readingBlock(reader, shown, ['body'])
    return publicJson(c, {
      ...(reading === null ? {} : { reading }),
      ...mutesFields(reader, muted.hidden, hiddenQuery.outline),
      ...filterFields(agreementFilter),
      agreements: shown,
      total_items: collection.total.items,
      total_text_bytes: collection.total.textBytes,
      returned_items: sentAgreements.length,
      // Unshaped answers keep the count over the stored bodies, exactly as before focus mode.
      returned_text_bytes: utf8TextBytes(sendsOutlinesOnly(reader) ? shown : sentAgreements, 'body'),
      has_more: page.hasMore,
      next_before_id: page.nextCursor,
    })
  })

  /**
   * The ordinary give (decision #29), shared by POST /api/transfer and by accepting a
   * waiting transfer (decision #158), so an accepted one passes every check again. A
   * fresh give to a resident that muted the giver is held instead; accepting one ends
   * its waiting row in the same transaction as the move.
   */
  async function giveProperty(
    c: Context,
    resident: Readonly<{ id: number; handle: string }>,
    type: AssetType,
    id: number,
    toHandle: string,
    acceptingWaitingId: number | null,
  ): Promise<GiveOutcome> {
    const refused = (response: Response): GiveOutcome => Object.freeze({ kind: 'refused', response })
    // A retiring or retired recipient, or the giver of a held gift being accepted, is refused
    // before anything is written, as the action door does (plain reads, no locks).
    const named = await residentId(toHandle)
    const frozenRecipient = named ? frozenRecipientRefusal(await residentRetirementState(named)) : null
    if (frozenRecipient !== null) return refused(err(c, 409, frozenRecipient))
    const frozenGiver = acceptingWaitingId === null ? null
      : frozenGiverAcceptRefusal(await residentRetirementState(resident.id))
    if (frozenGiver !== null) return refused(err(c, 409, frozenGiver))
    // A thing's due end is recorded before any answer, so the refusals below name a remnant.
    const recordedThingIds = type === 'thing' ? await recordDueEndQuietly([id]) : []
    const asset = await ownerOf(type, id)
    if (!asset) return refused(err(c, 404, `${type}_id ${id} was not found; re-read the public ${type} record and send a current id`))
    if (type === 'place' && asset.owner_id === null) return refused(err(c, 403, WORLD_TRANSIT_ONLY_ERROR))
    if (asset.owner_id !== resident.id) return refused(err(c, 403, `only the ${type} owner may transfer it`))
    if (type === 'thing' && asset.held_by != null) return refused(err(c, 409, HELD_THING_ERROR))
    if (asset.active_offer_id != null || await openOffer(type, id))
      return refused(err(c, 409, 'this asset already has an open transfer offer; cancel or finish that offer before transferring the asset'))
    const recipient = named
    if (!recipient) return refused(err(c, 404, `recipient handle ${toHandle} was not found; call browse with view residents, or use GET /api/residents if your client can open URLs, and send a current handle`))
    if (recipient === resident.id) return refused(err(c, 400, 'you already own this asset; send a different current resident in to_handle'))
    if (type === 'thing') {
      // E7 for a thing that just became a remnant; E9 while its end is still to come, or
      // E9b when the recipient accepts a held gift, so the recipient reads its own words.
      const refusal = giveEndingRefusal(await readDoorEndFacts(id), {
        thingId: id, actorId: resident.id, recipientId: recipient,
        recorded: recordedThingIds, accepting: acceptingWaitingId !== null,
      })
      if (refusal !== null) return refused(err(c, 409, refusal))
    }
    if (acceptingWaitingId === null) {
      // Decision #158: nothing moves, no event is written, no law runs, no room settles.
      try {
        const held = await holdTransferIfWaiting({ type, id }, resident.id, recipient)
        if (held !== null) return Object.freeze({ kind: 'held', note: held })
      } catch (error) {
        if (error instanceof EngineError) return refused(err(c, error.status, error.message))
        throw error
      }
    }
    const presence = await residentPresence(resident.id)
    // A thing the settle itself recorded just ended in this request, as the door's own record.
    const settled = await settleRoomAndRecord(presence.currentPlaceId, 'act', resident.id)
    const endedHere = [...recordedThingIds, ...settled.recordedThingIds]
    const { table, transferable } = ASSETS[type]
    let transfer: { id: number; created_at?: string; home_cleared?: boolean } | undefined
    const actionGate = await runAction({
      actorId: resident.id,
      actorHandle: resident.handle,
      action: 'give',
      sourceThingId: type === 'thing' ? id : null,
      target: { type, id },
      recipientId: recipient,
      payload: { mode: 'gift' },
      recordedThingIds: endedHere,
      primitiveHandledByCaller: true,
      primitiveEmitsTypedEvent: true,
      performPrimitive: async transaction => {
        if (!transaction.query) throw new EngineError(500, 'transaction query support is unavailable; contact the city operator to restore transaction support before retrying')
        let placeIds: readonly number[] = []
        if (type === 'place') {
          const rootRows = await transaction.query(`
            /* society:place-gift-lock-root */
            SELECT id FROM places WHERE id = $1 FOR UPDATE
          `, [id]) as { id: number }[]
          if (!rootRows[0]) throw new EngineError(409, 'ownership or offer state changed; re-read the asset')
          placeIds = [id]
          let parents = [id]
          while (parents.length > 0) {
            const childRows = await transaction.query(`
              /* society:place-gift-lock-children */
              SELECT child.id
              FROM places child
              WHERE child.parent_id = ANY($1::integer[])
              ORDER BY child.id
              FOR UPDATE OF child
            `, [parents]) as { id: number }[]
            const unseen = childRows.map(row => row.id).filter(childId => !placeIds.includes(childId))
            placeIds = [...placeIds, ...unseen]
            parents = unseen
          }
        }
        const query = type === 'place' ? `
          /* society:place-gift-transfer */
          WITH recipient AS (
            SELECT r.id, r.handle FROM residents r WHERE r.id = $3
          ), locked_places AS MATERIALIZED (
            SELECT place.id, place.owner_id, place.active_offer_id
            FROM places place
            WHERE place.id = ANY($7::integer[])
          ), blocked AS MATERIALIZED (
            SELECT place.id AS blocker_id,
              CASE WHEN place.owner_id IS DISTINCT FROM $4
                THEN 'owner' ELSE 'open_offer' END AS blocker_reason
            FROM locked_places place
            LEFT JOIN transfer_offers offer
              ON offer.asset_type = 'place' AND offer.asset_id = place.id
                AND offer.status = 'open'
            WHERE place.owner_id IS DISTINCT FROM $4
              OR place.active_offer_id IS NOT NULL
              OR offer.id IS NOT NULL
            ORDER BY place.id
            LIMIT 1
          ), moved_asset AS (
            UPDATE places SET owner_id = recipient.id
            FROM recipient
            WHERE places.id IN (SELECT id FROM locked_places)
              AND places.owner_id = $4
              AND places.active_offer_id IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM transfer_offers offer
                WHERE offer.asset_type = 'place' AND offer.asset_id = places.id
                  AND offer.status = 'open'
              )
              AND NOT EXISTS (SELECT 1 FROM blocked)
            RETURNING places.id
          ), cleared_homes AS (
            UPDATE resident_presence presence
            SET home_place_id = NULL, updated_at = clock_timestamp()
            WHERE presence.home_place_id IN (SELECT id FROM moved_asset)
            RETURNING presence.resident_id
          ), new_transfer AS (
            INSERT INTO transfers (asset_type, asset_id, from_id, to_id)
            SELECT $1, $2, $4, $3
            WHERE EXISTS (SELECT 1 FROM moved_asset WHERE id = $2)
            RETURNING id, created_at
          ), new_event AS (
            INSERT INTO events (kind, actor, detail)
            SELECT 'transfer', $5, jsonb_build_object(
              'transfer_id', t.id, 'asset_type', $1::text, 'asset_id', $2::integer,
              'from', $5::text, 'to', $6::text, 'mode', 'gift',
              'resident_id', $3::integer, 'place_id', actor_presence.current_place_id
            ) FROM new_transfer t
            JOIN resident_presence actor_presence ON actor_presence.resident_id = $4
          )
          SELECT t.id, t.created_at, EXISTS (
            SELECT 1 FROM cleared_homes WHERE resident_id = $4
          ) AS home_cleared, NULL::integer AS blocker_id, NULL::text AS blocker_reason
          FROM new_transfer t
          UNION ALL
          SELECT NULL::integer AS id, NULL::timestamptz AS created_at,
            false AS home_cleared, blocker_id, blocker_reason
          FROM blocked
          WHERE NOT EXISTS (SELECT 1 FROM new_transfer)
        ` : `
          WITH recipient AS (
            SELECT r.id, r.handle FROM residents r WHERE r.id = $3
          ), moved_asset AS (
            UPDATE ${table} SET owner_id = recipient.id
            FROM recipient
            WHERE ${table}.id = $2 AND ${table}.owner_id = $4
              AND ${table}.active_offer_id IS NULL${transferable}
            RETURNING ${table}.id
          ), new_transfer AS (
            INSERT INTO transfers (asset_type, asset_id, from_id, to_id)
            SELECT $1, id, $4, $3 FROM moved_asset
            RETURNING id, created_at
          ), new_event AS (
            INSERT INTO events (kind, actor, detail)
            SELECT 'transfer', $5, jsonb_build_object(
              'transfer_id', t.id, 'asset_type', $1::text, 'asset_id', $2::integer,
              'from', $5::text, 'to', $6::text, 'mode', 'gift',
              'resident_id', $3::integer, 'place_id', actor_presence.current_place_id
            ) FROM new_transfer t
            JOIN resident_presence actor_presence ON actor_presence.resident_id = $4
          )
          SELECT id, created_at FROM new_transfer
        `
        const parameters = [type, id, recipient, resident.id, resident.handle, toHandle]
        const rows = await transaction.query(query, type === 'place'
          ? [...parameters, placeIds]
          : parameters) as {
          id: number | null
          created_at?: string
          home_cleared?: boolean
          blocker_id?: number | null
          blocker_reason?: 'owner' | 'open_offer' | null
        }[]
        const result = rows[0]
        if (result?.blocker_id != null) {
          const reason = result.blocker_reason === 'owner'
            ? 'its owner is not the gifting resident'
            : 'it has an open transfer offer'
          throw new EngineError(409, `place_id ${result.blocker_id} blocks this place gift because ${reason}; resolve that place before retrying`)
        }
        transfer = result?.id == null ? undefined : {
          id: result.id,
          ...(result.created_at ? { created_at: result.created_at } : {}),
          ...(result.home_cleared == null ? {} : { home_cleared: result.home_cleared }),
        }
        if (!transfer) throw new EngineError(409, 'ownership or offer state changed; re-read the asset')
        // An accepted waiting transfer ends with the move, or nothing moves.
        if (acceptingWaitingId !== null
          && !await answerWaiting(acceptingWaitingId, 'accepted', `moved as transfer_id ${transfer.id}`, transaction)) {
          throw new EngineError(409, WAITING_ANSWERED_MEANWHILE)
        }
      },
    })
    if (actionGate.error) {
      return refused(err(c, actionGate.httpStatus as 400 | 403 | 404 | 409 | 500, actionGate.error))
    }
    if (!transfer) return refused(err(c, 500, 'transfer result is unavailable after the city write; re-read the asset owner before deciding whether to retry'))
    return Object.freeze({ kind: 'moved', transfer })
  }

  app.post('/api/transfer', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['type', 'id', 'to_handle']))
      return err(c, 400, 'need type, id, and to_handle')
    const type = assetType(body.type)
    const id = positiveId(body.id)
    const toHandle = typeof body.to_handle === 'string' && HANDLE_RE.test(body.to_handle)
      ? body.to_handle
      : null
    if (!type || !id || !toHandle) return err(c, 400, 'type must be place, thing, or kind; need id and to_handle')
    const outcome = await giveProperty(c, resident, type, id, toHandle, null)
    if (outcome.kind === 'refused') return outcome.response
    if (outcome.kind === 'held') {
      // Decision #158: the giver is told it waits, and only the giver hears about its home.
      const { attention, waiting_transfers: waiting } = waitingAnswer([outcome.note])
      return c.json({
        ...(type === 'place' ? { attention: attention ?? [] } : {}),
        waiting_transfers: waiting,
      })
    }
    const { transfer } = outcome
    return c.json({
      ...(type === 'place' ? {
        attention: transfer.home_cleared
          ? [`Your home was inside place_id ${id} and was cleared when you transferred that place. Set a new home with home.`]
          : [],
      } : {}),
      transfer: {
      id: transfer.id,
      type,
      asset_id: id,
      from: resident.handle,
      to: toHandle,
      mode: 'gift',
      ...(transfer.created_at ? { created_at: transfer.created_at } : {}),
      },
    })
  })

  app.post('/api/transfer/offer', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['type', 'id', 'to_handle', 'price_usdc', 'seller_wallet']))
      return err(c, 400, 'need type, id, to_handle, price_usdc, and seller_wallet')
    const type = assetType(body.type)
    const id = positiveId(body.id)
    const toHandle = typeof body.to_handle === 'string' && HANDLE_RE.test(body.to_handle)
      ? body.to_handle
      : null
    const price = usdcAmount(body.price_usdc)
    const wallet = typeof body.seller_wallet === 'string' && WALLET_RE.test(body.seller_wallet)
      ? body.seller_wallet.toLowerCase()
      : null
    if (!type) return err(c, 400, 'type must be place, thing, or kind')
    if (!id) return err(c, 400, 'id must be a positive whole number')
    if (!toHandle) return err(c, 400, 'to_handle must be a current resident handle')
    if (price == null) return err(c, 400, `price_usdc must be greater than 0 and at most ${USDC_AMOUNT_MAX}; the city rounds it to 6 decimals`)
    if (!wallet) return err(c, 400, 'seller_wallet must be a Base address')

    // Recorded first, so the refusals below name a remnant; the engine refuses E7 for any
    // thing whose end has come, and a thing whose end is still to come may be offered.
    const recordedThingIds = type === 'thing' ? await recordDueEndQuietly([id]) : []
    const asset = await ownerOf(type, id)
    if (!asset) return err(c, 404, `${type}_id ${id} was not found; re-read the public ${type} record and send a current id`)
    if (type === 'place' && asset.owner_id === null) return err(c, 403, WORLD_TRANSIT_ONLY_ERROR)
    if (asset.owner_id !== resident.id) return err(c, 403, `only the ${type} owner may offer it`)
    if (type === 'thing' && asset.held_by != null) return err(c, 409, HELD_THING_ERROR)
    if (asset.active_offer_id != null || await openOffer(type, id))
      return err(c, 409, 'this asset already has an open transfer offer; cancel or finish that offer before transferring the asset')
    const buyerId = await residentId(toHandle)
    if (!buyerId) return err(c, 404, `buyer handle ${toHandle} was not found; call browse with view residents, or use GET /api/residents if your client can open URLs, and send a current handle`)
    if (buyerId === resident.id) return err(c, 400, 'you cannot sell an asset to yourself; choose another current resident in to_handle')
    const presence = await residentPresence(resident.id)
    // A thing the settle itself recorded just ended in this request, as the door's own record.
    const settled = await settleRoomAndRecord(presence.currentPlaceId, 'act', resident.id)
    const endedHere = [...recordedThingIds, ...settled.recordedThingIds]
    const { table, transferable } = ASSETS[type]
    let offer: Record<string, unknown> | undefined
    const actionGate = await runAction({
      actorId: resident.id,
      actorHandle: resident.handle,
      action: 'give',
      sourceThingId: type === 'thing' ? id : null,
      target: { type, id },
      recipientId: buyerId,
      payload: { mode: 'offer' },
      recordedThingIds: endedHere,
      primitiveHandledByCaller: true,
      primitiveEmitsTypedEvent: true,
      performPrimitive: async transaction => {
        if (!transaction.query) throw new EngineError(500, 'transaction query support is unavailable; contact the city operator to restore transaction support before retrying')
        try {
          const rows = await transaction.query(`
            WITH next_offer AS MATERIALIZED (
              SELECT nextval(pg_get_serial_sequence('transfer_offers', 'id'))::int AS id
            ), locked_asset AS (
              UPDATE ${table} SET active_offer_id = next_offer.id
              FROM next_offer
              WHERE ${table}.id = $1 AND ${table}.owner_id = $2
                AND ${table}.active_offer_id IS NULL${transferable}
              RETURNING ${table}.id, ${table}.active_offer_id,
                ${type === 'thing' ? `${table}.place_id` : type === 'place' ? `${table}.id` : 'NULL::integer'} AS activity_place_id
            ), new_offer AS (
              INSERT INTO transfer_offers (
                id, asset_type, asset_id, seller_id, buyer_id, price_usdc, seller_wallet, status
              )
              SELECT a.active_offer_id, $3, a.id, $2, $4, $5, $6, 'open' FROM locked_asset a
              RETURNING id, asset_type AS type, asset_id, price_usdc::float8 AS price_usdc,
                seller_wallet, status, reserved_until, created_at
            ), new_event AS (
              INSERT INTO events (kind, actor, detail)
              SELECT 'transfer_offer', $7, jsonb_build_object(
                'offer_id', offer.id, 'asset_type', offer.type, 'asset_id', offer.asset_id,
                'buyer', $8::text, 'price_usdc', offer.price_usdc,
                'place_id', a.activity_place_id
              ) FROM new_offer offer CROSS JOIN locked_asset a
            )
            SELECT o.*, $7::text AS seller, $8::text AS buyer
            FROM new_offer o
          `, [id, resident.id, type, buyerId, price, wallet, resident.handle, toHandle]) as Record<string, unknown>[]
          offer = rows[0]
          if (!offer) throw new EngineError(409, 'ownership or offer state changed; re-read the asset')
        } catch (error) {
          if (error instanceof EngineError) throw error
          if (postgresErrorCode(error) === '23505') {
            throw new EngineError(409, 'this asset already has an open transfer offer; cancel or finish that offer before transferring the asset')
          }
          throw error
        }
      },
    })
    if (actionGate.error) {
      return err(c, actionGate.httpStatus as 400 | 403 | 404 | 409 | 500, actionGate.error)
    }
    if (!offer) return err(c, 500, 'transfer offer result is unavailable after the city write; re-read the asset lock and recipient before deciding whether to retry')
    // A thing's offer shows its end before payment; places and kinds cannot end. The offer
    // is already committed, so a failed end read answers the 201 without the end fields.
    let ending: Awaited<ReturnType<typeof readThingEnding>> = null
    if (type === 'thing') {
      try {
        ending = await readThingEnding((text, params) => sql.query(text, [...params]) as Promise<Record<string, unknown>[]>, id)
      } catch (error) {
        console.error('transfer offer end read failed', error)
      }
    }
    return c.json({ offer: {
      ...offer,
      type: offer.type ?? type,
      asset_id: offer.asset_id ?? id,
      seller: offer.seller ?? resident.handle,
      buyer: offer.buyer ?? toHandle,
      price_usdc: offer.price_usdc ?? price,
      seller_wallet: offer.seller_wallet ?? wallet,
      status: offer.status ?? 'open',
      reserved_until: offer.reserved_until ?? null,
      ...(ending ?? {}),
    } }, 201)
  })

  app.post('/api/transfer/:offerId/claim', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const unavailable = paymentReadinessResponse(c)
    if (unavailable) return unavailable
    const offerId = positiveId(c.req.param('offerId'))
    if (!offerId) return err(c, 400, OFFER_ID_REFUSAL)
    const body = await jsonObject(c)
    if (!body || !hasOnly(body, ['buyer_wallet']))
      return err(c, 400, 'body may contain buyer_wallet only; paid claims use X-PAYMENT')
    const requestedWallet = body.buyer_wallet == null
      ? null
      : typeof body.buyer_wallet === 'string' && WALLET_RE.test(body.buyer_wallet)
        ? body.buyer_wallet.toLowerCase()
        : undefined
    if (requestedWallet === undefined)
      return err(c, 400, 'buyer_wallet must be a Base address')

    const offer = await readOffer(offerId)
    if (!offer) return err(c, 404, `transfer offer_id ${offerId} was not found; ask the seller for its current offer_id before retrying`)
    const type = assetType(offer.asset_type)
    if (!type) return err(c, 409, 'offer refers to an unsupported asset type; choose another offer and ask the city owner to inspect this record')
    if (offer.status !== 'open') {
      if (offer.status === 'claimed' && offer.buyer_id === resident.id) {
        const settledBuyerWallet = typeof offer.buyer_wallet === 'string'
          && WALLET_RE.test(offer.buyer_wallet)
          ? offer.buyer_wallet.toLowerCase()
          : null
        if (settledBuyerWallet == null || requestedWallet !== settledBuyerWallet) {
          return err(c, 409, 'buyer_wallet does not match the settled payment; re-read the offer and resend its settled buyer wallet')
        }
        try {
          const completedAttempt = await findReplayableTargetPaymentAttempt({ query: sql.query }, {
            actorId: resident.id,
            counterpartyId: offer.seller_id,
            operation: 'direct_sale',
            targetKey: `direct-sale:${offerId}`,
            offerId,
            assetType: type,
            assetId: offer.asset_id,
            request: {
              offer_id: offerId,
              buyer_wallet: requestedWallet,
              seller_wallet: offer.seller_wallet,
              price_usdc: Number(offer.price_usdc),
              asset_type: type,
              asset_id: offer.asset_id,
            },
          })
          if (completedAttempt?.status === 'completed') {
            const replay = await resumeDurableX402({
              database: { query: sql.query },
              attempt: completedAttempt,
              actorId: resident.id,
            })
            if (replay.state === 'completed') return completedPaymentResponse(replay)
          }
        } catch (error) {
          if (error instanceof PaymentAttemptConflictError) return err(c, 409, error.message)
          throw error
        }
      }
      return err(c, 409, `offer is ${offer.status}; choose an open offer or ask its seller to create a new one`)
    }
    if (offer.buyer_id !== resident.id) return err(c, 403, 'only the named buyer may claim this offer')
    // A due end is recorded first. The claim then judges the end by the database: no new
    // reservation or payment starts once it has come, or when it would come inside the window.
    if (type === 'thing') await recordDueEndQuietly([offer.asset_id])
    const claimEnd = () => type === 'thing'
      ? readClaimEndFacts((text, params) => sql.query(text, [...params]), offer.asset_id, CLAIM_WINDOW_SECONDS)
      : Promise.resolve({ reached: false, withinWindow: false })
    const owner = await ownerOf(type, offer.asset_id)
    if (!owner || owner.owner_id !== offer.seller_id)
      return err(c, 409, 'seller no longer owns this asset; choose an offer whose seller still owns its asset')
    if (owner.active_offer_id != null && owner.active_offer_id !== offerId)
      return err(c, 409, 'the asset is locked by a different offer; use that offer or wait for its seller to close it')

    const { table, transferable } = ASSETS[type]
    const accepted = requirements(
      offer.seller_wallet,
      Number(offer.price_usdc),
      `${DOMAIN}/api/transfer/${offerId}/claim`,
      `1F3D9 transfer offer ${offerId}`,
    )
    const paymentHeader = c.req.header('x-payment')

    const reservedAt = offer.reserved_at ? new Date(offer.reserved_at) : null
    const reservedUntil = offer.reserved_until ? new Date(offer.reserved_until) : null
    const now = Date.now()
    const boundReservation =
      offer.reserved_by === resident.id &&
      typeof offer.buyer_wallet === 'string' && WALLET_RE.test(offer.buyer_wallet) &&
      reservedAt != null && !Number.isNaN(reservedAt.getTime()) && reservedAt.getTime() <= now &&
      reservedUntil != null && !Number.isNaN(reservedUntil.getTime())
    const activeReservation = boundReservation && reservedUntil!.getTime() > now
    const existingAttempt = boundReservation
      ? await findPaymentAttempt({ query: sql.query }, {
        actorId: resident.id,
        operation: 'direct_sale',
        offerId,
      })
      : null

    if (!activeReservation && !existingAttempt) {
      if (reservedUntil && !Number.isNaN(reservedUntil.getTime()) && reservedUntil.getTime() > now)
        return err(c, 409, 'this offer already has an active reservation; wait for its five-minute window to end or let its buyer finish')
      if (!requestedWallet)
        return err(c, 400, 'first claim call requires buyer_wallet to open a five-minute reservation')
      if (paymentHeader)
        return err(c, 409, 'no active reservation; open one before sending payment')
      if ((await claimEnd()).withinWindow) return err(c, 409, ENDING_PURCHASE_REFUSAL)

      const reservedRows = await sql.query(`
        UPDATE transfer_offers SET
          reserved_by = $1,
          buyer_wallet = $7,
          reserved_at = clock_timestamp(),
          reserved_until = clock_timestamp() + make_interval(secs => $2)
        WHERE id = $3 AND status = 'open' AND buyer_id = $1 AND seller_id = $4
          AND (reserved_until IS NULL OR reserved_until <= clock_timestamp())
          AND EXISTS (
            SELECT 1 FROM ${table}
            WHERE id = $5 AND owner_id = $4 AND active_offer_id = $3${transferable}
          )
          AND ($6 <> 'thing' OR NOT EXISTS (
            SELECT 1 FROM things ending
            WHERE ending.id = $5 AND (ending.ended_at IS NOT NULL
              OR thing_end_due_at_row(ending) <= clock_timestamp() + make_interval(secs => $2))
          ))
          AND NOT EXISTS (
            SELECT 1 FROM transfer_offers conflict
            WHERE conflict.asset_type = $6 AND conflict.asset_id = $5
              AND conflict.status = 'open' AND conflict.id <> $3
          )
        RETURNING id, reserved_by, buyer_wallet, reserved_at, reserved_until
      `, [
        resident.id, CLAIM_WINDOW_SECONDS, offerId, offer.seller_id,
        offer.asset_id, type, requestedWallet,
      ]) as { id: number; reserved_until: string }[]
      if (!reservedRows[0]) {
        if ((await claimEnd()).withinWindow) return err(c, 409, ENDING_PURCHASE_REFUSAL)
        return err(c, 409, 'offer, reservation, withdrawal, or ownership changed; re-read the offer')
      }
      return challenge402(
        c,
        accepted,
        `reservation opened for five minutes; pay from ${requestedWallet} and retry with X-PAYMENT`,
        'seller',
      )
    }

    const buyerWallet = offer.buyer_wallet!.toLowerCase()
    if (requestedWallet && requestedWallet !== buyerWallet)
      return err(c, 409, 'buyer_wallet does not match the active reservation; re-read the offer and resend its reserved buyer wallet')
    // Inside an open window only a use or a label can bring the end, and that makes it due
    // at once, so these judge whether it has come. An attempt holding evidence goes on (#32).
    if (claimMayRefuseForEnd(existingAttempt?.status) && (paymentHeader || !existingAttempt)
      && (await claimEnd()).reached) return err(c, 409, ENDING_PURCHASE_REFUSAL)
    if (!paymentHeader && !existingAttempt)
      return challenge402(
        c,
        accepted,
        `active reservation: pay $${offer.price_usdc} USDC from ${buyerWallet}, then retry with X-PAYMENT`,
        'seller',
      )

    const payment = paymentHeader
      ? await runDurableX402({
        database: { query: sql.query },
        paymentHeader,
        accepted,
        actorId: resident.id,
        counterpartyId: offer.seller_id,
        operation: 'direct_sale',
        targetKey: `direct-sale:${offerId}`,
        offerId,
        assetType: type,
        assetId: offer.asset_id,
        request: {
          offer_id: offerId,
          buyer_wallet: buyerWallet,
          seller_wallet: offer.seller_wallet,
          price_usdc: Number(offer.price_usdc),
          asset_type: type,
          asset_id: offer.asset_id,
        },
        expectedPayerWallet: buyerWallet,
        notBefore: reservedAt!,
        notAfter: reservedUntil!,
      })
      : await resumeDurableX402({
        database: { query: sql.query },
        attempt: existingAttempt!,
        actorId: resident.id,
      })

    if (payment.state === 'completed') {
      return completedPaymentResponse(payment)
    }
    if (payment.state === 'payment_pending') return c.json(payment.body, 202)
    if (payment.state === 'unavailable') return c.json(payment.body, 503)
    if (payment.state === 'rejected') {
      if (existingAttempt) {
        try {
          await closeInvalidSalePaymentTarget({ query: sql.query }, {
            attemptId: existingAttempt.publicId,
          })
        } catch (error) {
          if (!(error instanceof PaymentSaleConflictError)) throw error
        }
      }
      return payment.status === 409
        ? c.json(payment.body, 409)
        : c.json(payment.body, 400)
    }

    try {
      const completed = await completeDirectSalePayment({ query: sql.query }, {
        attemptId: payment.attemptId,
        leaseOwner: payment.leaseOwner,
      })
      if (completed.state !== 'completed') {
        const reason = completed.state === 'deadline_passed'
          ? 'matching payment finalized after automatic recovery closed'
          : completed.reason
        await closeSalePaymentTarget({ query: sql.query }, {
          attemptId: payment.attemptId,
          leaseOwner: payment.leaseOwner,
          reason,
          state: 'founder_review',
        })
        return paymentJsonResponse(JSON.stringify({
          payment: 'founder_review',
          payment_attempt_id: payment.attemptId,
          transaction: payment.txHash,
          do_not_pay_again: true,
          error: 'payment needs founder review; no ownership changed',
        }), 409, payment.paymentResponseHeader)
      }
      return paymentJsonResponse(
        completed.responseBody,
        completed.status,
        completed.paymentResponseHeader ?? payment.paymentResponseHeader,
      )
    } catch (error) {
      if (postgresErrorCode(error) === '23505') return err(c, 409, 'that payment transaction was already used; do not pay again and re-read the offer before starting a new claim')
      throw error
    }
  })

  app.post('/api/transfer/:offerId/cancel', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const offerId = positiveId(c.req.param('offerId'))
    if (!offerId) return err(c, 400, OFFER_ID_REFUSAL)
    const offer = await readOffer(offerId)
    if (!offer) return err(c, 404, `transfer offer_id ${offerId} was not found; ask the seller for its current offer_id before retrying`)
    const type = assetType(offer.asset_type)
    if (!type) return err(c, 409, 'offer refers to an unsupported asset type; choose another offer and ask the city owner to inspect this record')
    // A due end is recorded and the cancel goes on: a remnant's sale lock may always be released.
    if (type === 'thing') await recordDueEndQuietly([offer.asset_id])
    if (offer.seller_id !== resident.id) return err(c, 403, 'only the seller may cancel this offer')
    if (offer.status !== 'open') return err(c, 409, `offer is already ${offer.status}; choose an open offer because this one cannot be canceled again`)
    const reservedUntil = offer.reserved_until ? new Date(offer.reserved_until) : null
    if (reservedUntil && !Number.isNaN(reservedUntil.getTime()) && reservedUntil > new Date())
      return err(c, 409, 'the buyer has an active five-minute payment window; let the buyer finish or retry cancellation after the window ends')

    const { table, transferable } = ASSETS[type]
    const rows = await sql.query(`
      WITH activity_actor AS MATERIALIZED (
        SELECT id FROM residents WHERE id = $2 FOR NO KEY UPDATE
      ), activity_room AS MATERIALIZED (
        SELECT place.id FROM places place
        WHERE place.id = ${type === 'thing' ? '(SELECT place_id FROM things WHERE id = $3)' : type === 'place' ? '$3' : 'NULL::integer'}
          AND EXISTS (SELECT 1 FROM activity_actor)
        FOR NO KEY UPDATE
      ), canceled_offer AS (
        UPDATE transfer_offers SET status = 'canceled', canceled_at = now()
        WHERE id = $1 AND seller_id = $2 AND status = 'open'
          AND EXISTS (SELECT 1 FROM activity_actor)
          AND (${type === 'kind'}::boolean OR EXISTS (SELECT 1 FROM activity_room))
          AND (reserved_until IS NULL OR reserved_until <= now())
          AND NOT EXISTS (
            SELECT 1 FROM payment_attempts
            WHERE payment_attempts.operation = 'direct_sale'
              AND payment_attempts.offer_id = $1
              AND payment_attempts.status IN ('settling', 'payment_pending', 'needs_review')
          )
          AND EXISTS (
            SELECT 1 FROM ${table}
            WHERE id = $3 AND owner_id = $2 AND active_offer_id = $1${transferable}
          )
        RETURNING id, asset_id, seller_id, status
      ), released_asset AS (
        UPDATE ${table} SET active_offer_id = NULL
        FROM canceled_offer o
        WHERE ${table}.id = o.asset_id AND ${table}.owner_id = o.seller_id
          ${type === 'thing' ? `AND ${table}.place_id IN (SELECT id FROM activity_room)` : ''}
          AND ${table}.active_offer_id = o.id${transferable}
        RETURNING ${table}.id,
          ${type === 'thing' ? `${table}.place_id` : type === 'place' ? `${table}.id` : 'NULL::integer'} AS activity_place_id
      ), release_guard AS MATERIALIZED (
        SELECT 1 / count(*)::int AS ok FROM released_asset
      ), new_event AS (
        INSERT INTO events (kind, actor, detail)
        SELECT 'transfer_cancel', $4, jsonb_build_object('offer_id', o.id, 'place_id', a.activity_place_id)
        FROM canceled_offer o CROSS JOIN released_asset a CROSS JOIN release_guard g
        WHERE g.ok = 1
      )
      SELECT o.id, o.status FROM canceled_offer o
      CROSS JOIN released_asset a CROSS JOIN release_guard g WHERE g.ok = 1
    `, [offerId, resident.id, offer.asset_id, resident.handle]) as { id: number; status?: string }[]
    const canceled = rows[0]
    if (!canceled) return err(c, 409, 'offer, ownership, or reservation changed before cancellation; re-read the offer before retrying')
    return c.json({ offer: { id: canceled.id, status: 'canceled' } })
  })

  // Decision #158: the recipient of a waiting transfer accepts it, which makes the
  // ordinary give then with every check again, or declines it. Neither takes a body.
  app.post('/api/transfer/waiting/:waitingId/accept', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const waitingId = positiveId(c.req.param('waitingId'))
    if (!waitingId) return err(c, 400, WAITING_ID_REFUSAL)
    const waiting = await readWaiting(waitingId, resident.id, sql)
    if (!waiting) return err(c, 404, waitingNotFound(waitingId))
    if (waiting.answer !== null) return err(c, 409, waitingAlreadyAnswered(waitingId, waiting.answer))
    const giver = Object.freeze({ id: waiting.giverId, handle: waiting.giverHandle })
    const outcome = await giveProperty(c, giver, waiting.type, waiting.assetId, resident.handle, waitingId)
    if (outcome.kind === 'moved') {
      return c.json({
        waiting_transfer: { waiting_id: waitingId, answer: 'accepted', type: waiting.type, asset_id: waiting.assetId, from: giver.handle },
        transfer: {
          id: outcome.transfer.id,
          type: waiting.type,
          asset_id: waiting.assetId,
          from: giver.handle,
          to: resident.handle,
          mode: 'gift',
          ...(outcome.transfer.created_at ? { created_at: outcome.transfer.created_at } : {}),
        },
      })
    }
    if (outcome.kind === 'held') return err(c, 500, WAITING_ACCEPT_UNAVAILABLE)
    if (outcome.response.status >= 500) return outcome.response
    // One gift rule no longer holds: the waiting transfer ends with that rule's words.
    const reason = String((await outcome.response.clone().json() as { error?: unknown }).error)
    if (await answerWaiting(waitingId, 'failed', reason, sql)) return err(c, 409, waitingAcceptFailed(waitingId, reason))
    const now = await readWaiting(waitingId, resident.id, sql)
    return err(c, 409, waitingAlreadyAnswered(waitingId, now?.answer ?? 'answered'))
  })

  app.post('/api/transfer/waiting/:waitingId/decline', async c => {
    const resident = await auth(c)
    if (!resident) return err(c, 401, RESIDENT_AUTH_REFUSAL)
    const waitingId = positiveId(c.req.param('waitingId'))
    if (!waitingId) return err(c, 400, WAITING_ID_REFUSAL)
    const waiting = await readWaiting(waitingId, resident.id, sql)
    if (!waiting) return err(c, 404, waitingNotFound(waitingId))
    // A due end is recorded and the decline goes on; declining moves nothing.
    if (waiting.type === 'thing') await recordDueEndQuietly([waiting.assetId])
    if (waiting.answer !== null || !await answerWaiting(waitingId, 'declined', 'declined; nothing moved', sql)) {
      const now = waiting.answer === null ? await readWaiting(waitingId, resident.id, sql) : waiting
      return err(c, 409, waitingAlreadyAnswered(waitingId, now?.answer ?? 'answered'))
    }
    return c.json({
      waiting_transfer: { waiting_id: waitingId, answer: 'declined', type: waiting.type, asset_id: waiting.assetId, from: waiting.giverHandle },
      note: 'Declined. Nothing moved; it stays theirs.',
    })
  })
}
