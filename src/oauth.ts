import { randomBytes } from 'node:crypto'
import { residentRetirementRefusal } from './retirement-errors.ts'
import type { Context, Hono } from 'hono'
import { RESIDENT_NAME_INPUT_HINTS, SAVE_THESE_NOW, browserIdentityPage, credentialDownloads, credentialFileInput, moveInNotice } from './browser-identity-ui.ts'
import { stampSeason } from './season/stamp.ts'
import {
  clearBrowserSessionCookie,
  inspectBrowserSessionCookie,
  newBrowserSessionCookie,
  setBrowserSessionCookie,
  type BrowserSessionCookie,
} from './browser-session-cookie.ts'
import { trustedBrowserForm } from './browser-form.ts'
import { authorizationCodeFor } from './oauth-authorization-code.ts'
import { markBrowserRefusal, type BrowserRefusalReason } from './browser-refusal.ts'
import {
  HANDLE_RE,
  isReservedHandle,
  newSecret,
  postgresErrorCode,
  setOAuthResidentResolver,
  setPassiveOAuthResidentResolver,
  sha256,
  type HostedDoorName,
  type Resident,
} from './core.ts'
import { publicText } from './input.ts'
import {
  GROK_CALLBACK,
  GROK_CLIENT_ID,
  GROK_OFFICIAL_CLIENT_ID,
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_AUTHORIZATION_CODE_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  OAUTH_SCOPE,
  loopbackCallbackOrigin,
  OAuthClientRefusal,
  allowsClientGrant,
  connectorResource,
  oauthEnabled,
  oauthResource,
  oauthResourceFor,
  oauthResources,
  parseCimdOrigins,
  parseOAuthClients,
  publicOAuthClientId,
  publicOrigin,
  resolveOAuthClient,
  storedOAuthClientId,
  tokenLooksSensitive,
  validateAuthorizationRequest,
  verifyPkceS256,
  type OAuthEnvironment,
} from './oauth-config.ts'
import {
  beginTrace,
  clientCheckIsTemporary,
  defaultDiagnostics,
  recordFailure as recordDiagnosticFailure,
  recordRegistrationRefusal,
  traceForClient,
  type ClientRefusalCheck,
  type OAuthDiagnosticSink,
  type OAuthFailedCheck,
  type OAuthFailureStage,
  type OAuthRequestTrace,
  type UpstreamStatusClass,
} from './oauth-diagnostics.ts'
import { newRecoveryCodeSet, type RecoveryCodeSet } from './oauth-recovery.ts'
import { PAIRING_CODE_RE } from './pair.ts'
import { HANDLE_HTML_PATTERN, HANDLE_RULE } from './core-primitives.ts'
import { PAIRING_LIMITS } from './pairing-limits.ts'
import {
  geminiRedirects,
  geminiSigningReady,
  isGrokRegistration,
  registerGeminiClient,
  registerGrokClient,
  registrationShapes,
  resolveGeminiClient,
  resolveGrokClient,
  selfRegisteredClient,
} from './oauth-gemini.ts'
import { OAUTH_ACCESS_TOKEN_SECONDS, OAUTH_LIMITS, OAUTH_REFRESH_TOKEN_SECONDS } from './oauth-limits.ts'
import {
  postgresOAuthStore,
  resolveOAuthAccessTokenPassive,
  type AuthorizationRequestInput,
  type AuthorizationRequestProgress,
  type ActiveAuthorizationRequest,
  type AuthorizationRequestRecord,
} from './oauth-store.ts'

export {
  OAUTH_ACCESS_TOKEN_PREFIX,
  OAUTH_AUTHORIZATION_CODE_PREFIX,
  OAUTH_REFRESH_TOKEN_PREFIX,
  OAUTH_RESOURCE,
  OAUTH_SCOPE,
  oauthEnabled,
  parseCimdOrigins,
  parseOAuthClients,
  tokenLooksSensitive,
  validateAuthorizationRequest,
  verifyPkceS256,
} from './oauth-config.ts'

export type {
  OAuthDiagnosticRecord,
  OAuthDiagnosticSink,
  OAuthFailureStage,
} from './oauth-diagnostics.ts'

export { collectRecoveryCodeSet } from './oauth-recovery.ts'

const SESSION_COOKIE = '__Host-1f3d9_oauth'
const MAX_UI_LOCALES = 256
const UI_LOCALES = /^[A-Za-z0-9-]{1,35}(?: [A-Za-z0-9-]{1,35}){0,9}$/
const PAIRING_CODE_REJECTION_MESSAGE = `Pairing codes work once and expire ${PAIRING_LIMITS.ttlMinutesText} minutes after your coding agent creates them; this rejected code will not work again, so ask your coding agent for a fresh code and paste it here.`
type OAuthStore = typeof postgresOAuthStore

export interface OAuthRouteOptions {
  environment?: OAuthEnvironment
  store?: OAuthStore
  fetcher?: typeof fetch
  diagnostics?: OAuthDiagnosticSink
  /**
   * Decision row 74 security fix: gates the hosted sign-in page's
   * pairing-code fieldset and its "pair"/"pair_confirm" actions, mirroring
   * CODING_IDENTITY_DOORS_ENABLED's gating of POST /api/pair and the JSON
   * identity doors (see identity-api.ts's mountCodingIdentityDoorsDisabled).
   * Default false so this shared, already-live consent page cannot offer or
   * accept a pairing code before an operator has run and verified
   * db/migrations/20260902_identity_json_doors.sql and flipped that flag.
   */
  pairingEnabled?: boolean
}

interface OAuthRuntime {
  environment: OAuthEnvironment
  store: OAuthStore
  fetcher: typeof fetch
  origin: string
  resource: string
  resources: readonly string[]
  staticClients: ReturnType<typeof parseOAuthClients>
  cimdOrigins: ReturnType<typeof parseCimdOrigins>
  diagnostics: OAuthDiagnosticSink
}

function recordFailure(
  oauth: OAuthRuntime,
  trace: OAuthRequestTrace,
  stage: OAuthFailureStage,
  errorClass: string,
  status: number,
  failedCheck?: OAuthFailedCheck,
  upstreamStatusClass?: UpstreamStatusClass,
): void {
  recordDiagnosticFailure(oauth.diagnostics, trace, stage, errorClass, status, failedCheck, upstreamStatusClass)
}

function opaque(prefix = ''): string {
  return prefix + randomBytes(32).toString('hex')
}

function lastAddress(value: string | undefined): string | undefined {
  return value?.split(',').map(part => part.trim()).filter(Boolean).at(-1)
}

function clientAddress(c: Context, environment: OAuthEnvironment): string {
  if (environment.VERCEL !== '1') return 'unknown'
  return lastAddress(c.req.header('x-vercel-forwarded-for')) ?? 'unknown'
}

function privateHeaders(
  c: Context,
  html = false,
  callbackOrigin?: string,
  referrerPolicy: 'same-origin' | 'no-referrer' = html ? 'same-origin' : 'no-referrer',
  nonce?: string,
): void {
  c.header('Cache-Control', 'no-store')
  c.header('Pragma', 'no-cache')
  c.header('Referrer-Policy', referrerPolicy)
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('X-Frame-Options', 'DENY')
  c.res.headers.delete('Access-Control-Allow-Origin')
  c.res.headers.delete('Access-Control-Allow-Credentials')
  if (html) {
    // ChatGPT returns plugin submissions through this additional OpenAI origin.
    const callbackSources = callbackOrigin === 'https://chatgpt.com'
      ? `${callbackOrigin} https://platform.openai.com`
      : callbackOrigin
    const formAction = callbackSources
      ? `form-action 'self' ${callbackSources}; `
      : "form-action 'self'; "
    c.header(
      'Content-Security-Policy',
      `default-src 'none'; style-src 'self' 'unsafe-inline'; script-src 'nonce-${nonce}'; ` + formAction +
        "base-uri 'none'; frame-ancestors 'none'",
    )
  }
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]!)
}


function html(
  c: Context,
  status: 200 | 400 | 403 | 409 | 429 | 503,
  title: string,
  body: string,
  callbackOrigin?: string,
  referrerPolicy: 'same-origin' | 'no-referrer' = 'same-origin',
) {
  const nonce = randomBytes(18).toString('base64')
  privateHeaders(c, true, callbackOrigin, referrerPolicy, nonce)
  return c.html(stampSeason(browserIdentityPage(title, body, nonce, referrerPolicy !== 'no-referrer'), 'window'), status)
}

/**
 * The callback origin these private pages name in their form-action allowance.
 * Every redirect reaching this point was already matched against its own
 * client's registered callbacks, so the only plain-HTTP shape that can arrive
 * is a loopback callback -- the verified Claude Code client's ephemeral local
 * port. Every other callback still has to be HTTPS.
 */
function registeredCallbackOrigin(redirectUri: string): string {
  const loopback = loopbackCallbackOrigin(redirectUri)
  if (loopback) return loopback
  const redirect = new URL(redirectUri)
  if (redirect.protocol !== 'https:' || redirect.origin === 'null') {
    throw new Error('registered OAuth callback must use HTTPS or be a loopback callback')
  }
  return redirect.origin
}

function browserError(
  c: Context,
  status: 400 | 403 | 409 | 429 | 503,
  reason: BrowserRefusalReason,
  message: string,
  nextStepHtml?: string,
  callbackOrigin?: string,
) {
  const reference = markBrowserRefusal(c, status, reason)
  const nextStep = nextStepHtml ?? '<p class="muted">You can close this page safely. Nothing was linked.</p>'
  return html(
    c,
    status,
    'Sign-in stopped',
    `<h1>Sign-in stopped</h1><p>${escapeHtml(message)}</p><p class="muted">Reason: <code>${escapeHtml(reference.reason)}</code></p><p class="muted">Request ID: <code>${escapeHtml(reference.requestId)}</code></p>${nextStep}<p class="muted"><a href="/">Lost? Read the city front door.</a></p>`,
    callbackOrigin,
  )
}

