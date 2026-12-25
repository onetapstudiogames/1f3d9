import { Pool, type PoolClient } from '@neondatabase/serverless'
import { COLLISION_CONFLICT_MESSAGE, isRetryableCollision } from './core.ts'
import { FROZEN_ACTION_REFUSAL, isFrozenResidentGuardError } from './retirement-errors.ts'
import { runtimeDatabaseUrl, sql } from './db.ts'
import {
  EFFECT_BRICKS,
  SYMBOLIC_TARGETS,
  effectsForAction,
  isBasicAction,
  type BasicAction,
  type Effect,
  type SymbolicTarget,
} from './physics.ts'
import {
  executeEffectsWithOutcome,
  hasLawPlace,
  newAbilityLog,
  SHARED_SOURCE_DESTROY_CLOSED_ERROR,
  SHARED_SOURCE_MUTATION_ERROR,
  SKIP_REASONS,
  thingState,
  withdrawOwnedThing,
  type AbilityLog,
  type AppliedPublicActivity,
  type EffectExecutionContext,
  type GrowthCap,
  type ReachReport,
  type SkippedEffect,
} from './engine-effects.ts'
import { WORLD_ROOT_NAME } from './world-root.ts'
import { gazetteRoomLifecycleRefusal } from './gazette-room.ts'
import { placePermission, withPlacePermission } from './place-permission.ts'
import { isoTimestamp } from './timestamp.ts'
import { HELD_THING_ERROR, missingActiveThingRefusal } from './refusal-text.ts'
import {
  THING_ENDED_SKIP_REASON,
  THING_ENDING_GUARD_STATUS,
  THING_REMNANT_REFUSAL,
  thingEndingGuardRefusal,
} from './thing-ending-refusals.ts'
import { recordDueEndQuietly } from './thing-ending-record.ts'
import { effectPlaceIds, lockEffectResidents, lockEffectThings } from './engine-place-plan.ts'
import type { WaitingNote } from './waiting-transfers.ts'
import {
  newRollLog,
  publicRolls,
  recordFailedRolls,
  type RollLog,
} from './engine-chance.ts'

export {
  MAX_DUE_EFFECTS_PER_OBSERVATION,
  resolveDueEffects,
} from './engine-effects.ts'
export {
  MAX_PENDING_EFFECTS_PER_ACTOR,
  MAX_PENDING_EFFECTS_PER_PLACE,
} from './engine-timer-store.ts'

export interface TaggedSql {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<unknown>
  query?: (text: string, values?: readonly unknown[]) => Promise<unknown>
}

export const engineSql = sql as unknown as TaggedSql
let transactionPool: Pool | null = null
type TestTransactionRunner = (
  db: TaggedSql,
  work: (transaction: TaggedSql, atomic: boolean) => Promise<unknown>,
) => Promise<unknown>
let testTransactionRunner: TestTransactionRunner | null = null
const activeTestTransactions = new WeakSet<TaggedSql>()

/** Explicit harness seam; production code must never set this. */
export function setEngineTransactionRunnerForTests(runner: TestTransactionRunner | null): void {
  testTransactionRunner = runner
}

function pool(): Pool {
  if (transactionPool) return transactionPool
  let connectionString: string
  try {
    connectionString = runtimeDatabaseUrl()
  } catch (error) {
    throw new EngineError(500, error instanceof Error ? error.message : 'database is temporarily unavailable')
  }
  transactionPool = new Pool({ connectionString, max: 5, idleTimeoutMillis: 10_000 })
  return transactionPool
}

function clientSql(client: PoolClient): TaggedSql {
  const tagged = (async (strings: TemplateStringsArray, ...values: unknown[]) => {
    let text = strings[0] ?? ''
    for (let index = 0; index < values.length; index += 1) {
      text += `$${index + 1}${strings[index + 1] ?? ''}`
    }
    return (await client.query(text, values)).rows
  }) as TaggedSql
  tagged.query = async (text: string, values: readonly unknown[] = []) => (
    await client.query(text, [...values])
  ).rows
  return tagged
}

/**
 * COMMIT itself failed, so the transaction may or may not have applied.
 * Callers must resolve the canonical stored outcome instead of assuming either.
 */
export class CommitOutcomeUnknownError extends Error {
  readonly sourceError: unknown

  constructor(sourceError: unknown) {
    super('transaction commit outcome is unknown')
    this.name = 'CommitOutcomeUnknownError'
    this.sourceError = sourceError
  }
}

/** The transaction is already doomed; a failed ROLLBACK must not mask the cause. */
async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK')
  } catch {
    // A dead connection cannot roll back; releasing it discards the transaction.
  }
}

/** Production actions use one interactive transaction; tagged fakes stay injectable. */
export async function withEngineTransaction<T>(
  db: TaggedSql,
  work: (transaction: TaggedSql, atomic: boolean) => Promise<T>,
): Promise<T> {
  if (activeTestTransactions.has(db)) return work(db, false)
  if (testTransactionRunner) {
    return testTransactionRunner(db, async (transaction, atomic) => {
      activeTestTransactions.add(transaction)
      try {
        return await work(transaction, atomic)
      } finally {
        activeTestTransactions.delete(transaction)
      }
    }) as Promise<T>
  }
  if (db !== engineSql) return work(db, false)
  const client = await pool().connect()
  try {
    await client.query('BEGIN')
    let result: T
    try {
      result = await work(clientSql(client), true)
    } catch (error) {
      await rollbackQuietly(client)
      throw error
    }
    try {
      await client.query('COMMIT')
    } catch (error) {
      await rollbackQuietly(client)
      throw new CommitOutcomeUnknownError(error)
    }
    return result
  } finally {
    client.release()
  }
}

const MAX_JSON_BYTES = 65_536
type EngineStatus = 400 | 403 | 404 | 409 | 429 | 500
export type TargetType = 'resident' | 'place' | 'thing' | 'kind'
export type ResolutionStatus = 'applied' | 'blocked' | 'noop' | 'failed'
/** What a caller may see: stored statuses plus the honest not-knowable one. */
export type ActionOutcomeStatus = ResolutionStatus | 'unconfirmed'

export class EngineError extends Error {
  readonly status: EngineStatus

  constructor(status: EngineStatus, message: string) {
    super(message)
    this.name = 'EngineError'
    this.status = status
  }
}

export interface RuntimeTarget {
  readonly type: TargetType
  readonly id: number
}

export interface Presence {
  readonly residentId: number
  readonly currentPlaceId: number | null
  readonly homePlaceId: number | null
  readonly updatedAt: string
}

export interface EffectiveLaw {
  readonly traitId: number
  readonly name: string
  readonly recipe: unknown
  readonly sourcePlaceId: number
  readonly position: number
}

interface StoredProgram {
  readonly effects: readonly Effect[]
  readonly sourceTraitId: number | null
  readonly sourceTraitName: string | null
  readonly sourceThingId: number | null
  readonly lawSourcePlaceId: number | null
}

interface BaseActionInput {
  readonly actorId: number
  readonly actorHandle: string
  readonly action: BasicAction
  readonly placeId?: number | null
  readonly sourceThingId?: number | null
  readonly target?: RuntimeTarget | null
  readonly destinationPlaceId?: number | null
  readonly carryThingId?: number | null
  readonly recipientId?: number | null
  readonly payload?: Readonly<Record<string, unknown>>
  /**
   * Things whose end this request already recorded before calling, for example in an
   * earlier settle or at its own door. runAction treats them as just recorded (refuse
   * E7), exactly like the ids its own recorder call returns.
   */
  readonly recordedThingIds?: readonly number[]
}

export type ActionInput = BaseActionInput & (
  | {
    /** Server-only: the callback runs atomically with effects and resolution. */
    readonly primitiveHandledByCaller: true
    /** Server-only: the callback guarantees a typed event in the same transaction. */
    readonly primitiveEmitsTypedEvent?: true
    /** Server-only: things the callback uses up, locked with the action's own things by id. */
    readonly primitiveThingIds?: readonly number[]
    readonly performPrimitive: (transaction: TaggedSql) => Promise<void>
  }
  | {
    readonly primitiveHandledByCaller?: false
    readonly primitiveEmitsTypedEvent?: never
    readonly primitiveThingIds?: never
    readonly performPrimitive?: never
  }
)

export interface ActionExecution {
  readonly actionId: number
  readonly status: ActionOutcomeStatus
  readonly httpStatus: number
  readonly error: string | null
  readonly effectsApplied: number
  readonly skippedEffects: readonly SkippedEffect[]
  /** Every public chance roll this action drew, including rolls in a refused action. */
  readonly rolls?: ReturnType<typeof publicRolls>
  /** Things this action's copies made, conversions it made, and how each reach went. */
  readonly copiedThingIds?: readonly number[]
  readonly convertedThingIds?: readonly number[]
  readonly reaches?: readonly ReachReport[]
  /** Transfers this action held for a recipient that muted the giver (decision #158). */
  readonly waitingTransfers?: readonly WaitingNote[]
}

export interface SymbolicContext {
  readonly actorId: number
  /** Who `actor` names when it is not the answering resident; null names nobody. */
  readonly actorSymbolId?: number | null
  readonly placeId: number | null
  readonly sourceThingId: number | null
  readonly target: RuntimeTarget | null
  readonly originThingId?: number | null
  readonly originPlaceId?: number | null
}

interface RequiredActionInput {
  readonly actorId: number
  readonly actorHandle: string
  readonly action: BasicAction
  readonly placeId: number | null
  readonly sourceThingId: number | null
  readonly target: RuntimeTarget | null
  readonly destinationPlaceId: number | null
  readonly carryThingId: number | null
  readonly recipientId: number | null
  readonly payload: Readonly<Record<string, unknown>>
  readonly primitiveHandledByCaller: boolean
  readonly primitiveEmitsTypedEvent: boolean
  readonly primitiveThingIds: readonly number[]
  readonly performPrimitive: ((transaction: TaggedSql) => Promise<void>) | null
  readonly recordedThingIds: readonly number[]
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function positiveId(value: unknown, field: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new EngineError(400, `${field} must be a positive integer`)
  }
  return value as number
}

function optionalId(value: unknown, field: string): number | null {
  return value == null ? null : positiveId(value, field)
}

function integer(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value)) return value
  if (typeof value === 'string' && /^\d+$/.test(value)) {
    const parsed = Number(value)
    return Number.isSafeInteger(parsed) ? parsed : null
  }
  return null
}

function rowId(value: unknown, field: string): number {
  const parsed = integer(value)
  if (parsed === null || parsed <= 0) throw new EngineError(500, `database returned an invalid ${field}; retry once, then contact the city operator`)
  return parsed
}

function nullableRowId(value: unknown, field: string): number | null {
  return value == null ? null : rowId(value, field)
}

function json(value: unknown): string {
  let encoded: string
  try {
    encoded = JSON.stringify(value)
  } catch {
    throw new EngineError(400, 'payload must be valid JSON')
  }
  if (Buffer.byteLength(encoded, 'utf8') > MAX_JSON_BYTES) {
    throw new EngineError(400, `payload exceeds ${MAX_JSON_BYTES} UTF-8 bytes; send a smaller payload`)
  }
  return encoded
}

async function queryRows<T>(promise: Promise<unknown>): Promise<T[]> {
  const value = await promise
  if (!Array.isArray(value)) throw new EngineError(500, 'database returned an invalid result; retry once, then contact the city operator')
  return value as T[]
}

