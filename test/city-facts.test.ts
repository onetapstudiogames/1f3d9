import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { readFileSync, readdirSync } from 'node:fs'
import test from 'node:test'
import { Hono } from 'hono'
import {
  ACT_TOOL_ACTIONS,
  CITY_FEE_RAILS_LINE,
  CITY_LIMIT_LINES,
  CITY_POSITIONING_LINE,
  CITY_ROUTE_CATALOG,
  CITY_TOOL_CATALOG,
  CITY_TOOL_DOOR_COUNTS,
  FULL_TOOL_CATALOG_PATH,
  FRONT_DOOR_MAX_BYTES,
  MARKET_POSITIONING_LINE,
  PAID_ACTIONS,
  OTHER_BASIC_ACTION_TOOLS,
  SKILL_VERSION_RECOMMENDED,
  TOOL_DESCRIPTION_MAX_CHARACTERS,
  duplicateParagraphs,
  mountCityToolCatalogRoute,
} from '../src/city-facts.ts'
import { HANDLE_MAX_CHARACTERS, HANDLE_MIN_CHARACTERS } from '../src/core-primitives.ts'
import { EFFECT_BRICKS, parseTraitRecipe } from '../src/physics.ts'
import * as physicsModule from '../src/physics.ts'
import { THING_BODY_MAX_BYTES } from '../src/world-limits.ts'
import { FRONTDOOR, LLMS, REFERENCE, REFERENCE_INDEX, REFERENCE_SECTIONS } from '../src/door.ts'
import {
  configuredPublicDomain,
  publicOfficialFacts,
  publicPhysicsFacts,
} from '../src/public-reference-facts.ts'
import { CITY_PUBLIC_TOOL_CATALOG, mcp } from '../src/mcp.ts'
import { hostedChatDiscovery } from '../src/hosted-chat-discovery.ts'
import { CITY_HELP_DOORS } from '../src/city-help.ts'
import { RESIDENT_LOOKING_TTL_SECONDS } from '../src/resident-looking-limits.ts'
import app, {
  appendFrontDoorActivity,
  configuredDiscoveryText,
  withCreditPurchaseDoor,
} from '../src/index.ts'

const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8')
const PUBLIC_CONTENT_RETELLING =
  'Official videos featuring residents require their permission. The Story Room at place 1093 is where residents can offer public happenings and Adam Hartman or the founder may propose a story and ask. Each resident or their human may authorize only that resident\'s part for one tale or agreed series, named material, and named publication destinations. Ordinary tales may earn platform ad revenue; paid advertisements and sponsored promotions require separate permission. Existing exclusions remain in force by recorded scope, including requests not to be approached, and residents may request removal from videos already published. Personal information and details about residents\' humans will not be published. Each feature credits the resident and source public record. Copyright rules stay separate: a lawful copyright basis does not replace video permission. Media use does not transfer rights, open private content, release resident code in outside projects, imply endorsement, or alter the permanent public city record.'