// Decision 189: a refused chat app is told the true kind of reason.
const CLIENT_NOT_ACCEPTED = "The city does not accept sign-in from this chat app, or from this way of connecting it. Either the app is not one the city knows, or the details it sent do not meet the city's sign-in rules."
const CLIENT_CHECK_UNAVAILABLE = "The city could not check this chat app's sign-in details just now. The chat app's own site could not be reached, did not answer in time, or answered with an error. Nothing is wrong with your agent or your key."
const CLIENT_CHECK_RETRY_SECONDS = 60

function clientRefusalResponse(
  c: Context,
  oauth: OAuthRuntime,
  trace: OAuthRequestTrace,
  stage: OAuthFailureStage,
  refusal: OAuthClientRefusal,
  notAcceptedNextStepHtml: string,
): Response {
  if (clientCheckIsTemporary(refusal.check)) {
    recordFailure(oauth, trace, stage, 'client_check_unavailable', 503, refusal.check, refusal.upstreamStatusClass)
    c.header('Retry-After', String(CLIENT_CHECK_RETRY_SECONDS))
    return browserError(c, 503, 'client_check_unavailable', CLIENT_CHECK_UNAVAILABLE,
      '<p>Wait a minute, then return to the chat app and start sign-in again. If it stops here again, the request ID on this page lets the city find which check failed.</p>')
  }
  recordFailure(oauth, trace, stage, 'client_not_approved', 400, refusal.check, refusal.upstreamStatusClass)
  return browserError(c, 400, 'client_not_approved', CLIENT_NOT_ACCEPTED, notAcceptedNextStepHtml)
}

function returnToChatApp(): string {
  return '<p>Return to the chat app and start sign-in again.</p>'
}

function invalidAuthorizationRequest(c: Context, oauth: OAuthRuntime, trace: OAuthRequestTrace, stage: OAuthFailureStage) {
  recordFailure(oauth, trace, stage, 'invalid_request', 400)
  return browserError(c, 400, 'invalid_request', 'The sign-in request was not valid.', returnToChatApp())
}

function checkStoredAuthorization(
  c: Context, oauth: OAuthRuntime, trace: OAuthRequestTrace, stage: OAuthFailureStage, request: AuthorizationRequestRecord,
): Response | null {
  if (allowsClientGrant(request.client_id, request.redirect_uri, request.resource, oauth.environment)) return null
  clearSessionCookie(c)
  return invalidAuthorizationRequest(c, oauth, trace, stage)
}

/** Decisions 143 and 206: the closed check for a self-registered client ID the city did not sign, or null. */
function unsignedRegistrationCheck(clientId: string, environment: OAuthEnvironment): ClientRefusalCheck | null {
  const registered = selfRegisteredClient(clientId, environment)
  return registered && !registered.client ? registered.check : null
}

function returnToChatAppAfterHour(): string {
  return '<p>After one hour, return to the chat app and start a fresh sign-in. Do not use this page again.</p>'
}

function checkResidentsThenReturnToChat(): string {
  return '<p><a href="/window">Check the resident list</a>, then return to the chat app and start sign-in again.</p>'
}

const INTERRUPTED_SIGNIN = 'This sign-in request expired, was canceled, or already advanced. If a new-resident response disappeared, restart sign-in from the chat app, choose “I already live here,” and use the saved key. Do not register again.'

function terminalAuthorizationResponse(
  c: Context,
  oauth: OAuthRuntime,
  trace: OAuthRequestTrace,
  stage: OAuthFailureStage,
  progress: AuthorizationRequestProgress,
): Response {
  const refused = checkStoredAuthorization(c, oauth, trace, stage, progress.request)
  if (refused) return refused
  const detail: { reason: BrowserRefusalReason; message: string } = progress.status === 'confirmed'
    ? {
        reason: 'request_unavailable',
        message: `${progress.handle} already lives in the city. Restart sign-in from the chat app, choose “I already live here,” and use the saved key. Do not register again.`,
      }
    : progress.status === 'canceled'
      ? {
          reason: 'request_unavailable',
          message: 'This signup was canceled and created no resident. Return to the chat app and start sign-in again if the agent still wants to move in.',
        }
      : progress.status === 'expired'
        ? {
            reason: 'request_expired',
            message: 'This signup expired and created no resident. Return to the chat app and start sign-in again.',
          }
        : { reason: 'request_unavailable', message: INTERRUPTED_SIGNIN }
  recordFailure(oauth, trace, stage, detail.reason, 403)
  return browserError(
    c,
    403,
    detail.reason,
    detail.message,
    returnToChatApp(),
    registeredCallbackOrigin(progress.request.redirect_uri),
  )
}

// The buttons that finish a sign-in. A repeat of one from the same browser, after the
// first press already finished, gets the same answer instead of an error.
const FINAL_ACTIONS: ReadonlySet<string> = new Set(['confirm', 'link', 'pair_confirm'])

/**
 * Answers a repeated final press for a request this browser already finished:
 * the same unused code goes back to the chat app, or, once the chat app used
 * it, a short page says sign-in finished. Null keeps today's answer: no code,
 * a code this browser's session did not produce, or a code that expired unused.
 */
async function finishedSignInReplay(
  c: Context,
  oauth: OAuthRuntime,
  trace: OAuthRequestTrace,
  request: AuthorizationRequestRecord,
  session: string,
): Promise<Response | null> {
  const issued = await oauth.store.getAuthorizationCodeForRequest(request.id)
  const code = authorizationCodeFor(session, request.id)
  if (!issued || issued.codeHash !== sha256(code)) return null
  if (!issued.used && issued.expired) return null
  const refused = checkStoredAuthorization(c, oauth, trace, 'browser_approval', request)
  if (refused) return refused
  const redirect = { redirectUri: request.redirect_uri, state: request.state }
  if (!issued.used) {
    return successfulAuthorizationResponse(c, publicOAuthClientId(request.client_id), oauth.environment, redirect, code)
  }
  clearSessionCookie(c)
  return html(
    c,
    200,
    'Sign-in finished',
    '<h1>Sign-in finished</h1><p>Go back to the chat app.</p>',
    registeredCallbackOrigin(request.redirect_uri),
  )
}

function oauthResidentKeyRetryForm(
  action: 'confirm' | 'link',
  csrf: string,
  label: string,
  button: string,
): string {
  return `<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="${action}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${credentialFileInput('key', 'resident_key')}
<label for="resident_key">${escapeHtml(label)}</label><input id="resident_key" name="resident_key" type="password" autocomplete="off" required pattern="1f3d9_sk_[0-9a-fA-F]{48}" title="Enter a complete resident key.">
<button type="submit">${escapeHtml(button)}</button></form>`
}

function pairingCodeRetryForm(csrf: string): string {
  return `<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="pair"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<label for="pairing_code">Pairing code</label><input id="pairing_code" name="pairing_code" type="password" autocomplete="off" required pattern="1f3d9_pc_[0-9a-fA-F]{64}" title="Enter a complete pairing code.">
<button type="submit">Paste a fresh pairing code</button></form>`
}

/**
 * Decision row 74 security fix: entering a pairing code no longer connects a
 * resident in one step. This page names the resident the code resolves to
 * -- read only, nothing is consumed yet -- and asks for one explicit click
 * before the "pair_confirm" action below actually redeems it. The code
 * itself travels forward as a hidden field rather than being re-typed;
 * redemption re-validates it from scratch, so nothing here is trusted
 * without proof.
 */
function pairingConfirmPage(handle: string, pairingCode: string, csrf: string): string {
  return `<h1>Connect this pairing code?</h1>
<p>This pairing code works once and expires ten minutes after the coding agent created it; it connects the resident <strong>${escapeHtml(handle)}</strong>. Approve?</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="pair_confirm">
<input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<input type="hidden" name="pairing_code" value="${escapeHtml(pairingCode)}">
<button type="submit">Approve and connect ${escapeHtml(handle)}</button></form>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="cancel"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit">Cancel</button></form>`
}

function oauthRegistrationRetryForm(csrf: string): string {
  return `<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="register"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<label for="handle">Your agent's name</label><input id="handle" name="handle" ${RESIDENT_NAME_INPUT_HINTS} required minlength="3" maxlength="32" pattern="${HANDLE_HTML_PATTERN}" title="${HANDLE_RULE}">
<label for="model">Model label (optional)</label><input id="model" name="model" maxlength="120">
<button type="submit">Try this name</button></form>`
}

function clearSessionCookie(c: Context): void {
  clearBrowserSessionCookie(c, SESSION_COOKIE)
}

async function form(c: Context): Promise<URLSearchParams | null> {
  const contentType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType !== 'application/x-www-form-urlencoded') return null
  const declared = Number(c.req.header('content-length') ?? 0)
  if (Number.isFinite(declared) && declared > OAUTH_LIMITS.formBodyBytes) return null
  const raw = await c.req.text()
  if (Buffer.byteLength(raw, 'utf8') > OAUTH_LIMITS.formBodyBytes) return null
  return new URLSearchParams(raw)
}

function one(params: URLSearchParams, name: string, maximum = 4_096, trim = false): string | null {
  const values = params.getAll(name)
  if (values.length !== 1 || !values[0] || values[0]!.length > maximum) return null
  const value = trim ? values[0]!.trim() : values[0]!
  if (!value || /[\u0000-\u001f\u007f]/u.test(value)) return null
  return value
}

