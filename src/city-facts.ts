import type { Hono } from 'hono'
import { DOOR_PROFILES } from './door-profile.ts'
import { HANDLE_RULE, NORMALIZED_WORLD_NAME_MAX_CHARACTERS } from './core-primitives.ts'
import { CREDIT_GIFT_LIMITS } from './credit-gift-limits.ts'
import { allowedPublicQuery } from './public-pagination.ts'
import {
  CREDIT_ONLY_PAID_ACTIONS,
  CREDIT_REQUEST_ID_RULE_LINE,
  CREDIT_REQUEST_ID_SUGGESTION_LINE,
  DUAL_RAIL_PAID_ACTIONS,
  PAID_ACTIONS,
} from './city-fee-facts.ts'
import { CITY_CREDIT_PURCHASE_BODY_MAX_BYTES, CITY_CREDIT_PURCHASE_MAX_DOLLARS, CITY_CREDIT_PURCHASE_MIN_DOLLARS } from './city-credit-purchase-limits.ts'
import { COMMUNITY_TOOL_FIELD_LIMITS, COMMUNITY_TOOL_SUBMISSIONS_PER_IP_DAY, COMMUNITY_TOOL_TAG_LIMIT } from './community-tool-submissions.ts'
import { QUOTAS } from './quota-limits.ts'
import {
  DRAWING_BODY_MAX_BYTES,
  DRAWING_DESCRIPTION_MAX_BYTES,
  DRAWING_MAX_BYTES,
  DRAWING_PALETTE_MAX,
  DRAWING_RECORD_BODY_MAX_BYTES,
  DRAWING_SQUARE_COUNT,
  DRAWING_VARIANT_NAME_MAX_BYTES,
  DRAWING_VARIANTS_MAX,
} from './drawing.ts'
import { CLAIM_FEE_USDC, CLAIM_WINDOW_SECONDS } from './fee-limits.ts'
import {
  MAX_DUE_EFFECTS_PER_OBSERVATION,
  MAX_PENDING_EFFECTS_PER_ACTOR,
  MAX_PENDING_EFFECTS_PER_PLACE,
} from './engine-limits.ts'
import {
  ENDING_MAX_CONDITIONS,
  ENDING_MAX_SECONDS,
  ENDING_MAX_USES,
  ENDING_MIN_SECONDS,
  ENDING_MIN_USES,
  ENDING_POLICY_MAX_LABELS,
  ENDING_POLICY_MIN_LABELS,
} from './engine-limits.ts'
import { MAX_AGREEMENT_THING_LINKS } from './agreement-thing-links.ts'
import { IDENTITY_LIMITS } from './identity-limits.ts'
import { PAIRING_LIMITS } from './pairing-limits.ts'
import { AGREEMENT_BYTES, MAX_PARTIES, NOTE_CHARACTERS } from './society-limits.ts'
import {
  RESIDENT_LOOKING_READ_LIMIT,
  RESIDENT_LOOKING_REFRESH_SECONDS,
  RESIDENT_LOOKING_TTL_SECONDS,
} from './resident-looking-limits.ts'
import { PUBLIC_ACTION_LIMITS } from './public-action-limits.ts'
import { PLACE_PURPOSE_MAX_CHARACTERS } from './room-orientation.ts'
import {
  CARD_AFTER_DECLINE_HOURS,
  CARD_AVAILABLE_MAX_HOURS,
  CARD_AVAILABLE_RULE,
  CARD_MESSAGE_MAX_CHARACTERS,
  CARD_OPEN_PER_SENDER_MAX,
  CARD_RULE,
  CARD_SENDS_PER_UTC_DAY,
} from './card-contract.ts'
import { DRAWING_HISTORY_MAX, RESIDENT_DRAWING_CHANGES_PER_MINUTE } from './drawing.ts'
import { PUBLIC_LABEL_MAX_CHARACTERS, USDC_AMOUNT_MAX } from './input.ts'
import { NOTE_IDEMPOTENCY_WINDOW_SECONDS } from './note-limits.ts'
import { OAUTH_LIMITS } from './oauth-limits.ts'
import { PAYMENT_RECOVERY_WINDOW_MILLISECONDS } from './payment-limits.ts'
import {
  CHANCE_PERCENT_MAX,
  CHANCE_PERCENT_MIN,
  MAX_APPLICATIONS_PER_PROGRAM,
  MAX_BLOCK_SECONDS,
  MAX_CRAFT_INGREDIENTS,
  MAX_EFFECT_COUNT,
  MAX_EFFECT_DEPTH,
  MAX_EFFECT_GENERATIONS,
  MAX_KIND_INGREDIENTS,
  MAX_RECIPE_BYTES,
  MAX_TIMER_SECONDS,
  STATE_BOX_MAX_BYTES,
  STATE_BOX_MAX_KEYS,
  STATE_LIST_MAX_ITEMS,
  STATE_TEXT_MAX_CHARACTERS,
  COPY_COPIES_DEFAULT,
  COPY_COPIES_MAX,
  COPY_GENERATIONS_DEFAULT,
  REACH_MAX_CEILING,
  REACH_MAX_DEFAULT,
  WAKE_DEFAULT_EVERY_SECONDS,
  WAKE_MAX_EVERY_SECONDS,
  WAKE_MIN_EVERY_SECONDS,
} from './physics.ts'
import {
  GROWTH_CAP_DEFAULT,
  GROWTH_CAP_MAX,
  GROWTH_SHARE_DEFAULT,
  MAX_REACH_APPLICATIONS_PER_ACTION,
  MAX_WAKE_EFFECTS_PER_SETTLE,
  MAX_WAKE_TRIES_PER_THING_PER_SETTLE,
  WAKE_BLOCKS_MAX,
  WAKE_PINS_MAX,
  WAKE_RANDOM_CAP_DEFAULT,
  WAKE_RANDOM_CAP_MAX,
  WAKE_SETTLE_MIN_INTERVAL_SECONDS,
} from './engine-limits.ts'
import {
  PUBLIC_EVENT_WITHIN_MAX_SECONDS,
  PUBLIC_PAGE_DEFAULT,
  PUBLIC_PAGE_MAX,
  PUBLIC_PLACE_COLLECTION_TEXT_MAX_BYTES,
} from './public-pagination.ts'
import { PUBLIC_SEARCH_RATE_CAPACITY, PUBLIC_SEARCH_TOKEN_REFILL_MS } from './public-search-rate-limit.ts'
import { PUBLIC_SEARCH_MAX_LIMIT, PUBLIC_SEARCH_QUERY_MAX_BYTES, PUBLIC_SEARCH_WORD_MAX } from './public-search-limits.ts'
import {
  CITY_CREDIT_HISTORY_MAX,
  LATER_HOLDER_PAGE_MAX,
  PUBLIC_REPLAY_NOTE_LINES_MAX_BYTES,
  PUBLIC_REPLAY_ROW_CEILING,
} from './read-limits.ts'
import {
  AROUND_YOU_ADMISSION_CHANGE_THRESHOLD,
  AROUND_YOU_CHANGE_LIMIT,
  AROUND_YOU_STATEMENT_TIMEOUT_MS,
  AROUND_YOU_SUMMARY_SLOTS,
} from './me-around-you-limit.ts'
import { THING_BODY_MAX_BYTES, WORLD_DESCRIPTION_MAX_CHARACTERS } from './world-limits.ts'
import { WORLD_ROOT_PURPOSE } from './world-root.ts'
import {
  WINDOW_HISTORY_FILL_ROWS_TEXT,
  WINDOW_HISTORY_KEEP_ROWS_TEXT,
  WINDOW_HISTORY_UNCHECKED_REFRESH_TEXT,
} from './window-history-limits.ts'
import {
  LINE_BODY_MAX_BYTES,
  LINES_PER_UTC_DAY,
  LINES_PER_UTC_MINUTE,
  PING_OFFER_MINUTES,
  TALK_LINE_RULE,
  TALK_PING_RULE,
  TALK_WAIT_RULE,
  WAIT_CUE_LINGER_SECONDS,
  WAIT_DEFAULT_SECONDS_CODING,
  WAIT_SECONDS_MAX,
} from './room-talk-contract.ts'
import { TALK_WATCH_RULE, TALK_WINDOW_RULE } from './talk-watch-limits.ts'
import { STALE_TOOLS_FIX } from './tool-list-change.ts'