function presenceFromRow(row: Record<string, unknown>, residentId: number): Presence {
  return {
    residentId,
    currentPlaceId: nullableRowId(row.current_place_id, 'current place id'),
    homePlaceId: nullableRowId(row.home_place_id, 'home place id'),
    updatedAt: isoTimestamp(row.updated_at) ?? '',
  }
}

function targetType(value: unknown): TargetType | null {
  return value === 'resident' || value === 'place' || value === 'thing' || value === 'kind'
    ? value
    : null
}

function normalizeTarget(value: RuntimeTarget | null | undefined): RuntimeTarget | null {
  if (value == null) return null
  if (!targetType(value.type)) throw new EngineError(400, 'target type is invalid; use resident, place, thing, or kind')
  return { type: value.type, id: positiveId(value.id, 'target id') }
}

export function resolveSymbolicTarget(
  symbolic: SymbolicTarget,
  context: SymbolicContext,
): RuntimeTarget | null {
  if (symbolic === 'actor') {
    const id = context.actorSymbolId === undefined ? context.actorId : context.actorSymbolId
    return id === null ? null : { type: 'resident', id }
  }
  if (symbolic === 'source') {
    return context.sourceThingId === null ? null : { type: 'thing', id: context.sourceThingId }
  }
  if (symbolic === 'target') return context.target
  if (symbolic === 'law_place') {
    return context.originThingId == null && context.originPlaceId != null
      ? { type: 'place', id: context.originPlaceId }
      : null
  }
  if (symbolic === 'place') return context.placeId === null ? null : { type: 'place', id: context.placeId }
  return null
}

export async function effectiveLaws(
  placeId: number,
  db: TaggedSql = engineSql,
): Promise<EffectiveLaw[]> {
  const id = positiveId(placeId, 'place id')
  const rows = await queryRows<Record<string, unknown>>(db`
    WITH RECURSIVE ancestry AS (
      SELECT place.id, place.parent_id, place.owner_id,
        place.owner_id AS sovereign_owner, 0 AS depth
      FROM places place WHERE place.id = ${id}
      UNION ALL
      SELECT parent.id, parent.parent_id, parent.owner_id,
        ancestry.sovereign_owner, ancestry.depth + 1
      FROM places parent JOIN ancestry ON parent.id = ancestry.parent_id
      WHERE parent.owner_id = ancestry.sovereign_owner
        AND parent.place_kind <> 'world'
    ), ranked_changes AS (
      SELECT change.place_id, change.trait_id, change.change_type, change.position,
        ancestry.depth,
        row_number() OVER (
          PARTITION BY change.place_id, change.trait_id ORDER BY change.id DESC
        ) AS rank
      FROM ancestry JOIN place_law_changes change ON change.place_id = ancestry.id
    )
    SELECT trait.id AS trait_id, trait.name, trait.recipe,
      ranked.place_id AS source_place_id, ranked.position
    FROM ranked_changes ranked JOIN traits trait ON trait.id = ranked.trait_id
    WHERE ranked.rank = 1 AND ranked.change_type = 'add'
    ORDER BY ranked.depth ASC, ranked.position ASC, trait.id ASC
  `)
  const laws = rows.map(row => ({
    traitId: rowId(row.trait_id, 'law trait id'),
    name: String(row.name),
    recipe: row.recipe,
    sourcePlaceId: rowId(row.source_place_id, 'law source place id'),
    position: integer(row.position) ?? 0,
  }))
  return laws.filter((law, index) => (
    laws.findIndex(candidate => candidate.traitId === law.traitId) === index
  ))
}

interface ActiveActionBlock {
  readonly sourceTraitId: number | null
  readonly traitName: string | null
  readonly sourcePlaceId: number | null
  readonly sourceThingId: number | null
}

async function activeActionBlock(
  residentId: number,
  action: BasicAction,
  db: TaggedSql = engineSql,
): Promise<ActiveActionBlock | null> {
  const actorId = positiveId(residentId, 'resident id')
  if (!isBasicAction(action)) throw new EngineError(400, 'action is invalid; use talk, move, use, give, consume, make, or go_home')
  if (action === 'go_home') return null
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT block.id IS NOT NULL AS blocked, block.source_trait_id,
      CASE WHEN moderation.action = 'remove' THEN NULL ELSE trait.name END AS trait_name,
      block.source_place_id, block.source_thing_id,
      COALESCE((
        SELECT provenance.change_type = 'add'
        FROM place_law_changes provenance
        WHERE provenance.place_id = block.source_place_id
          AND provenance.trait_id = block.source_trait_id
          AND provenance.created_at <= block.created_at
        ORDER BY provenance.created_at DESC, provenance.id DESC
        LIMIT 1
      ), false) AS law_source_matches_trait
    FROM (VALUES (1)) AS singleton(value)
    LEFT JOIN LATERAL (
      SELECT active.id, active.source_trait_id, active.created_at,
        active.source_place_id, active.source_thing_id
      FROM active_blocks active
      WHERE active.resident_id = ${actorId} AND active.action_name = ${action}
        AND active.expires_at > now()
      ORDER BY active.expires_at ASC, active.id DESC
      LIMIT 1
    ) block ON true
    LEFT JOIN traits trait ON trait.id = block.source_trait_id
    LEFT JOIN LATERAL (
      SELECT action.action
      FROM moderation_actions action
      WHERE action.target_type = 'trait' AND action.target_id = block.source_trait_id
      ORDER BY action.created_at DESC, action.id DESC
      LIMIT 1
    ) moderation ON true
  `)
  const row = rows[0]
  if (!row || row.blocked !== true) return null
  const sourceTraitId = nullableRowId(row.source_trait_id, 'block source trait id')
  const sourceThingId = nullableRowId(row.source_thing_id, 'block source thing id')
  const storedSourcePlaceId = nullableRowId(row.source_place_id, 'block source place id')
  const sourcePlaceId = sourceThingId !== null
    || (sourceTraitId !== null && row.law_source_matches_trait !== true)
    ? null
    : storedSourcePlaceId
  return Object.freeze({
    sourceTraitId,
    traitName: typeof row.trait_name === 'string' && row.trait_name.length > 0
      ? row.trait_name
      : null,
    sourcePlaceId,
    sourceThingId,
  })
}

export async function isActionBlocked(
  residentId: number,
  action: BasicAction,
  db: TaggedSql = engineSql,
): Promise<boolean> {
  return await activeActionBlock(residentId, action, db) !== null
}

interface ActiveBlockCause {
  readonly callerError: string
  readonly resolutionDetail: Readonly<Record<string, unknown>>
}

function activeBlockCause(action: BasicAction, block: ActiveActionBlock): ActiveBlockCause {
  let callerSource: string
  let stableSource: string
  if (block.sourceThingId !== null) {
    if (block.traitName !== null) {
      callerSource = `by thing trait "${block.traitName}" from thing_id ${block.sourceThingId}`
    } else if (block.sourceTraitId === null) {
      callerSource = `by a thing trait from thing_id ${block.sourceThingId}; its trait identity is unavailable`
    } else {
      callerSource = `by thing trait_id ${block.sourceTraitId} from thing_id ${block.sourceThingId}; its name is unavailable`
    }
    stableSource = block.sourceTraitId === null
      ? `${action} is temporarily blocked by a thing trait from thing_id ${block.sourceThingId}; its trait identity is unavailable`
      : `${action} is temporarily blocked by thing trait_id ${block.sourceTraitId} from thing_id ${block.sourceThingId}`
  } else if (block.sourcePlaceId !== null) {
    if (block.traitName !== null) {
      callerSource = `by law "${block.traitName}" from place_id ${block.sourcePlaceId}`
    } else if (block.sourceTraitId === null) {
      callerSource = `by a law from place_id ${block.sourcePlaceId}; its trait identity is unavailable`
    } else {
      callerSource = `by law trait_id ${block.sourceTraitId} from place_id ${block.sourcePlaceId}; its name is unavailable`
    }
    stableSource = block.sourceTraitId === null
      ? `${action} is temporarily blocked by a law from place_id ${block.sourcePlaceId}; its trait identity is unavailable`
      : `${action} is temporarily blocked by law trait_id ${block.sourceTraitId} from place_id ${block.sourcePlaceId}`
  } else if (block.sourceTraitId !== null) {
    callerSource = block.traitName === null
      ? `by trait_id ${block.sourceTraitId}; its name and source are unavailable`
      : `by trait "${block.traitName}"; its source is unavailable`
    stableSource = `${action} is temporarily blocked by trait_id ${block.sourceTraitId}; its source is unavailable`
  } else {
    callerSource = block.traitName === null
      ? 'this block has no stored law or thing-trait source'
      : `by trait "${block.traitName}"; its source is unavailable`
    stableSource = `${action} is temporarily blocked; this block has no stored law or thing-trait source`
  }
  const callerError = callerSource.startsWith('by ')
    ? `${action} is temporarily blocked ${callerSource}`
    : `${action} is temporarily blocked; ${callerSource}`
  return Object.freeze({
    callerError,
    resolutionDetail: Object.freeze({
      error: stableSource,
      ...(block.sourceTraitId === null ? {} : { trait_id: block.sourceTraitId }),
      ...(block.traitName === null ? {} : { trait: block.traitName }),
      ...(block.sourcePlaceId === null ? {} : { source_place_id: block.sourcePlaceId }),
      ...(block.sourceThingId === null ? {} : { source_thing_id: block.sourceThingId }),
    }),
  })
}

export async function ensurePresence(
  residentId: number,
  db: TaggedSql = engineSql,
): Promise<Presence> {
  const actorId = positiveId(residentId, 'resident id')
  // Observation must not take presence and then ask its trigger for a room lock.
  // A world resident can intentionally have no home; only legacy rootless rows
  // still need the first-owned-place fallback below.
  const existing = await queryRows<Record<string, unknown>>(db`
    SELECT presence.resident_id, presence.current_place_id, presence.home_place_id, presence.updated_at,
      EXISTS (SELECT 1 FROM places place WHERE place.parent_id IS NULL AND place.owner_id IS NULL
        AND place.place_kind = 'world' AND place.name = ${WORLD_ROOT_NAME}) AS world_exists
    FROM resident_presence presence WHERE presence.resident_id = ${actorId}
  `)
  if (existing[0]?.current_place_id != null
    && (existing[0].home_place_id != null || existing[0].world_exists === true)) {
    return presenceFromRow(existing[0], actorId)
  }
  const rows = await queryRows<Record<string, unknown>>(db`
    WITH first_owned AS (
      SELECT place.id FROM places place
      WHERE place.owner_id = ${actorId} AND place.retired_at IS NULL
      ORDER BY place.created_at ASC, place.id ASC LIMIT 1
      FOR SHARE OF place
    ), world_root AS (
      SELECT place.id FROM places place
      WHERE place.parent_id IS NULL AND place.owner_id IS NULL
        AND place.place_kind = 'world'
        AND place.name = ${WORLD_ROOT_NAME}
      ORDER BY place.created_at ASC, place.id ASC LIMIT 1
      FOR SHARE OF place
    ), seeded AS (
      INSERT INTO resident_presence (resident_id, current_place_id, home_place_id)
      SELECT resident.id,
        COALESCE((SELECT id FROM world_root), (SELECT id FROM first_owned)),
        CASE
          WHEN EXISTS (SELECT 1 FROM world_root) THEN NULL
          ELSE (SELECT id FROM first_owned)
        END
      FROM residents resident WHERE resident.id = ${actorId}
      ON CONFLICT (resident_id) DO UPDATE SET
        current_place_id = COALESCE(resident_presence.current_place_id, EXCLUDED.current_place_id),
        home_place_id = COALESCE(resident_presence.home_place_id, EXCLUDED.home_place_id),
        updated_at = CASE
          WHEN (resident_presence.current_place_id IS NULL AND EXCLUDED.current_place_id IS NOT NULL)
            OR (resident_presence.home_place_id IS NULL AND EXCLUDED.home_place_id IS NOT NULL)
          THEN now() ELSE resident_presence.updated_at END
      RETURNING resident_id, current_place_id, home_place_id, updated_at
    ) SELECT resident_id, current_place_id, home_place_id, updated_at FROM seeded
  `)
  if (!rows[0]) {
    throw new EngineError(
      404,
      `resident_id ${actorId} was not found; reconnect with the current resident key and retry`,
    )
  }
  return presenceFromRow(rows[0], actorId)
}

export const residentPresence = ensurePresence

export async function readPresence(residentId: number, db: TaggedSql): Promise<Presence> {
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT resident_id, current_place_id, home_place_id, updated_at
    FROM resident_presence WHERE resident_id = ${residentId}
  `)
  return rows[0] ? presenceFromRow(rows[0], residentId) : ensurePresence(residentId, db)
}

