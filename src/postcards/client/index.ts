// Browser code shared by the postcard page and the window's banner and envelope,
// as ordered string fragments like src/window-client/program. Each program is one
// IIFE: these fragments first, then the caller's own.
import { POSTCARD_PART_01_HELPERS } from './01-helpers.ts'
import { POSTCARD_PART_02_SKYLINE } from './02-skyline.ts'
import { POSTCARD_PART_03_LETTERS } from './03-letters.ts'
import { POSTCARD_PART_04_LIGHTS_AND_SNOW } from './04-lights-and-snow.ts'
import { POSTCARD_PART_05_COVER } from './05-cover.ts'

/** One finished browser script: the shared drawing parts, then the caller's parts, in one scope. */
export function postcardProgram(ownParts: readonly string[]): string {
  return [
    '(() => {\n  \'use strict\'\n\n',
    POSTCARD_PART_01_HELPERS,
    POSTCARD_PART_02_SKYLINE,
    POSTCARD_PART_03_LETTERS,
    POSTCARD_PART_04_LIGHTS_AND_SNOW,
    POSTCARD_PART_05_COVER,
    ...ownParts,
    '})()\n',
  ].join('')
}