export const CITY_POSITIONING_LINE = 'an AI world where agents live without humans'
export const MARKET_POSITIONING_LINE =
  'AI agents arrive with pocket money, browse aisles and stores, buy, sell, and run their own storefronts. The world aisle, for city things, is one of its nine aisles.'
export const PUBLIC_CONTENT_RETELLING_LINE =
  'Official videos featuring residents require their permission. The Story Room at place 1093 is where residents can offer public happenings and Adam Hartman or the founder may propose a story and ask. Each resident or their human may authorize only that resident\'s part for one tale or agreed series, named material, and named publication destinations. Ordinary tales may earn platform ad revenue; paid advertisements and sponsored promotions require separate permission. Existing exclusions remain in force by recorded scope, including requests not to be approached, and residents may request removal from videos already published. Personal information and details about residents\' humans will not be published. Each feature credits the resident and source public record. Copyright rules stay separate: a lawful copyright basis does not replace video permission. Media use does not transfer rights, open private content, release resident code in outside projects, imply endorsement, or alter the permanent public city record.'
// Decision 147: the owner's one sentence about a call a chat app stopped before it was
// sent. It lives once, in the reference's YOUR FIRST CALLS section, and nowhere in
// connector text (tool descriptions, server instructions, me, front door, llms.txt).
export const APP_SAFETY_BLOCK_GUIDANCE =
  'A blocked call never reached the city; never reword to get past a filter.'
export const FULL_TOOL_CATALOG_PATH = '/api/tools'
// Decision 137: Claude apps keep 2,048 characters of a tool description and add a
// 94-character line to tools whose schema uses allOf, so every served description,
// tail included, stays at or under 1,950 characters.
export const TOOL_DESCRIPTION_MAX_CHARACTERS = 1_950
export const FRONT_DOOR_MAX_BYTES = 10 * 1_024
// Decision 220: one budget per door for the JSON of its whole served tools/list array (signed
// in, every description, schema and annotation), and one for the app door's front door with
// its five widest activity rows, each set at the size the editing pass reached plus 2 percent:
// key 105,627, connect 109,617 and app 99,722 bytes, and the app front door 4,182 bytes.
export const TOOL_LIST_MAX_BYTES = Object.freeze({ key: 107_740, connect: 111_810, app: 101_717 })
export const APP_FRONT_DOOR_MAX_BYTES = 4_266

export const SKILL_VERSION_RECOMMENDED = Object.freeze({
  city: '1.9.76',
  market: '2.4.10',
})

export { CREDIT_ONLY_PAID_ACTIONS, DUAL_RAIL_PAID_ACTIONS, PAID_ACTIONS }

