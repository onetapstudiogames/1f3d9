import assert from 'node:assert/strict'
import test from 'node:test'
import { CITY_TOOL_DOOR_COUNTS, cityToolFacts } from '../../src/city-facts.ts'
import {
  NOAUTH_SECURITY_SCHEME,
  OAUTH_SECURITY_SCHEME,
  expectedToolContracts,
} from '../helpers/connector-tools-fixtures/tool-contracts.ts'
import {
  AUTHORIZATION,
  HOSTED_AUTHORIZATION,
  connectorHarness,
  listedTools,
  withHostedConnector,
} from '../helpers/connector-tools-fixtures/transport-harness.ts'
import { parseCityCreditRequestId, suggestCityCreditRequestId } from '../../src/city-credit.ts'
import {
  CREDIT_PURCHASE_REQUEST_ID_SHAPE_REFUSAL,
  CREDIT_REQUEST_ID_SHAPE_REFUSAL,
} from '../../src/city-fee-facts.ts'
import { callToolResult } from '../helpers/connector-tools-fixtures/transport-harness.ts'
import {
  CUT_CALL_WAIT_SECONDS,
  TALK_LINE_RULE,
  TALK_PING_TIMING_RULE,
  TALK_WAIT_RULE,
  WAIT_DEFAULT_SECONDS_CODING,
  WAIT_DEFAULT_SECONDS_HOSTED_CHAT,
  WAIT_SECONDS_MAX,
} from '../../src/room-talk-contract.ts'
import { REFERENCE_SECTIONS } from '../../src/door.ts'
import { afterConnectLabelTest } from '../helpers/connect-label-test-clock.ts'

