// Apply the idempotent city schema to DATABASE_URL.
// Usage: DATABASE_URL=... npm run migrate
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { neon } from '@neondatabase/serverless'
import { Client } from 'pg'
import {
  PUBLIC_SEARCH_EXTENSION_STATE_QUERY,
  PUBLIC_SEARCH_INDEX_NAMES,
  PUBLIC_SEARCH_INDEX_STATE_QUERY,
  publicSearchIndexRecoveryStatements,
} from './public-search-index-migration.ts'
import {
  isSafeIdentifier,
  requireDirectPostgresUrl,
  requireLoopbackPostgresUrl,
  requiredIdentifier,
  responseJson,
  verifyNeonDatabaseTarget,
} from './database-target.ts'
import { withoutInheritedGitEnvironment } from './child-process-environment.ts'
import { applyCeremonySnapshotCap, explainSnapshotRefusal } from './snapshot-cap.ts'

export { publicSearchIndexRecoveryStatements } from './public-search-index-migration.ts'

type SqlMode = 'normal' | 'single-quote' | 'double-quote' | 'line-comment' | 'block-comment' | 'dollar-quote'
type MigrationTarget = 'local' | 'preview' | 'production'
type RemoteMigration =
  | 'hosted-chat-signin'
  | 'world-root-expand'
  | 'world-root-topology'
  | 'world-root-description'
  | 'world-root-drawing'
  | 'public-pagination'
  | 'agreement-accession'
  | 'open-to-use'
  | 'payment-attempts'
  | 'payment-response-replay'
  | 'payment-response-body-replay'
  | 'payment-response-body-rollout'
  | 'payment-response-body-validate'
  | 'identity-recovery'
  | 'identity-rotation'
  | 'initial-recovery-codes'
  | 'signin-retention'
  | 'flag-limits'
  | 'affordable-reading-totals'
  | 'events-presence-index'
  | 'public-search-indexes'
  | 'public-search-order-indexes'
  | 'public-change-markers'
  | 'thing-maker'
  | 'later-holder-marks'
  | 'city-credit'
  | 'payment-recovery'
  | 'room-orientation'
  | 'public-snapshots'
  | 'public-snapshot-event-details'
  | 'payment-recovery-trigger-repair'
  | 'payment-late-finality-recheck'
  | 'runtime-logs'
  | 'prepaid-city-credit'
  | 'resumable-registration'
  | 'paypal-credit-disputes'
  | 'resident-refusal-state'
  | 'resident-awareness'
  | 'me-public-checkpoint'
  | 'place-lifecycle'
  | 'drawings'
  | 'drawing-contract'
  | 'gazette'
  | 'gazette-room-activation'
  | 'gazette-withdrawal'
  | 'gazette-withdrawal-activation'
  | 'community-tool-submissions'
  | 'community-tool-submission-privacy'
  | 'identity-json-doors'
  | 'place-quiet'
  | 'public-snapshot-quiet'
  | 'resident-looking'
  | 'held-luggage'
  | 'flag-review'
  | 'shared-use-may-destroy'
  | 'note-walk-to-read'
  | 'public-snapshot-walk-to-read'
  | 'public-snapshot-thing-labels'
  | 'abilities-wake-chance-write'
  | 'abilities-copy-reach-convert'
  | 'same-room-talk'
  | 'wake-label-life'
  | 'place-hinges'
  | 'mcp-call-log'
  | 'mcp-call-log-app-door'
  | 'moderation-holds'
  | 'moderation-reviews'
  | 'place-feed'
  | 'resident-settings'
  | 'resident-mutes'
  | 'reading-filters'
  | 'waiting-transfers'
  | 'stored-public-activity'
  | 'showing-room'
  | 'showing-room-activation'
  | 'label-endings'
  | 'thing-endings'
  | 'play-credit'
  | 'resident-retirement'
  | 'resident-retirement-private-data'
  | 'retirement-weekly'
  | 'resident-retirement-write-locks'
  | 'events-totals-tally'
  | 'oauth-refresh-renewal'
  | 'event-room-keys-function'
  | 'events-room-keys-index'
  | 'free-credit-requests'
  | 'invitation-cards'
  | 'talk-availability'
  | 'wait-answers'
  | 'ad-requests'
  | 'ad-payments'
  | 'ad-money-problems'

export type MigrationFile =
  | 'db/schema.sql'
  | 'db/migrations/20260813_hosted_chat_signin.sql'
  | 'db/migrations/20260814_world_root_expand.sql'
  | 'db/migrations/20260814_world_root_topology.sql'
  | 'db/migrations/20260823_world_root_description.sql'
  | 'db/migrations/20260827_world_root_drawing.sql'
  | 'db/migrations/20260814_public_pagination.sql'
  | 'db/migrations/20260814_agreement_accession.sql'
  | 'db/migrations/20260815_open_to_use.sql'
  | 'db/migrations/20260916_shared_use_may_destroy.sql'
  | 'db/migrations/20260922_note_walk_to_read.sql'
  | 'db/migrations/20260922_public_snapshot_walk_to_read.sql'
  | 'db/migrations/20260923_public_snapshot_thing_labels.sql'
  | 'db/migrations/20260922_abilities_wake_chance_write.sql'
  | 'db/migrations/20260922_abilities_copy_reach_convert.sql'
  | 'db/migrations/20260924_same_room_talk.sql'
  | 'db/migrations/20260927_wake_label_life.sql'
  | 'db/migrations/20260928_place_hinges.sql'
  | 'db/migrations/20261009_mcp_call_log.sql'
  | 'db/migrations/20261009_mcp_call_log_app_door.sql'
  | 'db/migrations/20261015_moderation_holds.sql'
  | 'db/migrations/20261015_moderation_reviews.sql'
  | 'db/migrations/20261016_place_feed.sql'
  | 'db/migrations/20261017_resident_settings.sql'
  | 'db/migrations/20261017_resident_mutes.sql'
  | 'db/migrations/20261017_reading_filters.sql'
  | 'db/migrations/20261018_waiting_transfers.sql'
  | 'db/migrations/20261028_stored_public_activity.sql'
  | 'db/migrations/20261031_label_endings.sql'
  | 'db/migrations/20261106_thing_endings.sql'
  | 'db/migrations/20261108_play_credit.sql'
  | 'db/migrations/20261109_resident_retirement.sql'
  | 'db/migrations/20261109_resident_retirement_private_data.sql'
  | 'db/migrations/20261109_retirement_weekly.sql'
  | 'db/migrations/20261109_resident_retirement_write_locks.sql'
  | 'db/migrations/20261112_events_totals_tally.sql'
  | 'db/migrations/20261118_oauth_refresh_renewal.sql'
  | 'db/migrations/20261124_event_room_keys_function.sql'
  | 'db/migrations/20261124_events_room_keys_index.sql'
  | 'db/migrations/20261207_free_credit_requests.sql'
  | 'db/migrations/20261209_invitation_cards.sql'
  | 'db/migrations/20261210_talk_availability.sql'
  | 'db/migrations/20261211_wait_answers.sql'
  | 'db/migrations/20261216_ad_requests.sql'
  | 'db/migrations/20261217_ad_payments.sql'
  | 'db/migrations/20261218_ad_money_problems.sql'
  | 'db/migrations/20260816_payment_attempts.sql'
  | 'db/migrations/20260816_payment_response_replay.sql'
  | 'db/migrations/20260817_payment_response_body_replay.sql'
  | 'db/migrations/20260818_payment_response_body_rollout.sql'
  | 'db/migrations/20260818_payment_response_body_validate.sql'
  | 'db/migrations/20260816_identity_recovery.sql'
  | 'db/migrations/20260816_identity_rotation.sql'
  | 'db/migrations/20260817_initial_recovery_codes.sql'
  | 'db/migrations/20260818_signin_retention.sql'
  | 'db/migrations/20260818_flag_limits.sql'
  | 'db/migrations/20260820_affordable_reading_totals.sql'
  | 'db/migrations/20260821_events_presence_index.sql'
  | 'db/migrations/20260821_public_search_indexes.sql'
  | 'db/migrations/20260923_public_search_order_indexes.sql'
  | 'db/migrations/20260821_public_change_markers.sql'
  | 'db/migrations/20260822_thing_maker.sql'
  | 'db/migrations/20260822_later_holder_marks.sql'
  | 'db/migrations/20260822_city_credit.sql'
  | 'db/migrations/20260822_payment_recovery.sql'
  | 'db/migrations/20260822_room_orientation.sql'
  | 'db/migrations/20260823_public_snapshots.sql'
  | 'db/migrations/20260901_public_snapshot_event_details.sql'
  | 'db/migrations/20260823_payment_recovery_trigger_repair.sql'
  | 'db/migrations/20260825_payment_late_finality_recheck.sql'
  | 'db/migrations/20260826_runtime_logs.sql'
  | 'db/migrations/20260826_prepaid_city_credit.sql'
  | 'db/migrations/20260826_resumable_registration.sql'
  | 'db/migrations/20260827_paypal_credit_disputes.sql'
  | 'db/migrations/20260827_resident_refusal_state.sql'
  | 'db/migrations/20260901_resident_awareness.sql'
  | 'db/migrations/20260908_me_public_checkpoint.sql'
  | 'db/migrations/20260901_place_lifecycle.sql'
  | 'db/migrations/20260827_drawings.sql'
  | 'db/migrations/20260828_drawing_contract.sql'
  | 'db/migrations/20260827_gazette.sql'
  | 'db/migrations/20260827_gazette_room_activation.sql'
  | 'db/migrations/20260901_gazette_withdrawal.sql'
  | 'db/migrations/20260901_gazette_withdrawal_activation.sql'
  | 'db/migrations/20260901_community_tool_submissions.sql'
  | 'db/migrations/20260901_community_tool_submission_privacy.sql'
  | 'db/migrations/20260902_identity_json_doors.sql'
  | 'db/migrations/20260902_place_quiet.sql'
  | 'db/migrations/20260902_public_snapshot_quiet.sql'
  | 'db/migrations/20260907_resident_looking.sql'
  | 'db/migrations/20260913_held_luggage.sql'
  | 'db/migrations/20260915_flag_review.sql'
  | 'db/migrations/20261027_showing_room.sql'
  | 'db/migrations/20261027_showing_room_activation.sql'

