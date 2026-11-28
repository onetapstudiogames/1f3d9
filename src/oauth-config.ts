import { createHash, timingSafeEqual } from 'node:crypto'
import { PUBLIC_CREDENTIAL_PATTERN_SOURCE } from './credential-safety.ts'
import type { ClientRefusalCheck, UpstreamStatusClass } from './oauth-diagnostics.ts'

export const OAUTH_RESOURCE = 'https://1f3d9.com/mcp/connect'
export const OAUTH_SCOPE = 'city:resident'
export const OAUTH_AUTHORIZATION_CODE_PREFIX = '1f3d9_ac_'
export const OAUTH_ACCESS_TOKEN_PREFIX = '1f3d9_at_'
export const OAUTH_REFRESH_TOKEN_PREFIX = '1f3d9_rt_'

const HTTPS = 'https:'
const MAX_CLIENT_ID = 2_048
const MAX_CLIENT_NAME = 240
const MAX_REDIRECT_URI = 4_096
const CHATGPT_CIMD_ORIGIN = 'https://chatgpt.com'
const CURSOR_CIMD_ORIGIN = 'https://cursor.com'
const GROK_CIMD_ORIGIN = 'https://grok.com'
export const GROK_OFFICIAL_CLIENT_ID = `${GROK_CIMD_ORIGIN}/oauth/mcp-client.json`
export const GROK_CLIENT_ID = `${CURSOR_CIMD_ORIGIN}/oauth/mcp-client.json`
export const GROK_CALLBACK = 'https://grok.com/connectors-oauth-exchange-code/'
/** Decision 206: the client ID prefix of a Grok self-registration (see oauth-gemini.ts). */
export const GROK_REGISTERED_CLIENT_PREFIX = 'grok.v1.'
// A newline cannot occur in a public client ID. This private key records that
// the grant is bound to the exact Grok callback.
const checkedGrokClients = new Map([GROK_CLIENT_ID, GROK_OFFICIAL_CLIENT_ID].map(id => [storedOAuthClientId(id), id]))
const CLAUDE_CODE_CLIENT_ID = 'https://claude.ai/oauth/claude-code-client-metadata'
const CLAUDE_CODE_CALLBACKS = ['http://localhost/callback', 'http://127.0.0.1/callback']
const LOOPBACK_CALLBACK_PATH = '/callback'
const LOOPBACK_CALLBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
const MAX_STATE = 4_096
const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/
// Decision row 74: derived from the same PUBLIC_CREDENTIAL_PATTERN_SOURCE
// used to redact resident credentials from public output (credential-safety.ts)
// so this door's own credential shape (including the pc_ pairing-code
// prefix) cannot silently drift out of sync with that one.
const CREDENTIAL = new RegExp(PUBLIC_CREDENTIAL_PATTERN_SOURCE, 'i')

export type OAuthEnvironment = Readonly<Record<string, string | undefined>>

export interface OAuthClient {
  clientId: string
  clientName: string
  redirectUris: string[]
  claudeCodeLoopback?: boolean
}

export interface ValidAuthorizationRequest {
  clientId: string
  clientName: string
  redirectUri: string
  resource: string
  scope: string
  state: string
  codeChallenge: string
}

export function oauthEnabled(environment: OAuthEnvironment = process.env): boolean {
  return environment.HOSTED_CHAT_SIGNIN_ENABLED === 'true'
}

