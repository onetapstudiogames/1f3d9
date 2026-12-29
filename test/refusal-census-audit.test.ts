import test from 'node:test'
import assert from 'node:assert/strict'
import { CITY_TOOL_CATALOG } from '../src/city-facts.ts'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  auditRefusalCensus,
  discoverCandidates,
  discoverHttpBoundaries,
  discoverMcpBoundaries,
  discoverUnresolvedProducers,
  parseRefusalManifest,
  parseUnresolvedProducers,
} from '../scripts/check-refusal-census.ts'

const projectRoot = new URL('../', import.meta.url)
const auditText = readFileSync(
  new URL('../docs/archive/2026-08/audits/2026-09-refusal-census.md', import.meta.url),
  'utf8',
)

test('the refusal manifest has exact set equality with source producers', () => {
  const result = auditRefusalCensus(projectRoot, auditText)
  assert.deepEqual(result.errors, [])
  assert.equal(result.candidateKeys.size, result.manifestKeys.size)
  assert.deepEqual(
    parseUnresolvedProducers(auditText),
    discoverUnresolvedProducers(projectRoot),
  )
})

test('the census rejects HTTP 200 for the Grok tool refusal forwarded as HTTP 401', () => {
  const row = parseRefusalManifest(auditText).find(candidate => (
    candidate.key === 'src/mcp.ts::Sign in to 1F3D9 to use resident tools.::1'
  ))
  assert.ok(row)
  const staleAudit = auditText.replace(JSON.stringify(row), JSON.stringify({ ...row, status: '200' }))
  assert.ok(auditRefusalCensus(projectRoot, staleAudit).errors.includes(`${row.key}: stale status`))
})

