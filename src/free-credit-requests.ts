import { containsBearerSecret, positiveId } from './input.ts'
import { HANDLE_RE } from './core-primitives.ts'
import { PRIVATE_CLAIM_TOKEN_RE } from './credential-safety.ts'
import { publicHostname } from './community-tool-submissions.ts'

// Decision 212: the window's Free Credits! pop-up asks founder resident #1 for one
// free fee credit. Nothing here grants credit; the founder checks each link by hand.
export const FREE_CREDIT_REQUESTS_PER_IP_DAY = 3
export const FREE_CREDIT_REQUEST_LIMITS = Object.freeze({
  urlCharacters: 2_048,
  bodyBytes: 4_096,
  handleBodyBytes: 256,
})
export const FREE_CREDIT_REQUEST_RETENTION_DAYS = 90

export const FREE_CREDIT_REQUEST_REFUSALS = Object.freeze({
  origin: 'This request did not come from the city window, so nothing was saved. Open 1f3d9.com/window and try again.',
  shape: `Send one JSON object with exactly post_url and resident_handle, up to ${FREE_CREDIT_REQUEST_LIMITS.bodyBytes} bytes.`,
  link: `Paste the full link to your public post, starting with https:// or http://, up to ${FREE_CREDIT_REQUEST_LIMITS.urlCharacters} characters.`,
  host: 'That link does not go to a public website. Paste the link to your public post.',
  secret: 'That looks like a resident key or private code, so nothing was saved. Never paste one anywhere. If it is a resident key, replace it now; if it is a recovery code, make a new set.',
  handle: "Type the resident's name exactly as the window shows it: 3 to 32 lowercase letters, numbers and dashes.",
  limited: `This connection already sent ${FREE_CREDIT_REQUESTS_PER_IP_DAY} requests today (UTC). Nothing was saved. Try again after midnight UTC.`,
  unavailable: 'Free credit requests are not available right now. Nothing was saved. Try again later.',
})

export function freeCreditResidentNotFound(handle: string): string {
  return `No resident is named ${handle}. Check the name on the window and try again.`
}

export function freeCreditResidentNotActive(handle: string): string {
  return `${handle} is retiring or retired, so it cannot get fee credit. Pick another resident.`
}

export type FreeCreditRequest = Readonly<{
  postUrl: string
  residentHandle: string
}>

export type FreeCreditRequestParseResult =
  | Readonly<{ ok: true; value: FreeCreditRequest }>
  | Readonly<{ ok: false; message: string }>

export type FreeCreditRequestQuery = (
  text: string,
  params: readonly unknown[],
) => Promise<readonly Record<string, unknown>[]>

export type FreeCreditRequestSubmitResult = Readonly<{
  outcome: 'queued' | 'rate_limited' | 'resident_not_found' | 'resident_not_active'
}>

export type ListedFreeCreditRequest = Readonly<{
  id: number
  post_url: string
  resident: Readonly<{ id: number; handle: string }>
  submitted_at: string
}>

export type FreeCreditRequestList = Readonly<{
  waitingCount: number
  requests: readonly ListedFreeCreditRequest[]
}>

export type FreeCreditRequestOutcome = 'credited' | 'declined'
export type FreeCreditRequestHandleResult = Readonly<{
  disposition: 'handled' | 'already_handled' | 'not_found' | 'needs_credit'
  outcome: FreeCreditRequestOutcome | null
}>

const IP_HASH = /^[0-9a-f]{64}$/u
const REQUEST_FIELDS = Object.freeze(['post_url', 'resident_handle'] as const)
const LINK_SPACE_OR_CONTROL = /[\s\u0000-\u001F\u007F-\u009F]/u
const SUBMIT_OUTCOMES: readonly string[] = ['queued', 'rate_limited', 'resident_not_found', 'resident_not_active']
const OUTCOMES: readonly string[] = ['credited', 'declined']

function refusal(message: string): FreeCreditRequestParseResult {
  return Object.freeze({ ok: false, message })
}

function postLink(raw: string): string | null | 'host' {
  const candidate = raw.trim()
  if (LINK_SPACE_OR_CONTROL.test(candidate) || !/^https?:\/\//iu.test(candidate)) return null
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    return null
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:')
    || !parsed.hostname
    || parsed.username
    || parsed.password
    || parsed.href.length > FREE_CREDIT_REQUEST_LIMITS.urlCharacters
  ) return null
  return publicHostname(parsed.hostname) ? parsed.href : 'host'
}

