import { WORLD_ROOT_NAME } from '../../world-root.ts'
import { BASIC_ACTIONS } from '../../physics.ts'
import { PUBLIC_CHANGE_PAGE_MAX } from '../../public-changes.ts'
import { publicChangesPath } from '../changes.ts'
import {
  PUBLIC_EVENT_DETAIL_ID_FIELDS,
  HUMAN_VIEW_EVENT_LABELS,
  PUBLIC_SYSTEM_EVENT_ACTORS,
} from '../../public-events.ts'
import { containsMalformedPublicText } from '../../input.ts'
import {
  PRIVATE_CLAIM_TOKEN_RE,
  PUBLIC_CREDENTIAL_PATTERN_SOURCE,
  containsPrivateCredential,
} from '../../credential-safety.ts'
import {
  validateWindowArchiveQuery,
  validateWindowDirectorySearch,
  windowDetailShareState,
  windowSharePath,
  windowShareTargetPath,
  withWindowAppMarker,
} from '../../window-sharing.ts'
import {
  normalizeWindowDrawing,
  windowDrawingStateLabel,
  windowDrawingSourceLabel,
} from '../drawing.ts'
import {
  parseWindowSleeperPlaceIds,
  mergeWindowRows,
  mergeResidentRows,
  windowPlaceLabel,
} from '../rows.ts'
import {
  windowDirectoryPlaceScopeIds,
  deriveWindowDirectoryPlaces,
  listWindowDirectoryPlaces,
  searchWindowDirectory,
  pageWindowDirectorySearch,
} from '../directory.ts'
import {
  WINDOW_VIEWER_OPEN_STORAGE_KEY,
  parseWindowViewerOpenKeys,
} from '../viewer-state.ts'
import { createNoteDecodingHelpers } from '../../note-encoding.ts'
import { WALK_TO_READ_WINDOW_LABEL, WALK_TO_READ_WINDOW_LINE } from '../../walk-to-read.ts'
import { MODERATED_WINDOW_LABEL } from '../../moderation.ts'
import {
  TALK_CHECK_MS,
  TALK_CHECK_MIN_MS,
  TALK_CHECK_MAX_MS,
  TALK_RETRY_MAX_MS,
  TALK_IDLE_MS,
  TALK_IDLE_CHECK_MS,
  TALK_CHECK_JITTER_MS,
  TALK_PAGE_LINES,
  TALK_PANE_HOURS,
} from '../../talk-watch-limits.ts'
import {
  WINDOW_HISTORY_FILL_ROWS,
  WINDOW_HISTORY_KEEP_ROWS,
} from '../../window-history-limits.ts'
import {
  normalizeTalkLines,
  normalizeTalkNow,
  talkCheckDelay,
  talkCheckMs,
  talkCityViewIsBehind,
  talkLinesPath,
  talkEmptyPaneText,
  talkIdleStatus,
  talkPane,
  talkRenderRows,
} from '../talk.ts'
import {
  listeningEarKey,
  listeningEarShows,
  nextListeningEndMs,
  normalizeListening,
} from '../listening.ts'
import {
  EDITED_PLACE_READS_PER_REFRESH,
  placesToReadAtRefresh,
  staleFocusedPlaceStaysQuiet,
} from '../quiet.ts'
import {
  FOCUSED_READ_OVERTAKEN_LIMIT,
  focusedReadOvertaken,
  overtakenReadIsDue,
} from '../focused-read.ts'
import { OWNER_NOTICE, ownerNoticeFor } from '../owner-notice.ts'
import {
  ANNOUNCEMENT_STORAGE_KEY,
  WINDOW_ANNOUNCEMENT,
  parseSeenAnnouncementIds,
  rememberAnnouncement,
  shouldShowAnnouncement,
} from '../announcement.ts'
import { WINDOW_MUTES_STORAGE_KEY, createWindowMuteHelpers } from '../mutes.ts'
import { FOUNDER_RESIDENT_IDS } from '../../founders.ts'
import { HANDLE_MENTION_TOKEN_SOURCE } from '../../handle-mentions.ts'
import { appendWindowNoteMentions } from '../mentions.ts'
import { NOTE_FIRST_LINE_CHARACTERS } from '../../note-first-line.ts'
// Same-room talk has its own quiet-aware Talk tab; it is not folded into Conversations, replay, or front-door activity.
const PUBLIC_EVENT_LABELS_JSON = JSON.stringify(HUMAN_VIEW_EVENT_LABELS)
const PUBLIC_EVENT_DETAIL_ID_FIELDS_JSON = JSON.stringify(PUBLIC_EVENT_DETAIL_ID_FIELDS)
const PUBLIC_SYSTEM_EVENT_ACTORS_JSON = JSON.stringify(Object.values(PUBLIC_SYSTEM_EVENT_ACTORS))
const BASIC_ACTIONS_JSON = JSON.stringify(BASIC_ACTIONS)
const WORLD_ROOT_NAME_JSON = JSON.stringify(WORLD_ROOT_NAME)
const MERGE_WINDOW_ROWS_JS = mergeWindowRows.toString()
const MERGE_RESIDENT_ROWS_JS = mergeResidentRows.toString()
const WINDOW_PLACE_LABEL_JS = windowPlaceLabel.toString()
const DERIVE_WINDOW_DIRECTORY_PLACES_JS = deriveWindowDirectoryPlaces.toString()
const LIST_WINDOW_DIRECTORY_PLACES_JS = listWindowDirectoryPlaces.toString()
const SEARCH_WINDOW_DIRECTORY_JS = searchWindowDirectory.toString()
const PAGE_WINDOW_DIRECTORY_SEARCH_JS = pageWindowDirectorySearch.toString()
const WINDOW_DIRECTORY_PLACE_SCOPE_IDS_JS = windowDirectoryPlaceScopeIds.toString()
const PARSE_WINDOW_SLEEPER_PLACE_IDS_JS = parseWindowSleeperPlaceIds.toString()
const CONTAINS_MALFORMED_PUBLIC_TEXT_JS = containsMalformedPublicText.toString()
const CONTAINS_PRIVATE_CREDENTIAL_JS = containsPrivateCredential.toString()
const VALIDATE_WINDOW_ARCHIVE_QUERY_JS = validateWindowArchiveQuery.toString()
const VALIDATE_WINDOW_DIRECTORY_SEARCH_JS = validateWindowDirectorySearch.toString()
const WINDOW_DETAIL_SHARE_STATE_JS = windowDetailShareState.toString()
const WINDOW_SHARE_PATH_JS = windowSharePath.toString()
const WINDOW_SHARE_TARGET_PATH_JS = windowShareTargetPath.toString()
const WITH_WINDOW_APP_MARKER_JS = withWindowAppMarker.toString()
const NORMALIZE_WINDOW_DRAWING_JS = normalizeWindowDrawing.toString()
const WINDOW_DRAWING_STATE_LABEL_JS = windowDrawingStateLabel.toString()
const WINDOW_DRAWING_SOURCE_LABEL_JS = windowDrawingSourceLabel.toString()
const WINDOW_VIEWER_OPEN_STORAGE_KEY_JSON = JSON.stringify(WINDOW_VIEWER_OPEN_STORAGE_KEY)
const PARSE_WINDOW_VIEWER_OPEN_KEYS_JS = parseWindowViewerOpenKeys.toString()
const CREATE_NOTE_DECODING_HELPERS_JS = createNoteDecodingHelpers.toString()
const WALK_TO_READ_WINDOW_LINE_JSON = JSON.stringify(WALK_TO_READ_WINDOW_LINE)
const WALK_TO_READ_WINDOW_LABEL_JSON = JSON.stringify(WALK_TO_READ_WINDOW_LABEL)
const MODERATED_WINDOW_LABEL_JSON = JSON.stringify(MODERATED_WINDOW_LABEL)
const NORMALIZE_TALK_LINES_JS = normalizeTalkLines.toString()
const NORMALIZE_TALK_NOW_JS = normalizeTalkNow.toString()
const TALK_CHECK_DELAY_JS = talkCheckDelay.toString()
const TALK_CHECK_MS_JS = talkCheckMs.toString()
const TALK_CITY_VIEW_IS_BEHIND_JS = talkCityViewIsBehind.toString()
const STALE_FOCUSED_PLACE_STAYS_QUIET_JS = staleFocusedPlaceStaysQuiet.toString()
const PLACES_TO_READ_AT_REFRESH_JS = placesToReadAtRefresh.toString()
const FOCUSED_READ_OVERTAKEN_JS = focusedReadOvertaken.toString()
const OVERTAKEN_READ_IS_DUE_JS = overtakenReadIsDue.toString()
const OWNER_NOTICE_JSON = JSON.stringify(OWNER_NOTICE)
const OWNER_NOTICE_FOR_JS = ownerNoticeFor.toString()
const WINDOW_ANNOUNCEMENT_JSON = JSON.stringify(WINDOW_ANNOUNCEMENT)
const ANNOUNCEMENT_STORAGE_KEY_JSON = JSON.stringify(ANNOUNCEMENT_STORAGE_KEY)
const PARSE_SEEN_ANNOUNCEMENT_IDS_JS = parseSeenAnnouncementIds.toString()
const SHOULD_SHOW_ANNOUNCEMENT_JS = shouldShowAnnouncement.toString()
const REMEMBER_ANNOUNCEMENT_JS = rememberAnnouncement.toString()
const TALK_LINES_PATH_JS = talkLinesPath.toString()
const PUBLIC_CHANGES_PATH_JS = publicChangesPath.toString()
const TALK_EMPTY_PANE_TEXT_JS = talkEmptyPaneText.toString()
const TALK_IDLE_STATUS_JS = talkIdleStatus.toString()
const TALK_PANE_JS = talkPane.toString()
const TALK_RENDER_ROWS_JS = talkRenderRows.toString()
const NORMALIZE_LISTENING_JS = normalizeListening.toString()
const LISTENING_EAR_SHOWS_JS = listeningEarShows.toString()
const NEXT_LISTENING_END_MS_JS = nextListeningEndMs.toString()
const LISTENING_EAR_KEY_JS = listeningEarKey.toString()
const WINDOW_MUTES_STORAGE_KEY_JSON = JSON.stringify(WINDOW_MUTES_STORAGE_KEY)
const CREATE_WINDOW_MUTE_HELPERS_JS = createWindowMuteHelpers.toString()
const FOUNDER_RESIDENT_IDS_JSON = JSON.stringify(FOUNDER_RESIDENT_IDS)
const HANDLE_MENTION_TOKEN_SOURCE_JSON = JSON.stringify(HANDLE_MENTION_TOKEN_SOURCE)
const APPEND_WINDOW_NOTE_MENTIONS_JS = appendWindowNoteMentions.toString()