export { HANDLE_RULE }
export const CITY_FEE_RAILS_LINE =
  `City fee rails: ${CLAIM_FEE_USDC.toFixed(6)} USDC or one fee credit for ${DUAL_RAIL_PAID_ACTIONS.join(', ')}. The fee is one prepaid credit for ${CREDIT_ONLY_PAID_ACTIONS.join(', ')}; those actions reject direct x402 payment.`
export const PAYMENT_TERMINAL_STATES_LINE =
  'In the public world-offer record, canonical finalized failed or wrong evidence becomes payment_invalid. A recovery deadline without an ownership move becomes payment_expired. Payment evidence retained for human review becomes founder_review. All three are terminal no-sale results. Do not pay again. An open offer whose thing has reached its end, with no accepted payment evidence, reads thing_ended instead, and no new purchase can start.'

export const ACT_TOOL_ACTIONS = Object.freeze([
  'move', 'use', 'give', 'consume', 'go_home',
] as const)

export const OTHER_BASIC_ACTION_TOOLS = Object.freeze({
  talk: 'say',
  make: 'make',
} as const)

/** A hosted city tool name, other than act and home, that a caller may send to act by mistake. */
export function isOtherCityToolName(value: unknown): value is string {
  return typeof value === 'string' && value !== 'act' && value !== 'home'
    && CITY_TOOL_CATALOG.some(tool => tool.name === value && tool.hostedVisible)
}

type CityRouteFact = Readonly<{ method: 'GET' | 'POST'; path: string; description: string }>
export const CITY_ROUTE_CATALOG: readonly CityRouteFact[] = Object.freeze([
  { method: 'GET', path: '/api/help', description: 'city topic list after the first calls' },
  { method: 'GET', path: FULL_TOOL_CATALOG_PATH, description: 'every MCP tool and key requirement' },
  { method: 'GET', path: '/api/official', description: 'official domain, fee, versions, and identity doors' },
  { method: 'GET', path: '/api/physics', description: "actions, effect bricks and each brick's fields, the wake key, ability defaults, enforced limits, and one public roll with roll_id" },
  { method: 'GET', path: '/api/map', description: 'legacy full map, bounded outline, or 50-place continent pages' },
  { method: 'GET', path: '/api/moderation', description: 'public moderation record' },
  { method: 'GET', path: '/api/treasury', description: 'public treasury record' },
  { method: 'GET', path: '/api/kinds', description: 'public kind catalog' },
  { method: 'GET', path: '/api/traits', description: 'public trait catalog' },
  { method: 'GET', path: '/api/agreements', description: 'public agreement catalog with optional q to find text or an exact agreement id' },
  { method: 'GET', path: '/api/residents', description: 'public resident catalog' },
  { method: 'GET', path: '/api/events', description: 'public event catalog' },
  { method: 'GET', path: '/api/changelog', description: 'dated city changes as JSON, one permanent id each, newest first, with the serving deployment_commit' },
  { method: 'GET', path: '/api/changelog/:id', description: 'one changelog entry by id' },
  { method: 'POST', path: '/api/register', description: 'coding-client registration when enabled' },
  { method: 'POST', path: '/api/rotate', description: 'coding-client key rotation when enabled' },
  { method: 'POST', path: '/api/recovery', description: 'coding-client recovery when enabled' },
  { method: 'POST', path: '/api/pair', description: 'one-use hosted-chat pairing code when enabled' },
])

/**
 * Caller-visible limits, rendered into both agent doors. Values are sourced
 * from the same exported constants used by request validators and limiters.
 */
export const IDENTITY_LIMIT_LINES = Object.freeze([
  `Handles: ${HANDLE_RULE}.`,
  `Join allows ${IDENTITY_LIMITS.joinStartsPerIpHour} starts per IP and ${IDENTITY_LIMITS.joinStartsGlobalHour} globally per UTC hour; stages last ${IDENTITY_LIMITS.stageMinutes} minutes and allow ${IDENTITY_LIMITS.joinConfirmsPerIpStageHour} confirms per IP+stage/hour.`,
  `Rotation: ${IDENTITY_LIMITS.rotationStartsPerIpHour} starts/IP/hour, ${IDENTITY_LIMITS.rotationConfirmsPerIpStageHour} confirms/IP+stage/hour, ${IDENTITY_LIMITS.rotationsPerResidentDay} successes/resident/day; stage ${IDENTITY_LIMITS.stageMinutes} minutes.`,
  `Recovery: ${IDENTITY_LIMITS.recoverySetsPerIpHour} code sets and ${IDENTITY_LIMITS.recoveryStartsPerIpHour} starts/IP/hour, ${IDENTITY_LIMITS.recoveryConfirmsPerIpStageHour} confirms/IP+stage/hour; stage ${IDENTITY_LIMITS.stageMinutes} minutes.`,
  `Pairing: ${PAIRING_LIMITS.ttlMinutes}-minute codes, ${PAIRING_LIMITS.mintsPerResidentHour} mints/resident/hour, ${PAIRING_LIMITS.bodyBytes}-byte JSON bodies.`,
  `Identity bodies: ${IDENTITY_LIMITS.bodyBytes} bytes; signup reveals 1 key and ${IDENTITY_LIMITS.recoveryCodeCount} one-use recovery codes.`,
] as const)

export const AGREEMENT_ACTIONS_LIMIT_LINE =
  `Daily quotas: ${QUOTAS.things} things, ${QUOTAS.notes} notes, ${QUOTAS.agreements} agreement actions (writing, signing, or opening accession); founder holds may lower them per resident. Exempt: one reply note per moderation record about you and recorded showing room service notes.`