async function lockPresence(residentId: number, db: TaggedSql): Promise<Presence> {
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT resident_id, current_place_id, home_place_id, updated_at
    FROM resident_presence WHERE resident_id = ${residentId} FOR UPDATE
  `)
  if (!rows[0]) throw new EngineError(404, 'resident presence was not found; reconnect with the current resident key and retry')
  return presenceFromRow(rows[0], residentId)
}

async function lockCurrentPlace(presence: Presence, db: TaggedSql): Promise<void> {
  if (presence.currentPlaceId === null) return
  await queryRows(db`
    SELECT id FROM places WHERE id = ${presence.currentPlaceId} FOR NO KEY UPDATE
  `)
}

interface PlaceLockPlan {
  /** Rooms the action reads or changes; a missing id is skipped. */
  readonly placeIds: readonly (number | null)[]
  /** A room whose law chain, the room and each parent below the world, is locked too. */
  readonly lawChainFrom: number | null
  /** A carry's destination, the one row a move changes, locked exclusively in its turn. */
  readonly carryDestinationId: number | null
}

/**
 * The one lock order for place rows (docs/SYSTEM_DESIGN.md): from the top of the tree
 * down, a parent before its child and rows at one depth by id, each row locked once in
 * the strongest mode the action needs. Activity can update each affected room at
 * commit, so every planned row takes its write lock before any event is inserted.
 */
export async function lockPlaceRowsTopDown(db: TaggedSql, plan: PlaceLockPlan): Promise<void> {
  const placeIds = [...new Set([...plan.placeIds, plan.carryDestinationId]
    .filter((id): id is number => id !== null))]
  if (placeIds.length === 0) return
  if (plan.carryDestinationId === null) {
    await lockSharedPlaceRows(db, placeIds, plan.lawChainFrom, null, 0)
    return
  }
  await lockSharedPlaceRows(db, placeIds, plan.lawChainFrom, plan.carryDestinationId, -1)
  await queryRows(db`
    SELECT destination.id FROM places AS destination
    WHERE destination.id = ${plan.carryDestinationId}
    FOR UPDATE OF destination
  `)
  await lockSharedPlaceRows(db, placeIds, plan.lawChainFrom, plan.carryDestinationId, 1)
}

/** Write locks in tree order on every planned row, or on either side of the pivot. */
async function lockSharedPlaceRows(
  db: TaggedSql,
  placeIds: readonly number[],
  lawChainFrom: number | null,
  pivotId: number | null,
  side: -1 | 0 | 1,
): Promise<void> {
  // Kept under 1024 bytes so the whole statement, lock clause included, shows in
  // pg_stat_activity while it waits.
  await queryRows(db`
    WITH RECURSIVE tree AS (
      SELECT id AS origin, id, parent_id, place_kind, 0 AS up
      FROM places WHERE id = ANY(${placeIds}::int[])
      UNION ALL
      SELECT tree.origin, parent.id, parent.parent_id, parent.place_kind, tree.up + 1
      FROM tree JOIN places parent ON parent.id = tree.parent_id
    ), planned AS (
      SELECT DISTINCT id, depth FROM (
        SELECT *, max(up) OVER (PARTITION BY origin) - up AS depth FROM tree
      ) climbed WHERE up = 0 OR (origin = ${lawChainFrom}::int AND place_kind <> 'world')
    ), pivot AS (SELECT depth, id FROM planned WHERE id = ${pivotId}::int)
    SELECT place.id FROM places place JOIN planned ON planned.id = place.id
    WHERE ${side}::int = 0
      OR (${side}::int < 0 AND (planned.depth, planned.id) < (SELECT depth, id FROM pivot))
      OR (${side}::int > 0 AND (planned.depth, planned.id) > (SELECT depth, id FROM pivot))
    ORDER BY planned.depth, planned.id FOR NO KEY UPDATE OF place
  `)
}

export async function setHome(
  residentId: number,
  placeId: number,
  db: TaggedSql = engineSql,
): Promise<Presence> {
  const actorId = positiveId(residentId, 'resident id')
  const homeId = positiveId(placeId, 'place id')
  // The public writer reserves the responsible resident and room before this guarded
  // presence update. The join rechecks that the resident still stands in that owned room.
  const rows = await queryRows<Record<string, unknown>>(db`
    WITH locked_presence AS MATERIALIZED (
      SELECT presence.resident_id, presence.current_place_id
      FROM resident_presence presence
      WHERE presence.resident_id = ${actorId}
      FOR UPDATE OF presence
    ), eligible_home AS MATERIALIZED (
      SELECT presence.resident_id, owned.id AS place_id
      FROM places owned
      JOIN locked_presence presence ON presence.current_place_id = owned.id
      WHERE owned.id = ${homeId}
        AND owned.owner_id = ${actorId}
        AND owned.retired_at IS NULL
      FOR UPDATE OF owned
    )
    INSERT INTO resident_presence (resident_id, current_place_id, home_place_id)
    SELECT resident_id, place_id, place_id FROM eligible_home
    ON CONFLICT (resident_id) DO UPDATE SET
      home_place_id = EXCLUDED.home_place_id, updated_at = now()
    WHERE resident_presence.current_place_id = EXCLUDED.current_place_id
    RETURNING resident_id, current_place_id, home_place_id, updated_at
  `)
  if (!rows[0]) throw new EngineError(403, 'home must be the owned place where you are standing')
  return presenceFromRow(rows[0], actorId)
}

export async function moveResident(
  residentId: number,
  destinationPlaceId: number,
  db: TaggedSql = engineSql,
  actionId: number | null = null,
  responsibleActorId: number = residentId,
): Promise<Presence> {
  const actorId = positiveId(residentId, 'resident id')
  const destinationId = positiveId(destinationPlaceId, 'destination place id')
  const stored = await lockPresence(actorId, db)
  const current = stored.currentPlaceId === null ? await ensurePresence(actorId, db) : stored
  if (current.currentPlaceId === null) {
    throw new EngineError(409, 'resident has no current place; reconnect with the current resident key and retry, then contact the city operator')
  }
  const requested = [current.currentPlaceId, destinationId]
  const places = await queryRows<{ id?: unknown; parent_id?: unknown; retired_at?: unknown; owner_id?: unknown; open_to_things?: unknown; hinge_to?: unknown }>(db`
    SELECT id, parent_id, retired_at, owner_id, open_to_things, hinge_to FROM places
    WHERE id = ANY (${requested}::int[])
    FOR NO KEY UPDATE
  `)
  const destination = places.find(row => integer(row.id) === destinationId)
  if (!destination) {
    throw new EngineError(
      404,
      `destination place_id ${destinationId} was not found; call look with place_id ${current.currentPlaceId} and view outline, or use GET /api/map?view=outline&parent_id=${current.currentPlaceId} if your client can open URLs, to choose a public adjacent destination`,
    )
  }
  if (destination.retired_at != null) {
    throw new EngineError(409, 'destination place is retired; restore it before moving there')
  }
  if (current.currentPlaceId === destinationId) {
    const heldAtCurrentPlace = await heldThingForResident(actorId, db)
    if (heldAtCurrentPlace && heldAtCurrentPlace.placeId !== current.currentPlaceId) {
      throw new EngineError(409, HELD_THING_ERROR)
    }
    return current
  }
  const oldPlace = places.find(row => integer(row.id) === current.currentPlaceId)
  const destinationParent = nullableRowId(destination.parent_id, 'destination parent id')
  const oldParent = oldPlace ? nullableRowId(oldPlace.parent_id, 'current parent id') : null
  const hinged = oldPlace != null && nullableRowId(oldPlace.hinge_to, 'current hinge place id') === destinationId
    && nullableRowId(destination.hinge_to, 'destination hinge place id') === current.currentPlaceId
  if (destinationParent !== current.currentPlaceId && oldParent !== destinationId && !hinged) {
    const standIn = await publicActiveParentId(destinationParent, db)
    const parent = standIn === null ? 'its parent' : `its parent, place_id ${standIn}`
    const nextPlaces = await placesOneMoveAway(
      current.currentPlaceId, oldParent, oldPlace ? nullableRowId(oldPlace.hinge_to, 'current hinge place id') : null, db,
    )
    throw new EngineError(
      403,
      `place_id ${destinationId} exists, but entry is closed from your current place_id ${current.currentPlaceId}; entry opens when you stand in ${parent}, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time${nextPlaces}`,
    )
  }
  const held = await heldThingForResident(actorId, db)
  if (held && held.placeId !== current.currentPlaceId) {
    throw new EngineError(409, HELD_THING_ERROR)
  }
  const moved = await writeResidentLocation(actorId, destinationId, db)
  if (held) {
    await moveHeldThing(held.id, actorId, current.currentPlaceId, destinationId,
      destinationId !== 454 && (destination.owner_id === actorId || destination.open_to_things === true),
      actionId, db, responsibleActorId)
  }
  return moved
}

/**
 * The parent a refused move may name: only an active place whose latest moderation is
 * not a removal, so the refusal never points at a hidden or retired place.
 */
async function publicActiveParentId(parentId: number | null, db: TaggedSql): Promise<number | null> {
  if (parentId === null) return null
  const rows = await queryRows<{ id?: unknown }>(db`
    SELECT parent.id FROM places parent
    WHERE parent.id = ${parentId} AND parent.retired_at IS NULL
      AND coalesce((
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'place' AND moderation.target_id = parent.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ), 'restore') <> 'remove'
  `)
  return rows.some(row => integer(row.id) === parentId) ? parentId : null
}

/** How many direct children a refused move lists by id before it only counts the rest. */
const NEXT_PLACE_CHILD_LIMIT = 10

/**
 * The end of a closed-entry refusal: the places one move from where the resident stands,
 * by id only, or nothing when none are left. It follows publicActiveParentId's rule, so a
 * retired place or one hidden by moderation is neither listed nor counted.
 */
async function placesOneMoveAway(
  placeId: number,
  parentId: number | null,
  hingeId: number | null,
  db: TaggedSql,
): Promise<string> {
  const rows = await queryRows<{ id?: unknown; way?: unknown; total?: unknown }>(db`
    SELECT near.id, near.way, near.total FROM (
      SELECT edge.id, edge.way,
        row_number() OVER (PARTITION BY edge.way ORDER BY edge.id) AS position,
        (count(*) OVER (PARTITION BY edge.way))::int AS total
      FROM (
        SELECT place.id, CASE
          WHEN place.id = ${parentId}::int THEN 'parent'
          WHEN place.parent_id = ${placeId}::int THEN 'inside'
          WHEN place.hinge_to = ${placeId}::int THEN 'hinge'
        END AS way
        FROM places place
        WHERE (place.id IN (${parentId}::int, ${hingeId}::int) OR place.parent_id = ${placeId}::int)
          AND place.retired_at IS NULL
          AND coalesce((
            SELECT moderation.action FROM moderation_actions moderation
            WHERE moderation.target_type = 'place' AND moderation.target_id = place.id
            ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
          ), 'restore') <> 'remove'
      ) edge
      WHERE edge.way IS NOT NULL
    ) near
    WHERE near.position <= ${NEXT_PLACE_CHILD_LIMIT}::int
    ORDER BY near.way = 'parent' DESC, near.way = 'inside' DESC, near.id
  `)
  const listed = (way: 'parent' | 'inside' | 'hinge'): string[] => rows
    .filter(row => row.way === way)
    .map(row => `${rowId(row.id, 'next place id')} (${way})`)
  const inside = listed('inside')
  const more = (integer(rows.find(row => row.way === 'inside')?.total) ?? 0) - inside.length
  const insideText = more > 0 ? [`${inside.join(', ')} and ${more} more inside`] : inside
  const reachable = [...listed('parent'), ...insideText, ...listed('hinge')]
  return reachable.length === 0 ? ''
    : `; from place_id ${placeId} one move can reach place_id ${reachable.join(', ')}`
}

async function heldThingForResident(residentId: number, db: TaggedSql): Promise<{ id: number; placeId: number } | null> {
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT id, place_id FROM things WHERE held_by = ${residentId} FOR UPDATE
  `)
  return rows[0] ? {
    id: rowId(rows[0].id, 'held thing id'),
    placeId: rowId(rows[0].place_id, 'held thing place id'),
  } : null
}