function record(value: unknown, label: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} must be an object`)
  }
  return value as Record<string, unknown>
}

function text(value: unknown, label: string, maximum: number): string {
  if (typeof value !== 'string' || !value || value.length > maximum) {
    throw new Error(`${label} is invalid`)
  }
  if (/[\u0000-\u001f\u007f]/u.test(value) || CREDENTIAL.test(value)) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

function exactHttpsRedirect(value: unknown): string {
  const candidate = text(value, 'redirect URI', MAX_REDIRECT_URI)
  if (candidate.includes('*')) throw new Error('redirect URI must be exact')
  let parsed: URL
  try {
    parsed = new URL(candidate)
  } catch {
    throw new Error('redirect URI must be a valid URL')
  }
  if (
    parsed.protocol !== HTTPS ||
    parsed.username ||
    parsed.password ||
    parsed.hash ||
    parsed.origin === 'null'
  ) {
    throw new Error('redirect URI must be an exact HTTPS URL without credentials or a fragment')
  }
  return parsed.href
}

function claudeCodeRedirect(value: unknown): string {
  if (CLAUDE_CODE_CALLBACKS.includes(value as string)) return value as string
  return exactHttpsRedirect(value)
}

/**
 * The one non-HTTPS redirect shape this door recognises: a loopback callback.
 * A local client listens on a fresh port for each sign-in, so the port cannot
 * be registered ahead of time; everything else about the URL stays exact.
 * Returning the parsed URL keeps one definition of that shape for both the
 * registration check below and the sign-in pages' form-action allowance.
 */
function loopbackCallback(redirectUri: string): URL | null {
  let parsed: URL
  try { parsed = new URL(redirectUri) } catch { return null }
  if (parsed.protocol !== 'http:' || !LOOPBACK_CALLBACK_HOSTS.has(parsed.hostname)
    || parsed.pathname !== LOOPBACK_CALLBACK_PATH || parsed.username || parsed.password
    || parsed.search || parsed.hash || parsed.href !== redirectUri) return null
  if (parsed.port && (parsed.port === '0' || !/^\d+$/u.test(parsed.port))) return null
  return parsed
}

/**
 * The origin an already-validated redirect URI may name in a Content-Security-Policy
 * form-action allowance when it is a loopback callback, and null otherwise, so the
 * browser pages can keep requiring HTTPS for every other callback.
 */
export function loopbackCallbackOrigin(redirectUri: string): string | null {
  return loopbackCallback(redirectUri)?.origin ?? null
}

function registeredRedirect(client: OAuthClient, redirectUri: string): boolean {
  if (client.redirectUris.includes(redirectUri)) return true
  if (!client.claudeCodeLoopback || client.clientId !== CLAUDE_CODE_CLIENT_ID) return false
  const loopback = loopbackCallback(redirectUri)
  if (!loopback?.port) return false
  return client.redirectUris.includes(`http://${loopback.hostname}${LOOPBACK_CALLBACK_PATH}`)
}

function stringArray(value: unknown, label: string, maximum = 20): string[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maximum) {
    throw new Error(`${label} must be a non-empty array`)
  }
  if (value.some(item => typeof item !== 'string')) throw new Error(`${label} must contain strings`)
  return value as string[]
}

export function parseOAuthClients(raw: string | undefined): OAuthClient[] {
  if (!raw) return []
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    throw new Error('HOSTED_CHAT_OAUTH_CLIENTS must be valid JSON')
  }
  if (!Array.isArray(decoded) || decoded.length > 50) {
    throw new Error('HOSTED_CHAT_OAUTH_CLIENTS must be an array of at most 50 clients')
  }

  const clients = decoded.map((candidate, index) => {
    const item = record(candidate, `OAuth client ${index + 1}`)
    const allowed = new Set(['client_id', 'client_name', 'redirect_uris'])
    if (Object.keys(item).some(key => !allowed.has(key))) {
      throw new Error(`OAuth client ${index + 1} contains an unsupported field`)
    }
    const clientId = text(item.client_id, 'client_id', MAX_CLIENT_ID)
    const clientName = text(item.client_name, 'client_name', MAX_CLIENT_NAME)
    const redirectUris = [...new Set(
      stringArray(item.redirect_uris, 'redirect_uris').map(exactHttpsRedirect),
    )]
    return { clientId, clientName, redirectUris }
  })

  if (new Set(clients.map(client => client.clientId)).size !== clients.length) {
    throw new Error('OAuth client IDs must be unique')
  }
  return clients
}

export function parseCimdOrigins(raw: string | undefined): string[] {
  if (!raw) return []
  let decoded: unknown
  try {
    decoded = JSON.parse(raw)
  } catch {
    throw new Error('HOSTED_CHAT_CIMD_ORIGINS must be valid JSON')
  }
  const origins = stringArray(decoded, 'HOSTED_CHAT_CIMD_ORIGINS', 20).map(value => {
    if (value.includes('*')) throw new Error('CIMD origins cannot contain wildcards')
    let parsed: URL
    try {
      parsed = new URL(value)
    } catch {
      throw new Error('CIMD origins must be valid URLs')
    }
    if (
      parsed.protocol !== HTTPS ||
      parsed.username ||
      parsed.password ||
      parsed.pathname !== '/' ||
      parsed.search ||
      parsed.hash ||
      value !== parsed.origin
    ) {
      throw new Error('CIMD origins must be exact HTTPS origins')
    }
    return parsed.origin
  })
  return [...new Set(origins)]
}

function requestText(value: unknown, label: string, maximum: number): string {
  return text(value, label, maximum)
}

