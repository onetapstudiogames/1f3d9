import { containsPrivateCredential } from './credential-safety.ts'
import { adInvitationTokenHash, newAdInvitationToken, tokenWindowHashes } from './ad-invitation-token.ts'
import { hostnameProblem } from './community-tool-submissions.ts'
import { positiveId } from './input.ts'
import { checkAdPictureHeader, type AdPictureType } from './ad-picture.ts'

// Decision 224: ad requests from /advertise, the owner's private list and invitations.
// Selling an ad is TWAMD's business, outside the city: never resident money, never fee credit.
export const AD_SPOTS = Object.freeze({
  window_top: Object.freeze({ name: 'Window top', where: 'Every window page', priceCents: 3000 }),
  place_pages: Object.freeze({ name: 'Place pages', where: 'Every place page', priceCents: 1500 }),
  conversations: Object.freeze({ name: 'Conversations', where: 'That tab', priceCents: 1500 }),
  talk: Object.freeze({ name: 'Talk', where: 'That tab', priceCents: 500 }),
  happenings: Object.freeze({ name: 'Happenings', where: 'That tab', priceCents: 500 }),
  agreements: Object.freeze({ name: 'Agreements', where: 'That tab', priceCents: 500 }),
  things: Object.freeze({ name: 'Things', where: 'That tab', priceCents: 500 }),
  gazette: Object.freeze({ name: 'Gazette', where: 'That tab', priceCents: 500 }),
  archive: Object.freeze({ name: 'Archive', where: 'That tab', priceCents: 500 }),
})
export type AdSpot = keyof typeof AD_SPOTS
const SPOT_NAMES = Object.keys(AD_SPOTS) as AdSpot[]

export const AD_REQUESTS_PER_ADDRESS_DAY = 3
export const AD_REQUESTS_WAITING_MAX = 50
export const AD_INVITATION_DAYS = 7
/** A request nobody answers closes this many days after it was sent, judged when read. */
export const AD_REQUEST_OPEN_DAYS = 30
/** Never-paid requests and invitations are deleted this many days after they end. */
export const AD_UNPAID_KEEP_DAYS = 30
export const AD_REQUEST_LIMITS = Object.freeze({
  bodyBytes: 256 * 1024,
  linkCharacters: 2_048,
  lineCharacters: 100,
  emailCharacters: 254,
})

// Common link shorteners and redirectors; the owner also opens every link by hand.
const SHORTENER_HOSTS = new Set([
  'bit.ly', 'buff.ly', 'cutt.ly', 'goo.gl', 'is.gd', 'lnkd.in', 'ow.ly', 'rb.gy', 'rebrand.ly',
  's.id', 'shorturl.at', 't.co', 't.ly', 'tiny.cc', 'tinyurl.com', 'v.gd',
])

export const AD_REQUEST_REFUSALS = Object.freeze({
  origin: 'This request did not come from the Advertise page, so nothing was saved. Open 1f3d9.com/advertise and try again.',
  closed: 'Advertising on the window is not open yet. Nothing was saved.',
  unavailable: 'Ad requests are not available right now. Nothing was saved. Try again later.',
  shape: `Send one JSON object with exactly spot, picture, link, line and email, up to ${AD_REQUEST_LIMITS.bodyBytes / 1024} KB. Nothing was saved.`,
  spot: 'Pick one of the spots on the Advertise page. Nothing was saved.',
  picture: 'Choose your picture again; it did not arrive whole. Nothing was saved.',
  link: 'Paste the full https:// link to the final page your ad opens, with no spaces. Nothing was saved.',
  linkLogin: 'That link has a login name or password in it. Paste the plain link to your page. Nothing was saved.',
  linkLong: `That link is over ${AD_REQUEST_LIMITS.linkCharacters.toLocaleString('en-US')} characters. Use a shorter link to the same page. Nothing was saved.`,
  linkHost: 'That link does not go to a public website. Paste the link to your own public page. Nothing was saved.',
  linkShortener: 'That link is a shortener or redirect. Paste the final page it opens instead. Nothing was saved.',
  line: `Write one line about the picture, 1 to ${AD_REQUEST_LIMITS.lineCharacters} characters. Nothing was saved.`,
  email: 'Type the email address the invitation should go to. Nothing was saved.',
  secret: 'That looks like a resident key or private code, so nothing was saved. Never paste one anywhere.',
  limited: `This connection already sent ${AD_REQUESTS_PER_ADDRESS_DAY} ad requests today (UTC). Nothing was saved. Try again after midnight UTC.`,
  full: 'Too many ads are waiting for an answer right now. Nothing was saved. Try again in a few days.',
  unconfirmed: "We couldn't confirm whether your ad was saved. Sending it again may make a second request and use another of today's three.",
})

