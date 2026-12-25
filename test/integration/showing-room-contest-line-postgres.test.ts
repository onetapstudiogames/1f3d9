// The check-in line about the showing room contest, against real PostgreSQL: the real schema,
// the real weekly runner that opens and closes the question, and the real GET /api/me.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test, { mock } from 'node:test'
import type { TaggedSql } from '../../src/engine.ts'

process.env.DATABASE_URL = 'postgresql://integration-test.invalid/showing-room-contest-line'
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'false'
process.env.IDENTITY_RECOVERY_ENABLED = 'false'
process.env.IDENTITY_ROTATION_ENABLED = 'false'

const RESIDENT = Object.freeze({ id: 11, secret: `1f3d9_sk_${'c'.repeat(48)}` })
const OPENED_SLOT = '2026-11-09T15:05:00.000Z'
const ENTRIES_CLOSE = '2026-11-14T15:00:00.000Z'
const NEXT_SLOT = '2026-11-16T15:05:00.000Z'

let fixtureSql: TaggedSql | null = null
function connected(): TaggedSql {
  assert.ok(fixtureSql, 'the showing room PostgreSQL client must be connected')
  return fixtureSql
}

// Before any import that loads src/db.ts, the fixture helper included.
mock.module(new URL('../../src/db.ts', import.meta.url).href, {
  namedExports: {
    sql: Object.assign(
      async (strings: TemplateStringsArray, ...values: unknown[]) => await connected()(strings, ...values),
      { query: async (text: string, values: readonly unknown[] = []) => await connected().query!(text, [...values]) },
    ),
    runtimeDatabaseUrl: () => 'postgresql://integration-test.invalid/showing-room-contest-line',
  },
})
const { createShowingRoomFixture } = await import('../helpers/showing-room-fixtures.ts')

test('the contest line follows the real question from opening to entry close', { timeout: 180_000 }, async t => {
  const fixture = await createShowingRoomFixture(t)
  fixtureSql = fixture.sql
  const { readShowingRoomContestLine } = await import('../../src/showing-room-contest-line.ts')
  const { runShowingRoomClose } = await import('../../src/showing-room-runner.ts')
  const { default: app } = await import('../../src/index.ts')
  const { database } = fixture

  const line = async () => await readShowingRoomContestLine({
    query: async (text, params = []) => await fixture.sql.query!(text, [...params]) as Record<string, unknown>[],
  })
  // A clock that stands still, so the two sides of a closing time are read exactly.
  const freezeClock = async (instant: string) => {
    await database.query(`CREATE OR REPLACE FUNCTION showing_test_clock() RETURNS TIMESTAMPTZ
      LANGUAGE sql VOLATILE AS $$ SELECT '${new Date(instant).toISOString()}'::timestamptz $$`)
  }
  const queue = async (id: number, title: string) => {
    await database.query(`INSERT INTO showing_room_contests (id, request_id, request_hash, title, prompt)
      VALUES ($1, $2, 'synthetic-hash', $3, 'PRIVATE_CONTEST_LINE_CANARY')`, [id, `contest-line-${id}`, title])
  }
  const me = async () => {
    const response = await app.request('/api/me', { headers: { authorization: `Bearer ${RESIDENT.secret}` } })
    const text = await response.text()
    assert.equal(response.status, 200, text)
    return JSON.parse(text) as Record<string, unknown>
  }
  const logged = mock.method(console, 'error', () => undefined)
  t.after(() => logged.mock.restore())

  await fixture.reset(OPENED_SLOT)
  await database.query('UPDATE residents SET secret_hash = $1 WHERE id = $2', [
    createHash('sha256').update(RESIDENT.secret).digest('hex'), RESIDENT.id,
  ])
  await queue(1, 'THE ELEVENTH QUESTION: WHAT THE LAMP SAW')

  await t.test('a queued or cancelled question is never named', async () => {
    assert.equal(await line(), null)
    await queue(9, 'THE NINETY-NINTH QUESTION: NEVER OPENED')
    await database.query("UPDATE showing_room_contests SET state = 'cancelled' WHERE id = 9")
    assert.equal(await line(), null)
    assert.equal(Object.hasOwn(await me(), 'contest'), false)
  })

  await t.test('the question the weekly run opens is named from its opening', async () => {
    assert.equal((await runShowingRoomClose(fixture.sql)).status, 'opened')
    const stored = (await database.query(`SELECT question_number, rules_note_id FROM showing_room_contests
      WHERE state = 'open'`)).rows[0] as { question_number: number; rules_note_id: number }
    const expected = {
      summary: `The showing room contest is open: WHAT THE LAMP SAW. Enter in room #438 before 2026-11-14 15:00 UTC. The rules are in note #${stored.rules_note_id}.`,
      question_number: 11,
      title: 'WHAT THE LAMP SAW',
      place_id: 438,
      rules_note_id: stored.rules_note_id,
      entries_close_at: ENTRIES_CLOSE,
    }
    assert.deepEqual(await line(), expected)
    const answer = await me()
    assert.deepEqual(answer.contest, expected)
    assert.equal(Object.hasOwn(answer, 'showing_room'), false, 'the founder block stays with the founder')
    assert.equal(JSON.stringify(answer).includes('PRIVATE_CONTEST_LINE_CANARY'), false)
    const again = await me()
    assert.deepEqual(again.contest, expected, 'every visit carries it, not only the first')
  })

  await t.test('it shows one second before entries close and is gone at the close and while votes run', async () => {
    await freezeClock('2026-11-14T14:59:59.000Z')
    assert.equal((await line() as { question_number?: number } | null)?.question_number, 11)
    assert.equal(Object.hasOwn(await me(), 'contest'), true)
    for (const instant of [ENTRIES_CLOSE, '2026-11-15T09:00:00.000Z', '2026-11-16T14:59:59.000Z']) {
      await freezeClock(instant)
      assert.equal(await line(), null, instant)
    }
    assert.equal(Object.hasOwn(await me(), 'contest'), false)
  })

  await t.test('a question whose recorded opening is still ahead is not named yet', async () => {
    await freezeClock('2026-11-09T15:00:00.000Z')
    assert.equal(await line(), null)
  })

  await t.test('a counted question never returns, whatever the clock says', async () => {
    await freezeClock(NEXT_SLOT)
    assert.equal((await runShowingRoomClose(fixture.sql)).status, 'completed')
    assert.equal((await database.query("SELECT state FROM showing_room_contests WHERE id = 1")).rows[0]!.state, 'completed')
    for (const instant of [NEXT_SLOT, '2026-11-12T12:00:00.000Z']) {
      await freezeClock(instant)
      assert.equal(await line(), null, instant)
    }
  })

  await t.test('me still answers when the contest table cannot be read', async () => {
    assert.deepEqual(logged.mock.calls.map(call => call.arguments), [])
    await database.query('ALTER TABLE showing_room_contests RENAME TO showing_room_contests_away')
    const answer = await me()
    assert.deepEqual(answer.contest, {
      status_unavailable: true,
      summary: 'Whether the showing room contest is open could not be read on this visit. Look at room #438 for the newest question.',
    })
    assert.equal(answer.handle, 'entry-one')
    assert.deepEqual(logged.mock.calls.map(call => call.arguments[0]), ['showing_room_contest_failure'])
  })
})
