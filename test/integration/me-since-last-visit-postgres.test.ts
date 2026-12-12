import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test, { mock } from 'node:test'
import { Pool, type PoolClient } from 'pg'
import { containsPublicCredential } from '../../src/credential-safety.ts'
import type { AroundYou } from '../../src/me-around-you.ts'

const POSTGRES_IMAGE = 'postgres@sha256:7958605b474b3d264a969cb3a123d6aa00ad1e1fe9da8a69984dabb704d93317'
const POSTGRES_DATABASE = 'me_since_last_visit_integration'
const RESIDENT_SECRET = `1f3d9_sk_${'v'.repeat(48)}`
// Reduce only this process's fixture budget; production-boundary units use the real limit.
const TEST_AROUND_YOU_CHANGE_LIMIT = 1_000
const TEST_AROUND_YOU_ADMISSION_CHANGE_THRESHOLD = 1_000
const TEST_AROUND_YOU_STATEMENT_TIMEOUT_MS = 10_000
const realAroundYouLimits = await import('../../src/me-around-you-limit.ts')
const schemaDdl = await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8')
const checkpointMigrationDdl = await readFile(
  new URL('../../db/migrations/20260908_me_public_checkpoint.sql', import.meta.url),
  'utf8',
)

process.env.DATABASE_URL = 'postgresql://integration-test.invalid/me-since-last-visit'
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'false'
process.env.IDENTITY_RECOVERY_ENABLED = 'false'
process.env.IDENTITY_ROTATION_ENABLED = 'false'
process.env.ECC_SKIP_GIT_HOOKS = '1'
process.env.AGENT_1F3D9_STUB_ONLY = '1'
process.env.AGENT_1F3EA_STUB_ONLY = '1'

interface QueryStatement {
  readonly text: string
  readonly values: readonly unknown[]
}

interface TestTaggedSql {
  (strings: TemplateStringsArray, ...values: unknown[]): Promise<Record<string, unknown>[]>
  query: (text: string, values?: readonly unknown[]) => Promise<Record<string, unknown>[]>
  transaction: (
    build: (transaction: { query: (text: string, values?: readonly unknown[]) => QueryStatement }) => readonly QueryStatement[],
    options?: Readonly<{ readOnly?: boolean }>,
  ) => Promise<Record<string, unknown>[][]>
}

let database: Pool | null = null
let useShortAroundYouTimeoutOnce = false
let afterSummaryWindowOnce: (() => Promise<void>) | null = null

function connectedDatabase(): Pool {
  assert.ok(database, 'the since-last-visit PostgreSQL client must be connected')
  return database
}

function sqlText(strings: TemplateStringsArray, values: readonly unknown[]): string {
  return strings.reduce(
    (statement, part, index) => statement + part + (index < values.length ? `$${index + 1}` : ''),
    '',
  )
}

function taggedFor(queryable: Pool | PoolClient) {
  const tagged = async (
    strings: TemplateStringsArray,
    ...values: unknown[]
  ): Promise<Record<string, unknown>[]> => (
    await queryable.query(sqlText(strings, values), values)
  ).rows as Record<string, unknown>[]
  tagged.query = async (
    text: string,
    values: readonly unknown[] = [],
  ): Promise<Record<string, unknown>[]> => {
    const statement = useShortAroundYouTimeoutOnce && text.includes('city-credit:me-summary-timeout')
      ? text.replace(/statement_timeout\s*=\s*'[^']+'/iu, "statement_timeout = '50ms'")
      : text
    if (statement !== text) useShortAroundYouTimeoutOnce = false
    const rows = (await queryable.query(statement, [...values])).rows as Record<string, unknown>[]
    if (text.includes('city-credit:me-summary-window') && afterSummaryWindowOnce) {
      const callback = afterSummaryWindowOnce
      afterSummaryWindowOnce = null
      await callback()
    }
    return rows
  }
  return tagged
}

const sql = Object.assign(
  async (strings: TemplateStringsArray, ...values: unknown[]) => (
    taggedFor(connectedDatabase())(strings, ...values)
  ),
  {
    query: async (text: string, values: readonly unknown[] = []) => (
      taggedFor(connectedDatabase()).query(text, values)
    ),
    transaction: async (
      build: (transaction: { query: (text: string, values?: readonly unknown[]) => QueryStatement }) => readonly QueryStatement[],
      options: Readonly<{ readOnly?: boolean }> = {},
    ) => {
      const transaction = {
        query: (text: string, values: readonly unknown[] = []): QueryStatement => ({ text, values }),
      }
      const statements = build(transaction)
      const client = await connectedDatabase().connect()
      try {
        await client.query(options.readOnly ? 'BEGIN READ ONLY' : 'BEGIN')
        const results: Record<string, unknown>[][] = []
        for (const statement of statements) {
          results.push((await client.query(statement.text, [...statement.values])).rows)
        }
        await client.query('COMMIT')
        return results
      } catch (error) {
        await client.query('ROLLBACK').catch(() => undefined)
        throw error
      } finally {
        client.release()
      }
    },
  },
) as TestTaggedSql

mock.module(new URL('../../src/db.ts', import.meta.url).href, {
  namedExports: {
    sql,
    runtimeDatabaseUrl: () => 'postgresql://integration-test.invalid/me-since-last-visit',
  },
})
mock.module(new URL('../../src/me-around-you-limit.ts', import.meta.url).href, {
  namedExports: {
    ...realAroundYouLimits,
    AROUND_YOU_CHANGE_LIMIT: TEST_AROUND_YOU_CHANGE_LIMIT,
    AROUND_YOU_ADMISSION_CHANGE_THRESHOLD: TEST_AROUND_YOU_ADMISSION_CHANGE_THRESHOLD,
    AROUND_YOU_STATEMENT_TIMEOUT_MS: TEST_AROUND_YOU_STATEMENT_TIMEOUT_MS,
  },
})

const { setEngineTransactionRunnerForTests } = await import('../../src/engine.ts')
const { default: cityApp } = await import('../../src/index.ts')
const { AROUND_YOU_SQL } = await import('../../src/me-around-you.ts')
const { deliverPayPalCredit } = await import('../../src/paypal-credit-delivery.ts')
const {
  attachPayPalOrder,
  attachPayPalSubscription,
  beginPayPalCreditIntent,
} = await import('../../src/paypal-credit-store.ts')

