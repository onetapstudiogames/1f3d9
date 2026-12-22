import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Pool } from 'pg'
import type { CityCreditDatabase } from '../../src/city-credit.ts'
import { submitFreeCreditRequest } from '../../src/free-credit-requests.ts'
import {
  parsePostcardCredit,
  POSTCARD_CREDIT_REASON,
  sendPostcardCredit,
  type PostcardCreditTransaction,
} from '../../src/postcards/credit.ts'
import { POSTCARD_EDITION } from '../../src/postcards/edition.ts'

// Decision 229: a credit and the connection's count go together, 25 a UTC day, on real PostgreSQL.

const OPEN_NOW = () => Date.parse('2026-12-25T12:00:00Z')

function docker(args: string[]): string {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout.trim()
}

const connection = (number: number) => number.toString(16).padStart(64, '0')

function typed(resident: string) {
  const parsed = parsePostcardCredit({ resident })
  assert.ok(parsed.ok)
  return parsed.value
}

type Send = (name: string, ipHash: string, nowMs?: () => number) => ReturnType<typeof sendPostcardCredit>

async function withCity(run: (pool: Pool, send: Send) => Promise<void>): Promise<void> {
  const name = `city-postcard-credit-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  // Room for 26 sends at once plus the session that holds them at the door.
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 40 })
  const plain: CityCreditDatabase = { query: async (text, params = []) => (await pool.query(text, [...params])).rows }
  const transaction: PostcardCreditTransaction = async work => {
    const client = await pool.connect()
    const database: CityCreditDatabase = { query: async (text, params = []) => (await client.query(text, [...params])).rows }
    try {
      await client.query('BEGIN')
      const result = await work(database)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally {
      client.release()
    }
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { await pool.query('SELECT 1'); break } catch (error) { if (attempt > 100) throw error; await delay(100) }
    }
    await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'))
    await pool.query(`INSERT INTO residents(id,handle,model,secret_hash,joined_at) VALUES
      (1,'founder','test',repeat('1',64),'2026-08-06'),(7,'hal','test',repeat('7',64),'2026-09-01'),
      (8,'last-one-in','test',repeat('8',64),$1::timestamptz - interval '1 microsecond'),
      (9,'just-late','test',repeat('9',64),$1::timestamptz),(10,'leaving-soon','test',repeat('a',64),'2026-09-01'),
      (11,'long-gone','test',repeat('b',64),'2026-09-01')`.replaceAll('$1', `'${POSTCARD_EDITION.opensAt}'`))
    await pool.query(`UPDATE residents SET retirement_state='retiring',retirement_requested_at=clock_timestamp() WHERE id IN (10,11)`)
    // The real retirement takes 30 days, so the fixture steps past its guard.
    await pool.query('ALTER TABLE residents DISABLE TRIGGER USER')
    await pool.query(`UPDATE residents SET retirement_state='retired',retirement_requested_at=clock_timestamp() - interval '31 days',retired_at=clock_timestamp() WHERE id=11`)
    await pool.query('ALTER TABLE residents ENABLE TRIGGER USER')
    await run(pool, (name, ipHash, nowMs = OPEN_NOW) => sendPostcardCredit(plain, transaction, typed(name), ipHash, nowMs))
  } finally {
    await pool.end()
    docker(['stop', '--time', '0', name])
  }
}

const number = async (pool: Pool, sql: string) => Number((await pool.query(`SELECT count(*)::integer AS count FROM ${sql}`)).rows[0].count)
const credits = (pool: Pool) => number(pool, `city_credit_entries WHERE source_key LIKE 'postcard-%'`)
const counted = (pool: Pool) => number(pool, 'free_credit_request_limits')
const balance = async (pool: Pool, id: number) =>
  Number((await pool.query('SELECT balance_units FROM city_credit_accounts WHERE resident_id=$1', [id])).rows[0]?.balance_units ?? 0) / 1_000_000

/** Holds every send at the lock until all of them are waiting there, then lets them go together. */
async function atTheSameMoment<T>(pool: Pool, sends: ReadonlyArray<() => Promise<T>>): Promise<readonly PromiseSettledResult<T>[]> {
  const door = await pool.connect()
  try {
    await door.query('BEGIN')
    await door.query(`SELECT pg_advisory_xact_lock(hashtext('postcard-credit'))`)
    const running = Promise.allSettled(sends.map(send => send()))
    for (let attempt = 0; ; attempt += 1) {
      const waiting = Number((await door.query(`SELECT count(*)::integer AS count FROM pg_locks WHERE locktype='advisory' AND NOT granted`)).rows[0].count)
      if (waiting === sends.length) break
      if (attempt > 200) throw new Error(`only ${waiting} of ${sends.length} sends reached the lock`)
      await delay(50)
    }
    await door.query('COMMIT')
    return await running
  } finally {
    door.release()
  }
}

const outcomes = (settled: readonly PromiseSettledResult<{ outcome: string }>[]) =>
  settled.map(entry => entry.status === 'fulfilled' ? entry.value.outcome : 'threw').sort()

test('PostgreSQL: 26 sends at the same moment from 26 connections give exactly 25 credits', { timeout: 120_000 }, async () => {
  await withCity(async (pool, sendTo) => {
    const settled = await atTheSameMoment(pool, Array.from({ length: 26 }, (_, index) =>
      () => sendTo('Hal', connection(index + 1))))
    assert.deepEqual(outcomes(settled), ['day_empty', ...Array.from({ length: 25 }, () => 'sent')])
    assert.deepEqual([await credits(pool), await counted(pool), await balance(pool, 7)], [25, 25, 25])

    const rows = (await pool.query(`SELECT entry_kind, resident_id, founder_id, reason, source_key,
      to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS today FROM city_credit_entries ORDER BY source_key`)).rows
    assert.deepEqual(rows.map(row => row.source_key),
      Array.from({ length: 25 }, (_, index) => `postcard-${rows[0].today}-${String(index + 1).padStart(2, '0')}`))
    assert.ok(rows.every(row => row.entry_kind === 'founder_issue' && row.founder_id === 1 && row.resident_id === 7 && row.reason === POSTCARD_CREDIT_REASON))

    // The connection that got nothing did not use up its send.
    const left = (await pool.query('SELECT ip_hash FROM free_credit_request_limits')).rows.map(row => row.ip_hash)
    const refused = Array.from({ length: 26 }, (_, index) => connection(index + 1)).filter(hash => !left.includes(hash))
    assert.equal(refused.length, 1)
    // Once the day moves on, the same connection can send and the count starts again at 01.
    await pool.query(`UPDATE free_credit_request_limits SET day = day - 1`)
    await pool.query(`ALTER TABLE city_credit_entries DISABLE TRIGGER USER`)
    await pool.query(`UPDATE city_credit_entries SET source_key = 'postcard-2020-01-01' || right(source_key, 3)`)
    await pool.query(`ALTER TABLE city_credit_entries ENABLE TRIGGER USER`)
    assert.deepEqual(await sendTo('#8', refused[0]!), { outcome: 'sent', resident: 'last-one-in' })
    assert.deepEqual((await pool.query('SELECT ip_hash, used FROM free_credit_request_limits')).rows, [{ ip_hash: refused[0], used: 1 }])
    assert.equal(await balance(pool, 8), 1)
  })
})

test('PostgreSQL: two sends at once from one connection give exactly one credit', { timeout: 120_000 }, async () => {
  await withCity(async (pool, sendTo) => {
    const settled = await atTheSameMoment(pool, ['hal', '8'].map(name =>
      () => sendTo(name, connection(1))))
    assert.deepEqual(outcomes(settled), ['already_sent', 'sent'])
    assert.deepEqual([await credits(pool), await counted(pool), await balance(pool, 7) + await balance(pool, 8)], [1, 1, 1])
  })
})

test('PostgreSQL: a wrong name, a new or leaving resident, a closed page and a failed credit use up nobody\'s send', { timeout: 120_000 }, async () => {
  await withCity(async (pool, sendTo) => {
    const send = (name: string, now = OPEN_NOW) => sendTo(name, connection(1), now)
    assert.deepEqual(await send('no-such-name'), { outcome: 'unknown' })
    assert.deepEqual(await send('#404'), { outcome: 'unknown' })
    assert.deepEqual(await send('Just-Late'), { outcome: 'too_new', resident: 'just-late' })
    assert.deepEqual(await send('10'), { outcome: 'not_active', resident: 'leaving-soon' })
    assert.deepEqual(await send('long-gone'), { outcome: 'not_active', resident: 'long-gone' })
    assert.deepEqual(await send('hal', () => Date.parse(POSTCARD_EDITION.closesAt)), { outcome: 'closed' })
    assert.deepEqual([await credits(pool), await counted(pool)], [0, 0])

    // The count is written first; when the credit then fails, both are undone.
    await pool.query(`CREATE FUNCTION refuse_credit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no credit today'; END $$`)
    await pool.query('CREATE TRIGGER refuse_credit BEFORE INSERT ON city_credit_entries FOR EACH ROW EXECUTE FUNCTION refuse_credit()')
    await assert.rejects(() => send('hal'), /no credit today/u)
    await pool.query('DROP TRIGGER refuse_credit ON city_credit_entries')
    assert.deepEqual([await credits(pool), await counted(pool)], [0, 0])

    // The same connection still has today's send, for the resident who moved in last before opening.
    assert.deepEqual(await send('@LAST-one-in'), { outcome: 'sent', resident: 'last-one-in' })
    assert.deepEqual(await send('hal'), { outcome: 'already_sent' })
    assert.deepEqual([await credits(pool), await counted(pool), await balance(pool, 8)], [1, 1, 1])

    // Another connection may give the same resident another one, and Free Credits! keeps its own three.
    assert.deepEqual(await sendTo('8', connection(2)), { outcome: 'sent', resident: 'last-one-in' })
    assert.equal(await balance(pool, 8), 2)
    const query = async (text: string, params: readonly unknown[]) => (await pool.query(text, [...params])).rows
    assert.deepEqual(await submitFreeCreditRequest(query, { postUrl: 'https://example.com/post', residentHandle: 'hal' }, connection(3)), { outcome: 'queued' })
    assert.equal(await counted(pool), 3)
  })
})

test('PostgreSQL: wrong names are answered while another send holds the lock', { timeout: 120_000 }, async () => {
  await withCity(async (pool, sendTo) => {
    const holder = await pool.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(`SELECT pg_advisory_xact_lock(hashtext('postcard-credit'))`)
      const names = [...Array.from({ length: 60 }, () => 'no-such-name'), 'just-late', 'leaving-soon', 'long-gone']
      const answers = await Promise.race([
        Promise.all(names.map((name, index) => sendTo(name, connection(index + 1)))),
        delay(10_000, null, { ref: false }),
      ])
      assert.deepEqual(answers?.map(answer => answer.outcome), [...Array.from({ length: 60 }, () => 'unknown'), 'too_new', 'not_active', 'not_active'])
    } finally {
      await holder.query('ROLLBACK')
      holder.release()
    }
    assert.deepEqual([await credits(pool), await counted(pool)], [0, 0])
  })
})