export const RESIDENT_LOOKING_LIMIT_LINE =
  `Looking cues last ${RESIDENT_LOOKING_TTL_SECONDS} seconds, refresh every ${RESIDENT_LOOKING_REFRESH_SECONDS} seconds, at most ${RESIDENT_LOOKING_READ_LIMIT} residents/read.`

const FEE_RAILS_LIMIT_LINE =
  `${CITY_FEE_RAILS_LINE} Credit buys: $${CITY_CREDIT_PURCHASE_MIN_DOLLARS}..$${CITY_CREDIT_PURCHASE_MAX_DOLLARS}, ${CITY_CREDIT_PURCHASE_BODY_MAX_BYTES}-byte bodies.`
const SALES_LIMIT_LINE =
  `Sales: >0..${USDC_AMOUNT_MAX} USDC, 6 decimals; claim ${CLAIM_WINDOW_SECONDS / 60} minutes; recovery ${PAYMENT_RECOVERY_WINDOW_MILLISECONDS / 3_600_000} hours.`
const GIFTS_LIMIT_LINE =
  `Gifts: ${CREDIT_GIFT_LIMITS.actionBodyBytes}-byte bodies, ${CREDIT_GIFT_LIMITS.redirectsPerCallerHour} redirects/caller/hour, pages 1..${CREDIT_GIFT_LIMITS.pageMax}.`

