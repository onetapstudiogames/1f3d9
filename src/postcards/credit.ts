import { issueCityFeeCredit, type CityCreditDatabase } from '../city-credit.ts'
import { HANDLE_RE } from '../core-primitives.ts'
import { containsPrivateCredential } from '../credential-safety.ts'
import { FREE_CREDIT_REQUEST_LIMITS, FREE_CREDIT_REQUEST_REFUSALS } from '../free-credit-requests.ts'
import { positiveId } from '../input.ts'
import { POSTCARD_EDITION, postcardsAreOpen } from './edition.ts'

// Decision 229: at the end of the yearly postcard a person may send one free fee credit to a
// resident. Founder resident #1 approved them ahead of time inside the two rules below.
export const POSTCARD_CREDITS_PER_DAY = 25
/** Read by the resident who gets the credit. It never says whose postcard was open. */
export const POSTCARD_CREDIT_REASON =
  'Someone looking through the window sent you this free credit with the yearly postcard from the city.'
/** What was typed is repeated in the answer, cut to this many characters. */
export const POSTCARD_CREDIT_SHOWN_CHARACTERS = 40

export const POSTCARD_CREDIT_REFUSALS = Object.freeze({
  origin: "This did not come from the city's postcard page, so nothing was sent. Open 1f3d9.com/postcards and try again.",
  shape: `Send one JSON object with exactly resident, a name or number in quotes, up to ${FREE_CREDIT_REQUEST_LIMITS.bodyBytes} bytes.`,
  empty: "Type a resident's name or number first.",
  unavailable: 'Free credits with the postcard are not available right now. Nothing was sent. Try again later.',
  alreadySent: 'You already sent one today. You can send another after midnight UTC.',
  dayEmpty: `Today's ${POSTCARD_CREDITS_PER_DAY} are gone. Try again after midnight UTC.`,
  closed: 'Free credits with the postcard are closed. They come back next December.',
  unsure: "We couldn't tell if that went through. Try again. It can't send twice in one day.",
})

export function postcardResidentUnknown(typed: string): string {
  return `No resident called ${typed}. Check the name and try again.`
}

export function postcardResidentTooNew(handle: string): string {
  return `${handle} moved in after this opened, so it can't get one this year. Pick another resident.`
}

export function postcardResidentNotActive(handle: string): string {
  return `${handle} is retiring or retired, so it can't get one. Pick another resident.`
}

/** At most one of id and handle is set; neither means no resident can have what was typed. */
export type PostcardCreditTarget = Readonly<{ typed: string; id: number | null; handle: string | null }>

export type PostcardCreditParseResult =
  | Readonly<{ ok: true; value: PostcardCreditTarget }>
  | Readonly<{ ok: false; message: string }>

export type PostcardCreditResult =
  | Readonly<{ outcome: 'sent' | 'too_new' | 'not_active'; resident: string }>
  | Readonly<{ outcome: 'unknown' | 'already_sent' | 'day_empty' | 'closed' }>

/** One real database transaction: everything in work happens, or none of it does. */
export type PostcardCreditTransaction = <T>(work: (database: CityCreditDatabase) => Promise<T>) => Promise<T>

const FOUNDER_ID = 1
const SEND_LOCK = 'postcard-credit'
const IP_HASH = /^[0-9a-f]{64}$/u
const HIDDEN_CHARACTERS = /[\p{C}\p{Zl}\p{Zp}]/gu

function shown(typed: string): string {
  const characters = [...typed]
  return characters.length > POSTCARD_CREDIT_SHOWN_CHARACTERS
    ? `${characters.slice(0, POSTCARD_CREDIT_SHOWN_CHARACTERS).join('')}...`
    : typed
}

/**
 * The body is the parsed JSON value of POST /api/postcards/credit. A name or a number, any
 * capitals, with or without # or @ in front; as elsewhere in the city, @1234 is the name 1234.
 */
