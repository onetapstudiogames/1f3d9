import { readFileSync } from 'node:fs'
import { containsPrivateCredential } from '../credential-safety.ts'
import { POSTCARD_EDITION } from './edition.ts'

// The yearly postcard's numbers, counted once and kept in src/postcards/<year>.json.
// Read here and nowhere else: a browser is only ever sent the names, or one resident.

type Count = readonly [name: string, notes: number]

export type PostcardLines = Readonly<Record<
  'words' | 'days' | 'age' | 'doors' | 'fan' | 'twin' | 'room' | 'made' | 'foot', string | null
>>

/** One resident's row in the numbers file. Notes, rooms and things are ids; their words are read live. */
export type PostcardNumbers = Readonly<{
  h: string
  no: number
  joined: string
  firstNote: number | null
  days: number
  streak: number
  hours: number
  cal: string
  acts: number
  moves: number
  words: number
  top: readonly Count[]
  age: number | null
  talk: readonly (readonly [name: string, notes: number, byMonth: readonly number[]])[]
  pals: readonly Count[]
  fan: Count | null
  twin: readonly [name: string, words: readonly string[]] | null
  room: Readonly<{ id: number; notes: number }> | null
  rooms: number
  made: number
  fav: Readonly<{ id: number; times: number; how: 'used' | 'worked on' }> | null
  line: PostcardLines
  type: readonly [type: string, why: string, howRare: string]
}>

export type PostcardBook = Readonly<{
  /** Every resident with a postcard, in name order. */
  residents: readonly PostcardNumbers[]
  /** A name or a number, any capitals, with or without # or @ in front. */
  find: (typed: string) => PostcardNumbers | null
}>

export function postcardBook(rows: readonly PostcardNumbers[]): PostcardBook {
  const byName = new Map(rows.map(row => [row.h, row]))
  const byNumber = new Map(rows.map(row => [String(row.no), row]))
  return Object.freeze({
    residents: Object.freeze([...rows].sort((a, b) => (a.h < b.h ? -1 : 1))),
    find: typed => {
      const plain = typed.trim().toLowerCase()
      const name = plain.replace(/^[#@]/u, '')
      // As everywhere in the city, @ in front of an all-number name means the name.
      return (plain.startsWith('@') ? undefined : byNumber.get(name)) ?? byName.get(name) ?? null
    },
  })
}

export const POSTCARD_BOOK = postcardBook(JSON.parse(
  readFileSync(new URL(`./${POSTCARD_EDITION.year}.json`, import.meta.url), 'utf8'),
) as PostcardNumbers[])

/** The answer for a name or number with no postcard, before and after what was typed. It never says why. */
export const POSTCARD_MISSING = Object.freeze(['No postcard for ', ' this year. Try another name.'] as const)
export const POSTCARD_TYPED_MAX = 40

export function postcardMissing(typed: string): string {
  const clean = typed.replace(/[\p{C}\p{Zl}\p{Zp}]/gu, '').trim()
  // An address can carry anything, so only a short, harmless piece of it is repeated.
  const shown = clean === '' || containsPrivateCredential(clean) ? 'that name' : [...clean].slice(0, POSTCARD_TYPED_MAX).join('')
  return POSTCARD_MISSING.join(shown)
}