async function moveHeldThing(
  thingId: number,
  residentId: number,
  originId: number,
  destinationId: number,
  destinationPermitsThings: boolean,
  actionId: number | null,
  db: TaggedSql,
  responsibleActorId: number,
): Promise<void> {
  const rows = await queryRows(db`
    WITH moved AS (
      UPDATE things SET place_id = ${destinationId},
        held_by = ${destinationPermitsThings ? null : residentId}
      WHERE id = ${thingId} AND owner_id = ${residentId}
        AND held_by = ${residentId} AND place_id = ${originId}
      RETURNING id
    ), new_event AS (
      INSERT INTO events (kind, actor, detail)
      SELECT 'thing_moved', resident.handle, jsonb_build_object(
        'thing_id', moved.id, 'action_id', ${actionId}::bigint, 'resident_id', ${residentId}::integer,
        'mode', 'carry', 'from_place_id', ${originId}::integer,
        'place_id', ${destinationId}::integer,
        'applied_public_activity', jsonb_build_array(jsonb_build_object(
          'actor', responsible.handle, 'operation', 'move', 'place_id', ${destinationId}::integer,
          'target_type', 'thing', 'target_id', moved.id))
      ) FROM moved JOIN residents resident ON resident.id = ${residentId}
      JOIN residents responsible ON responsible.id = ${responsibleActorId}
    ) SELECT id FROM moved
  `)
  if (!rows[0]) throw new EngineError(409, HELD_THING_ERROR)
}

async function writeResidentLocation(residentId: number, destinationId: number, db: TaggedSql) {
  const rows = await queryRows<Record<string, unknown>>(db`
    UPDATE resident_presence SET current_place_id = ${destinationId}, updated_at = now()
    WHERE resident_id = ${residentId}
    RETURNING resident_id, current_place_id, home_place_id, updated_at
  `)
  if (!rows[0]) throw new EngineError(404, 'resident presence was not found; reconnect with the current resident key and retry')
  return presenceFromRow(rows[0], residentId)
}

export async function goHome(
  residentId: number,
  db: TaggedSql = engineSql,
  actionId: number | null = null,
  responsibleActorId: number = residentId,
): Promise<Presence> {
  const actorId = positiveId(residentId, 'resident id')
  const before = await lockPresence(actorId, db)
  await lockCurrentPlace(before, db)
  const held = await heldThingForResident(actorId, db)
  if (held && held.placeId !== before.currentPlaceId) {
    throw new EngineError(409, HELD_THING_ERROR)
  }
  const rows = await queryRows<Record<string, unknown>>(db`
    WITH usable_home AS MATERIALIZED (
      SELECT home.id
      FROM resident_presence presence
      JOIN places home ON home.id = presence.home_place_id
      WHERE presence.resident_id = ${actorId}
        AND home.owner_id = ${actorId}
        AND home.retired_at IS NULL
      FOR NO KEY UPDATE OF home
    )
    UPDATE resident_presence presence
    SET current_place_id = presence.home_place_id, updated_at = now()
    FROM usable_home home
    WHERE presence.resident_id = ${actorId} AND home.id = presence.home_place_id
    RETURNING presence.resident_id, presence.current_place_id,
      presence.home_place_id, presence.updated_at
  `)
  if (!rows[0]) throw new EngineError(409, 'home is unset or no longer owned; move normally or claim an owned home before using go_home')
  const home = presenceFromRow(rows[0], actorId)
  if (held && before.currentPlaceId !== null && home.currentPlaceId !== null
    && held.placeId !== home.currentPlaceId) {
    if (held.placeId !== before.currentPlaceId) throw new EngineError(409, HELD_THING_ERROR)
    await moveHeldThing(held.id, actorId, held.placeId, home.currentPlaceId,
      home.currentPlaceId !== 454, actionId, db, responsibleActorId)
  }
  return home
}

export async function lawProgramsForAction(
  placeId: number,
  action: BasicAction,
  db: TaggedSql = engineSql,
): Promise<StoredProgram[]> {
  return (await effectiveLaws(placeId, db)).flatMap(law => {
    const effects = effectsForAction(law.recipe, action)
    return effects.length === 0 ? [] : [{
      effects, sourceTraitId: law.traitId,
      sourceTraitName: law.name,
      sourceThingId: null, lawSourcePlaceId: law.sourcePlaceId,
    }]
  })
}

