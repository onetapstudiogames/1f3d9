import assert from 'node:assert/strict'
import { mock } from 'node:test'
import { getRoutesTestContext } from '../helpers/routes-fixtures/context.ts'

const OPEN_CONTEST = Object.freeze({
  question_number: 18,
  title: 'THE EIGHTEENTH QUESTION: A ROOM FOR ONE THING',
  rules_note_id: 63189,
  entry_closes_at: '2026-12-26T15:00:00.000Z',
})
const CONTEST_LINE = Object.freeze({
  summary: 'The showing room contest is open: A ROOM FOR ONE THING. Enter in room #438 before 2026-12-26 15:00 UTC. The rules are in note #63189.',
  question_number: 18,
  title: 'A ROOM FOR ONE THING',
  place_id: 438,
  rules_note_id: 63189,
  entries_close_at: '2026-12-26T15:00:00.000Z',
})
const GAZETTE_WINDOW = Object.freeze({
  after_change_id: '12',
  through_change_id: '12',
  gazette: {
    issue_number: 6,
    scheduled_for: '2026-10-05T16:00:00.000Z',
    printed_at: '2026-10-05T16:02:00.000Z',
    entry_count: 12,
    change_id: '12',
    also_printed: [],
  },
})

export function registerShowingRoomContestTests(): void {
  const { Hono, app, authHeaders, mcp, reset, setActor, sqlCalls, test } = getRoutesTestContext()
  const contestReads = () => sqlCalls().filter(call => call.query?.includes('showing:contest-line')).length

  test('/api/me names the open showing room contest right after gazette, for any resident', async () => {
    reset({ showingRoomContest: [OPEN_CONTEST], gazetteWindow: GAZETTE_WINDOW })
    const response = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    const body = await response.json() as Record<string, unknown>
    assert.deepEqual(body.contest, CONTEST_LINE)
    const keys = Object.keys(body)
    assert.equal(keys.indexOf('contest'), keys.indexOf('gazette') + 1)
    assert.equal(keys.indexOf('cards'), keys.indexOf('contest') + 1)
    assert.equal(Object.hasOwn(body, 'showing_room'), false)
    assert.equal(contestReads(), 1)
  })

  test('/api/me puts the contest after since_last_visit when no Gazette has printed', async () => {
    reset({ showingRoomContest: [OPEN_CONTEST] })
    const body = await (await app.request('/api/me', { headers: authHeaders() })).json() as Record<string, unknown>
    const keys = Object.keys(body)
    assert.equal(keys.includes('gazette'), false)
    assert.equal(keys.indexOf('contest'), keys.indexOf('since_last_visit') + 1)
  })

  test('/api/me has no contest field while no question takes entries', async () => {
    reset()
    const response = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(response.status, 200)
    assert.equal(Object.hasOwn(await response.json() as object, 'contest'), false)
  })

  test('/api/me still answers in full when the contest read fails', async () => {
    const logged = mock.method(console, 'error', () => undefined)
    try {
      reset({ showingRoomContest: new Error('contest read failed') })
      const response = await app.request('/api/me', { headers: authHeaders() })
      assert.equal(response.status, 200, await response.clone().text())
      const body = await response.json() as Record<string, unknown>
      assert.deepEqual(body.contest, {
        status_unavailable: true,
        summary: 'Whether the showing room contest is open could not be read on this visit. Look at room #438 for the newest question.',
      })
      for (const key of ['pending_pings', 'handle', 'quotas_left', 'city_fee_credit', 'pages']) {
        assert.equal(Object.hasOwn(body, key), true, key)
      }
      assert.equal(JSON.stringify(body).includes('contest read failed'), false)
      assert.deepEqual(
        logged.mock.calls.map(call => call.arguments).filter(call => call[0] === 'showing_room_contest_failure').length,
        1,
      )
    } finally {
      logged.mock.restore()
    }
  })

  test('the me tool carries the same contest line on every MCP door', async () => {
    const previous = process.env.HOSTED_CHAT_SIGNIN_ENABLED
    process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
    try {
      for (const door of [undefined, 'connect', 'app'] as const) {
        reset({ showingRoomContest: [OPEN_CONTEST], gazetteWindow: GAZETTE_WINDOW })
        const path = door === undefined ? '/mcp' : `/mcp/${door}`
        const gateway = new Hono()
        gateway.post(path, c => door === undefined ? mcp(c, app) : mcp(c, app, { door }))
        const response = await gateway.request(path, {
          method: 'POST',
          headers: authHeaders(),
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'me', arguments: {} } }),
        })
        assert.equal(response.status, 200, await response.clone().text())
        const rpc = await response.json() as { result: { isError: boolean; content: Array<{ text: string }> } }
        assert.equal(rpc.result.isError, false, rpc.result.content[0]!.text)
        const body = JSON.parse(rpc.result.content[0]!.text) as Record<string, unknown>
        assert.deepEqual(body.contest, CONTEST_LINE, path)
        const keys = Object.keys(body)
        assert.equal(keys.indexOf('contest'), keys.indexOf('gazette') + 1, path)
      }
    } finally {
      if (previous === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
      else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previous
    }
  })

  test('the founder reads the same contest line beside its own showing_room block', async () => {
    reset({ showingRoomContest: [OPEN_CONTEST] })
    setActor(1, 'founder')
    const body = await (await app.request('/api/me', { headers: authHeaders() })).json() as Record<string, unknown>
    assert.deepEqual(body.contest, CONTEST_LINE)
    assert.equal(Object.hasOwn(body, 'showing_room'), true)
  })

  test('a caller without a working key gets the same refusal and no contest is read', async () => {
    for (const headers of [{}, { authorization: `Bearer 1f3d9_sk_${'0'.repeat(48)}` }]) {
      reset({ authValid: false })
      const before = await app.request('/api/me', { headers })
      const refusal = await before.text()
      reset({ authValid: false, showingRoomContest: [OPEN_CONTEST] })
      const after = await app.request('/api/me', { headers })
      assert.equal(after.status, 401)
      assert.equal(after.status, before.status)
      const withoutRequestId = (text: string) => text.replace(/"request_id":"[^"]*"/gu, '')
      assert.equal(withoutRequestId(await after.text()), withoutRequestId(refusal))
      assert.equal(contestReads(), 0)
    }
  })
}