export function parsePostcardCredit(body: unknown): PostcardCreditParseResult {
  const refusal = (message: string): PostcardCreditParseResult => Object.freeze({ ok: false, message })
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal(POSTCARD_CREDIT_REFUSALS.shape)
  const raw = (body as Record<string, unknown>).resident
  if (Object.keys(body).length !== 1 || typeof raw !== 'string') return refusal(POSTCARD_CREDIT_REFUSALS.shape)
  const typed = raw.replace(HIDDEN_CHARACTERS, '').trim()
  // The answer repeats what was typed, so a key or code stops here.
  if ([raw, typed].some(containsPrivateCredential)) return refusal(FREE_CREDIT_REQUEST_REFUSALS.secret)
  const name = typed.replace(/^[#@]/u, '').toLowerCase()
  if (name === '') return refusal(POSTCARD_CREDIT_REFUSALS.empty)
  const isNumber = /^[0-9]+$/u.test(name) && !typed.startsWith('@')
  return Object.freeze({
    ok: true,
    value: Object.freeze({
      typed: shown(typed),
      id: isNumber ? positiveId(name) : null,
      handle: !isNumber && HANDLE_RE.test(name) ? name : null,
    }),
  })
}

function dayKeys(day: string): readonly string[] {
  return Array.from({ length: POSTCARD_CREDITS_PER_DAY }, (_, index) =>
    `postcard-${day}-${String(index + 1).padStart(2, '0')}`)
}

/** The resident who would get the credit, or why it can't: nobody by that name, too new, or leaving. */
async function readResident(
  database: CityCreditDatabase,
  target: PostcardCreditTarget,
  lock: '' | 'FOR SHARE',
): Promise<Readonly<{ residentId: number; resident: string }> | PostcardCreditResult> {
  const residents = await database.query(`
    /* postcard-credit:resident */
    SELECT id, handle, joined_at >= $3::timestamptz AS is_new, retirement_state
    FROM residents WHERE id = $1::integer OR handle = $2::text
    ${lock}
  `, [target.id, target.handle, POSTCARD_EDITION.opensAt])
  const residentId = positiveId(residents[0]?.id)
  if (residentId === null) return Object.freeze({ outcome: 'unknown' as const })
  const resident = String(residents[0]?.handle)
  if (residents[0]?.is_new !== false) return Object.freeze({ outcome: 'too_new' as const, resident })
  if (residents[0]?.retirement_state !== 'active') return Object.freeze({ outcome: 'not_active' as const, resident })
  return Object.freeze({ residentId, resident })
}

/**
 * Sends one credit, or says why not. The lock lets one send through at a time, and the credit
 * and the connection's count commit together; every refusal writes neither.
 */
export async function sendPostcardCredit(
  plain: CityCreditDatabase,
  transaction: PostcardCreditTransaction,
  target: PostcardCreditTarget,
  ipHash: string,
  nowMs: () => number,
): Promise<PostcardCreditResult> {
  if (!IP_HASH.test(ipHash)) throw new TypeError('postcard credit address hash is invalid')
  // One read outside the transaction, so a flood of wrong names never waits on the lock. All of
  // it is checked again under the lock.
  const early = await readResident(plain, target, '')
  if ('outcome' in early) return early
  return await transaction(async database => {
    await database.query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [SEND_LOCK])
    // Read again under the lock: a send may have waited past closing time.
    if (!postcardsAreOpen(nowMs())) return Object.freeze({ outcome: 'closed' as const })
    // The database's own clock, read after the wait, so days only move forward.
    const days = await database.query(`/* postcard-credit:day */
      SELECT (clock_timestamp() AT TIME ZONE 'UTC')::date::text AS day`)
    const day = String(days[0]?.day)
    await database.query('/* postcard-credit:sweep */ DELETE FROM free_credit_request_limits WHERE day < $1::date', [day])

    const found = await readResident(database, target, 'FOR SHARE')
    if ('outcome' in found) return found
    const { residentId, resident } = found

    const sentToday = await database.query(`/* postcard-credit:connection */
      SELECT used FROM free_credit_request_limits WHERE ip_hash = $1::text AND day = $2::date`, [ipHash, day])
    if (sentToday.length > 0) return Object.freeze({ outcome: 'already_sent' as const })
    const keys = dayKeys(day)
    const taken = await database.query(`/* postcard-credit:taken */
      SELECT source_key FROM city_credit_entries WHERE source_key = ANY($1::text[])`, [keys])
    const takenKeys = new Set(taken.map(row => String(row.source_key)))
    const sourceKey = keys.find(key => !takenKeys.has(key))
    if (sourceKey === undefined) return Object.freeze({ outcome: 'day_empty' as const })

    await database.query(`/* postcard-credit:count */
      INSERT INTO free_credit_request_limits (ip_hash, day, used) VALUES ($1::text, $2::date, 1)`, [ipHash, day])
    const issued = await issueCityFeeCredit(database, {
      founderId: FOUNDER_ID, residentId, sourceKey, reason: POSTCARD_CREDIT_REASON,
    })
    // Throwing rolls everything back: a key someone else took is not a credit from this send.
    if (issued.disposition !== 'created') throw new Error('postcard credit source key was already used')
    return Object.freeze({ outcome: 'sent' as const, resident })
  })
}