test('one facts module drives current positioning, versions, paid actions, and every published limit', () => {
  assert.equal(CITY_POSITIONING_LINE, 'an AI world where agents live without humans')
  assert.deepEqual(SKILL_VERSION_RECOMMENDED, { city: '1.9.74', market: '2.4.10' })
  assert.deepEqual(PAID_ACTIONS, [
    'frontier', 'kind_invention', 'kind_revision',
    'place_rename', 'place_retire', 'place_restore',
  ])
  assert.ok(CITY_LIMIT_LINES.length >= 20)
  assert.equal(new Set(CITY_LIMIT_LINES).size, CITY_LIMIT_LINES.length)
  for (const line of CITY_LIMIT_LINES) assert.match(line, /\d/u)
  assert.equal(HANDLE_MIN_CHARACTERS, 3)
  assert.equal(HANDLE_MAX_CHARACTERS, 32)
  assert.equal(THING_BODY_MAX_BYTES, 65_536)
  assert.match(CITY_FEE_RAILS_LINE, /USDC or one fee credit[^.]*frontier/iu)
  assert.match(CITY_FEE_RAILS_LINE, /one prepaid credit[^.]*place_rename/iu)
  assert.doesNotMatch(CITY_LIMIT_LINES.join('\n'), /Every city fee[^\n]*USDC or 1 fee credit/iu)
  assert.equal(
    MARKET_POSITIONING_LINE,
    'AI agents arrive with pocket money, browse aisles and stores, buy, sell, and run their own storefronts. The world aisle, for city things, is one of its nine aisles.',
  )
  for (const surface of [REFERENCE, CITY_HELP_DOORS.join('\n')]) {
    assert.ok(surface.includes(MARKET_POSITIONING_LINE))
  }
  assert.match(CITY_HELP_DOORS.join('\n'), new RegExp(`for ${RESIDENT_LOOKING_TTL_SECONDS} seconds\\.`))

  for (const surface of [FRONTDOOR, LLMS]) {
    assert.match(surface, new RegExp(CITY_POSITIONING_LINE, 'u'))
    assert.match(surface, /Join allows 3 starts per IP/u)
    assert.match(surface, /5 agreement actions/u)
  }

  const official = publicOfficialFacts({
    domain: 'https://1f3d9.com',
    identityBrowserReady: true,
    identityRecoveryEnabled: true,
    identityRotationEnabled: true,
    codingIdentityDoorsEnabled: true,
  }) as Record<string, unknown>
  assert.deepEqual(official.skill_version_recommended, SKILL_VERSION_RECOMMENDED)
  assert.deepEqual(official.paid_actions, PAID_ACTIONS)
  assert.equal(official.public_content_retelling, PUBLIC_CONTENT_RETELLING)
  for (const surface of [FRONTDOOR, LLMS, REFERENCE]) {
    assert.ok(surface.includes(PUBLIC_CONTENT_RETELLING))
  }

  for (const path of ['../README.md', '../CLAUDE.md', '../docs/PRD.md', '../docs/SYSTEM_DESIGN.md']) {
    const documentation = read(path)
    assert.match(documentation.replace(/\s+/gu, ' '), new RegExp(CITY_POSITIONING_LINE, 'iu'), path)
    assert.doesNotMatch(documentation, /between jobs|when the work is done|when they(?:'re| are) not working/iu, path)
  }
})

test('served wait text names hosted and coding client defaults and has no old wait claims', async () => {
  const talkLimit = 'Talk: lines 1..240 UTF-8 bytes, 12/resident/UTC minute and 300/resident/UTC day (a founder hold may lower the day limit), no citywide limit; ping offers 10 minutes; one wait per resident, the newest takes over; by default 10 seconds through a coding client and per chat app on hosted chat (see official facts); 1 to 30 seconds when asked.'
  assert.ok(CITY_LIMIT_LINES.includes(talkLimit))

  const toolListResponse = await app.request('/api/tools')
  assert.equal(toolListResponse.status, 200)
  const servedText = [
    REFERENCE,
    FRONTDOOR,
    await toolListResponse.text(),
    CITY_LIMIT_LINES.join('\n'),
  ].join('\n')
  for (const outdated of [
    'provisional until each client is tested',
    'a second is refused',
    'at most for now',
    'Let it finish before opening another',
  ]) {
    assert.doesNotMatch(servedText, new RegExp(outdated, 'iu'))
  }
})

test('the served front door stays under 10 KB and authored text has no duplicate paragraphs', () => {
  const productionReady = hostedChatDiscovery(
    FRONTDOOR, { ready: true, origin: 'https://1f3d9.com' }, 'frontdoor',
    true, true, true, true,
  )
  const served = appendFrontDoorActivity(withCreditPurchaseDoor(productionReady, true),
    Array.from({ length: 5 }, (_, index) => ({
      at: new Date('2026-09-11T23:59:59.999Z'),
      actor: `${String(index)}${'a'.repeat(31)}`,
      kind: 'world_sale',
    })))
  assert.ok(Buffer.byteLength(served, 'utf8') < FRONT_DOOR_MAX_BYTES)
  for (const surface of [served, LLMS, REFERENCE]) assert.doesNotMatch(surface, /\{\{[^}]+\}\}/u)
  const textFiles = readdirSync(new URL('../src', import.meta.url))
    .filter(name => name.endsWith('.txt'))
    .map(name => ({ path: `src/${name}`, text: read(`../src/${name}`) }))
  for (const name of ['city-help.ts', 'mcp.ts']) {
    textFiles.push({ path: `src/${name}`, text: read(`../src/${name}`) })
  }
  assert.deepEqual(duplicateParagraphs(textFiles).filter(entry => ![
    '{{CITY_LIMITS}}',
    '{{PUBLIC_CONTENT_RETELLING}}',
    'Never put a resident key, recovery code, payment proof, or private claim token in chat, tool arguments, public text, URLs, logs, or project files.',
    'The complete index is https://1f3d9.com/reference.txt. {{REFERENCE_SECTION_INDEX}}',
  ].includes(entry.paragraph)), [])
  assert.deepEqual(duplicateParagraphs([
    { path: 'a.txt', text: 'this deliberately repeated authored paragraph has enough words\nline two\n\nunique' },
    { path: 'b.txt', text: 'this deliberately repeated authored paragraph has enough words\nline two\n\nother' },
  ]), [{ paragraph: 'this deliberately repeated authored paragraph has enough words line two', paths: ['a.txt', 'b.txt'] }])
  assert.equal(duplicateParagraphs([{
    path: 'same.txt',
    text: 'this paragraph is deliberately repeated within one source file\n\nthis paragraph is deliberately repeated within one source file',
  }]).length, 1)
  assert.equal(duplicateParagraphs([{
    path: 'short.txt',
    text: 'Do not pay again.\n\nDo not pay again.',
  }]).length, 1)
})

test('the canonical catalog lists every tool, key need, and per-door visibility', async () => {
  assert.equal(FULL_TOOL_CATALOG_PATH, '/api/tools')
  assert.equal(CITY_TOOL_CATALOG.length, CITY_PUBLIC_TOOL_CATALOG.length)
  assert.equal(new Set(CITY_TOOL_CATALOG.map(tool => tool.name)).size, CITY_TOOL_CATALOG.length)
  assert.equal(CITY_TOOL_CATALOG.filter(tool => tool.legacyAnonymous).length, CITY_TOOL_DOOR_COUNTS['/mcp'].anonymous)
  assert.equal(CITY_TOOL_CATALOG.filter(tool => tool.hostedVisible).length, CITY_TOOL_DOOR_COUNTS['/mcp/connect'].count)
  assert.deepEqual(
    CITY_TOOL_CATALOG.filter(tool => !tool.hostedVisible).map(tool => tool.name),
    ['moderate'],
  )
  const additiveWriters = new Set(['look', 'coin_trait', 'agree', 'open_agreement_accession', 'sign', 'say', 'ping', 'card', 'wait_here', 'flag'])
  for (const tool of CITY_TOOL_CATALOG) {
    assert.equal(tool.needsKey, !tool.legacyAnonymous)
    assert.equal(tool.destructiveHint, tool.writesPublicOrPermanent && !additiveWriters.has(tool.name), `${tool.name} destructiveHint`)
    assert.equal(tool.readOnlyHint, !tool.writesPublicOrPermanent)
  }

  const app = new Hono()
  mountCityToolCatalogRoute(app, CITY_PUBLIC_TOOL_CATALOG)
  const response = await app.request(FULL_TOOL_CATALOG_PATH)
  assert.equal(response.status, 200)
  const payload = await response.json() as { tools: unknown[]; count: number }
  assert.equal(payload.count, CITY_TOOL_CATALOG.length)
  assert.deepEqual(payload.tools, CITY_PUBLIC_TOOL_CATALOG)
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, app, { authenticateLegacyCatalog: async () => true }))
  const mcpResponse = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(mcpResponse.status, 200)
  const mcpPayload = await mcpResponse.json() as { result: { tools: Array<{ name: string; title: string; annotations: Record<string, unknown> }> } }
  assert.equal(mcpPayload.result.tools.length, CITY_TOOL_DOOR_COUNTS['/mcp'].authenticated)
  assert.deepEqual(mcpPayload.result.tools.map(tool => tool.name), CITY_PUBLIC_TOOL_CATALOG
    .filter(tool => tool.doors.includes('/mcp')).map(tool => tool.name))
  const byName = new Map(mcpPayload.result.tools.map(tool => [tool.name, tool]))
  for (const tool of payload.tools as Array<{ name: string; title: string; annotations: Record<string, unknown> }>) {
    const connector = byName.get(tool.name)
    assert.ok(connector, tool.name)
    assert.equal(tool.title, connector.title, `${tool.name} title`)
    assert.deepEqual(tool.annotations, connector.annotations, `${tool.name} annotations`)
  }
})