export function validateAuthorizationRequest(
  request: Record<string, unknown>,
  clients: readonly OAuthClient[],
  expectedResource: string | readonly string[] = OAUTH_RESOURCE,
): ValidAuthorizationRequest {
  const resources: readonly string[] = typeof expectedResource === 'string' ? [expectedResource] : expectedResource
  if (request.response_type !== 'code') throw new Error('only authorization code is supported')
  const clientId = requestText(request.client_id, 'client_id', MAX_CLIENT_ID)
  const client = clients.find(candidate => candidate.clientId === clientId)
  if (!client) throw new Error('unknown OAuth client')
  const redirectUri = requestText(request.redirect_uri, 'redirect_uri', MAX_REDIRECT_URI)
  if (!registeredRedirect(client, redirectUri)) throw new Error('redirect_uri is not registered')
  const resource = connectorResource(request.resource, resources)
  if (!resource) throw new Error('wrong protected resource')
  if (request.scope !== OAUTH_SCOPE) throw new Error('wrong OAuth scope')
  if (request.code_challenge_method !== 'S256') throw new Error('PKCE S256 is required')
  const codeChallenge = requestText(request.code_challenge, 'code_challenge', 128)
  if (!PKCE_CHALLENGE.test(codeChallenge)) throw new Error('invalid PKCE challenge')
  const state = requestText(request.state, 'state', MAX_STATE)
  return {
    clientId,
    clientName: client.clientName,
    redirectUri,
    resource,
    scope: OAUTH_SCOPE,
    state,
    codeChallenge,
  }
}

function pkceChallenge(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url')
}

export function verifyPkceS256(verifier: string, expectedChallenge: string): boolean {
  if (!PKCE_VERIFIER.test(verifier) || !PKCE_CHALLENGE.test(expectedChallenge)) return false
  const actual = Buffer.from(pkceChallenge(verifier), 'ascii')
  const expected = Buffer.from(expectedChallenge, 'ascii')
  return actual.length === expected.length && timingSafeEqual(actual, expected)
}

export function tokenLooksSensitive(value: unknown): boolean {
  return typeof value === 'string' && CREDENTIAL.test(value)
}

export function publicOrigin(environment: OAuthEnvironment = process.env): string {
  const configured = environment.PUBLIC_ORIGIN ?? 'https://1f3d9.com'
  let parsed: URL
  try {
    parsed = new URL(configured)
  } catch {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin')
  }
  if (
    parsed.protocol !== HTTPS ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== '/' ||
    parsed.search ||
    parsed.hash
  ) {
    throw new Error('PUBLIC_ORIGIN must be an HTTPS origin')
  }
  return parsed.origin
}

export function oauthResource(environment: OAuthEnvironment = process.env): string {
  return `${publicOrigin(environment)}/mcp/connect`
}

/** The hosted doors' protected resources: /mcp/connect and /mcp/app, one sign-in for both. */
export function oauthResourceFor(
  door: 'connect' | 'app',
  environment: OAuthEnvironment = process.env,
): string {
  return `${publicOrigin(environment)}${door === 'app' ? '/mcp/app' : '/mcp/connect'}`
}

export function oauthResources(environment: OAuthEnvironment = process.env): readonly string[] {
  return Object.freeze([oauthResourceFor('connect', environment), oauthResourceFor('app', environment)])
}

export function isPinnedGrokDocument(clientId: string): boolean {
  return clientId === GROK_CLIENT_ID || clientId === GROK_OFFICIAL_CLIENT_ID
}

/**
 * Grok's pinned documents (decisions 202 and 208) or a Grok self-registration (decision 206).
 * The prefix alone only narrows a grant; the signature is checked where the client is resolved.
 */
export function isGrokClient(clientId: unknown): boolean {
  return typeof clientId === 'string' &&
    (isPinnedGrokDocument(publicOAuthClientId(clientId)) || clientId.startsWith(GROK_REGISTERED_CLIENT_PREFIX))
}

/** Check the Grok binding after decision 190 has resolved the resource. */
export function allowsClientGrant(
  clientId: string, redirectUri: string, resource: string, environment: OAuthEnvironment,
): boolean {
  return !isGrokClient(clientId) ||
    (redirectUri === GROK_CALLBACK && resource === oauthResourceFor('app', environment))
}

export function storedOAuthClientId(clientId: string): string {
  return isPinnedGrokDocument(clientId) ? `${clientId}\n${GROK_CALLBACK}` : clientId
}