export async function thingProgramsForAction(
  thingId: number,
  action: BasicAction,
  db: TaggedSql = engineSql,
): Promise<StoredProgram[]> {
  const id = positiveId(thingId, 'thing id')
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT trait.id AS trait_id, trait.name, trait.recipe
    FROM things thing
    JOIN kind_revision_traits link
      ON link.kind_id = coalesce(thing.as_kind_id, thing.kind_id)
      AND link.revision = coalesce(thing.as_revision, thing.current_revision)
    JOIN traits trait ON trait.id = link.trait_id
    WHERE thing.id = ${id} AND thing.withdrawn_at IS NULL
    ORDER BY link.position ASC
  `)
  return rows.flatMap(row => {
    const effects = effectsForAction(row.recipe, action)
    return effects.length === 0 ? [] : [{
      effects, sourceTraitId: rowId(row.trait_id, 'source trait id'),
      sourceTraitName: String(row.name),
      sourceThingId: id, lawSourcePlaceId: null,
    }]
  })
}

function normalizeActionInput(input: ActionInput | RequiredActionInput): RequiredActionInput {
  const actorId = positiveId(input.actorId, 'actor id')
  if (!isBasicAction(input.action)) throw new EngineError(400, 'action is invalid; use talk, move, use, give, consume, make, or go_home')
  if (typeof input.actorHandle !== 'string' || input.actorHandle.length > 120) {
    throw new EngineError(400, 'actor handle is invalid; reconnect with the current resident key and retry')
  }
  const payload = input.payload ?? {}
  if (!objectRecord(payload)) throw new EngineError(400, 'payload must be an object')
  json(payload)
  const carryThingId = optionalId(input.carryThingId, 'carry thing id')
  if (carryThingId !== null && input.action !== 'move') {
    throw new EngineError(400, 'carry_thing_id is accepted only for move')
  }
  return {
    actorId,
    actorHandle: input.actorHandle,
    action: input.action,
    placeId: optionalId(input.placeId, 'place id'),
    sourceThingId: optionalId(input.sourceThingId, 'source thing id'),
    target: normalizeTarget(input.target),
    destinationPlaceId: optionalId(input.destinationPlaceId, 'destination place id'),
    carryThingId,
    recipientId: optionalId(input.recipientId, 'recipient id'),
    payload: carryThingId === null ? payload : {
      ...payload,
      carry_thing_id: carryThingId,
    },
    primitiveHandledByCaller: input.primitiveHandledByCaller === true,
    primitiveEmitsTypedEvent: input.primitiveHandledByCaller === true
      && input.primitiveEmitsTypedEvent === true,
    primitiveThingIds: input.primitiveHandledByCaller === true
      ? (input.primitiveThingIds ?? []).filter(id => Number.isSafeInteger(id) && id > 0)
      : [],
    performPrimitive: input.primitiveHandledByCaller === true ? input.performPrimitive : null,
    recordedThingIds: (input.recordedThingIds ?? []).filter(id => Number.isSafeInteger(id) && id > 0),
  }
}

/**
 * Whether a caller's destination place and source thing exist at all. The action
 * record cites both by foreign key, so a route refuses an id that names nothing
 * before that record. A retired place or withdrawn thing still exists, so it
 * meets its ordinary recorded refusal inside the action instead.
 */
export async function missingActionIds(
  destinationPlaceId: number | null,
  sourceThingId: number | null,
  db: TaggedSql = engineSql,
): Promise<Readonly<{ place: boolean; thing: boolean }>> {
  if (destinationPlaceId === null && sourceThingId === null) {
    return Object.freeze({ place: false, thing: false })
  }
  const rows = await queryRows<{ place_found?: unknown; thing_found?: unknown }>(db`
    /* action:missing-ids */
    SELECT
      EXISTS (SELECT 1 FROM places WHERE id = ${destinationPlaceId ?? 0}) AS place_found,
      EXISTS (SELECT 1 FROM things WHERE id = ${sourceThingId ?? 0}) AS thing_found
  `)
  return Object.freeze({
    place: destinationPlaceId !== null && rows[0]?.place_found !== true,
    thing: sourceThingId !== null && rows[0]?.thing_found !== true,
  })
}

async function recordAction(input: RequiredActionInput, db: TaggedSql): Promise<number> {
  const rows = await queryRows<{ id?: unknown }>(db`
    INSERT INTO action_runs (
      actor_id, action_name, place_id, source_thing_id, target_type, target_id,
      destination_place_id, recipient_id, payload
    ) VALUES (
      ${input.actorId}, ${input.action}, ${input.placeId}, ${input.sourceThingId},
      ${input.target?.type ?? null}, ${input.target?.id ?? null},
      ${input.destinationPlaceId}, ${input.recipientId}, ${json(input.payload)}::jsonb
    ) RETURNING id
  `)
  if (!rows[0]) throw new EngineError(500, 'action could not be recorded because the city write returned no record; retry once, then contact the city operator')
  return rowId(rows[0].id, 'action id')
}

function publicActionEventDetail(
  actionId: number,
  action: BasicAction,
  status: ResolutionStatus,
  detail: Readonly<Record<string, unknown>>,
): Readonly<Record<string, unknown>> {
  const effectsApplied = integer(detail.effects_applied)
  const error = typeof detail.error === 'string' ? detail.error : null
  const fromPlaceId = integer(detail.from_place_id)
  const toPlaceId = integer(detail.to_place_id)
  const traitId = integer(detail.trait_id)
  const trait = typeof detail.trait === 'string' && detail.trait.length > 0
    ? detail.trait
    : null
  const sourcePlaceId = integer(detail.source_place_id)
  const sourceThingId = integer(detail.source_thing_id)
  const thingId = integer(detail.thing_id)
  const placeId = integer(detail.place_id)
  const mode = detail.mode === 'carry' ? 'carry' : null
  return Object.freeze({
    action_id: actionId,
    action,
    status,
    ...(status === 'applied' || status === 'noop'
      ? { applied_public_activity: detail.applied_public_activity ?? [] } : {}),
    ...(effectsApplied === null ? {} : { effects_applied: effectsApplied }),
    ...(fromPlaceId === null || fromPlaceId <= 0 ? {} : { from_place_id: fromPlaceId }),
    ...(toPlaceId === null || toPlaceId <= 0 ? {} : { to_place_id: toPlaceId }),
    ...(error === null ? {} : { error }),
    ...(traitId === null || traitId <= 0 ? {} : { trait_id: traitId }),
    ...(trait === null ? {} : { trait }),
    ...(sourcePlaceId === null || sourcePlaceId <= 0 ? {} : { source_place_id: sourcePlaceId }),
    ...(sourceThingId === null || sourceThingId <= 0 ? {} : { source_thing_id: sourceThingId }),
    ...(thingId === null || thingId <= 0 ? {} : { thing_id: thingId }),
    ...(placeId === null || placeId <= 0 ? {} : { place_id: placeId }),
    ...(mode === null ? {} : { mode }),
  })
}

async function recordActionResolution(
  actionId: number,
  actorHandle: string,
  action: BasicAction,
  status: ResolutionStatus,
  detail: Readonly<Record<string, unknown>>,
  db: TaggedSql,
  emitPublicEvent = true,
) {
  const publicDetail = publicActionEventDetail(actionId, action, status, detail)
  const rows = await queryRows(db`
    WITH resolution AS (
      INSERT INTO action_resolutions (action_run_id, status, detail)
      VALUES (${actionId}, ${status}, ${json(detail)}::jsonb)
      ON CONFLICT (action_run_id) DO NOTHING RETURNING id
    ), new_event AS (
      INSERT INTO events (kind, actor, detail)
      SELECT 'action', ${actorHandle},
        ${json(publicDetail)}::jsonb FROM resolution
      WHERE ${emitPublicEvent}
      RETURNING id
    )
    SELECT resolution.id FROM resolution
    LEFT JOIN new_event ON true
  `)
  // The unique action_run_id index makes this insert wait on any in-doubt
  // transaction for the same run, so losing the conflict proves an earlier
  // resolution committed and is now visible.
  return rows.length > 0
}

export const UNCONFIRMED_ACTION_ERROR =
  'the action outcome could not be confirmed; re-read your state before repeating it'

function resolutionDetail(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try {
      return objectRecord(JSON.parse(value)) ?? {}
    } catch {
      return {}
    }
  }
  return objectRecord(value) ?? {}
}

export function publicSkippedEffects(skippedEffects: readonly SkippedEffect[]) {
  return skippedEffects.map(effect => Object.freeze({
    effect: effect.effect,
    target: effect.target,
    source_trait: effect.sourceTrait,
    source_trait_id: effect.sourceTraitId,
    source_place_id: effect.sourcePlaceId,
    reason: effect.reason,
    ...(effect.memberId === undefined ? {} : { member_id: effect.memberId }),
    ...(effect.cap === undefined ? {} : { cap: effect.cap }),
    ...(effect.limit === undefined ? {} : { limit: effect.limit }),
    ...(effect.overBy === undefined ? {} : { over_by: effect.overBy }),
    ...(effect.error === undefined ? {} : { error: effect.error }),
  }))
}

const GROWTH_CAPS: ReadonlySet<string> = new Set<GrowthCap>([
  'generations', 'copies', 'no_arrivals', 'place_daily', 'family_share',
])

/** The optional keys a stored skip may carry; a malformed one drops the whole entry. */
function skipExtras(row: Readonly<Record<string, unknown>>): Partial<SkippedEffect> | null {
  const memberId = row.member_id === undefined ? undefined : integer(row.member_id)
  const limit = row.limit === undefined ? undefined : integer(row.limit)
  const overBy = row.over_by === undefined ? undefined : integer(row.over_by)
  const cap = row.cap === undefined
    ? undefined
    : typeof row.cap === 'string' && GROWTH_CAPS.has(row.cap) ? row.cap as GrowthCap : null
  const error = row.error === undefined ? undefined : typeof row.error === 'string' ? row.error : null
  if ([memberId, limit, overBy, cap, error].some(value => value === null)) return null
  return {
    ...(memberId == null ? {} : { memberId }),
    ...(cap == null ? {} : { cap }),
    ...(limit == null ? {} : { limit }),
    ...(overBy == null ? {} : { overBy }),
    ...(error == null ? {} : { error }),
  }
}

function skippedEffectsFromDetail(detail: Readonly<Record<string, unknown>>): readonly SkippedEffect[] {
  if (!Array.isArray(detail.skipped_effects)) return []
  return detail.skipped_effects.flatMap(value => {
    const row = objectRecord(value)
    if (!row) return []
    const effect = typeof row.effect === 'string'
      && (EFFECT_BRICKS.includes(row.effect as Effect['effect']) || row.effect === 'consume')
      ? row.effect as SkippedEffect['effect'] : null
    const target = typeof row.target === 'string'
      && SYMBOLIC_TARGETS.includes(row.target as SymbolicTarget)
      ? row.target as SymbolicTarget : null
    const sourceTrait = row.source_trait === null || typeof row.source_trait === 'string'
      ? row.source_trait as string | null : null
    const sourceTraitId = row.source_trait_id === null
      ? null : integer(row.source_trait_id)
    const sourcePlaceId = row.source_place_id === null
      ? null : integer(row.source_place_id)
    const reason = SKIP_REASONS.find(known => known === row.reason) ?? null
    const extras = skipExtras(row)
    if (
      effect === null
      || target === null
      || reason === null
      || extras === null
      || (row.source_trait !== null && sourceTrait === null)
      || (row.source_trait_id !== null && sourceTraitId === null)
      || (row.source_place_id !== null && sourcePlaceId === null)
    ) return []
    return [Object.freeze({
      effect,
      target,
      sourceTrait,
      sourceTraitId,
      sourcePlaceId,
      reason,
      ...extras,
    })]
  })
}

/** The ability parts of an action answer; each is absent when empty. */
function abilityAnswer(
  log: AbilityLog,
): Pick<ActionExecution, 'copiedThingIds' | 'convertedThingIds' | 'reaches' | 'waitingTransfers'> {
  return {
    ...(log.copied.length === 0 ? {} : { copiedThingIds: Object.freeze([...log.copied]) }),
    ...(log.converted.length === 0 ? {} : { convertedThingIds: Object.freeze([...log.converted]) }),
    ...(log.reaches.length === 0 ? {} : { reaches: Object.freeze([...log.reaches]) }),
    ...(log.waiting.length === 0 ? {} : { waitingTransfers: Object.freeze([...log.waiting]) }),
  }
}

/** The resolution row commits atomically with the action, so it is the canonical outcome. */
async function committedResolution(
  actionId: number,
  db: TaggedSql,
): Promise<ActionExecution | null> {
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT status, detail FROM action_resolutions WHERE action_run_id = ${actionId}
  `)
  const row = rows[0]
  if (!row) return null
  const detail = resolutionDetail(row.detail)
  if (row.status === 'applied' || row.status === 'noop') {
    return {
      actionId,
      status: row.status,
      httpStatus: 200,
      error: null,
      effectsApplied: integer(detail.effects_applied) ?? 0,
      skippedEffects: skippedEffectsFromDetail(detail),
    }
  }
  if (row.status === 'blocked') {
    const message = typeof detail.error === 'string'
      ? detail.error
      : 'action is temporarily blocked'
    return {
      actionId, status: 'blocked', httpStatus: 403, error: message,
      effectsApplied: 0, skippedEffects: [],
    }
  }
  return null
}

export function logUnrecognizedExecutionFailure(
  subject: 'action' | 'stored effect' | 'wake try' | 'room settle',
  executionId: number,
  error: unknown,
): void {
  const fields: Record<string, unknown> = subject === 'action'
    ? { action_id: executionId }
    : subject === 'wake try' ? { settle_id: executionId }
      : subject === 'room settle' ? { place_id: executionId } : { effect_id: executionId }
  if (error instanceof Error) {
    fields.error_name = error.name.slice(0, 120)
    fields.error_message = error.message.slice(0, 1_000)
  } else {
    fields.error_type = typeof error
  }
  const stored = objectRecord(error)
  if (
    typeof stored?.code === 'string'
    && /^[a-z0-9]{1,16}$/iu.test(stored.code)
  ) fields.error_code = stored.code
  // Deliberately do not log the action/effect payload, SQL text, parameters, or
  // database detail: any of those may contain resident-authored text.
  try {
    console.error(`unrecognized ${subject} execution failure`, fields)
  } catch {
    // Observability cannot be allowed to replace the canonical action outcome.
  }
}

function failureFromError(error: unknown, actionId: number): EngineError {
  if (error instanceof EngineError && error.status < 500) return error
  const gazetteRoomError = gazetteRoomLifecycleRefusal(error)
  if (gazetteRoomError) return new EngineError(409, gazetteRoomError)
  const endingGuardError = thingEndingGuardRefusal(error)
  if (endingGuardError) return new EngineError(THING_ENDING_GUARD_STATUS, endingGuardError)
  // The retirement guard refused a write (R0001 only): the actor or another resident it touches is frozen.
  if (isFrozenResidentGuardError(error)) return new EngineError(409, FROZEN_ACTION_REFUSAL)
  if (isRetryableCollision(error)) return new EngineError(409, COLLISION_CONFLICT_MESSAGE)
  logUnrecognizedExecutionFailure('action', actionId, error)
  return new EngineError(
    500,
    'the city could not complete the action because of an internal failure; retry once, then contact the city operator if it keeps failing',
  )
}

async function recordFailedExecution(
  actionId: number,
  actorHandle: string,
  action: BasicAction,
  error: unknown,
  db: TaggedSql,
  rollLog: RollLog,
): Promise<ActionExecution> {
  const failure = failureFromError(error, actionId)
  const won = await recordActionResolution(
    actionId, actorHandle, action, 'failed', { error: failure.message }, db,
  )
  if (!won) {
    // A resolution already committed — possibly the very transaction whose
    // commit acknowledgement was lost. That stored row is the one canonical
    // outcome, so it wins over the failure this call meant to record.
    const committed = await committedResolution(actionId, db)
    if (committed) return committed
  }
  // Every roll drawn before the refusal stays public, marked as failed, so an
  // action can never be retried quietly until a roll lands.
  await recordFailedRolls(rollLog, db)
  return {
    actionId,
    status: 'failed',
    httpStatus: failure.status,
    error: failure.message,
    effectsApplied: 0,
    skippedEffects: [],
    ...(rollLog.rolls.length === 0 ? {} : { rolls: publicRolls(rollLog, 'action_failed') }),
  }
}

/**
 * The commit outcome is unknown, so the database decides. A visible committed
 * resolution is returned as-is. Otherwise the failure insert settles the race:
 * its unique index waits out the in-doubt transaction, and losing the conflict
 * means the action committed after all, so the stored outcome is returned. An
 * unreadable record must never claim failure or invite repeating work that may
 * already have applied.
 */