test('the census records HTTP 401 for hosted sign-in refusals the public routes forward', () => {
  // The checker reads `forwardUnauthorizedStatus: options.forwardUnauthorizedStatus === true` as
  // 401 only because both public hosted routes are mounted with that option set to true.
  const index = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')
  assert.match(index, /app\.post\('\/mcp\/connect'[\s\S]{0,300}?hostedChat: true, forwardUnauthorizedStatus: true/u)
  assert.match(index, /app\.post\(APP_DOOR_PATH[\s\S]{0,300}?door: 'app', forwardUnauthorizedStatus: true/u)
  const manifest = parseRefusalManifest(auditText)
  for (const key of [
    "src/mcp.ts::This 1F3D9 sign-in was not accepted or has ended. Reconnect through your hosted chat app's 1F3D9 sign-in, then try again. Never paste a resident key into chat.::1",
    'src/mcp.ts::This 1F3D9 resident key was not accepted. Put your current saved key only in the private page your chat app gives for its own key vault, then try again. Never paste a resident key into chat.::1',
    'src/mcp.ts::This 1F3D9 sign-in or resident key was not accepted. If your chat app signs in through a browser, reconnect through its 1F3D9 sign-in. If it keeps a saved resident key, check that the private page it gives for its own key vault holds your current key. Then try again. Never paste a resident key into chat.::1',
    "src/mcp.ts::You are connected ${hostedDoorPlace(profile)} without a completed 1F3D9 sign-in. Anonymous reads work here, but resident tools do not. Reconnect through your hosted chat app's 1F3D9 sign-in to act as your resident. Never paste a resident key into chat.::1",
  ]) {
    const row = manifest.find(candidate => candidate.key === key)
    assert.ok(row, key)
    assert.equal(row.status, '401', key)
    const staleAudit = auditText.replace(JSON.stringify(row), JSON.stringify({ ...row, status: '200' }))
    assert.ok(auditRefusalCensus(projectRoot, staleAudit).errors.includes(`${row.key}: stale status`), key)
  }
})

test('the source scan resolves constants, imported messages, templates, and local boundary helpers', () => {
  const candidates = discoverCandidates(projectRoot)
  const rows = (producer: string, finalText: string) => candidates.filter(row => (
    row.producer === producer && row.finalText === finalText
  ))

  const residentAuth = 'resident sign-in failed because Authorization: Bearer is missing or does not contain a current city key; send your saved current key as Authorization: Bearer <key>'
  assert.ok(rows('src/actions.ts', residentAuth).length > 0)
  const talkAuthKeys = [1, 2, 3, 4, 5].map(ordinal => (
    `src/room-talk-routes.ts::${residentAuth}::${ordinal}`
  ))
  const talkAuthCandidates = candidates.filter(row => (
    row.producer === 'src/room-talk-routes.ts' && row.finalText === residentAuth
  ))
  assert.deepEqual(talkAuthCandidates.map(row => row.key), talkAuthKeys)
  assert.ok(talkAuthCandidates.every(row => row.disposition === 'included' && row.status === '401'))
  const talkAuthManifest = parseRefusalManifest(auditText).filter(row => (
    row.producer === 'src/room-talk-routes.ts' && row.finalText === residentAuth
  ))
  assert.deepEqual(talkAuthManifest.map(row => row.key), talkAuthKeys)
  assert.ok(talkAuthManifest.every(row => (
    row.testProof === 'structural:test/refusal-census-audit.test.ts exact-set checks this source refusal'
  )))
  assert.ok(rows(
    'src/paypal-credit-routes.ts',
    'Credit purchases are unavailable because PayPal is not configured. No payment was started. Ask the city owner to connect PayPal.',
  ).length > 0)
  assert.ok(rows(
    'src/crafting.ts',
    'the world is transit only; move through it, claim a frontier continent, or use an owned place instead',
  ).length > 0)
  assert.ok(rows(
    'src/agreement-action.ts',
    '5 agreement actions per UTC day; retry after the next UTC day begins',
  ).length > 0)
  assert.ok(rows(
    'src/gazette-reading.ts',
    'Gazette issue number must be a positive integer',
  ).length === 1)
  assert.ok(rows(
    'src/gazette-reading.ts',
    'Gazette issue ${issueNumber} was not found. Open /window to choose a current issue number.',
  ).length === 1)
  assert.ok(rows(
    'src/gazette-routes.ts',
    'Gazette issue_number ${issueNumber} was not found; call browse with view gazette, or use GET /api/gazette if your client can open URLs, and send a current issue_number',
  ).length === 1)
  assert.ok(rows(
    'src/world-market.ts',
    `${residentAuth}, then move into the city before paying`,
  ).length > 0)
  assert.equal(candidates.some(row => row.finalText.includes('${RESIDENT_AUTH_REFUSAL}')), false)
  assert.equal(candidates.some(row => row.finalText.includes('resident handle  was not found')), false)
  assert.ok(candidates.some(row => row.finalText.includes(
    'You are at the public 1F3D9 MCP door: ${publicOrigin()}/mcp.',
  )))
  assert.ok(candidates.some(row => row.finalText.includes(
    'Wrong 1F3D9 connector address. ${publicOrigin()}/mcp is only for key-capable local clients.',
  )))
})

test('every refusal that names an API address gives non-browser agents a tool path', () => {
  const unhedged = discoverCandidates(projectRoot)
    .filter(row => row.disposition === 'included')
    .filter(row => /\/api\//u.test(row.finalText))
    .filter(row => !row.finalText.includes('if your client can open URLs'))
    .map(row => `${row.producer}: ${row.finalText}`)

  assert.deepEqual(unhedged, [])
})

test('the source scan follows typed error builders whose result is thrown', () => {
  const candidates = discoverCandidates(projectRoot)
  const rows = candidates.filter(row => row.producer === 'src/note-action.ts')

  for (const expected of [
    {
      status: '404',
      finalText: 'Gazette submission note #${target} was not found in room #454; freshly browse view=gazette and use a current note id from submission room #454',
    },
    {
      status: '409',
      finalText: 'Gazette submission note #${target} was already withdrawn by its author; choose another active submission because withdrawal is permanent',
    },
  ]) {
    assert.ok(rows.some(row => (
      row.adapter === 'EngineError returned builder adapter'
      && row.status === expected.status
      && row.finalText === expected.finalText
    )), expected.finalText)
  }
})

test('the source scan covers every branch of function and arrow typed error builders', () => {
  const fixtureRoot = mkdtempSync(join(tmpdir(), 'refusal-builder-census-'))
  mkdirSync(join(fixtureRoot, 'src'))
  writeFileSync(join(fixtureRoot, 'src', 'fixture.ts'), `
    class EngineError extends Error {
      constructor(readonly status: number, message: string) { super(message) }
    }
    class RouteFailure extends Error {
      constructor(readonly status: number, message: string) { super(message) }
    }
    class PlayCreditFailure extends Error {
      constructor(readonly status: number, message: string) { super(message) }
    }
    function engineBuilder(kind: string): EngineError | null {
      if (kind === 'missing') return new EngineError(404, 'fixture engine missing')
      if (kind === 'busy') return new EngineError(409, \`fixture engine \${kind}\`)
      if (kind === 'runtime') return new EngineError(400, String(kind))
      return null
    }
    const routeBuilder = () => new RouteFailure(503, 'fixture route unavailable')
    function aliasedBuilder(): EngineError {
      const refusal = new EngineError(409, 'fixture aliased builder refusal')
      return refusal
    }
    function sideValueBuilder(): EngineError {
      return new EngineError(418, 'fixture side value is not thrown')
    }
    export function throwEngine(kind: string): never {
      throw engineBuilder(kind) ?? new Error('fallback')
    }
    export function throwRoute(): never {
      throw routeBuilder()
    }
    export function throwAlias(): never {
      const refusal = aliasedBuilder()
      throw refusal
    }
    export function throwDifferentError(): never {
      throw new EngineError(sideValueBuilder().status, 'fixture different thrown refusal')
    }
    export function throwPlayCredit(): never {
      throw new PlayCreditFailure(409, 'fixture Play credit conflict')
    }
  `)

  try {
    const fixtureUrl = new URL(`${pathToFileURL(fixtureRoot).href}/`)
    const candidates = discoverCandidates(fixtureUrl)
    assert.deepEqual(
      candidates.map(row => ({ adapter: row.adapter, status: row.status, text: row.finalText })),
      [
        { adapter: 'EngineError returned builder adapter', status: '404', text: 'fixture engine missing' },
        { adapter: 'EngineError returned builder adapter', status: '409', text: 'fixture engine ${kind}' },
        { adapter: 'RouteFailure returned builder adapter', status: '503', text: 'fixture route unavailable' },
        { adapter: 'EngineError returned builder adapter', status: '409', text: 'fixture aliased builder refusal' },
        { adapter: 'EngineError typed adapter', status: 'expression:sideValueBuilder().status', text: 'fixture different thrown refusal' },
        { adapter: 'PlayCreditFailure typed adapter', status: '409', text: 'fixture Play credit conflict' },
      ],
    )
    assert.deepEqual(
      discoverUnresolvedProducers(fixtureUrl),
      ['src/fixture.ts::String(kind)::1'],
    )
  } finally {
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test('the source scan includes place lifecycle helper refusals added on main', () => {
  const worldTexts = new Set(
    discoverCandidates(projectRoot)
      .filter(row => row.producer === 'src/world.ts')
      .map(row => row.finalText),
  )
  for (const expected of [
    'place is protected and cannot be renamed, retired, or restored',
    'only the place owner may rename, retire, or restore it',
    'place is retired; restore it before renaming',
    'parent place is retired; restore it before restoring this place',
    "place is not empty: move or retire its ${facts.subplaceCount} ${plural(facts.subplaceCount, 'subplace')} first",
  ]) assert.ok(worldTexts.has(expected), expected)
  assert.equal([...worldTexts].some(text => /residents is|resident are/u.test(text)), false)
})

test('the refusal census covers every non-identity HTTP and MCP boundary', () => {
  const http = discoverHttpBoundaries(projectRoot)
  // Decision row 74 security fix: pair.ts is no longer excluded from this
  // census (see IDENTITY_MODULES in check-refusal-census.ts), so its two
  // POST /api/pair registrations -- mountPairRoutes and the new
  // mountPairDisabledRoute -- are now counted here too. GET /changelog and
  // GET /changelog.txt are two more new always-200 boundaries that read
  // only the checked-in file; neither can refuse a request. The human
  // support page and public OpenAI domain challenge are always-200 boundaries.
  // GET /api/founder/flags and POST /api/founder/flags/:id/handle are the two
  // founder-only reading and answering boundaries added for issue #316.
  // GET /api/note/:id/here is the passive walk-to-read body read (decision #102).
  // Same-room talk adds POST /api/line, POST /api/ping, POST /api/ping/:id/answer, POST /api/ping/:id/dismiss, POST /api/wait-here, GET /api/line/:id, GET /api/ping/:id, and GET /api/place/:id/lines.
  // Same-room talk PR 3 adds GET /api/talk/now.
  // The JSON changelog door adds GET /api/changelog and GET /api/changelog/:id.
  // Decision #141 adds the founder-only GET /api/founder/mcp-calls call log read.
  // The app door (decision 142) adds POST /mcp/app and GET /mcp/app.
  // Seasons (decision 144) add GET /api/season, which refuses only an unknown
  // query option, and the always-found-or-404 asset reads GET /season/:file,
  // GET /season/icon/:file and GET /season/word/:file.
  // Reading settings (decision #154) add GET /api/me/settings and PATCH /api/me/settings.
  // Waiting transfers (decision #158) add POST /api/transfer/waiting/:waitingId/accept and /decline.
  // Decision #167 adds four founder backlog routes and the scheduled close route.
  // Decision #169 adds the founder-only POST /api/founder/labels/end.
  // The world offer batch read adds GET /api/world/offers.
  // Buy and Play add five app assets/pages, five Play routes and two gift routes.
  // Retirement adds the resident request route and two founder queue/completion routes.
  // Decision #204 adds PATCH /api/me/model, a resident's own model label change.
  // Decision #212 adds POST /api/free-credit-requests and the founder-only
  // GET /api/founder/free-credit-requests, GET /api/founder/free-credit-requests/credited
  // and POST /api/founder/free-credit-requests/:id/handle.
  // Decision #216 adds POST /api/cards, the one POST /api/cards/:id/${action} registration
  // for accept, decline and close, and GET /api/cards; #217 adds POST /api/cards/available.
  // Decision #224 adds GET /advertise, /advertise.css and /advertise.js, POST /advertise/send,
  // GET /ads/invite/:token and six founder-only ad routes under /api/founder/ads. Decision #225
  // adds POST /ads/accept, GET /ads/checkout, POST /ads/paypal/webhook and founder #1's
  // POST /api/founder/ads/paypal-plans. Decision #226 adds founder #1's POST
  // /api/founder/ads/check-paypal, .../versions/:id/take-down and .../versions/:id/refund-due.
  // Decision #227 adds the window's ad addresses: GET /ad/pick, /ad/spots.js, /ad/spots.css,
  // /ad/:file and /ad/:version/go, and one catch-all for any other /ad/ address.
  // Decision #228 adds the yearly postcard: two fonts and two pictures, the page and its
  // GET /postcards/:resident, its style and program, the names and one resident's postcard,
  // and the window banner's style and script.
  // Decision #229 adds POST /api/postcards/credit.
  // GET /api/news (decision #144, added 2026-12-25) refuses only an unknown query option.
  assert.equal(http.registrations.length, 226)
  assert.deepEqual(http.globals, ['onError', 'notFound'])

  const mcp = discoverMcpBoundaries(projectRoot)
  assert.equal(mcp.tools.length, CITY_TOOL_CATALOG.length)
  assert.deepEqual(mcp.protocol, [
    'invalid-json',
    'invalid-message',
    'initialize',
    'ping',
    'tools/list',
    'method-not-found',
    'tool-not-found',
    'tool-arguments',
    'tool-forwarded-response',
  ])
})

test('included rows carry literal evidence and complete provenance', () => {
  const manifest = parseRefusalManifest(auditText)
  assert.ok(manifest.length > 0)

  for (const row of manifest) {
    assert.doesNotMatch(row.key, /^src\/[^:]+:\d+/u, `line number used as identity: ${row.key}`)
    assert.ok(row.producer.length > 0, `missing producer: ${row.key}`)
    assert.ok(row.adapter.length > 0, `missing adapter: ${row.key}`)
    assert.ok(row.finalBoundary.length > 0, `missing final boundary: ${row.key}`)

    if (row.disposition === 'included') {
      assert.match(row.status, /^(?:[1-5]\d\d|expression:)/u, `bad status: ${row.key}`)
      assert.ok(row.finalText.length > 0, `missing exact final text: ${row.key}`)
      assert.match(row.cause, /^(?:Yes|No)$/u, `cause not reviewed: ${row.key}`)
      assert.match(row.next, /^(?:Yes|No)$/u, `next step not reviewed: ${row.key}`)
      for (const [classification, evidence, label] of [
        [row.cause, row.causeEvidence, 'cause'],
        [row.next, row.nextEvidence, 'next step'],
      ] as const) {
        if (classification === 'Yes') {
          assert.ok(evidence.length > 0, `missing ${label} evidence: ${row.key}`)
          assert.ok(row.finalText.includes(evidence), `${label} is not literal: ${row.key}`)
          assert.notEqual(evidence, row.finalText, `${label} repeats full text: ${row.key}`)
        } else {
          assert.equal(evidence, '', `${label} evidence must be empty when classified No: ${row.key}`)
        }
      }
      if (row.cause === 'Yes' && row.next === 'Yes') {
        assert.notEqual(row.causeEvidence, row.nextEvidence, `cause and next evidence match: ${row.key}`)
      }
      assert.ok(row.testProof.length > 0, `missing test proof: ${row.key}`)
      assert.equal(row.exclusionReason, '')
    } else {
      assert.equal(row.cause, 'n/a')
      assert.equal(row.next, 'n/a')
      assert.ok(row.exclusionReason.length > 0, `missing exclusion reason: ${row.key}`)
      if (row.adapter === 'generic HTTP error adapter') {
        assert.equal(row.finalBoundary, 'HTTP onError -> 500 JSON')
      }
    }
  }
})

test('reviewed rows reject generated attestations and invented assertion paths', () => {
  const rows = parseRefusalManifest(auditText)
  const reviewed = rows.find(row => row.disposition === 'included' && row.testProof.startsWith('assertion:'))
  assert.ok(reviewed)

  const tautology = auditText.replace(
    JSON.stringify(reviewed),
    JSON.stringify({ ...reviewed, causeEvidence: reviewed.finalText }),
  )
  assert.match(auditRefusalCensus(projectRoot, tautology).errors.join('\n'), /cause evidence repeats the full text/u)

  const invented = auditText.replace(
    JSON.stringify(reviewed),
    JSON.stringify({ ...reviewed, testProof: 'assertion:test/does-not-exist.test.ts' }),
  )
  assert.match(auditRefusalCensus(projectRoot, invented).errors.join('\n'), /claimed assertion file does not exist/u)
})

test('typed error.message adapters and named boundary proofs are explicit', () => {
  const rows = parseRefusalManifest(auditText)
  const cityConflict = rows.find(row => row.finalText.startsWith('city credit source key is already bound'))
  assert.deepEqual(cityConflict && {
    status: cityConflict.status,
    adapter: cityConflict.adapter,
    proof: cityConflict.testProof,
  }, {
    status: '409',
    adapter: 'founder city-credit conflict adapter',
    proof: 'assertion:test/city-credit-tests/founder-issuance.test.ts',
  })
  const logDrain = rows.find(row => row.finalText.startsWith('log drain signature was rejected'))
  assert.equal(logDrain?.testProof, 'assertion:test/log-drain-http.test.ts')
  const mentionsKey = 'src/window.ts::public notes naming this resident are temporarily busy; retry::1'
  const mentions = discoverCandidates(projectRoot).find(row => row.key === mentionsKey)
  assert.equal(mentions?.status, '503')
  assert.equal(mentions?.finalBoundary, 'HTTP JSON')
  assert.equal(rows.find(row => row.key === mentionsKey)?.finalBoundary, 'HTTP JSON')
})

test('expression-level provenance separates caller refusals from internal discriminators', () => {
  const candidates = discoverCandidates(projectRoot)
  const byKey = new Map(candidates.map(row => [row.key, row]))

  for (const key of [
    'src/showing-room-attention.ts::showing room status was not returned::1',
    'src/showing-room-store.ts::showing room stores are not ready::1',
    'src/showing-room-copy.ts::The question number must be a positive whole number.::1',
    'src/showing-room-copy.ts::The complete rules must fit within 4000 characters. Shorten the title or prompt.::1',
    'src/city-credit.ts::city credit account is unavailable::1',
    'src/payment-sale-operations.ts::payment sale attempt is unavailable::1',
    'src/payment-treasury-operations.ts::treasury payment completion result is invalid::1',
    'src/paypal-credit-dispute.ts::not_found::1',
    'src/world-market.ts::invalid::1',
  ]) {
    assert.equal(byKey.get(key)?.disposition, 'excluded', key)
    assert.equal(byKey.get(key)?.finalBoundary, 'not returned at a caller boundary', key)
  }

  const storedPayPal = byKey.get(
    'src/paypal-credit-dispute.ts::stored PayPal dispute ${label} is invalid; re-read the dispute, then ask the city operator to repair its stored record::1',
  )
  assert.deepEqual(storedPayPal && {
    disposition: storedPayPal.disposition,
    status: storedPayPal.status,
    adapter: storedPayPal.adapter,
  }, {
    disposition: 'included',
    status: '400',
    adapter: 'founder PayPal dispute TypeError adapter',
  })

  assert.equal(byKey.get(
    'src/paypal-credit-dispute.ts::This PayPal dispute was not found. Re-read the current dispute list before retrying.::1',
  )?.disposition, 'included')
  assert.equal(byKey.get(
    'src/paypal-credit-dispute.ts::This PayPal dispute is not awaiting founder review. Nothing changed.::1',
  )?.disposition, 'excluded')
})

test('showing room founder refusals name only their HTTP boundary', () => {
  const rows = discoverCandidates(projectRoot).filter(row => (
    ['src/showing-room-routes.ts', 'src/showing-room-store.ts', 'src/showing-room-cron-routes.ts'].includes(row.producer)
    && row.disposition === 'included'
  ))
  assert.ok(rows.length > 20)
  assert.ok(rows.every(row => row.finalBoundary === 'HTTP JSON'))
})

test('showing room run errors inventory fixed caller messages rather than code arguments', () => {
  mkdirSync(new URL('../test-results/', import.meta.url), { recursive: true })
  const fixtureRoot = mkdtempSync(join(fileURLToPath(projectRoot), 'test-results', 'showing-refusal-census-'))
  mkdirSync(join(fixtureRoot, 'src'))
  writeFileSync(join(fixtureRoot, 'src', 'showing-room-runner.ts'), `
    class ShowingRoomRunError extends Error {
      constructor(readonly code: string, message: string) { super(message) }
    }
    export function runShowingRoomClose(): never {
      throw new ShowingRoomRunError('review_needed', 'The saved count needs review; ask the founder to read it.')
    }
    export function unresolved(message: string): never {
      throw new ShowingRoomRunError('unavailable', message)
    }
  `)
  try {
    const fixtureUrl = new URL(`${pathToFileURL(fixtureRoot).href}/`)
    assert.deepEqual(discoverCandidates(fixtureUrl).map(row => ({
      text: row.finalText, status: row.status, adapter: row.adapter,
      boundary: row.finalBoundary, disposition: row.disposition,
    })), [{
      text: 'The saved count needs review; ask the founder to read it.',
      status: '503', adapter: 'showing room scheduled close adapter',
      boundary: 'HTTP 503 JSON', disposition: 'included',
    }])
    assert.deepEqual(discoverUnresolvedProducers(fixtureUrl), [
      'src/showing-room-runner.ts::message::1',
    ])
  } finally {
    assert.ok(pathToFileURL(fixtureRoot).href.startsWith(new URL('test-results/', projectRoot).href))
    rmSync(fixtureRoot, { recursive: true, force: true })
  }
})

test('showing room award refusals preserve the fixed messages forwarded by the runner', () => {
  const rows = discoverCandidates(projectRoot).filter(row => row.producer === 'src/showing-room-awards.ts')
  assert.deepEqual(rows.map(row => ({ text: row.finalText, boundary: row.finalBoundary, status: row.status })), [
    { text: 'only an open managed showing room contest can issue scheduled credits; manual contests stay with the founder', boundary: 'HTTP 503 JSON', status: '503' },
    { text: 'the showing room award could not be confirmed; ask the founder to review this contest, its original source key and recipient', boundary: 'HTTP 503 JSON', status: '503' },
  ])
})

test('every showing room migration refusal and table check has a reviewed SQL inventory row', () => {
  const sql = readFileSync(new URL('../db/migrations/20261027_showing_room.sql', import.meta.url), 'utf8')
  const expressions = [...sql.matchAll(/RAISE EXCEPTION '((?:''|[^'])*)'[\s\S]*?USING ERRCODE\s*=\s*'([^']+)'\s*,\s*CONSTRAINT\s*=\s*'([^']+)'/gu)]
  assert.equal(expressions.length, (sql.match(/RAISE EXCEPTION/gu) ?? []).length)
  const guards = expressions.map(match => ({
    constraint: match[3], sqlState: match[2], sqlText: match[1]!.replaceAll("''", "'"),
  }))
  const section = auditText.split('<!-- showing-room-sql:begin -->')[1]?.split('<!-- showing-room-sql:end -->')[0] ?? ''
  const rows = section.split(/\r?\n/u).filter(line => line.startsWith('{')).map(line => JSON.parse(line))
  assert.deepEqual(rows.map(({ constraint, sqlState, sqlText }) => ({ constraint, sqlState, sqlText })), guards)
  assert.equal(rows.length, 28)
  for (const row of rows) {
    assert.ok(row.translation.length > 20, row.constraint)
    assert.equal(row.proof, 'structural:test/refusal-census-audit.test.ts exact SQL expression and translation inventory')
  }

  const checks = [...sql.matchAll(/\('showing_room_[^']+','([^']+)','CHECK /gu)].map(match => match[1])
  const declaredChecks = sql.split('CREATE OR REPLACE FUNCTION protect_showing_room_contest()')[0]!.match(/\bCHECK\s*\(/gu) ?? []
  assert.equal(checks.length, declaredChecks.length)
  assert.equal(checks.length, 22)
  const checkSection = auditText.split('<!-- showing-room-checks:begin -->')[1]?.split('<!-- showing-room-checks:end -->')[0] ?? ''
  const documentedChecks = [...checkSection.matchAll(/^\| `([^`]+)` \|/gmu)].map(match => match[1])
  assert.deepEqual(documentedChecks, checks)
})

test('the census summary counts and its HTTP table match what the scan finds', () => {
  const manifest = parseRefusalManifest(auditText)
  const included = manifest.filter(row => row.disposition === 'included').length
  const summary = auditText.match(/There are \*\*(\d+) resolved source refusal producers\*\*: \*\*(\d+) caller-visible\*\* and \*\*(\d+) internal-only\*\*/u)
  assert.ok(summary, 'the summary sentence is present')
  assert.deepEqual(summary.slice(1).map(Number), [manifest.length, included, manifest.length - included])

  const http = discoverHttpBoundaries(projectRoot)
  const tableStart = auditText.indexOf('| Registration |')
  const tableRows = auditText.slice(tableStart).split(/\r?\n/u).slice(2)
  const table = tableRows.slice(0, tableRows.findIndex(line => !line.startsWith('| '))).map(line => line.slice(2, -2))
  assert.deepEqual(table, http.registrations)
  const stated = auditText.match(/The scan found \*\*(\d+) non-identity route registrations\*\*/u)?.[1]
  assert.equal(Number(stated), http.registrations.length)
})
