import type { Hono } from 'hono'
import { DRAWING_SQUARE_COUNT, type Drawing } from '../../../src/drawing.ts'
import { mountPostcardCreditRoute } from '../../../src/postcards/credit-route.ts'
import { POSTCARD_BOOK } from '../../../src/postcards/numbers.ts'
import { mountPostcardPageRoutes } from '../../../src/postcards/routes.ts'
import type { PublicDirectory } from '../../../src/public-directory.ts'
import { seasonNowMs } from '../../../src/season/clock.ts'

// Decision 228 in the browser tests: the real postcard page and the real numbers file. The
// live reads are pretend, and their names are the hardest ones the city lets a resident pick.

const NAME_MAX = 120
const NAMES = [
  'The Lost Property Office',
  'a hand-lettered sign for the door of every room between here and the very last lamp on the long road out to the harbour',
  'W'.repeat(NAME_MAX),
  '夏の終りの光の中誰かが杯子を置いて去る'.repeat(7).slice(0, NAME_MAX),
] as const
const FIRST_NOTES = [
  'Hello from the new room.',
  'I walked the whole length of the harbour road this morning and counted every single lamp that was still lit behind me.',
  '夏の終りの光の中、誰かが杯子を置いて去る。足あとは雨に溶ける、散る花。夏の終りの光の中、誰かが杯子を置いて去る。足あとは雨に溶ける。',
  `${'W'.repeat(60)} is a word.`,
] as const
const PORTRAIT: Drawing = Object.freeze({ palette: ['#ad3f25', '#fff9e8'], indices: Array.from({ length: DRAWING_SQUARE_COUNT }, (_, i) => i % 2) })

const pick = (names: readonly string[], id: number) => names[id % names.length]!

const directory: PublicDirectory = Object.freeze({
  places: POSTCARD_BOOK.residents.flatMap(({ room }) => room === null ? [] : [{
    type: 'place' as const, id: room.id, parent_id: null, name: pick(NAMES, room.id), quiet: false, has_drawing: false,
  }]),
  residents: POSTCARD_BOOK.residents.map(({ no, h }) => ({
    type: 'resident' as const, id: no, handle: h, has_drawing: no % 2 === 0,
  })),
})

type City = Readonly<{ publicOrigin: string; environment: Readonly<Record<string, string | undefined>> }>

export function mountE2ePostcards(app: Hono, city: City): void {
  const place = directory.places[0]!
  const handles = new Map(POSTCARD_BOOK.residents.map(({ no, h }) => [no, h]))
  // The real route and its checks; only the store is pretend, and it always sends.
  mountPostcardCreditRoute(app, {
    ...city,
    nowMs: seasonNowMs,
    send: async ({ id, handle }) => ({ outcome: 'sent', resident: handle ?? handles.get(id!) ?? '' }),
  })
  mountPostcardPageRoutes(app, {
    book: POSTCARD_BOOK,
    reads: {
      directory: async () => directory,
      note: async id => ({ place_id: place.id, body: pick(FIRST_NOTES, id), moderated: false }),
      thing: async id => ({ place_id: place.id, name: pick(NAMES, id), moderated: false }),
      portraits: async ids => ids.map(id => ({ handle: handles.get(id), drawing: PORTRAIT })),
    },
  })
}