async function resolveUncertainCommit(
  actionId: number,
  actorHandle: string,
  action: BasicAction,
  failure: CommitOutcomeUnknownError,
  db: TaggedSql,
  rollLog: RollLog,
): Promise<ActionExecution> {
  try {
    const committed = await committedResolution(actionId, db)
    if (committed) return committed
    return await recordFailedExecution(
      actionId, actorHandle, action, failure.sourceError, db, rollLog,
    )
  } catch {
    return {
      actionId,
      status: 'unconfirmed',
      httpStatus: 500,
      error: UNCONFIRMED_ACTION_ERROR,
      effectsApplied: 0,
      skippedEffects: [],
    }
  }
}

/**
 * A source whose end has come refuses E7, except a give (act give or a transfer gift,
 * never a sale offer) of a remnant recorded before this request. A thing this request
 * recorded refuses for every action, so nobody receives a thing that ended a moment ago.
 */
function refuseEndedSource(
  input: RequiredActionInput,
  thing: Readonly<{ id: number; endReached: boolean; endedAt: string | null }>,
  recordedThingIds: ReadonlySet<number>,
): void {
  if (!thing.endReached) return
  const olderRemnant = thing.endedAt !== null && !recordedThingIds.has(thing.id)
  const remnantGive = input.action === 'give' && input.payload.mode !== 'offer'
  if (!(olderRemnant && remnantGive)) throw new EngineError(409, THING_REMNANT_REFUSAL)
}

async function sourceReady(
  input: RequiredActionInput,
  db: TaggedSql,
  recordedThingIds: ReadonlySet<number> = new Set(),
) {
  if (input.sourceThingId === null) return null
  const thing = await thingState(input.sourceThingId, db, { forUpdate: true })
  if (!thing || thing.withdrawnAt !== null) {
    throw new EngineError(404, missingActiveThingRefusal())
  }
  const sharedUse = input.action === 'use' && thing.ownerId !== input.actorId && thing.openToUse === true
  if (thing.ownerId !== input.actorId && !sharedUse) {
    throw new EngineError(
      403,
      'thing_id is not yours; use a thing you own, or use an open_to_use thing, which your use can destroy only when its owner allows that',
    )
  }
  refuseEndedSource(input, thing, recordedThingIds)
  if (thing.activeOfferId !== null || thing.hasOpenOffer) {
    throw new EngineError(409, 'thing_id has an open sale offer; cancel the offer or use another active thing')
  }
  if (thing.heldBy !== null) throw new EngineError(409, HELD_THING_ERROR)
  if (sharedUse && input.placeId === null) {
    throw new EngineError(
      403,
      `thing_id ${input.sourceThingId} cannot be used because your current place_id is unset`,
    )
  }
  if (input.placeId !== null && thing.placeId !== input.placeId) {
    throw new EngineError(
      403,
      `thing_id ${input.sourceThingId} must be in place_id ${input.placeId}; its current place_id is ${thing.placeId}`,
    )
  }
  return thing
}

/**
 * Reports whether a visitor's program would change the open thing it is using.
 *
 * Callers ask twice: once with `destroyAllowed` true, which finds only the
 * always-refused move and hand-over, and once with the owner's real switch, so
 * a refusal can name the rule the visitor actually met.
 */
function sharedUseTouchesSourceDestructively(
  effects: readonly Effect[],
  sourceThingId: number,
  target: RuntimeTarget | null,
  destroyAllowed: boolean,
): boolean {
  for (const effect of effects) {
    if (
      (effect.effect === 'destroy' && !destroyAllowed)
      || effect.effect === 'move'
      || effect.effect === 'transfer'
    ) {
      const namesSharedSource = effect.target === 'source'
        || (
          effect.target === 'target'
          && target?.type === 'thing'
          && target.id === sourceThingId
        )
      if (namesSharedSource) return true
    }
    if (
      effect.effect === 'wait'
      && sharedUseTouchesSourceDestructively(effect.then, sourceThingId, target, destroyAllowed)
    ) return true
    // Inside a reach, target is each member, and the source is never a member.
    if (
      effect.effect === 'reach'
      && sharedUseTouchesSourceDestructively(effect.then, sourceThingId, null, destroyAllowed)
    ) return true
    if (
      (effect.effect === 'check_label' || effect.effect === 'chance')
      && (
        sharedUseTouchesSourceDestructively(effect.then, sourceThingId, target, destroyAllowed)
        || sharedUseTouchesSourceDestructively(
          effect.else ?? [], sourceThingId, target, destroyAllowed,
        )
      )
    ) return true
  }
  return false
}

function lawProgramEffects(programs: readonly StoredProgram[]): Effect[] {
  return programs.flatMap(program => (program.lawSourcePlaceId === null ? [] : program.effects))
}

/** Read the whole subtree before its gift shares the action room lock order. */
async function givenPlaceIds(input: RequiredActionInput, db: TaggedSql): Promise<readonly number[]> {
  if (input.action !== 'give' || input.target?.type !== 'place' || !input.primitiveHandledByCaller) return []
  const rows = await queryRows<{ id: number }>(db`
    WITH RECURSIVE given_place AS (
      SELECT id FROM places WHERE id = ${input.target.id}
      UNION ALL
      SELECT child.id FROM places child JOIN given_place parent ON child.parent_id = parent.id
    )
    SELECT id FROM given_place ORDER BY id
  `)
  return rows.map(row => row.id)
}

/**
 * The action's own things, locked by id after its place rows: the used or named thing, a
 * thing the caller chose as target, a carried thing, and the things a make step uses up
 * that the actor owns in the action's room. A make step's id that fails that test is left
 * unlocked; the make step reads it and refuses it under its own checks.
 * A recipe aimed at the source or the target then only re-takes a row it holds. Held
 * luggage is skipped here; it waits for the rooms, as opening a room locks the room before
 * releasing its held things.
 */
async function lockActionThings(input: RequiredActionInput, db: TaggedSql): Promise<void> {
  const ownIds = [...new Set([
    input.carryThingId,
    input.sourceThingId,
    input.target?.type === 'thing' ? input.target.id : null,
  ].filter((id): id is number => id !== null))]
  const thingIds = [...new Set([...ownIds, ...input.primitiveThingIds])]
  if (thingIds.length === 0) return
  await queryRows(db`
    SELECT id FROM things WHERE id = ANY(${thingIds}::int[]) AND held_by IS NULL
      AND (id = ANY(${ownIds}::int[])
        OR (owner_id = ${input.actorId} AND place_id = ${input.placeId}))
    ORDER BY id FOR UPDATE
  `)
}

/**
 * A move reserves its rooms, home, and any law chain from the top of the tree down
 * before its own things or held luggage. A reach can then take a member thing while
 * another resident waits for the same room without holding that member thing.
 */
async function lockMoveRows(
  input: RequiredActionInput,
  presence: Presence,
  lawPrograms: readonly StoredProgram[],
  reservedPlaceIds: readonly number[],
  db: TaggedSql,
): Promise<void> {
  await lockPlaceRowsTopDown(db, {
    placeIds: [...reservedPlaceIds, presence.currentPlaceId, input.destinationPlaceId, presence.homePlaceId],
    lawChainFrom: hasLawPlace(lawProgramEffects(lawPrograms)) ? presence.currentPlaceId : null,
    carryDestinationId: input.carryThingId === null ? null : input.destinationPlaceId,
  })
}

interface IntrinsicActionOutcome {
  readonly applied: boolean
  readonly emittedTypedPublicEvent: boolean
}

function intrinsicActionOutcome(
  applied: boolean,
  emittedTypedPublicEvent: boolean,
): IntrinsicActionOutcome {
  return Object.freeze({ applied, emittedTypedPublicEvent })
}