export function publicOAuthClientId(storedId: string): string {
  return checkedGrokClients.get(storedId) ?? storedId
}

/** Decision 190: the query a chat app may add after a connector address, as in `/mcp/connect?2`. */
const CONNECTOR_ADDRESS_SUFFIX = /^[A-Za-z0-9=&._~-]{1,128}$/u

/**
 * Decision 190: names the connector a sign-in `resource` value means, or null.
 *
 * The value is either one of `resources` exactly, or one of them followed by `?` and
 * a query of 1 to 128 letters, digits, and `= & - _ . ~` that holds nothing shaped like
 * a credential. The answer is always the plain connector address, so that is what a
 * sign-in stores and binds its tokens to; every other value is refused as before.
 */
export function connectorResource(value: unknown, resources: readonly string[]): string | null {
  if (typeof value !== 'string') return null
  if (resources.includes(value)) return value
  const mark = value.indexOf('?')
  if (mark < 0) return null
  const door = value.slice(0, mark)
  const suffix = value.slice(mark + 1)
  if (!resources.includes(door) || !CONNECTOR_ADDRESS_SUFFIX.test(suffix) || CREDENTIAL.test(suffix)) return null
  return door
}

interface CimdDocument {
  client_id?: unknown
  client_name?: unknown
  redirect_uris?: unknown
  token_endpoint_auth_method?: unknown
  token_endpoint_auth_methods_supported?: unknown
}

/**
 * Decision 189: a refused client carries the one closed check that failed, and, when
 * the chat app's site answered, only that answer's status class. Neither ever holds
 * caller text, so callers can log it and choose the honest page from it.
 */
export class OAuthClientRefusal extends Error {
  readonly check: ClientRefusalCheck
  readonly upstreamStatusClass: UpstreamStatusClass | undefined

  constructor(check: ClientRefusalCheck, upstreamStatusClass?: UpstreamStatusClass) {
    super(check)
    this.name = 'OAuthClientRefusal'
    this.check = check
    this.upstreamStatusClass = upstreamStatusClass
  }
}

function statusClass(status: number): UpstreamStatusClass {
  if (status >= 500) return '5xx'
  if (status >= 400) return '4xx'
  if (status >= 300) return '3xx'
  return '2xx'
}