export type MigrationExecutionMode = 'transactional' | 'nontransactional'

type MigrationEnvironment = Readonly<Record<string, string | undefined>>

export type MigrationRun = Readonly<{
  target: MigrationTarget
  databaseUrl: string
  migrationFile: MigrationFile
  executionMode: MigrationExecutionMode
  liveDeployment?: Readonly<{
    origin: string
    commit: string
    service?: 'showing-room'
  }>
  preview?: Readonly<{
    projectId: string
    branchId: string
    productionBranchId: string
  }>
  snapshot?: Readonly<{
    projectId: string
    branchId: string
    name: string
  }>
}>

const PRODUCTION_ACKNOWLEDGEMENT = 'APPLY_ADDITIVE_SCHEMA_TO_PRODUCTION'
const PREVIEW_ACKNOWLEDGEMENT = 'APPLY_ADDITIVE_SCHEMA_TO_ISOLATED_PREVIEW'
const LOCAL_ACKNOWLEDGEMENT = 'APPLY_FULL_SCHEMA_TO_LOOPBACK_DATABASE'
const WORLD_ROOT_TOPOLOGY_ACKNOWLEDGEMENT = 'REPARENT_CONTINENTS_UNDER_UNOWNED_WORLD_ROOT'
const CITY_CREDIT_ACKNOWLEDGEMENT = 'INSTALL_PRIVATE_CITY_CREDIT_LEDGER'
const PREPAID_CITY_CREDIT_ACKNOWLEDGEMENT =
  'INSTALL_PREPAID_CITY_CREDIT_AND_PAYPAL_CUSTODY'
const PAYPAL_CREDIT_DISPUTES_ACKNOWLEDGEMENT =
  'INSTALL_PAYPAL_CREDIT_DISPUTE_CUSTODY'
const GAZETTE_ACKNOWLEDGEMENT =
  'INSTALL_GAZETTE_ARCHIVE_AND_SUBMISSION_LIMIT'
const GAZETTE_ROOM_ACTIVATION_ACKNOWLEDGEMENT =
  'OPEN_GAZETTE_ROOM_AFTER_MATCHING_APP_DEPLOYMENT'
const GAZETTE_WITHDRAWAL_ACKNOWLEDGEMENT =
  'INSTALL_DORMANT_GAZETTE_WITHDRAWAL_LEDGER'
const GAZETTE_WITHDRAWAL_ACTIVATION_ACKNOWLEDGEMENT =
  'OPEN_GAZETTE_WITHDRAWALS_AFTER_MATCHING_APP_DEPLOYMENT'
const SHOWING_ROOM_ACKNOWLEDGEMENT = 'INSTALL_DORMANT_SHOWING_ROOM_SERVICE'
const SHOWING_ROOM_ACTIVATION_ACKNOWLEDGEMENT = 'PREPARE_SHOWING_ROOM_AFTER_MATCHING_APP_DEPLOYMENT'
const CITY_CREDIT = Object.freeze({ 'city-credit': '20260822_city_credit.sql' } as const)
const SNAPSHOT_NAME = /^[a-z0-9][a-z0-9-]{2,62}$/
const GIT_COMMIT = /^[0-9a-f]{40}$/u
const GAZETTE_PREVIEW_HOST =
  /^1f3d9-[a-z0-9]{9}-onetapstudiogames-projects\.vercel\.app$/u
const GAZETTE_PREVIEW_ORIGIN_ERROR =
  "Gazette Preview activation requires GAZETTE_PREVIEW_ORIGIN as this project's " +
  'immutable HTTPS Vercel deployment origin ' +
  '(https://1f3d9-<9 lowercase alphanumeric deployment id>-' +
  'onetapstudiogames-projects.vercel.app)'
type GitCommand = (args: readonly string[]) => string

