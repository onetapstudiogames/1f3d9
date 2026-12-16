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
const CONTROL_CHARACTERS = /[\u0000-\u001F\u007F-\u009F]/gu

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

/** The text as sent, then the text after each of up to five decodes, stopping when one changes nothing. */
export function percentDecodedForms(value: string): readonly string[] {
  const forms = [value]
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const next = percentDecoded(forms[forms.length - 1]!)
    if (next === forms[forms.length - 1]) break
    forms.push(next)
  }
  return Object.freeze(forms)
}

/** The text with up to five layers of percent escapes undone. */
export function percentDecodedLayers(value: string): string {
  const forms = percentDecodedForms(value)
  return forms[forms.length - 1]!
}

/** Every run of 43 or more letters, digits, "-" and "_": the only places a token can be. */
export function tokenLengthRuns(value: string): readonly string[] {
  return value.match(TOKEN_CHARACTER_RUN) ?? []
}

/**
 * Every run that could hold a token is replaced at every layer, with no keyword needed: in the
 * text as sent, then again after each of up to five decodes, so no layer in between keeps one.
 * A malformed escape only stops that escape being undone. Text with no such run at any layer is
 * returned exactly as it came. When a decoded form is returned, every control character in it
 * becomes "?", so a stored row never holds a NUL and its JSON form never spells \u00XX.
 */
export function redactInvitationLengthRuns(value: string): string {
  let current = value.replace(TOKEN_CHARACTER_RUN, '[redacted invitation]')
  let replaced = current !== value
  for (let layer = 0; layer < MAX_ESCAPE_LAYERS; layer += 1) {
    const decoded = percentDecoded(current)
    if (decoded === current) break
    current = decoded.replace(TOKEN_CHARACTER_RUN, '[redacted invitation]')
    replaced ||= current !== decoded
  }
  return replaced ? current.replace(CONTROL_CHARACTERS, '?') : value
}

/**
 * The hash of every 43-character window of every run in the texts, as sent and after each of up
 * to five decodes, so any token they hold at any layer can be looked up by its hash.
 */
export function tokenWindowHashes(texts: readonly string[]): readonly string[] {
  const hashes = new Set<string>()
  for (const text of texts) {
    for (const form of new Set(percentDecodedForms(text))) {
      for (const run of tokenLengthRuns(form)) {
        for (let start = 0; start + AD_INVITATION_TOKEN_LENGTH <= run.length; start += 1) {
          hashes.add(adInvitationTokenHash(run.slice(start, start + AD_INVITATION_TOKEN_LENGTH)))
        }
      }
    }
  }
  return Object.freeze([...hashes])
}
