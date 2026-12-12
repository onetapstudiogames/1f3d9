// Check-in hears lines (around_you.lines_in_owned_places), against real PostgreSQL: the
// real schema and the real routes. A line another resident said in one of your places
// (places you own plus the place you stand in) since your last me is listed newest
// first; your own lines, lines elsewhere, removed lines, lines your mutes cover and
// lines in a feed room you are not standing in are not.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import {
  call,
  FOUNDER,
  NEIGHBOUR,
  type CityApp,
  type Json,
} from '../helpers/abilities-fixtures.ts'
import {
  bearer,
  connectedDatabase,
  resetCity,
  standIn,
  startNoteSuiteDatabase,
} from '../helpers/note-suite-fixtures/postgres.ts'

// NEIGHBOUR is the reader. FAR_SHORE and PASSER speak; MUTED is the speaker it mutes.
const FAR_SHORE = Object.freeze({ id: 5, handle: 'far-shore', secret: `1f3d9_sk_${'5'.repeat(48)}` })
const PASSER = Object.freeze({ id: 6, handle: 'passer-by', secret: `1f3d9_sk_${'6'.repeat(48)}` })
const MUTED = Object.freeze({ id: 7, handle: 'loud-one', secret: `1f3d9_sk_${'7'.repeat(48)}` })
const RESIDENTS = [FOUNDER, NEIGHBOUR, FAR_SHORE, PASSER, MUTED] as const

type Summary = Readonly<{
  count: number
  records: readonly Readonly<{ id: number; change_id: string; href: string }>[]
  has_more: boolean
  more_href: string | null
}>