const directGitCommand: GitCommand = args => execFileSync('git', [...args], {
  cwd: new URL('..', import.meta.url),
  encoding: 'utf8',
  env: withoutInheritedGitEnvironment(),
  windowsHide: true,
  shell: false,
})
const REMOTE_MIGRATIONS: Readonly<Record<RemoteMigration, MigrationFile>> = {
  'hosted-chat-signin': 'db/migrations/20260813_hosted_chat_signin.sql',
  'world-root-expand': 'db/migrations/20260814_world_root_expand.sql',
  'world-root-topology': 'db/migrations/20260814_world_root_topology.sql',
  'world-root-description': 'db/migrations/20260823_world_root_description.sql',
  'world-root-drawing': 'db/migrations/20260827_world_root_drawing.sql',
  'public-pagination': 'db/migrations/20260814_public_pagination.sql',
  'agreement-accession': 'db/migrations/20260814_agreement_accession.sql',
  'open-to-use': 'db/migrations/20260815_open_to_use.sql',
  'payment-attempts': 'db/migrations/20260816_payment_attempts.sql',
  'payment-response-replay': 'db/migrations/20260816_payment_response_replay.sql',
  'payment-response-body-replay': 'db/migrations/20260817_payment_response_body_replay.sql',
  'payment-response-body-rollout': 'db/migrations/20260818_payment_response_body_rollout.sql',
  'payment-response-body-validate': 'db/migrations/20260818_payment_response_body_validate.sql',
  'identity-recovery': 'db/migrations/20260816_identity_recovery.sql',
  'identity-rotation': 'db/migrations/20260816_identity_rotation.sql',
  'initial-recovery-codes': 'db/migrations/20260817_initial_recovery_codes.sql',
  'signin-retention': 'db/migrations/20260818_signin_retention.sql',
  'flag-limits': 'db/migrations/20260818_flag_limits.sql',
  'affordable-reading-totals': 'db/migrations/20260820_affordable_reading_totals.sql',
  'events-presence-index': 'db/migrations/20260821_events_presence_index.sql',
  'public-search-indexes': 'db/migrations/20260821_public_search_indexes.sql',
  'public-search-order-indexes': 'db/migrations/20260923_public_search_order_indexes.sql',
  'public-change-markers': 'db/migrations/20260821_public_change_markers.sql',
  'thing-maker': 'db/migrations/20260822_thing_maker.sql',
  'later-holder-marks': 'db/migrations/20260822_later_holder_marks.sql',
  'city-credit': `db/migrations/${CITY_CREDIT['city-credit']}`,
  'payment-recovery': 'db/migrations/20260822_payment_recovery.sql',
  'room-orientation': 'db/migrations/20260822_room_orientation.sql',
  'public-snapshots': 'db/migrations/20260823_public_snapshots.sql',
  'public-snapshot-event-details': 'db/migrations/20260901_public_snapshot_event_details.sql',
  'payment-recovery-trigger-repair': 'db/migrations/20260823_payment_recovery_trigger_repair.sql',
  'payment-late-finality-recheck': 'db/migrations/20260825_payment_late_finality_recheck.sql',
  'runtime-logs': 'db/migrations/20260826_runtime_logs.sql',
  'prepaid-city-credit': 'db/migrations/20260826_prepaid_city_credit.sql',
  'resumable-registration': 'db/migrations/20260826_resumable_registration.sql',
  'paypal-credit-disputes': 'db/migrations/20260827_paypal_credit_disputes.sql',
  'resident-refusal-state': 'db/migrations/20260827_resident_refusal_state.sql',
  'resident-awareness': 'db/migrations/20260901_resident_awareness.sql',
  'me-public-checkpoint': 'db/migrations/20260908_me_public_checkpoint.sql',
  'place-lifecycle': 'db/migrations/20260901_place_lifecycle.sql',
  drawings: 'db/migrations/20260827_drawings.sql',
  'drawing-contract': 'db/migrations/20260828_drawing_contract.sql',
  gazette: 'db/migrations/20260827_gazette.sql',
  'gazette-room-activation': 'db/migrations/20260827_gazette_room_activation.sql',
  'gazette-withdrawal': 'db/migrations/20260901_gazette_withdrawal.sql',
  'gazette-withdrawal-activation':
    'db/migrations/20260901_gazette_withdrawal_activation.sql',
  'community-tool-submissions': 'db/migrations/20260901_community_tool_submissions.sql',
  'community-tool-submission-privacy':
    'db/migrations/20260901_community_tool_submission_privacy.sql',
  'identity-json-doors': 'db/migrations/20260902_identity_json_doors.sql',
  'place-quiet': 'db/migrations/20260902_place_quiet.sql',
  'public-snapshot-quiet': 'db/migrations/20260902_public_snapshot_quiet.sql',
  'resident-looking': 'db/migrations/20260907_resident_looking.sql',
  'held-luggage': 'db/migrations/20260913_held_luggage.sql',
  'flag-review': 'db/migrations/20260915_flag_review.sql',
  'shared-use-may-destroy': 'db/migrations/20260916_shared_use_may_destroy.sql',
  'note-walk-to-read': 'db/migrations/20260922_note_walk_to_read.sql',
  'public-snapshot-walk-to-read': 'db/migrations/20260922_public_snapshot_walk_to_read.sql',
  'public-snapshot-thing-labels': 'db/migrations/20260923_public_snapshot_thing_labels.sql',
  'abilities-wake-chance-write': 'db/migrations/20260922_abilities_wake_chance_write.sql',
  'abilities-copy-reach-convert': 'db/migrations/20260922_abilities_copy_reach_convert.sql',
  'same-room-talk': 'db/migrations/20260924_same_room_talk.sql',
  'wake-label-life': 'db/migrations/20260927_wake_label_life.sql',
  'place-hinges': 'db/migrations/20260928_place_hinges.sql',
  'mcp-call-log': 'db/migrations/20261009_mcp_call_log.sql',
  'mcp-call-log-app-door': 'db/migrations/20261009_mcp_call_log_app_door.sql',
  'moderation-holds': 'db/migrations/20261015_moderation_holds.sql',
  'moderation-reviews': 'db/migrations/20261015_moderation_reviews.sql',
  'place-feed': 'db/migrations/20261016_place_feed.sql',
  'resident-settings': 'db/migrations/20261017_resident_settings.sql',
  'resident-mutes': 'db/migrations/20261017_resident_mutes.sql',
  'reading-filters': 'db/migrations/20261017_reading_filters.sql',
  'waiting-transfers': 'db/migrations/20261018_waiting_transfers.sql',
  'stored-public-activity': 'db/migrations/20261028_stored_public_activity.sql',
  'showing-room': 'db/migrations/20261027_showing_room.sql',
  'showing-room-activation': 'db/migrations/20261027_showing_room_activation.sql',
  'label-endings': 'db/migrations/20261031_label_endings.sql',
  'thing-endings': 'db/migrations/20261106_thing_endings.sql',
  'play-credit': 'db/migrations/20261108_play_credit.sql',
  'resident-retirement': 'db/migrations/20261109_resident_retirement.sql',
  'resident-retirement-private-data': 'db/migrations/20261109_resident_retirement_private_data.sql',
  'retirement-weekly': 'db/migrations/20261109_retirement_weekly.sql',
  'resident-retirement-write-locks': 'db/migrations/20261109_resident_retirement_write_locks.sql',
  'events-totals-tally': 'db/migrations/20261112_events_totals_tally.sql',
  'oauth-refresh-renewal': 'db/migrations/20261118_oauth_refresh_renewal.sql',
  'event-room-keys-function': 'db/migrations/20261124_event_room_keys_function.sql',
  'events-room-keys-index': 'db/migrations/20261124_events_room_keys_index.sql',
  'free-credit-requests': 'db/migrations/20261207_free_credit_requests.sql',
  'invitation-cards': 'db/migrations/20261209_invitation_cards.sql',
  'talk-availability': 'db/migrations/20261210_talk_availability.sql',
  'wait-answers': 'db/migrations/20261211_wait_answers.sql',
  'ad-requests': 'db/migrations/20261216_ad_requests.sql',
  'ad-payments': 'db/migrations/20261217_ad_payments.sql',
  'ad-money-problems': 'db/migrations/20261218_ad_money_problems.sql',
}
const EVENTS_PRESENCE_INDEX_MIGRATION_FILE: MigrationFile =
  'db/migrations/20260821_events_presence_index.sql'
const PUBLIC_SEARCH_INDEX_MIGRATION_FILE: MigrationFile =
  'db/migrations/20260821_public_search_indexes.sql'
const EVENT_ROOM_KEYS_FUNCTION_MIGRATION_FILE: MigrationFile =
  'db/migrations/20261124_event_room_keys_function.sql'
const EVENTS_ROOM_KEYS_INDEX_MIGRATION_FILE: MigrationFile =
  'db/migrations/20261124_events_room_keys_index.sql'
const NONTRANSACTIONAL_MIGRATION_FILES = new Set<MigrationFile>([
  EVENTS_PRESENCE_INDEX_MIGRATION_FILE,
  PUBLIC_SEARCH_INDEX_MIGRATION_FILE,
  EVENTS_ROOM_KEYS_INDEX_MIGRATION_FILE,
])

function gazetteLiveDeployment(
  migration: RemoteMigration,
  target: MigrationTarget,
  environment: MigrationEnvironment,
): MigrationRun['liveDeployment'] {
  if (migration === 'showing-room-activation') {
    const commit = environment.SHOWING_ROOM_DEPLOYMENT_COMMIT ?? ''
    if (!GIT_COMMIT.test(commit)) throw new Error('showing room activation requires SHOWING_ROOM_DEPLOYMENT_COMMIT as 40 lowercase hexadecimal characters')
    if (target === 'production') return Object.freeze({ origin: 'https://1f3d9.com', commit, service: 'showing-room' })
    const rawOrigin = environment.SHOWING_ROOM_PREVIEW_ORIGIN ?? ''
    let origin: URL
    try { origin = new URL(rawOrigin) } catch {
      throw new Error('showing room activation requires SHOWING_ROOM_PREVIEW_ORIGIN as the immutable HTTPS deployment origin for this city project')
    }
    if (rawOrigin !== origin.origin || origin.protocol !== 'https:' || origin.username || origin.password
      || origin.port || origin.pathname !== '/' || origin.search || origin.hash || !GAZETTE_PREVIEW_HOST.test(origin.hostname)) {
      throw new Error('showing room activation requires SHOWING_ROOM_PREVIEW_ORIGIN as the immutable HTTPS deployment origin for this city project')
    }
    return Object.freeze({ origin: origin.origin, commit, service: 'showing-room' })
  }
  if (
    migration !== 'gazette-room-activation'
    && migration !== 'gazette-withdrawal-activation'
  ) return undefined
  const commit = environment.GAZETTE_DEPLOYMENT_COMMIT ?? ''
  if (!GIT_COMMIT.test(commit)) {
    throw new Error('Gazette activation requires GAZETTE_DEPLOYMENT_COMMIT as 40 lowercase hexadecimal characters')
  }
  if (target === 'production') {
    return Object.freeze({ origin: 'https://1f3d9.com', commit })
  }

  const rawOrigin = environment.GAZETTE_PREVIEW_ORIGIN ?? ''
  let origin: URL
  try {
    origin = new URL(rawOrigin)
  } catch {
    throw new Error(GAZETTE_PREVIEW_ORIGIN_ERROR)
  }
  if (
    rawOrigin !== origin.origin ||
    origin.protocol !== 'https:' || origin.username || origin.password || origin.port ||
    origin.pathname !== '/' || origin.search || origin.hash ||
    !GAZETTE_PREVIEW_HOST.test(origin.hostname)
  ) {
    throw new Error(GAZETTE_PREVIEW_ORIGIN_ERROR)
  }
  return Object.freeze({ origin: origin.origin, commit })
}