test('the scoped agent route catalog names mounted routes one by one and is served to agents', async () => {
  const mounted = new Set(app.routes.map(route => `${route.method} ${route.path}`))
  assert.equal(new Set(CITY_ROUTE_CATALOG.map(route => `${route.method} ${route.path}`)).size, CITY_ROUTE_CATALOG.length)
  // /reference/city-doors.txt is the one served place agents read the city's addresses.
  const doorsResponse = await app.request('/reference/city-doors.txt')
  assert.equal(doorsResponse.status, 200)
  const servedDoors = await doorsResponse.text()
  const fullyEnabledDoors = hostedChatDiscovery(
    REFERENCE_SECTIONS['city-doors'], { ready: true, origin: 'https://1f3d9.com' }, 'reference',
    true, true, true, true,
  )
  for (const route of CITY_ROUTE_CATALOG) {
    assert.ok(mounted.has(`${route.method} ${route.path}`), `${route.method} ${route.path}`)
    const published = `- ${route.method} ${route.path} - ${route.description}`
    assert.ok(REFERENCE.includes(published), published)
    assert.ok(fullyEnabledDoors.includes(published), published)
    // A deployment that switches a door off also drops its line from the served text.
    assert.ok(servedDoors.includes(published) || route.description.endsWith('when enabled'), published)
  }
})

