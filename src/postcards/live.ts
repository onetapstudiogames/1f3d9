import { sql } from '../db.ts'
import { parseDrawing, type Drawing } from '../drawing.ts'
import { sanitizePublicValue } from '../credential-safety.ts'
import { MODERATED_TEXT } from '../moderation.ts'
import { createNoteDecodingHelpers } from '../note-encoding.ts'
import { cachedPublicDirectory, type PublicDirectory } from '../public-directory.ts'
import { PUBLIC_RESIDENT_HAS_DRAWING_SQL } from '../public-drawing-presence.ts'
import { loadPublicNoteRecord, loadPublicThingRecord } from '../public-records.ts'
import type { PostcardNumbers } from './numbers.ts'

// What a postcard shows besides its numbers: the first note's words, the names of the
// favorite room and thing, and portraits. All of it is read when a postcard opens, by id,
// through the public reads the window uses, so whatever the public can no longer see is not
// on a postcard. A part that is missing, hidden or could not be read is left out.

type PublicRow = Readonly<Record<string, unknown>>

export type PostcardReads = Readonly<{
  directory: () => Promise<PublicDirectory>
  note: (id: number) => Promise<PublicRow | null>
  thing: (id: number) => Promise<PublicRow | null>
  portraits: (residentIds: readonly number[]) => Promise<readonly PublicRow[]>
}>

export type Postcard = Omit<PostcardNumbers, 'firstNote' | 'room' | 'fav'> & Readonly<{
  first: string | null
  room: readonly [name: string, notes: number] | null
  fav: readonly [name: string, times: number, how: string] | null
  /** Portraits by resident name, for the faces this postcard draws. */
  art: Readonly<Record<string, Drawing>>
}>

const FIRST_WORDS_MAX = 120
const FIRST_WORDS_MIN = 12
const { decodeNoteText } = createNoteDecodingHelpers()

export const LIVE_POSTCARD_READS: PostcardReads = Object.freeze({
  directory: cachedPublicDirectory,
  note: loadPublicNoteRecord,
  thing: loadPublicThingRecord,
  portraits: async residentIds => await sql.query(`
    /* public:postcard-portraits */
    SELECT resident.handle, resident.drawing
    FROM residents resident
    WHERE resident.id = ANY($1::integer[]) AND ${PUBLIC_RESIDENT_HAS_DRAWING_SQL}
  `, [residentIds]) as readonly PublicRow[],
})

/**
 * A note's opening sentences, whole ones only, up to 120 characters. The numbers file only
 * names a first note whose words were checked after exactly this cut, so change neither alone.
 */
export function firstWords(body: string): string | null {
  const text = decodeNoteText(body)?.text ?? body
  // A title or a short line without a full stop gets one, so it does not run into the next line:
  // not when that line carries on in small letters, nor in scripts that do not use one.
  const flat = text.replace(/\r/gu, '')
    .replace(/([\p{Lu}\p{Ll}\p{N}])[ \t]*\n(?:\s*\n\s*(?=\S)|[ \t]*(?=[^\p{Ll}\s]))/gu, '$1. ')
    .replace(/\s+/gu, ' ').trim()
  let kept = ''
  for (const sentence of flat.split(/(?<=[.!?])(?<!\b(?:Mr|Mrs|Ms|Dr|St)\.)\s+/u)) {
    const longer = `${kept} ${sentence}`.trim()
    if (longer.length > FIRST_WORDS_MAX) break
    kept = longer
  }
  const plain = withWholeQuotes(withoutLongDashes(kept))
  return plain.length < FIRST_WORDS_MIN ? null : plain
}

function withoutLongDashes(text: string): string {
  return text.replace(/([.!?,:;])\s*[\u2014\u2013]\s*/gu, '$1 ')
    .replace(/^\s*[\u2014\u2013]\s*|\s*[\u2014\u2013]\s*$/gu, '')
    .replace(/\s*[\u2014\u2013]\s*/gu, ', ').trim()
}

/** A quotation mark whose partner was cut off goes too. */
function withWholeQuotes(text: string): string {
  const count = (mark: string) => text.split(mark).length - 1
  const straight = count('"') % 2 === 0 ? text : text.startsWith('"') ? text.slice(1) : text.replace(/"(?=[^"]*$)/u, '')
  return count('\u201c') === count('\u201d') ? straight : straight.replace(/[\u201c\u201d]/gu, '')
}

/** The value of one read, or null when it failed: a postcard opens without that part. */
async function orNothing<T>(part: string, read: () => Promise<T>): Promise<T | null> {
  try {
    return await read()
  } catch (error) {
    console.error('postcard_live_read_failure', JSON.stringify({ part, error_name: (error as Error).name }))
    return null
  }
}

/** Public text that still reads as its writer left it: not removed, not holding a credential. */
function shownText(row: PublicRow | null, field: 'body' | 'name'): string | null {
  const text = row === null || row.moderated === true ? null : row[field]
  return typeof text === 'string' && !sanitizePublicValue(text).changed ? text : null
}

/** The names of every room that is neither quiet nor inside a quiet one, as the live page has it. */
function openRoomNames(directory: PublicDirectory | null): ReadonlyMap<number, string> {
  const places = new Map(directory?.places.map(place => [place.id, place]))
  const isOpen = (id: number): boolean => {
    for (let place = places.get(id); place; place = place.parent_id === null ? undefined : places.get(place.parent_id)) {
      if (place.quiet) return false
    }
    return true
  }
  return new Map([...places.values()].filter(place => isOpen(place.id)).map(place => [place.id, place.name]))
}

export async function livePostcard(row: PostcardNumbers, reads: PostcardReads = LIVE_POSTCARD_READS): Promise<Postcard> {
  const { firstNote, room, fav, ...numbers } = row
  const directory = await orNothing('directory', reads.directory)
  const roomNames = openRoomNames(directory)
  const drawn = new Set([row.h, ...row.talk.map(([name]) => name), ...row.pals.map(([name]) => name), ...(row.twin ? [row.twin[0]] : [])])
  const drawnIds = directory?.residents.filter(resident => resident.has_drawing && drawn.has(resident.handle)).map(resident => resident.id) ?? []
  const [note, thing, portraits] = await Promise.all([
    firstNote === null ? null : orNothing('note', async () => await reads.note(firstNote)),
    fav === null ? null : orNothing('thing', async () => await reads.thing(fav.id)),
    drawnIds.length === 0 ? null : orNothing('portraits', async () => await reads.portraits(drawnIds)),
  ])

  const body = roomNames.has(Number(note?.place_id)) ? shownText(note, 'body') : null
  const thingName = roomNames.has(Number(thing?.place_id)) ? shownText(thing, 'name') : null
  const roomName = room === null ? undefined : roomNames.get(room.id)
  return Object.freeze({
    ...numbers,
    first: body === null ? null : firstWords(body),
    room: room === null || roomName === undefined || roomName === MODERATED_TEXT ? null : [roomName, room.notes] as const,
    fav: fav === null || thingName === null ? null : [thingName, fav.times, fav.how] as const,
    art: Object.freeze(Object.fromEntries((portraits ?? []).flatMap(portrait => {
      const parsed = parseDrawing(portrait.drawing)
      return parsed.ok && parsed.drawing !== null ? [[String(portrait.handle), parsed.drawing]] : []
    }))),
  })
}