function namedArgument(args: readonly string[], name: string): string | undefined {
  const prefix = `--${name}=`
  const joined = args.find(argument => argument.startsWith(prefix))
  if (joined) return joined.slice(prefix.length)

  const index = args.indexOf(`--${name}`)
  return index === -1 ? undefined : args[index + 1]
}

function remoteMigrationArgument(args: readonly string[]): RemoteMigration {
  const requested = namedArgument(args, 'migration')
  if (!requested || !Object.hasOwn(REMOTE_MIGRATIONS, requested)) {
    throw new Error(
      `remote migration requires --migration ${Object.keys(REMOTE_MIGRATIONS).join('|')}`,
    )
  }
  return requested as RemoteMigration
}

function migrationExecutionMode(migrationFile: MigrationFile): MigrationExecutionMode {
  return NONTRANSACTIONAL_MIGRATION_FILES.has(migrationFile)
    ? 'nontransactional'
    : 'transactional'
}

/**
 * Select a migration connection without ever inferring preview or production.
 * Remote targets require exact operator acknowledgement and authoritative Neon target
 * details; production additionally requires a real snapshot configuration. Connection
 * values are returned to the caller, never logged.
 */
export function resolveMigrationRun(
  args: readonly string[],
  environment: MigrationEnvironment,
): MigrationRun {
  const requestedTarget = namedArgument(args, 'target')
  if (!['local', 'preview', 'production'].includes(requestedTarget ?? '')) {
    throw new Error('migration requires --target local|preview|production')
  }

  const target = requestedTarget as MigrationTarget
  if (target === 'local') {
    if (namedArgument(args, 'migration')) {
      throw new Error('local migration always applies db/schema.sql and does not accept --migration')
    }
    if (environment.CONFIRM_LOCAL_SCHEMA !== LOCAL_ACKNOWLEDGEMENT) {
      throw new Error(`local migration requires CONFIRM_LOCAL_SCHEMA=${LOCAL_ACKNOWLEDGEMENT}`)
    }
    return {
      target,
      databaseUrl: requireLoopbackPostgresUrl(
        requireDirectPostgresUrl(
          environment.LOCAL_DATABASE_URL_UNPOOLED,
          'LOCAL_DATABASE_URL_UNPOOLED',
        ),
      ),
      migrationFile: 'db/schema.sql',
      executionMode: 'transactional',
    }
  }

  const migration = remoteMigrationArgument(args)
  const migrationFile = REMOTE_MIGRATIONS[migration]
  if (
    migration === 'world-root-topology' &&
    environment.CONFIRM_WORLD_ROOT_TOPOLOGY !== WORLD_ROOT_TOPOLOGY_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      `world-root topology requires CONFIRM_WORLD_ROOT_TOPOLOGY=${WORLD_ROOT_TOPOLOGY_ACKNOWLEDGEMENT}`,
    )
  }
  if (
    migration === 'city-credit' &&
    environment.CONFIRM_CITY_CREDIT !== CITY_CREDIT_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      `city credit requires CONFIRM_CITY_CREDIT=${CITY_CREDIT_ACKNOWLEDGEMENT}`,
    )
  }
  if (
    migration === 'prepaid-city-credit'
    && environment.CONFIRM_PREPAID_CITY_CREDIT !== PREPAID_CITY_CREDIT_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'prepaid city credit requires CONFIRM_PREPAID_CITY_CREDIT=' +
      PREPAID_CITY_CREDIT_ACKNOWLEDGEMENT,
    )
  }
  if (
    migration === 'paypal-credit-disputes'
    && environment.CONFIRM_PAYPAL_CREDIT_DISPUTES !== PAYPAL_CREDIT_DISPUTES_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'PayPal credit disputes require CONFIRM_PAYPAL_CREDIT_DISPUTES=' +
      PAYPAL_CREDIT_DISPUTES_ACKNOWLEDGEMENT,
    )
  }
  if (
    migration === 'gazette'
    && environment.CONFIRM_GAZETTE !== GAZETTE_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'Gazette migration requires CONFIRM_GAZETTE=' + GAZETTE_ACKNOWLEDGEMENT,
    )
  }
  if (
    migration === 'gazette-room-activation'
    && environment.CONFIRM_GAZETTE_ROOM_ACTIVATION
      !== GAZETTE_ROOM_ACTIVATION_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'Gazette room activation requires CONFIRM_GAZETTE_ROOM_ACTIVATION=' +
      GAZETTE_ROOM_ACTIVATION_ACKNOWLEDGEMENT,
    )
  }
  if (
    migration === 'gazette-withdrawal'
    && environment.CONFIRM_GAZETTE_WITHDRAWAL !== GAZETTE_WITHDRAWAL_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'Gazette withdrawal migration requires CONFIRM_GAZETTE_WITHDRAWAL=' +
      GAZETTE_WITHDRAWAL_ACKNOWLEDGEMENT,
    )
  }
  if (
    migration === 'gazette-withdrawal-activation'
    && environment.CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION
      !== GAZETTE_WITHDRAWAL_ACTIVATION_ACKNOWLEDGEMENT
  ) {
    throw new Error(
      'Gazette withdrawal activation requires CONFIRM_GAZETTE_WITHDRAWAL_ACTIVATION=' +
      GAZETTE_WITHDRAWAL_ACTIVATION_ACKNOWLEDGEMENT,
    )
  }
  if (migration === 'showing-room' && environment.CONFIRM_SHOWING_ROOM !== SHOWING_ROOM_ACKNOWLEDGEMENT) {
    throw new Error('showing room migration requires CONFIRM_SHOWING_ROOM=' + SHOWING_ROOM_ACKNOWLEDGEMENT)
  }
  if (migration === 'showing-room-activation'
    && environment.CONFIRM_SHOWING_ROOM_ACTIVATION !== SHOWING_ROOM_ACTIVATION_ACKNOWLEDGEMENT) {
    throw new Error('showing room activation requires CONFIRM_SHOWING_ROOM_ACTIVATION=' + SHOWING_ROOM_ACTIVATION_ACKNOWLEDGEMENT)
  }
  const liveDeployment = gazetteLiveDeployment(migration, target, environment)

  if (target === 'preview') {
    if (environment.CONFIRM_PREVIEW_MIGRATION !== PREVIEW_ACKNOWLEDGEMENT) {
      throw new Error(
        `preview migration requires CONFIRM_PREVIEW_MIGRATION=${PREVIEW_ACKNOWLEDGEMENT}`,
      )
    }
    if (!environment.NEON_API_KEY?.trim()) throw new Error('preview migration requires NEON_API_KEY')
    const projectId = requiredIdentifier(environment.NEON_PROJECT_ID, 'NEON_PROJECT_ID')
    const branchId = requiredIdentifier(
      environment.NEON_PREVIEW_BRANCH_ID,
      'NEON_PREVIEW_BRANCH_ID',
    )
    const productionBranchId = requiredIdentifier(
      environment.NEON_PRODUCTION_BRANCH_ID,
      'NEON_PRODUCTION_BRANCH_ID',
    )
    if (branchId === productionBranchId) {
      throw new Error('preview branch must not be the production branch')
    }
    return {
      target,
      databaseUrl: requireDirectPostgresUrl(
        environment.PREVIEW_DATABASE_URL_UNPOOLED,
        'PREVIEW_DATABASE_URL_UNPOOLED',
      ),
      migrationFile,
      executionMode: migrationExecutionMode(migrationFile),
      ...(liveDeployment ? { liveDeployment } : {}),
      preview: { projectId, branchId, productionBranchId },
    }
  }

  if (environment.CONFIRM_PRODUCTION_MIGRATION !== PRODUCTION_ACKNOWLEDGEMENT) {
    throw new Error(
      `production migration requires CONFIRM_PRODUCTION_MIGRATION=${PRODUCTION_ACKNOWLEDGEMENT}`,
    )
  }
  if (!environment.NEON_API_KEY?.trim()) throw new Error('production migration requires NEON_API_KEY')
  const snapshotName = environment.PRODUCTION_SNAPSHOT_NAME?.trim() ?? ''
  if (!SNAPSHOT_NAME.test(snapshotName)) {
    throw new Error('production migration requires a safe PRODUCTION_SNAPSHOT_NAME')
  }

  return {
    target,
    databaseUrl: requireDirectPostgresUrl(
      environment.PRODUCTION_DATABASE_URL_UNPOOLED,
      'PRODUCTION_DATABASE_URL_UNPOOLED',
    ),
    migrationFile,
    executionMode: migrationExecutionMode(migrationFile),
    ...(liveDeployment ? { liveDeployment } : {}),
    snapshot: {
      projectId: requiredIdentifier(environment.NEON_PROJECT_ID, 'NEON_PROJECT_ID'),
      branchId: requiredIdentifier(environment.NEON_PRODUCTION_BRANCH_ID, 'NEON_PRODUCTION_BRANCH_ID'),
      name: snapshotName,
    },
  }
}