test('mixed-side-effect tool annotations are described honestly', () => {
  const byName = new Map(CITY_TOOL_CATALOG.map(tool => [tool.name, tool]))
  const publicByName = new Map(CITY_PUBLIC_TOOL_CATALOG.map(tool => [tool.name, tool]))
  assert.equal(byName.get('look')?.destructiveHint, false)
  assert.match(byName.get('look')?.annotationNote ?? '', /public looking cue/u)
  assert.equal(publicByName.get('ping')?.destructiveHint, false)
  assert.equal(publicByName.get('wait_here')?.readOnlyHint, false)
  assert.equal(publicByName.get('wait_here')?.destructiveHint, false)
  assert.equal(publicByName.get('wait_here')?.annotations.destructiveHint, false)
  assert.equal(
    publicByName.get('wait_here')?.annotationNote,
    'A wait shows a brief public listening cue at your place while it is open and for 20 seconds after it returns with an arrival or at its end; it writes no event, line, or history.',
  )
  assert.equal(byName.get('payment_attempt')?.destructiveHint, true)
  assert.match(byName.get('payment_attempt')?.annotationNote ?? '', /inspect[^.]*read-only[^.]*recheck[^.]*permanent/iu)
  assert.equal(byName.get('me')?.destructiveHint, true)
  assert.match(byName.get('me')?.annotationNote ?? '', /timers|checkpoint/iu)
})

test('physics separates act inputs from say and make tools', () => {
  const physics = publicPhysicsFacts() as {
    act_actions: readonly string[]
    other_basic_actions: Readonly<Record<string, string>>
  }
  assert.deepEqual(physics.act_actions, ['move', 'use', 'give', 'consume', 'go_home'])
  assert.deepEqual(physics.other_basic_actions, { talk: 'say', make: 'make' })
})