/** The body is the parsed JSON value of POST /api/free-credit-requests. */
export function parseFreeCreditRequest(body: unknown): FreeCreditRequestParseResult {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return refusal(FREE_CREDIT_REQUEST_REFUSALS.shape)
  const input = body as Record<string, unknown>
  const keys = Object.keys(input)
  if (
    keys.length !== REQUEST_FIELDS.length
    || !REQUEST_FIELDS.every(field => Object.hasOwn(input, field) && typeof input[field] === 'string')
  ) return refusal(FREE_CREDIT_REQUEST_REFUSALS.shape)
  const rawLink = input.post_url as string
  const rawHandle = input.resident_handle as string
  if ([rawLink, rawHandle].some(value => containsBearerSecret(value) || PRIVATE_CLAIM_TOKEN_RE.test(value))) {
    return refusal(FREE_CREDIT_REQUEST_REFUSALS.secret)
  }
  const link = postLink(rawLink)
  if (link === 'host') return refusal(FREE_CREDIT_REQUEST_REFUSALS.host)
  if (link === null) return refusal(FREE_CREDIT_REQUEST_REFUSALS.link)
  const residentHandle = rawHandle.trim()
  if (!HANDLE_RE.test(residentHandle)) return refusal(FREE_CREDIT_REQUEST_REFUSALS.handle)
  return Object.freeze({ ok: true, value: Object.freeze({ postUrl: link, residentHandle }) })
}

const SUBMIT_SQL = `
  /* free-credit:submit */
  WITH expired AS (
    DELETE FROM free_credit_request_limits old
    WHERE old.day < (now() AT TIME ZONE 'UTC')::date
  ), aged AS (
    DELETE FROM free_credit_requests old
    WHERE old.handled_at < clock_timestamp() - make_interval(days => $5::integer)
  ), requested_resident AS MATERIALIZED (
    SELECT id, retirement_state FROM residents WHERE handle = $4::text
  ), admitted AS (
    INSERT INTO free_credit_request_limits (ip_hash, day, used)
    SELECT $1::text, (now() AT TIME ZONE 'UTC')::date, 1
    FROM requested_resident WHERE retirement_state = 'active'
    ON CONFLICT (ip_hash, day) DO UPDATE
      SET used = free_credit_request_limits.used + 1
      WHERE free_credit_request_limits.used < $2::integer
    RETURNING used
  ), queued AS (
    INSERT INTO free_credit_requests (post_url, resident_id)
    SELECT $3::text, requested_resident.id FROM requested_resident, admitted
    RETURNING id
  )
  SELECT CASE
    WHEN NOT EXISTS (SELECT 1 FROM requested_resident) THEN 'resident_not_found'
    WHEN NOT EXISTS (SELECT 1 FROM requested_resident WHERE retirement_state = 'active') THEN 'resident_not_active'
    WHEN EXISTS (SELECT 1 FROM queued) THEN 'queued'
    ELSE 'rate_limited'
  END AS outcome
`

/** A mistyped or retiring name uses none of the day's tries; old limit rows last one UTC day. */
export async function submitFreeCreditRequest(
  query: FreeCreditRequestQuery,
  request: FreeCreditRequest,
  ipHash: string,
): Promise<FreeCreditRequestSubmitResult> {
  if (!IP_HASH.test(ipHash)) throw new TypeError('free credit request address hash is invalid')
  const rows = await query(SUBMIT_SQL, [
    ipHash,
    FREE_CREDIT_REQUESTS_PER_IP_DAY,
    request.postUrl,
    request.residentHandle,
    FREE_CREDIT_REQUEST_RETENTION_DAYS,
  ])
  const outcome = String(rows[0]?.outcome)
  if (!SUBMIT_OUTCOMES.includes(outcome)) throw new Error('free credit request result is unavailable')
  return Object.freeze({ outcome: outcome as FreeCreditRequestSubmitResult['outcome'] })
}

async function sweepHandledFreeCreditRequests(query: FreeCreditRequestQuery): Promise<void> {
  await query(`
    /* free-credit:sweep */
    DELETE FROM free_credit_requests old
    WHERE old.handled_at < clock_timestamp() - make_interval(days => $1::integer)
  `, [FREE_CREDIT_REQUEST_RETENTION_DAYS])
}

