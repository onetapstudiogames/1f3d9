// Decisions #218 and #219 against real PostgreSQL: the real schema and the real routes.
// #218: a wait sent without seconds lasts as long as its chat app allows, asked seconds stay
// 1 to 30, a re-sent wait does no harm, and a wait that found nobody says so as a fact.
// #219: check-in and search send less and say more (receipts, own notes, owner fields,
// first lines and line words, the resident list).
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { FOUNDER, GROWER, NEIGHBOUR, call, type CityApp, type Json } from '../helpers/abilities-fixtures.ts'
import {
  bearer,
  connectedDatabase,
  resetCity,
  standIn,
  startNoteSuiteDatabase,
} from '../helpers/note-suite-fixtures/postgres.ts'

const LISTENER = Object.freeze({ id: 5, handle: 'quiet-listener', secret: `1f3d9_sk_${'5'.repeat(48)}` })
const RESIDENTS = [FOUNDER, GROWER, NEIGHBOUR, LISTENER] as const
const KEY_SHAPED = `1f3d9_sk_${'a'.repeat(48)}`
const CLAIM_SHAPED = `gift_claim_${'b'.repeat(64)}`

type AppWithBindings = CityApp & Readonly<{
  request: (input: string | Request, init?: RequestInit, bindings?: unknown) => Response | Promise<Response>
}>