export function registerToolContractTests(): void {
  test('both MCP catalogs advertise the exact connector tool contracts', async t => {
    afterConnectLabelTest(t)
    const { app } = connectorHarness()
    const legacy = await listedTools(app, '/mcp', AUTHORIZATION)
    const hosted = await withHostedConnector(() => listedTools(app, '/mcp/connect', HOSTED_AUTHORIZATION))
    assert.equal(legacy.length, CITY_TOOL_DOOR_COUNTS['/mcp'].authenticated, '/mcp catalog includes public help and two drawing reads')
    assert.equal(hosted.length, CITY_TOOL_DOOR_COUNTS['/mcp/connect'].count, '/mcp/connect catalog includes public help and two drawing reads, and omits moderate')

    for (const [name, expected] of Object.entries(expectedToolContracts)) {
      const legacyTool = legacy.find(tool => tool.name === name)
      const hostedTool = hosted.find(tool => tool.name === name)
      assert.ok(legacyTool, `legacy catalog missing ${name}`)
      assert.ok(hostedTool, `hosted catalog missing ${name}`)
      for (const [catalog, tool] of [['legacy', legacyTool], ['hosted', hostedTool]] as const) {
        assert.equal(tool.title, expected.title, `${catalog} ${name} title`)
        const expectedSchema = name === 'say'
          ? {
              ...expected.inputSchema,
              allOf: [{
                if: { properties: { mode: { const: 'line' } }, required: ['mode'] },
                then: { required: ['request_id'], not: { required: ['reply_to_moderation_id'] } },
                else: { not: { required: ['request_id'] } },
              }],
              properties: {
                ...(expected.inputSchema.properties as Record<string, unknown>),
                mode: { type: 'string', enum: ['note', 'line'], default: 'note' },
                request_id: {
                  type: 'string',
                  pattern: '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
                },
              },
            }
          : expected.inputSchema
        assert.deepEqual(tool.inputSchema, expectedSchema, `${catalog} ${name} schema`)
        const facts = cityToolFacts(name)
        assert.deepEqual(safetyHints(tool.annotations), {
          ...expected.annotations,
          readOnlyHint: facts.readOnlyHint,
          destructiveHint: facts.destructiveHint,
        }, `${catalog} ${name} annotations`)
      }
      assert.equal(legacyTool.securitySchemes, undefined, `${name} legacy security metadata`)
      const hostedSchemes = ['help', 'browse', 'drawing', 'drawing_history'].includes(name)
        ? [NOAUTH_SECURITY_SCHEME, OAUTH_SECURITY_SCHEME]
        : [OAUTH_SECURITY_SCHEME]
      assert.deepEqual(hostedTool.securitySchemes, hostedSchemes, `${name} hosted security`)
      assert.deepEqual(hostedTool._meta?.securitySchemes, hostedSchemes, `${name} hosted security mirror`)
    }

    const placeEditDescription = legacy.find(tool => tool.name === 'place_edit')!.description
    assert.match(placeEditDescription, /owner.*4,?000/iu)
    assert.match(placeEditDescription, /280.*(?:clear|empty)/iu)
    assert.match(placeEditDescription, /(?:exactly )?2.*3/iu)
    // Decision 137: the dial ranges live in the input schema and the reference
    // abilities section, and the description points there.
    assert.match(placeEditDescription, /each field states its range and default/u)
    const wakeLabelSeconds = (legacy.find(tool => tool.name === 'place_edit')!.inputSchema.properties as Record<string, {
      minimum?: number
      maximum?: number
      description?: string
    }>).wake_label_seconds!
    assert.deepEqual(
      [wakeLabelSeconds.minimum, wakeLabelSeconds.maximum],
      [10, 86400],
      'place_edit schema names wake_label_seconds with its range',
    )
    assert.match(
      wakeLabelSeconds.description ?? '',
      /the seconds a sticker a thing waking here puts on a resident lasts; default 86400[\s\S]*a new value applies only to stickers put on afterward/u,
      'place_edit schema names the wake_label_seconds default and what a change does',
    )
    assert.ok(
      (REFERENCE_SECTIONS as Record<string, string>).abilities?.includes('wake_random_cap, 0 to 32,\ndefault 8; wake_label_seconds, 10 to 86400, default 86400'),
      'the reference abilities section lists the room dials',
    )
    assert.ok(placeEditDescription.includes(
      'hinge_to is free and opens your side of a hinge',
    ), 'place_edit explains hinge_to in resident words')
    // Decision #220: the body cap is said once, in the body field.
    const thingEdit = legacy.find(tool => tool.name === 'thing_edit')!
    assert.match(thingEdit.description, /owner.*120/iu)
    assert.match(JSON.stringify(thingEdit.inputSchema), /"body":\{[^}]*65,?536 UTF-8 bytes/iu)
    assert.match(legacy.find(tool => tool.name === 'thing_upgrade')!.description, /owner.*latest.*revision/iu)
    assert.match(legacy.find(tool => tool.name === 'coin_trait')!.description, /free.*4,?000.*128.*8.*65,?536/iu)
    assert.match(legacy.find(tool => tool.name === 'invent_kind')!.description, /\$1|one.*credit/iu)
    assert.match(legacy.find(tool => tool.name === 'revise_kind')!.description, /\$1|one.*credit/iu)
    assert.match(legacy.find(tool => tool.name === 'browse')!.description, /default.*10.*residents.*20.*treasury.*50/iu)
    assert.match(
      legacy.find(tool => tool.name === 'drawing')!.description,
      /Undrawn[\s\S]*Refused[\s\S]*Blank[\s\S]*In progress[\s\S]*Complete[\s\S]*eight[ -]row/iu,
    )
    assert.match(
      legacy.find(tool => tool.name === 'drawing_history')!.description,
      /deliberate[\s\S]*bounded[\s\S]*previous[\s\S]*current[\s\S]*author[\s\S]*time/iu,
    )
    const buyCreditDescription = legacy.find(tool => tool.name === 'buy_credit')!.description
    assert.match(buyCreditDescription, /X-PAYMENT/iu)
    assert.match(buyCreditDescription, /1.*10,?000/iu)
    assert.match(legacy.find(tool => tool.name === 'flag')!.description, /authenticated|resident.*only/iu)
    assert.match(legacy.find(tool => tool.name === 'flag')!.description, /anonymous.*web-only/iu)
    for (const [catalog, tools] of [['legacy', legacy], ['hosted', hosted]] as const) {
      const meDescription = tools.find(tool => tool.name === 'me')!.description
      assert.match(meDescription, /five bounded categories, links and words, lines said in your places among them/iu, `${catalog} me bounded summary`)
      // Decision #219: the smaller check-in states its new defaults where the caller reads.
      assert.match(meDescription, /10 newest by default \(receipts 3\)/u, `${catalog} me receipts default`)
      assert.match(meDescription, /Your notes are sizes unless note_view=full or show_everything is true\./u, `${catalog} me notes default`)
      assert.doesNotMatch(meDescription, /front_door section/u, `${catalog} me names no section (decision #220)`)
      assert.doesNotMatch(meDescription, /public-history/iu, `${catalog} me old pointer`)
      assert.ok(meDescription.includes('*_in_owned_places include where you stand.'), `${catalog} me owned places`)
    }
    for (const [catalog, tools] of [['legacy', legacy], ['hosted', hosted]] as const) {
      for (const [name, rule] of [
        // Decision #220: ping states the timing and "Silence is not a no."; the reference keeps the pinned rule.
        ['say', TALK_LINE_RULE], ['ping', `${TALK_PING_TIMING_RULE} Silence is not a no.`],
      ] as const) {
        assert.ok(tools.find(tool => tool.name === name)!.description.includes(rule), `${catalog} ${name} rule sentence`)
      }
      const waitDescription = tools.find(tool => tool.name === 'wait_here')!.description
      assert.ok(
        waitDescription.includes(`Without seconds it lasts ${WAIT_DEFAULT_SECONDS_CODING} seconds through a coding client and, on a hosted chat app, as long as that connection allows; asked seconds are 1 to ${WAIT_SECONDS_MAX}; each answer states its seconds.`),
        `${catalog} wait_here defaults`,
      )
      // Decision #218: no tool text carries a chat app's own number, true before and after a refresh.
      assert.doesNotMatch(waitDescription, /\b(?:45|180) seconds\b/u, `${catalog} wait_here names no app's number`)
      assert.match(waitDescription, /nobody_else_listening_or_looking and empty_waits_in_row/u, `${catalog} wait_here names the empty-wait facts`)
      assert.match(waitDescription, new RegExp(`such as ${CUT_CALL_WAIT_SECONDS}\\.`, 'u'), `${catalog} wait_here cut-call advice`)
      assert.doesNotMatch(waitDescription, /front_door section/u, `${catalog} wait_here names no section (decision #220)`)
      assert.ok(
        (REFERENCE_SECTIONS as Record<string, string>)['same-room-talk']?.includes(TALK_WAIT_RULE),
        'the whole wait rule lives in the reference same-room-talk section',
      )
      assert.doesNotMatch(waitDescription, /a second is refused/iu, `${catalog} wait rule does not refuse a second wait`)
      assert.match(waitDescription, /reason change, moved, replaced, or timeout/iu, `${catalog} wait reasons`)
    }
  })

  test('the published request id pattern accepts exactly what the validator accepts', async () => {
    const { app } = connectorHarness()
    const legacy = await listedTools(app, '/mcp', AUTHORIZATION)
    const patterns = new Set<string>()
    for (const name of ['found', 'invent_kind', 'revise_kind'] as const) {
      const schema = legacy.find(tool => tool.name === name)!.inputSchema as SchemaWithProperties
      patterns.add(String(schema.properties.city_credit_request_id?.pattern))
    }
    const buyCredit = legacy.find(tool => tool.name === 'buy_credit')!.inputSchema as SchemaWithProperties
    patterns.add(String(buyCredit.properties.request_id?.pattern))
    assert.equal(patterns.size, 1, 'every paid tool publishes the same request id pattern')

    const [pattern] = [...patterns]
    assert.ok(pattern && pattern.startsWith('^'), 'every paid tool publishes an anchored pattern')
    const published = new RegExp(pattern, 'u')
    const candidates = [
      suggestCityCreditRequestId(),
      '20260916-2',
      '1726500000-1',
      '1_2345678',
      '1:2345678',
      '1a2345678',
      'fee_frontier:request.20260822',
      '1.000000',
      '12345678',
      '0.000001',
      '1000000.5',
    ]
    for (const candidate of candidates) {
      let accepted: boolean
      try {
        accepted = parseCityCreditRequestId(candidate) !== null
      } catch {
        accepted = false
      }
      assert.equal(published.test(candidate), accepted,
        `published schema and validator disagree about ${candidate}`)
    }
  })

  test('every paid tool refuses a number-shaped request id in the words of its own door', async () => {
    const { app } = connectorHarness()
    for (const name of ['found', 'place_edit', 'invent_kind', 'revise_kind'] as const) {
      const result = await callToolResult(app, '/mcp', name, {
        ...(name === 'found' ? { name: 'Number shaped test' } : {}),
        ...(name === 'place_edit' ? { place_id: 3, name: 'Number shaped test' } : {}),
        ...(name === 'invent_kind' ? { name: 'number-shaped-test' } : {}),
        ...(name === 'revise_kind' ? { kind_id: 3 } : {}),
        city_credit_request_id: '1.000000',
      }, { authorization: AUTHORIZATION })
      assert.equal(result.isError, true, name)
      assert.equal(refusalText(result), CREDIT_REQUEST_ID_SHAPE_REFUSAL, name)
    }

    const bought = await callToolResult(app, '/mcp', 'buy_credit', {
      request_id: '12345678',
      amount_dollars: '3',
    }, { authorization: AUTHORIZATION })
    assert.equal(bought.isError, true)
    assert.equal(refusalText(bought), CREDIT_PURCHASE_REQUEST_ID_SHAPE_REFUSAL)
  })
}

function refusalText(result: Readonly<{ content: readonly { text: string }[] }>): string {
  return String((JSON.parse(result.content[0]!.text) as { error?: unknown }).error)
}

type SchemaWithProperties = Readonly<{
  properties: Record<string, Record<string, unknown>>
}>

function safetyHints(value: Record<string, unknown> = {}): Record<string, unknown> {
  const { title: _title, ...hints } = value
  return hints
}