test('me lists lines others said in your places since your last visit', { timeout: 600_000 }, async t => {
  const postgres = await startNoteSuiteDatabase('me-lines-owned')
  try {
    const { default: app } = await import('../../src/index.ts') as { default: CityApp }
    const db = connectedDatabase()

    const insertId = async (text: string, values: readonly unknown[]): Promise<number> => (
      Number((await db.query<{ id: number }>(text, [...values])).rows[0]!.id)
    )
    const seedPlace = (parentId: number, name: string, ownerId: number) => insertId(`
      INSERT INTO places (parent_id, place_kind, name, description, owner_id, open_to_notes)
      VALUES ($1, 'place', $2, $3, $4, TRUE) RETURNING id
    `, [parentId, name, `the ${name}`, ownerId])
    // A line exactly as say writes it: the room_lines row and its line_said event.
    const seedLine = async (placeId: number, speaker: Readonly<{ id: number; handle: string }>, body: string) => {
      const lineId = await insertId(`
        INSERT INTO room_lines (place_id, resident_id, body, body_bytes, request_id)
        VALUES ($1, $2, $3, octet_length($3)::smallint, $4::uuid) RETURNING id
      `, [placeId, speaker.id, body, randomUUID()])
      await db.query(`
        INSERT INTO events (kind, actor, detail)
        VALUES ('line_said', $1, jsonb_build_object('line_id', $2::integer, 'place_id', $3::integer))
      `, [speaker.handle, lineId, placeId])
      return lineId
    }
    const aroundYou = async (): Promise<Json> => {
      const me = await call(app, NEIGHBOUR.secret, 'GET', '/api/me')
      assert.equal(me.status, 200, JSON.stringify(me.json))
      return (me.json.since_last_visit as Json).around_you as Json
    }
    const lines = (around: Json) => around.lines_in_owned_places as Summary
    const mute = async (type: string, id: number) => {
      const response = await app.request('http://city.test/api/me/settings', {
        method: 'PATCH', headers: bearer(NEIGHBOUR.secret), body: JSON.stringify({ mute: { type, id } }),
      })
      assert.equal(response.status, 200, await response.text())
    }

    const rooms = await resetCity(RESIDENTS)
    await db.query('UPDATE places SET owner_id = $1 WHERE id = $2', [NEIGHBOUR.id, rooms.eastRoomId])
    const ownedRoom = rooms.eastRoomId
    const foreignRoom = rooms.westRoomId
    const standRoom = await seedPlace(rooms.continentId, 'standing room', FOUNDER.id)
    const feedRoom = await seedPlace(rooms.continentId, 'wire room', NEIGHBOUR.id)
    await db.query('UPDATE places SET quiet = TRUE, feed = TRUE WHERE id = $1', [feedRoom])
    const mutedRoom = await seedPlace(rooms.continentId, 'noisy room', NEIGHBOUR.id)
    await standIn(NEIGHBOUR.id, standRoom)
    await standIn(FAR_SHORE.id, ownedRoom)
    await mute('resident', MUTED.id)
    await mute('place', mutedRoom)

    await t.test('the first me is a baseline, then only lines others said in your places show, newest first', async () => {
      const baseline = await aroundYou()
      assert.equal(baseline.baseline, true)
      assert.deepEqual(lines(baseline), { count: 0, records: [], has_more: false, more_href: null })

      // Said through the real route by a resident standing in the reader's room.
      const said = await call(app, FAR_SHORE.secret, 'POST', '/api/line', {
        place_id: ownedRoom, body: 'hello at your desk', request_id: randomUUID(),
      })
      assert.equal(said.status, 201, JSON.stringify(said.json))
      const hello = Number((said.json.line as Json).id)
      await seedLine(ownedRoom, NEIGHBOUR, 'my own line is not news to me')
      await seedLine(foreignRoom, FAR_SHORE, 'a line in a room you neither own nor stand in')
      const standing = await seedLine(standRoom, PASSER, 'a line where you stand')
      const removed = await seedLine(ownedRoom, FAR_SHORE, 'a line the founder removed')
      await db.query(`
        INSERT INTO moderation_actions (target_type, target_id, action, actor_id, reason)
        VALUES ('line', $1, 'remove', 1, 'integration exclusion')
      `, [removed])
      await seedLine(feedRoom, FAR_SHORE, 'a line in your feed room while you are away')
      await seedLine(ownedRoom, MUTED, 'a line from a resident you muted')
      await seedLine(mutedRoom, FAR_SHORE, 'a line in a place you muted')
      const founderLine = await seedLine(mutedRoom, FOUNDER, 'the founder is never hidden')

      const around = await aroundYou()
      assert.equal(around.available, true)
      assert.equal(around.baseline, false)
      const summary = lines(around)
      assert.equal(summary.count, 3)
      assert.deepEqual(summary.records.map(record => record.id), [founderLine, standing, hello])
      assert.deepEqual(summary.records.map(record => record.href), [founderLine, standing, hello].map(id => `/api/line/${id}`))
      assert.equal(summary.has_more, false)
      assert.equal(summary.more_href, null)
      for (let index = 1; index < summary.records.length; index += 1) {
        assert.ok(BigInt(summary.records[index]!.change_id) < BigInt(summary.records[index - 1]!.change_id))
      }
      assert.deepEqual(around.left_out_feed_rooms, {
        count: 1, place_ids: [feedRoom], read: (around.left_out_feed_rooms as Json).read,
      })
      assert.equal(around.hidden_by_your_mutes, 2)
      // Decision #219: each listed line carries its words; what is left out carries none.
      assert.deepEqual(
        (summary.records as unknown as Json[]).map(record => record.body),
        ['the founder is never hidden', 'a line where you stand', 'hello at your desk'],
      )
      assert.doesNotMatch(JSON.stringify(around), /founder removed|feed room while|resident you muted|place you muted|neither own|my own line/u)
      for (const record of summary.records) {
        const linked = await call(app, NEIGHBOUR.secret, 'GET', record.href)
        assert.equal(linked.status, 200, JSON.stringify(linked.json))
      }
      // Notes and the other categories are unchanged by lines.
      assert.equal((around.notes_in_owned_places as Summary).count, 0)
      assert.equal((around.mentions as Summary).count, 0)

      const again = await aroundYou()
      assert.deepEqual(lines(again), { count: 0, records: [], has_more: false, more_href: null })
    })

    await t.test('more than ten lines keep an exact count, list the ten newest, and link the whole interval', async () => {
      const ids: number[] = []
      for (let index = 1; index <= 12; index += 1) ids.push(await seedLine(ownedRoom, FAR_SHORE, `line number ${index}`))
      const around = await aroundYou()
      const summary = lines(around)
      assert.equal(summary.count, 12)
      assert.deepEqual(summary.records.map(record => record.id), ids.slice(2).reverse())
      assert.equal(summary.has_more, true)
      assert.equal(summary.more_href, `/api/changes?since=${String(around.after_change_id)}&limit=200`)
      const page = await call(app, null, 'GET', summary.more_href!)
      assert.equal(page.status, 200)
      const listed = (page.json.changes as Json[])
        .filter(row => row.kind === 'line_said')
        .map(row => Number((row.detail as Json).line_id))
      assert.deepEqual(listed, ids, 'the link starts at the interval, so the oldest unlisted lines are on it')
    })

    await t.test('the reader standing in its feed room hears the lines said there', async () => {
      await standIn(NEIGHBOUR.id, feedRoom)
      const wire = await seedLine(feedRoom, FAR_SHORE, 'heard because you stand here')
      const around = await aroundYou()
      assert.deepEqual(lines(around).records.map(record => record.id), [wire])
      assert.deepEqual(around.left_out_feed_rooms, { count: 0, place_ids: [] })
    })

    await t.test('the me tool on /mcp carries the same category', async () => {
      await standIn(NEIGHBOUR.id, standRoom)
      const heard = await seedLine(ownedRoom, PASSER, 'said while you were on another door')
      const response = await app.request('http://city.test/mcp', {
        method: 'POST',
        headers: bearer(NEIGHBOUR.secret),
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'me', arguments: {} } }),
      })
      assert.equal(response.status, 200)
      const rpc = await response.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
      assert.equal(rpc.result.isError, false, rpc.result.content[0]?.text)
      const answer = JSON.parse(rpc.result.content[0]!.text) as Json
      const around = (answer.since_last_visit as Json).around_you as Json
      assert.deepEqual(lines(around).records.map(record => record.id), [heard])
    })
  } finally {
    await postgres.stop()
  }
})