export async function resolveOAuthClient(
  clientId: string,
  staticClients: readonly OAuthClient[],
  cimdOrigins: readonly string[],
  fetcher: typeof fetch = fetch,
): Promise<OAuthClient> {
  if (tokenLooksSensitive(clientId)) throw new OAuthClientRefusal('client_unknown')
  const configured = staticClients.find(client => client.clientId === clientId)
  if (clientId.length > MAX_CLIENT_ID) throw new OAuthClientRefusal('client_unknown')
  const metadataUrl = URL.parse(clientId)
  if (metadataUrl?.origin === GROK_CIMD_ORIGIN && clientId !== GROK_OFFICIAL_CLIENT_ID) {
    throw new OAuthClientRefusal('client_unknown')
  }
  const pinnedGrok = isPinnedGrokDocument(clientId)
  if (configured && !pinnedGrok) return configured
  if (
    !metadataUrl || metadataUrl.protocol !== HTTPS ||
    metadataUrl.username ||
    metadataUrl.password ||
    metadataUrl.pathname === '/' ||
    (clientId !== GROK_OFFICIAL_CLIENT_ID && !cimdOrigins.includes(metadataUrl.origin)) ||
    (metadataUrl.origin === CURSOR_CIMD_ORIGIN && clientId !== GROK_CLIENT_ID)
  ) {
    throw new OAuthClientRefusal('client_unknown')
  }
  if (metadataUrl.search || metadataUrl.hash) throw new OAuthClientRefusal('client_address_query_or_fragment')
  // Outside the pinned Grok documents, clients on an allowlisted origin are held to
  // exact https callbacks. Hosted Claude (claude.ai web, desktop, mobile, Cowork)
  // presents its own claude.ai document with an https callback and passes that
  // rule; only CLAUDE_CODE_CLIENT_ID is granted the loopback allowance below.
  // Between 2026-09-12 and 2026-09-18 this spot refused every claude.ai client
  // except Claude Code, which shut hosted Claude out (issue #338).

  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 4_000)
  let response: Response
  try {
    response = await fetcher(metadataUrl.href, {
      method: 'GET',
      redirect: 'manual',
      signal: controller.signal,
      headers: { accept: 'application/json' },
    })
  } catch {
    throw new OAuthClientRefusal(controller.signal.aborted ? 'metadata_timeout' : 'metadata_unreachable')
  } finally {
    clearTimeout(timeout)
  }
  const answered = response.type === 'opaqueredirect' ? '3xx' : statusClass(response.status)
  // A redirect is refused because the city reads only the exact address the client named.
  if (answered === '3xx') throw new OAuthClientRefusal('metadata_redirect', answered)
  if (!response.ok) throw new OAuthClientRefusal('metadata_error_status', answered)
  const contentType = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase()
  if (contentType && !/^application\/(?:[a-z0-9.+-]+\+)?json$/i.test(contentType)) {
    throw new OAuthClientRefusal('metadata_not_json', answered)
  }
  const declaredLength = Number(response.headers.get('content-length') ?? 0)
  if (declaredLength > 65_536) throw new OAuthClientRefusal('metadata_too_large', answered)
  let body: string
  try {
    body = await response.text()
  } catch {
    throw new OAuthClientRefusal('metadata_unreachable', answered)
  }
  if (Buffer.byteLength(body, 'utf8') > 65_536) throw new OAuthClientRefusal('metadata_too_large', answered)

  // Each check below names its own failure; a shared helper's wording is never kept.
  let decoded: CimdDocument
  try {
    decoded = record(JSON.parse(body), 'OAuth client metadata') as CimdDocument
  } catch {
    throw new OAuthClientRefusal('metadata_invalid_json', answered)
  }
  if (decoded.client_id !== clientId) {
    throw new OAuthClientRefusal('metadata_identity_mismatch', answered)
  }
  const method = decoded.token_endpoint_auth_method
  const supportedMethods = decoded.token_endpoint_auth_methods_supported
  if (method === undefined && supportedMethods === undefined) {
    throw new OAuthClientRefusal('auth_method_missing', answered)
  }
  let supportedMethodNames: string[] | undefined
  try {
    supportedMethodNames = supportedMethods === undefined
      ? undefined
      : stringArray(supportedMethods, 'token_endpoint_auth_methods_supported')
  } catch {
    throw new OAuthClientRefusal('auth_method_unsupported', answered)
  }
  const chatGptCanUsePublicExchange =
    metadataUrl.origin === CHATGPT_CIMD_ORIGIN &&
    method === 'private_key_jwt' &&
    supportedMethodNames?.includes('private_key_jwt') === true &&
    supportedMethodNames.includes('none')
  if (method !== undefined && method !== 'none' && !chatGptCanUsePublicExchange) {
    throw new OAuthClientRefusal('auth_method_unsupported', answered)
  }
  if (supportedMethodNames !== undefined && !supportedMethodNames.includes('none')) {
    throw new OAuthClientRefusal('public_pkce_missing', answered)
  }
  let clientName: string
  try {
    clientName = text(decoded.client_name, 'client_name', MAX_CLIENT_NAME)
  } catch {
    throw new OAuthClientRefusal('client_name_invalid', answered)
  }
  const claudeCodeLoopback = clientId === CLAUDE_CODE_CLIENT_ID
  let callbacks: string[]
  try {
    callbacks = stringArray(decoded.redirect_uris, 'redirect_uris')
    if (pinnedGrok) {
      // Check every absolute URL, keeping the original strings for the exact callback match.
      for (const callback of callbacks) new URL(text(callback, 'redirect URI', MAX_REDIRECT_URI))
    }
  } catch {
    throw new OAuthClientRefusal('callback_invalid', answered)
  }
  if (pinnedGrok) {
    // Both documents list additional callbacks for other clients.
    if (!callbacks.includes(GROK_CALLBACK)) throw new OAuthClientRefusal('grok_callback_missing', answered)
    return { clientId, clientName: 'Grok', redirectUris: [GROK_CALLBACK] }
  }
  let redirectUris: string[]
  try {
    redirectUris = [...new Set(callbacks.map(claudeCodeLoopback ? claudeCodeRedirect : exactHttpsRedirect))]
  } catch {
    throw new OAuthClientRefusal('callback_invalid', answered)
  }
  if (claudeCodeLoopback && (
    redirectUris.length !== CLAUDE_CODE_CALLBACKS.length ||
    CLAUDE_CODE_CALLBACKS.some(callback => !redirectUris.includes(callback))
  )) throw new OAuthClientRefusal('claude_code_callbacks_mismatch', answered)
  return { clientId, clientName, redirectUris, ...(claudeCodeLoopback ? { claudeCodeLoopback: true } : {}) }
}