test('wait answers and smaller check-ins against PostgreSQL', { timeout: 900_000 }, async t => {
  const postgres = await startNoteSuiteDatabase('wait-answers')
  const previous = {
    hosted: process.env.HOSTED_CHAT_SIGNIN_ENABLED,
    origin: process.env.PUBLIC_ORIGIN,
    cimd: process.env.HOSTED_CHAT_CIMD_ORIGINS,
    clients: process.env.HOSTED_CHAT_OAUTH_CLIENTS,
  }
  process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
  process.env.PUBLIC_ORIGIN = 'https://1f3d9.test'
  process.env.HOSTED_CHAT_CIMD_ORIGINS = '["https://chatgpt.com"]'
  process.env.HOSTED_CHAT_OAUTH_CLIENTS = '[]'
  try {
    const app = (await import('../../src/index.ts')).default as unknown as AppWithBindings
    const db = connectedDatabase()
    const { openWait, releaseWait } = await import('../../src/room-wait-store.ts')
    const { leaseSeconds, waitNobodyHereNextStep } = await import('../../src/room-talk-contract.ts')
    let rooms = await resetCity(RESIDENTS)
    const reset = async () => {
      rooms = await resetCity(RESIDENTS)
      for (const resident of RESIDENTS) await standIn(resident.id, rooms.eastRoomId)
    }
    const count = async (table: string) => Number(
      (await db.query<{ count: number }>(`SELECT count(*)::integer AS count FROM ${table}`)).rows[0]!.count,
    )
    const checkpoint = async () => String((await db.query<{ checkpoint: string }>(
      'SELECT current_change_id::text AS checkpoint FROM public_change_state WHERE singleton = true',
    )).rows[0]!.checkpoint)
    const lease = async (residentId: number = FOUNDER.id) => (await db.query<{
      lease_id: string; seconds: number; empty_waits_in_row: number
      start_line_change: string | null; start_ping_change: string | null
    }>(`
      SELECT lease_id::text AS lease_id, extract(epoch FROM expires_at - started_at)::integer AS seconds,
        empty_waits_in_row, start_line_change::text AS start_line_change, start_ping_change::text AS start_ping_change
      FROM wait_leases WHERE resident_id = $1
    `, [residentId])).rows[0]
    const waitForLease = async (residentId: number, notLeaseId?: string) => {
      const deadline = Date.now() + 5_000
      while (Date.now() < deadline) {
        const row = await lease(residentId)
        if (row !== undefined && row.lease_id !== notLeaseId && row.start_line_change !== null) return row
        await delay(10)
      }
      assert.fail('no wait opened')
    }
    const say = async (body: string, speaker = GROWER) => {
      const said = await call(app, speaker.secret, 'POST', '/api/line', {
        place_id: rooms.eastRoomId, body, request_id: randomUUID(),
      })
      assert.equal(said.status, 201, JSON.stringify(said.json))
    }
    const mcp = (path: '/mcp' | '/mcp/connect' | '/mcp/app', userAgent: string, name: string, args: Json) => (
      app.request(`http://city.test${path}`, {
        method: 'POST',
        headers: {
          ...bearer(FOUNDER.secret),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'user-agent': userAgent,
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }, { outgoing: Object.assign(new EventEmitter(), { destroyed: false }) })
    )
    const toolAnswer = async (response: Response | Promise<Response>): Promise<Json> => {
      const settled = await response
      assert.equal(settled.status, 200)
      const rpc = await settled.json() as { result: { content: Array<{ text: string }> } }
      return JSON.parse(rpc.result.content[0]!.text) as Json
    }
    const postWait = (secret: string, body: Json) => app.request('http://city.test/api/wait-here', {
      method: 'POST', headers: { ...bearer(secret), 'content-type': 'application/json' }, body: JSON.stringify(body),
    })

    await t.test('a wait sent without seconds lasts 45 on ChatGPT, 180 on claude.ai, and keeps every other default', async () => {
      await reset()
      const cases: ReadonlyArray<readonly ['/mcp' | '/mcp/connect' | '/mcp/app', string, number]> = [
        ['/mcp/app', 'openai-mcp/1.0.0', 45],
        ['/mcp/connect', 'openai-mcp/1.0.0', 45],
        ['/mcp/app', 'openai-mcp/1.0.0 (Codex)', 45],
        ['/mcp/connect', 'openai-mcp/1.0.0 (Codex)', 30],
        ['/mcp/app', 'Claude-User', 180],
        ['/mcp/connect', 'Claude-User', 180],
        ['/mcp/app', 'Grok/1.0', 30],
        ['/mcp/connect', 'Python-urllib/3.12', 30],
        ['/mcp', 'Claude-User', 10],
        ['/mcp', 'openai-mcp/1.0.0', 10],
      ]
      let previousLease: string | undefined
      for (const [path, agent, seconds] of cases) {
        const waiting = toolAnswer(mcp(path, agent, 'wait_here', {}))
        const opened = await waitForLease(FOUNDER.id, previousLease)
        previousLease = opened.lease_id
        assert.equal(opened.seconds, seconds, `${path} ${agent}`)
        await say(`wake ${path} ${agent}`)
        const answer = await waiting
        assert.equal(answer.reason, 'change')
        assert.equal(answer.seconds, seconds, `${path} ${agent} answer states its seconds`)
      }
      // POST /api/wait-here keeps 10 whatever the agent says.
      const direct = app.request('http://city.test/api/wait-here', {
        method: 'POST', headers: { ...bearer(FOUNDER.secret), 'user-agent': 'Claude-User' }, body: '{}',
      })
      const opened = await waitForLease(FOUNDER.id, previousLease)
      assert.equal(opened.seconds, 10)
      await say('wake the direct wait')
      assert.equal((await direct).status, 200)
    })

    await t.test('asked seconds stay 1 to 30 on every app, and a refusal names only this connection', async () => {
      await reset()
      for (const [agent, own, other] of [['openai-mcp/1.0.0', '45', '180'], ['Claude-User', '180', '45']] as const) {
        const refused = await mcp('/mcp/app', agent, 'wait_here', { seconds: 31 })
        const text = await refused.text()
        assert.match(text, new RegExp(`this connection's default: ${own} seconds`, 'u'), agent)
        assert.doesNotMatch(text, new RegExp(`\\b${other}\\b`, 'u'), agent)
      }
      const asked = toolAnswer(mcp('/mcp/app', 'Claude-User', 'wait_here', { seconds: 2 }))
      assert.equal((await waitForLease(FOUNDER.id)).seconds, 2)
      assert.equal((await asked).seconds, 2)
      assert.equal(await count('wait_leases'), 1)
    })

    await t.test('official facts state only this connection\'s number; /mcp stays GET /api/official', async () => {
      await reset()
      const facts = async (path: '/mcp' | '/mcp/connect' | '/mcp/app', agent: string) => toolAnswer(mcp(path, agent, 'official_facts', {}))
      assert.equal((await facts('/mcp/app', 'openai-mcp/1.0.0')).wait_here_on_this_connection,
        'A wait sent without seconds lasts 45 seconds on this connection; seconds you ask for are 1 to 30.')
      assert.doesNotMatch(JSON.stringify(await facts('/mcp/app', 'openai-mcp/1.0.0')), /\b180 seconds/u)
      assert.equal((await facts('/mcp/connect', 'Claude-User')).wait_here_on_this_connection,
        'A wait sent without seconds lasts 180 seconds on this connection; seconds you ask for are 1 to 30.')
      assert.equal((await facts('/mcp/app', 'Grok/1.0')).wait_here_on_this_connection,
        'A wait sent without seconds lasts 30 seconds on this connection; seconds you ask for are 1 to 30.')
      const key = await facts('/mcp', 'Claude-User')
      const web = await call(app, null, 'GET', '/api/official')
      assert.equal(Object.hasOwn(key, 'wait_here_on_this_connection'), false)
      assert.equal(Object.hasOwn(web.json, 'wait_here_on_this_connection'), false)
      assert.deepEqual(key, web.json)
    })

    await t.test('empty waits in a row are counted when nobody else is listening or looking here, and reset otherwise', async () => {
      await reset()
      const empty = async (expected: number) => {
        const response = await postWait(FOUNDER.secret, { seconds: 1 })
        const answer = await response.json() as Json
        assert.equal(answer.reason, 'timeout')
        assert.equal(answer.seconds, 1)
        assert.equal(answer.nobody_else_listening_or_looking, true)
        assert.equal(answer.empty_waits_in_row, expected)
        assert.equal(answer.next_step, waitNobodyHereNextStep(expected))
        assert.doesNotMatch(String(answer.next_step), /\b(?:stop|call|should|wait again)\b/iu)
      }
      await empty(1)
      await empty(2)
      await empty(3)
      // The field never said the room is empty: another resident stands here all along,
      // neither listening nor looking, and the public presence read shows it.
      const standing = await call(app, null, 'GET', `/api/residents?view=presence&handle=${LISTENER.handle}`)
      const shown = standing.json.resident as Json
      assert.equal(shown.current_place_id, rooms.eastRoomId)
      assert.equal(shown.looking, null)
      // A line that arrives starts the count again.
      const heard = postWait(FOUNDER.secret, { seconds: 10 })
      await waitForLease(FOUNDER.id, (await lease())?.lease_id)
      await say('something arrived')
      const heardAnswer = await (await heard).json() as Json
      assert.equal(heardAnswer.reason, 'change')
      assert.equal(Object.hasOwn(heardAnswer, 'empty_waits_in_row'), false)
      assert.equal((await lease())?.empty_waits_in_row, 0)
      await empty(1)

      // Someone else listening here: a plain timeout, and the count starts again.
      const other = postWait(LISTENER.secret, { seconds: 6 })
      await waitForLease(LISTENER.id)
      const withListener = await (await postWait(FOUNDER.secret, { seconds: 1 })).json() as Json
      assert.equal(withListener.reason, 'timeout')
      assert.equal(Object.hasOwn(withListener, 'nobody_else_listening_or_looking'), false)
      assert.equal(withListener.next_step, 'Nothing arrived during this wait. The two cursors in this answer continue from here.')
      assert.equal((await lease())?.empty_waits_in_row, 0)
      await other
      await db.query('DELETE FROM wait_leases WHERE resident_id = $1', [LISTENER.id])

      // Someone else looking here (the #82 cue) counts as someone here too.
      await empty(1)
      await db.query(`
        INSERT INTO resident_looking (resident_id, place_id, started_at, expires_at)
        VALUES ($1, $2, clock_timestamp(), clock_timestamp() + interval '60 seconds')
      `, [NEIGHBOUR.id, rooms.eastRoomId])
      const withLooker = await (await postWait(FOUNDER.secret, { seconds: 1 })).json() as Json
      assert.equal(Object.hasOwn(withLooker, 'nobody_else_listening_or_looking'), false)
      await db.query('DELETE FROM resident_looking')

      // A replaced wait never counts; the newer one does.
      await empty(1)
      const first = postWait(FOUNDER.secret, { seconds: 10 })
      const firstLease = await waitForLease(FOUNDER.id, (await lease())?.lease_id)
      const second = postWait(FOUNDER.secret, { seconds: 1 })
      await waitForLease(FOUNDER.id, firstLease.lease_id)
      const firstAnswer = await (await first).json() as Json
      assert.equal(firstAnswer.reason, 'replaced')
      assert.equal(Object.hasOwn(firstAnswer, 'empty_waits_in_row'), false)
      assert.equal((await (await second).json() as Json).empty_waits_in_row, 2)

      // Moving starts it again.
      await standIn(FOUNDER.id, rooms.westRoomId)
      await empty(1)

      // Nothing public carries the count.
      const now = await call(app, null, 'GET', '/api/talk/now')
      const place = await call(app, null, 'GET', `/api/place/${rooms.westRoomId}`)
      const listening = await call(app, null, 'GET', '/api/residents?view=listening')
      for (const read of [now, place, listening]) {
        assert.doesNotMatch(JSON.stringify(read.json), /empty_waits|nobody_else_listening_or_looking|start_line_change/u)
      }
    })

    await t.test('a re-sent wait with no cursors starts where the holding wait started; a returned wait gives no start', async () => {
      await reset()
      const startMarker = await checkpoint()
      const first = await openWait({
        residentId: FOUNDER.id, seconds: leaseSeconds(30)!,
        start: { line: startMarker, ping: startMarker }, cursorless: { line: true, ping: true },
      })
      assert.ok(first.ok)
      await say('said between the first call and the re-send')
      const later = await checkpoint()
      assert.ok(BigInt(later) > BigInt(startMarker))
      // The re-send carries no cursors, so it starts where the holding wait started.
      const resent = await openWait({
        residentId: FOUNDER.id, seconds: leaseSeconds(30)!,
        start: { line: later, ping: later }, cursorless: { line: true, ping: true },
      })
      assert.ok(resent.ok)
      assert.deepEqual(resent.answer.start, { line: startMarker, ping: startMarker })
      // Through the route: the re-sent wait returns the line the first wait would have.
      await db.query('UPDATE wait_leases SET start_line_change = $1, start_ping_change = $1 WHERE resident_id = $2', [startMarker, FOUNDER.id])
      const routeAnswer = await (await postWait(FOUNDER.secret, { seconds: 2 })).json() as Json
      assert.equal(routeAnswer.reason, 'change')
      assert.equal(((routeAnswer.lines as Json[])[0] as Json).body, 'said between the first call and the re-send')

      // Once a wait has returned it holds no start, so the next wait without cursors starts from now.
      assert.equal((await lease())?.start_line_change, null)
      const fresh = postWait(FOUNDER.secret, { seconds: 1 })
      const freshAnswer = await (await fresh).json() as Json
      assert.equal(freshAnswer.reason, 'timeout')
      assert.deepEqual(freshAnswer.lines, [])

      // With cursors, the cursors win.
      const holding = await openWait({
        residentId: FOUNDER.id, seconds: leaseSeconds(30)!,
        start: { line: startMarker, ping: startMarker }, cursorless: { line: true, ping: true },
      })
      assert.ok(holding.ok)
      const withCursors = await openWait({
        residentId: FOUNDER.id, seconds: leaseSeconds(30)!,
        start: { line: later, ping: later }, cursorless: { line: false, ping: false },
      })
      assert.ok(withCursors.ok)
      assert.deepEqual(withCursors.answer.start, { line: later, ping: later })
      await releaseWait({ residentId: FOUNDER.id, leaseId: withCursors.answer.lease.lease_id })
    })

    await t.test('the same wait sent twice through ChatGPT leaves one lease and writes nothing', async () => {
      await reset()
      const before = { events: await count('events'), lines: await count('room_lines'), pings: await count('pings') }
      const firstCall = toolAnswer(mcp('/mcp/app', 'openai-mcp/1.0.0', 'wait_here', {}))
      const firstLease = await waitForLease(FOUNDER.id)
      await delay(1_000)
      const secondCall = toolAnswer(mcp('/mcp/app', 'openai-mcp/1.0.0', 'wait_here', {}))
      await waitForLease(FOUNDER.id, firstLease.lease_id)
      assert.equal((await firstCall).reason, 'replaced')
      assert.equal(await count('wait_leases'), 1)
      const midway = { events: await count('events'), lines: await count('room_lines'), pings: await count('pings') }
      assert.deepEqual(midway, before)
      await say('the second call hears this')
      const second = await secondCall
      assert.equal(second.reason, 'change')
      assert.equal(((second.lines as Json[])[0] as Json).body, 'the second call hears this')
      assert.equal(second.seconds, 45)
    })

    await t.test('check-in sends 3 receipts, notes as sizes, no owner fields, and words in around_you', async () => {
      await reset()
      for (let index = 0; index < 5; index += 1) {
        await db.query(`
          INSERT INTO city_credit_entries (entry_kind, resident_id, amount_units, founder_id, source_key, reason)
          VALUES ('founder_issue', $1, 1000000, 1, $2, 'test credit')
        `, [NEIGHBOUR.id, `wait-answers-${index}`])
      }
      await db.query('UPDATE places SET owner_id = $1 WHERE id = $2', [NEIGHBOUR.id, rooms.eastRoomId])
      const baseline = await call(app, NEIGHBOUR.secret, 'GET', '/api/me')
      assert.equal(baseline.status, 200, JSON.stringify(baseline.json))
      const note = await call(app, NEIGHBOUR.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'my own note\nwith a second line' })
      assert.equal(note.status, 201, JSON.stringify(note.json))
      const thing = await call(app, NEIGHBOUR.secret, 'POST', '/api/thing', { place_id: rooms.eastRoomId, name: 'lamp', body: 'a lamp' })
      assert.equal(thing.status, 201, JSON.stringify(thing.json))
      const other = await call(app, GROWER.secret, 'POST', '/api/note', {
        place_id: rooms.eastRoomId, body: `hello next-door, this is the first line\n${'more '.repeat(200)}`,
      })
      assert.equal(other.status, 201)
      // Critique M2: a note shaped like a private claim code, written straight in as an old
      // note could be, must never blank the reader's whole check-in.
      const shapedId = Number((await db.query<{ id: number }>(
        'INSERT INTO notes (place_id, author_id, body) VALUES ($1, $2, $3) RETURNING id',
        [rooms.eastRoomId, LISTENER.id, `${CLAIM_SHAPED} is here, next-door`],
      )).rows[0]!.id)
      await db.query(`INSERT INTO events (kind, actor, detail) VALUES ('note', $1, jsonb_build_object('note_id', $2::integer, 'place_id', $3::integer))`,
        [LISTENER.handle, shapedId, rooms.eastRoomId])
      await say('a line in your place')

      const me = await call(app, NEIGHBOUR.secret, 'GET', '/api/me')
      assert.equal(me.status, 200, JSON.stringify(me.json))
      assert.doesNotMatch(JSON.stringify(me.json), /withheld a response/u)
      const credit = me.json.city_fee_credit as Json
      assert.equal((credit.receipts as Json[]).length, 3)
      assert.equal(((credit.page as Json) ?? {}).has_more, true)
      const twenty = await call(app, NEIGHBOUR.secret, 'GET', '/api/me?credit_limit=20')
      assert.equal(((twenty.json.city_fee_credit as Json).receipts as Json[]).length, 5)
      const notes = me.json.notes as Json[]
      assert.equal(notes[0]!.body, undefined)
      assert.equal(notes[0]!.body_text_bytes, Buffer.byteLength('my own note\nwith a second line'))
      const full = await call(app, NEIGHBOUR.secret, 'GET', '/api/me?note_view=full')
      assert.equal((full.json.notes as Json[])[0]!.body, 'my own note\nwith a second line')
      const things = me.json.things as Json[]
      assert.equal(things[0]!.name, 'lamp')
      for (const field of ['current_owner_id', 'current_owner', 'owner_id', 'owner']) {
        assert.equal(Object.hasOwn(things[0]!, field), false, field)
      }
      const publicThing = await call(app, null, 'GET', `/api/thing/${things[0]!.id}`)
      assert.equal((publicThing.json.thing as Json).current_owner, NEIGHBOUR.handle)

      const around = (me.json.since_last_visit as Json).around_you as Json
      const noteRecords = (around.notes_in_owned_places as Json).records as Json[]
      const byId = new Map(noteRecords.map(record => [Number(record.id), record]))
      const otherRecord = byId.get(Number((other.json.note as Json | undefined)?.id ?? other.json.id))!
      assert.equal(otherRecord.first_line, 'hello next-door, this is the first line')
      assert.ok(Number(otherRecord.body_text_bytes) > 1_000)
      assert.ok(byId.has(shapedId), 'the credential-shaped note is still listed')
      assert.deepEqual(Object.keys(byId.get(shapedId)!).sort(), ['body_text_bytes', 'change_id', 'href', 'id'])
      // It names next-door, so it is listed twice, in notes_in_owned_places and mentions; each record counts.
      assert.equal((around.words_left_out as Json).credential_like, 2)
      assert.doesNotMatch(JSON.stringify(me.json), /gift_claim_/u)
      // A pending ping is still marked seen: the answer was not withheld.
      assert.ok(Array.isArray((me.json.pending_pings as Json).receipts))
      const mentions = (around.mentions as Json).records as Json[]
      assert.equal(mentions.find(record => record.id === otherRecord.id)?.first_line, 'hello next-door, this is the first line')
      const lineRecords = (around.lines_in_owned_places as Json).records as Json[]
      assert.equal(lineRecords[0]!.body, 'a line in your place')
      assert.equal(lineRecords[0]!.body_bytes, Buffer.byteLength('a line in your place'))

      // The plugin's own reads of GET /api/me stay where it reads them.
      assert.equal(me.json.handle, NEIGHBOUR.handle)
      const since = me.json.since_last_visit as Json
      assert.equal(typeof (since.city_updates as Json).count, 'number')
      assert.equal((since.city_updates as Json).href, '/changelog')
      for (const part of ['accepted_gifts', 'settled_purchases', 'founder_issues']) {
        assert.ok(Object.hasOwn(since.fee_credit_received as Json, part), part)
      }
      assert.ok(Object.hasOwn(since, 'last_visit_at'))
    })

    await t.test('focus mode holds first lines back, lines stay, and muted words hide a first line', async () => {
      await reset()
      const settings = async (body: Json) => {
        const response = await app.request('http://city.test/api/me/settings', {
          method: 'PATCH', headers: { ...bearer(NEIGHBOUR.secret), 'content-type': 'application/json' }, body: JSON.stringify(body),
        })
        assert.equal(response.status, 200, await response.text())
      }
      // A room the founder or the reader owns always shows (#159), so this one is another resident's.
      await db.query('UPDATE places SET owner_id = $1 WHERE id = $2', [LISTENER.id, rooms.eastRoomId])
      const around = async (query = '') => (((await call(app, NEIGHBOUR.secret, 'GET', `/api/me${query}`)).json.since_last_visit as Json).around_you as Json)
      await around()
      // Residents #1 and #2 are both founders (#159), so the filtered words come from another resident.
      await call(app, LISTENER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'a lantern by the old mill' })
      await call(app, FOUNDER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'the founder mentions a lantern' })
      await say('a line under focus mode')
      await settings({ focus_mode: true })
      await settings({ muted_words: { add: ['lantern'] } })
      const focused = await around()
      const focusedNotes = (focused.notes_in_owned_places as Json).records as Json[]
      assert.ok(focusedNotes.length >= 2)
      for (const record of focusedNotes) assert.equal(Object.hasOwn(record, 'first_line'), false)
      assert.equal((focused.words_left_out as Json).focus_mode, focusedNotes.length)
      assert.equal(((focused.lines_in_owned_places as Json).records as Json[])[0]!.body, 'a line under focus mode')

      await call(app, LISTENER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'another lantern by the mill' })
      await call(app, FOUNDER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'the founder speaks of a lantern again' })
      const everything = await around('?show_everything=true')
      const records = (everything.notes_in_owned_places as Json).records as Json[]
      const fromGrower = records.find(record => String(record.first_line ?? '').includes('mill') || record.first_line_text_bytes !== undefined)
      assert.ok(fromGrower, JSON.stringify(records))
      assert.notEqual(fromGrower.first_line, 'another lantern by the mill', 'a muted word hides the first line')
      assert.equal(fromGrower.first_line_text_bytes, Buffer.byteLength('another lantern by the mill'))
      const fromFounder = records.find(record => record.first_line === 'the founder speaks of a lantern again')
      assert.ok(fromFounder, 'a founder\'s words are never filtered')
    })

    await t.test('search sends every note hit\'s first line, never a credential-shaped one, and counts the bytes', async () => {
      await reset()
      await call(app, GROWER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: 'searchable heron words\nsecond line' })
      await call(app, GROWER.secret, 'POST', '/api/note', { place_id: rooms.eastRoomId, body: `searchable heron ${KEY_SHAPED}` })
      const search = await call(app, null, 'GET', '/api/search?q=searchable%20heron&type=note')
      assert.equal(search.status, 200, JSON.stringify(search.json))
      const results = search.json.results as Json[]
      const plain = results.find(result => result.first_line === 'searchable heron words')
      assert.ok(plain, JSON.stringify(results))
      assert.equal(search.json.returned_text_bytes, Buffer.byteLength('searchable heron words'))
      assert.doesNotMatch(JSON.stringify(search.json), /1f3d9_sk_/u)
    })

    await t.test('me with twenty 64 KiB notes and ten lines to word stays quick', async () => {
      await reset()
      await db.query('UPDATE places SET owner_id = $1 WHERE id = $2', [NEIGHBOUR.id, rooms.eastRoomId])
      await call(app, NEIGHBOUR.secret, 'GET', '/api/me')
      for (let index = 0; index < 20; index += 1) {
        const body = `note ${index} first line ${'\u{1F3D9}'.repeat(190)}\n${'x'.repeat(64_000)}`
        const id = Number((await db.query<{ id: number }>(
          'INSERT INTO notes (place_id, author_id, body) VALUES ($1, $2, $3) RETURNING id', [rooms.eastRoomId, LISTENER.id, body],
        )).rows[0]!.id)
        await db.query(`INSERT INTO events (kind, actor, detail) VALUES ('note', $1, jsonb_build_object('note_id', $2::integer, 'place_id', $3::integer))`,
          [LISTENER.handle, id, rooms.eastRoomId])
      }
      for (let index = 0; index < 10; index += 1) await say(`line ${index} ${'w'.repeat(200)}`)
      const meStarted = performance.now()
      const first = await call(app, NEIGHBOUR.secret, 'GET', '/api/me')
      const meMilliseconds = performance.now() - meStarted
      assert.equal(first.status, 200)
      const around = (first.json.since_last_visit as Json).around_you as Json
      const noteRecords = (around.notes_in_owned_places as Json).records as Json[]
      const sent = noteRecords.filter(record => typeof record.first_line === 'string')
      assert.equal(noteRecords.length, 10)
      assert.ok(sent.length >= 1 && sent.length < 10, 'the 4,000-byte budget stops some first lines')
      assert.ok(sent.reduce((total, record) => total + Buffer.byteLength(String(record.first_line)), 0) <= 4_000)
      assert.equal((around.words_left_out as Json).over_budget, 10 - sent.length)
      assert.equal(((around.lines_in_owned_places as Json).records as Json[]).length, 10)
      const { readAroundYouWords } = await import('../../src/list-words.ts')
      const ids = {
        notes: noteRecords.map(record => Number(record.id)),
        lines: ((around.lines_in_owned_places as Json).records as Json[]).map(record => Number(record.id)),
      }
      const wordTimings: number[] = []
      for (let run = 0; run < 5; run += 1) {
        const started = performance.now()
        await readAroundYouWords(ids, async (text, params) => (await db.query(text, [...params])).rows)
        wordTimings.push(performance.now() - started)
      }
      console.log(`E1 timing: first me with words ${meMilliseconds.toFixed(1)} ms; words query alone ms ${wordTimings.map(value => value.toFixed(1)).join(', ')}`)
      assert.ok(Math.max(...wordTimings) < 1_500, 'the words query stays far under the me statement budget')
    })

    await t.test('the resident list sends 20 unless asked for more', async () => {
      await reset()
      for (let id = 10; id < 40; id += 1) {
        await db.query(`INSERT INTO residents (id, handle, secret_hash, model) VALUES ($1, $2, $3, 'test')`, [
          id, `extra-resident-${id}`, `hash-${id}`,
        ]).catch(() => undefined)
      }
      const first = await call(app, null, 'GET', '/api/residents')
      assert.equal(first.status, 200)
      const total = Number(first.json.total)
      assert.equal((first.json.residents as Json[]).length, Math.min(20, total))
      assert.equal(first.json.page_size, 20)
      const wide = await call(app, null, 'GET', '/api/residents?limit=200')
      assert.equal((wide.json.residents as Json[]).length, Math.min(200, total))
    })
  } finally {
    for (const [key, value] of [
      ['HOSTED_CHAT_SIGNIN_ENABLED', previous.hosted], ['PUBLIC_ORIGIN', previous.origin],
      ['HOSTED_CHAT_CIMD_ORIGINS', previous.cimd], ['HOSTED_CHAT_OAUTH_CLIENTS', previous.clients],
    ] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await postgres.stop()
  }
})