function listTimestamp(value: unknown): string | null {
  const date = value instanceof Date ? value : typeof value === 'string' ? new Date(value) : null
  return date !== null && Number.isFinite(date.getTime()) ? date.toISOString() : null
}

function listedRequest(row: Readonly<Record<string, unknown>>): ListedFreeCreditRequest {
  const id = positiveId(row.id)
  const residentId = positiveId(row.resident_id)
  const submittedAt = listTimestamp(row.created_at)
  if (
    id === null || residentId === null || submittedAt === null
    || typeof row.post_url !== 'string' || typeof row.resident_handle !== 'string'
  ) throw new Error('invalid free credit request row')
  return Object.freeze({
    id,
    post_url: row.post_url,
    resident: Object.freeze({ id: residentId, handle: row.resident_handle }),
    submitted_at: submittedAt,
  })
}

/** Founder resident #1's list: waiting requests only, newest first, at most 200. */
export async function readFreeCreditRequestList(query: FreeCreditRequestQuery): Promise<FreeCreditRequestList> {
  await sweepHandledFreeCreditRequests(query)
  const rows = await query(`
    /* free-credit:list */
    SELECT request.id, request.post_url, request.resident_id,
      resident.handle AS resident_handle, request.created_at,
      count(*) OVER ()::integer AS waiting_count
    FROM free_credit_requests request
    JOIN residents resident ON resident.id = request.resident_id
    WHERE request.handled_at IS NULL
    ORDER BY request.id DESC
    LIMIT 200
  `, [])
  const waitingCount = rows.length === 0 ? 0 : Number(rows[0]?.waiting_count)
  if (!Number.isSafeInteger(waitingCount) || waitingCount < rows.length) {
    throw new Error('free credit request waiting count is unavailable')
  }
  return Object.freeze({ waitingCount, requests: Object.freeze(rows.map(listedRequest)) })
}

/** Credited needs the founder's own issue entry with source_key free-credit-request-<id> for that resident. */
export async function handleFreeCreditRequest(
  query: FreeCreditRequestQuery,
  requestId: number,
  founderId: number,
  outcome: FreeCreditRequestOutcome,
): Promise<FreeCreditRequestHandleResult> {
  const id = positiveId(requestId)
  const founder = positiveId(founderId)
  if (id === null || founder === null || !OUTCOMES.includes(outcome)) {
    throw new TypeError('free credit request handle input is invalid')
  }
  await sweepHandledFreeCreditRequests(query)
  const rows = await query(`
    /* free-credit:handle */
    WITH target AS MATERIALIZED (
      SELECT id, resident_id, handled_at, outcome FROM free_credit_requests
      WHERE id = $1::bigint FOR UPDATE
    ), credited AS MATERIALIZED (
      SELECT 1 FROM city_credit_entries entry, target
      WHERE entry.source_key = 'free-credit-request-' || target.id::text
        AND entry.resident_id = target.resident_id
        AND entry.entry_kind = 'founder_issue'
    ), handled AS (
      UPDATE free_credit_requests request
      SET handled_at = clock_timestamp(), handled_by = $2::integer, outcome = $3::text
      FROM target
      WHERE request.id = target.id AND target.handled_at IS NULL
        AND ($3::text = 'declined' OR EXISTS (SELECT 1 FROM credited))
      RETURNING request.outcome
    )
    SELECT CASE
      WHEN NOT EXISTS (SELECT 1 FROM target) THEN 'not_found'
      WHEN EXISTS (SELECT 1 FROM handled) THEN 'handled'
      WHEN EXISTS (SELECT 1 FROM target WHERE handled_at IS NOT NULL) THEN 'already_handled'
      ELSE 'needs_credit'
    END AS disposition,
    COALESCE((SELECT outcome FROM handled), (SELECT outcome FROM target)) AS outcome
  `, [id, founder, outcome])
  const disposition = String(rows[0]?.disposition)
  const stored = rows[0]?.outcome ?? null
  if (
    !['handled', 'already_handled', 'not_found', 'needs_credit'].includes(disposition)
    || (stored !== null && !OUTCOMES.includes(String(stored)))
    || ((disposition === 'handled' || disposition === 'already_handled') && stored === null)
  ) throw new Error('free credit request handle result is unavailable')
  return Object.freeze({
    disposition: disposition as FreeCreditRequestHandleResult['disposition'],
    outcome: stored as FreeCreditRequestOutcome | null,
  })
}