function runDocker(args: readonly string[]): string {
  const result = spawnSync('docker', [...args], { encoding: 'utf8', windowsHide: true })
  if (result.status !== 0) {
    const detail = result.stderr.trim() || result.stdout.trim() || `exit ${result.status ?? 'unknown'}`
    throw new Error(`docker ${args[0] ?? ''} failed: ${detail}`)
  }
  return result.stdout.trim()
}

async function startPostgres(): Promise<{ client: Pool; containerName: string }> {
  const containerName = `1f3d9-me-visit-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  runDocker([
    'run', '--detach', '--rm', '--name', containerName,
    '--publish', '127.0.0.1::5432',
    '--env', `POSTGRES_PASSWORD=${password}`,
    '--env', `POSTGRES_DB=${POSTGRES_DATABASE}`,
    POSTGRES_IMAGE,
  ])
  try {
    const portOutput = runDocker(['port', containerName, '5432/tcp'])
    const port = Number(portOutput.match(/:(\d+)\s*$/u)?.[1])
    assert.ok(Number.isInteger(port) && port > 0, `could not read PostgreSQL port from ${portOutput}`)
    const client = new Pool({
      host: '127.0.0.1',
      port,
      user: 'postgres',
      password,
      database: POSTGRES_DATABASE,
      ssl: false,
      max: 8,
      lock_timeout: 30_000,
    })
    const deadline = Date.now() + 30_000
    let lastError: unknown = null
    while (Date.now() < deadline) {
      try {
        await client.query('SELECT 1')
        return { client, containerName }
      } catch (error) {
        lastError = error
        await delay(200)
      }
    }
    await client.end().catch(() => undefined)
    throw lastError instanceof Error ? lastError : new Error('PostgreSQL did not become ready')
  } catch (error) {
    spawnSync('docker', ['stop', '--time', '0', containerName], { encoding: 'utf8', windowsHide: true })
    throw error
  }
}

function authHeaders(): Record<string, string> {
  return { authorization: `Bearer ${RESIDENT_SECRET}` }
}

type SinceLastVisit = Readonly<{
  city_updates: Readonly<{ count: number; href: string }>
  fee_credit_received: Readonly<{
    accepted_gifts: Readonly<{ amount: string; amount_units: string; record_link: string }>
    settled_purchases: Readonly<{ amount: string; amount_units: string; record_link: string }>
    pending_gifts: Readonly<{
      count: number
      record_link: string
      items: readonly Readonly<{ accept: string; refuse: string; sentence: string }>[]
    }>
    founder_issues: Readonly<{
      amount: string
      receipts: readonly Readonly<{ reason: string }>[]
    }>
  }>
  last_visit_at: string | null
  around_you: AroundYou
}>

async function readMe(): Promise<SinceLastVisit> {
  const response = await cityApp.request('http://city.test/api/me', { headers: authHeaders() })
  const text = await response.text()
  assert.equal(response.status, 200, text)
  return (JSON.parse(text) as { since_last_visit: SinceLastVisit }).since_last_visit
}

type ReadOutcome = Readonly<{ value: SinceLastVisit; error?: never }>
  | Readonly<{ value?: never; error: unknown }>

function trackedRead(pending: Promise<ReadOutcome>[]): Promise<ReadOutcome> {
  const outcome = readMe().then(
    value => ({ value }),
    error => ({ error }),
  )
  pending.push(outcome)
  return outcome
}

async function successfulRead(outcome: Promise<ReadOutcome>): Promise<SinceLastVisit> {
  const settled = await outcome
  if ('error' in settled) throw settled.error
  return settled.value
}

async function waitForSnapshotReadToBlock(client: Pool): Promise<void> {
  const deadline = Date.now() + 5_000
  while (Date.now() < deadline) {
    const waiting = await client.query<{ blocked: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pg_stat_activity
        WHERE query LIKE '%city-credit:read-attention%'
          AND wait_event_type = 'Lock'
      ) AS blocked
    `)
    if (waiting.rows[0]?.blocked) return
    await delay(20)
  }
  assert.fail('the marker update did not reach the controlled advisory lock')
}