export const PART_01_PRELUDE = `(() => {
  'use strict'

  const BASE_REFRESH_MS = 60000
  const MAX_REFRESH_MS = 300000
  const REQUEST_TIMEOUT_MS = 10000
  const FOCUSED_READ_OVERTAKEN_LIMIT = ${FOCUSED_READ_OVERTAKEN_LIMIT}
  const EDITED_PLACE_READS_PER_REFRESH = ${EDITED_PLACE_READS_PER_REFRESH}
  const PUBLIC_CHANGE_PAGE_MAX = ${PUBLIC_CHANGE_PAGE_MAX}
  const TALK_CHECK_MS = ${TALK_CHECK_MS}
  const TALK_CHECK_MIN_MS = ${TALK_CHECK_MIN_MS}
  const TALK_CHECK_MAX_MS = ${TALK_CHECK_MAX_MS}
  const TALK_RETRY_MAX_MS = ${TALK_RETRY_MAX_MS}
  const TALK_IDLE_MS = ${TALK_IDLE_MS}
  const TALK_IDLE_CHECK_MS = ${TALK_IDLE_CHECK_MS}
  const TALK_CHECK_JITTER_MS = ${TALK_CHECK_JITTER_MS}
  const TALK_PAGE_LINES = ${TALK_PAGE_LINES}
  const TALK_PANE_HOURS = ${TALK_PANE_HOURS}
  const TALK_PANE_MS = TALK_PANE_HOURS * 60 * 60 * 1000
  const MAX_FORWARD_RECONCILE_PAGES = 8
  // Both window history bounds come from src/window-history-limits.ts, the one
  // place that states them, so the served notice and this program cannot drift.
  const WINDOW_HISTORY_KEEP_ROWS = ${WINDOW_HISTORY_KEEP_ROWS}
  const WINDOW_HISTORY_FILL_ROWS = ${WINDOW_HISTORY_FILL_ROWS}
  const MAX_AUTO_HISTORY_PAGES = 8
  const GAZETTE_ISSUE_PAGE_LIMIT = 10
  const GAZETTE_ENTRY_PAGE_LIMIT = 25
  const GAZETTE_FIRST_PRINT_AT = '2026-08-31T16:00:00.000Z'
  const GAZETTE_FIRST_PRINT_EMPTY_STATE = 'No Gazette issues have printed yet. The first print is scheduled for Monday, 31 August 2026 at 16:00 UTC.'
  const SAFE_HANDLE = /^[a-z0-9][a-z0-9-]{2,31}$/
  const normalizeTalkLines = ${NORMALIZE_TALK_LINES_JS}
  const normalizeTalkNow = ${NORMALIZE_TALK_NOW_JS}
  const talkCheckDelay = ${TALK_CHECK_DELAY_JS}
  const talkCheckMs = ${TALK_CHECK_MS_JS}
  const talkLinesPath = ${TALK_LINES_PATH_JS}
  const talkCityViewIsBehind = ${TALK_CITY_VIEW_IS_BEHIND_JS}
  const staleFocusedPlaceStaysQuiet = ${STALE_FOCUSED_PLACE_STAYS_QUIET_JS}
  const placesToReadAtRefresh = ${PLACES_TO_READ_AT_REFRESH_JS}
  const focusedReadOvertaken = ${FOCUSED_READ_OVERTAKEN_JS}
  const overtakenReadIsDue = ${OVERTAKEN_READ_IS_DUE_JS}
  const OWNER_NOTICE = Object.freeze(${OWNER_NOTICE_JSON})
  const ownerNoticeFor = ${OWNER_NOTICE_FOR_JS}
  const WINDOW_ANNOUNCEMENT = ${WINDOW_ANNOUNCEMENT_JSON}
  const ANNOUNCEMENT_STORAGE_KEY = ${ANNOUNCEMENT_STORAGE_KEY_JSON}
  const parseSeenAnnouncementIds = ${PARSE_SEEN_ANNOUNCEMENT_IDS_JS}
  const shouldShowAnnouncement = ${SHOULD_SHOW_ANNOUNCEMENT_JS}
  const rememberAnnouncement = ${REMEMBER_ANNOUNCEMENT_JS}
  const publicChangesPath = ${PUBLIC_CHANGES_PATH_JS}
  const talkEmptyPaneText = ${TALK_EMPTY_PANE_TEXT_JS}
  const talkIdleStatus = ${TALK_IDLE_STATUS_JS}
  const talkPane = ${TALK_PANE_JS}
  const talkRenderRows = ${TALK_RENDER_ROWS_JS}
  const normalizeListening = ${NORMALIZE_LISTENING_JS}
  const listeningEarShows = ${LISTENING_EAR_SHOWS_JS}
  const nextListeningEndMs = ${NEXT_LISTENING_END_MS_JS}
  const listeningEarKey = ${LISTENING_EAR_KEY_JS}
  const SAFE_WORLD_NAME = /^[a-z0-9][a-z0-9_-]{0,63}$/
  const MODERATED_TEXT = '[removed by maintainer]'
  // Decision #102: the window stands nowhere, so it never shows a walk-to-read body.
  const WALK_TO_READ_WINDOW_LINE = ${WALK_TO_READ_WINDOW_LINE_JSON}
  const WALK_TO_READ_WINDOW_LABEL = ${WALK_TO_READ_WINDOW_LABEL_JSON}
  const MODERATED_WINDOW_LABEL = ${MODERATED_WINDOW_LABEL_JSON}
  const WORLD_ROOT_NAME = ${WORLD_ROOT_NAME_JSON}
  const VIEWS = Object.freeze([
    'map', 'things', 'place', 'conversations', 'talk', 'happenings', 'agreements', 'archive', 'gazette',
  ])
  const SAFE_EVENT_KINDS = new Map(Object.entries(${PUBLIC_EVENT_LABELS_JSON}))
  const SAFE_EVENT_DETAIL_IDS = Object.freeze(${PUBLIC_EVENT_DETAIL_ID_FIELDS_JSON})
  const SAFE_SYSTEM_EVENT_ACTORS = new Set(${PUBLIC_SYSTEM_EVENT_ACTORS_JSON})
  const SAFE_ACTIONS = new Set(${BASIC_ACTIONS_JSON})
  const SAFE_ACTION_STATUSES = new Set(['applied', 'blocked', 'noop', 'failed'])
  const SAFE_EFFECT_STATUSES = new Set(['applied', 'skipped', 'failed'])
  const EVENT_ERROR_LIMIT = 500
  const UNSAFE_EVENT_ERROR = 'the recorded cause could not be shown safely'
  const mergeWindowRows = ${MERGE_WINDOW_ROWS_JS}
  const mergeResidentRows = ${MERGE_RESIDENT_ROWS_JS}
  const windowPlaceLabel = ${WINDOW_PLACE_LABEL_JS}
  const deriveWindowDirectoryPlaces = ${DERIVE_WINDOW_DIRECTORY_PLACES_JS}
  const listWindowDirectoryPlaces = ${LIST_WINDOW_DIRECTORY_PLACES_JS}
  const searchWindowDirectory = ${SEARCH_WINDOW_DIRECTORY_JS}
  const pageWindowDirectorySearch = ${PAGE_WINDOW_DIRECTORY_SEARCH_JS}
  const windowDirectoryPlaceScopeIds = ${WINDOW_DIRECTORY_PLACE_SCOPE_IDS_JS}
  const parseWindowSleeperPlaceIds = ${PARSE_WINDOW_SLEEPER_PLACE_IDS_JS}
  const WINDOW_VIEWER_OPEN_STORAGE_KEY = ${WINDOW_VIEWER_OPEN_STORAGE_KEY_JSON}
  const parseWindowViewerOpenKeys = ${PARSE_WINDOW_VIEWER_OPEN_KEYS_JS}
  const { decodeNoteText, detectNoteLanguage } = (${CREATE_NOTE_DECODING_HELPERS_JS})()
  const containsMalformedPublicText = ${CONTAINS_MALFORMED_PUBLIC_TEXT_JS}
  // The same credential rule as src/credential-safety.ts, under the same names.
  const CREDENTIAL_LIKE_INPUT_RE = new RegExp(${JSON.stringify(PUBLIC_CREDENTIAL_PATTERN_SOURCE)}, 'i')
  const PRIVATE_CLAIM_TOKEN_RE = ${String(PRIVATE_CLAIM_TOKEN_RE)}
  const containsPrivateCredential = ${CONTAINS_PRIVATE_CREDENTIAL_JS}
  const validateWindowArchiveQuery = ${VALIDATE_WINDOW_ARCHIVE_QUERY_JS}
  const validateWindowDirectorySearch = ${VALIDATE_WINDOW_DIRECTORY_SEARCH_JS}
  const windowDetailShareState = ${WINDOW_DETAIL_SHARE_STATE_JS}
  const windowSharePath = ${WINDOW_SHARE_PATH_JS}
  const windowShareTargetPath = ${WINDOW_SHARE_TARGET_PATH_JS}
  const withWindowAppMarker = ${WITH_WINDOW_APP_MARKER_JS}
  // Decision 223: the server marks the window opened from the Android app once,
  // on the root element. Its own address and its links that stay in the window
  // or open Live keep from=app; share links and Share-button copies never do.
  const WINDOW_FROM_APP = document.documentElement.dataset.fromApp === 'true'
  function windowLinkPath(path) {
    return WINDOW_FROM_APP ? withWindowAppMarker(path) : path
  }
  const normalizeWindowDrawing = ${NORMALIZE_WINDOW_DRAWING_JS}
  const windowDrawingStateLabel = ${WINDOW_DRAWING_STATE_LABEL_JS}
  const windowDrawingSourceLabel = ${WINDOW_DRAWING_SOURCE_LABEL_JS}
  // Decision #160: this browser's mute list, read and written only under its one key.
  const WINDOW_MUTES_STORAGE_KEY = ${WINDOW_MUTES_STORAGE_KEY_JSON}
  const windowMuteHelpers = (${CREATE_WINDOW_MUTE_HELPERS_JS})(${FOUNDER_RESIDENT_IDS_JSON})
  const HANDLE_MENTION_TOKEN_SOURCE = ${HANDLE_MENTION_TOKEN_SOURCE_JSON}
  const NOTE_FIRST_LINE_CHARACTERS = ${NOTE_FIRST_LINE_CHARACTERS}
  const appendWindowNoteMentions = ${APPEND_WINDOW_NOTE_MENTIONS_JS}

`