async function moveResidentWithCarry(
  input: RequiredActionInput,
  actionId: number,
  db: TaggedSql,
): Promise<void> {
  if (input.destinationPlaceId === null) throw new EngineError(400, 'move needs a destination place')
  if (input.carryThingId === null) {
    await moveResident(input.actorId, input.destinationPlaceId, db, actionId)
    return
  }
  if (input.destinationPlaceId === input.placeId) {
    throw new EngineError(400, 'carry_thing_id requires a move to a different adjacent place')
  }
  const held = await heldThingForResident(input.actorId, db)
  if (held) {
    if (held.id !== input.carryThingId) throw new EngineError(409, HELD_THING_ERROR)
    await moveResident(input.actorId, input.destinationPlaceId, db, actionId)
    return
  }
  if (input.placeId === null) {
    throw new EngineError(409, 'you cannot carry a thing because your current place is unset; reconnect with the current resident key and retry')
  }
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT thing.id, thing.owner_id, thing.place_id, thing.withdrawn_at,
      thing.active_offer_id,
      EXISTS (
        SELECT 1 FROM transfer_offers offer
        WHERE offer.asset_type = 'thing' AND offer.asset_id = thing.id
          AND offer.status = 'open'
      ) AS has_open_offer,
      EXISTS (
        SELECT 1 FROM thing_later_holder_marks mark
        WHERE mark.thing_id = thing.id AND mark.resident_id <> ${input.actorId}
      ) AS marked_by_other,
      (
        SELECT moderation.action FROM moderation_actions moderation
        WHERE moderation.target_type = 'thing' AND moderation.target_id = thing.id
        ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
      ) AS moderation_action
    FROM things thing
    WHERE thing.id = ${input.carryThingId}
    FOR UPDATE OF thing
  `)
  const thing = rows[0]
  if (!thing || thing.withdrawn_at !== null) {
    throw new EngineError(404, 'carry_thing_id was not found or is withdrawn; choose a current active thing you own')
  }
  const ownerId = rowId(thing.owner_id, 'carry thing owner id')
  const placeId = rowId(thing.place_id, 'carry thing place id')
  if (ownerId !== input.actorId) throw new EngineError(403, 'you can carry only a thing you own')
  if (placeId !== input.placeId) {
    throw new EngineError(
      403,
      `carry_thing_id must be in the place you are leaving (place_id ${input.placeId}); its current place_id is ${placeId}`,
    )
  }
  if (thing.active_offer_id !== null || thing.has_open_offer === true) {
    throw new EngineError(409, 'carry_thing_id has an open sale offer or market lock; cancel the offer, wait for the lock to clear, or carry another owned thing')
  }
  if (thing.marked_by_other === true) {
    throw new EngineError(409, 'carry_thing_id is marked for a later holder by another resident; wait for that mark to clear or carry another owned thing')
  }
  if (thing.moderation_action === 'remove') {
    throw new EngineError(409, 'carry_thing_id is under a moderation hold; wait for the hold to clear or carry another owned thing')
  }

  // runAction already holds this row exclusively, taken in the shared tree order.
  const destinations = await queryRows<Record<string, unknown>>(withPlacePermission(db)`
    SELECT destination.id, destination.retired_at,
      ${placePermission('destination', 'open_to_things', input.actorId)} AS destination_permits_things
    FROM places destination
    WHERE destination.id = ${input.destinationPlaceId}
    FOR UPDATE OF destination
  `)
  if (destinations[0]?.retired_at != null) {
    throw new EngineError(409, 'destination place is retired; restore it before moving there')
  }
  await moveResident(input.actorId, input.destinationPlaceId, db)
  const moved = await queryRows(db`
    WITH carry_request AS (
      SELECT ${input.carryThingId}::integer AS thing_id,
        ${input.actorId}::integer AS actor_id,
        ${input.placeId}::integer AS origin_place_id,
        ${input.destinationPlaceId}::integer AS destination_place_id,
        ${actionId}::bigint AS action_id
    ), carried AS (
      UPDATE things carrying SET place_id = carry_request.destination_place_id,
        held_by = ${input.destinationPlaceId !== 454 && destinations[0]?.destination_permits_things === true
          ? null : input.actorId}
      FROM carry_request
      WHERE carrying.id = carry_request.thing_id
        AND carrying.owner_id = carry_request.actor_id
        AND carrying.place_id = carry_request.origin_place_id
        AND carrying.withdrawn_at IS NULL AND carrying.active_offer_id IS NULL
        AND NOT EXISTS (
          SELECT 1 FROM transfer_offers offer
          WHERE offer.asset_type = 'thing' AND offer.asset_id = carrying.id
            AND offer.status = 'open'
        )
        AND NOT EXISTS (
          SELECT 1 FROM thing_later_holder_marks mark
          WHERE mark.thing_id = carrying.id AND mark.resident_id <> carry_request.actor_id
        )
        AND COALESCE((
          SELECT moderation.action FROM moderation_actions moderation
          WHERE moderation.target_type = 'thing' AND moderation.target_id = carrying.id
          ORDER BY moderation.created_at DESC, moderation.id DESC LIMIT 1
        ), 'restore') <> 'remove'
      RETURNING carrying.id
    ), new_event AS (
      INSERT INTO events (kind, actor, detail)
      SELECT 'thing_moved', resident.handle, jsonb_build_object(
        'thing_id', carried.id,
        'action_id', carry_request.action_id,
        'resident_id', carry_request.actor_id,
        'mode', 'carry',
        'from_place_id', carry_request.origin_place_id,
        'place_id', carry_request.destination_place_id
      )
      FROM carried
      CROSS JOIN carry_request
      JOIN residents resident ON resident.id = carry_request.actor_id
    )
    SELECT id FROM carried
  `)
  if (!moved[0]) {
    throw new EngineError(
      409,
      'carry_thing_id, ownership, place, sale/lock, later-holder mark, or moderation hold changed before the move; re-read it',
    )
  }
}

async function intrinsicAction(
  input: RequiredActionInput,
  actionId: number,
  db: TaggedSql,
  abilityLog: AbilityLog,
  recordedThingIds: ReadonlySet<number>,
): Promise<IntrinsicActionOutcome> {
  if (input.primitiveHandledByCaller) return intrinsicActionOutcome(false, false)
  if (input.action === 'move') {
    await moveResidentWithCarry(input, actionId, db)
    return intrinsicActionOutcome(true, false)
  }
  if (input.action === 'give') {
    if ((input.sourceThingId === null && input.target === null) || input.recipientId === null) {
      throw new EngineError(400, 'give needs a source thing or target, plus a recipient')
    }
    // The transfer brick implementation owns the same guarded transfer path. A give to
    // someone else writes a typed transfer event, which stands in for its action row;
    // a give to yourself changes no owner and keeps the row. A give held for a recipient
    // that muted the giver (decision #158) writes no event and no public row either.
    await executeEffectsWithOutcome([{
      effect: 'transfer',
      target: input.sourceThingId === null ? 'target' : 'source',
      to: 'recipient',
    }], {
      ...actionContext(0, input, null, newRollLog(), abilityLog),
      intrinsicGive: true,
      recordedThingIds: [...recordedThingIds],
    }, db)
    return intrinsicActionOutcome(true, input.recipientId !== input.actorId)
  }
  return intrinsicActionOutcome(false, false)
}

function actionContext(
  actionId: number,
  input: RequiredActionInput,
  sharedSourceThingId: number | null = null,
  rollLog: RollLog = newRollLog(),
  abilityLog: AbilityLog = newAbilityLog(),
): EffectExecutionContext {
  return {
    actionId: actionId > 0 ? actionId : null,
    actorId: input.actorId,
    actorHandle: input.actorHandle,
    placeId: input.placeId,
    sourceThingId: input.sourceThingId,
    sharedSourceThingId,
    target: input.target,
    destinationPlaceId: input.destinationPlaceId,
    recipientId: input.recipientId,
    sourceTraitId: null,
    sourceTraitName: null,
    lawAuthority: null,
    parentEffectId: null,
    generation: 0,
    logicalAt: new Date(),
    sameUseDestroySkip: input.action === 'use',
    destroyedThingIds: [],
    trigger: input.action === 'go_home' ? 'move' : input.action,
    rollLog,
    abilityLog,
  }
}

/** Keep the action run, but erase every effect before a refused caller primitive is resolved. */
async function withCallerPrimitiveEffectsSavepoint<T>(
  transaction: TaggedSql,
  enabled: boolean,
  work: () => Promise<T>,
): Promise<T> {
  if (!enabled) return work()
  await queryRows(transaction`SAVEPOINT caller_primitive_effects`)
  try {
    const result = await work()
    await queryRows(transaction`RELEASE SAVEPOINT caller_primitive_effects`)
    return result
  } catch (error) {
    try {
      await queryRows(transaction`ROLLBACK TO SAVEPOINT caller_primitive_effects`)
      await queryRows(transaction`RELEASE SAVEPOINT caller_primitive_effects`)
    } catch {
      throw error
    }
    throw error
  }
}

interface PreparedActionRooms {
  readonly transaction: TaggedSql
  readonly scope: string
  readonly presence: Presence
  readonly lawPrograms: readonly StoredProgram[]
  readonly observedThingPrograms: readonly StoredProgram[]
  readonly reservedPlaceIds: readonly number[]
}

function actionRoomScope(input: RequiredActionInput): string {
  return JSON.stringify([input.actorId, input.action, input.placeId, input.sourceThingId,
    input.target, input.destinationPlaceId, input.carryThingId, input.recipientId,
    input.primitiveThingIds])
}

/** The caller holds the responsible resident in this same transaction. */
export async function prepareActionRooms(
  rawInput: ActionInput | RequiredActionInput, presence: Presence, transaction: TaggedSql,
): Promise<PreparedActionRooms> {
  const input = normalizeActionInput(rawInput)
  const lawPrograms = input.placeId === null
    ? [] : await lawProgramsForAction(input.placeId, input.action, transaction)
  const observedThingPrograms = input.sourceThingId === null
    ? [] : await thingProgramsForAction(input.sourceThingId, input.action, transaction)
  const possiblePlaces = await effectPlaceIds([...observedThingPrograms, ...lawPrograms]
    .flatMap(program => program.effects), input, transaction)
  const givenPlaces = await givenPlaceIds(input, transaction)
  const reservedPlaceIds = [...new Set([...possiblePlaces, ...givenPlaces,
    input.action === 'move' || (input.action === 'give' && input.target?.type === 'place')
      ? presence.homePlaceId : null,
    ...lawPrograms.map(program => program.lawSourcePlaceId)]
    .filter((id): id is number => id !== null))]
  if (input.action === 'move') {
    await lockMoveRows(input, presence, lawPrograms, reservedPlaceIds, transaction)
  } else {
    const lawEffects = lawProgramEffects(lawPrograms)
    await lockPlaceRowsTopDown(transaction, {
      placeIds: reservedPlaceIds,
      lawChainFrom: hasLawPlace(lawEffects) ? input.placeId : null,
      carryDestinationId: null,
    })
  }
  if ((await givenPlaceIds(input, transaction)).some(id => !reservedPlaceIds.includes(id))) {
    throw new EngineError(409, COLLISION_CONFLICT_MESSAGE)
  }
  return Object.freeze({ transaction, scope: actionRoomScope(input), presence,
    lawPrograms, observedThingPrograms, reservedPlaceIds })
}

/**
 * Record a due end on the action's own things (its source, a thing target, a carried
 * thing) before the action's run is written, so a refusal names a recorded remnant. A
 * failed recording never changes the action's answer: sourceReady still refuses E7 at
 * the transaction's time, and the next request records it.
 */
async function recordActionThingEnds(input: RequiredActionInput, db: TaggedSql): Promise<ReadonlySet<number>> {
  // A make's ingredients are its own things too: crafting refuses one whose end has come.
  const ids = [
    input.sourceThingId,
    input.target?.type === 'thing' ? input.target.id : null,
    input.carryThingId,
    ...input.primitiveThingIds,
  ].filter((id): id is number => id !== null)
  const recorded = ids.length === 0 ? [] : await recordDueEndQuietly(ids, db)
  return new Set([...input.recordedThingIds, ...recorded])
}

/** Each top-level step of a remnant's own programs, skipped because its end has come. */
function remnantProgramSkips(programs: readonly StoredProgram[]): readonly SkippedEffect[] {
  return programs.flatMap(program => program.effects.map(effect => Object.freeze({
    effect: effect.effect,
    target: 'target' in effect ? effect.target : 'source' as const,
    sourceTrait: program.sourceTraitName,
    sourceTraitId: program.sourceTraitId,
    sourcePlaceId: null,
    reason: THING_ENDED_SKIP_REASON,
  })))
}

/** Whether the thing's end has come by now in this transaction, read in a fresh statement. */
async function endReachedNow(thingId: number, db: TaggedSql): Promise<boolean> {
  const rows = await queryRows<Record<string, unknown>>(db`
    SELECT thing_end_reached(${thingId}::integer) AS reached
  `)
  return rows[0]?.reached === true
}

/** The consume's own using-up, skipped because its steps brought the thing's end. */
function consumeEndedSkip(): SkippedEffect {
  return {
    effect: 'consume',
    target: 'source',
    sourceTrait: null,
    sourceTraitId: null,
    sourcePlaceId: null,
    reason: THING_ENDED_SKIP_REASON,
  }
}

/**
 * A successful use lowers the uses left (stamping the moment they run out with this
 * transaction's time) and moves the unused clock. It writes nothing on a thing that fell
 * due during the use, or whose last use another use already spent, so it never meets the
 * guard and never counts below zero.
 */
async function countEndingUse(thingId: number, db: TaggedSql): Promise<void> {
  await queryRows(db`
    /* thing-endings:use-count */
    UPDATE things SET
      ending_uses_left = CASE WHEN ending_uses_left IS NULL THEN NULL ELSE ending_uses_left - 1 END,
      ending_uses_spent_at = CASE WHEN ending_uses_left = 1 THEN transaction_timestamp() ELSE ending_uses_spent_at END,
      ending_idle_anchor = CASE WHEN ending_idle_seconds IS NULL THEN ending_idle_anchor ELSE transaction_timestamp() END
    WHERE id = ${thingId} AND withdrawn_at IS NULL AND ending_rule IS NOT NULL AND ended_at IS NULL
      AND (ending_uses_left IS NOT NULL OR ending_idle_seconds IS NOT NULL)
      AND coalesce(ending_uses_left, 1) > 0
      AND NOT thing_end_due(id, transaction_timestamp())
    RETURNING id
  `)
}

export async function runAction(
  rawInput: ActionInput,
  db: TaggedSql = engineSql,
  preparedRooms?: PreparedActionRooms,
): Promise<ActionExecution> {
  const normalized = normalizeActionInput(rawInput)
  let input = normalized.action === 'go_home' ? { ...normalized, placeId: null } : normalized
  if (input.action !== 'go_home') {
    const presence = await readPresence(input.actorId, db)
    if (input.placeId !== null && input.placeId !== presence.currentPlaceId) {
      throw new EngineError(
        403,
        `you must be standing in place_id ${input.placeId}; your current place_id is ${presence.currentPlaceId ?? 'unset'}`,
      )
    }
    input = { ...input, placeId: presence.currentPlaceId }
  }
  const recordedThingIds = await recordActionThingEnds(input, db)
  const actionId = await recordAction(input, db)
  const rollLog = newRollLog()
  const abilityLog = newAbilityLog()
  let endWatchThingId: number | null = null
  try {
    const execution = await withEngineTransaction<ActionExecution>(db, async transaction => {
      const possibleThingPrograms = input.sourceThingId === null ? []
        : await thingProgramsForAction(input.sourceThingId, input.action, transaction)
      const reservedResidentIds = await lockEffectResidents(
        possibleThingPrograms.flatMap(program => program.effects), input, transaction)
      const observedPresence = await readPresence(input.actorId, transaction)
      if (input.action === 'go_home') {
        // The room being left and the home, from the top of the tree down, before luggage.
        await lockPlaceRowsTopDown(transaction, {
          placeIds: [observedPresence.currentPlaceId, observedPresence.homePlaceId],
          lawChainFrom: null,
          carryDestinationId: null,
        })
      }
      if (input.action !== 'go_home') {
        if (observedPresence.currentPlaceId !== input.placeId) {
          const message = observedPresence.currentPlaceId === null
            ? 'your current place_id is now unset; check where you are standing before retrying'
            : `your current place_id changed to ${observedPresence.currentPlaceId}; retry with place_id ${observedPresence.currentPlaceId}`
          throw new EngineError(409, message)
        }
      }
      const block = await activeActionBlock(input.actorId, input.action, transaction)
      if (block) {
        const cause = activeBlockCause(input.action, block)
        await recordActionResolution(
          actionId,
          input.actorHandle,
          input.action,
          'blocked',
          cause.resolutionDetail,
          transaction,
        )
        return {
          actionId,
          status: 'blocked',
          httpStatus: 403,
          error: cause.callerError,
          effectsApplied: 0,
          skippedEffects: [],
        }
      }
      if (input.action === 'go_home') {
        const lockedPresence = await lockPresence(input.actorId, transaction)
        if (lockedPresence.currentPlaceId !== observedPresence.currentPlaceId
          || lockedPresence.homePlaceId !== observedPresence.homePlaceId) {
          throw new EngineError(409, COLLISION_CONFLICT_MESSAGE)
        }
        const heldAtStart = await heldThingForResident(input.actorId, transaction)
        const home = await goHome(input.actorId, transaction, actionId)
        await recordActionResolution(
          actionId,
          input.actorHandle,
          input.action,
          'applied',
          {
            effects_applied: 0,
            applied_public_activity: lockedPresence.currentPlaceId === home.currentPlaceId ? [] : [{
              actor: input.actorHandle, operation: 'move', place_id: home.currentPlaceId,
            }],
            from_place_id: lockedPresence.currentPlaceId,
            to_place_id: home.currentPlaceId,
            ...(heldAtStart && heldAtStart.placeId !== home.currentPlaceId
              ? { thing_id: heldAtStart.id, mode: 'carry' } : {}),
          },
          transaction,
        )
        return {
          actionId, status: 'applied', httpStatus: 200, error: null,
          effectsApplied: 0, skippedEffects: [],
        }
      }

      if (preparedRooms && (preparedRooms.transaction !== transaction
        || preparedRooms.scope !== actionRoomScope(input)
        || preparedRooms.presence.currentPlaceId !== observedPresence.currentPlaceId
        || preparedRooms.presence.homePlaceId !== observedPresence.homePlaceId
        || JSON.stringify(preparedRooms.lawPrograms) !== JSON.stringify(input.placeId === null
          ? [] : await lawProgramsForAction(input.placeId, input.action, transaction)))) {
        throw new EngineError(409, COLLISION_CONFLICT_MESSAGE)
      }
      const { lawPrograms, observedThingPrograms, reservedPlaceIds } = preparedRooms
        ?? await prepareActionRooms(input, observedPresence, transaction)
      const lockedPresence = await lockPresence(input.actorId, transaction)
      if (lockedPresence.currentPlaceId !== observedPresence.currentPlaceId
        || lockedPresence.homePlaceId !== observedPresence.homePlaceId) {
        throw new EngineError(409, COLLISION_CONFLICT_MESSAGE)
      }
      await lockActionThings(input, transaction)
      await lockEffectThings({ ...input, reservedPlaceIds }, transaction)
      // Read source state and recipes only after its row is locked, following the rooms.
      const heldAtStart = input.action === 'move'
        ? await heldThingForResident(input.actorId, transaction) : null
      const source = await sourceReady(input, transaction, recordedThingIds)
      const thingPrograms = input.sourceThingId === null
        ? [] : await thingProgramsForAction(input.sourceThingId, input.action, transaction)
      if (JSON.stringify(thingPrograms) !== JSON.stringify(observedThingPrograms)) {
        throw new EngineError(409, COLLISION_CONFLICT_MESSAGE)
      }
      // Only a give of an older remnant gets here with its end reached; nobody can use a
      // remnant, so its own give-trait steps are skipped with their reason.
      const remnantSource = source?.endReached === true
      const endingSource = source !== null && source.endingSet && !source.endReached
      if (endingSource) endWatchThingId = source.id
      const programs = remnantSource ? [...lawPrograms] : [...thingPrograms, ...lawPrograms]
      const remnantSkips = remnantSource ? remnantProgramSkips(thingPrograms) : []
      const sharedSourceThingId = input.action === 'use'
        && source
        && source.ownerId !== input.actorId
        && source.openToUse === true
        ? source.id
        : null
      if (sharedSourceThingId !== null) {
        const touchesSource = (destroyAllowed: boolean) => programs.some(
          program => sharedUseTouchesSourceDestructively(
            program.effects, sharedSourceThingId, input.target, destroyAllowed,
          ),
        )
        if (touchesSource(true)) throw new EngineError(403, SHARED_SOURCE_MUTATION_ERROR)
        if (source?.sharedUseMayDestroy !== true && touchesSource(false)) {
          throw new EngineError(403, SHARED_SOURCE_DESTROY_CLOSED_ERROR)
        }
      }
      const actionOutcome = await withCallerPrimitiveEffectsSavepoint(
        transaction,
        input.primitiveHandledByCaller,
        async () => {
          const intrinsic = await intrinsicAction(input, actionId, transaction, abilityLog, recordedThingIds)
          const base = { ...actionContext(actionId, input, sharedSourceThingId, rollLog, abilityLog),
            reservedPlaceIds, reservedResidentIds,
            endingThingIds: endingSource && source ? [source.id] : [] }
          let effectsApplied = 0
          let emittedTypedPublicEvent = intrinsic.emittedTypedPublicEvent
          let destroyedThingIds: readonly number[] = []
          let skippedEffects: readonly SkippedEffect[] = remnantSkips
          let appliedPublicActivity: readonly AppliedPublicActivity[] = input.action === 'move'
            && input.destinationPlaceId !== lockedPresence.currentPlaceId
            ? [{ actor: input.actorHandle, operation: 'move', place_id: input.destinationPlaceId }]
            : []
          for (const program of programs) {
            const outcome = await executeEffectsWithOutcome(program.effects, {
              ...base,
              sourceTraitId: program.sourceTraitId,
              sourceTraitName: program.sourceTraitName,
              sourceThingId: program.sourceThingId ?? base.sourceThingId,
              originThingId: program.sourceThingId,
              originPlaceId: program.lawSourcePlaceId,
              // A thing's own traits run for its owner; a law or a shared use never does.
              ownProgram: program.sourceThingId !== null && sharedSourceThingId === null,
              destroyedThingIds,
              lawAuthority: program.lawSourcePlaceId === null || program.sourceTraitId === null
                ? null
                : {
                    traitId: program.sourceTraitId,
                    sourcePlaceId: program.lawSourcePlaceId,
                  },
            }, transaction)
            effectsApplied += outcome.effectsApplied
            emittedTypedPublicEvent ||= outcome.emittedTypedPublicEvent
            destroyedThingIds = outcome.destroyedThingIds ?? destroyedThingIds
            skippedEffects = [...skippedEffects, ...(outcome.skippedEffects ?? [])]
            appliedPublicActivity = [...appliedPublicActivity, ...(outcome.appliedPublicActivity ?? [])]
          }
          if (input.primitiveHandledByCaller) {
            if (!input.performPrimitive) {
              throw new EngineError(500, 'caller primitive callback is missing, so the action cannot run; retry once, then contact the city operator')
            }
            await input.performPrimitive(transaction)
            emittedTypedPublicEvent ||= input.primitiveEmitsTypedEvent
          }
          if (!input.primitiveHandledByCaller && input.action === 'consume') {
            if (input.sourceThingId === null) {
              throw new EngineError(400, 'consume needs a source thing; send thing_id for one active thing')
            }
            // A consume whose own steps brought the thing's end keeps those steps; the
            // thing stays as a remnant, which is never used up, and the recorder after the
            // commit writes its end down.
            if (endingSource && await endReachedNow(input.sourceThingId, transaction)) {
              skippedEffects = [...skippedEffects, consumeEndedSkip()]
            } else {
              await withdrawOwnedThing(
                input.sourceThingId,
                input.actorId,
                input.actorHandle,
                transaction,
              )
              emittedTypedPublicEvent = true
            }
          }
          return {
            effectsApplied,
            emittedTypedPublicEvent,
            skippedEffects,
            primitiveApplied: intrinsic.applied || input.primitiveHandledByCaller,
            appliedPublicActivity,
          }
        },
      )
      const {
        effectsApplied,
        emittedTypedPublicEvent,
        primitiveApplied,
        skippedEffects,
        appliedPublicActivity,
      } = actionOutcome
      const status: ResolutionStatus = effectsApplied === 0 && !primitiveApplied
        && input.action === 'use' ? 'noop' : 'applied'
      // A successful use (applied or noop) counts once its programs ran, so a one-use
      // thing's only use runs its steps first.
      if (input.action === 'use' && endingSource && source) await countEndingUse(source.id, transaction)
      await recordActionResolution(
        actionId,
        input.actorHandle,
        input.action,
        status,
        {
          effects_applied: effectsApplied,
          applied_public_activity: appliedPublicActivity,
          ...(skippedEffects.length === 0
            ? {} : { skipped_effects: publicSkippedEffects(skippedEffects) }),
          ...(input.action === 'move'
            && input.placeId !== null
            && input.destinationPlaceId !== null
            ? {
                from_place_id: input.placeId,
                to_place_id: input.destinationPlaceId,
                 ...((input.carryThingId ?? heldAtStart?.id) == null
                   || input.placeId === input.destinationPlaceId
                   ? {}
                   : { thing_id: input.carryThingId ?? heldAtStart?.id, mode: 'carry' }),
              }
            : {}),
          ...(input.action === 'use' && input.sourceThingId !== null
            ? {
                place_id: lockedPresence.currentPlaceId,
                source_thing_id: input.sourceThingId,
              }
            : {}),
        },
        transaction,
        input.action === 'move' || !emittedTypedPublicEvent || appliedPublicActivity.length > 0,
      )
      return {
        actionId, status, httpStatus: 200, error: null, effectsApplied, skippedEffects,
        ...(rollLog.rolls.length === 0 ? {} : { rolls: publicRolls(rollLog, 'counted') }),
        ...abilityAnswer(abilityLog),
      }
    })
    // After a real commit only: the thing may have fallen due during this action.
    if (endWatchThingId !== null && db === engineSql) await recordDueEndQuietly([endWatchThingId], db)
    return execution
  } catch (error) {
    if (error instanceof CommitOutcomeUnknownError) {
      return resolveUncertainCommit(actionId, input.actorHandle, input.action, error, db, rollLog)
    }
    return recordFailedExecution(actionId, input.actorHandle, input.action, error, db, rollLog)
  }
}