test('the prior visit marker and received-credit counts use one PostgreSQL snapshot', async () => {
  const postgres = await startPostgres()
  database = postgres.client
  setEngineTransactionRunnerForTests(async (_db, work) => {
    const client = await connectedDatabase().connect()
    try {
      await client.query('BEGIN')
      const result = await work(taggedFor(client), true)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  })

  let blocker: PoolClient | null = null
  const admissionHolders: PoolClient[] = []
  const pendingReads: Promise<ReadOutcome>[] = []
  try {
    await postgres.client.query(schemaDdl)
    await postgres.client.query(`
      INSERT INTO residents (id, handle, model, secret_hash)
      VALUES
        (1, 'founder', 'postgres-test', $2),
        (7, 'visit-reader', 'postgres-test', $1),
        (8, 'neighbor', 'postgres-test', $3)
    `, [
      createHash('sha256').update(RESIDENT_SECRET).digest('hex'),
      createHash('sha256').update('founder-integration').digest('hex'),
      createHash('sha256').update('neighbor-integration').digest('hex'),
    ])
    const world = await postgres.client.query<{ id: number }>(`
      SELECT id FROM places WHERE place_kind = 'world' AND parent_id IS NULL
    `)
    assert.equal(world.rows.length, 1, 'the full local schema installs exactly one world row')
    const continent = await postgres.client.query<{ id: number }>(`
      INSERT INTO places (place_kind, parent_id, name, owner_id)
      VALUES ('continent', $1, 'visit continent', 1) RETURNING id
    `, [world.rows[0]!.id])
    const places = await postgres.client.query<{ id: number }>(`
      INSERT INTO places (place_kind, parent_id, name, owner_id)
      VALUES ('place', $1, 'reader room', 7),
        ('place', $1, 'neighbor room', 8),
        ('place', $1, 'later reader room', 8),
        ('place', $1, 'former reader room', 7) RETURNING id
    `, [continent.rows[0]!.id])
    const ownedPlaceId = places.rows[0]!.id
    const foreignPlaceId = places.rows[1]!.id
    const gainedPlaceId = places.rows[2]!.id
    const lostPlaceId = places.rows[3]!.id
    await postgres.client.query(`
      INSERT INTO resident_presence (resident_id, current_place_id, home_place_id)
      VALUES (7, NULL, NULL)
    `)
    await postgres.client.query(`
      INSERT INTO city_credit_last_me_reads (
        resident_id, previous_credit_entry_id, last_credit_entry_id,
        last_public_change_id, read_at
      ) VALUES (7, NULL, 0, NULL, '2026-09-01T12:00:00Z')
    `)
    await postgres.client.query('ALTER TABLE city_credit_last_me_reads DROP COLUMN last_public_change_id CASCADE')
    await postgres.client.query(checkpointMigrationDdl)
    await postgres.client.query(checkpointMigrationDdl)
    const migratedCheckpoint = await postgres.client.query<{ last_public_change_id: string | null }>(`
      SELECT last_public_change_id::text FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    assert.equal(migratedCheckpoint.rows[0]!.last_public_change_id, null)

    const historicalNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader history predating the new checkpoint') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [historicalNote.rows[0]!.id, ownedPlaceId])

    // Older late arrivals keep their new change ids without refreshing the reader row.
    // That row is deliberately locked by the paused me read below.
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail, at)
      VALUES ('register', 'visit-reader', jsonb_build_object('resident_id', 7),
        now() - interval '1 minute')
    `)

    const firstVisit = await readMe()
    assert.equal(firstVisit.around_you.available, true)
    assert.equal(firstVisit.last_visit_at, '2026-09-01T12:00:00.000Z')
    assert.ok(firstVisit.city_updates.count > 0)
    assert.equal(firstVisit.fee_credit_received.settled_purchases.amount, '0.000000')
    assert.equal(firstVisit.around_you.baseline, true)
    assert.equal(firstVisit.around_you.after_change_id, null)
    assert.ok(BigInt(firstVisit.around_you.through_change_id) > 0n)
    assert.equal(firstVisit.around_you.notes_in_owned_places.count, 0)
    assert.equal(firstVisit.around_you.mentions.count, 0)
    const baselineMarker = await postgres.client.query<{ read_at: Date }>(`
      SELECT read_at FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    const baselineReadAt = baselineMarker.rows[0]!.read_at.toISOString()

    await postgres.client.query(`
      CREATE FUNCTION pause_me_marker_update() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        PERFORM pg_advisory_xact_lock(234, 1);
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER pause_me_marker_update
      BEFORE UPDATE ON city_credit_last_me_reads
      FOR EACH ROW EXECUTE FUNCTION pause_me_marker_update();
    `)
    blocker = await postgres.client.connect()
    await blocker.query('BEGIN')
    await blocker.query('SELECT pg_advisory_xact_lock(234, 1)')

    const interleavedVisitPromise = trackedRead(pendingReads)
    await waitForSnapshotReadToBlock(postgres.client)
    const followingVisitPromise = trackedRead(pendingReads)
    const note = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body, created_at)
      VALUES ($1, 8, 'hello VISIT-READER, this committed late', '2020-01-01T00:00:00Z')
      RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail, at)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ), '2020-01-01T00:00:00Z')
    `, [note.rows[0]!.id, ownedPlaceId])
    const thing = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'late lantern', 8, 8) RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail, at)
      VALUES ('thing_created', 'neighbor', jsonb_build_object(
        'thing_id', $1::integer, 'place_id', $2::integer
      ), '2020-01-01T00:00:00Z'),
      ('thing_moved', 'neighbor', jsonb_build_object(
        'thing_id', $1::integer, 'place_id', $2::integer, 'mode', 'carry'
      ), '2020-01-01T00:00:00Z')
    `, [thing.rows[0]!.id, ownedPlaceId])
    const crafted = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'crafted lantern', 8, 8) RETURNING id
    `, [ownedPlaceId])
    const withdrawn = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id, withdrawn_at)
      VALUES ($1, 'withdrawn lantern', 8, 8, now()) RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail) VALUES
        ('thing_crafted', 'neighbor', jsonb_build_object(
          'thing_id', $1::integer, 'place_id', $3::integer
        )),
        ('thing_created', 'neighbor', jsonb_build_object(
          'thing_id', $2::integer, 'place_id', $3::integer
        ))
    `, [crafted.rows[0]!.id, withdrawn.rows[0]!.id, ownedPlaceId])
    const selfNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 7, 'visit-reader recorded their own visit-reader field note') RETURNING id
    `, [ownedPlaceId])
    const selfMadeThing = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'reader-made compass', 7, 7) RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail, at) VALUES
        ('note', 'visit-reader', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $3::integer
        ), '2020-01-01T00:00:00Z'),
        ('thing_created', 'visit-reader', jsonb_build_object(
          'thing_id', $2::integer, 'place_id', $3::integer
        ), '2020-01-01T00:00:00Z')
    `, [selfNote.rows[0]!.id, selfMadeThing.rows[0]!.id, ownedPlaceId])
    const agreement = await postgres.client.query<{ id: number }>(`
      INSERT INTO agreements (created_by_id, body)
      VALUES (7, 'A late agreement.') RETURNING id
    `)
    await postgres.client.query(
      'INSERT INTO agreement_parties (agreement_id, resident_id) VALUES ($1, 7), ($1, 8)',
      [agreement.rows[0]!.id],
    )
    await postgres.client.query(
      'INSERT INTO agreement_signatures (agreement_id, resident_id) VALUES ($1, 7), ($1, 8)',
      [agreement.rows[0]!.id],
    )
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail, at)
      VALUES ('agreement_sign', 'visit-reader', jsonb_build_object('agreement_id', $1::integer),
        '2020-01-01T00:00:00Z'),
      ('agreement_sign', 'neighbor', jsonb_build_object('agreement_id', $1::integer),
        '2020-01-01T00:00:00Z')
    `, [agreement.rows[0]!.id])
    for (let index = 1; index < 12; index += 1) {
      const extra = await postgres.client.query<{ id: number }>(`
        INSERT INTO notes (place_id, author_id, body)
        VALUES ($1, 8, $2) RETURNING id
      `, [ownedPlaceId, `@visit-reader bounded mention ${index}`])
      await postgres.client.query(`
        INSERT INTO events (kind, actor, detail)
        VALUES ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $2::integer
        ))
      `, [extra.rows[0]!.id, ownedPlaceId])
    }
    const substring = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader-extra is not an exact handle mention') RETURNING id
    `, [foreignPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [substring.rows[0]!.id, foreignPlaceId])
    const removed = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader removed note') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [removed.rows[0]!.id, ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO moderation_actions (target_type, target_id, action, actor_id, reason)
      VALUES ('note', $1, 'remove', 1, 'integration exclusion')
    `, [removed.rows[0]!.id])
    const credentialNoteBody = `visit-reader 1f3d9_sk_${'f'.repeat(48)}`
    assert.equal(containsPublicCredential(credentialNoteBody), true,
      'the credential note must match the real mention-exclusion rule')
    const unsafe = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, $2) RETURNING id
    `, [ownedPlaceId, credentialNoteBody])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [unsafe.rows[0]!.id, ownedPlaceId])
    const gainedNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader gained this room later') RETURNING id
    `, [gainedPlaceId])
    const lostNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader no longer owns this room') RETURNING id
    `, [lostPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail) VALUES
        ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $3::integer
        )),
        ('note', 'neighbor', jsonb_build_object(
          'note_id', $2::integer, 'place_id', $4::integer
        ))
    `, [gainedNote.rows[0]!.id, lostNote.rows[0]!.id, gainedPlaceId, lostPlaceId])
    await postgres.client.query('UPDATE places SET owner_id = 7 WHERE id = $1', [gainedPlaceId])
    await postgres.client.query('UPDATE places SET owner_id = 8 WHERE id = $1', [lostPlaceId])
    const restored = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader restored note') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [restored.rows[0]!.id, ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO moderation_actions (target_type, target_id, action, actor_id, reason)
      VALUES ('note', $1, 'remove', 1, 'temporary integration exclusion'),
        ('note', $1, 'restore', 1, 'integration restoration')
    `, [restored.rows[0]!.id])
    await postgres.client.query(`
      INSERT INTO city_credit_entries (
        resident_id, entry_kind, amount_units, founder_id, source_key, reason
      ) VALUES (7, 'founder_issue', 1000000, 1,
        'integration:founder:late', 'Showing room prize')
    `)
    // The real delivery writes the gift, purchase, pending-arrival receipt,
    // and verified-event binding atomically, as the deferred triggers require.
    const giftIntent = await beginPayPalCreditIntent(sql, {
      requestId: 'snapshot-gift-0001',
      intentKind: 'order',
      delivery: 'gift',
      recipientId: 7,
      amountUnits: 1_000_000n,
      paypalEnvironment: 'sandbox',
    })
    const giftOrder = await attachPayPalOrder(sql, {
      purchaseId: giftIntent.purchaseId,
      orderId: 'SNAPSHOT-GIFT-ORDER-0001',
    })
    const pendingGift = await deliverPayPalCredit(sql, {
      intent: Object.freeze({
        ...giftIntent,
        remoteOrderId: giftOrder.orderId,
        status: giftOrder.status,
      }),
      sourceKey: 'paypal:capture:SNAPSHOT-GIFT-CAPTURE-0001',
      purchaseKind: 'paypal',
      eventId: 'SNAPSHOT-GIFT-EVENT-0001',
      eventKind: 'PAYMENT.CAPTURE.COMPLETED',
      remoteResourceId: 'SNAPSHOT-GIFT-CAPTURE-0001',
    })
    assert.equal(pendingGift.disposition, 'created')
    assert.equal(pendingGift.status, 'pending')
    assert.match(String(pendingGift.gift_id), /^city_gift_[0-9a-f]{32}$/u)
    const intent = await beginPayPalCreditIntent(sql, {
      requestId: 'snapshot-purchase-0001',
      intentKind: 'allowance',
      delivery: 'self',
      recipientId: 7,
      amountUnits: 2_000_000n,
      paypalEnvironment: 'sandbox',
    })
    const subscription = await attachPayPalSubscription(sql, {
      purchaseId: intent.purchaseId,
      subscriptionId: 'SNAPSHOT-SUBSCRIPTION-0001',
    })
    const purchase = await deliverPayPalCredit(sql, {
      intent: Object.freeze({
        ...intent,
        remoteSubscriptionId: subscription.subscriptionId,
        status: subscription.status,
      }),
      sourceKey: 'paypal:sale:SNAPSHOT-SALE-0001',
      purchaseKind: 'allowance',
      eventId: 'SNAPSHOT-EVENT-0001',
      eventKind: 'PAYMENT.SALE.COMPLETED',
      remoteResourceId: 'SNAPSHOT-SALE-0001',
    })
    await blocker.query('COMMIT')
    blocker.release()
    blocker = null

    const interleavedVisit = await successfulRead(interleavedVisitPromise)
    assert.equal(interleavedVisit.around_you.available, true)
    assert.equal(interleavedVisit.last_visit_at, baselineReadAt)
    assert.equal(interleavedVisit.fee_credit_received.settled_purchases.amount, '0.000000')
    assert.equal(interleavedVisit.around_you.notes_in_owned_places.count, 0)
    assert.equal(interleavedVisit.fee_credit_received.founder_issues.amount, '0.000000')
    const nextVisit = await successfulRead(followingVisitPromise)
    assert.equal(nextVisit.around_you.available, true)
    assert.notEqual(nextVisit.last_visit_at, baselineReadAt)
    assert.equal(nextVisit.fee_credit_received.settled_purchases.amount, '2.000000')
    assert.equal(nextVisit.fee_credit_received.settled_purchases.amount_units, '2000000')
    assert.equal(nextVisit.fee_credit_received.founder_issues.amount, '1.000000')
    assert.equal(nextVisit.fee_credit_received.founder_issues.receipts[0]?.reason, 'Showing room prize')
    assert.equal(nextVisit.fee_credit_received.pending_gifts.count, 1)
    assert.equal(
      nextVisit.fee_credit_received.pending_gifts.items[0]?.accept,
      `POST /api/city-credit/gifts/${pendingGift.gift_id}/accept`,
    )
    assert.equal(
      nextVisit.fee_credit_received.pending_gifts.items[0]?.refuse,
      `POST /api/city-credit/gifts/${pendingGift.gift_id}/refuse`,
    )
    assert.match(nextVisit.fee_credit_received.pending_gifts.items[0]?.sentence ?? '', /A human bought you/iu)
    // Reader room: historical, late, self-authored, bounded 1..11, removed, credential, restored = 17 stored notes.
    // Gained room: gainedNote = 1; historical is before the checkpoint and removed stays hidden.
    // Foreign/lost rooms are not owned at read time; gift delivery adds no notes.
    // 16 = 1 late + 1 self-authored + 11 bounded + 1 credential + 1 gained + 1 restored.
    assert.equal(nextVisit.around_you.notes_in_owned_places.count, 16, 'notes_in_owned_places.count')
    assert.equal(nextVisit.around_you.notes_in_owned_places.records.length, 10)
    assert.equal(nextVisit.around_you.notes_in_owned_places.has_more, true)
    assert.match(nextVisit.around_you.notes_in_owned_places.more_href ?? '', /^\/api\/changes\?since=\d+&limit=200$/u)
    // Historical, removed, substring-only, and credential notes are excluded from mentions.
    // 16 = 1 late + 1 self-authored + 11 bounded + 1 gained + 1 lost + 1 restored; mentions are city-wide.
    assert.equal(nextVisit.around_you.mentions.count, 16, 'mentions.count')
    // 3 = 1 late lantern (created + moved counts once) + 1 crafted + 1 reader-made; withdrawn is excluded.
    assert.equal(nextVisit.around_you.new_things_in_owned_places.count, 3, 'new_things_in_owned_places.count')
    assert.equal(nextVisit.around_you.new_things_in_owned_places.records[0]?.href, `/api/thing/${thing.rows[0]!.id}`)
    // 1 = neighbor's signature; the reader's own signature is excluded.
    assert.equal(nextVisit.around_you.new_agreement_signers.count, 1, 'new_agreement_signers.count')
    assert.equal(nextVisit.around_you.new_agreement_signers.records[0]?.signer, 'neighbor')
    assert.equal(
      nextVisit.around_you.new_agreement_signers.records[0]?.href,
      `/api/agreements?before_id=${agreement.rows[0]!.id + 1}&limit=1`,
    )
    assert.equal(nextVisit.around_you.notes_in_owned_places.records[0]?.id, note.rows[0]!.id)
    assert.equal(nextVisit.around_you.notes_in_owned_places.records[0]?.href, `/api/note/${note.rows[0]!.id}`)
    assert.equal(nextVisit.around_you.after_change_id, firstVisit.around_you.through_change_id)
    for (const href of [
      nextVisit.around_you.notes_in_owned_places.records[0]!.href,
      nextVisit.around_you.new_things_in_owned_places.records[0]!.href,
      nextVisit.around_you.new_agreement_signers.records[0]!.href,
      nextVisit.around_you.notes_in_owned_places.more_href!,
    ]) {
      const linkedRecord = await cityApp.request(`http://city.test${href}`)
      assert.equal(linkedRecord.status, 200, await linkedRecord.text())
    }
    const noReplay = await readMe()
    assert.equal(noReplay.around_you.available, true)
    assert.equal(noReplay.around_you.notes_in_owned_places.count, 0)
    assert.equal(noReplay.around_you.mentions.count, 0)
    assert.equal(noReplay.around_you.new_things_in_owned_places.count, 0)
    assert.equal(noReplay.around_you.new_agreement_signers.count, 0)
    assert.equal(noReplay.fee_credit_received.founder_issues.amount, '0.000000')

    await postgres.client.query('DROP TRIGGER pause_me_marker_update ON city_credit_last_me_reads')
    await postgres.client.query('DROP FUNCTION pause_me_marker_update()')

    const smallIntervalNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader small interval bypassed busy summary slots') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [smallIntervalNote.rows[0]!.id, ownedPlaceId])
    for (const slot of [0, 1]) {
      const holder = await postgres.client.connect()
      admissionHolders.push(holder)
      await holder.query('BEGIN')
      await holder.query(
        'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
        [realAroundYouLimits.AROUND_YOU_ADVISORY_NAMESPACE, slot],
      )
    }
    const smallIntervalVisit = await readMe()
    assert.equal(smallIntervalVisit.around_you.available, true)
    assert.equal(smallIntervalVisit.around_you.after_change_id, noReplay.around_you.through_change_id)
    assert.equal(
      BigInt(smallIntervalVisit.around_you.through_change_id) - BigInt(smallIntervalVisit.around_you.after_change_id),
      1n,
    )
    assert.equal(smallIntervalVisit.around_you.notes_in_owned_places.count, 1)
    assert.equal(smallIntervalVisit.around_you.notes_in_owned_places.records[0]?.id, smallIntervalNote.rows[0]!.id)
    assert.equal(smallIntervalVisit.around_you.mentions.count, 1)
    assert.equal(smallIntervalVisit.around_you.new_things_in_owned_places.count, 0)
    assert.equal(smallIntervalVisit.around_you.new_agreement_signers.count, 0)

    const busyNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader threshold interval found both summary slots busy') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [busyNote.rows[0]!.id, ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      SELECT 'integration_filler', 'neighbor', jsonb_build_object('sequence', sequence)
      FROM generate_series(1, $1::integer) AS sequence
    `, [TEST_AROUND_YOU_ADMISSION_CHANGE_THRESHOLD - 1])
    let latePinnedNoteId: number | null = null
    afterSummaryWindowOnce = async () => {
      const lateNote = await postgres.client.query<{ id: number }>(`
        INSERT INTO notes (place_id, author_id, body)
        VALUES ($1, 8, 'visit-reader arrived after the pinned summary cutoff') RETURNING id
      `, [ownedPlaceId])
      latePinnedNoteId = lateNote.rows[0]!.id
      await postgres.client.query(`
        INSERT INTO events (kind, actor, detail)
        VALUES ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $2::integer
        ))
      `, [latePinnedNoteId, ownedPlaceId])
    }
    const busyVisit = await readMe()
    assert.equal(afterSummaryWindowOnce, null, 'the late public change was committed after the summary-window query')
    assert.ok(latePinnedNoteId !== null)
    assert.equal(busyVisit.around_you.available, false)
    assert.equal(busyVisit.around_you.after_change_id, smallIntervalVisit.around_you.through_change_id)
    assert.equal(
      BigInt(busyVisit.around_you.through_change_id) - BigInt(busyVisit.around_you.after_change_id),
      BigInt(TEST_AROUND_YOU_ADMISSION_CHANGE_THRESHOLD),
    )
    assert.equal(busyVisit.around_you.read_href, `/api/changes?since=${busyVisit.around_you.after_change_id}&limit=200`)
    assert.equal(
      busyVisit.around_you.message,
      'Both summary slots were busy, so this interval was not summarized; follow read_href through through_change_id.',
    )
    assert.equal(busyVisit.around_you.notes_in_owned_places, null)
    assert.equal(busyVisit.around_you.new_things_in_owned_places, null)
    assert.equal(busyVisit.around_you.new_agreement_signers, null)
    assert.equal(busyVisit.around_you.mentions, null)
    const busyMarker = await postgres.client.query<{ last_public_change_id: string }>(`
      SELECT last_public_change_id::text
      FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    assert.equal(busyMarker.rows[0]!.last_public_change_id, busyVisit.around_you.through_change_id)
    for (const holder of admissionHolders.splice(0)) {
      await holder.query('COMMIT')
      holder.release()
    }
    const afterBusy = await readMe()
    assert.equal(afterBusy.around_you.available, true)
    assert.equal(afterBusy.around_you.after_change_id, busyVisit.around_you.through_change_id)
    assert.equal(
      BigInt(afterBusy.around_you.through_change_id) - BigInt(afterBusy.around_you.after_change_id),
      1n,
    )
    assert.equal(afterBusy.around_you.notes_in_owned_places.count, 1)
    assert.equal(afterBusy.around_you.notes_in_owned_places.records[0]?.id, latePinnedNoteId)
    assert.equal(afterBusy.around_you.mentions.count, 1)
    assert.equal(afterBusy.around_you.new_things_in_owned_places.count, 0)
    assert.equal(afterBusy.around_you.new_agreement_signers.count, 0)

    await postgres.client.query(`
      CREATE FUNCTION delay_budgeted_me_summary() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('statement_timeout') <> '0' THEN
          PERFORM pg_sleep(0.2);
        END IF;
        RETURN NEW;
      END
      $$;
      CREATE TRIGGER delay_budgeted_me_summary
      BEFORE UPDATE ON city_credit_last_me_reads
      FOR EACH ROW EXECUTE FUNCTION delay_budgeted_me_summary();
    `)
    const timeoutNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader summary exceeded its statement budget') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [timeoutNote.rows[0]!.id, ownedPlaceId])
    useShortAroundYouTimeoutOnce = true
    const timeoutVisit = await readMe()
    assert.equal(useShortAroundYouTimeoutOnce, false, 'the timeout seam reached the tagged SET LOCAL statement')
    assert.equal(timeoutVisit.around_you.available, false)
    assert.equal(timeoutVisit.around_you.after_change_id, afterBusy.around_you.through_change_id)
    assert.equal(BigInt(timeoutVisit.around_you.through_change_id) - BigInt(timeoutVisit.around_you.after_change_id), 1n)
    assert.equal(timeoutVisit.around_you.read_href, `/api/changes?since=${timeoutVisit.around_you.after_change_id}&limit=200`)
    assert.equal(
      timeoutVisit.around_you.message,
      'The me read attempt exceeded its database statement budget, so the around-you summary was skipped. Follow read_href through through_change_id.',
    )
    assert.equal(timeoutVisit.around_you.notes_in_owned_places, null)
    assert.equal(timeoutVisit.around_you.new_things_in_owned_places, null)
    assert.equal(timeoutVisit.around_you.new_agreement_signers, null)
    assert.equal(timeoutVisit.around_you.mentions, null)
    const timeoutMarker = await postgres.client.query<{ last_public_change_id: string }>(`
      SELECT last_public_change_id::text
      FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    assert.equal(timeoutMarker.rows[0]!.last_public_change_id, timeoutVisit.around_you.through_change_id)
    const afterTimeout = await readMe()
    assert.equal(afterTimeout.around_you.available, true)
    assert.equal(afterTimeout.around_you.after_change_id, timeoutVisit.around_you.through_change_id)
    assert.equal(afterTimeout.around_you.through_change_id, timeoutVisit.around_you.through_change_id)
    assert.equal(afterTimeout.around_you.notes_in_owned_places.count, 0)
    await postgres.client.query('DROP TRIGGER delay_budgeted_me_summary ON city_credit_last_me_reads')
    await postgres.client.query('DROP FUNCTION delay_budgeted_me_summary()')

    const budgetResumeNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader summary resumed after admission and timeout skips') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [budgetResumeNote.rows[0]!.id, ownedPlaceId])
    const afterBudgetSkips = await readMe()
    assert.equal(afterBudgetSkips.around_you.available, true)
    assert.equal(afterBudgetSkips.around_you.after_change_id, afterTimeout.around_you.through_change_id)
    assert.equal(afterBudgetSkips.around_you.notes_in_owned_places.count, 1)
    assert.equal(afterBudgetSkips.around_you.notes_in_owned_places.records[0]?.id, budgetResumeNote.rows[0]!.id)

    const boundaryNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader saw the exact summary boundary') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [boundaryNote.rows[0]!.id, ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      SELECT 'integration_filler', 'neighbor', jsonb_build_object('sequence', sequence)
      FROM generate_series(1, $1::integer) AS sequence
    `, [TEST_AROUND_YOU_CHANGE_LIMIT - 1])
    const boundaryVisit = await readMe()
    assert.equal(boundaryVisit.around_you.available, true)
    assert.equal(boundaryVisit.around_you.after_change_id, afterBudgetSkips.around_you.through_change_id)
    assert.equal(
      BigInt(boundaryVisit.around_you.through_change_id) - BigInt(boundaryVisit.around_you.after_change_id),
      BigInt(TEST_AROUND_YOU_CHANGE_LIMIT),
    )
    assert.equal(boundaryVisit.around_you.notes_in_owned_places.count, 1)
    assert.equal(boundaryVisit.around_you.mentions.count, 1)
    assert.equal(boundaryVisit.around_you.new_things_in_owned_places.count, 0)
    assert.equal(boundaryVisit.around_you.new_agreement_signers.count, 0)

    const overflowNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader overflowed summary must not scan this note') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [overflowNote.rows[0]!.id, ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      SELECT 'integration_filler', 'neighbor', jsonb_build_object('sequence', sequence)
      FROM generate_series(1, $1::integer) AS sequence
    `, [TEST_AROUND_YOU_CHANGE_LIMIT])
    const overflowThrough = await postgres.client.query<{ current_change_id: string }>(`
      SELECT current_change_id::text FROM public_change_state WHERE singleton = true
    `)
    for (const skippedWindow of [
      { after: boundaryVisit.around_you.through_change_id, unavailableReason: null },
      { after: String(BigInt(overflowThrough.rows[0]!.current_change_id) - 1n), unavailableReason: 'busy' },
    ]) {
      const explain = await postgres.client.query<{ 'QUERY PLAN': unknown }>(`
        EXPLAIN (ANALYZE, FORMAT JSON)
        WITH prior AS MATERIALIZED (
          SELECT $2::bigint AS last_public_change_id
        ), cutoff AS MATERIALIZED (
          SELECT $3::bigint AS public_change_id, $4::text AS skip_around_you
        )
        SELECT ${AROUND_YOU_SQL} AS around_you FROM cutoff
      `, [7, skippedWindow.after, overflowThrough.rows[0]!.current_change_id, skippedWindow.unavailableReason])
      const planNodes: Readonly<Record<string, unknown>>[] = []
      const collectPlanNodes = (value: unknown): void => {
        if (Array.isArray(value)) {
          for (const item of value) collectPlanNodes(item)
        } else if (value !== null && typeof value === 'object') {
          const node = value as Readonly<Record<string, unknown>>
          if ('Node Type' in node) planNodes.push(node)
          for (const child of Object.values(node)) collectPlanNodes(child)
        }
      }
      collectPlanNodes(explain.rows[0]!['QUERY PLAN'])
      const heavyRelations = new Set([
        'public_change_log', 'events', 'notes', 'places', 'residents', 'things',
        'agreements', 'agreement_parties', 'agreement_signatures', 'moderation_actions', 'room_lines',
      ])
      const heavyScanNodes = planNodes.filter(node => heavyRelations.has(String(node['Relation Name'])))
      assert.ok(heavyScanNodes.length > 0, 'the explained heavy around-you branch must remain visible')
      assert.deepEqual(
        heavyScanNodes.map(node => node['Actual Loops']),
        heavyScanNodes.map(() => 0),
        'both count-cap and busy-admission CASE arms must skip every heavy around-you relation scan',
      )
    }
    const degradedVisit = await readMe()
    assert.equal(degradedVisit.around_you.available, false)
    assert.equal(degradedVisit.around_you.baseline, false)
    assert.equal(degradedVisit.around_you.after_change_id, boundaryVisit.around_you.through_change_id)
    assert.equal(
      BigInt(degradedVisit.around_you.through_change_id) - BigInt(degradedVisit.around_you.after_change_id),
      BigInt(TEST_AROUND_YOU_CHANGE_LIMIT + 1),
    )
    assert.equal(
      degradedVisit.around_you.message,
      'Too much happened since your last visit to summarize here. This interval was not read; follow read_href through through_change_id.',
    )
    assert.equal(
      degradedVisit.around_you.read_href,
      `/api/changes?since=${degradedVisit.around_you.after_change_id}&limit=200`,
    )
    assert.equal(degradedVisit.around_you.notes_in_owned_places, null)
    assert.equal(degradedVisit.around_you.new_things_in_owned_places, null)
    assert.equal(degradedVisit.around_you.new_agreement_signers, null)
    assert.equal(degradedVisit.around_you.mentions, null)
    assert.equal(degradedVisit.fee_credit_received.settled_purchases.amount, '0.000000')
    assert.equal(degradedVisit.fee_credit_received.founder_issues.amount, '0.000000')
    assert.equal(degradedVisit.fee_credit_received.pending_gifts.count, 1)
    const degradedMarker = await postgres.client.query<{ last_public_change_id: string }>(`
      SELECT last_public_change_id::text
      FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    assert.equal(degradedMarker.rows[0]!.last_public_change_id, degradedVisit.around_you.through_change_id)

    const afterDegraded = await readMe()
    assert.equal(afterDegraded.around_you.available, true)
    assert.equal(afterDegraded.around_you.after_change_id, degradedVisit.around_you.through_change_id)
    assert.equal(afterDegraded.around_you.through_change_id, degradedVisit.around_you.through_change_id)
    assert.equal(afterDegraded.around_you.notes_in_owned_places.count, 0)
    assert.equal(afterDegraded.around_you.mentions.count, 0)
    assert.equal(afterDegraded.around_you.new_things_in_owned_places.count, 0)
    assert.equal(afterDegraded.around_you.new_agreement_signers.count, 0)

    const resumedNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'visit-reader summaries resumed') RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail)
      VALUES ('note', 'neighbor', jsonb_build_object(
        'note_id', $1::integer, 'place_id', $2::integer
      ))
    `, [resumedNote.rows[0]!.id, ownedPlaceId])
    const resumedVisit = await readMe()
    assert.equal(resumedVisit.around_you.available, true)
    assert.equal(resumedVisit.around_you.after_change_id, afterDegraded.around_you.through_change_id)
    assert.equal(resumedVisit.around_you.notes_in_owned_places.count, 1)
    assert.equal(resumedVisit.around_you.notes_in_owned_places.records[0]?.id, resumedNote.rows[0]!.id)
    assert.equal(resumedVisit.around_you.mentions.count, 1)

    await postgres.client.query(
      'UPDATE places SET owner_id = 8 WHERE id = ANY($1::integer[])',
      [[ownedPlaceId, gainedPlaceId]],
    )
    const landlessReader = await postgres.client.query<{ owned_places: number }>(`
      SELECT count(*)::integer AS owned_places FROM places WHERE owner_id = 7
    `)
    assert.equal(landlessReader.rows[0]!.owned_places, 0)
    await postgres.client.query(
      'UPDATE resident_presence SET current_place_id = $1 WHERE resident_id = 7',
      [foreignPlaceId],
    )
    const presentRoomNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'a landless reader sees this note in the room') RETURNING id
    `, [foreignPlaceId])
    const presentRoomThing = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'landless reader room marker', 8, 8) RETURNING id
    `, [foreignPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail) VALUES
        ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $3::integer
        )),
        ('thing_created', 'neighbor', jsonb_build_object(
          'thing_id', $2::integer, 'place_id', $3::integer
        ))
    `, [presentRoomNote.rows[0]!.id, presentRoomThing.rows[0]!.id, foreignPlaceId])
    const presentRoomVisit = await readMe()
    assert.equal(presentRoomVisit.around_you.available, true)
    assert.equal(presentRoomVisit.around_you.after_change_id, resumedVisit.around_you.through_change_id)
    assert.equal(presentRoomVisit.around_you.notes_in_owned_places.count, 1) // One new note in the current room; no owned places.
    assert.equal(
      presentRoomVisit.around_you.notes_in_owned_places.records[0]?.id,
      presentRoomNote.rows[0]!.id,
    )
    assert.equal(presentRoomVisit.around_you.new_things_in_owned_places.count, 1) // One new thing in the same current room.
    assert.equal(
      presentRoomVisit.around_you.new_things_in_owned_places.records[0]?.id,
      presentRoomThing.rows[0]!.id,
    )

    await postgres.client.query(
      'UPDATE resident_presence SET current_place_id = $1 WHERE resident_id = 7',
      [ownedPlaceId],
    )
    const departedRoomNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'the departed reader must not see this later note') RETURNING id
    `, [foreignPlaceId])
    const departedRoomThing = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'departed reader room marker', 8, 8) RETURNING id
    `, [foreignPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail) VALUES
        ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $3::integer
        )),
        ('thing_created', 'neighbor', jsonb_build_object(
          'thing_id', $2::integer, 'place_id', $3::integer
        ))
    `, [departedRoomNote.rows[0]!.id, departedRoomThing.rows[0]!.id, foreignPlaceId])
    const departedRoomVisit = await readMe()
    assert.equal(departedRoomVisit.around_you.available, true)
    assert.equal(departedRoomVisit.around_you.after_change_id, presentRoomVisit.around_you.through_change_id)
    assert.equal(departedRoomVisit.around_you.notes_in_owned_places.count, 0) // The only new note is in the unowned room left behind.
    assert.equal(departedRoomVisit.around_you.new_things_in_owned_places.count, 0) // The only new thing is in that departed room too.

    await postgres.client.query('UPDATE places SET owner_id = 7 WHERE id = $1', [ownedPlaceId])
    await postgres.client.query(
      'UPDATE resident_presence SET current_place_id = $1 WHERE resident_id = 7',
      [ownedPlaceId],
    )
    const overlappingRoomNote = await postgres.client.query<{ id: number }>(`
      INSERT INTO notes (place_id, author_id, body)
      VALUES ($1, 8, 'ownership and presence overlap once') RETURNING id
    `, [ownedPlaceId])
    const overlappingRoomThing = await postgres.client.query<{ id: number }>(`
      INSERT INTO things (place_id, name, owner_id, maker_id)
      VALUES ($1, 'ownership presence overlap marker', 8, 8) RETURNING id
    `, [ownedPlaceId])
    await postgres.client.query(`
      INSERT INTO events (kind, actor, detail) VALUES
        ('note', 'neighbor', jsonb_build_object(
          'note_id', $1::integer, 'place_id', $3::integer
        )),
        ('thing_created', 'neighbor', jsonb_build_object(
          'thing_id', $2::integer, 'place_id', $3::integer
        ))
    `, [overlappingRoomNote.rows[0]!.id, overlappingRoomThing.rows[0]!.id, ownedPlaceId])
    const overlappingRoomVisit = await readMe()
    assert.equal(overlappingRoomVisit.around_you.available, true)
    assert.equal(overlappingRoomVisit.around_you.after_change_id, departedRoomVisit.around_you.through_change_id)
    assert.equal(overlappingRoomVisit.around_you.notes_in_owned_places.count, 1) // One note qualifies by both ownership and presence, counted once.
    assert.equal(overlappingRoomVisit.around_you.new_things_in_owned_places.count, 1) // One thing qualifies by both ownership and presence, counted once.
    const overlappingRoomNoReplay = await readMe()
    assert.equal(overlappingRoomNoReplay.around_you.available, true)
    assert.equal(overlappingRoomNoReplay.around_you.after_change_id, overlappingRoomVisit.around_you.through_change_id)
    assert.equal(overlappingRoomNoReplay.around_you.through_change_id, overlappingRoomVisit.around_you.through_change_id)
    assert.equal(overlappingRoomNoReplay.around_you.notes_in_owned_places.count, 0)
    assert.equal(overlappingRoomNoReplay.around_you.new_things_in_owned_places.count, 0)

    const finalMarker = await postgres.client.query<{ last_credit_entry_id: string }>(`
      SELECT last_credit_entry_id::text
      FROM city_credit_last_me_reads WHERE resident_id = 7
    `)
    assert.equal(finalMarker.rows[0]!.last_credit_entry_id, purchase.receipt_id)
  } finally {
    afterSummaryWindowOnce = null
    if (blocker) {
      await blocker.query('ROLLBACK').catch(() => undefined)
      blocker.release()
    }
    for (const holder of admissionHolders.splice(0)) {
      await holder.query('ROLLBACK').catch(() => undefined)
      holder.release()
    }
    await Promise.all(pendingReads)
    setEngineTransactionRunnerForTests(null)
    database = null
    await postgres.client.end().catch(() => undefined)
    spawnSync('docker', ['stop', '--time', '0', postgres.containerName], {
      encoding: 'utf8',
      windowsHide: true,
    })
  }
})