/** Prove the activation source and DDL come from the exact clean candidate commit. */
export function verifyGazetteLocalCandidate(
  expectedCommit: string,
  git: GitCommand = directGitCommand,
): void {
  if (!GIT_COMMIT.test(expectedCommit)) {
    throw new Error(
      'Gazette activation requires GAZETTE_DEPLOYMENT_COMMIT as 40 lowercase hexadecimal characters',
    )
  }

  let worktreeState: string
  try {
    worktreeState = git(['status', '--porcelain=v1', '--untracked-files=all'])
  } catch {
    throw new Error(
      'Gazette activation could not prove a clean local candidate, including tracked and untracked files; activation remains unapplied',
    )
  }
  if (worktreeState !== '') {
    throw new Error(
      'Gazette activation requires a clean local candidate, including tracked and untracked files; activation remains unapplied',
    )
  }

  let localCommit: string
  try {
    localCommit = git(['rev-parse', '--verify', 'HEAD^{commit}']).trim()
  } catch {
    throw new Error(
      'Gazette activation could not prove a full lowercase Git HEAD; activation remains unapplied',
    )
  }
  if (!GIT_COMMIT.test(localCommit)) {
    throw new Error(
      'Gazette activation could not prove a full lowercase Git HEAD; activation remains unapplied',
    )
  }
  if (localCommit !== expectedCommit) {
    throw new Error(
      'GAZETTE_DEPLOYMENT_COMMIT does not match the clean local candidate HEAD; Gazette activation remains unapplied',
    )
  }
}

/** Prove the exact application commit is serving before room #454 can open. */
export async function verifyGazetteDeployment(
  expected: NonNullable<MigrationRun['liveDeployment']>,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  const service = expected.service === 'showing-room' ? 'showing room' : 'Gazette'
  const commitName = expected.service === 'showing-room' ? 'SHOWING_ROOM_DEPLOYMENT_COMMIT' : 'GAZETTE_DEPLOYMENT_COMMIT'
  const response = await fetcher(`${expected.origin}/api/official`, {
    method: 'GET',
    redirect: 'error',
    cache: 'no-store',
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(10_000),
  })
  const cacheControl = response.headers.get('cache-control') ?? ''
  if (
    response.status !== 200 ||
    !/^application\/json(?:;|$)/iu.test(response.headers.get('content-type') ?? '') ||
    !cacheControl.split(',').some(value => value.trim().toLowerCase() === 'no-store')
  ) {
    throw new Error(`${service} deployment proof was not an exact no-store JSON response`)
  }
  const text = await response.text()
  if (Buffer.byteLength(text, 'utf8') > 65_536) {
    throw new Error(`${service} deployment proof response was too large`)
  }
  let body: unknown
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(`${service} deployment proof was not valid JSON`)
  }
  const deployedCommit = body && typeof body === 'object' && !Array.isArray(body)
    ? (body as Record<string, unknown>).deployment_commit
    : null
  if (deployedCommit !== expected.commit) {
    throw new Error(`${service} deployed commit did not match ${commitName}; activation remains unapplied`)
  }
}

type SnapshotResponse = Readonly<{
  snapshot?: Readonly<{
    id?: unknown
    name?: unknown
    source_branch_id?: unknown
  }>
  operations?: readonly Readonly<{ id?: unknown; status?: unknown }>[]
}>

/**
 * Prove that the preview URL belongs to the exact isolated read-write Neon branch.
 * This read-only API check finishes before a database client is created.
 */
export async function verifyPreviewDatabaseTarget(
  preview: NonNullable<MigrationRun['preview']>,
  databaseUrl: string,
  apiKey: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  if (preview.branchId === preview.productionBranchId) {
    throw new Error('preview branch must not be the production branch')
  }
  await verifyNeonDatabaseTarget(preview, databaseUrl, apiKey, 'preview', fetcher)
}

/**
 * Prove that the production connection points at the read-write compute returned
 * by Neon's project-and-branch-scoped endpoint API. No database connection or
 * mutating Neon request is made until this check succeeds.
 */
export async function verifyProductionDatabaseTarget(
  snapshot: NonNullable<MigrationRun['snapshot']>,
  databaseUrl: string,
  apiKey: string,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  await verifyNeonDatabaseTarget(snapshot, databaseUrl, apiKey, 'production', fetcher)
}