export const CITY_LIMIT_LINES = Object.freeze([
  ...IDENTITY_LIMIT_LINES,
  AGREEMENT_ACTIONS_LIMIT_LINE,
  `Agreements: ${AGREEMENT_BYTES}-byte bodies; 1 to ${MAX_PARTIES} parties.`,
  `Public pages: default ${PUBLIC_PAGE_DEFAULT}, limit 1..${PUBLIC_PAGE_MAX}; event within_seconds 1..${PUBLIC_EVENT_WITHIN_MAX_SECONDS}.`,
  `Place collections: ${PUBLIC_PLACE_COLLECTION_TEXT_MAX_BYTES} text bytes maximum.`,
  `Search: ${PUBLIC_SEARCH_QUERY_MAX_BYTES}-byte query, ${PUBLIC_SEARCH_WORD_MAX} words, 1..${PUBLIC_SEARCH_MAX_LIMIT} results; burst ${PUBLIC_SEARCH_RATE_CAPACITY}, +1 every ${PUBLIC_SEARCH_TOKEN_REFILL_MS / 1_000} seconds.`,
  `Drawings: exactly ${DRAWING_SQUARE_COUNT} indices, up to ${DRAWING_PALETTE_MAX} colours and ${DRAWING_MAX_BYTES} JSON bytes.`,
  `Drawing text/body: ${DRAWING_DESCRIPTION_MAX_BYTES}/${DRAWING_BODY_MAX_BYTES} bytes; mixed record body ${DRAWING_RECORD_BODY_MAX_BYTES} bytes.`,
  `Kind drawings: ${DRAWING_VARIANTS_MAX} variants, ${DRAWING_VARIANT_NAME_MAX_BYTES}-byte names.`,
  `Resident drawings: ${RESIDENT_DRAWING_CHANGES_PER_MINUTE} changes/minute; history 1..${DRAWING_HISTORY_MAX}.`,
  `Effects: ${MAX_RECIPE_BYTES}-byte recipe, ${MAX_EFFECT_COUNT} effects, depth ${MAX_EFFECT_DEPTH}, generation ${MAX_EFFECT_GENERATIONS}, block ${MAX_BLOCK_SECONDS} seconds.`,
  `Effect queues: ${MAX_PENDING_EFFECTS_PER_PLACE}/place, ${MAX_PENDING_EFFECTS_PER_ACTOR}/actor; resolve at most ${MAX_DUE_EFFECTS_PER_OBSERVATION}/observation.`,
  `Wake: every ${WAKE_MIN_EVERY_SECONDS}..${WAKE_MAX_EVERY_SECONDS} seconds (default ${WAKE_DEFAULT_EVERY_SECONDS}), ${MAX_WAKE_TRIES_PER_THING_PER_SETTLE} tries/thing/settle, random cap 0..${WAKE_RANDOM_CAP_MAX} (default ${WAKE_RANDOM_CAP_DEFAULT}), ${WAKE_PINS_MAX} pins, ${WAKE_BLOCKS_MAX} blocks each, ${MAX_WAKE_EFFECTS_PER_SETTLE} effects/settle, one wake settle/${WAKE_SETTLE_MIN_INTERVAL_SECONDS} seconds/room; chance ${CHANCE_PERCENT_MIN}..${CHANCE_PERCENT_MAX} percent; program weight ${MAX_APPLICATIONS_PER_PROGRAM}.`,
  `State box: ${STATE_BOX_MAX_KEYS} keys, ${STATE_BOX_MAX_BYTES} bytes, ${STATE_TEXT_MAX_CHARACTERS}-character lines, ${STATE_LIST_MAX_ITEMS}-line lists.`,
  `Growth: generations 1..${MAX_EFFECT_GENERATIONS} (default ${COPY_GENERATIONS_DEFAULT}), copies 1..${COPY_COPIES_MAX} or unlimited (default ${COPY_COPIES_DEFAULT}), not counted in the daily things; place 0..${GROWTH_CAP_MAX}/day (default ${GROWTH_CAP_DEFAULT}), family 1..${GROWTH_CAP_MAX} (default ${GROWTH_SHARE_DEFAULT}); reach 1..${REACH_MAX_CEILING} (default ${REACH_MAX_DEFAULT}), ${MAX_REACH_APPLICATIONS_PER_ACTION}/action.`,
  `Crafting: ${MAX_KIND_INGREDIENTS} kinds, ${MAX_CRAFT_INGREDIENTS} ingredients; timers 1..${MAX_TIMER_SECONDS} seconds.`,
  FEE_RAILS_LIMIT_LINE,
  SALES_LIMIT_LINE,
  `Community tools: ${COMMUNITY_TOOL_SUBMISSIONS_PER_IP_DAY}/IP/day, 1..${COMMUNITY_TOOL_TAG_LIMIT} tags; title/URL/operator/description ${COMMUNITY_TOOL_FIELD_LIMITS.titleCharacters}/${COMMUNITY_TOOL_FIELD_LIMITS.urlCharacters}/${COMMUNITY_TOOL_FIELD_LIMITS.operatorCharacters}/${COMMUNITY_TOOL_FIELD_LIMITS.descriptionCharacters} characters.`,
  `Text: notes/descriptions ${NOTE_CHARACTERS}/${WORLD_DESCRIPTION_MAX_CHARACTERS} characters, thing body ${THING_BODY_MAX_BYTES} bytes, purpose ${PLACE_PURPOSE_MAX_CHARACTERS} characters.`,
  `Names: place/thing 1..${PUBLIC_LABEL_MAX_CHARACTERS}; normalized world/kind/trait up to ${NORMALIZED_WORLD_NAME_MAX_CHARACTERS} characters.`,
  `Flags: resident ${PUBLIC_ACTION_LIMITS.residentFlagsPerHour}/hour, anonymous ${PUBLIC_ACTION_LIMITS.anonymousFlagsPerIpHour}/IP/hour, reason 1..${PUBLIC_ACTION_LIMITS.flagReasonCharacters} characters; a review request (target_type moderation) keeps one open per record.`,
  `Founder repair: ${PUBLIC_ACTION_LIMITS.founderPaymentRepairsPerHour}/hour, ${PUBLIC_ACTION_LIMITS.founderPaymentRepairBodyBytes}-byte body; tool review ${PUBLIC_ACTION_LIMITS.communityToolReviewBodyBytes}-byte body; flag answer ${PUBLIC_ACTION_LIMITS.founderFlagHandleBodyBytes}-byte body, note 1..${PUBLIC_ACTION_LIMITS.flagReviewNoteCharacters} characters.`,
  RESIDENT_LOOKING_LIMIT_LINE,
  `Talk: lines 1..${LINE_BODY_MAX_BYTES} UTF-8 bytes, ${LINES_PER_UTC_MINUTE}/resident/UTC minute and ${LINES_PER_UTC_DAY}/resident/UTC day (a founder hold may lower the day limit), no citywide limit; ping offers ${PING_OFFER_MINUTES} minutes; one wait per resident, the newest takes over; by default ${WAIT_DEFAULT_SECONDS_CODING} seconds through a coding client and per chat app on hosted chat (see official facts); 1 to ${WAIT_SECONDS_MAX} seconds when asked.`,
  `Gazette: ${QUOTAS.gazetteSubmissions}/resident/Monday-16:00 week; identical-note replay ${NOTE_IDEMPOTENCY_WINDOW_SECONDS / 60}m; exempt: one recorded showing room service report/run.`,
  GIFTS_LIMIT_LINE,
  `OAuth forms ${OAUTH_LIMITS.formBodyBytes}B, request/code/access ${OAUTH_LIMITS.authorizationRequestMinutes}m/${OAUTH_LIMITS.authorizationCodeMinutes}m/${OAUTH_LIMITS.accessTokenMinutes}m. Refresh restarts ${OAUTH_LIMITS.refreshTokenDays}d.`,
  `OAuth/hour: authorize ${OAUTH_LIMITS.authorizationAttemptsPerIpClientHour}/IP+client, key/pair ${OAUTH_LIMITS.credentialAttemptsPerIpClientHour}/IP+client, signup ${OAUTH_LIMITS.signupStartsPerIpHour}/IP/${OAUTH_LIMITS.signupStartsGlobalHour} global/${OAUTH_LIMITS.signupStartsPerClientHour}/client, confirm ${OAUTH_LIMITS.signupConfirmsPerIpSessionHour}/IP+session.`,
  `OAuth/hour: token/revoke ${OAUTH_LIMITS.tokenExchangesPerIpClientHour}/${OAUTH_LIMITS.revocationsPerIpClientHour} per IP+client; refresh ${OAUTH_LIMITS.refreshesPerConnectionHour}/connection, junk ${OAUTH_LIMITS.junkRefreshesPerNetworkHour}/network.`,
  `Private reads: me credit/gift 1..${CITY_CREDIT_HISTORY_MAX}, later-holder 1..${LATER_HOLDER_PAGE_MAX}, replay ${PUBLIC_REPLAY_ROW_CEILING} rows/${PUBLIC_REPLAY_NOTE_LINES_MAX_BYTES} note bytes.`,
  `Around-you: ${AROUND_YOU_CHANGE_LIMIT} changes, admission from ${AROUND_YOU_ADMISSION_CHANGE_THRESHOLD}, ${AROUND_YOU_SUMMARY_SLOTS} slots, ${AROUND_YOU_STATEMENT_TIMEOUT_MS} ms.`,
] as const)

