const CITY_CREDENTIAL = /1f3(?:d9|ea)_(?:sk|at|rt|ac|rc|pc)_[A-Za-z0-9_-]{24,256}\b/giu
const GIFT_CLAIM = /gift_claim_[0-9a-f]{64}\b/giu
const BEARER_CREDENTIAL = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,2048}/giu
const DATABASE_URL = /\b(?:postgres|postgresql):\/\/[^\s"'<>]+/giu
const CREDENTIAL_URL = /\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:"'<>]{1,512}:[^\s/@"'<>]{1,512}@/giu
const COMMON_TOKEN = /\b(?:sk[-_][A-Za-z0-9_-]{16,512}|github_pat_[A-Za-z0-9_]{16,512}|gh[pousr]_[A-Za-z0-9]{16,512}|xox[baprs]-[A-Za-z0-9-]{16,512}|AKIA[A-Z0-9]{16})\b/gu
const SENSITIVE_HEADER = /(?:^|[^A-Za-z0-9_-])(?:authorization|proxy-authorization|cookie|set-cookie)["']?\s*[:=]|(?:^|[^A-Za-z0-9_-])(?:authorization|proxy-authorization)\s+(?:Basic|Bearer|Digest|ApiKey|Token)\b/iu
const ASSIGNED_KEY = /(?:^|[^A-Za-z0-9_-])["']?([A-Za-z][A-Za-z0-9_-]{0,511})["']?\s*[:=]/gu

export const REDACTED_LOG_TEXT = '[redacted: log text contained credential material]'

// Decision 224: an ad invitation link is its own secret, so only its path prefix is ever kept.
// Spaces or quotes typed before the token, and escapes repeated up to five times, are allowed for.
const AD_INVITATION = /(\/+ads\/+invite\/+)[\s"'<>]*[^\s?#"'<>]*/giu
const AD_INVITATION_HINT = /invite/iu
// Anything shaped like a whole or nearly whole token (32 random bytes are 43 characters).
const TOKEN_SHAPED = /[A-Za-z0-9_-]{32,}/gu
const PERCENT_ESCAPES = /(?:%[0-9A-Fa-f]{2})+/gu
const MAX_ESCAPE_LAYERS = 5

/** Decodes each run of percent escapes it can, keeping any it cannot, as the router does. */
function percentDecoded(value: string): string {
  return value.replace(PERCENT_ESCAPES, run => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run
    }
  })
}

function fullyDecoded(value: string): string {
  let current = value
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const next = percentDecoded(current)
    if (next === current) break
    current = next
  }
  return current
}

const AD_INVITATION_PATH = /\/+\s*ads\s*\/+\s*invite\s*\//iu

/** True when the text holds an ad invitation link, written plainly or with percent escapes. */
export function containsAdInvitationLink(value: string): boolean {
  return AD_INVITATION_PATH.test(fullyDecoded(value))
}

/**
 * Replaces the token of every ad invitation link, written plainly or with percent escapes.
 * Text that mentions an invitation also loses every token-shaped run, so a mistyped link
 * (a space before the token, an extra escape) cannot leave the working token behind.
 */
export function redactAdInvitations(value: string): string {
  const decoded = fullyDecoded(value)
  if (!AD_INVITATION_HINT.test(decoded)) return value
  const redacted = decoded
    .replace(AD_INVITATION, '$1[redacted invitation]')
    .replace(TOKEN_SHAPED, '[redacted invitation]')
  return redacted === decoded ? value : redacted
}

function containsSensitiveAssignment(value: string): boolean {
  for (const match of value.matchAll(ASSIGNED_KEY)) {
    const normalizedKey = (match[1] ?? '')
      .replace(/([A-Z]+)([A-Z][a-z])/gu, '$1_$2')
      .replace(/([a-z0-9])([A-Z])/gu, '$1_$2')
      .replace(/-/gu, '_')
      .toLowerCase()
    const segments = normalizedKey.split('_').filter(Boolean)
    const compact = segments.join('')
    if (
      segments.some(segment => [
        'password', 'passwd', 'secret', 'token', 'session', 'sessionid', 'credential',
      ].includes(segment))
      || ['apikey', 'privatekey', 'accesskey', 'databaseurl'].some(
        suffix => compact.endsWith(suffix),
      )
    ) return true
  }
  return false
}

export function redactLogSecrets(value: string, logDrainSecret?: string): string {
  const normalized = ['REVENUECAT_SECRET_KEY', 'REVENUECAT_WEBHOOK_AUTH', 'REVENUECAT_WEBHOOK_SECRET', 'PLAY_CREDIT_CALLER_HASH_SECRET']
    .reduce((text, name) => process.env[name] ? text.split(process.env[name]!).join('[redacted Play secret]') : text, value.replace(/\0/gu, ''))
  if (SENSITIVE_HEADER.test(normalized) || containsSensitiveAssignment(normalized)) {
    return REDACTED_LOG_TEXT
  }
  const withoutDrainSecret = logDrainSecret
    ? normalized.split(logDrainSecret).join('[redacted log-drain secret]')
    : normalized
  return redactAdInvitations(withoutDrainSecret)
    .replace(CITY_CREDENTIAL, '[redacted city credential]')
    .replace(GIFT_CLAIM, '[redacted gift claim]')
    .replace(BEARER_CREDENTIAL, 'Bearer [redacted]')
    .replace(DATABASE_URL, '[redacted database URL]')
    .replace(CREDENTIAL_URL, '$1[redacted]@')
    .replace(COMMON_TOKEN, '[redacted token]')
}
