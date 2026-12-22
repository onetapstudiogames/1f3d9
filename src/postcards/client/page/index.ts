// The postcard page's program: the shared drawing parts, then these, in one scope.
import { postcardProgram } from '../index.ts'
import { POSTCARD_PAGE_PART_10_STATE } from './10-state.ts'
import { POSTCARD_PAGE_PART_11_FACES } from './11-faces.ts'
import { POSTCARD_PAGE_PART_12_SCENES } from './12-scenes.ts'
import { POSTCARD_PAGE_PART_13_STAT_CARDS } from './13-stat-cards.ts'
import { POSTCARD_PAGE_PART_14_MORE_CARDS } from './14-more-cards.ts'
import { POSTCARD_PAGE_PART_15_PICTURE } from './15-picture.ts'
import { POSTCARD_PAGE_PART_16_SHARING } from './16-sharing.ts'
import { POSTCARD_PAGE_PART_17_PICKER } from './17-picker.ts'
import { POSTCARD_PAGE_PART_18_LAST_CARDS } from './18-last-cards.ts'
import { POSTCARD_PAGE_PART_19_SHOW } from './19-show.ts'
import { POSTCARD_PAGE_PART_20_START } from './20-start.ts'

export const POSTCARD_PAGE_JS = postcardProgram([
  POSTCARD_PAGE_PART_10_STATE,
  POSTCARD_PAGE_PART_11_FACES,
  POSTCARD_PAGE_PART_12_SCENES,
  POSTCARD_PAGE_PART_13_STAT_CARDS,
  POSTCARD_PAGE_PART_14_MORE_CARDS,
  POSTCARD_PAGE_PART_15_PICTURE,
  POSTCARD_PAGE_PART_16_SHARING,
  POSTCARD_PAGE_PART_17_PICKER,
  POSTCARD_PAGE_PART_18_LAST_CARDS,
  POSTCARD_PAGE_PART_19_SHOW,
  POSTCARD_PAGE_PART_20_START,
])