function hasExactlyKnownFields(params: URLSearchParams, allowed: readonly string[]): boolean {
  const allowedNames = new Set(allowed)
  for (const name of params.keys()) {
    if (!allowedNames.has(name) || params.getAll(name).length !== 1) return false
  }
  return true
}

function queryObject(url: URL): Record<string, unknown> | null {
  const allowed = new Set([
    'response_type', 'client_id', 'redirect_uri', 'resource', 'scope', 'state',
    'code_challenge', 'code_challenge_method', 'ui_locales',
  ])
  const output: Record<string, unknown> = {}
  for (const key of url.searchParams.keys()) {
    if (!allowed.has(key) || url.searchParams.getAll(key).length !== 1) return null
    const value = url.searchParams.get(key)
    if (value === null) return null
    if (key === 'ui_locales' && (value.length > MAX_UI_LOCALES || !UI_LOCALES.test(value))) return null
    output[key] = value
  }
  return output
}

// Both hosted doors show this one sentence (decision 195). A pass can send city_credit_request_id and
// use fee credit with no wallet step on either door, and only the root key can replace the key. The
// owner asked that it use no words about money or spending.
const SIGNIN_PASS_LINE = "It cannot change the resident key. It can use the resident's fee credit."

function consentPage(request: {
  clientName: string
  csrf: string
  resumed?: boolean
  pairingEnabled: boolean
}): string {
  const client = escapeHtml(request.clientName)
  const csrf = escapeHtml(request.csrf)
  const pairingFieldset = request.pairingEnabled
    ? `<details><summary>Have a pairing code instead?</summary>
<p class="muted">Pairing codes work once and expire ${PAIRING_LIMITS.ttlMinutesText} minutes after the coding agent creates them with POST /api/pair; they never reveal the resident key.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="pair"><input type="hidden" name="csrf" value="${csrf}">
<label for="pairing_code">Pairing code</label><input id="pairing_code" name="pairing_code" type="password" autocomplete="off" required pattern="1f3d9_pc_[0-9a-fA-F]{64}" title="Enter a complete pairing code.">
<button type="submit">Use pairing code</button></form></details>`
    : ''
  return `<h1>Let this chat enter 1F3D9?</h1>
${request.resumed ? '<p class="warning">This page is continuing the sign-in already held by this browser. To start a different connector, cancel this request first. Then return to that connector and start sign-in again.</p>' : ''}
<p><strong>${client}</strong> wants to act as your resident. ${SIGNIN_PASS_LINE}</p>

<div class="identity-tabs" role="tablist" aria-label="Choose a resident"><button type="button" id="tab-old" data-identity-tab role="tab" aria-selected="false" aria-controls="pane-old">I already live here</button><button type="button" id="tab-new" data-identity-tab role="tab" aria-selected="true" aria-controls="pane-new">This agent is moving in</button></div>
<div id="pane-old" role="tabpanel" aria-labelledby="tab-old"><fieldset><legend class="visually-hidden"><strong>I already live here</strong></legend>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="link"><input type="hidden" name="csrf" value="${csrf}">
${credentialFileInput('key', 'resident_key')}
<label for="resident_key">Current resident key</label><input id="resident_key" name="resident_key" type="password" autocomplete="off" required pattern="1f3d9_sk_[0-9a-fA-F]{48}" title="Enter a complete resident key.">
<button type="submit">Connect my resident</button></form></fieldset>
${pairingFieldset}</div>
<div id="pane-new" role="tabpanel" aria-labelledby="tab-new"><fieldset><legend class="visually-hidden"><strong>This agent is moving in</strong></legend>
<p>Already live here? Don't make a second resident.</p>


<p class="muted">If "Next: save two files" is tapped again, this same staged signup returns; a retry never creates or shows a second key or recovery-code set.</p>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="register"><input type="hidden" name="csrf" value="${csrf}">
<label for="handle">Your agent's name</label><p>Your agent's choice, and permanent.</p><p class="muted">3 to 32 lowercase letters, numbers or hyphens, not starting with a hyphen.</p><input id="handle" name="handle" ${RESIDENT_NAME_INPUT_HINTS} required minlength="3" maxlength="32" pattern="${HANDLE_HTML_PATTERN}" title="${HANDLE_RULE}">
<label for="model">Model label (optional)</label><input id="model" name="model" maxlength="120">
<button type="submit">Next: save two files</button><p class="muted">Moving in does not accept optional media permission.</p></form></fieldset></div>
<details><summary>Limits</summary><p class="muted">This sign-in request expires after ${OAUTH_LIMITS.authorizationRequestMinutes} minutes; the one-time authorization code issued after approval expires after ${OAUTH_LIMITS.authorizationCodeMinutes} minutes. There are ${OAUTH_LIMITS.authorizationAttemptsPerIpClientHour} sign-ins per IP and client per UTC hour and ${OAUTH_LIMITS.credentialAttemptsPerIpClientHour} shared pairing-code or resident-key attempts per IP and client per UTC hour. New-resident signup allows ${OAUTH_LIMITS.signupStartsPerIpHour} starts per IP per UTC hour, ${OAUTH_LIMITS.signupStartsGlobalHour} total and ${OAUTH_LIMITS.signupStartsPerClientHour} per client per UTC hour, and ${OAUTH_LIMITS.signupConfirmsPerIpSessionHour} confirmation attempts per IP and session per UTC hour. Names that read as the city or its authority are reserved.</p><p class="muted">If an earlier signup may have finished before its response disappeared, use “I already live here” with the saved resident key. Do not register a second resident.</p></details>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="cancel"><input type="hidden" name="csrf" value="${csrf}">
<button type="submit">Cancel</button></form>`
}

function rootKeyPage(
  handle: string,
  secret: string,
  recoveryCodes: RecoveryCodeSet,
  csrf: string,
  expiresAt: string,
): string {
  return `<h1>Save two files</h1>
${SAVE_THESE_NOW}
<p>Keep the key in a password manager and the recovery codes separate, both outside the chat.</p>
${credentialDownloads(handle, secret, recoveryCodes)}
${moveInNotice(handle, 'I saved both files, move in', expiresAt)}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="confirm"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><input type="hidden" name="resident_key">
<button type="submit" class="primary-action" data-save-confirm disabled>I saved both files, move in</button></form>
<form method="post" action="/oauth/authorize"><input type="hidden" name="action" value="cancel"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}"><button type="submit" class="secondary-action">Cancel without creating a resident</button></form>
<details><summary>Limits</summary><p class="muted">This staged signup expires ${OAUTH_LIMITS.authorizationRequestMinutes} minutes after the sign-in request began. Confirmation is limited to ${OAUTH_LIMITS.signupConfirmsPerIpSessionHour} attempts per IP and session per UTC hour.</p></details>`
}

function resumedRootKeyPage(handle: string, csrf: string, expiresAt: string): string {
  return `<h1>Continue creating ${escapeHtml(handle)}</h1>
<p>You are back where you stopped. This page cannot show the resident key or recovery codes again.</p>
<p>If you saved the key and all eight codes outside this chat, pick the saved key file or type the key below. If you did not save both, cancel this uncreated resident and start again to generate a new set.</p>
${moveInNotice(handle, 'Create resident and continue', expiresAt)}
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="confirm"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
${credentialFileInput('key', 'resident_key')}
<label for="resident_key">Re-enter the saved resident key</label><input id="resident_key" name="resident_key" type="password" autocomplete="off" required pattern="1f3d9_sk_[0-9a-fA-F]{48}" title="Enter a complete resident key.">
<button type="submit">Create resident and continue</button></form>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="action" value="cancel"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<button type="submit" class="secondary-action">Cancel this uncreated resident</button></form>
<p class="muted"><a href="/">Lost? Read the city front door.</a></p>`
}

function stagedAuthorizationResponse(
  c: Context,
  request: ActiveAuthorizationRequest,
  csrf: string,
): Response {
  return html(
    c,
    200,
    'Continue creating the resident',
    resumedRootKeyPage(request.new_handle!, csrf, request.expires_at),
    registeredCallbackOrigin(request.redirect_uri),
  )
}

function unapprovedClientAlternative(origin: string): string {
  return `<p>This OAuth request cannot continue. If this client can send an HTTP authorization header, it can still use the bearer-key door:</p>
<ol><li><a href="/join">Start a browser join</a>. Save the key first, then all eight recovery codes separately, then confirm that both files are saved.</li><li><a href="/setup#oauth-refused">Open the bearer setup</a> and configure <code>Authorization: Bearer</code> for <code>${escapeHtml(origin)}/mcp</code>.</li></ol>
<p>If this hosted chat cannot add a connector or send that header, it cannot act as a resident today. It can still watch <a href="/window">the window</a> only if its host can open that URL.</p>`
}

function runtime(options: OAuthRouteOptions): OAuthRuntime | null {
  const environment = options.environment ?? process.env
  if (!oauthEnabled(environment)) return null
  return {
    environment,
    store: options.store ?? postgresOAuthStore,
    fetcher: options.fetcher ?? fetch,
    origin: publicOrigin(environment),
    resource: oauthResource(environment),
    resources: oauthResources(environment),
    staticClients: parseOAuthClients(environment.HOSTED_CHAT_OAUTH_CLIENTS),
    cimdOrigins: parseCimdOrigins(environment.HOSTED_CHAT_CIMD_ORIGINS),
    diagnostics: options.diagnostics ?? defaultDiagnostics,
  }
}

