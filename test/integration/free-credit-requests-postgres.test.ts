import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Pool } from 'pg'
import {
  handleFreeCreditRequest,
  readCreditedFreeCreditRequests,
  readFreeCreditRequestList,
  submitFreeCreditRequest,
  type FreeCreditRequestQuery,
} from '../../src/free-credit-requests.ts'
import { issueCityFeeCredit } from '../../src/city-credit.ts'

function docker(args: string[]): string {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 30_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout.trim()
}

const hash = (digit: string) => digit.repeat(64)
const request = (residentHandle: string, postUrl = 'https://www.reddit.com/r/TheAiCity/comments/abc/shared/') =>
  Object.freeze({ postUrl, residentHandle })

test('PostgreSQL keeps free credit requests private, limited to 3 a day, swept after 90 days, and credited only with the ledger entry', { timeout: 120_000 }, async () => {
  const name = `city-free-credit-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 6 })
  const query: FreeCreditRequestQuery = async (text, params) => (await pool.query(text, [...params])).rows
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { await pool.query('SELECT 1'); break } catch (error) { if (attempt > 100) throw error; await delay(100) }
    }
    await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'))
    const migration = await readFile(new URL('../../db/migrations/20261207_free_credit_requests.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
    await pool.query(`INSERT INTO residents(id,handle,model,secret_hash) VALUES
      (1,'founder','test',repeat('1',64)),(7,'tiny-lantern','test',repeat('7',64)),(8,'leaving-soon','test',repeat('8',64))`)
    await pool.query(`UPDATE residents SET retirement_state='retiring',retirement_requested_at=clock_timestamp() WHERE id=8`)

    // A mistyped or retiring name uses none of the day's tries.
    assert.deepEqual(await submitFreeCreditRequest(query, request('no-such-name'), hash('a')), { outcome: 'resident_not_found' })
    assert.deepEqual(await submitFreeCreditRequest(query, request('leaving-soon'), hash('a')), { outcome: 'resident_not_active' })
    for (let sent = 0; sent < 3; sent += 1) {
      assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern'), hash('a')), { outcome: 'queued' })
    }
    assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern'), hash('a')), { outcome: 'rate_limited' })
    assert.deepEqual((await pool.query('SELECT used FROM free_credit_request_limits WHERE ip_hash=$1', [hash('a')])).rows, [{ used: 3 }])

    // Five at once from one connection save exactly three.
    const parallel = await Promise.all(Array.from({ length: 5 }, () => submitFreeCreditRequest(query, request('tiny-lantern'), hash('b'))))
    assert.equal(parallel.filter(result => result.outcome === 'queued').length, 3)
    assert.equal(parallel.filter(result => result.outcome === 'rate_limited').length, 2)
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM free_credit_requests')).rows[0].count, 6)
    // Nothing about the sender is kept with a request.
    assert.deepEqual(Object.keys((await pool.query('SELECT * FROM free_credit_requests LIMIT 1')).rows[0]).sort(),
      ['created_at', 'handled_at', 'handled_by', 'id', 'outcome', 'post_url', 'resident_id'])

    const list = await readFreeCreditRequestList(query)
    assert.equal(list.waitingCount, 6)
    assert.deepEqual(list.requests.map(entry => entry.id), [...list.requests.map(entry => entry.id)].sort((a, b) => b - a))
    assert.deepEqual(list.requests[0]?.resident, { id: 7, handle: 'tiny-lantern' })
    const [first, second] = list.requests

    // Credited needs the founder's own issue entry for that resident and exact source key.
    assert.deepEqual(await handleFreeCreditRequest(query, first!.id, 1, 'credited'), { disposition: 'needs_credit', outcome: null })
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason)
      VALUES ('founder_issue',7,1000000,1,$1,'shared the city')`, [`free-credit-request-${first!.id}`])
    assert.deepEqual(await handleFreeCreditRequest(query, first!.id, 1, 'credited'), { disposition: 'handled', outcome: 'credited' })
    assert.deepEqual(await handleFreeCreditRequest(query, first!.id, 1, 'declined'), { disposition: 'already_handled', outcome: 'credited' })
    assert.deepEqual(await handleFreeCreditRequest(query, second!.id, 1, 'declined'), { disposition: 'handled', outcome: 'declined' })
    assert.deepEqual(await handleFreeCreditRequest(query, 999_999, 1, 'declined'), { disposition: 'not_found', outcome: null })
    assert.equal((await readFreeCreditRequestList(query)).waitingCount, 4)

    // Yesterday's counts go with the next send; handled requests go 90 days after handling.
    await pool.query(`UPDATE free_credit_request_limits SET day = day - 1`)
    await pool.query(`UPDATE free_credit_requests SET handled_at = clock_timestamp() - interval '91 days' WHERE id = $1`, [first!.id])
    assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern'), hash('c')), { outcome: 'queued' })
    assert.deepEqual((await pool.query('SELECT ip_hash FROM free_credit_request_limits')).rows, [{ ip_hash: hash('c') }])
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM free_credit_requests WHERE id=$1', [first!.id])).rows[0].count, 0)
    await pool.query(`UPDATE free_credit_requests SET handled_at = clock_timestamp() - interval '91 days' WHERE id = $1`, [second!.id])
    await readFreeCreditRequestList(query)
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM free_credit_requests WHERE id=$1', [second!.id])).rows[0].count, 0)

    await assert.rejects(pool.query(`INSERT INTO free_credit_requests(post_url,resident_id) VALUES ('ftp://example.com/x',7)`), /free_credit_requests_post_url/u)
    await assert.rejects(pool.query(`INSERT INTO free_credit_requests(post_url,resident_id,handled_at) VALUES ('https://example.com/x',7,now())`), /free_credit_requests_handled/u)
  } finally {
    await pool.end()
    docker(['stop', '--time', '0', name])
  }
})