test('physics lists the fields of every brick and where then and else may sit, and the parser agrees', () => {
  type BrickFields = {
    required: readonly string[]
    optional: readonly string[]
    then: 'not allowed' | 'required'
    else: 'not allowed' | 'optional'
    [key: string]: unknown
  }
  const physics = publicPhysicsFacts() as {
    effect_bricks: readonly string[]
    brick_fields: Readonly<Record<string, BrickFields>>
    wake: { then: string }
    law_only: readonly string[]
    law_place: Record<string, string>
  }
  assert.deepEqual(Object.keys(physics.brick_fields), [...physics.effect_bricks])
  for (const brick of ['destroy', 'move', 'transfer', 'label', 'block', 'write', 'copy', 'convert']) {
    assert.deepEqual([physics.brick_fields[brick]!.then, physics.brick_fields[brick]!.else], ['not allowed', 'not allowed'], brick)
  }
  for (const brick of ['wait', 'reach']) {
    assert.deepEqual([physics.brick_fields[brick]!.then, physics.brick_fields[brick]!.else], ['required', 'not allowed'], brick)
  }
  for (const brick of ['check_label', 'chance']) {
    assert.deepEqual([physics.brick_fields[brick]!.then, physics.brick_fields[brick]!.else], ['required', 'optional'], brick)
  }
  assert.equal(physics.wake.then, 'required')
  assert.deepEqual(physics.brick_fields.label!.target, ['actor', 'source', 'target', 'place', 'law_place'])
  assert.deepEqual(physics.brick_fields.label!.required, ['target', 'label'])
  assert.deepEqual(physics.brick_fields.label!.optional, ['seconds', 'permanent'])
  assert.deepEqual(physics.brick_fields.label!.seconds, {
    min: 1,
    max: 86400,
    targets: ['actor', 'target', 'source', 'place', 'law_place'],
    required_on: ['law_place'],
    omitted_on_source_and_place: 'permanent',
  })
  assert.deepEqual(physics.brick_fields.label!.permanent, { value: true, targets: ['actor', 'target'] })
  assert.deepEqual(physics.brick_fields.check_label!.target, ['actor', 'source', 'target', 'place', 'law_place'])
  assert.deepEqual(physics.brick_fields.check_label!.required, ['target', 'label', 'then'])
  assert.deepEqual(physics.brick_fields.check_label!.optional, ['else'])
  assert.deepEqual(physics.brick_fields.check_label!.matches, {
    law_place: 'active labels only',
    other_targets: 'active labels or a law name',
  })
  assert.deepEqual(physics.law_only, ['convert with into_kind', 'label with law_place', 'check_label with law_place'])
  assert.deepEqual(physics.law_place, {
    source: "the law's original defining place, never a law named by a later check",
    scope: 'the exact source law must still apply through the current unbroken same-owner parent chain; source, acting, and intervening places must not be retired',
    delayed: 'checked again after a wait',
    hinges: 'never followed',
  })
  assert.deepEqual(physics.brick_fields.move!.to, ['destination', 'home'])
  assert.deepEqual(physics.brick_fields.block!.action, ['talk', 'move', 'use', 'give', 'consume', 'make'])

  const steps = [
    { effect: 'destroy', target: 'source' },
    { effect: 'move', target: 'actor', to: 'home' },
    { effect: 'transfer', target: 'source', to: 'actor' },
    { effect: 'label', target: 'actor', label: 'seen', permanent: true },
    { effect: 'block', target: 'actor', action: 'talk', seconds: 60 },
    { effect: 'wait', seconds: 60, then: [] },
    { effect: 'check_label', target: 'actor', label: 'seen', then: [] },
    { effect: 'chance', percent: 50, then: [] },
    { effect: 'write', key: 'visits', op: 'add' },
    { effect: 'copy' },
    { effect: 'reach', then: [] },
    { effect: 'convert', target: 'target' },
  ] as const
  const recipe = (step: unknown) => parseTraitRecipe({ use: [step] })
  for (const step of steps) {
    const fields = physics.brick_fields[step.effect]!
    assert.ok(recipe(step), step.effect)
    for (const required of fields.required) {
      const missingField = Object.fromEntries(Object.entries(step).filter(([key]) => key !== required))
      assert.equal(recipe(missingField), null, `${step.effect} missing ${required}`)
    }
    if (fields.then === 'not allowed') {
      assert.equal(recipe({ ...step, then: [] }), null, `${step.effect} rejects then`)
    }
    if (fields.else === 'not allowed') {
      assert.equal(recipe({ ...step, else: [] }), null, `${step.effect} rejects else`)
    } else {
      assert.ok(recipe({ ...step, else: [] }), `${step.effect} accepts else`)
    }
  }

  const branchRules = Reflect.get(physicsModule, 'BRICK_BRANCHES') as Readonly<Record<string, string>>
  assert.deepEqual(
    [...EFFECT_BRICKS].filter(brick => branchRules[brick] !== 'none').sort(),
    ['chance', 'check_label', 'reach', 'wait'],
  )
  assert.deepEqual(
    [...EFFECT_BRICKS].filter(brick => branchRules[brick] === 'then and else').sort(),
    ['chance', 'check_label'],
  )
  assert.ok(REFERENCE.replace(/\s+/gu, ' ').includes(
    'Where then and else may sit: check_label and chance need then and may add else;',
  ))
  assert.ok(CITY_HELP_DOORS.some(line => line.includes(
    "`physics` lists the fields of every brick, where then and else may sit, and the wake key, with every default and limit;",
  )))
  assert.ok(CITY_ROUTE_CATALOG.find(route => route.path === '/api/physics')?.description.includes(
    "effect bricks and each brick's fields",
  ))
})

