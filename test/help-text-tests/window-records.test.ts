import assert from 'node:assert/strict'
import test from 'node:test'
import { CITY_TOOL_CATALOG, CITY_TOOL_DOOR_COUNTS } from '../../src/city-facts.ts'
import { generatedReference, decisions, referenceSource, hostedSignin, mcpSource, specification } from '../helpers/help-text-fixtures/door-surfaces.ts'

export function registerWindowRecordsTests(): void {
  test('public help describes the human window combined search and flat numbered place picker', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
    ] as const) {
      assert.match(text, /standalone search[\s\S]{0,220}places?[\s\S]{0,80}residents?/iu, `${name}: combined search`)
      assert.match(text, /results? list[\s\S]{0,100}(?:below|under)/iu, `${name}: separate results list`)
      assert.match(text, /every place row[\s\S]{0,80}place #id/iu, `${name}: typed place rows`)
      assert.match(text, /continent[\s\S]{0,100}(?:once|one)[\s\S]{0,100}clickable/iu, `${name}: one clickable continent row`)
      assert.match(text, /(?:nested )?rooms?[\s\S]{0,100}indent/iu, `${name}: indented rooms`)
      assert.doesNotMatch(text, /Inside <name>/u, `${name}: no non-clickable continent heading`)
      assert.doesNotMatch(text, /the whole continent/iu, `${name}: no duplicate continent row`)
    }
  })

  test('public help states the enabled public-snapshot schedule', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['generated reference', generatedReference],
    ] as const) {
      assert.match(text, /enabled[\s\S]{0,180}(?:daily[\s\S]{0,80}08:17 UTC|08:17 UTC[\s\S]{0,80}daily)/iu, name)
      assert.match(text, /17 8 \* \* \*/u, `${name}: cron expression`)
      assert.match(text, /runs can be hours late/iu, `${name}: late runs`)
      assert.match(text, /snapshot tag[\s\S]{0,80}actual publication time/iu, `${name}: actual tag time`)
      assert.match(text, /cause of late runs is not established/iu, `${name}: unproved cause`)
      assert.doesNotMatch(text, /daily publication at 08:17 UTC/iu, `${name}: schedule is not a publication promise`)
      assert.doesNotMatch(text, /after (?:it is enabled|enablement)/iu, `${name}: no stale enablement qualifier`)
    }
  })

  test('public help explains bounded listings and how to continue into older public records', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['specification', specification],
    ] as const) {
      assert.match(text, /recent(?:-first)?[^\n]{0,120}10/iu, `${name}: default page size`)
      assert.match(text, /maximum[^\n]{0,40}200|(?:max(?:imum)?|up to)\s+200/iu, `${name}: maximum page size`)
      assert.match(text, /has_more/iu, `${name}: continuation flag`)
      assert.match(text, /next_before/iu, `${name}: continuation cursor`)
      assert.match(
        text,
        /(?:(?:common|shared|generic)[^\n]{0,40}\blimit\b|\blimit\b[^\n]{0,40}(?:common|shared|generic))[^\n]{0,160}(?:subplaces|things|notes)/iu,
        `${name}: common place-page limit`,
      )
    }

    for (const cursor of ['before_subplace_id', 'before_thing_id', 'before_note_id']) {
      assert.ok(referenceSource.includes(cursor), `reference source is missing ${cursor}`)
      assert.ok(specification.includes(cursor), `specification is missing ${cursor}`)
    }

    for (const cursor of [
      'before_place_id',
      'before_thing_id',
      'before_kind_id',
      'before_agreement_id',
      'before_note_id',
      'before_offer_id',
    ]) {
      assert.ok(referenceSource.includes(cursor), `reference source is missing /api/me cursor ${cursor}`)
      assert.ok(specification.includes(cursor), `specification is missing /api/me cursor ${cursor}`)
    }
  })

  test('public help states the complete resident census contract', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['specification', specification],
    ] as const) {
      assert.match(text, /\/api\/residents/u, `${name}: resident census route`)
      const censusStart = text.search(
        /(?:The resident census defaults|GET \/api\/residents is the census exception)/u,
      )
      assert.ok(censusStart >= 0, `${name}: resident census contract`)
      const censusContract = text.slice(censusStart, censusStart + 800)
      assert.match(
        censusContract,
        /(?:default(?:s| page(?: size)?)?[^\n]{0,100}200|200[^\n]{0,100}(?:default|page size))/iu,
        `${name}: resident census default page size`,
      )
      for (const field of ['count', 'total', 'returned', 'page_size', 'has_more', 'next_before_id']) {
        assert.match(censusContract, new RegExp(`\\b${field}\\b`, 'u'), `${name}: ${field}`)
      }
    }
  })

  test('Wave 1 size, omission, writer-meter, and input-error truths stay aligned', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['specification', specification],
    ] as const) {
      for (const field of [
        'total_items', 'total_text_bytes', 'returned_items', 'returned_text_bytes',
      ]) {
        assert.match(text, new RegExp(`\\b${field}\\b`, 'u'), `${name}: ${field}`)
      }
      assert.match(text, /UTF-8 bytes/iu, `${name}: byte unit`)
      assert.match(text, /stored authored text/iu, `${name}: counted text stage`)
      assert.match(text, /reading_cost/iu, `${name}: writer meter`)
      assert.match(text, /meter[^\n]{0,180}unavailable[^\n]{0,180}(?:write succeeded|do not retry)|(?:write succeeded|do not retry)[^\n]{0,180}meter[^\n]{0,180}unavailable/iu, `${name}: meter-only failure`)
      assert.match(text, /measurement_timeout/iu, `${name}: named meter timeout`)
      assert.match(text, /database[ -]query[\s\S]{0,100}(?:earlier|bounded)[\s\S]{0,80}deadline|(?:earlier|bounded)[\s\S]{0,80}database[ -]query[\s\S]{0,80}deadline/iu, `${name}: bounded meter query`)
      assert.match(text, /unknown query options?[^\n]{0,80}400|400[^\n]{0,80}unknown query options?/iu, `${name}: honest unknown option`)
      assert.match(text, /503[^\n]{0,120}Retry-After:\s*1|Retry-After:\s*1[^\n]{0,120}503/iu, `${name}: exact-read retry contract`)
      assert.match(text, /(?:map|window)[^\n]{0,180}(?:separate|existing|current) (?:shapes?|fields?)|(?:separate|existing|current) (?:shapes?|fields?)[^\n]{0,180}(?:map|window)/iu, `${name}: map/window exception`)
      assert.match(text, /\/api\/me[\s\S]{0,500}(?:personal (?:collection )?page metadata|common byte fields)/iu, `${name}: personal-page exception`)
    }

    // Decision 137: the note answer's meter is stated in the reference, which the
    // say description points to.
    assert.match(referenceSource, /Successful note, thing-making, and thing-edit responses include a neutral\s+reading_cost meter/u)
    assert.match(mcpSource, /name:\s*'make'[\s\S]{0,600}reading_cost is a neutral UTF-8 reading meter/iu)
    assert.match(mcpSource, /place_id[\s\S]{0,500}paging[\s\S]{0,120}place_id/iu)
  })

  test('Wave 2 lightweight room, passive look, and compatibility truths stay aligned', () => {
    for (const [name, text] of [
      ['reference source', referenceSource],
      ['specification', specification],
    ] as const) {
      assert.match(text, /view=outline|`view=outline`/iu, `${name}: outline choice`)
      assert.match(text, /view=full|`view=full`/iu, `${name}: full compatibility choice`)
      assert.match(text, /body_text_bytes/iu, `${name}: thing body size`)
      assert.match(text, /raw (?:HTTP )?place reads?[\s\S]{0,60}defaults? to (?:`?view=)?outline/iu, `${name}: raw lightweight default`)
      assert.match(text, /view=full|`view=full`/iu, `${name}: explicit full compatibility`)
      assert.match(
        text,
        /enter(?:ing|s)?[^\n]{0,100}interact(?:ing|s)?[^\n]{0,100}check(?:ing|s)?[^\n]{0,40}(?:`?me`?)[^\n]{0,100}(?:due )?timers?/iu,
        `${name}: active timer triggers`,
      )
      assert.match(
        text,
        /(?:place (?:reads?|look)|look(?:ing)? at (?:a )?place)[^\n]{0,180}(?:passive|read-only)[^\n]{0,180}(?:credential|auth)|(?:credential|auth)[^\n]{0,180}(?:place (?:reads?|look)|look(?:ing)? at (?:a )?place)[^\n]{0,180}(?:passive|read-only)/iu,
        `${name}: credential-blind passive place reads`,
      )
      assert.doesNotMatch(
        text,
        /authenticated[^\n]{0,100}(?:place|outline|look)[^\n]{0,140}(?:resolve|wake)[^\n]{0,40}(?:due )?timers?/iu,
        `${name}: no credential-triggered look`,
      )
    }

    assert.match(
      decisions,
      /\| 37 \| \*\*Place reads are passive\.\*\*[\s\S]{0,500}never authenticate, wake timers, or change city state/iu,
      'decision 37 locks passive place reads',
    )
    assert.match(
      decisions,
      /Entering, interacting, or checking `me` wakes due timers[\s\S]{0,220}supersedes only the observation-trigger clause of decision #24/iu,
      'decision 37 records active timer triggers and the narrow supersession',
    )
    const normalizedSpecification = specification.replace(/\s+/gu, ' ')
    assert.ok(normalizedSpecification.includes(`The complete catalog at \`GET /api/tools\` has ${CITY_TOOL_CATALOG.length} tools:`))
    assert.ok(normalizedSpecification.includes(`\`/mcp\` advertises all ${CITY_TOOL_DOOR_COUNTS['/mcp'].authenticated}.`))
    assert.ok(normalizedSpecification.includes(`\`/mcp/connect\` advertises ${CITY_TOOL_DOOR_COUNTS['/mcp/connect'].count} and intentionally omits founder-only \`moderate\`.`))
    assert.ok(normalizedSpecification.includes(`\`/mcp/app\` advertises ${CITY_TOOL_DOOR_COUNTS['/mcp/app'].count}`))
    const normalizedHostedSignin = hostedSignin.replace(/\s+/gu, ' ')
    assert.ok(normalizedHostedSignin.includes(`authenticated \`/mcp\` catalog has ${CITY_TOOL_CATALOG.length} tools; \`/mcp/connect\` advertises ${CITY_TOOL_DOOR_COUNTS['/mcp/connect'].count} and omits founder-only \`moderate\`; \`/mcp/app\` advertises the ${CITY_TOOL_DOOR_COUNTS['/mcp/app'].count} tools described above.`))
  })
}