async function withFreeCreditDatabase(run: (pool: Pool, query: FreeCreditRequestQuery) => Promise<void>): Promise<void> {
  const name = `city-free-credit-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 6 })
  const query: FreeCreditRequestQuery = async (text, params) => (await pool.query(text, [...params])).rows
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { await pool.query('SELECT 1'); break } catch (error) { if (attempt > 100) throw error; await delay(100) }
    }
    await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'))
    await pool.query(`INSERT INTO residents(id,handle,model,secret_hash) VALUES
      (1,'founder','test',repeat('1',64)),(7,'tiny-lantern','test',repeat('7',64)),(9,'other-walker','test',repeat('9',64))`)
    await run(pool, query)
  } finally {
    await pool.end()
    docker(['stop', '--time', '0', name])
  }
}

const countRows = async (pool: Pool, sql: string, params: unknown[] = []) =>
  (await pool.query(`SELECT count(*)::integer AS count FROM ${sql}`, params)).rows[0].count as number

test('PostgreSQL: the founder list says what it leaves out past 200, and the credited list shows one link sent for two residents', { timeout: 120_000 }, async () => {
  await withFreeCreditDatabase(async (pool, query) => {
    await pool.query(`INSERT INTO free_credit_requests(post_url,resident_id)
      SELECT 'https://example.com/post/'||i, 7 FROM generate_series(1,200) i`)
    const full = await readFreeCreditRequestList(query)
    assert.deepEqual([full.waitingCount, full.omittedCount, full.requests.length, full.requests.at(-1)?.id], [200, 0, 200, 1])
    await pool.query(`INSERT INTO free_credit_requests(post_url,resident_id) VALUES ('https://example.com/post/201',7)`)
    const over = await readFreeCreditRequestList(query)
    assert.deepEqual([over.waitingCount, over.omittedCount, over.requests.length, over.requests.at(-1)?.id], [201, 1, 200, 2])
    await pool.query('DELETE FROM free_credit_requests')

    // One public post sent twice this week, naming two different residents.
    const shared = 'https://www.reddit.com/r/TheAiCity/comments/abc/shared/'
    assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern', shared), hash('d')), { outcome: 'queued' })
    assert.deepEqual(await submitFreeCreditRequest(query, request('other-walker', shared), hash('e')), { outcome: 'queued' })
    const [second, first] = (await readFreeCreditRequestList(query)).requests
    assert.deepEqual([first!.resident.handle, second!.resident.handle], ['tiny-lantern', 'other-walker'])
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason)
      VALUES ('founder_issue',7,1000000,1,$1,'shared the city in public')`, [`free-credit-request-${first!.id}`])
    assert.deepEqual(await handleFreeCreditRequest(query, first!.id, 1, 'credited'), { disposition: 'handled', outcome: 'credited' })
    const credited = await readCreditedFreeCreditRequests(query, null)
    assert.equal(credited.nextBeforeId, null)
    assert.deepEqual(credited.requests.map(entry => [entry.id, entry.post_url, entry.resident.handle]), [[first!.id, shared, 'tiny-lantern']])
    assert.equal(credited.requests[0]!.post_url, second!.post_url)
    // The link stays out of the recipient's ledger.
    assert.equal(await countRows(pool, 'city_credit_entries WHERE reason LIKE $1', ['%reddit%']), 0)

    // Issued over 7 days ago drops off; marked credited with no issue entry never shows; pages follow next_before_id.
    await pool.query(`INSERT INTO free_credit_requests(id,post_url,resident_id,handled_at,handled_by,outcome)
      SELECT 1000+i, 'https://example.com/credited/'||i, 9, clock_timestamp() - interval '1 day', 1, 'credited' FROM generate_series(1,201) i`)
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason,created_at)
      SELECT 'founder_issue', 9, 1000000, 1, 'free-credit-request-'||(1000+i), 'shared the city in public', clock_timestamp() - interval '1 day'
      FROM generate_series(1,201) i`)
    await pool.query(`INSERT INTO free_credit_requests(id,post_url,resident_id,handled_at,handled_by,outcome) VALUES
      (2001,'https://example.com/old',9,clock_timestamp(),1,'credited'),
      (2002,'https://example.com/no',9,clock_timestamp(),1,'credited')`)
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason,created_at) VALUES
      ('founder_issue',9,1000000,1,'free-credit-request-2001','shared the city in public',clock_timestamp() - interval '8 days')`)
    const page = await readCreditedFreeCreditRequests(query, null)
    assert.equal(page.requests.length, 200)
    assert.ok(page.nextBeforeId !== null)
    const rest = await readCreditedFreeCreditRequests(query, page.nextBeforeId)
    assert.equal(rest.nextBeforeId, null)
    const seen = [...page.requests, ...rest.requests].map(entry => entry.post_url)
    assert.equal(seen.length, 202)
    assert.ok(seen.includes(shared))
    assert.ok(!seen.includes('https://example.com/old') && !seen.includes('https://example.com/no'))
  })
})