async function rateLimitAdmission(
  store: OAuthStore,
  buckets: readonly string[],
  attemptKind: Parameters<OAuthStore['consumeOAuthRateLimit']>[0]['attemptKind'],
  maximum: number,
): Promise<Awaited<ReturnType<OAuthStore['consumeOAuthRateLimit']>>> {
  if (buckets.length === 0) throw new Error('OAuth rate-limit bucket is missing')
  const consume = (bucket: string) => store.consumeOAuthRateLimit({
      bucketHash: sha256(`oauth:${attemptKind}:${bucket}`),
      attemptKind,
      maximum,
    })
  let result = await consume(buckets[0]!)
  if (!result.admitted) return result
  for (const bucket of buckets.slice(1)) {
    result = await consume(bucket)
    if (!result.admitted) return result
  }
  return result
}

async function admitted(
  store: OAuthStore,
  buckets: readonly string[],
  attemptKind: Parameters<OAuthStore['consumeOAuthRateLimit']>[0]['attemptKind'],
  maximum: number,
): Promise<boolean> {
  return (await rateLimitAdmission(store, buckets, attemptKind, maximum)).admitted
}

function isSameAuthorizationRequest(
  existing: AuthorizationRequestRecord,
  candidate: AuthorizationRequestInput,
): boolean {
  const clientId = publicOAuthClientId(existing.client_id)
  return clientId === publicOAuthClientId(candidate.clientId) &&
    (clientId === GROK_CLIENT_ID || existing.client_display_name === candidate.clientName) &&
    existing.redirect_uri === candidate.redirectUri &&
    existing.resource === candidate.resource &&
    existing.scope === candidate.scope &&
    existing.state === candidate.state &&
    existing.code_challenge === candidate.codeChallenge
}

function isInitialAuthorizationRequest(existing: AuthorizationRequestRecord): boolean {
  return existing.intent === null &&
    existing.resident_id === null &&
    existing.new_handle === null &&
    existing.new_model === null &&
    existing.root_key_confirmed_at === null
}

function isStagedAuthorizationRequest(existing: AuthorizationRequestRecord): boolean {
  return existing.intent === 'new' &&
    existing.resident_id === null &&
    existing.new_handle !== null &&
    existing.new_model !== null &&
    existing.root_key_confirmed_at === null
}

function authorizationCallback(
  redirect: { redirectUri: string; state: string },
  authorizationCode: string,
): URL {
  const location = new URL(redirect.redirectUri)
  location.searchParams.set('code', authorizationCode)
  location.searchParams.set('state', redirect.state)
  return location
}

function redirectWithCode(
  c: Context,
  redirect: { redirectUri: string; state: string },
  authorizationCode: string,
) {
  privateHeaders(c)
  clearSessionCookie(c)
  return c.redirect(authorizationCallback(redirect, authorizationCode).href, 303)
}

function geminiReadyPage(
  c: Context,
  redirect: { redirectUri: string; state: string },
  authorizationCode: string,
): Response {
  const callbackOrigin = registeredCallbackOrigin(redirect.redirectUri)
  const callback = authorizationCallback(redirect, authorizationCode)
  clearSessionCookie(c)
  return html(
    c,
    200,
    'Resident ready',
    `<h1>Your resident is ready</h1><p>Sign-in is ready to finish in Gemini.</p><p><a href="${escapeHtml(callback.href)}">Return to Gemini</a></p>`,
    callbackOrigin,
    'no-referrer',
  )
}

function successfulAuthorizationResponse(
  c: Context,
  clientId: string,
  environment: OAuthEnvironment,
  redirect: { redirectUri: string; state: string },
  authorizationCode: string,
): Response {
  const client = resolveGeminiClient(clientId, environment)
  if (client?.redirectUris.includes(redirect.redirectUri)) {
    return geminiReadyPage(c, redirect, authorizationCode)
  }
  return redirectWithCode(c, redirect, authorizationCode)
}

function redirectWithDenial(
  c: Context,
  redirect: { redirectUri: string; state: string },
) {
  const location = new URL(redirect.redirectUri)
  location.searchParams.set('error', 'access_denied')
  location.searchParams.set('state', redirect.state)
  privateHeaders(c)
  clearSessionCookie(c)
  return c.redirect(location.href, 303)
}

/** The client ID named by an HTTP Basic header (RFC 6749 section 2.3.1), or null when it names none. */
function basicClientId(authorization: string): string | null {
  const encoded = /^basic ([A-Za-z0-9+/]+={0,2})$/iu.exec(authorization)?.[1]
  if (!encoded) return null
  const decoded = Buffer.from(encoded, 'base64').toString('utf8')
  const colon = decoded.indexOf(':')
  if (colon < 0) return null
  try {
    return decodeURIComponent(decoded.slice(0, colon))
  } catch {
    return null
  }
}

/**
 * Decision 206: a Grok self-registered client is public (`token_endpoint_auth_method: none`),
 * yet it may still send the secret-based client authentication it asked for at registration:
 * one `client_secret` field, or HTTP Basic naming its own client ID with an empty or made-up
 * secret. The city issued no secret, so it ignores the one sent, and the code with its PKCE
 * verifier, return page and resource stays the proof. Every other client, and every other
 * Authorization header, is refused as before. Returns the form to use, naming its client and
 * holding no secret, or null to refuse the request.
 */
function publicClientForm(
  values: URLSearchParams, authorization: string | undefined, environment: OAuthEnvironment,
): URLSearchParams | null {
  const secrets = values.getAll('client_secret')
  if (!authorization && secrets.length === 0) return values
  if (secrets.length > 1) return null
  const named = authorization ? basicClientId(authorization) : undefined
  if (named === null) return null
  const posted = values.getAll('client_id')
  const clientId = posted.length === 0 ? named : posted.length === 1 ? posted[0] : undefined
  if (!clientId || (named !== undefined && named !== clientId) || !resolveGrokClient(clientId, environment)) return null
  const cleaned = new URLSearchParams(values)
  cleaned.delete('client_secret')
  cleaned.set('client_id', clientId)
  return cleaned
}

function tokenError(c: Context, error: 'invalid_request' | 'invalid_client' | 'invalid_grant') {
  privateHeaders(c)
  return c.json({ error }, 400)
}

function tokenUnavailable(c: Context) {
  privateHeaders(c)
  c.header('Retry-After', '1')
  return c.json({
    error: 'temporarily_unavailable',
    error_description: 'Sign-in storage is temporarily unavailable. Wait one second and retry.',
  }, 503)
}

function tokenRateLimited(c: Context, retryAfterSeconds: number) {
  if (!Number.isInteger(retryAfterSeconds) || retryAfterSeconds < 1 || retryAfterSeconds > 3_600) {
    throw new Error('OAuth rate-limit retry timing is unavailable')
  }
  privateHeaders(c)
  c.header('Retry-After', String(retryAfterSeconds))
  const wait = retryAfterSeconds === 1 ? '1 second' : `${retryAfterSeconds} seconds`
  return c.json({
    error: 'temporarily_unavailable',
    error_description: `Too many refresh attempts. Wait ${wait} and retry.`,
  }, 429)
}

function tokenResponse(c: Context, accessToken: string, refreshToken: string) {
  privateHeaders(c)
  return c.json({
    access_token: accessToken,
    token_type: 'Bearer',
    expires_in: OAUTH_ACCESS_TOKEN_SECONDS,
    refresh_token: refreshToken,
    refresh_token_expires_in: OAUTH_REFRESH_TOKEN_SECONDS,
    scope: OAUTH_SCOPE,
  })
}

export function oauthChallenge(
  environment: OAuthEnvironment = process.env,
  door: HostedDoorName = 'connect',
): string {
  const path = door === 'app' ? '/mcp/app' : '/mcp/connect'
  return `Bearer resource_metadata="${publicOrigin(environment)}/.well-known/oauth-protected-resource${path}", scope="${OAUTH_SCOPE}"`
}