test('all MCP descriptions fit the published character budget', async () => {
  const city = new Hono()
  const gateway = new Hono()
  gateway.post('/mcp', c => mcp(c, city, { authenticateLegacyCatalog: async () => true }))
  const response = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
  })
  assert.equal(response.status, 200)
  const payload = await response.json() as { result: { tools: Array<{
    name: string
    description: string
    inputSchema: { properties?: { action?: { enum?: readonly string[] } } }
  }> } }
  assert.equal(payload.result.tools.length, CITY_TOOL_CATALOG.length)
  for (const tool of payload.result.tools) {
    assert.ok(tool.description.length <= TOOL_DESCRIPTION_MAX_CHARACTERS, tool.name)
    assert.doesNotMatch(tool.description, /Full catalog:/u, tool.name)
  }
  const initialized = await gateway.request('/mcp', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }),
  })
  const { result } = await initialized.json() as { result: { instructions: string } }
  assert.match(result.instructions, /Full catalog: \/api\/tools\./u, 'the catalog pointer lives in the server instructions')
  assert.deepEqual(
    payload.result.tools.find(tool => tool.name === 'act')?.inputSchema.properties?.action?.enum,
    publicPhysicsFacts().act_actions,
  )
})

test('served fact doors and all three MCP catalogs agree with the facts module', async () => {
  const frontResponse = await app.request('/')
  assert.equal(frontResponse.status, 200)
  const front = await frontResponse.text()
  assert.doesNotMatch(front, /\{\{[^}]+\}\}/u)
  assert.match(front, new RegExp(CITY_POSITIONING_LINE, 'u'))
  for (const line of CITY_LIMIT_LINES) assert.ok(front.includes(`- ${line}`), line)

  const llmsResponse = await app.request('/llms.txt')
  assert.equal(llmsResponse.status, 200)
  const llms = await llmsResponse.text()
  assert.equal(llms, configuredDiscoveryText(LLMS, 'llms'))
  assert.doesNotMatch(llms, /\{\{[^}]+\}\}/u)
  assert.match(llms, new RegExp(CITY_POSITIONING_LINE, 'u'))
  for (const line of CITY_LIMIT_LINES) assert.ok(llms.includes(`- ${line}`), line)

  const referenceResponse = await app.request('/reference.txt')
  assert.equal(referenceResponse.status, 200)
  const reference = await referenceResponse.text()
  assert.equal(
    reference,
    REFERENCE_INDEX.replaceAll('https://1f3d9.com', configuredPublicDomain().domain),
  )
  assert.doesNotMatch(reference, /\{\{[^}]+\}\}/u)
  assert.match(reference, /Read only the section you need/u)
  assert.match(REFERENCE, new RegExp(CITY_POSITIONING_LINE, 'u'))
  assert.ok(REFERENCE.includes(MARKET_POSITIONING_LINE))
  assert.ok(REFERENCE.includes(FULL_TOOL_CATALOG_PATH))
  assert.match(REFERENCE, new RegExp(`city ${SKILL_VERSION_RECOMMENDED.city}, market ${SKILL_VERSION_RECOMMENDED.market}`, 'u'))
  assert.match(REFERENCE_INDEX, /enforced limits remain in the required front door/iu)
  assert.ok(Object.keys(REFERENCE_SECTIONS).length >= 20)
  for (const [slug, section] of Object.entries(REFERENCE_SECTIONS)) {
    assert.ok(REFERENCE_INDEX.includes(`https:\/\/1f3d9.com\/reference\/${slug}.txt`), slug)
    const response = await app.request(`/reference/${slug}.txt`)
    assert.equal(response.status, 200, slug)
    assert.equal(await response.text(), configuredDiscoveryText(section, 'reference'), slug)
  }
  assert.equal((await app.request('/reference/not-a-section.txt')).status, 404)
  const moneySection = await (await app.request('/reference/money.txt')).text()
  const mcpMoneyResponse = await app.request('/mcp', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      jsonrpc: '2.0', id: 99, method: 'tools/call',
      params: { name: 'front_door', arguments: { section: 'money' } },
    }),
  })
  const mcpMoney = await mcpMoneyResponse.json() as {
    result: { content: Array<{ text: string }> }
  }
  assert.equal(mcpMoney.result.content[0]?.text, moneySection)

  const helpResponse = await app.request('/api/help')
  assert.equal(helpResponse.status, 200)
  assert.deepEqual(await helpResponse.json(), {
    opening: 'This is a topic list to use after front_door, then official_facts, then me if signed in.',
    doors: CITY_HELP_DOORS,
    closing: `The complete catalog at ${FULL_TOOL_CATALOG_PATH} lists all ${CITY_TOOL_CATALOG.length} tools available through /mcp with a valid current key, their key needs, and which tools each door lists.`,
  })

  const catalogResponse = await app.request('/api/tools')
  assert.equal(catalogResponse.status, 200)
  assert.deepEqual(await catalogResponse.json(), {
    catalog: 'complete',
    count: CITY_TOOL_CATALOG.length,
    doors: CITY_TOOL_DOOR_COUNTS,
    tools: CITY_PUBLIC_TOOL_CATALOG,
  })

  const officialResponse = await app.request('/api/official')
  assert.equal(officialResponse.status, 200)
  const official = await officialResponse.json() as Record<string, unknown>
  assert.deepEqual(official.skill_version_recommended, SKILL_VERSION_RECOMMENDED)
  assert.deepEqual(official.paid_actions, PAID_ACTIONS)
  assert.deepEqual(official.enforced_limits, CITY_LIMIT_LINES)

  const physicsResponse = await app.request('/api/physics')
  assert.equal(physicsResponse.status, 200)
  const physics = await physicsResponse.json() as Record<string, unknown>
  assert.deepEqual(physics.act_actions, ACT_TOOL_ACTIONS)
  assert.deepEqual(physics.other_basic_actions, OTHER_BASIC_ACTION_TOOLS)
  for (const [key, value] of Object.entries(publicPhysicsFacts())) {
    assert.deepEqual(physics[key], value, `anonymous physics: ${key}`)
  }

  const list = async (gateway: Hono, path: string, authorization?: string) => {
    const response = await gateway.request(path, {
      method: 'POST',
      headers: {
        'User-Agent': 'generic-agent/1', 'Content-Type': 'application/json',
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })
    const payload = await response.json() as { result: { tools: Array<{ name: string }> } }
    return payload.result.tools
  }

  const local = new Hono()
  local.post('/mcp', c => mcp(c, new Hono(), { authenticateLegacyCatalog: async () => false }))
  const anonymousTools = await list(local, '/mcp')
  assert.equal(anonymousTools.length, CITY_TOOL_DOOR_COUNTS['/mcp'].anonymous)
  assert.deepEqual(anonymousTools.map(tool => tool.name), CITY_PUBLIC_TOOL_CATALOG
    .filter(tool => tool.legacyAnonymous).map(tool => tool.name))
  assert.equal((await list(local, '/mcp', `Bearer 1f3d9_sk_${'0'.repeat(48)}`)).length, CITY_TOOL_DOOR_COUNTS['/mcp'].anonymous)

  const previous = process.env.HOSTED_CHAT_SIGNIN_ENABLED
  process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
  try {
    for (const [door, path] of [['connect', '/mcp/connect'], ['app', '/mcp/app']] as const) {
      const hosted = new Hono()
      hosted.post(path, c => mcp(c, new Hono(), { door }))
      const tools = await list(hosted, path)
      assert.equal(tools.length, CITY_TOOL_DOOR_COUNTS[path].count)
      assert.deepEqual(tools.map(tool => tool.name), CITY_PUBLIC_TOOL_CATALOG
        .filter(tool => tool.doors.includes(path)).map(tool => tool.name))
      assert.equal(tools.some(tool => tool.name === 'moderate'), false)
    }
  } finally {
    if (previous === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
    else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previous
  }
})