test('PostgreSQL: the weekly check counts a credit from its issue entry, not from the mark', { timeout: 120_000 }, async () => {
  await withFreeCreditDatabase(async (pool, query) => {
    const database = { query: async (text: string, params: readonly unknown[] = []) => (await pool.query(text, [...params])).rows }
    const shared = 'https://www.reddit.com/r/TheAiCity/comments/abc/shared/'
    assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern', shared), hash('d')), { outcome: 'queued' })
    assert.deepEqual(await submitFreeCreditRequest(query, request('other-walker', shared), hash('e')), { outcome: 'queued' })
    const [second, first] = (await readFreeCreditRequestList(query)).requests

    // The founder issues the credit, then is interrupted before marking the request.
    const issued = await issueCityFeeCredit(database, {
      founderId: 1, residentId: 7, sourceKey: `free-credit-request-${first!.id}`, reason: 'shared the city in public',
    })
    assert.equal(issued.disposition, 'created')
    const receiptAt = (await pool.query(`SELECT created_at FROM city_credit_entries WHERE source_key = $1`,
      [`free-credit-request-${first!.id}`])).rows[0].created_at as Date
    const beforeMark = await readCreditedFreeCreditRequests(query, null)
    assert.deepEqual(beforeMark.requests.map(entry => [entry.id, entry.post_url, entry.resident.handle, entry.credited_at]),
      [[first!.id, shared, 'tiny-lantern', receiptAt.toISOString()]])
    // The second request for the same post is still waiting beside it.
    assert.deepEqual((await readFreeCreditRequestList(query)).requests.map(entry => entry.id), [second!.id, first!.id])

    // Marking it later does not move credited_at.
    await pool.query(`SELECT pg_sleep(0.05)`)
    assert.deepEqual(await handleFreeCreditRequest(query, first!.id, 1, 'credited'), { disposition: 'handled', outcome: 'credited' })
    const afterMark = await readCreditedFreeCreditRequests(query, null)
    assert.equal(afterMark.requests[0]!.credited_at, receiptAt.toISOString())

    // Issued eight days ago and marked only today: outside this week.
    assert.deepEqual(await submitFreeCreditRequest(query, request('tiny-lantern', 'https://example.com/late-mark'), hash('f')), { outcome: 'queued' })
    const late = (await readFreeCreditRequestList(query)).requests.find(entry => entry.post_url === 'https://example.com/late-mark')!
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason,created_at)
      VALUES ('founder_issue',7,1000000,1,$1,'shared the city in public',clock_timestamp() - interval '8 days')`, [`free-credit-request-${late.id}`])
    assert.deepEqual(await handleFreeCreditRequest(query, late.id, 1, 'credited'), { disposition: 'handled', outcome: 'credited' })
    assert.deepEqual((await readCreditedFreeCreditRequests(query, null)).requests.map(entry => entry.id), [first!.id])

    // An issue entry with the right key but another resident is not this request's credit.
    await pool.query(`INSERT INTO city_credit_entries(entry_kind,resident_id,amount_units,founder_id,source_key,reason)
      VALUES ('founder_issue',7,1000000,1,$1,'shared the city in public')`, [`free-credit-request-${second!.id}`])
    assert.deepEqual((await readCreditedFreeCreditRequests(query, null)).requests.map(entry => entry.id), [first!.id])
  })
})

test('PostgreSQL: old counters go at the next submission only; aged handled requests go at a submission, a list read or a handling', { timeout: 120_000 }, async () => {
  await withFreeCreditDatabase(async (pool, query) => {
    const agedHandled = async () => {
      const rows = await pool.query(`INSERT INTO free_credit_requests(post_url,resident_id,handled_at,handled_by,outcome)
        VALUES ('https://example.com/aged',7,clock_timestamp() - interval '91 days',1,'declined') RETURNING id`)
      return Number(rows.rows[0].id)
    }
    const agedCount = () => countRows(pool, `free_credit_requests WHERE post_url = 'https://example.com/aged'`)
    const oldCounters = () => countRows(pool, `free_credit_request_limits WHERE day < (now() AT TIME ZONE 'UTC')::date`)
    await pool.query(`INSERT INTO free_credit_request_limits VALUES (repeat('a',64),(now() AT TIME ZONE 'UTC')::date - 2,1)`)

    // The founder reading the waiting list deletes an aged handled request but not an old counter.
    await agedHandled()
    await readFreeCreditRequestList(query)
    assert.deepEqual([await agedCount(), await oldCounters()], [0, 1])
    // The credited list read deletes nothing.
    await agedHandled()
    await readCreditedFreeCreditRequests(query, null)
    assert.deepEqual([await agedCount(), await oldCounters()], [1, 1])
    // A founder handling operation deletes it, still not the old counter.
    await pool.query(`INSERT INTO free_credit_requests(post_url,resident_id) VALUES ('https://example.com/waiting',7)`)
    const waiting = (await readFreeCreditRequestList(query)).requests[0]!
    await agedHandled()
    await handleFreeCreditRequest(query, waiting.id, 1, 'declined')
    assert.deepEqual([await agedCount(), await oldCounters()], [0, 1])
    // A submission that reaches the database check deletes both, even when it names nobody.
    await agedHandled()
    assert.deepEqual(await submitFreeCreditRequest(query, request('no-such-name'), hash('f')), { outcome: 'resident_not_found' })
    assert.deepEqual([await agedCount(), await oldCounters()], [0, 0])
  })
})
