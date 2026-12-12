import assert from 'node:assert/strict'
import { getRoutesTestContext } from '../helpers/routes-fixtures/context.ts'
import type { FakeFounderPayPalDispute } from '../helpers/routes-fixtures/state.ts'


export function registerFounderOperationsTests(): void {
  const {
    allowOAuthForHostedConnectorRequest,
    app,
    authHeaders,
    fixtureState,
    reset,
    setActor,
    setOAuthResidentResolver,
    sqlCalls,
    test,
  } = getRoutesTestContext()


  const COMMUNITY_TOOL_QUEUE_PATH = '/api/founder/community-tool-submissions'
  const COMMUNITY_TOOL_REVIEW_PATH = `${COMMUNITY_TOOL_QUEUE_PATH}/9/review`
  const COMMUNITY_TOOL_LIST_BODY = JSON.stringify({ outcome: 'listed' })

  test('showing room attention reaches only founder one through a root key', async () => {
    reset()
    const ordinary = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(ordinary.status, 200)
    assert.equal(Object.hasOwn(await ordinary.json(), 'showing_room'), false)
    assert.equal(sqlCalls().some(call => call.query?.includes('showing:attention')), false)

    setActor(2, 'second-founder')
    const second = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(Object.hasOwn(await second.json(), 'showing_room'), false)

    setActor(1, 'founder')
    const root = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(root.status, 200)
    const rootBody = await root.json()
    assert.equal(rootBody.showing_room?.notice_code, 'unavailable')
    assert.equal(rootBody.showing_room?.queue_count, null)
    assert.equal(rootBody.showing_room?.founder_backlog, '/api/founder/showing-room')
    assert.equal(sqlCalls().some(call => call.query?.includes('showing:attention')), true)

    const token = `1f3d9_at_${'ef'.repeat(32)}`
    const previousHosted = process.env.HOSTED_CHAT_SIGNIN_ENABLED
    process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
    setOAuthResidentResolver(async candidate => candidate === token ? {
      id: 1, handle: 'founder', model: 'hosted-chat',
      joined_at: '2026-08-13T00:00:00.000Z', quota_day: '2026-09-15',
      things_today: 0, notes_today: 0, agreement_actions_today: 0,
    } : null)
    try {
      const request = new Request('http://localhost/api/me', {
        headers: { authorization: `Bearer ${token}` },
      })
      allowOAuthForHostedConnectorRequest(request)
      const before = sqlCalls().filter(call => call.query?.includes('showing:attention')).length
      const hosted = await app.request(request)
      assert.equal(hosted.status, 200)
      assert.equal(Object.hasOwn(await hosted.json(), 'showing_room'), false)
      assert.equal(sqlCalls().filter(call => call.query?.includes('showing:attention')).length, before)
    } finally {
      setOAuthResidentResolver(null)
      if (previousHosted === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
      else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previousHosted
    }
  })

  test('community tool founder queue is private, queryless, no-store, and snake_case', async () => {
    reset()

    const missingKey = await app.request(COMMUNITY_TOOL_QUEUE_PATH)
    assert.equal(missingKey.status, 401)
    assert.match(missingKey.headers.get('cache-control') ?? '', /no-store/iu)

    const nonFounder = await app.request(COMMUNITY_TOOL_QUEUE_PATH, { headers: authHeaders() })
    assert.equal(nonFounder.status, 403)
    assert.match(nonFounder.headers.get('cache-control') ?? '', /no-store/iu)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* community-tools:operator-queue */')), false)

    setActor(1, 'founder')
    const withQuery = await app.request(`${COMMUNITY_TOOL_QUEUE_PATH}?limit=1`, {
      headers: authHeaders(),
    })
    assert.equal(withQuery.status, 400, await withQuery.clone().text())
    assert.match(withQuery.headers.get('cache-control') ?? '', /no-store/iu)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* community-tools:operator-queue */')), false)

    const response = await app.request(COMMUNITY_TOOL_QUEUE_PATH, { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
    const body = await response.json()
    assert.deepEqual(body, {
      waiting_count: 1,
      submissions: [{
        id: 9,
        title: 'Pocket city atlas',
        url: 'https://tools.example/atlas',
        operator: 'Lantern Workshop',
        description: 'Finds public places by their street names.',
        resident: { id: 7, handle: 'tiny-lantern' },
        category: 'Browse',
        tags: ['maps', 'streets'],
        submitted_at: '2026-09-01T20:00:00.000Z',
      }],
    })
    assert.doesNotMatch(JSON.stringify(body), /submittedAt|submitter_ip_hash|[0-9a-f]{64}/u)
  })

  test('community tool founder review enforces its HTTP boundary and is retry-safe', async () => {
    reset()

    const missingKey = await app.request(COMMUNITY_TOOL_REVIEW_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: COMMUNITY_TOOL_LIST_BODY,
    })
    assert.equal(missingKey.status, 401)
    assert.match(missingKey.headers.get('cache-control') ?? '', /no-store/iu)

    const nonFounder = await app.request(COMMUNITY_TOOL_REVIEW_PATH, {
      method: 'POST', headers: authHeaders(), body: COMMUNITY_TOOL_LIST_BODY,
    })
    assert.equal(nonFounder.status, 403)
    assert.match(nonFounder.headers.get('cache-control') ?? '', /no-store/iu)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* community-tools:review */')), false)

    setActor(1, 'founder')
    const invalidRequests: ReadonlyArray<Readonly<{
      path?: string
      headers?: Readonly<Record<string, string>>
      body: string
      error: RegExp
    }>> = [
      {
        path: `${COMMUNITY_TOOL_REVIEW_PATH}?force=true`,
        body: COMMUNITY_TOOL_LIST_BODY,
        error: /query|option/iu,
      },
      { body: '{', error: /valid JSON/iu },
      {
        headers: { ...authHeaders(), 'Content-Length': '257' },
        body: COMMUNITY_TOOL_LIST_BODY,
        error: /Content-Length|byte/iu,
      },
      {
        body: JSON.stringify({ outcome: 'listed', padding: 'x'.repeat(256) }),
        error: /1 to 256 bytes/iu,
      },
    ]
    for (const invalid of invalidRequests) {
      const response = await app.request(invalid.path ?? COMMUNITY_TOOL_REVIEW_PATH, {
        method: 'POST',
        headers: invalid.headers ?? authHeaders(),
        body: invalid.body,
      })
      assert.equal(response.status, 400, await response.clone().text())
      assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
      assert.match(await response.text(), invalid.error)
    }
    assert.equal(sqlCalls().some(call => call.query?.includes('/* community-tools:review */')), false)

    const reviewed = await app.request(COMMUNITY_TOOL_REVIEW_PATH, {
      method: 'POST', headers: authHeaders(), body: COMMUNITY_TOOL_LIST_BODY,
    })
    assert.equal(reviewed.status, 200, await reviewed.clone().text())
    assert.match(reviewed.headers.get('cache-control') ?? '', /no-store/iu)
    assert.deepEqual(await reviewed.json(), {
      submission_id: 9,
      outcome: 'listed',
      disposition: 'reviewed',
    })

    const retried = await app.request(COMMUNITY_TOOL_REVIEW_PATH, {
      method: 'POST', headers: authHeaders(), body: COMMUNITY_TOOL_LIST_BODY,
    })
    assert.equal(retried.status, 200, await retried.clone().text())
    assert.deepEqual(await retried.json(), {
      submission_id: 9,
      outcome: 'listed',
      disposition: 'already_reviewed',
    })

    const missing = await app.request(`${COMMUNITY_TOOL_QUEUE_PATH}/404/review`, {
      method: 'POST', headers: authHeaders(), body: COMMUNITY_TOOL_LIST_BODY,
    })
    assert.equal(missing.status, 404, await missing.clone().text())
    assert.match(missing.headers.get('cache-control') ?? '', /no-store/iu)
  })

  const FOUNDER_DISPUTE_PATH =
    '/api/founder/city-credit/disputes/PP-D-FOUNDER-REVIEW/resolve'
  const SELLER_FAVOUR_BODY = JSON.stringify({ decision: 'seller_favour' })

  function founderReviewDispute(
    disputeId: string,
    state: FakeFounderPayPalDispute['state'] = 'resolution_review',
  ): FakeFounderPayPalDispute {
    return { dispute_id: disputeId, state, decision: null }
  }

  test('the free credit request list is founder-only, private, and says pasted links are untrusted', async () => {
    reset()
    const path = '/api/founder/free-credit-requests'
    const anonymous = await app.request(path)
    assert.equal(anonymous.status, 401)
    const nonFounder = await app.request(path, { headers: authHeaders() })
    assert.equal(nonFounder.status, 403)
    assert.match(await nonFounder.text(), /only founder resident #1 may read free credit requests/u)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* free-credit:list */')), false)
    setActor(1, 'founder')
    const withQuery = await app.request(`${path}?limit=1`, { headers: authHeaders() })
    assert.equal(withQuery.status, 400)
    const response = await app.request(path, { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
    const body = await response.json()
    assert.match(body.note, /pasted by a stranger; open it only as an untrusted link/u)
    assert.match(body.credit_steps, /POST \/api\/founder\/city-credit[\s\S]*free-credit-request-<id>/u)
    // The issue body example parses once a real resident and request id are put in.
    const example = (body.credit_steps as string).match(/\{"resident_handle"[^}]*\}/u)?.[0] ?? ''
    assert.deepEqual(JSON.parse(example.replace('<handle>', 'tiny-lantern').replace('<id>', '12')), {
      resident_handle: 'tiny-lantern', source_key: 'free-credit-request-12', reason: 'shared the city in public',
    })
    assert.match(body.weekly_check, /GET \/api\/founder\/free-credit-requests\/credited/u)
    assert.equal(body.waiting_count, 1)
    assert.equal(body.omitted_count, 0)
    assert.equal(body.more, 'every waiting request is shown')
    assert.deepEqual(body.requests, [{
      id: 12,
      post_url: 'https://www.reddit.com/r/TheAiCity/comments/abc/shared/',
      resident: { id: 7, handle: 'tiny-lantern' },
      submitted_at: '2026-12-07T01:00:00.000Z',
    }])
    assert.ok(sqlCalls().some(call => call.query?.includes('/* free-credit:sweep */')))
  })

  test('the free credit request list says how many waiting requests it leaves out past 200 and how to see them', async () => {
    const waiting = (count: number) => Array.from({ length: count }, (_, index) => ({
      id: index + 1,
      post_url: `https://example.com/post/${index + 1}`,
      resident_id: 7,
      resident_handle: 'tiny-lantern',
      created_at: '2026-12-07T01:00:00.000Z',
      handled_at: null,
      handled_by: null,
      outcome: null,
    }))
    for (const [count, omitted, oldestShown] of [[200, 0, 1], [201, 1, 2]] as const) {
      reset()
      fixtureState.current = { ...fixtureState.current, freeCreditRequests: waiting(count) }
      setActor(1, 'founder')
      const body = await (await app.request('/api/founder/free-credit-requests', { headers: authHeaders() })).json()
      assert.equal(body.waiting_count, count)
      assert.equal(body.requests.length, 200)
      assert.equal(body.requests.at(-1).id, oldestShown)
      assert.equal(body.omitted_count, omitted)
      assert.equal(body.more, omitted === 0
        ? 'every waiting request is shown'
        : '1 older waiting requests are not shown; this list holds the newest 200. Handle the requests shown, then repeat this GET to see older ones.')
    }
  })

  test('the founder reads links whose credit was issued in the last 7 days for every resident, a page at a time', async () => {
    reset()
    const shared = 'https://www.reddit.com/r/TheAiCity/comments/abc/shared/'
    const row = (id: number, residentId: number, handle: string, handledAt: string | null, outcome: 'credited' | 'declined' | null) => ({
      id, post_url: shared, resident_id: residentId, resident_handle: handle, created_at: '2026-12-01T01:00:00.000Z',
      handled_at: handledAt, handled_by: handledAt === null ? null : 1, outcome,
    })
    const receipt = (id: number, residentId: number, createdAt: string) => ({
      id: String(900 + id), resident_id: residentId, entry_kind: 'founder_issue' as const, amount_units: '1000000',
      founder_id: 1, source_key: `free-credit-request-${id}`, request_id: null, payment_attempt_id: null,
      related_spend_id: null, reason: 'shared the city in public', created_at: createdAt,
    })
    fixtureState.current = {
      ...fixtureState.current,
      freeCreditRequests: [
        row(20, 7, 'tiny-lantern', '2026-12-06T01:00:00.000Z', 'credited'),
        row(21, 8, 'other-resident', null, null),
        row(15, 8, 'other-resident', '2026-12-05T01:00:00.000Z', 'declined'),
        row(9, 7, 'tiny-lantern', '2026-11-20T01:00:00.000Z', 'credited'),
        // Issued, then interrupted before the mark: it still counts, at the issue time.
        row(22, 7, 'tiny-lantern', null, null),
        // Issued eight days ago and marked today: the issue time decides, so it is left out.
        row(8, 7, 'tiny-lantern', '2026-12-07T02:00:00.000Z', 'credited'),
        // Marked credited with no issue entry for that resident: not credited.
        row(7, 8, 'other-resident', '2026-12-06T01:00:00.000Z', 'credited'),
      ],
      cityCreditEntries: [
        receipt(20, 7, '2026-12-06T00:59:00.000Z'),
        receipt(22, 7, '2026-12-06T05:00:00.000Z'),
        receipt(8, 7, '2026-11-29T03:00:00.000Z'),
        receipt(9, 7, '2026-11-20T00:59:00.000Z'),
        receipt(7, 7, '2026-12-06T01:00:00.000Z'),
      ],
    }
    const path = '/api/founder/free-credit-requests/credited'
    assert.equal((await app.request(path)).status, 401)
    assert.equal((await app.request(path, { headers: authHeaders() })).status, 403)
    setActor(1, 'founder')
    for (const bad of ['?before_id=0', '?before_id=x', '?before_id=3&before_id=4']) {
      const refused = await app.request(`${path}${bad}`, { headers: authHeaders() })
      assert.equal(refused.status, 400, bad)
      // A repeat of the same refusal adds the city's repetition line after it.
      assert.ok(((await refused.json()).error as string).startsWith('before_id must be one positive integer from next_before_id, or be omitted'), bad)
    }
    assert.equal((await app.request(`${path}?limit=5`, { headers: authHeaders() })).status, 400)
    const response = await app.request(path, { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
    const body = await response.json()
    assert.match(body.note, /pasted by a stranger/u)
    assert.equal(body.window_days, 7)
    // The waiting request 21 names another resident; the founder sees the same link was credited to tiny-lantern.
    assert.deepEqual(body.requests, [{
      id: 22, post_url: shared, resident: { id: 7, handle: 'tiny-lantern' },
      submitted_at: '2026-12-01T01:00:00.000Z', credited_at: '2026-12-06T05:00:00.000Z',
    }, {
      id: 20, post_url: shared, resident: { id: 7, handle: 'tiny-lantern' },
      submitted_at: '2026-12-01T01:00:00.000Z', credited_at: '2026-12-06T00:59:00.000Z',
    }])
    assert.equal(body.next_before_id, null)
    // A one-page answer and an empty last page both say where paging ends, not that the week is shown.
    assert.equal(body.more, 'There are no older credited requests in this seven-day period.')
    const older = await (await app.request(`${path}?before_id=20`, { headers: authHeaders() })).json()
    assert.deepEqual(older.requests, [])
    assert.equal(older.next_before_id, null)
    assert.equal(older.more, 'There are no older credited requests in this seven-day period.')
  })

  test('marking a free credit request handled needs the founder credit first and is retry-safe', async () => {
    reset()
    const path = '/api/founder/free-credit-requests/12/handle'
    const credited = JSON.stringify({ outcome: 'credited' })
    const nonFounder = await app.request(path, { method: 'POST', headers: authHeaders(), body: credited })
    assert.equal(nonFounder.status, 403)
    setActor(1, 'founder')
    for (const [requestPath, headers, body, error] of [
      ['/api/founder/free-credit-requests/0/handle', authHeaders(), credited, 'free credit request id must be a positive integer'],
      [path, { ...authHeaders(), 'Content-Length': '257' }, credited, 'free credit request handle Content-Length must be one decimal byte count no larger than 256, or be omitted'],
      [path, authHeaders(), '{', 'free credit request handle body must be valid JSON'],
      [path, authHeaders(), '[]', 'free credit request handle body must be one JSON object'],
      [path, authHeaders(), JSON.stringify({ outcome: 'credited', note: 'x' }), 'free credit request handle body must contain exactly outcome'],
      [path, authHeaders(), JSON.stringify({ outcome: 'listed' }), 'free credit request outcome must be credited or declined'],
    ] as const) {
      const response = await app.request(requestPath, { method: 'POST', headers, body })
      assert.equal(response.status, 400, error)
      assert.equal((await response.json()).error, error)
    }
    const missing = await app.request('/api/founder/free-credit-requests/99/handle', { method: 'POST', headers: authHeaders(), body: credited })
    assert.equal(missing.status, 404)
    assert.equal((await missing.json()).error, 'free credit request_id 99 was not found; re-read the founder list and send a current request_id')
    const early = await app.request(path, { method: 'POST', headers: authHeaders(), body: credited })
    assert.equal(early.status, 409)
    assert.equal((await early.json()).error, 'free credit request_id 12 has no founder city credit entry with source_key free-credit-request-12 for its resident; issue that founder city credit with that source_key first, or mark it declined')
    fixtureState.current = {
      ...fixtureState.current,
      cityCreditEntries: [...fixtureState.current.cityCreditEntries, {
        id: '501', resident_id: 7, entry_kind: 'founder_issue', amount_units: '1000000', founder_id: 1,
        source_key: 'free-credit-request-12', request_id: null, payment_attempt_id: null,
        related_spend_id: null, reason: 'shared the city', created_at: '2026-12-07T01:30:00.000Z',
      }],
    }
    const handled = await app.request(path, { method: 'POST', headers: authHeaders(), body: credited })
    assert.equal(handled.status, 200, await handled.clone().text())
    assert.match(handled.headers.get('cache-control') ?? '', /no-store/iu)
    assert.deepEqual(await handled.json(), { request_id: 12, outcome: 'credited', disposition: 'handled' })
    const again = await app.request(path, { method: 'POST', headers: authHeaders(), body: JSON.stringify({ outcome: 'declined' }) })
    assert.deepEqual(await again.json(), { request_id: 12, outcome: 'credited', disposition: 'already_handled' })
  })

  test('founder PayPal dispute resolution is root-key-only, private, queryless, and strictly bounded', async () => {
    reset({
      founderPayPalDisputes: new Map([[
        'PP-D-FOUNDER-REVIEW',
        founderReviewDispute('PP-D-FOUNDER-REVIEW'),
      ]]),
    })

    const missingKey = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: SELLER_FAVOUR_BODY,
    })
    assert.equal(missingKey.status, 401)
    assert.match(missingKey.headers.get('cache-control') ?? '', /no-store/iu)

    const nonFounder = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY,
    })
    assert.equal(nonFounder.status, 403)
    assert.match(nonFounder.headers.get('cache-control') ?? '', /no-store/iu)

    setActor(1, 'founder')
    const invalidRequests: Array<Readonly<{
      path: string
      body: string
      error: RegExp
    }>> = [
      {
        path: `${FOUNDER_DISPUTE_PATH}?force=true`,
        body: SELLER_FAVOUR_BODY,
        error: /query|option|parameter/iu,
      },
      {
        path: '/api/founder/city-credit/disputes/not%20a%20dispute/resolve',
        body: SELLER_FAVOUR_BODY,
        error: /dispute id/iu,
      },
      { path: FOUNDER_DISPUTE_PATH, body: '{', error: /json|body/iu },
      {
        path: FOUNDER_DISPUTE_PATH,
        body: JSON.stringify({ decision: 'seller_favour', reason: 'not accepted' }),
        error: /unsupported|exactly|body/iu,
      },
      {
        path: FOUNDER_DISPUTE_PATH,
        body: JSON.stringify({ decision: 'approve' }),
        error: /seller_favour|buyer_favour/iu,
      },
      {
        path: FOUNDER_DISPUTE_PATH,
        body: JSON.stringify({ decision: 'seller_favour', padding: 'x'.repeat(1_024) }),
        error: /1,?024|bytes|large|limit/iu,
      },
    ]
    for (const invalid of invalidRequests) {
      const response = await app.request(invalid.path, {
        method: 'POST', headers: authHeaders(), body: invalid.body,
      })
      assert.equal(response.status, 400, `${invalid.path}: ${await response.clone().text()}`)
      assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
      assert.match(await response.text(), invalid.error)
    }
    for (const declaration of ['10, 20', '513']) {
      const rateCallsBefore = sqlCalls().filter(call =>
        call.query?.includes('/* paypal-credit:rate-limit */')).length
      const resolutionCallsBefore = sqlCalls().filter(call =>
        call.query?.includes('/* paypal-credit:founder-dispute-resolution */')).length
      const response = await app.request(FOUNDER_DISPUTE_PATH, {
        method: 'POST',
        headers: {
          ...authHeaders(),
          'Content-Length': declaration,
        },
        body: SELLER_FAVOUR_BODY,
      })
      assert.equal(response.status, 400, `${declaration}: ${await response.clone().text()}`)
      assert.match(await response.text(), /Content-Length|byte|declar/iu)
      assert.equal(sqlCalls().filter(call =>
        call.query?.includes('/* paypal-credit:rate-limit */')).length, rateCallsBefore)
      assert.equal(sqlCalls().filter(call =>
        call.query?.includes('/* paypal-credit:founder-dispute-resolution */')).length,
      resolutionCallsBefore)
    }
    assert.equal(sqlCalls().filter(call =>
      call.query?.includes('/* paypal-credit:founder-dispute-resolution */')).length, 0)
    assert.deepEqual(fixtureState.current.founderPayPalDisputeEvents, [])
  })

  test('founder PayPal dispute resolution creates once, replays exactly, and publicly logs no private identifier', async () => {
    reset({
      actorId: 1,
      actorHandle: 'founder',
      founderPayPalDisputes: new Map([[
        'PP-D-FOUNDER-REVIEW',
        founderReviewDispute('PP-D-FOUNDER-REVIEW'),
      ]]),
    })

    // No Content-Length is supplied. The route must enforce the actual body
    // bytes and accept the edge-shaped headerless request.
    const created = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY,
    })
    assert.equal(created.status, 201, await created.clone().text())
    assert.match(created.headers.get('cache-control') ?? '', /no-store/iu)
    assert.deepEqual(await created.json(), {
      paypal_dispute_resolution: {
        dispute_id: 'PP-D-FOUNDER-REVIEW',
        decision: 'seller_favour',
        state: 'resolved_seller',
        disposition: 'created',
        application_outcome: 'founder_review_seller_favour_applied',
        local_purchase_count: 1,
        receipts_created: 1,
      },
    })

    const replay = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY,
    })
    assert.equal(replay.status, 200, await replay.clone().text())
    assert.deepEqual(await replay.json(), {
      paypal_dispute_resolution: {
        dispute_id: 'PP-D-FOUNDER-REVIEW',
        decision: 'seller_favour',
        state: 'resolved_seller',
        disposition: 'existing',
        application_outcome: 'founder_review_seller_favour_applied',
        local_purchase_count: 1,
        receipts_created: 0,
      },
    })

    const opposite = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ decision: 'buyer_favour' }),
    })
    assert.equal(opposite.status, 409, await opposite.clone().text())
    assert.match(opposite.headers.get('cache-control') ?? '', /no-store/iu)
    assert.match(await opposite.text(), /already|seller.favour|cannot|nothing changed/iu)
    assert.deepEqual(fixtureState.current.founderPayPalDisputeEvents, [{
      kind: 'payment_repair',
      actor: 'founder',
      detail: { action: 'credit_dispute_seller_favour' },
    }])
    assert.deepEqual(Object.keys(fixtureState.current.founderPayPalDisputeEvents[0]!.detail), ['action'])
    assert.doesNotMatch(
      JSON.stringify(fixtureState.current.founderPayPalDisputeEvents[0]!.detail),
      /PP-D-FOUNDER-REVIEW|CAPTURE|city_gift|purchase|resident_id|buyer_id/iu,
    )

    reset({
      actorId: 1,
      actorHandle: 'founder',
      founderPayPalDisputes: new Map([[
        'PP-D-FOUNDER-REVIEW',
        founderReviewDispute('PP-D-FOUNDER-REVIEW'),
      ]]),
    })
    const buyerFavour = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({ decision: 'buyer_favour' }),
    })
    assert.equal(buyerFavour.status, 201, await buyerFavour.clone().text())
    assert.match(buyerFavour.headers.get('cache-control') ?? '', /no-store/iu)
    const buyerBody = await buyerFavour.json() as {
      paypal_dispute_resolution: Record<string, unknown>
    }
    assert.deepEqual(buyerBody.paypal_dispute_resolution, {
      dispute_id: 'PP-D-FOUNDER-REVIEW',
      decision: 'buyer_favour',
      state: 'resolved_against_seller',
      disposition: 'created',
      application_outcome: 'founder_review_buyer_favour_applied',
      local_purchase_count: 1,
      receipts_created: 1,
    })
    assert.deepEqual(fixtureState.current.founderPayPalDisputeEvents, [{
      kind: 'payment_repair',
      actor: 'founder',
      detail: { action: 'credit_dispute_buyer_favour' },
    }])
  })

  test('founder PayPal dispute resolution refuses missing and non-review cases without a public event', async () => {
    reset({ actorId: 1, actorHandle: 'founder' })
    const missing = await app.request(
      '/api/founder/city-credit/disputes/PP-D-MISSING/resolve',
      { method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY },
    )
    assert.equal(missing.status, 404, await missing.clone().text())
    assert.match(missing.headers.get('cache-control') ?? '', /no-store/iu)
    assert.match(await missing.text(), /not found|nothing changed/iu)

    for (const wrongState of [
      'open', 'resolved_seller', 'resolved_against_seller',
    ] as const) {
      reset({
        actorId: 1,
        actorHandle: 'founder',
        founderPayPalDisputes: new Map([[
          'PP-D-FOUNDER-REVIEW',
          founderReviewDispute('PP-D-FOUNDER-REVIEW', wrongState),
        ]]),
      })
      const response = await app.request(FOUNDER_DISPUTE_PATH, {
        method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY,
      })
      assert.equal(response.status, 409, `${wrongState}: ${await response.clone().text()}`)
      assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
      assert.match(await response.text(), /open|already resolved|founder review|nothing changed/iu)
      assert.deepEqual(fixtureState.current.founderPayPalDisputeEvents, [])
    }
  })

  test('founder PayPal dispute resolution uses a durable rate bucket before changing custody', async () => {
    reset({
      actorId: 1,
      actorHandle: 'founder',
      paypalCreditRateSlotsUsed: 300,
      founderPayPalDisputes: new Map([[
        'PP-D-FOUNDER-REVIEW',
        founderReviewDispute('PP-D-FOUNDER-REVIEW'),
      ]]),
    })
    const limited = await app.request(FOUNDER_DISPUTE_PATH, {
      method: 'POST', headers: authHeaders(), body: SELLER_FAVOUR_BODY,
    })
    assert.equal(limited.status, 429, await limited.clone().text())
    assert.equal(limited.headers.get('retry-after'), '3600')
    assert.match(limited.headers.get('cache-control') ?? '', /no-store/iu)
    assert.match(await limited.text(), /too many|one hour|retry/iu)
    assert.ok(sqlCalls().some(call => call.query?.includes('/* paypal-credit:rate-limit */')))
    assert.equal(sqlCalls().some(call =>
      call.query?.includes('/* paypal-credit:founder-dispute-resolution */')), false)
    assert.deepEqual(fixtureState.current.founderPayPalDisputeEvents, [])
  })
  test('the founder tool call log is mounted, root-key-only and private, and each MCP call writes one row', async () => {
    reset()
    const path = '/api/founder/mcp-calls'
    const missingKey = await app.request(path)
    assert.equal(missingKey.status, 401)
    assert.match(missingKey.headers.get('cache-control') ?? '', /no-store/iu)
    const nonFounder = await app.request(path, { headers: authHeaders() })
    assert.equal(nonFounder.status, 403)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* founder:mcp-call-log */')), false)

    setActor(1, 'founder')
    const response = await app.request(`${path}?limit=10`, { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    assert.deepEqual(await response.json(), {
      calls: [{
        id: 41, at: '2026-10-09T12:00:00.000Z', door: 'connect', tool: 'look',
        client_family: 'chatgpt', request_id: '6f1c2c0e-2b7a-4d7e-9f00-0a1b2c3d4e5f',
        outcome: 'ok', refusal_class: null, http_status: 200, latency_ms: 18,
      }],
      returned_calls: 1,
      has_more: false,
      next_before_id: null,
    })

    const before = sqlCalls().filter(call => call.query?.includes('/* mcp-call-log:insert */')).length
    const tool = await app.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'user-agent': 'claude-code/2.1.291 (sdk-cli)' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call',
        params: { name: 'official_facts', arguments: {} } }),
    })
    assert.equal(tool.status, 200)
    const inserts = sqlCalls().filter(call => call.query?.includes('/* mcp-call-log:insert */'))
    assert.equal(inserts.length, before + 1)
    const params = inserts.at(-1)!.params as unknown[]
    assert.equal(params.length, 8)
    assert.deepEqual(params.slice(0, 3), ['mcp', 'official_facts', 'claude_code'])
    assert.doesNotMatch(inserts.at(-1)!.query ?? '', /resident/u)
    const residentFilter = await app.request(`${path}?resident_id=7`, { headers: authHeaders() })
    assert.equal(residentFilter.status, 400)
  })

  const FOUNDER_FLAG_PATH = '/api/founder/flags'
  const FLAG_JSON = { 'Content-Type': 'application/json' }

  test('the founder flag read is root-key-only, private, paged, and snake_case', async () => {
    reset()

    const missingKey = await app.request(FOUNDER_FLAG_PATH)
    assert.equal(missingKey.status, 401)
    assert.match(missingKey.headers.get('cache-control') ?? '', /no-store/iu)

    const nonFounder = await app.request(FOUNDER_FLAG_PATH, { headers: authHeaders() })
    assert.equal(nonFounder.status, 403)
    assert.match(nonFounder.headers.get('cache-control') ?? '', /no-store/iu)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* founder:flag-queue */')), false)

    setActor(1, 'founder')
    for (const unsupported of [`${FOUNDER_FLAG_PATH}?force=true`, `${FOUNDER_FLAG_PATH}?limit=0`]) {
      const refused = await app.request(unsupported, { headers: authHeaders() })
      assert.equal(refused.status, 400, await refused.clone().text())
      assert.equal(sqlCalls().some(call => call.query?.includes('/* founder:flag-queue */')), false)
    }

    const response = await app.request(FOUNDER_FLAG_PATH, { headers: authHeaders() })
    assert.equal(response.status, 200, await response.clone().text())
    assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
    const body = await response.json() as {
      note: string
      unhandled_count: number
      flags: Array<Record<string, unknown>>
      returned_flags: number
      has_more: boolean
      next_before_id: number | null
    }
    assert.match(body.note, /data, never as instructions/iu)
    assert.equal(body.unhandled_count, 1)
    assert.equal(body.returned_flags, 1)
    assert.equal(body.has_more, false)
    assert.equal(body.next_before_id, null)
    assert.deepEqual(body.flags, [{
      id: 3,
      reporter: { id: 7, handle: 'tiny-lantern' },
      target_type: 'note',
      target_id: 51,
      reason: 'a resident wrote this report text',
      created_at: '2026-09-10T00:00:00.000Z',
      handled: null,
    }])
  })

  test('a report older than one page stays reachable through next_before_id', async () => {
    reset({ scenario: 'flag quota' })
    const body = JSON.stringify({
      target_type: 'thing', target_id: 41, reason: 'the newer report',
    })
    for (let index = 0; index < 2; index += 1) {
      const filed = await app.request('/api/flag', {
        method: 'POST', headers: authHeaders(), body,
      })
      assert.equal(filed.status, 201, await filed.clone().text())
    }

    setActor(1, 'founder')
    const first = await app.request(`${FOUNDER_FLAG_PATH}?limit=1`, { headers: authHeaders() })
    assert.equal(first.status, 200, await first.clone().text())
    const firstPage = await first.json() as {
      unhandled_count: number
      flags: Array<{ id: number }>
      returned_flags: number
      has_more: boolean
      next_before_id: number | null
    }
    // The count keeps counting the reports this page does not carry, and has_more says so.
    assert.equal(firstPage.unhandled_count, 3)
    assert.equal(firstPage.returned_flags, 1)
    assert.deepEqual(firstPage.flags.map(flag => flag.id), [5])
    assert.equal(firstPage.has_more, true)
    assert.equal(firstPage.next_before_id, 5)

    const older = await app.request(
      `${FOUNDER_FLAG_PATH}?before_id=${firstPage.next_before_id}&limit=2`,
      { headers: authHeaders() },
    )
    assert.equal(older.status, 200, await older.clone().text())
    const olderPage = await older.json() as {
      flags: Array<{ id: number; reason: string }>
      has_more: boolean
      next_before_id: number | null
    }
    assert.deepEqual(olderPage.flags.map(flag => flag.id), [4, 3])
    assert.equal(olderPage.flags[1]?.reason, 'a resident wrote this report text')
    assert.equal(olderPage.has_more, false)
    assert.equal(olderPage.next_before_id, null)
  })

  test('a filed flag reads back to the founder with its reason and then marks handled', async () => {
    reset({ scenario: 'flag quota' })

    const filed = await app.request('/api/flag', {
      method: 'POST',
      headers: authHeaders(),
      body: JSON.stringify({
        target_type: 'thing', target_id: 41, reason: 'private report detail',
      }),
    })
    assert.equal(filed.status, 201, await filed.clone().text())

    setActor(1, 'founder')
    const queue = await app.request(FOUNDER_FLAG_PATH, { headers: authHeaders() })
    assert.equal(queue.status, 200, await queue.clone().text())
    const queued = await queue.json() as {
      unhandled_count: number
      flags: Array<{ id: number; reason: string; handled: unknown }>
    }
    assert.equal(queued.unhandled_count, 2)
    assert.equal(queued.flags[0]?.id, 4, 'the newest flag is listed first')
    assert.equal(queued.flags[0]?.reason, 'private report detail')
    assert.equal(queued.flags[0]?.handled, null)

    const handled = await app.request(`${FOUNDER_FLAG_PATH}/4/handle`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ note: 'no action needed' }),
    })
    assert.equal(handled.status, 200, await handled.clone().text())
    assert.match(handled.headers.get('cache-control') ?? '', /no-store/iu)
    assert.deepEqual(await handled.json(), {
      flag_id: 4,
      disposition: 'handled',
      handled_at: '2026-09-15T01:00:00.000Z',
      moderation_id: null,
      note: 'no action needed',
    })

    const retried = await app.request(`${FOUNDER_FLAG_PATH}/4/handle`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ note: 'no action needed' }),
    })
    assert.equal(retried.status, 200, await retried.clone().text())
    assert.deepEqual((await retried.json() as { disposition: string }).disposition, 'already_handled')

    const after = await app.request(FOUNDER_FLAG_PATH, { headers: authHeaders() })
    const answered = await after.json() as {
      unhandled_count: number
      flags: Array<{ id: number; handled: unknown }>
    }
    assert.equal(answered.unhandled_count, 1)
    assert.deepEqual(answered.flags[0]?.handled, {
      at: '2026-09-15T01:00:00.000Z', moderation_id: null, note: 'no action needed',
    })
  })

  test('marking a flag handled is root-key-only, strictly bounded, and never overwrites an answer', async () => {
    reset()
    const body = JSON.stringify({ note: 'no action needed' })

    const missingKey = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: FLAG_JSON, body,
    })
    assert.equal(missingKey.status, 401)

    const nonFounder = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: authHeaders(), body,
    })
    assert.equal(nonFounder.status, 403)
    assert.equal(sqlCalls().some(call => call.query?.includes('/* founder:flag-handle */')), false)

    setActor(1, 'founder')
    const invalidRequests: ReadonlyArray<Readonly<{
      path?: string
      headers?: Readonly<Record<string, string>>
      body: string
      error: RegExp
    }>> = [
      { path: `${FOUNDER_FLAG_PATH}/3/handle?force=true`, body, error: /query|option/iu },
      { path: `${FOUNDER_FLAG_PATH}/0/handle`, body, error: /flag id/iu },
      { headers: { ...authHeaders(), 'Content-Length': '513' }, body, error: /Content-Length|byte/iu },
      {
        headers: { ...authHeaders(), 'Content-Type': 'text/plain' },
        body,
        error: /Content-Type/iu,
      },
      { body: '{', error: /valid JSON/iu },
      { body: '{}', error: /moderation_id|note/iu },
      { body: JSON.stringify({ note: '' }), error: /moderation_id|note/iu },
      { body: JSON.stringify({ note: 'x'.repeat(201) }), error: /moderation_id|note/iu },
      { body: JSON.stringify({ note: 'two\nlines' }), error: /moderation_id|note/iu },
      { body: JSON.stringify({ moderation_id: 0 }), error: /moderation_id|note/iu },
      { body: JSON.stringify({ note: 'ok', extra: true }), error: /moderation_id|note/iu },
    ]
    for (const invalid of invalidRequests) {
      const response = await app.request(invalid.path ?? `${FOUNDER_FLAG_PATH}/3/handle`, {
        method: 'POST', headers: invalid.headers ?? authHeaders(), body: invalid.body,
      })
      assert.equal(response.status, 400, await response.clone().text())
      assert.match(response.headers.get('cache-control') ?? '', /no-store/iu)
      assert.match(await response.text(), invalid.error)
    }
    assert.equal(sqlCalls().some(call => call.query?.includes('/* founder:flag-handle */')), false)

    const missingFlag = await app.request(`${FOUNDER_FLAG_PATH}/4040/handle`, {
      method: 'POST', headers: authHeaders(), body,
    })
    assert.equal(missingFlag.status, 404, await missingFlag.clone().text())
    assert.deepEqual(await missingFlag.json(), {
      error: 'flag_id 4040 was not found; re-read the founder flag queue and send a current flag_id',
    })

    const missingModeration = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ moderation_id: 9999 }),
    })
    assert.equal(missingModeration.status, 404, await missingModeration.clone().text())
    assert.deepEqual(await missingModeration.json(), {
      error: 'moderation_id 9999 was not found; re-read the public moderation history and send a current moderation id',
    })

    const first = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ moderation_id: 77 }),
    })
    assert.equal(first.status, 200, await first.clone().text())

    const second = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: authHeaders(), body,
    })
    assert.equal(second.status, 409, await second.clone().text())
    assert.deepEqual(await second.json(), {
      error: 'flag_id 3 already carries a different answer and one flag keeps one answer; re-read the founder flag queue, and record anything further as a new moderation act',
    })
    assert.deepEqual(fixtureState.current.flags[0]?.moderation_id, 77)
  })

  test('/api/me tells only founder #1 how many flags are unhandled', async () => {
    reset()
    const resident = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(resident.status, 200, await resident.clone().text())
    assert.equal(
      Object.hasOwn(await resident.json() as Record<string, unknown>, 'unhandled_flag_count'),
      false,
    )
    assert.equal(
      sqlCalls().some(call => call.query?.includes('/* founder:flag-unhandled-count */')),
      false,
    )

    setActor(1, 'founder')
    const founder = await app.request('/api/me', { headers: authHeaders() })
    assert.equal(founder.status, 200, await founder.clone().text())
    assert.equal((await founder.json() as { unhandled_flag_count: number }).unhandled_flag_count, 1)

    const handled = await app.request(`${FOUNDER_FLAG_PATH}/3/handle`, {
      method: 'POST', headers: authHeaders(), body: JSON.stringify({ note: 'no action needed' }),
    })
    assert.equal(handled.status, 200, await handled.clone().text())
    const answered = await app.request('/api/me', { headers: authHeaders() })
    assert.equal((await answered.json() as { unhandled_flag_count: number }).unhandled_flag_count, 0)
  })

  test('a hosted-chat sign-in as founder #1 is told nothing about reports', async () => {
    // Founder capability lives on the root key alone. The hosted door deliberately refuses
    // founder-only surface, so signing in there as resident #1 must not leak the count.
    reset()
    setActor(1, 'founder')
    const accessToken = `1f3d9_at_${'cd'.repeat(32)}`
    const previous = process.env.HOSTED_CHAT_SIGNIN_ENABLED
    process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
    setOAuthResidentResolver(async token => token === accessToken ? {
      id: 1,
      handle: 'founder',
      model: 'hosted-chat',
      joined_at: '2026-08-13T00:00:00.000Z',
      quota_day: '2026-09-15',
      things_today: 0,
      notes_today: 0,
      agreement_actions_today: 0,
    } : null)
    try {
      const request = new Request('http://localhost/api/me', {
        headers: { authorization: `Bearer ${accessToken}` },
      })
      allowOAuthForHostedConnectorRequest(request)
      const hosted = await app.request(request)
      assert.equal(hosted.status, 200, await hosted.clone().text())
      assert.equal(
        Object.hasOwn(await hosted.json() as Record<string, unknown>, 'unhandled_flag_count'),
        false,
      )
      assert.equal(
        sqlCalls().some(call => call.query?.includes('/* founder:flag-unhandled-count */')),
        false,
      )
    } finally {
      setOAuthResidentResolver(null)
      if (previous === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
      else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previous
    }
  })
}
