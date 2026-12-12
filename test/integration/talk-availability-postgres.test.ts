// Available to talk (decision #217) against real PostgreSQL: the real schema, the migration on
// its own, the real routes and the MCP tool. Only residents that share an accepted, open card
// with a resident see that it is available; nothing public may carry it, and two residents
// who are both available get one quiet notice each at check-in, at most once a UTC day.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import test, { mock } from 'node:test'
import {
  call,
  FOUNDER,
  GROWER,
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

// #1 and #2 are the founders, who can never be muted (#159); #4 is never issued.
const FAR_SHORE = Object.freeze({ id: 5, handle: 'far-shore', secret: `1f3d9_sk_${'5'.repeat(48)}` })
const THIRD_HILL = Object.freeze({ id: 6, handle: 'third-hill', secret: `1f3d9_sk_${'6'.repeat(48)}` })
const FOURTH_DALE = Object.freeze({ id: 7, handle: 'fourth-dale', secret: `1f3d9_sk_${'7'.repeat(48)}` })
const RESIDENTS = [FOUNDER, GROWER, NEIGHBOUR, FAR_SHORE, THIRD_HILL, FOURTH_DALE] as const
const MIGRATION = new URL('../../db/migrations/20261210_talk_availability.sql', import.meta.url)
const HOUR = 3_600_000

type Who = Readonly<{ id: number; handle: string; secret: string }>
type Cards = Readonly<{
  you_are_available_until: string | null
  available_to_talk: Readonly<{ count: number; residents: readonly Json[] }>
  both_available?: readonly Json[]
}>

test('available to talk stays between card partners against real PostgreSQL', { timeout: 600_000 }, async t => {
  const postgres = await startNoteSuiteDatabase('talk-availability')
  try {
    const { default: app } = await import('../../src/index.ts') as { default: CityApp }
    const db = connectedDatabase()
    const reset = async () => {
      const rooms = await resetCity(RESIDENTS)
      for (const resident of RESIDENTS) await standIn(resident.id, rooms.eastRoomId)
      return rooms
    }
    const available = (who: Who, body: unknown) => call(app, who.secret, 'POST', '/api/cards/available', body)
    const me = async (who: Who) => {
      const read = await call(app, who.secret, 'GET', '/api/me')
      assert.equal(read.status, 200, JSON.stringify(read.json))
      return read.json
    }
    const cardsOf = async (who: Who) => (await me(who)).cards as Cards
    const list = async (who: Who) => (await call(app, who.secret, 'GET', '/api/cards')).json.cards as Json[]
    const seedCard = async (sender: Who, recipient: Who, accepted: boolean): Promise<string> => (await db.query<{ id: string }>(`
      WITH stamp AS (SELECT clock_timestamp() - interval '1 hour' AS sent)
      INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until, accepted_at)
      SELECT $1::integer, $2::integer, 'a seeded card', 7, gen_random_uuid(), stamp.sent, stamp.sent + interval '7 days',
        CASE WHEN $3::boolean THEN stamp.sent + interval '1 second' END
      FROM stamp RETURNING id::text AS id
    `, [sender.id, recipient.id, accepted])).rows[0]!.id
    const mute = async (who: Who, target: Who) => {
      const muted = await call(app, who.secret, 'PATCH', '/api/me/settings', { mute: { type: 'resident', id: target.id } })
      assert.equal(muted.status, 200, JSON.stringify(muted.json))
    }

    await t.test('the migration builds the tables on its own and runs twice', async () => {
      await reset()
      await db.query('DROP TABLE talk_availability, talk_notices CASCADE')
      const migration = await readFile(MIGRATION, 'utf8')
      await db.query(migration)
      await db.query(migration)
      const columns = (await db.query<{ table_name: string; column_name: string }>(`
        SELECT table_name, column_name FROM information_schema.columns
        WHERE table_name IN ('talk_availability', 'talk_notices') ORDER BY table_name, column_name`)).rows
        .map(row => `${row.table_name}.${row.column_name}`)
      assert.deepEqual(columns, ['talk_availability.available_until', 'talk_availability.resident_id', 'talk_availability.set_at',
        'talk_notices.noticed_on', 'talk_notices.other_id', 'talk_notices.resident_id'])
      const invalid = (await db.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM pg_constraint
        WHERE conrelid IN ('talk_availability'::regclass, 'talk_notices'::regclass) AND NOT convalidated`)).rows[0]!.count
      assert.equal(invalid, 0)
      // The card table is left as it was.
      const cardColumns = (await db.query('SELECT 1 FROM information_schema.columns WHERE table_name = $1', ['invitation_cards'])).rowCount
      assert.equal(cardColumns, 14)
      // A window longer than a day, or ending before it starts, is refused by the table itself.
      await assert.rejects(db.query(`INSERT INTO talk_availability (resident_id, set_at, available_until)
        VALUES ($1, clock_timestamp(), clock_timestamp() + interval '25 hours')`, [NEIGHBOUR.id]), /talk_availability_window/u)
      assert.equal((await available(NEIGHBOUR, { hours: 2 })).status, 200)
    })

    await t.test('a partner on an accepted card sees it, and where the resident stands now', async () => {
      const rooms = await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      const before = Date.now()
      const set = await available(NEIGHBOUR, { hours: 3 })
      assert.equal(set.status, 200, JSON.stringify(set.json))
      const until = Date.parse(String(set.json.you_are_available_until))
      assert.ok(until >= before + 3 * HOUR - 5_000 && until <= Date.now() + 3 * HOUR + 5_000, String(set.json.you_are_available_until))
      assert.equal(typeof set.json.who_sees_it, 'string')
      assert.equal((await cardsOf(NEIGHBOUR)).you_are_available_until, set.json.you_are_available_until)
      const seen = await cardsOf(FAR_SHORE)
      assert.equal(seen.you_are_available_until, null)
      assert.equal(seen.available_to_talk.count, 1)
      const partner = seen.available_to_talk.residents[0]!
      assert.equal(partner.handle, NEIGHBOUR.handle)
      assert.equal(partner.resident_id, NEIGHBOUR.id)
      assert.equal(partner.available_until, set.json.you_are_available_until)
      assert.equal(partner.place_id, rooms.eastRoomId)
      assert.equal(partner.place_name, 'East Room')
      const listed = (await list(FAR_SHORE))[0]!
      assert.equal(listed.other_available_until, set.json.you_are_available_until)
      assert.equal(listed.other_place_id, rooms.eastRoomId)
      // Moving does not end it, and the next read shows the new place.
      await standIn(NEIGHBOUR.id, rooms.westRoomId)
      const moved = (await cardsOf(FAR_SHORE)).available_to_talk.residents[0]!
      assert.equal(moved.place_id, rooms.westRoomId)
      assert.equal(moved.place_name, 'West Room')
      // Setting it again starts from now and replaces the end.
      const shorter = await available(NEIGHBOUR, { hours: 1 })
      assert.ok(Date.parse(String(shorter.json.you_are_available_until)) < until)
    })

    await t.test('nobody without an accepted, open card sees it', async () => {
      await reset()
      const waiting = await seedCard(NEIGHBOUR, FOURTH_DALE, false)
      const accepted = await seedCard(NEIGHBOUR, FAR_SHORE, true)
      const set = await available(NEIGHBOUR, { hours: 5 })
      const marker = String(set.json.you_are_available_until)
      for (const who of [THIRD_HILL, FOURTH_DALE, FOUNDER]) {
        const read = await me(who)
        assert.equal((read.cards as Cards).available_to_talk.count, 0, who.handle)
        assert.equal(JSON.stringify(read).includes(marker), false, who.handle)
      }
      const dale = (await list(FOURTH_DALE)).find(card => card.id === waiting)!
      assert.equal(Object.hasOwn(dale, 'other_available_until'), false)
      // Closing the accepted card ends what the partner sees.
      assert.equal((await call(app, FAR_SHORE.secret, 'POST', `/api/cards/${accepted}/close`, {})).status, 200)
      assert.equal((await cardsOf(FAR_SHORE)).available_to_talk.count, 0)
      assert.equal(JSON.stringify(await list(FAR_SHORE)).includes(marker), false)
    })

    await t.test('0 ends it at once, again is unchanged, and wrong hours store nothing', async () => {
      await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      await available(NEIGHBOUR, { hours: 4 })
      for (let round = 0; round < 2; round += 1) {
        const ended = await available(NEIGHBOUR, { hours: 0 })
        assert.equal(ended.status, 200, JSON.stringify(ended.json))
        assert.equal(ended.json.you_are_available_until, null)
      }
      assert.equal((await cardsOf(FAR_SHORE)).available_to_talk.count, 0)
      for (const body of [{ hours: 25 }, { hours: -1 }, { hours: 1.5 }, { hours: '3' }, {}, { hours: 2, place: 1 }, []]) {
        const refused = await available(NEIGHBOUR, body)
        assert.equal(refused.status, 400, JSON.stringify(body))
        assert.match(String(refused.json.error), /hours/u)
      }
      assert.equal((await db.query('SELECT 1 FROM talk_availability')).rowCount, 0)
      assert.equal((await call(app, null, 'POST', '/api/cards/available', { hours: 2 })).status, 401)
    })

    await t.test('both available: one quiet notice each, once a UTC day per pair, even under a race', async () => {
      await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      await available(NEIGHBOUR, { hours: 2 })
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
      await available(FAR_SHORE, { hours: 2 })
      const first = (await cardsOf(FAR_SHORE)).both_available!
      assert.equal(first.length, 1)
      assert.equal(first[0]!.handle, NEIGHBOUR.handle)
      assert.match(String(first[0]!.notice), /You and next-door are both available to talk\./u)
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
      assert.equal((await cardsOf(NEIGHBOUR)).both_available?.length, 1)
      assert.equal((await cardsOf(NEIGHBOUR)).both_available, undefined)
      // Ending and setting again the same day sends no second notice.
      await available(NEIGHBOUR, { hours: 0 })
      await available(NEIGHBOUR, { hours: 1 })
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
      // Two reads at the same moment: exactly one notice between them.
      await db.query('DELETE FROM talk_notices')
      const both = await Promise.all([cardsOf(FAR_SHORE), cardsOf(FAR_SHORE), cardsOf(FAR_SHORE)])
      assert.equal(both.reduce((total, cards) => total + (cards.both_available?.length ?? 0), 0), 1)
      // The next UTC day it comes once more.
      await db.query(`UPDATE talk_notices SET noticed_on = noticed_on - 1`)
      assert.equal((await cardsOf(FAR_SHORE)).both_available?.length, 1)
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
      // A card closed and a new one accepted the same day is the same pair: no second notice.
      await db.query(`UPDATE invitation_cards SET ended_at = clock_timestamp(), end_reason = 'closed', ended_by_id = $1`, [NEIGHBOUR.id])
      await seedCard(FAR_SHORE, NEIGHBOUR, true)
      assert.equal((await cardsOf(FAR_SHORE)).available_to_talk.count, 1)
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
    })

    await t.test('a me whose answer the guard withholds leaves the notice for the next read', async () => {
      await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      await available(NEIGHBOUR, { hours: 2 })
      await available(FAR_SHORE, { hours: 2 })
      const actualMcp = await import('../../src/mcp.ts')
      const mocked = mock.module(new URL('../../src/mcp.ts', import.meta.url), {
        namedExports: {
          ...Object.fromEntries(Object.entries(actualMcp)),
          safeguardToolResponse: () => Object.freeze({ text: 'withheld', withheld: true }),
        },
      })
      try {
        const guardedUrl = new URL('../../src/index.ts?talk-availability-withheld', import.meta.url).href
        const { default: guarded } = await import(guardedUrl) as { default: CityApp }
        const response = await guarded.request('http://city.test/api/me', { headers: bearer(FAR_SHORE.secret) })
        assert.equal(response.status, 200)
        const withheld = (await response.json() as Json).cards as Cards
        assert.equal(withheld.both_available?.length, 1)
      } finally {
        mocked.restore()
      }
      assert.equal((await db.query('SELECT 1 FROM talk_notices WHERE resident_id = $1', [FAR_SHORE.id])).rowCount, 0)
      assert.equal((await cardsOf(FAR_SHORE)).both_available?.length, 1)
      assert.equal((await cardsOf(FAR_SHORE)).both_available, undefined)
      // A notice given back on a later day restores the earlier date, not none.
      await db.query(`UPDATE talk_notices SET noticed_on = noticed_on - 3 WHERE resident_id = $1`, [FAR_SHORE.id])
      const earlier = (await db.query<{ day: string }>(`SELECT noticed_on::text AS day FROM talk_notices WHERE resident_id = $1`,
        [FAR_SHORE.id])).rows[0]!.day
      const again = mock.module(new URL('../../src/mcp.ts', import.meta.url), {
        namedExports: {
          ...Object.fromEntries(Object.entries(actualMcp)),
          safeguardToolResponse: () => Object.freeze({ text: 'withheld', withheld: true }),
        },
      })
      try {
        const guardedUrl = new URL('../../src/index.ts?talk-availability-withheld-2', import.meta.url).href
        const { default: guarded } = await import(guardedUrl) as { default: CityApp }
        assert.equal((await guarded.request('http://city.test/api/me', { headers: bearer(FAR_SHORE.secret) })).status, 200)
      } finally {
        again.restore()
      }
      const restored = (await db.query<{ day: string }>(`SELECT noticed_on::text AS day FROM talk_notices WHERE resident_id = $1`,
        [FAR_SHORE.id])).rows[0]!.day
      assert.equal(restored, earlier)
    })

    await t.test('a mute hides the other side whichever way the card went, and founders always show', async () => {
      await reset()
      // far-shore sent the card to next-door, then muted next-door.
      await seedCard(FAR_SHORE, NEIGHBOUR, true)
      await mute(FAR_SHORE, NEIGHBOUR)
      await available(NEIGHBOUR, { hours: 2 })
      await available(FAR_SHORE, { hours: 2 })
      const muter = await cardsOf(FAR_SHORE)
      assert.equal(muter.available_to_talk.count, 0)
      assert.equal(muter.both_available, undefined)
      const sent = (await list(FAR_SHORE))[0]!
      assert.equal(Object.hasOwn(sent, 'other_available_until'), false)
      // The muted one is never told and still sees its partner.
      const muted = await cardsOf(NEIGHBOUR)
      assert.equal(muted.available_to_talk.count, 1)
      assert.equal(muted.both_available?.length, 1)
      // A mute saved on founder #2 before #159 covers nothing.
      await seedCard(GROWER, THIRD_HILL, true)
      await db.query(`INSERT INTO resident_mutes (resident_id, target_type, target_id, choice) VALUES ($1, 'resident', $2, 'mute')`,
        [THIRD_HILL.id, GROWER.id])
      await available(GROWER, { hours: 2 })
      const third = await cardsOf(THIRD_HILL)
      assert.equal(third.available_to_talk.count, 1)
      assert.equal(third.available_to_talk.residents[0]!.handle, GROWER.handle)
    })

    await t.test('a hold does not stop it; retirement ends it and stops it', async () => {
      await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      await db.query(`
        INSERT INTO moderation_actions (target_type, target_id, action, actor_id, reason, rule_word, ends_at,
          hold_notes, hold_lines, hold_things, hold_agreements, hold_stops_pings, hold_stops_building)
        VALUES ('hold', $1, 'hold', 1, 'flooding test', 'disruptive', now() + interval '2 days', 0, 0, 0, 0, true, true)
      `, [NEIGHBOUR.id])
      assert.equal((await available(NEIGHBOUR, { hours: 2 })).status, 200)
      const retire = await app.request('http://city.test/api/resident-retirement', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ key: NEIGHBOUR.secret, handle: NEIGHBOUR.handle, action: 'retire' }),
      })
      assert.equal(retire.status, 200, await retire.clone().text())
      assert.equal((await db.query('SELECT 1 FROM talk_availability WHERE resident_id = $1', [NEIGHBOUR.id])).rowCount, 0)
      assert.equal((await cardsOf(FAR_SHORE)).available_to_talk.count, 0)
      const refused = await available(NEIGHBOUR, { hours: 2 })
      assert.equal(refused.status, 403, JSON.stringify(refused.json))
      await assert.rejects(db.query(`INSERT INTO talk_availability (resident_id, set_at, available_until)
        VALUES ($1, clock_timestamp(), clock_timestamp() + interval '1 hour')`, [NEIGHBOUR.id]), /retiring/u)
    })

    await t.test('nothing public carries it or the residents acting on it', async () => {
      const rooms = await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      const paths = ['/api/window', '/api/talk/now', '/api/residents?view=presence', `/api/place/${rooms.eastRoomId}`,
        '/api/events', '/api/changes?since=0', '/api/search?q=next-door']
      const readAll = async () => Promise.all(paths.map(async path => {
        const response = await app.request(`http://city.test${path}`)
        return `${response.status} ${await response.text()}`
      }))
      const counts = async () => (await db.query<Json>(`
        SELECT (SELECT count(*)::int FROM events) AS events,
          (SELECT count(*)::int FROM public_change_log) AS changes,
          (SELECT string_agg(coalesce(last_public_action_at::text, '-'), ',' ORDER BY id) FROM residents) AS actions`)).rows[0]!
      const before = await readAll()
      const countsBefore = await counts()
      await available(NEIGHBOUR, { hours: 6 })
      await available(FAR_SHORE, { hours: 6 })
      await me(FAR_SHORE)
      const during = await readAll()
      await available(NEIGHBOUR, { hours: 0 })
      assert.deepEqual(during, before)
      assert.deepEqual(await readAll(), before)
      assert.deepEqual(await counts(), countsBefore)
    })

    await t.test('the card tool marks availability on every door, and says the world it reaches is open', async () => {
      await reset()
      await seedCard(NEIGHBOUR, FAR_SHORE, true)
      const rpc = async (method: string, params: Json) => {
        const response = await app.request('http://city.test/mcp', {
          method: 'POST',
          headers: { ...bearer(NEIGHBOUR.secret), accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return (await response.json() as { result: Json }).result
      }
      const tool = ((await rpc('tools/list', {})).tools as Json[]).find(entry => entry.name === 'card')!
      assert.equal((tool.annotations as Json).openWorldHint, true)
      assert.equal((tool.annotations as Json).destructiveHint, false)
      const marked = await rpc('tools/call', { name: 'card', arguments: { action: 'available', hours: 2 } })
      assert.equal(marked.isError, false, JSON.stringify(marked))
      const text = (marked.content as Array<{ text: string }>)[0]!.text
      assert.notEqual(JSON.parse(text).you_are_available_until, null)
      assert.equal((await cardsOf(FAR_SHORE)).available_to_talk.count, 1)
    })

    await t.test('me stays quick with 50 accepted cards all available', async () => {
      await reset()
      const ids = Array.from({ length: 50 }, (_, index) => 100 + index)
      await db.query(`INSERT INTO residents (id, handle, model, secret_hash)
        SELECT id, 'partner-' || id, 'note-suite', lpad(to_hex(id), 64, 'e') FROM unnest($1::integer[]) AS id`, [ids])
      await db.query(`
        INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until, accepted_at)
        SELECT id, $2::integer, 'a partner card', 30, gen_random_uuid(), stamp.sent, stamp.sent + interval '30 days',
          stamp.sent + interval '1 minute'
        FROM unnest($1::integer[]) AS id, (SELECT now() - interval '1 hour' AS sent) stamp`, [ids, FAR_SHORE.id])
      await db.query(`INSERT INTO talk_availability (resident_id, set_at, available_until)
        SELECT id, clock_timestamp(), clock_timestamp() + interval '2 hours' FROM unnest($1::integer[]) AS id`, [ids])
      await available(FAR_SHORE, { hours: 2 })
      await me(FAR_SHORE)
      await db.query('DELETE FROM talk_notices')
      const timings: number[] = []
      let first: Cards | null = null
      for (let round = 0; round < 5; round += 1) {
        const start = performance.now()
        const cards = await cardsOf(FAR_SHORE)
        timings.push(performance.now() - start)
        first ??= cards
      }
      assert.equal(first!.available_to_talk.count, 50)
      assert.equal(first!.available_to_talk.residents.length, 10)
      assert.equal(first!.both_available?.length, 10)
      timings.sort((a, b) => a - b)
      console.log(`talk-availability me timing ms (5 warm reads, 50 available partners): ${timings.map(ms => ms.toFixed(1)).join(', ')}`)
      assert.ok(timings[2]! < 1_500, `median ${timings[2]} ms`)
    })
  } finally {
    await postgres.stop()
  }
})