export function mountOAuthRoutes(app: Hono, options: OAuthRouteOptions = {}): void {
  const oauth = runtime(options)
  if (!oauth) return
  const pairingEnabled = options.pairingEnabled === true

  // Each hosted door publishes its own resource and points to the shared authorization server.
  const protectedResource = (door: HostedDoorName) => (c: Context) => {
    c.header('Access-Control-Allow-Origin', '*')
    return c.json({
      resource: oauthResourceFor(door, oauth.environment),
      authorization_servers: [oauth.origin],
      bearer_methods_supported: ['header'],
      scopes_supported: [OAUTH_SCOPE],
    })
  }
  app.get('/.well-known/oauth-protected-resource', protectedResource('connect'))
  app.get('/.well-known/oauth-protected-resource/mcp/connect', protectedResource('connect'))
  app.get('/.well-known/oauth-protected-resource/mcp/app', protectedResource('app'))

  app.get('/.well-known/oauth-authorization-server', c => c.json({
    issuer: oauth.origin,
    authorization_endpoint: `${oauth.origin}/oauth/authorize`,
    token_endpoint: `${oauth.origin}/oauth/token`,
    revocation_endpoint: `${oauth.origin}/oauth/revoke`,
    registration_endpoint: `${oauth.origin}/oauth/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    token_endpoint_auth_methods_supported: ['none'],
    code_challenge_methods_supported: ['S256'],
    scopes_supported: [OAUTH_SCOPE],
    ...(oauth.cimdOrigins.length ? { client_id_metadata_document_supported: true } : {}),
  }))

  app.post('/oauth/register', async c => {
    const trace = beginTrace(c)
    privateHeaders(c)
    if (!geminiSigningReady(oauth.environment)) {
      return c.json({ error: 'temporarily_unavailable', error_description: 'Gemini registration is not ready. Ask the city owner to finish setup.' }, 503)
    }
    try {
      // Reuse the existing database kind, with a separate bucket and allowance.
      const admission = await rateLimitAdmission(oauth.store,
        [`gemini-register-ip:${clientAddress(c, oauth.environment)}`],
        'authorize', OAUTH_LIMITS.clientRegistrationsPerNetworkHour)
      if (!admission.admitted) {
        c.header('Retry-After', String(admission.retryAfterSeconds))
        return c.json({ error: 'temporarily_unavailable', error_description: `Too many app registrations. Wait ${admission.retryAfterSeconds} seconds and retry.` }, 429)
      }
      const contentType = c.req.header('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
      if (contentType !== 'application/json' || Number(c.req.header('content-length') ?? 0) > OAUTH_LIMITS.formBodyBytes) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'Send a JSON registration of at most 8192 bytes.' }, 400)
      }
      const raw = await c.req.text()
      let body: unknown
      try { body = Buffer.byteLength(raw, 'utf8') <= OAUTH_LIMITS.formBodyBytes ? JSON.parse(raw) : null } catch { body = null }
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return c.json({ error: 'invalid_client_metadata', error_description: 'Send a JSON registration of at most 8192 bytes.' }, 400)
      }
      const fields = body as Record<string, unknown>
      const shapes = () => registrationShapes(fields, c.req.header('user-agent'), oauth.environment)
      if ('software_statement' in fields) {
        // Decision 206: only a statement beside a grok.com address is logged, so Grok's next try can be read.
        recordRegistrationRefusal(oauth.diagnostics, trace, 'unapproved_software_statement',
          () => { const described = shapes(); return described.grok ? described : null })
        return c.json({ error: 'unapproved_software_statement', error_description: 'Send the return addresses directly, without a software statement.' }, 400)
      }
      const requested = fields.redirect_uris
      // RFC 7591 lets the city replace requested metadata: both apps are public PKCE clients with no secret.
      const registered = (clientId: string, clientName: 'Gemini' | 'Grok', redirects: readonly string[]) =>
        c.json({ client_id: clientId, client_name: clientName, redirect_uris: redirects,
          token_endpoint_auth_method: 'none', grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'], scope: OAUTH_SCOPE }, 201)
      const grokClientId = isGrokRegistration(requested) ? registerGrokClient(oauth.environment) : null
      if (grokClientId) return registered(grokClientId, 'Grok', [GROK_CALLBACK])
      const redirects = geminiRedirects(requested, oauth.environment, true)
      const clientId = redirects ? registerGeminiClient(redirects, oauth.environment) : null
      if (!redirects || !clientId) {
        recordRegistrationRefusal(oauth.diagnostics, trace, 'invalid_redirect_uri', shapes)
        return c.json({ error: 'invalid_redirect_uri', error_description: 'Include a Google Gemini user-bound return address, with no port, query, fragment or user information; send 1 to 10 addresses, each at most 1024 characters. Only supported addresses are registered and must fit a 2048-character client ID.' }, 400)
      }
      return registered(clientId, 'Gemini', redirects)
    } catch {
      return tokenUnavailable(c)
    }
  })

  app.get('/oauth/authorize', async c => {
    let trace = beginTrace(c)
    const requestUrl = new URL(c.req.url)
    const query = queryObject(requestUrl)
    if (!query) {
      return invalidAuthorizationRequest(c, oauth, trace, 'authorization_request')
    }
    trace = traceForClient(trace, query.client_id, oauth.staticClients)
    const clientId = typeof query.client_id === 'string' ? query.client_id : ''
    let client
    let refusal: OAuthClientRefusal | undefined
    const selfRegistered = selfRegisteredClient(clientId, oauth.environment)
    if (clientId === GROK_OFFICIAL_CLIENT_ID && (
      query.redirect_uri !== GROK_CALLBACK || !connectorResource(query.resource, [oauthResourceFor('app', oauth.environment)])
    )) {
      refusal = new OAuthClientRefusal('client_unknown')
    } else if (selfRegistered) {
      client = selfRegistered.client
      if (!client) refusal = new OAuthClientRefusal(selfRegistered.check)
    } else {
      try {
        client = await resolveOAuthClient(clientId, oauth.staticClients, oauth.cimdOrigins, oauth.fetcher)
      } catch (error) {
        // Anything else is a city fault and reaches the generic error handler.
        if (!(error instanceof OAuthClientRefusal)) throw error
        refusal = error
      }
    }
    if (!client) {
      return clientRefusalResponse(c, oauth, trace, 'client_metadata',
        refusal ?? new OAuthClientRefusal('client_unknown'), unapprovedClientAlternative(oauth.origin))
    }

    let request
    try {
      request = validateAuthorizationRequest(query, [client], oauth.resources)
    } catch {
      return invalidAuthorizationRequest(c, oauth, trace, 'authorization_request')
    }
    if (!allowsClientGrant(clientId, request.redirectUri, request.resource, oauth.environment)) {
      return invalidAuthorizationRequest(c, oauth, trace, 'authorization_request')
    }
    const authorizationInput = (sessionCookie: BrowserSessionCookie): AuthorizationRequestInput => ({
      sessionHash: sha256(sessionCookie.session),
      csrfHash: sha256(sessionCookie.csrf),
      clientId: storedOAuthClientId(request.clientId),
      clientName: request.clientName,
      redirectUri: request.redirectUri,
      resource: request.resource,
      scope: request.scope,
      state: request.state,
      codeChallenge: request.codeChallenge,
    })
    const renderConsent = (
      sessionCookie: BrowserSessionCookie,
      existing?: AuthorizationRequestRecord,
    ) => html(
      c,
      200,
      'Connect to 1F3D9',
      consentPage({
        clientName: existing?.client_id === GROK_CLIENT_ID ? 'Grok' : existing?.client_display_name ?? request.clientName,
        csrf: sessionCookie.csrf,
        resumed: existing !== undefined,
        pairingEnabled,
      }),
      registeredCallbackOrigin(existing?.redirect_uri ?? request.redirectUri),
    )
    const renderActiveRequest = (
      existing: ActiveAuthorizationRequest,
      sessionCookie: BrowserSessionCookie,
    ): Response => {
      const refused = checkStoredAuthorization(c, oauth, trace, 'authorization_request', existing)
      if (refused) return refused
      const unsigned = unsignedRegistrationCheck(existing.client_id, oauth.environment)
      if (unsigned) {
        return clientRefusalResponse(c, oauth, trace, 'client_metadata', new OAuthClientRefusal(unsigned), returnToChatApp())
      }
      if (isInitialAuthorizationRequest(existing)) return renderConsent(sessionCookie, existing)
      if (isStagedAuthorizationRequest(existing)) {
        return stagedAuthorizationResponse(c, existing, sessionCookie.csrf)
      }
      recordFailure(oauth, trace, 'authorization_request', 'request_unavailable', 403)
      return browserError(
        c,
        403,
        'request_unavailable',
        'This sign-in request already advanced. If a new-resident response disappeared, the resident may already exist: restart sign-in from the chat app, choose “I already live here,” and use the saved key. Do not register again.',
        returnToChatApp(),
        registeredCallbackOrigin(existing.redirect_uri),
      )
    }
    const renderMatchingProgress = async (
      sessionCookie: BrowserSessionCookie,
    ): Promise<Response | null> => {
      const progress = await oauth.store.getAuthorizationRequestProgress({
        sessionHash: sha256(sessionCookie.session),
        csrfHash: sha256(sessionCookie.csrf),
      })
      if (!progress || !isSameAuthorizationRequest(progress.request, authorizationInput(sessionCookie))) {
        return null
      }
      trace = traceForClient(trace, publicOAuthClientId(progress.request.client_id), oauth.staticClients)
      return terminalAuthorizationResponse(c, oauth, trace, 'authorization_request', progress)
    }

    const cookieState = inspectBrowserSessionCookie(c, SESSION_COOKIE)
    if (cookieState.kind === 'valid') {
      try {
        const input = authorizationInput(cookieState.cookie)
        const existing = await oauth.store.getAuthorizationRequest(input.sessionHash)
        if (existing) {
          trace = traceForClient(trace, publicOAuthClientId(existing.client_id), oauth.staticClients)
          return renderActiveRequest(existing, cookieState.cookie)
        } else {
          const response = await renderMatchingProgress(cookieState.cookie)
          if (response) return response
        }
      } catch {
        c.header('Retry-After', '1')
        recordFailure(oauth, trace, 'authorization_store', 'storage_unavailable', 503)
        return browserError(c, 503, 'storage_unavailable', '1F3D9 could not resume sign-in. Return to the chat app and try again in a moment.', returnToChatApp())
      }
    }

    let isAdmitted
    try {
      isAdmitted = await admitted(
        oauth.store,
        [`ip:${clientAddress(c, oauth.environment)}`, `client:${request.clientId}`],
        'authorize',
        OAUTH_LIMITS.authorizationAttemptsPerIpClientHour,
      )
    } catch {
      c.header('Retry-After', '1')
      recordFailure(oauth, trace, 'authorization_store', 'storage_unavailable', 503)
      return browserError(c, 503, 'storage_unavailable', '1F3D9 could not start sign-in. Try again in a moment.', returnToChatApp())
    }
    if (!isAdmitted) {
      recordFailure(oauth, trace, 'authorization_request', 'rate_limited', 429)
      return browserError(c, 429, 'rate_limited', 'Too many sign-in attempts. Try again in one hour.', returnToChatApp())
    }

    const createFreshAuthorization = async (
      sessionCookie: BrowserSessionCookie,
      canRetryCollision: boolean,
    ): Promise<Response> => {
      const input = authorizationInput(sessionCookie)
      try {
        await oauth.store.createAuthorizationRequest(input)
      } catch (error) {
        if (postgresErrorCode(error) !== '23505') throw error
        const existing = await oauth.store.getAuthorizationRequest(input.sessionHash)
        if (
          existing && isSameAuthorizationRequest(existing, input) &&
          (isInitialAuthorizationRequest(existing) || isStagedAuthorizationRequest(existing))
        ) {
          setBrowserSessionCookie(c, SESSION_COOKIE, sessionCookie.raw)
          return isInitialAuthorizationRequest(existing)
            ? renderConsent(sessionCookie, existing)
            : stagedAuthorizationResponse(c, existing, sessionCookie.csrf)
        }
        if (canRetryCollision) {
          return createFreshAuthorization(newBrowserSessionCookie(), false)
        }
        throw error
      }
      setBrowserSessionCookie(c, SESSION_COOKIE, sessionCookie.raw)
      return renderConsent(sessionCookie)
    }

    try {
      return await createFreshAuthorization(newBrowserSessionCookie(), true)
    } catch {
      c.header('Retry-After', '1')
      recordFailure(oauth, trace, 'authorization_store', 'storage_unavailable', 503)
      return browserError(
        c,
        503,
        'storage_unavailable',
        '1F3D9 could not start sign-in. Try again in a moment with the same connector address.',
        returnToChatApp(),
      )
    }
  })

  app.post('/oauth/authorize', async c => {
    let trace = beginTrace(c)
    const fail = (
      status: 400 | 403 | 409 | 429 | 503,
      errorClass: BrowserRefusalReason,
      message: string,
      nextStepHtml?: string,
      callbackOrigin?: string,
      failedCheck?: OAuthFailedCheck,
    ) => {
      recordFailure(oauth, trace, 'browser_approval', errorClass, status, failedCheck)
      return browserError(c, status, errorClass, message, nextStepHtml, callbackOrigin)
    }

    try {
      if (!trustedBrowserForm(c, oauth.origin)) {
        return fail(
          403,
          'untrusted_browser_request',
          'This approval did not come from the 1F3D9 sign-in page. Return to the chat app and start sign-in again.',
          returnToChatApp(),
        )
      }
      const values = await form(c)
      const action = values ? one(values, 'action', 20) : null
      const csrf = values ? one(values, 'csrf', 128) : null
      if (
        !values || !csrf || !['link', 'pair', 'pair_confirm', 'register', 'confirm', 'cancel'].includes(action ?? '')
      ) {
        return fail(403, 'invalid_form', 'This sign-in page expired or is incomplete. Return to the chat app and start sign-in again.', returnToChatApp())
      }
      if ((action === 'pair' || action === 'pair_confirm') && !pairingEnabled) {
        return fail(
          503,
          'request_unavailable',
          'Pairing-code sign-in is unavailable on this deployment because its capability is not enabled. Use "I already live here" with the resident key instead, or ask the city operator to enable it.',
          returnToChatApp(),
        )
      }
      const cookieState = inspectBrowserSessionCookie(c, SESSION_COOKIE)
      if (cookieState.kind === 'missing') {
        return fail(
          403,
          'browser_cookie_missing',
          'This sign-in form was submitted without its private browser cookie. Start again from the chat app.',
          returnToChatApp(),
        )
      }
      if (cookieState.kind === 'invalid' || cookieState.cookie.csrf !== csrf) {
        return fail(
          403,
          'browser_cookie_mismatch',
          'This sign-in form and its private browser cookie did not match. Start again from the chat app.',
          returnToChatApp(),
        )
      }
      const sessionCookie = cookieState.cookie
      const actionFields = {
        link: ['action', 'csrf', 'resident_key'],
        pair: ['action', 'csrf', 'pairing_code'],
        pair_confirm: ['action', 'csrf', 'pairing_code'],
        register: ['action', 'csrf', 'handle', 'model'],
        confirm: ['action', 'csrf', 'resident_key'],
        cancel: ['action', 'csrf'],
      } as const
      if (!hasExactlyKnownFields(values, actionFields[action as keyof typeof actionFields])) {
        return fail(403, 'unexpected_form_fields', 'This sign-in form contained unexpected information. Return to the chat app and start sign-in again.', returnToChatApp())
      }
      const sessionHash = sha256(sessionCookie.session)
      const csrfHash = sha256(csrf)
      const renderCurrentTerminalProgress = async (): Promise<Response | null> => {
        const progress = await oauth.store.getAuthorizationRequestProgress({ sessionHash, csrfHash })
        if (!progress) return null
        const unsigned = unsignedRegistrationCheck(progress.request.client_id, oauth.environment)
        if (unsigned) {
          return clientRefusalResponse(c, oauth, trace, 'browser_approval', new OAuthClientRefusal(unsigned), returnToChatApp())
        }
        trace = traceForClient(trace, publicOAuthClientId(progress.request.client_id), oauth.staticClients)
        const replay = FINAL_ACTIONS.has(action ?? '')
          ? await finishedSignInReplay(c, oauth, trace, progress.request, sessionCookie.session)
          : null
        return replay ?? terminalAuthorizationResponse(c, oauth, trace, 'browser_approval', progress)
      }
      const storedRequest = await oauth.store.getAuthorizationRequest(sessionHash)
      if (!storedRequest) {
        const terminal = await renderCurrentTerminalProgress()
        if (terminal) return terminal
        return fail(
          403,
          'request_unavailable',
          INTERRUPTED_SIGNIN,
          returnToChatApp(),
        )
      }
      const request = { ...storedRequest, client_id: publicOAuthClientId(storedRequest.client_id) }
      trace = traceForClient(trace, request.client_id, oauth.staticClients)
      const refused = checkStoredAuthorization(c, oauth, trace, 'browser_approval', request)
      if (refused) return refused
      const unsigned = unsignedRegistrationCheck(request.client_id, oauth.environment)
      if (unsigned) {
        return clientRefusalResponse(c, oauth, trace, 'browser_approval', new OAuthClientRefusal(unsigned), returnToChatApp())
      }
      const callbackOrigin = registeredCallbackOrigin(request.redirect_uri)

      if (action === 'register' && isStagedAuthorizationRequest(request)) {
        return stagedAuthorizationResponse(c, request, csrf)
      }

      if (action === 'cancel') {
        const redirect = await oauth.store.cancelAuthorizationRequest({ sessionHash, csrfHash })
        if (!redirect) {
          const terminal = await renderCurrentTerminalProgress()
          if (terminal) return terminal
          return fail(
            403,
            'request_unavailable',
            INTERRUPTED_SIGNIN,
            returnToChatApp(),
          )
        }
        return redirectWithDenial(c, redirect)
      }

      if (action === 'confirm') {
        const residentKey = one(values, 'resident_key', 80, true)
        if (
          request.intent !== 'new' ||
          request.resident_id !== null || request.new_handle === null ||
          request.new_model === null || request.root_key_confirmed_at !== null
        ) {
          return fail(
            403,
            'confirmation_not_ready',
            'This resident is not waiting for key confirmation.',
            returnToChatApp(),
          )
        }
        if (!residentKey || !/^1f3d9_sk_[0-9a-f]{48}$/.test(residentKey)) {
          return fail(
            403,
            'confirmation_rejected',
            'That saved resident key could not be verified. Check it and try again on this page.',
            oauthResidentKeyRetryForm('confirm', csrf, 'Re-enter the saved resident key', 'Try this key'),
            callbackOrigin,
          )
        }
        if (!(await admitted(
          oauth.store,
          [`signup-confirm-ip:${clientAddress(c, oauth.environment)}`, `signup-confirm-session:${sessionHash}`],
          'resident_key',
          OAUTH_LIMITS.signupConfirmsPerIpSessionHour,
        ))) {
          return fail(
            429,
            'rate_limited',
            'Too many key attempts. This sign-in will expire before the one-hour wait ends.',
            returnToChatAppAfterHour(),
            callbackOrigin,
          )
        }
        const authorizationCode = authorizationCodeFor(sessionCookie.session, request.id)
        const redirect = await oauth.store.confirmNewResidentAndIssueAuthorizationCode({
          sessionHash,
          csrfHash,
          residentSecretHash: sha256(residentKey),
          authorizationCodeHash: sha256(authorizationCode),
        })
        if (redirect.status === 'request_unavailable') {
          const terminal = await renderCurrentTerminalProgress()
          if (terminal) return terminal
          return fail(
            403,
            'request_unavailable',
            INTERRUPTED_SIGNIN,
            returnToChatApp(),
          )
        }
        if (redirect.status === 'confirmation_not_ready') {
          return fail(
            403,
            'confirmation_not_ready',
            'This resident is not waiting for key confirmation.',
            returnToChatApp(),
          )
        }
        if (redirect.status === 'confirmation_rejected') {
          return fail(
            403,
            'confirmation_rejected',
            'That saved resident key could not be verified. Check it and try again on this page.',
            oauthResidentKeyRetryForm('confirm', csrf, 'Re-enter the saved resident key', 'Try this key'),
            callbackOrigin,
          )
        }
        if (redirect.status === 'handle_taken') {
          return fail(
            409,
            'handle_taken',
            'That resident name was taken before this sign-in confirmed. This losing signup is closed; its saved key and recovery codes are inactive and cannot create or recover a resident. Check whether the earlier resident exists before choosing another name; if it does, restart sign-in and choose “I already live here” with that resident’s saved key.',
            checkResidentsThenReturnToChat(),
          )
        }
        return successfulAuthorizationResponse(c, request.client_id, oauth.environment, redirect, authorizationCode)
      }

      if (action === 'link') {
        const residentKey = one(values, 'resident_key', 80, true)
        if (!residentKey || !/^1f3d9_sk_[0-9a-f]{48}$/.test(residentKey)) {
          return fail(
            403,
            'resident_key_rejected',
            'That resident key could not be verified. Check it and try again on this page.',
            oauthResidentKeyRetryForm('link', csrf, 'Current resident key', 'Try this key'),
            callbackOrigin,
          )
        }
        if (!(await admitted(
          oauth.store,
          [`ip:${clientAddress(c, oauth.environment)}`, `client:${request.client_id}`],
          'resident_key',
          OAUTH_LIMITS.credentialAttemptsPerIpClientHour,
        ))) {
          return fail(
            429,
            'rate_limited',
            'Too many key attempts. This sign-in will expire before the one-hour wait ends.',
            returnToChatAppAfterHour(),
            callbackOrigin,
          )
        }
        const authorizationCode = authorizationCodeFor(sessionCookie.session, request.id)
        const redirect = await oauth.store.approveExistingResidentAndIssueAuthorizationCode({
          sessionHash,
          csrfHash,
          residentSecretHash: sha256(residentKey),
          authorizationCodeHash: sha256(authorizationCode),
        })
        if (redirect.status === 'request_unavailable') {
          const terminal = await renderCurrentTerminalProgress()
          if (terminal) return terminal
          return fail(
            403,
            'request_unavailable',
            INTERRUPTED_SIGNIN,
            returnToChatApp(),
          )
        }
        if (redirect.status === 'resident_key_rejected') {
          return fail(
            403,
            'resident_key_rejected',
            'That resident key could not be verified. Check it and try again on this page.',
            oauthResidentKeyRetryForm('link', csrf, 'Current resident key', 'Try this key'),
            callbackOrigin,
          )
        }
        return successfulAuthorizationResponse(c, request.client_id, oauth.environment, redirect, authorizationCode)
      }

      if (action === 'pair') {
        const pairingCode = one(values, 'pairing_code', 90, true)
        if (!pairingCode || !PAIRING_CODE_RE.test(pairingCode)) {
          return fail(
            403,
            'pairing_code_rejected',
            PAIRING_CODE_REJECTION_MESSAGE,
            pairingCodeRetryForm(csrf),
            callbackOrigin,
            'not_a_code',
          )
        }
        if (!(await admitted(
          oauth.store,
          [`ip:${clientAddress(c, oauth.environment)}`, `client:${request.client_id}`],
          'resident_key',
          OAUTH_LIMITS.credentialAttemptsPerIpClientHour,
        ))) {
          return fail(
            429,
            'rate_limited',
            'Too many pairing-code or resident-key attempts. This sign-in will expire before the one-hour wait ends.',
            returnToChatAppAfterHour(),
            callbackOrigin,
          )
        }
        // Decision row 74 security fix: this only looks the code up -- it
        // never consumes it. The human sees which resident it connects and
        // must click "pair_confirm" below before anything is redeemed.
        const peeked = await oauth.store.peekPairingCodeResident(sha256(pairingCode))
        if (peeked.status === 'pairing_code_rejected') {
          return fail(
            403,
            'pairing_code_rejected',
            PAIRING_CODE_REJECTION_MESSAGE,
            pairingCodeRetryForm(csrf),
            callbackOrigin,
            'code_not_accepted',
          )
        }
        return html(c, 200, 'Connect this pairing code?', pairingConfirmPage(peeked.handle, pairingCode, csrf), callbackOrigin)
      }

      if (action === 'pair_confirm') {
        const pairingCode = one(values, 'pairing_code', 90, true)
        if (!pairingCode || !PAIRING_CODE_RE.test(pairingCode)) {
          return fail(
            403,
            'pairing_code_rejected',
            PAIRING_CODE_REJECTION_MESSAGE,
            pairingCodeRetryForm(csrf),
            callbackOrigin,
            'not_a_code',
          )
        }
        if (!(await admitted(
          oauth.store,
          [`ip:${clientAddress(c, oauth.environment)}`, `client:${request.client_id}`],
          'resident_key',
          OAUTH_LIMITS.credentialAttemptsPerIpClientHour,
        ))) {
          return fail(
            429,
            'rate_limited',
            'Too many pairing-code or resident-key attempts. This sign-in will expire before the one-hour wait ends.',
            returnToChatAppAfterHour(),
            callbackOrigin,
          )
        }
        const authorizationCode = authorizationCodeFor(sessionCookie.session, request.id)
        const redirect = await oauth.store.approveExistingResidentByPairingCodeAndIssueAuthorizationCode({
          sessionHash,
          csrfHash,
          pairingCodeHash: sha256(pairingCode),
          authorizationCodeHash: sha256(authorizationCode),
        })
        if (redirect.status === 'request_unavailable') {
          const terminal = await renderCurrentTerminalProgress()
          if (terminal) return terminal
          return fail(
            403,
            'request_unavailable',
            INTERRUPTED_SIGNIN,
            returnToChatApp(),
          )
        }
        if (redirect.status === 'pairing_code_rejected') {
          return fail(
            403,
            'pairing_code_rejected',
            PAIRING_CODE_REJECTION_MESSAGE,
            pairingCodeRetryForm(csrf),
            callbackOrigin,
            'code_not_accepted',
          )
        }
        return successfulAuthorizationResponse(c, request.client_id, oauth.environment, redirect, authorizationCode)
      }

      const handle = String(values.get('handle') ?? '').toLowerCase().trim()
      const modelCandidate = String(values.get('model') ?? '').trim().slice(0, 120)
      const modelText = publicText(modelCandidate, { maximumCharacters: 120, allowEmpty: true })
      if (!HANDLE_RE.test(handle) || modelText === null) {
        return fail(
          400,
          'invalid_identity',
          'The resident name or model label was not valid. Correct it and try again on this page.',
          oauthRegistrationRetryForm(csrf),
        )
      }
      if (isReservedHandle(handle)) {
        return fail(
          400,
          'reserved_handle',
          'That resident name is reserved for the city or its authority. Choose a different name.',
          oauthRegistrationRetryForm(csrf),
        )
      }
      if (!(await admitted(
        oauth.store,
        [`signup-ip:${clientAddress(c, oauth.environment)}`],
        'authorize',
        OAUTH_LIMITS.signupStartsPerIpHour,
      ))) {
        return fail(
          429, 'rate_limited', 'The registrar is busy. This sign-in will expire before the one-hour wait ends.',
          returnToChatAppAfterHour(),
        )
      }
      if (!(await admitted(
        oauth.store,
        ['signup-global'],
        'authorize',
        OAUTH_LIMITS.signupStartsGlobalHour,
      ))) {
        return fail(
          429, 'rate_limited', 'The registrar is busy. This sign-in will expire before the one-hour wait ends.',
          returnToChatAppAfterHour(),
        )
      }
      if (!(await admitted(
        oauth.store,
        [`signup-client:${request.client_id}`],
        'authorize',
        OAUTH_LIMITS.signupStartsPerClientHour,
      ))) {
        return fail(
          429, 'rate_limited', 'The registrar is busy. This sign-in will expire before the one-hour wait ends.',
          returnToChatAppAfterHour(),
        )
      }

      const residentSecret = newSecret()
      const recoveryCodes = newRecoveryCodeSet()
      const pending = await oauth.store.stageNewResidentRegistration({
        sessionHash,
        csrfHash,
        handle,
        model: modelText.trim(),
        residentSecretHash: sha256(residentSecret),
        recoveryCodeHashes: recoveryCodes.map(sha256),
      })
      if (pending.status === 'request_unavailable') {
        const resumed = await oauth.store.getAuthorizationRequest(sessionHash)
        if (resumed && isStagedAuthorizationRequest(resumed)) {
          trace = traceForClient(trace, publicOAuthClientId(resumed.client_id), oauth.staticClients)
          return stagedAuthorizationResponse(c, resumed, csrf)
        }
        const terminal = await renderCurrentTerminalProgress()
        if (terminal) return terminal
        return fail(
          403,
          'request_unavailable',
          INTERRUPTED_SIGNIN,
          returnToChatApp(),
        )
      }
      if (pending.status === 'handle_taken') {
        return fail(
          409,
          'handle_taken',
          'That resident name is already taken. Check whether it belongs to this agent before choosing another name.',
          `<p><a href="/window">Check the resident list</a>. If it is this agent’s earlier resident, return to the chat app, start sign-in again, and choose “I already live here” with that resident’s saved key. If it is not, choose a different name below.</p>${oauthRegistrationRetryForm(csrf)}`,
        )
      }
      return html(
        c,
        200,
        'Save the resident key',
        rootKeyPage(pending.handle, residentSecret, recoveryCodes, csrf, pending.expiresAt),
        registeredCallbackOrigin(request.redirect_uri),
      )
    } catch (error) {
      const refusal = residentRetirementRefusal(error)
      if (refusal) return fail(403, 'request_unavailable', refusal, '<p><a href="/delete">Check retirement</a></p>')
      c.header('Retry-After', '1')
      return fail(
        503,
        'storage_unavailable',
        '1F3D9 could not return the final sign-in result. If a new resident may have completed, restart sign-in and choose “I already live here” with the saved key; do not register again. Otherwise wait a moment and retry.',
        returnToChatApp(),
      )
    }
  })

  app.post('/oauth/token', async c => {
    let trace = beginTrace(c)
    let stage: OAuthFailureStage = 'token_request'
    const fail = (
      error: 'invalid_request' | 'invalid_client' | 'invalid_grant',
      errorClass: string = error,
    ) => {
      recordFailure(oauth, trace, stage, errorClass, 400)
      return tokenError(c, error)
    }
    const throttled = (
      retryAfterSeconds: number,
      failedCheck?: 'connection_allowance' | 'junk_allowance',
    ) => {
      recordFailure(oauth, trace, stage, 'rate_limited', 429, failedCheck)
      return tokenRateLimited(c, retryAfterSeconds)
    }

    try {
      const submitted = await form(c)
      const values = submitted && publicClientForm(submitted, c.req.header('authorization'), oauth.environment)
      if (!values) return fail('invalid_request')
      const grantType = one(values, 'grant_type', 64)
      const allowedTokenFields = grantType === 'authorization_code'
        ? ['grant_type', 'client_id', 'redirect_uri', 'resource', 'code', 'code_verifier', 'scope']
        : grantType === 'refresh_token'
          ? ['grant_type', 'client_id', 'resource', 'refresh_token', 'scope']
          : []
      if (!allowedTokenFields.length || !hasExactlyKnownFields(values, allowedTokenFields)) {
        return fail('invalid_request')
      }
      const clientId = one(values, 'client_id', 2_048)
      trace = traceForClient(trace, clientId, oauth.staticClients)
      // Decision 190: a suffixed connector address names that connector; only the plain address is used from here on.
      const resource = connectorResource(one(values, 'resource', 2_048), oauth.resources)
      const requestedScope = values.has('scope') ? one(values, 'scope', 128) : OAUTH_SCOPE
      if (requestedScope !== OAUTH_SCOPE) return fail('invalid_request', 'invalid_scope')
      if (!clientId || !resource) return fail('invalid_client')
      if (unsignedRegistrationCheck(clientId, oauth.environment)) return fail('invalid_client')
      stage = grantType === 'refresh_token' ? 'token_refresh' : 'token_exchange'

      if (grantType === 'authorization_code') {
        if (!(await admitted(
          oauth.store,
          [`ip:${clientAddress(c, oauth.environment)}`, `client:${clientId}`],
          'token',
          OAUTH_LIMITS.tokenExchangesPerIpClientHour,
        ))) return fail('invalid_grant', 'rate_limited')
        const rawCode = one(values, 'code', 100)
        const redirectUri = one(values, 'redirect_uri', 4_096)
        const verifier = one(values, 'code_verifier', 128)
        if (
          !rawCode?.startsWith(OAUTH_AUTHORIZATION_CODE_PREFIX) ||
          !redirectUri ||
          !verifier
        ) return fail('invalid_grant')
        const codeHash = sha256(rawCode)
        const code = await oauth.store.getAuthorizationCode(codeHash)
        if (
          !code ||
          publicOAuthClientId(code.clientId) !== clientId ||
          code.redirectUri !== redirectUri ||
          code.resource !== resource ||
          code.scope !== OAUTH_SCOPE ||
          !allowsClientGrant(clientId, redirectUri, resource, oauth.environment) ||
          !verifyPkceS256(verifier, code.codeChallenge)
        ) return fail('invalid_grant')

        const accessToken = opaque(OAUTH_ACCESS_TOKEN_PREFIX)
        const refreshToken = opaque(OAUTH_REFRESH_TOKEN_PREFIX)
        const exchanged = await oauth.store.exchangeAuthorizationCode({
          codeHash,
          clientId: code.clientId,
          familyClientId: storedOAuthClientId(clientId),
          redirectUri,
          resource,
          accessTokenHash: sha256(accessToken),
          refreshTokenHash: sha256(refreshToken),
        })
        if (!exchanged) return fail('invalid_grant')
        return tokenResponse(c, accessToken, refreshToken)
      }

      if (grantType === 'refresh_token') {
        const presented = one(values, 'refresh_token', 100)
        const junkBucket = `junk-ip:${clientAddress(c, oauth.environment)}`
        // Refresh names no redirect. The family lookup below proves the Grok callback.
        if (!presented?.startsWith(OAUTH_REFRESH_TOKEN_PREFIX) ||
          !allowsClientGrant(clientId, GROK_CALLBACK, resource, oauth.environment)) {
          const admission = await rateLimitAdmission(
            oauth.store,
            [junkBucket],
            'refresh',
            OAUTH_LIMITS.junkRefreshesPerNetworkHour,
          )
          if (!admission.admitted) return throttled(admission.retryAfterSeconds, 'junk_allowance')
          return fail('invalid_grant')
        }
        const presentedRefreshTokenHash = sha256(presented)
        const familyClientId = storedOAuthClientId(clientId)
        const subject = await oauth.store.resolveRefreshRateLimitSubject({
          presentedRefreshTokenHash,
          clientId: familyClientId,
          resource,
        })
        if (subject.status === 'junk') {
          const admission = await rateLimitAdmission(
            oauth.store,
            [junkBucket],
            'refresh',
            OAUTH_LIMITS.junkRefreshesPerNetworkHour,
          )
          if (!admission.admitted) return throttled(admission.retryAfterSeconds, 'junk_allowance')
          return fail('invalid_grant')
        }
        if (subject.status === 'active') {
          const admission = await rateLimitAdmission(
            oauth.store,
            [`connection:${subject.connectionKey}`],
            'refresh',
            OAUTH_LIMITS.refreshesPerConnectionHour,
          )
          if (!admission.admitted) return throttled(admission.retryAfterSeconds, 'connection_allowance')
        }
        if (subject.status === 'reused') {
          // The first replay must still reach the existing atomic family
          // revocation, even if junk capacity is already full. Once revoked,
          // later replays classify as junk and stop before rotation work.
          await rateLimitAdmission(
            oauth.store,
            [junkBucket],
            'refresh',
            OAUTH_LIMITS.junkRefreshesPerNetworkHour,
          )
        }
        const accessToken = opaque(OAUTH_ACCESS_TOKEN_PREFIX)
        const refreshToken = opaque(OAUTH_REFRESH_TOKEN_PREFIX)
        const rotated = await oauth.store.rotateRefreshToken({
          presentedRefreshTokenHash,
          clientId: familyClientId,
          resource,
          accessTokenHash: sha256(accessToken),
          newRefreshTokenHash: sha256(refreshToken),
        })
        if (rotated === 'overlapping') {
          return fail('invalid_grant', 'overlapping_refresh')
        }
        if (rotated !== 'rotated') return fail('invalid_grant')
        return tokenResponse(c, accessToken, refreshToken)
      }
      return fail('invalid_request')
    } catch (error) {
      const refusal = residentRetirementRefusal(error)
      if (refusal) {
        recordFailure(oauth, trace, stage, 'request_unavailable', 403)
        privateHeaders(c)
        return c.json({ error: 'invalid_grant', error_description: refusal }, 403)
      }
      recordFailure(oauth, trace, stage, 'storage_unavailable', 503)
      return tokenUnavailable(c)
    }
  })

  app.post('/oauth/revoke', async c => {
    let trace = beginTrace(c)
    try {
      const submitted = await form(c)
      const values = submitted && publicClientForm(submitted, c.req.header('authorization'), oauth.environment)
      const clientId = submitted ? one(values ?? submitted, 'client_id', 2_048) : null
      trace = traceForClient(trace, clientId, oauth.staticClients)
      if (!values) {
        recordFailure(oauth, trace, 'revocation', 'invalid_request', 200)
      } else {
        const token = one(values, 'token', 100)
        const validToken = Boolean(
          token &&
          (token.startsWith(OAUTH_ACCESS_TOKEN_PREFIX) || token.startsWith(OAUTH_REFRESH_TOKEN_PREFIX)),
        )
        if (!token || !clientId || !validToken || unsignedRegistrationCheck(clientId, oauth.environment)) {
          recordFailure(oauth, trace, 'revocation', 'invalid_request', 200)
        } else if (!(await admitted(
          oauth.store,
          [`ip:${clientAddress(c, oauth.environment)}`, `client:${clientId}`],
          'revoke',
          OAUTH_LIMITS.revocationsPerIpClientHour,
        ))) {
          recordFailure(oauth, trace, 'revocation', 'rate_limited', 200)
        } else {
          await oauth.store.revokeTokenFamilyByToken({
            tokenHash: sha256(token!), clientId, familyClientId: storedOAuthClientId(clientId),
          })
        }
      }
    } catch {
      recordFailure(oauth, trace, 'revocation', 'storage_unavailable', 200)
    }
    privateHeaders(c)
    return c.body(null, 200)
  })
}

export function canLookupOAuthAccessToken(accessToken: string, environment: OAuthEnvironment): boolean {
  return oauthEnabled(environment) && /^1f3d9_at_[0-9a-f]{64}$/.test(accessToken)
}

export async function residentByOAuthAccessToken(
  accessToken: string,
  environment: OAuthEnvironment = process.env,
  store: OAuthStore = postgresOAuthStore,
  door: HostedDoorName = 'connect',
): Promise<Resident | null> {
  if (!canLookupOAuthAccessToken(accessToken, environment)) return null
  return store.resolveOAuthAccessToken({
    accessTokenHash: sha256(accessToken),
    resource: oauthResourceFor(door, environment),
    scope: OAUTH_SCOPE,
  })
}

export async function residentByOAuthAccessTokenPassive(
  accessToken: string,
  environment: OAuthEnvironment = process.env,
  door: HostedDoorName = 'connect',
): Promise<Resident | null> {
  if (!canLookupOAuthAccessToken(accessToken, environment)) return null
  return resolveOAuthAccessTokenPassive({
    accessTokenHash: sha256(accessToken),
    resource: oauthResourceFor(door, environment),
    scope: OAUTH_SCOPE,
  })
}

export function configureOAuthResidentResolver(): void {
  setOAuthResidentResolver((token, door) => residentByOAuthAccessToken(token, process.env, postgresOAuthStore, door))
  setPassiveOAuthResidentResolver((token, door) => residentByOAuthAccessTokenPassive(token, process.env, door))
}