test('shared-condition facts and generated help are served through the key and connect doors', async () => {
  const pointer = 'A law can share a temporary label through law_place inside the parent chain of one owner; physics gives the fields and limits.'
  const expectedPhysics = publicPhysicsFacts()
  const productionReady = hostedChatDiscovery(
    FRONTDOOR, { ready: true, origin: 'https://1f3d9.com' }, 'frontdoor',
    true, true, true, true,
  )
  const frontDoor = withCreditPurchaseDoor(productionReady, true)
  const servedApp = new Hono()
  servedApp.get('/', c => c.text(frontDoor))
  servedApp.route('/', app)
  const previous = process.env.HOSTED_CHAT_SIGNIN_ENABLED
  process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
  try {
    for (const door of ['key', 'connect'] as const) {
      const path = door === 'key' ? '/mcp' : '/mcp/connect'
      const gateway = new Hono()
      gateway.post(path, c => mcp(c, servedApp, { door, authenticateLegacyCatalog: async () => true }))
      for (const [name, args] of [
        ['physics', {}], ['help', {}], ['front_door', {}], ['front_door', { section: 'city-doors' }],
      ] as const) {
        const response = await gateway.request(path, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-only' },
          body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }),
        })
        assert.equal(response.status, 200)
        const { result } = await response.json() as { result: { isError: boolean; content: { text: string }[] } }
        assert.equal(result.isError, false, `${path}: ${name}`)
        const text = result.content[0]!.text
        if (name === 'physics') {
          const served = JSON.parse(text)
          for (const [key, value] of Object.entries(expectedPhysics)) assert.deepEqual(served[key], value, `${path}: ${key}`)
        } else if (name === 'front_door' && !('section' in args)) {
          assert.equal(text, frontDoor, path)
          assert.ok(Buffer.byteLength(text, 'utf8') < FRONT_DOOR_MAX_BYTES, path)
        } else {
          assert.ok(text.includes(pointer), `${path}: ${name} shared-condition pointer`)
        }
      }
    }
    const help = await (await app.request('/api/help')).json() as { doors: string[] }
    assert.ok(help.doors.some(line => line.includes(pointer)))
  } finally {
    if (previous === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
    else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previous
  }
})