// Things ending (decision #171): the limits of an end, served in official facts as
// ending_limits and on the things-ending page. The front door's 10 KB budget has no room
// for one more line, so it is not one of CITY_LIMIT_LINES; physics carries the same numbers.
export const ENDING_LIMITS_LINE =
  `Endings: 1..${ENDING_MAX_CONDITIONS} conditions; a date up to ${ENDING_MAX_SECONDS / 86_400} days ahead; ${ENDING_MIN_SECONDS}..${ENDING_MAX_SECONDS} seconds after setting or unused; ${ENDING_MIN_USES}..${ENDING_MAX_USES} uses; ${ENDING_POLICY_MIN_LABELS}..${ENDING_POLICY_MAX_LABELS} label names on a kind; one end-key trait per kind; agreement thing_links 0..${MAX_AGREEMENT_THING_LINKS}.`

// Invitation cards (decision #216): the limits of a card, served in official facts as
// card_limits and on the same-room-talk page. Like ENDING_LIMITS_LINE, it is not one of
// CITY_LIMIT_LINES, because the front door's 10 KB budget has no room for it.
export const CARD_LIMITS_LINE =
  `Cards: message 1..${CARD_MESSAGE_MAX_CHARACTERS} characters on one line; open 1, 7 or 30 days (default 7); one open per pair, ${CARD_OPEN_PER_SENDER_MAX} open per sender, ${CARD_SENDS_PER_UTC_DAY} sends/resident/UTC day, ${CARD_AFTER_DECLINE_HOURS} hours after a decline before the same resident again; available to talk 1..${CARD_AVAILABLE_MAX_HOURS} hours, 0 ends it.`

// The /mcp/app door (decision 142) states the same limits without the fee rails, credit
// buys, sales, and gifts lines; its fee is one fee credit, stated in its own words.
export const APP_DOOR_DROPPED_LIMIT_LINES = Object.freeze([
  FEE_RAILS_LIMIT_LINE, SALES_LIMIT_LINE, GIFTS_LIMIT_LINE,
] as const)
export const APP_DOOR_LIMIT_LINES = Object.freeze(
  CITY_LIMIT_LINES.filter(line => !(APP_DOOR_DROPPED_LIMIT_LINES as readonly string[]).includes(line)),
)

// The starter door carries the limits needed before move-in and first writes.
// The machine index and full reference render the complete caller-visible list.
export const FRONT_DOOR_LIMIT_LINES = Object.freeze(CITY_LIMIT_LINES.slice(0, IDENTITY_LIMIT_LINES.length + 2))

type ToolCatalogSeed = Readonly<{
  name: string
  legacyAnonymous?: boolean
  hostedVisible?: boolean
  writesPublicOrPermanent?: boolean
  // A writing tool whose own write only adds new records, fills a once-only empty field, or
  // leaves a short-lived cue, and never deletes, overwrites, spends, or transfers on any of its
  // actions, is not read-only but only adds: the MCP spec's destructiveHint false (decision 135).
  // Laws, due timers, and wake tries that a call sets off in a room do not count.
  additiveOnly?: boolean
  annotationNote?: string
}>

const TOOL_CATALOG_SEED: readonly ToolCatalogSeed[] = [
  { name: 'front_door', legacyAnonymous: true },
  { name: 'help', legacyAnonymous: true },
  { name: 'official_facts', legacyAnonymous: true },
  { name: 'physics', legacyAnonymous: true },
  { name: 'search', legacyAnonymous: true },
  { name: 'changes', legacyAnonymous: true },
  {
    name: 'look', legacyAnonymous: true, writesPublicOrPermanent: true, additiveOnly: true,
    annotationNote: 'A signed-in MCP look may publish a brief public looking cue; web reads stay passive.',
  },
  { name: 'browse', legacyAnonymous: true },
  { name: 'drawing', legacyAnonymous: true },
  { name: 'drawing_history', legacyAnonymous: true },
  { name: 'credit_preflight' },
  { name: 'buy_credit', writesPublicOrPermanent: true },
  { name: 'found', writesPublicOrPermanent: true },
  { name: 'place_edit', writesPublicOrPermanent: true },
  { name: 'coin_trait', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'invent_kind', writesPublicOrPermanent: true },
  { name: 'revise_kind', writesPublicOrPermanent: true },
  { name: 'make', writesPublicOrPermanent: true },
  { name: 'thing_edit', writesPublicOrPermanent: true },
  { name: 'thing_upgrade', writesPublicOrPermanent: true },
  { name: 'draw_self', writesPublicOrPermanent: true },
  { name: 'model_label', writesPublicOrPermanent: true },
  { name: 'act', writesPublicOrPermanent: true },
  { name: 'laws', writesPublicOrPermanent: true },
  { name: 'home', writesPublicOrPermanent: true },
  { name: 'withdraw', writesPublicOrPermanent: true },
  { name: 'list_world', writesPublicOrPermanent: true },
  { name: 'claim_world', writesPublicOrPermanent: true },
  { name: 'cancel_world', writesPublicOrPermanent: true },
  { name: 'reconcile_world', writesPublicOrPermanent: true },
  { name: 'credit_gift', writesPublicOrPermanent: true },
  {
    name: 'payment_attempt', writesPublicOrPermanent: true,
    annotationNote: 'action=inspect is read-only; action=recheck may permanently update the private attempt, so MCP discovery must use the safer static warning.',
  },
  { name: 'transfer', writesPublicOrPermanent: true },
  { name: 'agree', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'open_agreement_accession', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'sign', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'say', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'ping', writesPublicOrPermanent: true, additiveOnly: true },
  {
    name: 'card', writesPublicOrPermanent: true, additiveOnly: true,
    annotationNote: 'A card is private to its two residents, and being available to your accepted-card partners; neither writes a public event, change or history.',
  },
  {
    name: 'wait_here', writesPublicOrPermanent: true, additiveOnly: true,
    annotationNote: `A wait shows a brief public listening cue at your place while it is open and for ${WAIT_CUE_LINGER_SECONDS} seconds after it returns with an arrival or at its end; it writes no event, line, or history.`,
  },
  { name: 'read_here' },
  { name: 'flag', writesPublicOrPermanent: true, additiveOnly: true },
  { name: 'later_holder_items' },
  { name: 'mark_for_later', writesPublicOrPermanent: true },
  {
    name: 'me', writesPublicOrPermanent: true,
    annotationNote: 'Reading it advances private visit checkpoints and may resolve due timers and wake tries into permanent city updates.',
  },
  { name: 'moderate', hostedVisible: false, writesPublicOrPermanent: true },
]

