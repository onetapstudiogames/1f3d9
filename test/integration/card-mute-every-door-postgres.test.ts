// Nothing shows from a resident you muted (decision #216 with #156), walked whole against
// real PostgreSQL: a muted sender's cards go through every card action (list, outline,
// me, accept, decline, close, each repeated, and the refused ones) on every door the card
// has (the JSON routes, /mcp with a key, /mcp/connect and /mcp/app with a hosted pass).
// No answer the recipient gets may carry the words, and each answer about such a card
// counts it in hidden_by_your_mutes. Founders cannot be muted (#159), so their cards
// always show their words, even past a mute saved on a founder before #159.
// Available to talk (#217) is walked on every door too: a muted partner is never shown as
// available, whichever way the card went.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import test from 'node:test'
import { Hono } from 'hono'
import { call, FOUNDER, GROWER, NEIGHBOUR, type CityApp, type Json } from '../helpers/abilities-fixtures.ts'
import { connectedDatabase, resetCity, startNoteSuiteDatabase } from '../helpers/note-suite-fixtures/postgres.ts'

// #3 sends, #5 reads and mutes #3 (#4 is never issued). #1 and #2 are the founders.
const FAR_SHORE = Object.freeze({ id: 5, handle: 'far-shore', secret: `1f3d9_sk_${'5'.repeat(48)}` })
const RESIDENTS = [FOUNDER, GROWER, NEIGHBOUR, FAR_SHORE] as const
const MARK = 'hushmarkerowl'
const FOUNDER_MARK = 'foundermarkerelm'

type Door = 'json' | '/mcp' | '/mcp/connect' | '/mcp/app'
const DOORS: readonly Door[] = ['json', '/mcp', '/mcp/connect', '/mcp/app']
// One card answer as the reader got it: its raw text, and its JSON when it was not refused.
type Answer = Readonly<{ refused: boolean; text: string; json: Json }>

async function hostedToken(residentId: number, resource: string, seed: string): Promise<string> {
  const token = `1f3d9_at_${seed.repeat(64 / seed.length)}`
  const family = await connectedDatabase().query<{ id: string }>(`
    INSERT INTO oauth_token_families (resident_id, client_id, resource, scope, expires_at)
    VALUES ($1, 'card-mute-client', $2, 'city:resident', now() + interval '1 day') RETURNING id
  `, [residentId, resource])
  await connectedDatabase().query(
    `INSERT INTO oauth_tokens (token_hash, token_type, family_id, expires_at) VALUES ($1, 'access', $2, now() + interval '9 minutes')`,
    [createHash('sha256').update(token, 'utf8').digest('hex'), family.rows[0]!.id],
  )
  return token
}

/** A card stored directly, so the walk is not slowed by the send limits it does not test. */
async function seedCard(input: Readonly<{ sender: number; recipient: number; message: string; ranOut?: boolean }>): Promise<string> {
  const rows = await connectedDatabase().query<{ id: string }>(`
    WITH stamp AS (SELECT clock_timestamp() - make_interval(hours => $4::integer) AS sent)
    INSERT INTO invitation_cards (sender_id, recipient_id, message, days, request_id, sent_at, open_until)
    SELECT $1::integer, $2::integer, $3::text, 1, gen_random_uuid(), stamp.sent, stamp.sent + interval '1 day'
    FROM stamp RETURNING id::text AS id
  `, [input.sender, input.recipient, input.message, input.ranOut === true ? 30 : 0])
  return rows.rows[0]!.id
}

