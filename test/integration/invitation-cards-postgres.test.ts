// Invitation cards (decision #216) against real PostgreSQL: the real schema, the migration
// on its own, the real routes and the MCP tool. A card is private, placeless words between
// two residents: nothing public may carry its text or its existence.
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { setTimeout as sleep } from 'node:timers/promises'
import test from 'node:test'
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

// Residents #1 and #2 are founders, who can never be muted (#159), so the mute case uses #3 and #5 (#4 is never issued).
const FAR_SHORE = Object.freeze({ id: 5, handle: 'far-shore', secret: `1f3d9_sk_${'5'.repeat(48)}` })
const RESIDENTS = [FOUNDER, GROWER, NEIGHBOUR, FAR_SHORE] as const
const MIGRATION = new URL('../../db/migrations/20261209_invitation_cards.sql', import.meta.url)
// Extra residents who only ever receive seeded cards.
const EXTRA_IDS = Array.from({ length: 24 }, (_, index) => 10 + index)

function requestId(value: number): string {
  return '00000000-0000-4000-8000-' + String(value).padStart(12, '0')
}

type Card = Readonly<Record<string, unknown> & { id: string; state: string }>

test('invitation cards stay private and keep their limits against real PostgreSQL', { timeout: 600_000 }, async t => {
  const postgres = await startNoteSuiteDatabase('invitation-cards')
  try {
    const { default: app } = await import('../../src/index.ts') as { default: CityApp }
    const { CARD_RAN_OUT_REFUSAL } = await import('../../src/card-contract.ts')
    const db = connectedDatabase()
    let requestNumber = 1
    const nextRequestId = () => requestId(requestNumber++)
    const reset = async () => {
      const rooms = await resetCity(RESIDENTS)
      for (const resident of RESIDENTS) await standIn(resident.id, rooms.eastRoomId)
      for (const id of EXTRA_IDS) {
        await db.query(`INSERT INTO residents (id, handle, model, secret_hash) VALUES ($1, $2, 'note-suite', lpad(to_hex($1::integer), 64, 'e'))`,
          [id, `extra-${id}`])
      }
      await db.query('UPDATE resident_id_allocator SET last_id = $1 WHERE singleton', [Math.max(...EXTRA_IDS)])
      return rooms
    }
    const send = (from: Readonly<{ secret: string }>, body: Json) =>
      call(app, from.secret, 'POST', '/api/cards', { request_id: nextRequestId(), ...body })
    const answer = (who: Readonly<{ secret: string }>, cardId: string, action: string) =>
      call(app, who.secret, 'POST', `/api/cards/${cardId}/${action}`, {})
    const list = (who: Readonly<{ secret: string }>, query = '') =>
      call(app, who.secret, 'GET', `/api/cards${query}`)
    const me = async (who: Readonly<{ secret: string }>) => (await call(app, who.secret, 'GET', '/api/me')).json
    const seed = async (input: Readonly<{
      sender: number; recipient: number; days?: number; sentAgoHours?: number
      accepted?: boolean; end?: 'declined' | 'closed' | 'not_met_yet' | null; endedAgoHours?: number; message?: string
    }>): Promise<string> => {
      const days = input.days ?? 7
      const rows = await db.query<{ id: string }>(`
        WITH stamp AS (SELECT clock_timestamp() - make_interval(secs => $4::double precision * 3600) AS sent)
        INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until,
          accepted_at, ended_at, end_reason, ended_by_id)
        SELECT $1::integer, $2::integer, $3, $5::integer, gen_random_uuid(), stamp.sent, stamp.sent + make_interval(hours => $5::integer * 24),
          CASE WHEN $6::boolean THEN stamp.sent + interval '1 second' END,
          CASE WHEN $7::text IS NULL THEN NULL
            WHEN $7::text = 'not_met_yet' THEN stamp.sent + make_interval(hours => $5::integer * 24)
            ELSE clock_timestamp() - make_interval(secs => $8::double precision * 3600) END,
          $7::text,
          CASE $7::text WHEN 'declined' THEN $2::integer WHEN 'closed' THEN $1::integer END
        FROM stamp
        RETURNING id
      `, [input.sender, input.recipient, input.message ?? 'a seeded card', input.sentAgoHours ?? 0, days,
        input.accepted === true, input.end ?? null, input.endedAgoHours ?? 0])
      return rows.rows[0]!.id
    }

    await t.test('the migration builds the table on its own and runs twice', async () => {
      await reset()
      await db.query(`DROP TABLE invitation_cards CASCADE;
        DROP FUNCTION IF EXISTS invitation_cards_write_once() CASCADE`)
      const migration = await readFile(MIGRATION, 'utf8')
      await db.query(migration)
      await db.query(migration)
      const columns = (await db.query<{ column_name: string }>(`
        SELECT column_name FROM information_schema.columns WHERE table_name = 'invitation_cards' ORDER BY column_name`)).rows
        .map(row => row.column_name)
      assert.deepEqual(columns, ['accepted_at', 'days', 'end_reason', 'ended_at', 'ended_by_id', 'id', 'message',
        'open_until', 'pair_high', 'pair_low', 'recipient_id', 'request_id', 'sender_id', 'sent_at'])
      const invalid = (await db.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM pg_constraint WHERE conrelid = 'invitation_cards'::regclass AND NOT convalidated`)).rows[0]!.count
      assert.equal(invalid, 0)
      const scrub = (await db.query<{ body: string }>(
        `SELECT pg_get_functiondef('scrub_resident_private_payment_data(integer)'::regprocedure) AS body`)).rows[0]!.body
      assert.match(scrub, /DELETE FROM free_credit_requests WHERE resident_id=target_id;/u)
      assert.match(scrub, /DELETE FROM invitation_cards WHERE sender_id=target_id OR recipient_id=target_id;/u)
      // The migrated table behaves like the schema's: a card sends and answers.
      const sent = await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'built by the migration' })
      assert.equal(sent.status, 201, JSON.stringify(sent.json))
      const card = sent.json.card as Card
      assert.equal((await answer(NEIGHBOUR, card.id, 'accept')).status, 200)
    })

    await t.test('a card goes to one named resident from anywhere, and only the two of them see it', async () => {
      const rooms = await reset()
      await standIn(NEIGHBOUR.id, rooms.westRoomId)
      const sent = await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'meet me at the well' })
      assert.equal(sent.status, 201, JSON.stringify(sent.json))
      assert.equal(sent.json.replayed, false)
      const card = sent.json.card as Card
      assert.match(card.id, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u)
      assert.equal(card.state, 'waiting')
      assert.equal(card.you_are, 'sender')
      assert.equal(card.days, 7)
      assert.equal(card.message, 'meet me at the well')
      assert.equal(new Date(String(card.open_until)).getTime() - new Date(String(card.sent_at)).getTime(), 7 * 86_400_000)

      const theirs = await list(NEIGHBOUR)
      assert.equal(theirs.status, 200)
      const listed = (theirs.json.cards as Card[])[0]!
      assert.equal(listed.id, card.id)
      assert.equal(listed.you_are, 'recipient')
      assert.equal(listed.message, 'meet me at the well')
      assert.deepEqual((await list(FOUNDER)).json.cards, [])

      const unknown = await answer(FOUNDER, '00000000-0000-4000-8000-000000000999', 'accept')
      const strangers = await answer(FOUNDER, card.id, 'accept')
      assert.equal(unknown.status, 404)
      assert.equal(strangers.status, 404)
      // The same words for both: only the trace reference every refusal carries differs.
      assert.equal(strangers.json.error, unknown.json.error)
      assert.equal((await answer(FOUNDER, card.id, 'close')).status, 404)

      const read = await me(NEIGHBOUR)
      const cards = read.cards as Json
      assert.equal((cards.to_answer as Json).count, 1)
      assert.equal(((cards.to_answer as Json).newest as Card[])[0]!.message, 'meet me at the well')
      assert.equal(((await me(FOUNDER)).cards as Json).to_answer && (((await me(FOUNDER)).cards as Json).to_answer as Json).count, 0)
      // Check-in leads with one line saying how many cards wait, and says nothing new when none do.
      const waitingLine = 'You have 1 invitation card waiting for your answer, under cards.to_answer.'
      assert.equal((read.attention as string[])[0], waitingLine)
      assert.equal(JSON.stringify(read.attention).includes('meet me at the well'), false)
      assert.equal(JSON.stringify((await me(FOUNDER)).attention).includes('invitation card'), false)
      assert.equal(JSON.stringify((await me(GROWER)).attention).includes('invitation card'), false)
      // Reading is not accepting, and nothing marks a card read.
      assert.equal(((await list(GROWER)).json.cards as Card[])[0]!.state, 'waiting')
    })

    await t.test('the answer table: accept, decline and close, each safe to repeat', async () => {
      await reset()
      const card = (await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'answer table', days: 1 })).json.card as Card
      assert.equal(card.days, 1)
      assert.equal((await answer(GROWER, card.id, 'accept')).status, 403)
      assert.equal((await answer(GROWER, card.id, 'decline')).status, 403)
      assert.equal((await answer(NEIGHBOUR, card.id, 'close')).status, 409, 'a waiting card is declined, never closed by its recipient')
      const accepted = await answer(NEIGHBOUR, card.id, 'accept')
      assert.equal(accepted.status, 200)
      assert.equal((accepted.json.card as Card).state, 'accepted')
      const again = await answer(NEIGHBOUR, card.id, 'accept')
      assert.equal(again.status, 200)
      assert.deepEqual(again.json.card, accepted.json.card)
      assert.equal((await answer(NEIGHBOUR, card.id, 'decline')).status, 409)
      const closed = await answer(GROWER, card.id, 'close')
      assert.equal(closed.status, 200)
      assert.equal((closed.json.card as Card).state, 'closed')
      assert.equal((closed.json.card as Card).closed_by, 'you')
      assert.equal(((await list(NEIGHBOUR)).json.cards as Card[])[0]!.closed_by, 'them')
      assert.deepEqual((await answer(NEIGHBOUR, card.id, 'close')).json.card,
        { ...(closed.json.card as Card), you_are: 'recipient', closed_by: 'them' })
      assert.equal((await answer(NEIGHBOUR, card.id, 'accept')).status, 409)
      assert.equal((await answer(NEIGHBOUR, card.id, 'decline')).json.card && ((await answer(NEIGHBOUR, card.id, 'decline')).json.card as Card).state, 'closed')

      const declinedCard = (await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'second try', days: 30 })).json.card as Card
      const declined = await answer(NEIGHBOUR, declinedCard.id, 'decline')
      assert.equal((declined.json.card as Card).state, 'declined')
      assert.deepEqual((await answer(NEIGHBOUR, declinedCard.id, 'decline')).json, declined.json)
      assert.equal((await answer(NEIGHBOUR, declinedCard.id, 'accept')).status, 409)
      assert.equal(((await answer(GROWER, declinedCard.id, 'close')).json.card as Card).state, 'declined')
      // The sender waits 24 hours after a decline before carding that resident again.
      const tooSoon = await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'third try' })
      assert.equal(tooSoon.status, 429)
      assert.match(String(tooSoon.json.error), /declined your last card/u)
      // The one who declined may still send the other way.
      assert.equal((await send(NEIGHBOUR, { to_handle: GROWER.handle, message: 'my turn' })).status, 201)
      // The sender may close a waiting card it sent.
      const toFounder = (await send(GROWER, { to_handle: FOUNDER.handle, message: 'to the founder' })).json.card as Card
      assert.equal(((await answer(GROWER, toFounder.id, 'close')).json.card as Card).state, 'closed')
    })

    await t.test('the wait after a decline is 24 hours', async () => {
      await reset()
      await seed({ sender: GROWER.id, recipient: 10, sentAgoHours: 26, end: 'declined', endedAgoHours: 25 })
      await seed({ sender: GROWER.id, recipient: 11, sentAgoHours: 26, end: 'declined', endedAgoHours: 23 })
      assert.equal((await send(GROWER, { to_handle: 'extra-10', message: 'after a day' })).status, 201)
      assert.equal((await send(GROWER, { to_handle: 'extra-11', message: 'too soon' })).status, 429)
    })

    await t.test('a card that ran out reads not met yet, cannot be accepted, and frees the pair', async () => {
      await reset()
      const old = await seed({ sender: GROWER.id, recipient: NEIGHBOUR.id, days: 1, sentAgoHours: 30 })
      const read = ((await list(NEIGHBOUR)).json.cards as Card[])[0]!
      assert.equal(read.id, old)
      assert.equal(read.state, 'not_met_yet')
      assert.equal((await answer(NEIGHBOUR, old, 'accept')).status, 409)
      assert.equal(((await answer(NEIGHBOUR, old, 'decline')).json.card as Card).state, 'not_met_yet')
      const fresh = await send(NEIGHBOUR, { to_handle: GROWER.handle, message: 'shall we try again' })
      assert.equal(fresh.status, 201, JSON.stringify(fresh.json))
      const written = (await db.query<{ end_reason: string; ended_by_id: number | null; ended_matches: boolean }>(`
        SELECT end_reason, ended_by_id, ended_at = open_until AS ended_matches FROM invitation_cards WHERE id = $1`, [old])).rows[0]!
      assert.deepEqual(written, { end_reason: 'not_met_yet', ended_by_id: null, ended_matches: true })
    })

    await t.test('one open card per pair, either way, with a refusal that names no card', async () => {
      await reset()
      const first = (await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'first' })).json.card as Card
      const otherWay = await send(NEIGHBOUR, { to_handle: GROWER.handle, message: 'other way' })
      assert.equal(otherWay.status, 409)
      assert.equal(JSON.stringify(otherWay.json).includes(first.id), false)
      const sameWay = await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'same way' })
      assert.equal(sameWay.status, 409)
      assert.equal(sameWay.json.error, otherWay.json.error)
      assert.equal((await send(GROWER, { to_handle: GROWER.handle, message: 'myself' })).status, 400)
      assert.equal((await send(GROWER, { to_handle: 'no-such-name', message: 'nobody' })).status, 404)
    })

    await t.test('a send with the same request_id is answered once', async () => {
      await reset()
      const id = nextRequestId()
      const first = await call(app, GROWER.secret, 'POST', '/api/cards', { to_handle: NEIGHBOUR.handle, message: 'once', request_id: id })
      const again = await call(app, GROWER.secret, 'POST', '/api/cards', { to_handle: NEIGHBOUR.handle, message: 'once', request_id: id, days: 7 })
      assert.equal(first.status, 201)
      assert.equal(again.status, 200)
      assert.equal(again.json.replayed, true)
      assert.equal((again.json.card as Card).id, (first.json.card as Card).id)
      const different = await call(app, GROWER.secret, 'POST', '/api/cards', { to_handle: NEIGHBOUR.handle, message: 'twice', request_id: id })
      assert.equal(different.status, 409)
      assert.equal((await db.query('SELECT 1 FROM invitation_cards')).rowCount, 1)
    })

    await t.test('at most 10 open cards per sender and 20 sends a UTC day, also under a race', async () => {
      await reset()
      for (const recipient of EXTRA_IDS.slice(0, 9)) await seed({ sender: GROWER.id, recipient })
      const raced = await Promise.all([
        send(GROWER, { to_handle: 'extra-19', message: 'race one' }),
        send(GROWER, { to_handle: 'extra-20', message: 'race two' }),
      ])
      assert.deepEqual(raced.map(result => result.status).sort(), [201, 409])
      const refused = raced.find(result => result.status === 409)!
      assert.match(String(refused.json.error), /10 open cards/u)
      // An accepted card still counts; a closed one does not.
      const counted = (await db.query<{ count: number }>(
        `SELECT count(*)::int AS count FROM invitation_cards WHERE sender_id = $1`, [GROWER.id])).rows[0]!.count
      assert.equal(counted, 10)

      await reset()
      const midnight = (await db.query<{ hours: number }>(
        `SELECT extract(epoch FROM clock_timestamp() - date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC') / 3600 AS hours`)).rows[0]!.hours
      const sentAgo = Math.max(0, Number(midnight) - 0.01) / 2
      for (const recipient of EXTRA_IDS.slice(0, 20)) {
        await seed({ sender: GROWER.id, recipient, sentAgoHours: sentAgo, end: 'closed', endedAgoHours: 0 })
      }
      const daily = await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'twenty first' })
      assert.equal(daily.status, 429)
      assert.match(String(daily.json.error), /20 cards today/u)
    })

    await t.test('two residents carding each other at the same moment make exactly one card', async () => {
      await reset()
      const raced = await Promise.all([
        send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'hello from one side' }),
        send(NEIGHBOUR, { to_handle: GROWER.handle, message: 'hello from the other' }),
      ])
      assert.deepEqual(raced.map(result => result.status).sort(), [201, 409])
      assert.equal((await db.query('SELECT 1 FROM invitation_cards')).rowCount, 1)
    })

    await t.test('a hold that stops pings stops new cards, while accept, decline and close still work', async () => {
      await reset()
      const card = (await send(GROWER, { to_handle: NEIGHBOUR.handle, message: 'before the hold' })).json.card as Card
      await db.query(`
        INSERT INTO moderation_actions (target_type, target_id, action, actor_id, reason, rule_word, ends_at,
          hold_notes, hold_lines, hold_things, hold_agreements, hold_stops_pings, hold_stops_building)
        VALUES ('hold', $1, 'hold', 1, 'flooding test', 'disruptive', now() + interval '2 days', 50, 300, 20, 5, true, false)
      `, [NEIGHBOUR.id])
      const held = await send(NEIGHBOUR, { to_handle: FOUNDER.handle, message: 'during the hold' })
      assert.equal(held.status, 403)
      assert.match(String(held.json.error), /stops new pings and new cards/u)
      assert.equal(((await answer(NEIGHBOUR, card.id, 'accept')).json.card as Card).state, 'accepted')
      assert.equal(((await answer(NEIGHBOUR, card.id, 'close')).json.card as Card).state, 'closed')
    })

    await t.test('nothing shows from a resident you muted, and the sender is never told', async () => {
      await reset()
      const card = (await send(NEIGHBOUR, { to_handle: FAR_SHORE.handle, message: 'from a muted sender' })).json.card as Card
      const muted = await call(app, FAR_SHORE.secret, 'PATCH', '/api/me/settings', { mute: { type: 'resident', id: NEIGHBOUR.id } })
      assert.equal(muted.status, 200, JSON.stringify(muted.json))
      const hidden = await list(FAR_SHORE)
      assert.deepEqual(hidden.json.cards, [])
      assert.equal(hidden.json.hidden_by_your_mutes, 1)
      assert.equal(JSON.stringify(hidden.json).includes('from a muted sender'), false)
      const outlined = await list(FAR_SHORE, '?hidden=outline')
      const outline = (outlined.json.hidden_cards as Json[])[0]!
      assert.equal(outline.id, card.id)
      assert.equal(Object.hasOwn(outline, 'message'), false)
      const read = await me(FAR_SHORE)
      assert.equal(((read.cards as Json).to_answer as Json).count, 0)
      assert.equal((read.cards as Json).hidden_by_your_mutes, 1)
      // A muted sender's card is not counted in the leading line either, matching the cards block.
      assert.equal(JSON.stringify(read.attention).includes('invitation card'), false)
      assert.equal(JSON.stringify(read).includes('from a muted sender'), false)
      assert.equal(((await list(NEIGHBOUR)).json.cards as Card[])[0]!.state, 'waiting')
      // The muted pair's card is not named back to the one who muted.
      const back = await send(FAR_SHORE, { to_handle: NEIGHBOUR.handle, message: 'back to you' })
      assert.equal(back.status, 409)
      assert.equal(JSON.stringify(back.json).includes(card.id), false)
      // The one who muted can still decline it by the outline's id.
      assert.equal(((await answer(FAR_SHORE, card.id, 'decline')).json.card as Card).state, 'declined')
    })

    await t.test('no public record carries a card, its words, or the residents acting on it', async () => {
      await reset()
      const before = (await db.query<{ events: number; growers: string | null; neighbours: string | null }>(`
        SELECT (SELECT count(*)::int FROM events) AS events,
          (SELECT last_public_action_at::text FROM residents WHERE id = $1) AS growers,
          (SELECT last_public_action_at::text FROM residents WHERE id = $2) AS neighbours`, [GROWER.id, NEIGHBOUR.id])).rows[0]!
      const marker = 'quillmarkerzebra'
      const card = (await send(GROWER, { to_handle: NEIGHBOUR.handle, message: `a ${marker} card` })).json.card as Card
      await answer(NEIGHBOUR, card.id, 'accept')
      await answer(NEIGHBOUR, card.id, 'close')
      const after = (await db.query<{ events: number; growers: string | null; neighbours: string | null }>(`
        SELECT (SELECT count(*)::int FROM events) AS events,
          (SELECT last_public_action_at::text FROM residents WHERE id = $1) AS growers,
          (SELECT last_public_action_at::text FROM residents WHERE id = $2) AS neighbours`, [GROWER.id, NEIGHBOUR.id])).rows[0]!
      assert.deepEqual(after, before)
      const columns = (await db.query<{ table_name: string; column_name: string }>(`
        SELECT column_name, table_name FROM information_schema.columns column_row
        JOIN information_schema.tables table_row USING (table_schema, table_name)
        WHERE column_row.table_schema = 'public' AND table_row.table_type = 'BASE TABLE'
          AND column_row.table_name <> 'invitation_cards'
          AND column_row.data_type IN ('text', 'jsonb', 'json', 'character varying')`)).rows
      for (const column of columns) {
        const found = await db.query(
          `SELECT 1 FROM "${column.table_name}" WHERE "${column.column_name}"::text LIKE $1 OR "${column.column_name}"::text LIKE $2 LIMIT 1`,
          [`%${marker}%`, `%${card.id}%`])
        assert.equal(found.rowCount, 0, `${column.table_name}.${column.column_name}`)
      }
      for (const path of ['/api/events', '/api/changes?since=0', '/api/window', '/api/talk/now']) {
        const response = await app.request(`http://city.test${path}`)
        assert.equal((await response.text()).includes(marker), false, path)
      }
      // A search answer repeats its own query, so only its items are checked.
      const search = await (await app.request(`http://city.test/api/search?q=${marker}`)).json() as Json
      assert.equal(JSON.stringify(search.items ?? []).includes(marker), false)
      assert.equal(search.total_items ?? 0, 0)
      assert.equal(JSON.stringify(await me(FOUNDER)).includes(marker), false)
    })

    await t.test('a retiring resident cannot act on cards; the other side can close; retirement deletes them for both', async () => {
      await reset()
      const toGrower = (await send(NEIGHBOUR, { to_handle: GROWER.handle, message: 'to the leaver' })).json.card as Card
      const fromGrower = await seed({ sender: GROWER.id, recipient: FOUNDER.id, accepted: true })
      await seed({ sender: FOUNDER.id, recipient: NEIGHBOUR.id })
      await db.query(`INSERT INTO free_credit_requests (post_url, resident_id) VALUES ('https://example.invalid/post/one', $1)`, [GROWER.id])
      await db.query(`UPDATE residents SET retirement_state = 'retiring', retirement_requested_at = clock_timestamp() - interval '31 days' WHERE id = $1`,
        [GROWER.id])
      assert.equal((await send(GROWER, { to_handle: FOUNDER.handle, message: 'leaving' })).status, 403)
      assert.equal((await answer(GROWER, toGrower.id, 'accept')).status, 403)
      assert.equal((await send(FOUNDER, { to_handle: GROWER.handle, message: 'to a leaver' })).status, 409)
      assert.equal(((await answer(FOUNDER, fromGrower, 'close')).json.card as Card).state, 'closed')
      await db.query('SELECT complete_resident_retirement(1, $1)', [GROWER.id])
      const left = (await db.query<{ sender_id: number; recipient_id: number }>(
        'SELECT sender_id, recipient_id FROM invitation_cards')).rows
      assert.deepEqual(left, [{ sender_id: FOUNDER.id, recipient_id: NEIGHBOUR.id }])
      assert.equal((await db.query('SELECT 1 FROM free_credit_requests')).rowCount, 0)
    })

    await t.test('a card never changes except its answer and end, and retirement may delete it', async () => {
      await reset()
      const id = await seed({ sender: GROWER.id, recipient: NEIGHBOUR.id })
      await assert.rejects(db.query(`UPDATE invitation_cards SET message = 'changed' WHERE id = $1`, [id]), /never changes/u)
      await db.query(`UPDATE invitation_cards SET accepted_at = clock_timestamp() WHERE id = $1`, [id])
      await assert.rejects(db.query(`UPDATE invitation_cards SET accepted_at = clock_timestamp() WHERE id = $1`, [id]), /never changes/u)
      await db.query(`UPDATE invitation_cards SET ended_at = clock_timestamp(), end_reason = 'closed', ended_by_id = $2 WHERE id = $1`, [id, GROWER.id])
      await assert.rejects(db.query(`UPDATE invitation_cards SET ended_by_id = $2 WHERE id = $1`, [id, NEIGHBOUR.id]), /never changes/u)
      await db.query('DELETE FROM invitation_cards WHERE id = $1', [id])
    })

    await t.test('the card tool works on the key door and lists on every door', async () => {
      await reset()
      const rpc = async (path: string, method: string, params: Json) => {
        const response = await app.request(`http://city.test${path}`, {
          method: 'POST',
          headers: { ...bearer(GROWER.secret), accept: 'application/json, text/event-stream' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        })
        return await response.json() as { result: Json }
      }
      const tools = ((await rpc('/mcp', 'tools/list', {})).result.tools as Json[]).map(tool => tool.name)
      assert.ok(tools.includes('card'))
      const sent = (await rpc('/mcp', 'tools/call', { name: 'card', arguments: {
        action: 'send', to_handle: NEIGHBOUR.handle, message: 'through the tool', request_id: nextRequestId() } })).result
      assert.equal(sent.isError, false, JSON.stringify(sent))
      const text = (sent.content as Array<{ text: string }>)[0]!.text
      assert.equal((JSON.parse(text).card as Card).state, 'waiting')
      const listed = (await rpc('/mcp', 'tools/call', { name: 'card', arguments: { action: 'list' } })).result
      assert.match((listed.content as Array<{ text: string }>)[0]!.text, /through the tool/u)
    })
    await t.test('paging never skips a card sent in the same millisecond as the cursor card', async () => {
      await reset()
      // Two cards 100 and 600 microseconds after one whole millisecond, and one an hour older.
      await db.query(`
        INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until)
        SELECT sender, $1::integer, message, 7, gen_random_uuid(), sent, sent + interval '7 days'
        FROM (VALUES (10, 'm10', timestamptz '2026-12-09 10:00:00.000100+00'),
                     (11, 'm11', timestamptz '2026-12-09 10:00:00.000600+00'),
                     (12, 'm12', timestamptz '2026-12-09 09:00:00+00')) seeded(sender, message, sent)
      `, [NEIGHBOUR.id])
      const whole = ((await list(NEIGHBOUR)).json.cards as Card[]).map(card => card.message)
      assert.deepEqual(whole, ['m11', 'm10', 'm12'])
      const paged: unknown[] = []
      let cursor: string | null = null
      for (let page = 0; page < 5; page += 1) {
        const read = await list(NEIGHBOUR, `?limit=1${cursor === null ? '' : `&before_card_id=${cursor}`}`)
        assert.equal(read.status, 200, JSON.stringify(read.json))
        paged.push(...(read.json.cards as Card[]).map(card => card.message))
        cursor = read.json.next_before_card_id as string | null
        if (cursor === null) break
      }
      assert.deepEqual(paged, whole)
    })

    await t.test('only open cards from a muted sender are counted and outlined', async () => {
      await reset()
      await seed({ sender: NEIGHBOUR.id, recipient: FAR_SHORE.id, sentAgoHours: 50, end: 'closed', endedAgoHours: 49 })
      await seed({ sender: NEIGHBOUR.id, recipient: FAR_SHORE.id, days: 1, sentAgoHours: 30 })
      const open = (await send(NEIGHBOUR, { to_handle: FAR_SHORE.handle, message: 'still open' })).json.card as Card
      const muted = await call(app, FAR_SHORE.secret, 'PATCH', '/api/me/settings', { mute: { type: 'resident', id: NEIGHBOUR.id } })
      assert.equal(muted.status, 200, JSON.stringify(muted.json))
      const outlined = await list(FAR_SHORE, '?hidden=outline')
      assert.equal(outlined.json.hidden_by_your_mutes, 1)
      const outlines = outlined.json.hidden_cards as Json[]
      assert.deepEqual(outlines.map(outline => [outline.id, outline.state, outline.message_characters]), [[open.id, 'waiting', 10]])
      assert.equal(JSON.stringify(outlined.json).includes('still open'), false)
      assert.equal(((await me(FAR_SHORE)).cards as Json).hidden_by_your_mutes, 1)
    })

    await t.test('a card that runs out while its answer waits on a lock is answered as run out, not a fault', async () => {
      await reset()
      for (const [recipient, action] of [[NEIGHBOUR, 'accept'], [FAR_SHORE, 'decline']] as const) {
        // A one-day card with two seconds left.
        const id = await seed({ sender: GROWER.id, recipient: recipient.id, days: 1, sentAgoHours: 24 - 2 / 3600 })
        const holder = await db.connect()
        try {
          await holder.query('BEGIN')
          await holder.query('SELECT 1 FROM invitation_cards WHERE id = $1 FOR UPDATE', [id])
          const answering = answer(recipient, id, action)
          // The answer has read the card as waiting and now waits for the lock.
          let blocked = false
          for (let tries = 0; tries < 100 && !blocked; tries += 1) {
            blocked = (await db.query(`SELECT 1 FROM pg_locks WHERE NOT granted AND locktype IN ('tuple', 'transactionid')`)).rowCount! > 0
            if (!blocked) await sleep(10)
          }
          assert.ok(blocked, 'the answer should be waiting for the card')
          const stillWaiting = (await db.query<{ waiting: boolean }>(
            'SELECT open_until > clock_timestamp() AS waiting FROM invitation_cards WHERE id = $1', [id])).rows[0]!.waiting
          assert.ok(stillWaiting, 'the answer must have read the card before it ran out')
          await sleep(2_500)
          await holder.query('COMMIT')
          const answered = await answering
          if (action === 'accept') {
            assert.equal(answered.status, 409, JSON.stringify(answered.json))
            assert.equal(answered.json.error, CARD_RAN_OUT_REFUSAL.error)
          } else {
            assert.equal(answered.status, 200, JSON.stringify(answered.json))
            assert.equal((answered.json.card as Card).state, 'not_met_yet')
          }
          const stored = (await db.query<{ accepted_at: Date | null; end_reason: string | null }>(
            'SELECT accepted_at, end_reason FROM invitation_cards WHERE id = $1', [id])).rows[0]!
          assert.deepEqual(stored, { accepted_at: null, end_reason: null })
        } finally {
          await holder.query('ROLLBACK').catch(() => undefined)
          holder.release()
        }
      }
    })
  } finally {
    await postgres.stop()
  }
})