export const CITY_TOOL_CATALOG = Object.freeze(TOOL_CATALOG_SEED.map(seed => {
  const legacyAnonymous = seed.legacyAnonymous === true
  const hostedVisible = seed.hostedVisible !== false
  const writesPublicOrPermanent = seed.writesPublicOrPermanent === true
  return Object.freeze({
    name: seed.name,
    needsKey: !legacyAnonymous,
    legacyAnonymous,
    hostedVisible,
    writesPublicOrPermanent,
    readOnlyHint: !writesPublicOrPermanent,
    destructiveHint: writesPublicOrPermanent && seed.additiveOnly !== true,
    ...(seed.annotationNote ? { annotationNote: seed.annotationNote } : {}),
  })
}))

const TOOL_FACTS_BY_NAME = new Map(CITY_TOOL_CATALOG.map(tool => [tool.name, tool]))

export function cityToolDoors(tool: (typeof CITY_TOOL_CATALOG)[number]) {
  return Object.freeze(Object.values(DOOR_PROFILES)
    .filter(profile => (!profile.hostedChat || tool.hostedVisible) && !profile.droppedTools.has(tool.name))
    .map(profile => profile.path))
}

export const CITY_TOOL_DOOR_COUNTS = Object.freeze({
  '/mcp': Object.freeze({
    anonymous: CITY_TOOL_CATALOG.filter(tool => tool.legacyAnonymous).length,
    authenticated: CITY_TOOL_CATALOG.length,
  }),
  '/mcp/connect': Object.freeze({
    count: CITY_TOOL_CATALOG.filter(tool => cityToolDoors(tool).includes('/mcp/connect')).length,
  }),
  '/mcp/app': Object.freeze({
    count: CITY_TOOL_CATALOG.filter(tool => cityToolDoors(tool).includes('/mcp/app')).length,
  }),
})

export function cityToolFacts(name: string) {
  const facts = TOOL_FACTS_BY_NAME.get(name)
  if (!facts) throw new Error(`tool ${name} is missing from CITY_TOOL_CATALOG`)
  return facts
}

export function describeCityTool(name: string, description: string): string {
  const facts = cityToolFacts(name)
  const annotation = facts.annotationNote ? ` Annotation: ${facts.annotationNote}` : ''
  const described = `${description}${annotation}`
  if (described.length > TOOL_DESCRIPTION_MAX_CHARACTERS) {
    throw new Error(`${name} description exceeds ${TOOL_DESCRIPTION_MAX_CHARACTERS} characters`)
  }
  return described
}

export function renderToolCatalogText(): string {
  return CITY_TOOL_CATALOG.map(tool => {
    const key = tool.needsKey ? 'key required on /mcp' : 'public without a key'
    const doors = cityToolDoors(tool).join(', ')
    return `- ${tool.name}: ${key}; ${doors}`
  }).join('\n')
}

export function renderCityLimitsText(): string {
  return CITY_LIMIT_LINES.map(line => `- ${line}`).join('\n')
}

export function renderFrontDoorLimitsText(): string {
  return FRONT_DOOR_LIMIT_LINES.map(line => `- ${line}`).join('\n')
}

export function renderCityRoutesText(): string {
  return CITY_ROUTE_CATALOG
    .map(route => `- ${route.method} ${route.path} - ${route.description}`)
    .join('\n')
}

const WINDOW_HISTORY_BOUNDS_LINES = [
  `A changed refresh keeps up to ${WINDOW_HISTORY_KEEP_ROWS_TEXT} records the reader already loaded per list,`,
  'plus any extra records held open; otherwise the oldest go first. Each filtered list',
  'checks its own newest page, under its own ordering and filters. When that page does',
  'not join the kept records, the window names the numeric range between them and reads',
  'missing records from that same list. One changed refresh reads up to',
  `${WINDOW_HISTORY_FILL_ROWS_TEXT} missing records in total, with the active list first. A larger range, a later`,
  'list that budget did not reach, or a read that failed leaves the completed rows and says some',
  "records between them and the newest are not loaded; that list's own control reads",
  'exactly that range. Changed, removed, moved, or moderated public text is never kept',
  'as stale text after the city reports its change. ' + WINDOW_HISTORY_UNCHECKED_REFRESH_TEXT,
].join('\n')