/** Create and verify a real Neon snapshot immediately before production DDL. */
export async function createProductionSnapshot(
  snapshot: NonNullable<MigrationRun['snapshot']>,
  apiKey: string,
  fetcher: typeof fetch = fetch,
  pause: (milliseconds: number) => Promise<void> = milliseconds =>
    new Promise(resolve => setTimeout(resolve, milliseconds)),
): Promise<string> {
  const base = `https://console.neon.tech/api/v2/projects/${snapshot.projectId}`
  const url = new URL(`${base}/branches/${snapshot.branchId}/snapshot`)
  url.searchParams.set('name', snapshot.name)
  const response = await fetcher(url, {
    method: 'POST',
    redirect: 'error',
    headers: {
      accept: 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
  })
  if (!response.ok) {
    throw await explainSnapshotRefusal(snapshot.projectId, apiKey, response.status, fetcher)
  }
  const created = await responseJson(response, 'Neon snapshot creation') as SnapshotResponse
  const record = created.snapshot
  if (
    !record || !isSafeIdentifier(record.id) ||
    record.name !== snapshot.name || record.source_branch_id !== snapshot.branchId
  ) {
    throw new Error('Neon did not confirm the requested production snapshot')
  }

  await Promise.all((created.operations ?? []).map(async operation => {
    if (typeof operation.id !== 'string' || !operation.id) {
      throw new Error('Neon snapshot creation returned an invalid operation')
    }
    if (operation.status === 'finished') return
    for (let attempt = 0; attempt < 30; attempt += 1) {
      if (attempt > 0) await pause(1_000)
      const status = await responseJson(await fetcher(
        `${base}/operations/${encodeURIComponent(operation.id)}`,
        {
          method: 'GET',
          redirect: 'error',
          headers: { accept: 'application/json', authorization: `Bearer ${apiKey}` },
        },
      ), 'Neon snapshot operation') as { operation?: { status?: unknown } }
      const current = status.operation?.status
      if (current === 'finished') return
      if (['failed', 'cancelled', 'skipped'].includes(String(current))) {
        throw new Error(`Neon snapshot operation ended as ${String(current)}`)
      }
    }
    throw new Error('Neon snapshot did not become ready in 30 seconds')
  }))
  return record.id
}

/** Verify the database target first, then create the production restore point. */
export async function prepareProductionMigration(
  snapshot: NonNullable<MigrationRun['snapshot']>,
  databaseUrl: string,
  apiKey: string,
  fetcher: typeof fetch = fetch,
  pause: (milliseconds: number) => Promise<void> = milliseconds =>
    new Promise(resolve => setTimeout(resolve, milliseconds)),
): Promise<string> {
  await verifyProductionDatabaseTarget(snapshot, databaseUrl, apiKey, fetcher)
  return createProductionSnapshot(snapshot, apiKey, fetcher, pause)
}

function dollarDelimiterAt(sql: string, offset: number): string | null {
  const match = sql.slice(offset).match(/^\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$/)
  return match?.[0] ?? null
}

/**
 * Split trusted migration SQL without treating semicolons inside strings,
 * comments, identifiers, or PostgreSQL dollar-quoted bodies as boundaries.
 */
export function splitSqlStatements(ddl: string): string[] {
  const statements: string[] = []
  let statement = ''
  let mode: SqlMode = 'normal'
  let blockCommentDepth = 0
  let dollarDelimiter = ''

  const finishStatement = () => {
    const trimmed = statement.trim()
    if (trimmed) statements.push(trimmed)
    statement = ''
  }

  for (let index = 0; index < ddl.length; index += 1) {
    const character = ddl[index]!
    const next = ddl[index + 1]

    if (mode === 'normal') {
      if (character === '-' && next === '-') {
        statement += '--'
        index += 1
        mode = 'line-comment'
      } else if (character === '/' && next === '*') {
        statement += '/*'
        index += 1
        blockCommentDepth = 1
        mode = 'block-comment'
      } else if (character === "'") {
        statement += character
        mode = 'single-quote'
      } else if (character === '"') {
        statement += character
        mode = 'double-quote'
      } else if (character === '$') {
        const delimiter = dollarDelimiterAt(ddl, index)
        if (delimiter) {
          statement += delimiter
          index += delimiter.length - 1
          dollarDelimiter = delimiter
          mode = 'dollar-quote'
        } else {
          statement += character
        }
      } else if (character === ';') {
        finishStatement()
      } else {
        statement += character
      }
      continue
    }

    if (mode === 'line-comment') {
      statement += character
      if (character === '\n') mode = 'normal'
      continue
    }

    if (mode === 'block-comment') {
      if (character === '/' && next === '*') {
        statement += '/*'
        index += 1
        blockCommentDepth += 1
      } else if (character === '*' && next === '/') {
        statement += '*/'
        index += 1
        blockCommentDepth -= 1
        if (blockCommentDepth === 0) mode = 'normal'
      } else {
        statement += character
      }
      continue
    }

    if (mode === 'dollar-quote') {
      if (ddl.startsWith(dollarDelimiter, index)) {
        statement += dollarDelimiter
        index += dollarDelimiter.length - 1
        dollarDelimiter = ''
        mode = 'normal'
      } else {
        statement += character
      }
      continue
    }

    statement += character
    if (mode === 'single-quote' && character === "'") {
      if (next === "'") {
        statement += next
        index += 1
      } else {
        mode = 'normal'
      }
    } else if (mode === 'double-quote' && character === '"') {
      if (next === '"') {
        statement += next
        index += 1
      } else {
        mode = 'normal'
      }
    }
  }

  if (mode === 'single-quote') throw new Error('migration SQL has an unterminated single-quoted string')
  if (mode === 'double-quote') throw new Error('migration SQL has an unterminated quoted identifier')
  if (mode === 'block-comment') throw new Error('migration SQL has an unterminated block comment')
  if (mode === 'dollar-quote') throw new Error(`migration SQL has an unterminated ${dollarDelimiter} block`)

  finishStatement()
  return statements
}

export const MIGRATION_LOCK_TIMEOUT = '5s'
export const MIGRATION_STATEMENT_TIMEOUT = '120s'

/**
 * Every transactional migration statement runs inside one transaction whose first commands
 * enforce short lock and statement time limits, so a bad deploy can neither
 * wait on nor hold a live lock indefinitely. A migration that needs different
 * limits sets its own SET LOCAL afterwards, which wins for the rest of its
 * transaction. A timeout aborts the whole transaction, so nothing partial
 * ever commits.
 */
export function prepareMigrationStatements(ddl: string): string[] {
  const statements = splitSqlStatements(ddl)
  if (statements.length === 0) throw new Error('migration contains no SQL statements')

  const beginsTransaction = /^BEGIN(?:\s+(?:WORK|TRANSACTION))?$/i.test(statements[0]!)
  const commitsTransaction = /^COMMIT(?:\s+(?:WORK|TRANSACTION))?$/i.test(statements.at(-1)!)
  if (beginsTransaction !== commitsTransaction) {
    throw new Error('migration transaction boundary is incomplete')
  }

  const runnableStatements = beginsTransaction ? statements.slice(1, -1) : statements
  if (runnableStatements.length === 0) throw new Error('migration contains no SQL statements')
  if (runnableStatements.some(statement =>
    /^(?:BEGIN|COMMIT|ROLLBACK)(?:\s+(?:WORK|TRANSACTION))?$/i.test(statement)
  )) {
    throw new Error('migration contains an unexpected transaction boundary')
  }
  if (runnableStatements.some(statement =>
    /\bCREATE\s+(?:UNIQUE\s+)?INDEX\s+CONCURRENTLY\b/i.test(statement)
  )) {
    throw new Error('concurrent index requires an explicitly allowlisted nontransactional migration')
  }

  return [
    `SET LOCAL lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`,
    `SET LOCAL statement_timeout = '${MIGRATION_STATEMENT_TIMEOUT}'`,
    ...runnableStatements,
  ]
}

export type PreparedMigrationExecution = Readonly<{
  mode: MigrationExecutionMode
  sessionStatements: readonly string[]
  statements: readonly string[]
}>

export const EVENTS_PRESENCE_INDEX_STATE_QUERY = `
  SELECT index_namespace.nspname AS index_schema,
    index_relation.relname AS index_name,
    table_namespace.nspname AS table_schema,
    table_relation.relname AS table_name,
    index_catalog.indisvalid AS valid,
    index_catalog.indisready AS ready,
    index_catalog.indisunique AS unique_index,
    access_method.amname AS access_method,
    index_catalog.indnkeyatts::integer AS key_column_count,
    index_catalog.indnatts::integer AS total_column_count,
    index_catalog.indoption::smallint[] AS options,
    index_catalog.indpred IS NULL AS unfiltered,
    ARRAY(
      SELECT pg_get_indexdef(index_relation.oid, position, true)
      FROM generate_series(1, index_catalog.indnatts) AS position
      ORDER BY position
    ) AS columns
  FROM pg_class AS index_relation
  JOIN pg_namespace AS index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  LEFT JOIN pg_index AS index_catalog
    ON index_catalog.indexrelid = index_relation.oid
  LEFT JOIN pg_am AS access_method
    ON access_method.oid = index_relation.relam
  LEFT JOIN pg_class AS table_relation
    ON table_relation.oid = index_catalog.indrelid
  LEFT JOIN pg_namespace AS table_namespace
    ON table_namespace.oid = table_relation.relnamespace
  WHERE index_namespace.nspname = 'public'
    AND index_relation.relname = 'events_actor_at_desc'
`

function exactEventsPresenceIndex(row: Readonly<Record<string, unknown>>): boolean {
  const columns = row.columns
  return row.index_schema === 'public' &&
    row.index_name === 'events_actor_at_desc' &&
    row.table_schema === 'public' &&
    row.table_name === 'events' &&
    row.unique_index === false &&
    row.access_method === 'btree' &&
    row.key_column_count === 2 &&
    row.total_column_count === 2 &&
    Array.isArray(row.options) &&
    row.options.length === 2 &&
    row.options[0] === 0 &&
    row.options[1] === 3 &&
    row.unfiltered === true &&
    Array.isArray(columns) &&
    columns.length === 2 &&
    columns[0] === 'actor' &&
    columns[1] === 'at' &&
    typeof row.valid === 'boolean' &&
    typeof row.ready === 'boolean'
}

/**
 * Keep an exact valid index untouched. A failed concurrent build is safe to
 * remove and retry; a same-named relation with any other definition fails closed.
 */
export function eventsPresenceIndexRecoveryStatements(
  rows: readonly Readonly<Record<string, unknown>>[],
  createStatement: string,
): readonly string[] {
  if (rows.length === 0) return Object.freeze([createStatement])
  if (rows.length !== 1 || !exactEventsPresenceIndex(rows[0]!)) {
    throw new Error('events_actor_at_desc conflicts with the reviewed definition')
  }
  if (rows[0]!.valid === true && rows[0]!.ready === true) return Object.freeze([])
  return Object.freeze([
    'DROP INDEX CONCURRENTLY IF EXISTS public.events_actor_at_desc',
    createStatement,
  ])
}

export const EVENTS_ROOM_KEYS_INDEX_STATEMENT =
  'CREATE INDEX CONCURRENTLY IF NOT EXISTS events_room_keys ON public.events USING gin (public.event_room_keys(detail)) WITH (fastupdate = off)'

/** The key function the room keys index stores, as the catalog holds it. */
export const EVENT_ROOM_KEYS_FUNCTION_STATE_QUERY = `
  SELECT function.provolatile::text AS volatility, function.proparallel::text AS parallel,
    function.proisstrict AS strict, pg_get_function_result(function.oid) AS result_type,
    function.prosrc AS body
  FROM pg_proc AS function
  WHERE function.oid = to_regprocedure('public.event_room_keys(jsonb)')
`

export const EVENTS_ROOM_KEYS_INDEX_STATE_QUERY = `
  SELECT index_relation.relname AS index_name,
    table_relation.relname AS table_name,
    index_catalog.indisvalid AS valid,
    index_catalog.indisready AS ready,
    pg_get_indexdef(index_relation.oid) AS definition
  FROM pg_class AS index_relation
  JOIN pg_namespace AS index_namespace
    ON index_namespace.oid = index_relation.relnamespace
  LEFT JOIN pg_index AS index_catalog
    ON index_catalog.indexrelid = index_relation.oid
  LEFT JOIN pg_class AS table_relation
    ON table_relation.oid = index_catalog.indrelid
  WHERE index_namespace.nspname = 'public'
    AND index_relation.relname = 'events_room_keys'
`

// pg_get_indexdef names the function with its schema only when public is not on the
// session's search path; both spellings are the one reviewed index.
const EVENTS_ROOM_KEYS_INDEX_DEFINITIONS: readonly string[] = Object.freeze([
  "CREATE INDEX events_room_keys ON public.events USING gin (event_room_keys(detail)) WITH (fastupdate=off)",
  "CREATE INDEX events_room_keys ON public.events USING gin (public.event_room_keys(detail)) WITH (fastupdate=off)",
])

/** The function body the reviewed function migration installs, between its dollar quotes. */
export function reviewedEventRoomKeysBody(functionDdl: string): string {
  const quote = '$event_room_keys$'
  const start = functionDdl.indexOf(quote)
  const end = start < 0 ? -1 : functionDdl.indexOf(quote, start + quote.length)
  if (start < 0 || end < 0) throw new Error('the room keys function migration has no reviewed function body')
  return functionDdl.slice(start + quote.length, end)
}

/**
 * The room keys index is built only over the reviewed key function: immutable, parallel
 * safe, strict, returning text[], with the reviewed body. Anything else stops before the
 * build, because the index would store keys by a rule nobody reviewed.
 */
export function assertReviewedEventRoomKeysFunction(
  rows: readonly Readonly<Record<string, unknown>>[],
  reviewedBody: string,
): void {
  if (rows.length !== 1) {
    throw new Error('run the event-room-keys-function migration first: public.event_room_keys(jsonb) is missing')
  }
  const row = rows[0]!
  if (row.volatility !== 'i' || row.parallel !== 's' || row.strict !== true || row.result_type !== 'text[]') {
    throw new Error('public.event_room_keys(jsonb) must be immutable, parallel safe, strict and return text[]')
  }
  if (row.body !== reviewedBody) {
    throw new Error('public.event_room_keys(jsonb) does not match the reviewed function body')
  }
}

/**
 * Keep an exact valid room keys index untouched. A failed concurrent build is safe to
 * remove and retry; a same-named relation with any other definition fails closed.
 */
export function eventsRoomKeysIndexRecoveryStatements(
  rows: readonly Readonly<Record<string, unknown>>[],
  createStatement: string,
): readonly string[] {
  if (rows.length === 0) return Object.freeze([createStatement])
  const row = rows[0]!
  if (
    rows.length !== 1 || row.index_name !== 'events_room_keys' || row.table_name !== 'events'
    || typeof row.valid !== 'boolean' || typeof row.ready !== 'boolean'
    || !EVENTS_ROOM_KEYS_INDEX_DEFINITIONS.includes(String(row.definition))
  ) {
    throw new Error('events_room_keys conflicts with the reviewed definition')
  }
  if (row.valid === true && row.ready === true) return Object.freeze([])
  return Object.freeze([
    'DROP INDEX CONCURRENTLY IF EXISTS public.events_room_keys',
    createStatement,
  ])
}

function normalizedExecutableStatement(statement: string): string {
  return statement
    .replace(/^\s*--.*$/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
}

/**
 * Select transaction semantics by the exact reviewed migration filename.
 * No SQL content or caller flag can opt another migration out of atomic execution.
 */
export function prepareMigrationExecution(
  migrationFile: MigrationFile,
  ddl: string,
): PreparedMigrationExecution {
  if (!NONTRANSACTIONAL_MIGRATION_FILES.has(migrationFile)) {
    return Object.freeze({
      mode: 'transactional',
      sessionStatements: Object.freeze([]),
      statements: Object.freeze(prepareMigrationStatements(ddl)),
    })
  }

  const statements = splitSqlStatements(ddl)
  const executableStatements = statements
    .map(normalizedExecutableStatement)
    .filter(Boolean)
  if (migrationFile === EVENTS_PRESENCE_INDEX_MIGRATION_FILE) {
    const expected =
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS events_actor_at_desc ON public.events (actor, at DESC)'
    if (executableStatements.length !== 1 || executableStatements[0] !== expected) {
      throw new Error('events presence index migration does not match the reviewed concurrent-index statement')
    }
  } else if (migrationFile === EVENTS_ROOM_KEYS_INDEX_MIGRATION_FILE) {
    if (executableStatements.length !== 1 || executableStatements[0] !== EVENTS_ROOM_KEYS_INDEX_STATEMENT) {
      throw new Error('events room keys index migration does not match the reviewed concurrent-index statement')
    }
  } else {
    const expected = [
      'CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public',
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS notes_public_search_words ON public.notes USING GIN (to_tsvector('simple', body))",
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS notes_public_search_phrase ON public.notes USING GIN (lower(body) public.gin_trgm_ops)',
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS things_public_search_words_active ON public.things USING GIN (to_tsvector('simple', name || ' ' || body)) WHERE withdrawn_at IS NULL",
      "CREATE INDEX CONCURRENTLY IF NOT EXISTS things_public_search_phrase_active ON public.things USING GIN (lower(name || ' ' || body) public.gin_trgm_ops) WHERE withdrawn_at IS NULL",
      'CREATE INDEX CONCURRENTLY IF NOT EXISTS place_name_history_name_search ON public.place_name_history USING GIN (lower(name) public.gin_trgm_ops)',
    ]
    if (
      executableStatements.length !== expected.length ||
      executableStatements.some((statement, index) => statement !== expected[index])
    ) {
      throw new Error('public search index migration does not match the reviewed extension and concurrent-index statements')
    }
  }

  return Object.freeze({
    mode: 'nontransactional',
    sessionStatements: Object.freeze([
      `SET lock_timeout = '${MIGRATION_LOCK_TIMEOUT}'`,
      `SET statement_timeout = '${MIGRATION_STATEMENT_TIMEOUT}'`,
    ]),
    statements: Object.freeze([...statements]),
  })
}

async function applyEventsPresenceIndexMigration(
  client: Client,
  createStatement: string,
): Promise<number> {
  const before = await client.query(EVENTS_PRESENCE_INDEX_STATE_QUERY)
  const recoveryStatements = eventsPresenceIndexRecoveryStatements(
    before.rows as readonly Record<string, unknown>[],
    createStatement,
  )
  for (const statement of recoveryStatements) await client.query(statement)

  const after = await client.query(EVENTS_PRESENCE_INDEX_STATE_QUERY)
  if (eventsPresenceIndexRecoveryStatements(
    after.rows as readonly Record<string, unknown>[],
    createStatement,
  ).length !== 0) {
    throw new Error('events_actor_at_desc did not become valid and ready')
  }
  return recoveryStatements.length
}

async function applyEventsRoomKeysIndexMigration(
  client: Client,
  createStatement: string,
): Promise<number> {
  const reviewedBody = reviewedEventRoomKeysBody(readFileSync(
    new URL(`../${EVENT_ROOM_KEYS_FUNCTION_MIGRATION_FILE}`, import.meta.url), 'utf8'))
  const installed = await client.query(EVENT_ROOM_KEYS_FUNCTION_STATE_QUERY)
  assertReviewedEventRoomKeysFunction(installed.rows as readonly Record<string, unknown>[], reviewedBody)
  const before = await client.query(EVENTS_ROOM_KEYS_INDEX_STATE_QUERY)
  const recoveryStatements = eventsRoomKeysIndexRecoveryStatements(
    before.rows as readonly Record<string, unknown>[],
    createStatement,
  )
  for (const statement of recoveryStatements) await client.query(statement)

  const after = await client.query(EVENTS_ROOM_KEYS_INDEX_STATE_QUERY)
  if (eventsRoomKeysIndexRecoveryStatements(
    after.rows as readonly Record<string, unknown>[],
    createStatement,
  ).length !== 0) {
    throw new Error('events_room_keys did not become valid and ready')
  }
  return recoveryStatements.length
}

async function applyPublicSearchIndexMigration(
  client: Client,
  statements: readonly string[],
): Promise<number> {
  const extensionStatement = statements[0]!
  const createStatements = statements.slice(1)
  await client.query(extensionStatement)
  const extension = await client.query(PUBLIC_SEARCH_EXTENSION_STATE_QUERY)
  if (
    extension.rows.length !== 1 ||
    extension.rows[0]?.extension_schema !== 'public'
  ) {
    throw new Error('pg_trgm must be installed in the public schema')
  }

  const before = await client.query(PUBLIC_SEARCH_INDEX_STATE_QUERY, [PUBLIC_SEARCH_INDEX_NAMES])
  const recoveryStatements = publicSearchIndexRecoveryStatements(
    before.rows as readonly Record<string, unknown>[],
    createStatements,
  )
  for (const statement of recoveryStatements) await client.query(statement)

  const after = await client.query(PUBLIC_SEARCH_INDEX_STATE_QUERY, [PUBLIC_SEARCH_INDEX_NAMES])
  if (publicSearchIndexRecoveryStatements(
    after.rows as readonly Record<string, unknown>[],
    createStatements,
  ).length !== 0) {
    throw new Error('public search indexes did not all become valid and ready')
  }
  return 1 + recoveryStatements.length
}

export async function applyMigration(
  databaseUrl: string,
  migrationFile: MigrationFile,
  ddl: string,
): Promise<number> {
  const execution = prepareMigrationExecution(migrationFile, ddl)
  if (execution.mode === 'nontransactional') {
    const client = new Client({ connectionString: databaseUrl })
    await client.connect()
    try {
      for (const statement of execution.sessionStatements) {
        await client.query(statement)
      }
      if (migrationFile === EVENTS_PRESENCE_INDEX_MIGRATION_FILE) {
        return await applyEventsPresenceIndexMigration(client, execution.statements[0]!)
      }
      if (migrationFile === EVENTS_ROOM_KEYS_INDEX_MIGRATION_FILE) {
        return await applyEventsRoomKeysIndexMigration(client, execution.statements[0]!)
      }
      return await applyPublicSearchIndexMigration(client, execution.statements)
    } finally {
      await client.end()
    }
  }

  const sql = neon(databaseUrl)
  await sql.transaction(transaction =>
    execution.statements.map(statement => transaction.query(statement)),
  )
  return execution.statements.length
}

type MigrationOperations = Readonly<{
  verifyGazetteLocalCandidate: (expectedCommit: string) => void | Promise<void>
  verifyGazetteDeployment: (
    expected: NonNullable<MigrationRun['liveDeployment']>,
  ) => Promise<void>
  verifyPreviewDatabaseTarget: (
    preview: NonNullable<MigrationRun['preview']>,
    databaseUrl: string,
    apiKey: string,
  ) => Promise<void>
  prepareProductionMigration: (
    snapshot: NonNullable<MigrationRun['snapshot']>,
    databaseUrl: string,
    apiKey: string,
  ) => Promise<string>
  applyMigration: (
    databaseUrl: string,
    migrationFile: MigrationFile,
    ddl: string,
  ) => Promise<number>
  capManualSnapshots: (
    snapshot: NonNullable<MigrationRun['snapshot']>,
    justMadeId: string,
    apiKey: string,
  ) => Promise<string>
}>

const SNAPSHOT_CAP_UNEXPECTED =
  'snapshot cap NOT applied: the trim stopped unexpectedly; nothing more was deleted; ' +
  'the migration result above is unaffected'

const DEFAULT_MIGRATION_OPERATIONS: MigrationOperations = Object.freeze({
  verifyGazetteLocalCandidate,
  verifyGazetteDeployment,
  verifyPreviewDatabaseTarget,
  prepareProductionMigration,
  applyMigration,
  capManualSnapshots: (snapshot, justMadeId, apiKey) =>
    applyCeremonySnapshotCap({ snapshot, justMadeId, apiKey }),
})

/** Trim manual snapshots after the migration; a failed trim never fails the ceremony. */
async function capAfterMigration(
  operations: MigrationOperations,
  snapshot: NonNullable<MigrationRun['snapshot']>,
  justMadeId: string,
  apiKey: string,
): Promise<string> {
  try {
    return await operations.capManualSnapshots(snapshot, justMadeId, apiKey)
  } catch {
    return SNAPSHOT_CAP_UNEXPECTED
  }
}

/**
 * Run one resolved migration. Gazette activation first binds the source and DDL
 * to a clean local candidate, then proves the application once before target
 * preparation and again after it; the second live proof is the last awaited
 * operation before the room-opening DDL starts. A production run trims manual
 * snapshots to the cap only after its own snapshot is made and its DDL applied.
 */
export async function executeMigrationRun(
  run: MigrationRun,
  ddl: string,
  apiKey: string,
  operations: MigrationOperations = DEFAULT_MIGRATION_OPERATIONS,
): Promise<Readonly<{ statementCount: number; snapshotId?: string; snapshotCap?: string }>> {
  if (run.liveDeployment) {
    try {
      await operations.verifyGazetteLocalCandidate(run.liveDeployment.commit)
    } catch (error) {
      if (run.liveDeployment.service === 'showing-room' && error instanceof Error) {
        throw new Error(error.message.replaceAll('Gazette', 'showing room').replaceAll('GAZETTE_DEPLOYMENT_COMMIT', 'SHOWING_ROOM_DEPLOYMENT_COMMIT'))
      }
      throw error
    }
    await operations.verifyGazetteDeployment(run.liveDeployment)
  }

  let snapshotId: string | undefined
  if (run.target === 'preview') {
    await operations.verifyPreviewDatabaseTarget(run.preview!, run.databaseUrl, apiKey)
  } else if (run.target === 'production') {
    snapshotId = await operations.prepareProductionMigration(
      run.snapshot!,
      run.databaseUrl,
      apiKey,
    )
  }

  if (run.liveDeployment) {
    await operations.verifyGazetteDeployment(run.liveDeployment)
  }
  const deploymentCommit = run.liveDeployment?.service === 'showing-room' ? run.liveDeployment.commit : null
  if (run.migrationFile === 'db/migrations/20261027_showing_room_activation.sql'
    && (!deploymentCommit || !GIT_COMMIT.test(deploymentCommit) || !/^BEGIN;/u.test(ddl))) {
    throw new Error('showing room activation requires its verified deployment and reviewed transaction file')
  }
  const reviewedDdl = deploymentCommit
    ? ddl.replace(/^BEGIN;/u, `BEGIN;\nSELECT set_config('showing_room.verified_commit', '${deploymentCommit}', true);`)
    : ddl
  const statementCount = await operations.applyMigration(
    run.databaseUrl,
    run.migrationFile,
    reviewedDdl,
  )
  if (snapshotId === undefined) return Object.freeze({ statementCount })
  const snapshotCap = await capAfterMigration(operations, run.snapshot!, snapshotId, apiKey)
  return Object.freeze({ statementCount, snapshotId, snapshotCap })
}

async function main(): Promise<void> {
  const run = resolveMigrationRun(process.argv.slice(2), process.env)
  const ddl = readFileSync(new URL(`../${run.migrationFile}`, import.meta.url), 'utf8')
  const result = await executeMigrationRun(
    run,
    ddl,
    process.env.NEON_API_KEY ?? '',
  )
  if (run.liveDeployment) {
    console.log(
      `verified clean local ${run.liveDeployment.service === 'showing-room' ? 'showing room' : 'Gazette'} candidate and live application commit ${run.liveDeployment.commit} before and after database preparation`,
    )
  }
  if (run.target === 'preview') {
    console.log('verified isolated preview database target')
  } else if (run.target === 'production') {
    console.log(`verified production snapshot ${result.snapshotId}`)
  }
  console.log(`applied ${result.statementCount} statements from ${run.migrationFile} to ${run.target}`)
  if (result.snapshotCap) console.log(result.snapshotCap)
}

const entrypoint = process.argv[1]
if (entrypoint && import.meta.url === pathToFileURL(entrypoint).href) {
  main().catch(error => {
    console.error(error instanceof Error ? error.message : 'migration failed')
    process.exitCode = 1
  })
}