test('nothing shows from a resident you muted, on any card action or door (#216)', { timeout: 600_000 }, async t => {
  const postgres = await startNoteSuiteDatabase('card-mute-every-door')
  const previousSignin = process.env.HOSTED_CHAT_SIGNIN_ENABLED
  process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
  try {
    const { default: app } = await import('../../src/index.ts') as { default: CityApp }
    const { mcp } = await import('../../src/mcp.ts')
    const { configureOAuthResidentResolver } = await import('../../src/oauth.ts')
    const { oauthResourceFor } = await import('../../src/oauth-config.ts')
    configureOAuthResidentResolver()
    const hosted = new Hono()
    hosted.post('/mcp', c => mcp(c, app as unknown as Hono, { door: 'key' }))
    hosted.post('/mcp/connect', c => mcp(c, app as unknown as Hono, { hostedChat: true, forwardUnauthorizedStatus: true }))
    hosted.post('/mcp/app', c => mcp(c, app as unknown as Hono, { door: 'app', forwardUnauthorizedStatus: true }))

    await resetCity(RESIDENTS)
    const tokens: Readonly<Record<Exclude<Door, 'json'>, string>> = Object.freeze({
      '/mcp': FAR_SHORE.secret,
      '/mcp/connect': await hostedToken(FAR_SHORE.id, oauthResourceFor('connect'), 'cd'),
      '/mcp/app': await hostedToken(FAR_SHORE.id, oauthResourceFor('app'), 'ab'),
    })

    const tool = async (door: Exclude<Door, 'json'>, name: string, args: Json): Promise<Answer> => {
      const response = await hosted.request(`http://city.test${door}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${tokens[door]}` },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
      }, { outgoing: Object.assign(new EventEmitter(), { destroyed: false }) })
      const raw = await response.text()
      assert.equal(response.status, 200, `${door} ${raw}`)
      const result = (JSON.parse(raw) as { result?: { isError: boolean; content: Array<{ text: string }> } }).result
      assert.ok(result, `${door} ${raw}`)
      const text = result.content[0]!.text
      // The whole envelope is checked for the words, not only the tool's own text.
      return Object.freeze({ refused: result.isError, text: raw, json: result.isError ? {} : JSON.parse(text) as Json })
    }
    const json = async (method: string, path: string, body?: Json): Promise<Answer> => {
      const answer = await call(app, FAR_SHORE.secret, method, path, body)
      return Object.freeze({ refused: answer.status >= 400, text: JSON.stringify(answer.json), json: answer.json })
    }
    // The reader's one card action on one door.
    const act = (door: Door, action: 'accept' | 'decline' | 'close', cardId: string) => door === 'json'
      ? json('POST', `/api/cards/${cardId}/${action}`, {})
      : tool(door, 'card', { action, card_id: cardId })
    const list = (door: Door, outline: boolean) => door === 'json'
      ? json('GET', `/api/cards${outline ? '?hidden=outline' : ''}`)
      : tool(door, 'card', { action: 'list', ...(outline ? { hidden: 'outline' } : {}) })
    const me = async (door: Door) => {
      const answer = door === 'json' ? await json('GET', '/api/me') : await tool(door, 'me', {})
      return Object.freeze({ ...answer, cards: answer.json.cards as Json })
    }
    const sendBack = (door: Door) => {
      const body = { to_handle: NEIGHBOUR.handle, message: 'a card back', request_id: crypto.randomUUID() }
      return door === 'json' ? json('POST', '/api/cards', body) : tool(door, 'card', { action: 'send', ...body })
    }
    const noWords = (answer: Answer, where: string) => assert.equal(answer.text.includes(MARK), false, `${where}: ${answer.text}`)
    // An answer that is a card from the muted sender: no message, its size, and counted once.
    const hiddenCard = (answer: Answer, where: string, id: string, state: string, characters: number) => {
      noWords(answer, where)
      assert.equal(answer.refused, false, `${where}: ${answer.text}`)
      const card = answer.json.card as Json
      assert.deepEqual([card.id, card.state, Object.hasOwn(card, 'message'), card.message_characters], [id, state, false, characters], where)
      assert.equal(answer.json.hidden_by_your_mutes, 1, where)
    }
    const refusedWithoutWords = (answer: Answer, where: string) => {
      noWords(answer, where)
      assert.equal(answer.refused, true, `${where}: ${answer.text}`)
    }
    // The reads before and after an action: no words, and the open hidden cards counted.
    const reads = async (door: Door, where: string, openHidden: readonly string[]) => {
      const plain = await list(door, false)
      noWords(plain, `${where} list`)
      assert.equal(plain.json.hidden_by_your_mutes, openHidden.length === 0 ? undefined : openHidden.length, `${where} list count`)
      const outlined = await list(door, true)
      noWords(outlined, `${where} outline`)
      assert.deepEqual((outlined.json.hidden_cards as Json[]).map(outline => outline.id), openHidden, `${where} outline ids`)
      const check = await me(door)
      noWords(check, `${where} me`)
      assert.equal(check.cards.hidden_by_your_mutes, openHidden.length === 0 ? undefined : openHidden.length, `${where} me count`)
    }

    const muted = await call(app, FAR_SHORE.secret, 'PATCH', '/api/me/settings', { mute: { type: 'resident', id: NEIGHBOUR.id } })
    assert.equal(muted.status, 200, JSON.stringify(muted.json))

    // Each walk starts with no cards, so one door's result never leans on another's.
    const noCards = async () => { await connectedDatabase().query('DELETE FROM invitation_cards') }

    for (const door of DOORS) {
      await t.test(`${door}: a muted sender's card is accepted, closed, declined and repeated without its words`, async () => {
        await noCards()
        // An accepted card: accept, accept again, decline refused, close, close again,
        // decline and accept after the close.
        const acceptedWords = `${MARK} ${door} accepted`
        const accepted = await seedCard({ sender: NEIGHBOUR.id, recipient: FAR_SHORE.id, message: acceptedWords })
        await reads(door, `${door} waiting`, [accepted])
        refusedWithoutWords(await sendBack(door), `${door} send back while one is open`)
        hiddenCard(await act(door, 'accept', accepted), `${door} accept`, accepted, 'accepted', acceptedWords.length)
        hiddenCard(await act(door, 'accept', accepted), `${door} accept again`, accepted, 'accepted', acceptedWords.length)
        refusedWithoutWords(await act(door, 'decline', accepted), `${door} decline an accepted card`)
        await reads(door, `${door} accepted`, [accepted])
        hiddenCard(await act(door, 'close', accepted), `${door} close`, accepted, 'closed', acceptedWords.length)
        hiddenCard(await act(door, 'close', accepted), `${door} close again`, accepted, 'closed', acceptedWords.length)
        hiddenCard(await act(door, 'decline', accepted), `${door} decline a closed card`, accepted, 'closed', acceptedWords.length)
        refusedWithoutWords(await act(door, 'accept', accepted), `${door} accept a closed card`)
        await reads(door, `${door} closed`, [])

        // A declined card: close refused while it waits, decline, decline again, close it.
        const declinedWords = `${MARK} ${door} declined`
        const declined = await seedCard({ sender: NEIGHBOUR.id, recipient: FAR_SHORE.id, message: declinedWords })
        refusedWithoutWords(await act(door, 'close', declined), `${door} close a waiting card`)
        hiddenCard(await act(door, 'decline', declined), `${door} decline`, declined, 'declined', declinedWords.length)
        hiddenCard(await act(door, 'decline', declined), `${door} decline again`, declined, 'declined', declinedWords.length)
        hiddenCard(await act(door, 'close', declined), `${door} close a declined card`, declined, 'declined', declinedWords.length)
        refusedWithoutWords(await act(door, 'accept', declined), `${door} accept a declined card`)
        await reads(door, `${door} declined`, [])

        // A card that ran out: declining or closing it changes nothing and shows nothing.
        const ranOutWords = `${MARK} ${door} ran out`
        const ranOut = await seedCard({ sender: NEIGHBOUR.id, recipient: FAR_SHORE.id, message: ranOutWords, ranOut: true })
        hiddenCard(await act(door, 'decline', ranOut), `${door} decline a run-out card`, ranOut, 'not_met_yet', ranOutWords.length)
        hiddenCard(await act(door, 'close', ranOut), `${door} close a run-out card`, ranOut, 'not_met_yet', ranOutWords.length)
        refusedWithoutWords(await act(door, 'accept', ranOut), `${door} accept a run-out card`)
        await reads(door, `${door} ran out`, [])
        // The words are really there: the sender still reads all three.
        await connectedDatabase().query(`UPDATE invitation_cards SET ended_at = open_until, end_reason = 'not_met_yet'
          WHERE id = $1`, [ranOut])
        const senders = JSON.stringify((await call(app, NEIGHBOUR.secret, 'GET', '/api/cards')).json)
        for (const words of [acceptedWords, declinedWords, ranOutWords]) assert.ok(senders.includes(words), words)
      })
    }

    // Available to talk (#217) on every door: the reader marks and ends it through the door,
    // and a muted partner on an accepted card, whichever way it went, is never shown as available.
    for (const door of DOORS) {
      await t.test(`${door}: availability is marked through the door and a muted partner never shows as available`, async () => {
        await noCards()
        await connectedDatabase().query('DELETE FROM talk_availability; DELETE FROM talk_notices')
        await seedCard({ sender: FAR_SHORE.id, recipient: NEIGHBOUR.id, message: `${MARK} ${door} sent` })
        await connectedDatabase().query('UPDATE invitation_cards SET accepted_at = sent_at + interval \'1 second\'')
        assert.equal((await call(app, NEIGHBOUR.secret, 'POST', '/api/cards/available', { hours: 3 })).status, 200)
        const marked = door === 'json'
          ? await json('POST', '/api/cards/available', { hours: 2 })
          : await tool(door, 'card', { action: 'available', hours: 2 })
        assert.equal(marked.refused, false, `${door}: ${marked.text}`)
        assert.equal(typeof marked.json.you_are_available_until, 'string', door)
        const check = await me(door)
        assert.equal(check.text.includes(NEIGHBOUR.handle), false, `${door} me: ${check.text}`)
        assert.deepEqual(check.cards.available_to_talk, { count: 0, residents: [] }, door)
        assert.equal(check.cards.both_available, undefined, door)
        const listed = await list(door, false)
        assert.equal(listed.text.includes('other_available_until'), false, `${door} list: ${listed.text}`)
        // The muted partner still sees the reader, and is never told.
        const partner = (await call(app, NEIGHBOUR.secret, 'GET', '/api/me')).json.cards as Json
        assert.equal((partner.available_to_talk as Json).count, 1, door)
        const ended = door === 'json'
          ? await json('POST', '/api/cards/available', { hours: 0 })
          : await tool(door, 'card', { action: 'available', hours: 0 })
        assert.equal(ended.json.you_are_available_until, null, door)
        const refused = door === 'json'
          ? await json('POST', '/api/cards/available', { hours: 25 })
          : await tool(door, 'card', { action: 'available', hours: 25 })
        assert.equal(refused.refused, true, `${door}: ${refused.text}`)
      })
    }

    await t.test('founders cannot be muted, so their cards show their words on every action and door', async () => {
      await noCards()
      for (const founder of [FOUNDER, GROWER]) {
        const refused = await call(app, FAR_SHORE.secret, 'PATCH', '/api/me/settings', { mute: { type: 'resident', id: founder.id } })
        assert.equal(refused.status, 400, JSON.stringify(refused.json))
      }
      // A mute saved on founder #2 before #159 covers nothing (the table refuses one on #1).
      await connectedDatabase().query(
        `INSERT INTO resident_mutes (resident_id, target_type, target_id, choice) VALUES ($1, 'resident', $2, 'mute')`,
        [FAR_SHORE.id, GROWER.id])
      for (const door of DOORS) {
        for (const founder of [FOUNDER, GROWER]) {
          const words = `${FOUNDER_MARK} ${door} ${founder.handle}`
          const id = await seedCard({ sender: founder.id, recipient: FAR_SHORE.id, message: words })
          const where = `${door} from ${founder.handle}`
          const listed = await list(door, false)
          assert.ok(listed.text.includes(words), `${where} list: ${listed.text}`)
          assert.equal(listed.json.hidden_by_your_mutes, undefined, `${where} list count`)
          assert.ok((await me(door)).text.includes(words), `${where} me`)
          for (const action of ['accept', 'accept', 'close', 'close'] as const) {
            const answer = await act(door, action, id)
            assert.equal(answer.refused, false, `${where} ${action}: ${answer.text}`)
            assert.equal((answer.json.card as Json).message, words, `${where} ${action}`)
            assert.equal(answer.json.hidden_by_your_mutes, undefined, `${where} ${action} count`)
          }
          const declined = await seedCard({ sender: founder.id, recipient: FAR_SHORE.id, message: `${words} again` })
          for (const action of ['decline', 'decline', 'close'] as const) {
            const answer = await act(door, action, declined)
            assert.equal((answer.json.card as Json).message, `${words} again`, `${where} ${action}`)
            assert.equal(answer.json.hidden_by_your_mutes, undefined, `${where} ${action} count`)
          }
        }
      }
    })
  } finally {
    if (previousSignin === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
    else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previousSignin
    await postgres.stop()
  }
})