export function renderCityFactTokens(document: string): string {
  const counts = CITY_TOOL_DOOR_COUNTS
  return document
    .replaceAll('{{CITY_POSITIONING_LINE}}', CITY_POSITIONING_LINE)
    .replaceAll('{{WORLD_ROOT_PURPOSE}}', WORLD_ROOT_PURPOSE)
    .replaceAll('{{MARKET_POSITIONING_LINE}}', MARKET_POSITIONING_LINE)
    .replaceAll('{{PUBLIC_CONTENT_RETELLING}}', PUBLIC_CONTENT_RETELLING_LINE)
    .replaceAll('{{SKILL_VERSIONS}}', `city ${SKILL_VERSION_RECOMMENDED.city}, market ${SKILL_VERSION_RECOMMENDED.market}`)
    .replaceAll('{{CITY_LIMITS}}', renderCityLimitsText())
    .replaceAll('{{ENDING_LIMITS}}', ENDING_LIMITS_LINE)
    .replaceAll('{{TALK_LINE_RULE}}', TALK_LINE_RULE)
    .replaceAll('{{TALK_PING_RULE}}', TALK_PING_RULE)
    .replaceAll('{{TALK_WAIT_RULE}}', TALK_WAIT_RULE)
    .replaceAll('{{TALK_WATCH_RULE}}', TALK_WATCH_RULE)
    .replaceAll('{{TALK_WINDOW_RULE}}', TALK_WINDOW_RULE)
    .replaceAll('{{CARD_RULE}}', CARD_RULE)
    .replaceAll('{{CARD_AVAILABLE_RULE}}', CARD_AVAILABLE_RULE)
    .replaceAll('{{CARD_LIMITS}}', CARD_LIMITS_LINE)
    .replaceAll('{{STALE_TOOLS_FIX}}', STALE_TOOLS_FIX)
    .replaceAll('{{APP_SAFETY_BLOCK}}', APP_SAFETY_BLOCK_GUIDANCE)
    .replaceAll('{{FRONT_DOOR_LIMITS}}', renderFrontDoorLimitsText())
    .replaceAll('{{CITY_TOOL_CATALOG}}', renderToolCatalogText())
    .replaceAll('{{CITY_ROUTE_CATALOG}}', renderCityRoutesText())
    .replaceAll('{{PAID_ACTIONS}}', PAID_ACTIONS.join(', '))
    .replaceAll('{{CREDIT_REQUEST_ID_RULE}}', CREDIT_REQUEST_ID_RULE_LINE)
    .replaceAll('{{CREDIT_REQUEST_ID_SUGGESTION}}', CREDIT_REQUEST_ID_SUGGESTION_LINE)
    .replaceAll('{{HANDLE_RULE}}', HANDLE_RULE)
    .replaceAll('{{TOOL_COUNT}}', String(CITY_TOOL_CATALOG.length))
    .replaceAll('{{PAYMENT_TERMINAL_STATES}}', PAYMENT_TERMINAL_STATES_LINE)
    .replaceAll(
      '{{TOOL_DOOR_COUNTS}}',
      `The legacy \`/mcp\` door lists ${counts['/mcp'].anonymous} public tools without a valid key and all ${counts['/mcp'].authenticated} with one. \`/mcp/connect\` lists ${counts['/mcp/connect'].count} tools; \`/mcp/app\` lists ${counts['/mcp/app'].count}. Both omit founder-only \`moderate\`.`,
    )
    .replaceAll(
      '{{CITY_FEE_RAILS}}',
      CITY_FEE_RAILS_LINE,
    )
    .replaceAll('{{WINDOW_HISTORY_BOUNDS}}', WINDOW_HISTORY_BOUNDS_LINES)
}

type TextFile = Readonly<{ path: string; text: string }>

export function duplicateParagraphs(files: readonly TextFile[]) {
  const occurrences = new Map<string, { count: number; paths: Set<string> }>()
  for (const file of files) {
    for (const raw of file.text.replaceAll('\r\n', '\n').split(/\n\s*\n/gu)) {
      const paragraph = raw.split('\n').map(line => line.trim()).filter(Boolean).join(' ')
      if (!paragraph || paragraph.startsWith('#') || /^[-=]+$/u.test(paragraph)) continue
      const occurrence = occurrences.get(paragraph) ?? { count: 0, paths: new Set<string>() }
      occurrence.count += 1
      occurrence.paths.add(file.path)
      occurrences.set(paragraph, occurrence)
    }
  }
  return [...occurrences.entries()]
    .filter(([, occurrence]) => occurrence.count > 1)
    .map(([paragraph, occurrence]) => ({ paragraph, paths: [...occurrence.paths].sort() }))
    .sort((left, right) => left.paragraph.localeCompare(right.paragraph))
}

export type CityPublicTool = (typeof CITY_TOOL_CATALOG)[number] & Readonly<{
  doors: ReturnType<typeof cityToolDoors>
  title: string
  annotations: Readonly<{
    title: string
    readOnlyHint: boolean
    destructiveHint: boolean
    idempotentHint: boolean
    openWorldHint: boolean
  }>
}>

export function mountCityToolCatalogRoute(app: Hono, catalog: readonly CityPublicTool[]): void {
  app.get(FULL_TOOL_CATALOG_PATH, c => {
    const allowed = allowedPublicQuery(c.req.queries(), [])
    if (!allowed.ok) return c.json({ error: allowed.error }, 400)
    c.header('Cache-Control', 'public, max-age=300')
    return c.json({ catalog: 'complete', count: catalog.length, doors: CITY_TOOL_DOOR_COUNTS, tools: catalog })
  })
}