export type AdRequestDraft = Readonly<{
  spot: AdSpot
  picture: Buffer
  pictureType: AdPictureType
  link: string
  line: string
  email: string
  /** The link as it was sent, before the URL parser tidied it; only looked through, never kept. */
  sentLink?: string
}>

export type AdRequestParse =
  | Readonly<{ ok: true; value: AdRequestDraft }>
  | Readonly<{ ok: false; message: string }>

const REQUEST_FIELDS = Object.freeze(['spot', 'picture', 'link', 'line', 'email'] as const)
const SPACE_OR_CONTROL = /[\s\u0000-\u001F\u007F-\u009F]/u
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/u
const BASE64 = /^[A-Za-z0-9+/]+={0,2}$/u
const EMAIL = /^[^\s@<>"(),;:]+@[^\s@<>"(),;:]+\.[^\s@<>"(),;:]{2,}$/u

function refusal(message: string): AdRequestParse {
  return Object.freeze({ ok: false, message })
}

const HOST_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u
const HOST_MAX_CHARACTERS = 253

/**
 * Why an ad link's host (as the URL parser gives it, lowercased and in punycode) is refused,
 * or null. One trailing dot is dropped; then at most 253 characters, at least two labels of
 * 1 to 63 of a-z, 0-9 and "-" not starting or ending with "-", a last label not all digits,
 * no IP address or internal name, and not a known shortener.
 */
export function adLinkHostProblem(hostname: string): 'host' | 'shortener' | null {
  const name = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname
  const labels = name.split('.')
  if (
    name.length > HOST_MAX_CHARACTERS
    || labels.length < 2
    || !labels.every(label => HOST_LABEL.test(label))
    || /^[0-9]+$/u.test(labels.at(-1)!)
    || hostnameProblem(name) !== null
  ) return 'host'
  return SHORTENER_HOSTS.has(name.replace(/^www\./u, '')) ? 'shortener' : null
}

function adLink(raw: string): Readonly<{ ok: true; href: string }> | Readonly<{ ok: false; message: string }> {
  const refused = (message: string) => Object.freeze({ ok: false as const, message })
  const candidate = raw.trim()
  if (SPACE_OR_CONTROL.test(candidate) || !/^https:\/\//iu.test(candidate)) return refused(AD_REQUEST_REFUSALS.link)
  // The text as sent is looked through for invitation tokens too, so it is held to the same length.
  if (candidate.length > AD_REQUEST_LIMITS.linkCharacters) return refused(AD_REQUEST_REFUSALS.linkLong)
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return refused(AD_REQUEST_REFUSALS.link)
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return refused(AD_REQUEST_REFUSALS.link)
  if (parsed.username || parsed.password) return refused(AD_REQUEST_REFUSALS.linkLogin)
  const hostProblem = adLinkHostProblem(parsed.hostname)
  if (hostProblem === 'host') return refused(AD_REQUEST_REFUSALS.linkHost)
  if (hostProblem === 'shortener') return refused(AD_REQUEST_REFUSALS.linkShortener)
  if (parsed.href.length > AD_REQUEST_LIMITS.linkCharacters) return refused(AD_REQUEST_REFUSALS.linkLong)
  return Object.freeze({ ok: true as const, href: parsed.href })
}

/**
 * The parsed JSON of POST /advertise/send. Every refusal here comes before the picture
 * is decoded, so none of them uses one of the day's tries.
 */
export function parseAdRequest(body: unknown): AdRequestParse {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal(AD_REQUEST_REFUSALS.shape)
  const input = body as Record<string, unknown>
  if (
    Object.keys(input).length !== REQUEST_FIELDS.length
    || !REQUEST_FIELDS.every(field => Object.hasOwn(input, field) && typeof input[field] === 'string')
  ) return refusal(AD_REQUEST_REFUSALS.shape)
  const spot = input.spot as string
  const text = [input.link, input.line, input.email] as string[]
  // An invitation token is checked later, by its hash, before a try is used (adRequestHoldsInvitation).
  if (text.some(value => containsPrivateCredential(value))) {
    return refusal(AD_REQUEST_REFUSALS.secret)
  }
  if (!(SPOT_NAMES as string[]).includes(spot)) return refusal(AD_REQUEST_REFUSALS.spot)
  const encoded = input.picture as string
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return refusal(AD_REQUEST_REFUSALS.picture)
  const picture = Buffer.from(encoded, 'base64')
  const header = checkAdPictureHeader(picture)
  if (!header.ok) return refusal(header.message)
  const link = adLink(input.link as string)
  if (!link.ok) return refusal(link.message)
  const line = (input.line as string).trim()
  if (line.length === 0 || [...line].length > AD_REQUEST_LIMITS.lineCharacters || CONTROL.test(line)) {
    return refusal(AD_REQUEST_REFUSALS.line)
  }
  const email = (input.email as string).trim()
  // Control characters are refused here, before a try is used; the database would refuse some later.
  if (email.length > AD_REQUEST_LIMITS.emailCharacters || CONTROL.test(email) || !EMAIL.test(email)) {
    return refusal(AD_REQUEST_REFUSALS.email)
  }
  return Object.freeze({ ok: true, value: Object.freeze({
    spot: spot as AdSpot, picture, pictureType: header.type, link: link.href, line, email,
    sentLink: (input.link as string).trim(),
  }) })
}

export type AdQuery = (text: string, params: readonly unknown[]) => Promise<readonly Record<string, unknown>[]>
/** One interactive transaction: every query inside sees the ones before it. */
export type AdTransaction = <T>(work: (query: AdQuery) => Promise<T>) => Promise<T>

const ADDRESS_HASH = /^[0-9a-f]{64}$/u
const WAITING_LOCK = 'ad-requests-waiting'

// Deletion on use (no schedule): old day counts, and never-paid data 30 days after it ended.
const SWEEP_SQL = `
  /* ads:sweep */
  WITH days AS (
    DELETE FROM ad_request_daily WHERE day < (now() AT TIME ZONE 'UTC')::date
  ), requests AS (
    DELETE FROM ad_requests request
    WHERE (request.status = 'declined' AND request.decided_at < clock_timestamp() - make_interval(days => $1::integer))
      OR (request.status = 'waiting'
        AND request.created_at < clock_timestamp() - make_interval(days => $1::integer + $2::integer))
      OR (request.status = 'approved' AND EXISTS (
        SELECT 1 FROM ad_versions version JOIN ad_invitations invitation ON invitation.version_id = version.id
        WHERE version.request_id = request.id AND version.status <> 'accepted'
          AND LEAST(COALESCE(invitation.closed_at, invitation.deadline), invitation.deadline)
            < clock_timestamp() - make_interval(days => $1::integer)
          -- Decision 225: a version whose PayPal subscription was saved stays with its payment records.
          AND NOT EXISTS (SELECT 1 FROM ad_subscriptions subscription WHERE subscription.version_id = version.id)
      ))
  )
  SELECT 1
`

async function sweep(query: AdQuery): Promise<void> {
  await query(SWEEP_SQL, [AD_UNPAID_KEEP_DAYS, AD_REQUEST_OPEN_DAYS])
}

const WAITING_WHERE = `status = 'waiting' AND created_at >= clock_timestamp() - make_interval(days => ${AD_REQUEST_OPEN_DAYS})`

export type AdAdmission = 'admitted' | 'limited' | 'full'

/**
 * Uses one of the address's tries for the day, unless the list is already full.
 * Called only once a request passed every check that needs no decoding.
 */
export async function admitAdRequest(query: AdQuery, addressHash: string): Promise<AdAdmission> {
  if (!ADDRESS_HASH.test(addressHash)) throw new TypeError('ad request address hash is invalid')
  await sweep(query)
  const rows = await query(`
    /* ads:admit */
    WITH waiting AS MATERIALIZED (
      SELECT count(*)::integer AS count FROM ad_requests WHERE ${WAITING_WHERE}
    ), admitted AS (
      INSERT INTO ad_request_daily (ip_hash, day, used)
      SELECT $1::text, (now() AT TIME ZONE 'UTC')::date, 1 FROM waiting WHERE waiting.count < $3::integer
      ON CONFLICT (ip_hash, day) DO UPDATE
        SET used = ad_request_daily.used + 1
        WHERE ad_request_daily.used < $2::integer
      RETURNING used
    )
    SELECT CASE
      WHEN (SELECT count FROM waiting) >= $3::integer THEN 'full'
      WHEN EXISTS (SELECT 1 FROM admitted) THEN 'admitted'
      ELSE 'limited'
    END AS outcome
  `, [addressHash, AD_REQUESTS_PER_ADDRESS_DAY, AD_REQUESTS_WAITING_MAX])
  const outcome = String(rows[0]?.outcome)
  if (outcome !== 'admitted' && outcome !== 'limited' && outcome !== 'full') throw new Error('ad request admission is unavailable')
  return outcome
}

export type AdSaveResult = Readonly<{ outcome: 'saved'; requestId: number }> | Readonly<{ outcome: 'full' }>

/**
 * Saves the rebuilt request while fewer than 50 wait; one send at a time holds the count.
 * Every send, the founder test path included, first deletes what has run out (decision 224).
 */
export async function saveAdRequest(
  transaction: AdTransaction,
  request: AdRequestDraft,
  sentBy: 'public' | 'test',
): Promise<AdSaveResult> {
  return transaction(async query => {
    await query('SELECT pg_advisory_xact_lock(hashtext($1::text))', [WAITING_LOCK])
    await sweep(query)
    const waiting = await query(`/* ads:waiting */ SELECT count(*)::integer AS count FROM ad_requests WHERE ${WAITING_WHERE}`, [])
    if (Number(waiting[0]?.count) >= AD_REQUESTS_WAITING_MAX) return Object.freeze({ outcome: 'full' as const })
    const rows = await query(`
      /* ads:save */
      INSERT INTO ad_requests (sent_by, spot, picture, picture_type, link, line, email)
      VALUES ($1::text, $2::text, decode($3::text, 'base64'), $4::text, $5::text, $6::text, $7::text)
      RETURNING id
    `, [sentBy, request.spot, request.picture.toString('base64'), request.pictureType, request.link, request.line, request.email])
    const requestId = positiveId(rows[0]?.id)
    if (requestId === null) throw new Error('ad request id is unavailable')
    return Object.freeze({ outcome: 'saved' as const, requestId })
  })
}

// The five states of the owner's list. Waiting means a PayPal checkout was made and no payment
// has counted, or the next paid month has not started; showing means a paid month covers now
// (the ad spots that show it arrive later).
export type AdListState = 'needs_you' | 'waiting' | 'invited' | 'showing' | 'ended'
export const AD_LIST_STATES: readonly AdListState[] = Object.freeze(['needs_you', 'waiting', 'invited', 'showing', 'ended'])

export type ListedAd = Readonly<{
  request_id: number
  version_id: number | null
  sent_by: 'public' | 'test'
  state: string
  spot: AdSpot
  spot_name: string
  price: string
  link: string
  line: string
  email: string
  picture_type: AdPictureType
  sent_at: string
  invitation_deadline: string | null
  ended_at: string | null
  /** The end of the last paid month, or null when no payment counted (decision 225). */
  paid_through: string | null
  /** A payment that buys no month is not yet returned in full: refund it in PayPal. */
  refund_due: boolean
  /** The ad's latest PayPal billing in plain words, or null when none was made. */
  billing: string | null
}>

function iso(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return date !== null && Number.isFinite(date.getTime()) ? date.toISOString() : null
}

export function adPrice(priceCents: number): string {
  return `$${priceCents / 100} a month`
}

const BILLING_STATES: Readonly<Record<string, string>> = Object.freeze({
  approval_pending: 'waiting for approval on PayPal',
  active: 'active',
  suspended: 'suspended by PayPal',
  cancelled: 'cancelled',
  expired: 'ended',
})

function billingWords(row: Readonly<Record<string, unknown>>): string | null {
  if (row.billing_state === null || row.billing_state === undefined) return null
  const state = BILLING_STATES[String(row.billing_state)] ?? String(row.billing_state)
  const environment = row.billing_environment === 'live' ? 'live' : 'PayPal practice'
  if (row.billing_cancel === 'failed') return `${state} (${environment}); the city could not cancel it: cancel it in PayPal`
  if (row.billing_cancel === 'wanted') {
    return `${state} (${environment}); the city has not confirmed it cancelled this: check PayPal and cancel it there if needed`
  }
  if (row.billing_cancel === 'done') return `cancelled by the city (${environment})`
  return `${state} (${environment})`
}

function listedAd(row: Readonly<Record<string, unknown>>): ListedAd {
  const requestId = positiveId(row.request_id)
  const spot = String(row.spot) as AdSpot
  const sentAt = iso(row.created_at)
  if (requestId === null || !(SPOT_NAMES as string[]).includes(spot) || sentAt === null) throw new Error('invalid ad list row')
  return Object.freeze({
    request_id: requestId,
    version_id: row.version_id === null ? null : positiveId(row.version_id),
    sent_by: row.sent_by === 'test' ? 'test' : 'public',
    state: String(row.state),
    spot,
    spot_name: AD_SPOTS[spot].name,
    price: adPrice(AD_SPOTS[spot].priceCents),
    link: String(row.link),
    line: String(row.line),
    email: String(row.email),
    picture_type: row.picture_type === 'image/jpeg' ? 'image/jpeg' : 'image/png',
    sent_at: sentAt,
    invitation_deadline: iso(row.deadline),
    ended_at: iso(row.ended_at),
    paid_through: iso(row.paid_through),
    refund_due: row.refund_due === true,
    billing: billingWords(row),
  })
}

// One row per request: what was sent while it waits, its version once approved, and since
// decision 225 its paid-through time, Refund due and its latest PayPal billing.
const LIST_SQL = `
  /* ads:list */
  SELECT request.id AS request_id, version.id AS version_id, request.sent_by, request.created_at,
    COALESCE(version.spot, request.spot) AS spot, COALESCE(version.link, request.link) AS link,
    COALESCE(version.line, request.line) AS line, COALESCE(version.email, request.email) AS email,
    COALESCE(version.picture_type, request.picture_type) AS picture_type, invitation.deadline,
    paid.owed AS refund_due, paid.paid_through, billing.state AS billing_state,
    billing.paypal_environment AS billing_environment, billing.cancel_state AS billing_cancel,
    CASE
      WHEN request.status = 'waiting' AND request.created_at >= clock_timestamp() - make_interval(days => $2::integer) THEN 'waiting for your answer'
      WHEN request.status = 'waiting' THEN 'closed unanswered'
      WHEN request.status = 'declined' THEN 'declined'
      WHEN paid.owed THEN 'refund due'
      WHEN version.status = 'withdrawn' THEN 'withdrawn'
      WHEN version.status = 'accepted' AND paid.paid_now THEN 'paid'
      WHEN version.status = 'accepted' AND paid.paid_through > clock_timestamp() THEN 'paid month not started'
      WHEN version.status = 'accepted' THEN 'paid month ended'
      WHEN version.status = 'invited' AND invitation.deadline > clock_timestamp() AND billing.subscription_id IS NOT NULL
        THEN 'waiting for payment'
      WHEN version.status = 'invited' AND invitation.deadline > clock_timestamp() THEN 'invited'
      WHEN version.status = 'invited' THEN 'invitation ran out'
      ELSE version.status
    END AS state,
    CASE
      WHEN request.status = 'waiting' THEN request.created_at + make_interval(days => $2::integer)
      WHEN request.status = 'declined' THEN request.decided_at
      WHEN version.status = 'withdrawn' THEN invitation.closed_at
      WHEN version.status = 'accepted' THEN paid.paid_through
      ELSE invitation.deadline
    END AS ended_at
  FROM ad_requests request
  LEFT JOIN ad_versions version ON version.request_id = request.id
  LEFT JOIN ad_invitations invitation ON invitation.version_id = version.id
  LEFT JOIN LATERAL (
    -- Paid now only inside a counted month that has started and not ended; owed while a payment
    -- that buys no month is not yet returned in full.
    SELECT max(LEAST(sale.covered_to, COALESCE(sale.ended_at, sale.covered_to))) FILTER (WHERE sale.counted) AS paid_through,
      COALESCE(bool_or(sale.counted AND sale.covered_from <= clock_timestamp()
        AND LEAST(sale.covered_to, COALESCE(sale.ended_at, sale.covered_to)) > clock_timestamp()), false) AS paid_now,
      COALESCE(bool_or(NOT sale.counted AND sale.ended_at IS NULL), false) AS owed
    FROM ad_sales sale JOIN ad_subscriptions subscription ON subscription.subscription_id = sale.subscription_id
    WHERE subscription.version_id = version.id
  ) paid ON true
  LEFT JOIN LATERAL (
    SELECT subscription_id, state, paypal_environment, cancel_state FROM ad_subscriptions
    WHERE version_id = version.id ORDER BY created_at DESC LIMIT 1
  ) billing ON true
`

const STATE_FILTER: Readonly<Record<AdListState, string>> = Object.freeze({
  needs_you: `state IN ('waiting for your answer', 'refund due')`,
  waiting: `state IN ('waiting for payment', 'paid month not started')`,
  invited: `state = 'invited'`,
  showing: `state = 'paid'`,
  ended: `state IN ('closed unanswered', 'declined', 'withdrawn', 'invitation ran out', 'paid month ended')`,
})

/** The owner's list for one state, newest first. Reading it also deletes what has run out. */
export async function readAdList(query: AdQuery, state: AdListState): Promise<readonly ListedAd[]> {
  await sweep(query)
  const rows = await query(`
    SELECT * FROM (${LIST_SQL}) listed WHERE ${STATE_FILTER[state]} ORDER BY request_id DESC LIMIT $1::integer
  `, [AD_REQUESTS_WAITING_MAX * 4, AD_REQUEST_OPEN_DAYS])
  return Object.freeze(rows.map(listedAd))
}

export type AdPicture = Readonly<{ bytes: Buffer; type: AdPictureType }>

/** The rebuilt picture of a request, from the request while it waits or its version after. */
export async function readAdPicture(query: AdQuery, requestId: number): Promise<AdPicture | null> {
  const rows = await query(`
    /* ads:picture */
    -- Base64 on the wire, as payment response bodies do, so every database client reads it alike.
    SELECT encode(COALESCE(version.picture, request.picture), 'base64') AS picture,
      COALESCE(version.picture_type, request.picture_type) AS picture_type
    FROM ad_requests request LEFT JOIN ad_versions version ON version.request_id = request.id
    WHERE request.id = $1::bigint
  `, [requestId])
  const row = rows[0]
  if (!row || typeof row.picture !== 'string') return null
  return Object.freeze({ bytes: Buffer.from(row.picture.replace(/\s+/gu, ''), 'base64'), type: row.picture_type === 'image/jpeg' ? 'image/jpeg' : 'image/png' })
}

export { adInvitationTokenHash }

/**
 * True when the link (as sent and as parsed), line or email holds the token of any invitation
 * the city made: every 43-character window of every long enough run, plain and with up to five
 * layers of percent escapes undone, is hashed the way tokens are and looked up (decision 224).
 * Text that only looks like an invitation link, with no such token, is not refused for it.
 */
export async function adRequestHoldsInvitation(query: AdQuery, request: AdRequestDraft): Promise<boolean> {
  const hashes = tokenWindowHashes([request.sentLink ?? request.link, request.link, request.line, request.email])
  if (hashes.length === 0) return false
  const rows = await query(`
    /* ads:tokens */
    SELECT EXISTS (SELECT 1 FROM ad_invitations WHERE token_hash = ANY($1::text[])) AS found
  `, [hashes])
  return rows[0]?.found === true
}

export type AdApproval =
  | Readonly<{ outcome: 'approved'; versionId: number; token: string; deadline: string }>
  | Readonly<{ outcome: 'not_found' | 'not_waiting' }>

/** One step: the request becomes its version and an invitation open 7 days. Only the hash is kept. */
export async function approveAdRequest(query: AdQuery, requestId: number): Promise<AdApproval> {
  await sweep(query)
  const token = newAdInvitationToken()
  const rows = await query(`
    /* ads:approve */
    WITH target AS MATERIALIZED (
      SELECT * FROM ad_requests WHERE id = $1::bigint FOR UPDATE
    ), version AS (
      INSERT INTO ad_versions (request_id, sent_by, spot, price_cents, picture, picture_type, link, line, email)
      SELECT id, sent_by, spot, ($3::jsonb ->> spot)::integer, picture, picture_type, link, line, email FROM target
      WHERE status = 'waiting' AND created_at >= clock_timestamp() - make_interval(days => $5::integer)
      RETURNING id
    ), invitation AS (
      INSERT INTO ad_invitations (version_id, token_hash, created_at, deadline)
      SELECT id, $2::text, now(), now() + make_interval(days => $4::integer) FROM version
      RETURNING deadline
    ), moved AS (
      UPDATE ad_requests request
      SET status = 'approved', decided_at = clock_timestamp(),
        spot = NULL, picture = NULL, picture_type = NULL, link = NULL, line = NULL, email = NULL
      FROM version WHERE request.id = $1::bigint
      RETURNING request.id
    )
    SELECT (SELECT count(*) FROM target)::integer AS found, (SELECT id FROM version) AS version_id,
      (SELECT deadline FROM invitation) AS deadline, (SELECT count(*) FROM moved)::integer AS moved
  `, [
    requestId,
    adInvitationTokenHash(token),
    JSON.stringify(Object.fromEntries(SPOT_NAMES.map(spot => [spot, AD_SPOTS[spot].priceCents]))),
    AD_INVITATION_DAYS,
    AD_REQUEST_OPEN_DAYS,
  ])
  const row = rows[0]
  if (Number(row?.found) === 0) return Object.freeze({ outcome: 'not_found' })
  const versionId = positiveId(row?.version_id)
  const deadline = iso(row?.deadline)
  if (versionId === null || deadline === null) return Object.freeze({ outcome: 'not_waiting' })
  return Object.freeze({ outcome: 'approved', versionId, token, deadline })
}

export type AdDecision = 'done' | 'not_found' | 'not_open'

/** Declines a waiting request that has not closed unanswered. */
export async function declineAdRequest(query: AdQuery, requestId: number): Promise<AdDecision> {
  await sweep(query)
  const rows = await query(`
    /* ads:decline */
    WITH target AS MATERIALIZED (SELECT id FROM ad_requests WHERE id = $1::bigint), declined AS (
      UPDATE ad_requests SET status = 'declined', decided_at = clock_timestamp()
      WHERE id = $1::bigint AND status = 'waiting'
        AND created_at >= clock_timestamp() - make_interval(days => $2::integer)
      RETURNING id
    )
    SELECT (SELECT count(*) FROM target)::integer AS found, (SELECT count(*) FROM declined)::integer AS changed
  `, [requestId, AD_REQUEST_OPEN_DAYS])
  if (Number(rows[0]?.found) === 0) return 'not_found'
  return Number(rows[0]?.changed) === 1 ? 'done' : 'not_open'
}

/** Closes an invitation at once while it is open and not yet accepted. */
export async function withdrawAdVersion(query: AdQuery, versionId: number): Promise<AdDecision> {
  await sweep(query)
  const rows = await query(`
    /* ads:withdraw */
    WITH target AS MATERIALIZED (SELECT id FROM ad_versions WHERE id = $1::bigint), withdrawn AS (
      UPDATE ad_versions version SET status = 'withdrawn', status_at = clock_timestamp()
      FROM ad_invitations invitation
      WHERE version.id = $1::bigint AND invitation.version_id = version.id AND version.status = 'invited'
        AND invitation.closed_at IS NULL AND invitation.deadline > clock_timestamp()
      RETURNING version.id
    ), closed AS (
      UPDATE ad_invitations SET closed_at = clock_timestamp()
      WHERE version_id IN (SELECT id FROM withdrawn)
      RETURNING id
    )
    SELECT (SELECT count(*) FROM target)::integer AS found, (SELECT count(*) FROM closed)::integer AS changed
  `, [versionId])
  if (Number(rows[0]?.found) === 0) return 'not_found'
  return Number(rows[0]?.changed) === 1 ? 'done' : 'not_open'
}

export type AdInvitation = Readonly<{
  versionId: number
  sentBy: 'public' | 'test'
  spot: AdSpot
  priceCents: number
  price: string
  deadline: string
  line: string
}>

/** An invitation is open only before its deadline and while not closed, judged now. */
export async function readOpenAdInvitation(query: AdQuery, token: string): Promise<AdInvitation | null> {
  if (!/^[A-Za-z0-9_-]{43}$/u.test(token)) return null
  const rows = await query(`
    /* ads:invitation */
    SELECT version.id, version.sent_by, version.spot, version.price_cents, version.line, invitation.deadline
    FROM ad_invitations invitation JOIN ad_versions version ON version.id = invitation.version_id
    WHERE invitation.token_hash = $1::text AND invitation.closed_at IS NULL
      AND invitation.deadline > clock_timestamp() AND version.status = 'invited'
  `, [adInvitationTokenHash(token)])
  const row = rows[0]
  const deadline = iso(row?.deadline)
  const versionId = positiveId(row?.id)
  if (!row || deadline === null || versionId === null || !(SPOT_NAMES as string[]).includes(String(row.spot))) return null
  return Object.freeze({
    versionId,
    sentBy: row.sent_by === 'test' ? 'test' : 'public',
    spot: row.spot as AdSpot,
    priceCents: Number(row.price_cents),
    price: adPrice(Number(row.price_cents)),
    deadline,
    line: String(row.line),
  })
}
