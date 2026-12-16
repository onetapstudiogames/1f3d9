import { createHash, randomBytes } from 'node:crypto'

// Decision 224: an ad invitation link is its own secret. Everything about its token lives here,
// so the logs and the request check use the same length the token is made with.
const AD_INVITATION_TOKEN_BYTES = 32

/** A new invitation token: 32 random bytes in base64url. */
export function newAdInvitationToken(): string {
  return randomBytes(AD_INVITATION_TOKEN_BYTES).toString('base64url')
}

/** The exact length of every token newAdInvitationToken makes (43). */
export const AD_INVITATION_TOKEN_LENGTH = Buffer.alloc(AD_INVITATION_TOKEN_BYTES).toString('base64url').length

/** Only this hash of a token is ever kept. */
export function adInvitationTokenHash(token: string): string {
  return createHash('sha256').update(token, 'utf8').digest('hex')
}

const TOKEN_CHARACTER_RUN = new RegExp(`[A-Za-z0-9_-]{${AD_INVITATION_TOKEN_LENGTH},}`, 'gu')
const PERCENT_ESCAPES = /(?:%[0-9A-Fa-f]{2})+/gu
const ASCII_ESCAPE = /%([0-7][0-9A-Fa-f])/gu
const MAX_ESCAPE_LAYERS = 5

/** Undoes one layer of percent escapes; a run that is not whole UTF-8 still has its ASCII escapes undone. */
function percentDecoded(value: string): string {
  return value.replace(PERCENT_ESCAPES, run => {
    try {
      return decodeURIComponent(run)
    } catch {
      return run.replace(ASCII_ESCAPE, (_, hex: string) => String.fromCharCode(Number.parseInt(hex, 16)))
    }
  })
}

/** The text with up to five layers of percent escapes undone. */
export function percentDecodedLayers(value: string): string {
  let current = value
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const next = percentDecoded(current)
    if (next === current) break
    current = next
  }
  return current
}

/** Every run of 43 or more letters, digits, "-" and "_": the only places a token can be. */
export function tokenLengthRuns(value: string): readonly string[] {
  return value.match(TOKEN_CHARACTER_RUN) ?? []
}

/**
 * After undoing up to five layers of percent escapes, every run that could hold a token is
 * replaced, with no keyword needed. Text with no such run is returned exactly as it came.
 */
export function redactInvitationLengthRuns(value: string): string {
  const decoded = percentDecodedLayers(value)
  const redacted = decoded.replace(TOKEN_CHARACTER_RUN, '[redacted invitation]')
  return redacted === decoded ? value : redacted
}

/**
 * The hash of every 43-character window of every run in the texts, plain and with up to five
 * layers of percent escapes undone, so any token they hold can be looked up by its hash.
 */
export function tokenWindowHashes(texts: readonly string[]): readonly string[] {
  const hashes = new Set<string>()
  for (const text of texts) {
    for (const form of new Set([text, percentDecodedLayers(text)])) {
      for (const run of tokenLengthRuns(form)) {
        for (let start = 0; start + AD_INVITATION_TOKEN_LENGTH <= run.length; start += 1) {
          hashes.add(adInvitationTokenHash(run.slice(start, start + AD_INVITATION_TOKEN_LENGTH)))
        }
      }
    }
  }
  return Object.freeze([...hashes])
}
