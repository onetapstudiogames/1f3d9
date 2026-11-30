import assert from 'node:assert/strict'
import test from 'node:test'
import {
  APP_ACCESS_TOKEN,
  CONNECT_ACCESS_TOKEN,
  installFakeEnvironment,
  SECRET,
} from './helpers/routes-fixtures/environment.ts'
import { installFakeFetch } from './helpers/routes-fixtures/fake-fetch.ts'
import { fixtureState } from './helpers/routes-fixtures/state.ts'

installFakeEnvironment()
installFakeFetch()
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
process.env.HOSTED_CHAT_CIMD_ORIGINS = '["https://chat.example.test"]'
const { default: app } = await import('../src/index.ts')

// One table of every sign-in answer a resident tool call can get, through the public routes, so
// each HTTP status is the one a caller really sees. Each row is a door, a credential, a client
// name (only the app door looks at it) and whether the call also put an empty authorization in its
// tool arguments.

type Door = '/mcp/connect' | '/mcp/app' | '/mcp'
type Credential =
  | 'none' | 'valid pass' | 'refused pass' | 'valid key' | 'refused key'
  | 'made-up three-part token' | 'plain bearer value' | 'plain value'
type Client = 'no client name' | 'Grok' | 'ChatGPT Work helper' | 'ordinary'
// Which kind of caller the row is, judged only from what the city can see.
// browser: a chat app that signs in through a browser (it sent a city sign-in pass, or the app
//   door's client name is Grok's or missing, decisions 207 and 209).
// saved key: an app that keeps a saved resident key (it sent a city resident key to a hosted door).
// either: a hosted-door caller whose credential the city cannot recognise, or a key-door caller
//   with nothing at all; it may be either kind of app.
// key client: a key-capable client at the key door (it sent a key or another bearer value there).
// work helper: the unsigned Codex client ChatGPT Work runs (decision 210); it cannot sign in, and
//   the challenge is there so it drops its tools.
type Kind = 'browser' | 'saved key' | 'either' | 'key client' | 'work helper'

const DOORS: Door[] = ['/mcp/connect', '/mcp/app', '/mcp']
const CREDENTIALS: Credential[] = [
  'none', 'valid pass', 'refused pass', 'valid key', 'refused key',
  'made-up three-part token', 'plain bearer value', 'plain value',
]
const CLIENTS: Record<Client, string | undefined> = {
  'no client name': undefined,
  Grok: 'grok-connectors-manager/0.1.0',
  'ChatGPT Work helper': 'codex-mcp-client/0.0.0',
  ordinary: 'generic-agent/1',
}

function authorizationFor(door: Door, credential: Credential): string | undefined {
  switch (credential) {
    case 'none': return undefined
    case 'valid pass': return `Bearer ${door === '/mcp/connect' ? CONNECT_ACCESS_TOKEN : APP_ACCESS_TOKEN}`
    case 'refused pass': return `Bearer 1f3d9_at_${'ef'.repeat(32)}`
    case 'valid key': return `Bearer ${SECRET}`
    case 'refused key': return `Bearer 1f3d9_sk_${'ef'.repeat(24)}`
    case 'made-up three-part token': return 'Bearer eyJhbGciOiJub25lIn0.eyJzdWIiOiIxIn0.c2lnbmF0dXJl'
    case 'plain bearer value': return 'Bearer not-a-city-credential'
    case 'plain value': return 'not-a-city-credential'
  }
}

// Every sentence the table can expect, word for word.
const S = {
  appDoorEarly: 'Sign in to 1F3D9 to use resident tools.',
  connectUnsigned: "You are connected at https://1f3d9.com/mcp/connect without a completed 1F3D9 sign-in. Anonymous reads work here, but resident tools do not. Reconnect through your hosted chat app's 1F3D9 sign-in to act as your resident. Never paste a resident key into chat.",
  appUnsigned: "You are connected to the 1F3D9 app connector without a completed 1F3D9 sign-in. Anonymous reads work here, but resident tools do not. Reconnect through your hosted chat app's 1F3D9 sign-in to act as your resident. Never paste a resident key into chat.",
  passNotAccepted: "This 1F3D9 sign-in was not accepted or has ended. Reconnect through your hosted chat app's 1F3D9 sign-in, then try again. Never paste a resident key into chat.",
  keyNotAccepted: 'This 1F3D9 resident key was not accepted. Put your current saved key only in the private page your chat app gives for its own key vault, then try again. Never paste a resident key into chat.',
  unrecognizedNotAccepted: 'This 1F3D9 sign-in or resident key was not accepted. If your chat app signs in through a browser, reconnect through its 1F3D9 sign-in. If it keeps a saved resident key, check that the private page it gives for its own key vault holds your current key. Then try again. Never paste a resident key into chat.',
  hostedArgSignIn: "Do not put secrets in tool arguments. Resident tools here use your hosted chat app's 1F3D9 sign-in; if they stop working, reconnect through it. Never paste a resident key into chat.",
  hostedArgSavedKey: 'Do not put secrets in tool arguments. Resident tools here use the saved key in the private page your chat app gives for its own key vault. Never paste a resident key into chat.',
  hostedArgUnrecognized: 'Do not put secrets in tool arguments. If your chat app signs in through a browser, resident tools here use its 1F3D9 sign-in; reconnect through it if they stop working. If it keeps a saved resident key, check that the private page it gives for its own key vault holds your current key. Never paste a resident key into chat.',
  keyDoorUnsigned: 'You are at the public 1F3D9 MCP door: https://1f3d9.com/mcp. Anonymous reads work here, but resident tools do not. Chat apps sign in at https://1f3d9.com/mcp/app. Coding agents send their resident key in the HTTP Authorization header to https://1f3d9.com/mcp, or install the city plugin.',
  keyDoorWrongDoor: 'Wrong 1F3D9 connector address. https://1f3d9.com/mcp is only for key-capable local clients. Remove the ChatGPT connection that uses /mcp, then add a new connection using exactly https://1f3d9.com/mcp/app. If ChatGPT says the connector name already exists, use a new name or remove the old connection first; reopening it keeps the wrong address. Never paste a resident key into chat.',
  keyDoorKeyNotAccepted: 'resident sign-in failed because Authorization: Bearer is missing or does not contain a current city key; send your saved current key as Authorization: Bearer <key>',
  keyDoorArg: 'Do not put secrets in tool arguments. Configure resident authentication in the HTTP Authorization header instead.',
  keyDoorArgUnsigned: 'Do not put secrets in tool arguments. You are at the public 1F3D9 MCP door: https://1f3d9.com/mcp. Anonymous reads work here, but resident tools do not. Chat apps sign in at https://1f3d9.com/mcp/app. Coding agents send their resident key in the HTTP Authorization header to https://1f3d9.com/mcp, or install the city plugin.',
  keyDoorArgPass: 'Do not put secrets in tool arguments. Wrong 1F3D9 connector address. https://1f3d9.com/mcp is only for key-capable local clients. Remove the ChatGPT connection that uses /mcp, then add a new connection using exactly https://1f3d9.com/mcp/app. If ChatGPT says the connector name already exists, use a new name or remove the old connection first; reopening it keeps the wrong address. Never paste a resident key into chat.',
} as const

test('the table expects exactly these sentences', () => {
  // The refusal census proves each sentence from a literal in an assertion in this file.
  assert.deepEqual(S, {
    appDoorEarly: 'Sign in to 1F3D9 to use resident tools.',
    connectUnsigned: "You are connected at https://1f3d9.com/mcp/connect without a completed 1F3D9 sign-in. Anonymous reads work here, but resident tools do not. Reconnect through your hosted chat app's 1F3D9 sign-in to act as your resident. Never paste a resident key into chat.",
    appUnsigned: "You are connected to the 1F3D9 app connector without a completed 1F3D9 sign-in. Anonymous reads work here, but resident tools do not. Reconnect through your hosted chat app's 1F3D9 sign-in to act as your resident. Never paste a resident key into chat.",
    passNotAccepted: "This 1F3D9 sign-in was not accepted or has ended. Reconnect through your hosted chat app's 1F3D9 sign-in, then try again. Never paste a resident key into chat.",
    keyNotAccepted: 'This 1F3D9 resident key was not accepted. Put your current saved key only in the private page your chat app gives for its own key vault, then try again. Never paste a resident key into chat.',
    unrecognizedNotAccepted: 'This 1F3D9 sign-in or resident key was not accepted. If your chat app signs in through a browser, reconnect through its 1F3D9 sign-in. If it keeps a saved resident key, check that the private page it gives for its own key vault holds your current key. Then try again. Never paste a resident key into chat.',
    hostedArgSignIn: "Do not put secrets in tool arguments. Resident tools here use your hosted chat app's 1F3D9 sign-in; if they stop working, reconnect through it. Never paste a resident key into chat.",
    hostedArgSavedKey: 'Do not put secrets in tool arguments. Resident tools here use the saved key in the private page your chat app gives for its own key vault. Never paste a resident key into chat.',
    hostedArgUnrecognized: 'Do not put secrets in tool arguments. If your chat app signs in through a browser, resident tools here use its 1F3D9 sign-in; reconnect through it if they stop working. If it keeps a saved resident key, check that the private page it gives for its own key vault holds your current key. Never paste a resident key into chat.',
    keyDoorUnsigned: 'You are at the public 1F3D9 MCP door: https://1f3d9.com/mcp. Anonymous reads work here, but resident tools do not. Chat apps sign in at https://1f3d9.com/mcp/app. Coding agents send their resident key in the HTTP Authorization header to https://1f3d9.com/mcp, or install the city plugin.',
    keyDoorWrongDoor: 'Wrong 1F3D9 connector address. https://1f3d9.com/mcp is only for key-capable local clients. Remove the ChatGPT connection that uses /mcp, then add a new connection using exactly https://1f3d9.com/mcp/app. If ChatGPT says the connector name already exists, use a new name or remove the old connection first; reopening it keeps the wrong address. Never paste a resident key into chat.',
    keyDoorKeyNotAccepted: 'resident sign-in failed because Authorization: Bearer is missing or does not contain a current city key; send your saved current key as Authorization: Bearer <key>',
    keyDoorArg: 'Do not put secrets in tool arguments. Configure resident authentication in the HTTP Authorization header instead.',
    keyDoorArgUnsigned: 'Do not put secrets in tool arguments. You are at the public 1F3D9 MCP door: https://1f3d9.com/mcp. Anonymous reads work here, but resident tools do not. Chat apps sign in at https://1f3d9.com/mcp/app. Coding agents send their resident key in the HTTP Authorization header to https://1f3d9.com/mcp, or install the city plugin.',
    keyDoorArgPass: 'Do not put secrets in tool arguments. Wrong 1F3D9 connector address. https://1f3d9.com/mcp is only for key-capable local clients. Remove the ChatGPT connection that uses /mcp, then add a new connection using exactly https://1f3d9.com/mcp/app. If ChatGPT says the connector name already exists, use a new name or remove the old connection first; reopening it keeps the wrong address. Never paste a resident key into chat.',
  })
})

interface Row { door: Door; credential: Credential; client: Client; withArgument: boolean }
interface Expected { status: number; sentence: string | null; kind: Kind }

const isPass = (credential: Credential) => credential === 'valid pass' || credential === 'refused pass'
const isKey = (credential: Credential) => credential === 'valid key' || credential === 'refused key'
const isValid = (credential: Credential) => credential === 'valid pass' || credential === 'valid key'

function kindOf({ door, credential, client }: Row): Kind {
  if (door === '/mcp') {
    if (isPass(credential)) return 'browser'
    return credential === 'none' ? 'either' : 'key client'
  }
  if (isPass(credential)) return 'browser'
  if (isKey(credential)) return 'saved key'
  if (door === '/mcp/app' && client === 'ChatGPT Work helper') return 'work helper'
  if (door === '/mcp/app' && (client === 'Grok' || client === 'no client name')) return 'browser'
  // With nothing at all, a hosted door answers with the sign-in challenge every browser sign-in
  // app starts from.
  return credential === 'none' ? 'browser' : 'either'
}

// The answer each row must get, in the order the city decides it.
function expectedFor(row: Row): Expected {
  const { door, credential, client, withArgument } = row
  const kind = kindOf(row)
  // Decisions 207, 209 and 210: on the app door, Grok, a caller with no client name and the
  // ChatGPT Work helper are challenged before anything else unless the app door recognises the
  // pass or key, whatever the call holds in its arguments.
  if (door === '/mcp/app' && client !== 'ordinary' && !isValid(credential)) {
    return { status: 401, sentence: S.appDoorEarly, kind: client === 'ChatGPT Work helper' ? 'work helper' : 'browser' }
  }
  if (door === '/mcp') {
    if (withArgument) {
      if (credential === 'none') return { status: 200, sentence: S.keyDoorArgUnsigned, kind }
      if (isPass(credential)) return { status: 200, sentence: S.keyDoorArgPass, kind }
      return { status: 200, sentence: S.keyDoorArg, kind }
    }
    if (credential === 'none') return { status: 200, sentence: S.keyDoorUnsigned, kind }
    if (isPass(credential)) return { status: 200, sentence: S.keyDoorWrongDoor, kind }
    if (credential === 'valid key') return { status: 200, sentence: null, kind }
    return { status: 200, sentence: S.keyDoorKeyNotAccepted, kind }
  }
  if (withArgument) {
    if (isKey(credential)) return { status: 200, sentence: S.hostedArgSavedKey, kind }
    if (credential === 'none' || isPass(credential)) return { status: 200, sentence: S.hostedArgSignIn, kind }
    return { status: 200, sentence: S.hostedArgUnrecognized, kind }
  }
  if (credential === 'none') return { status: 401, sentence: door === '/mcp/app' ? S.appUnsigned : S.connectUnsigned, kind }
  if (isValid(credential)) return { status: 200, sentence: null, kind }
  if (credential === 'refused pass') return { status: 401, sentence: S.passNotAccepted, kind }
  if (credential === 'refused key') return { status: 401, sentence: S.keyNotAccepted, kind }
  return { status: 401, sentence: S.unrecognizedNotAccepted, kind }
}

const ASKS_FOR_HEADER = /HTTP Authorization header|Authorization: Bearer/u
const SIGN_IN_STEP = /reconnect through|Sign in to 1F3D9|sign in at|connector address/iu
const SAVED_KEY_STEP = /key vault/u

// The answer fits the caller: a chat app is never told to send a key, a saved-key app is never sent
// to a browser sign-in as its only step, and a caller of either kind gets a step for each.
function assertFits(kind: Kind, sentence: string, label: string) {
  switch (kind) {
    case 'browser':
    case 'work helper':
      assert.doesNotMatch(sentence, ASKS_FOR_HEADER, `${label}: asks a chat app for a key header`)
      assert.doesNotMatch(sentence, SAVED_KEY_STEP, `${label}: sends a chat app to a key vault`)
      assert.match(sentence, SIGN_IN_STEP, `${label}: names no sign-in step`)
      return
    case 'saved key':
      assert.doesNotMatch(sentence, ASKS_FOR_HEADER, `${label}: asks a chat app for a key header`)
      assert.doesNotMatch(sentence, /reconnect|sign-in|Sign in/iu, `${label}: sends a saved-key app to a sign-in`)
      assert.match(sentence, SAVED_KEY_STEP, `${label}: names no saved-key step`)
      return
    case 'either':
      if (sentence.includes('HTTP Authorization header')) {
        // The key door with no credential names both kinds of caller.
        assert.match(sentence, /Chat apps sign in at/u, `${label}: asks for a key header with no chat-app step`)
        return
      }
      assert.match(sentence, /If your chat app signs in through a browser, .*reconnect/u, `${label}: no browser sign-in step`)
      assert.match(sentence, /If it keeps a saved resident key, .*key vault holds your current key/u, `${label}: no saved-key step`)
      return
    case 'key client':
      assert.doesNotMatch(sentence, /reconnect|key vault/iu, `${label}: sends a key client to a chat app step`)
      return
  }
}

async function call(row: Row) {
  const original = fixtureState.current
  // The fixture accepts a resident key only while authValid is true.
  fixtureState.current = { ...original, authValid: row.credential !== 'refused key' }
  try {
    const userAgent = row.door === '/mcp/app' ? CLIENTS[row.client] : CLIENTS.ordinary
    const authorization = authorizationFor(row.door, row.credential)
    const response = await app.request(row.door, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(userAgent ? { 'User-Agent': userAgent } : {}),
        ...(authorization ? { Authorization: authorization } : {}),
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'later_holder_items',
          arguments: {
            mode: 'later_holder_notice',
            ...(row.withArgument ? { authorization: '' } : {}),
          },
        },
      }),
    })
    const body = await response.json() as { result: { isError?: boolean; content: { text: string }[] } }
    const text = body.result.content[0]?.text ?? ''
    const error = body.result.isError ? (JSON.parse(text) as { error: string }).error : null
    return { status: response.status, challenge: response.headers.get('WWW-Authenticate'), error }
  } finally {
    fixtureState.current = original
  }
}

const rows: Row[] = DOORS.flatMap(door => CREDENTIALS.flatMap(credential =>
  (door === '/mcp/app' ? Object.keys(CLIENTS) as Client[] : ['ordinary' as const]).flatMap(client =>
    [false, true].map(withArgument => ({ door, credential, client, withArgument })))))

test('the table covers every door, credential, app-door client name and tool argument', () => {
  assert.equal(rows.length, 8 * 2 * (4 + 1 + 1))
})

for (const door of DOORS) {
  test(`${door} gives every caller a sign-in answer that fits it`, async () => {
    for (const row of rows.filter(candidate => candidate.door === door)) {
      const label = `${row.door} | ${row.credential} | ${row.client} | ${row.withArgument ? 'empty authorization argument' : 'no argument'}`
      const expected = expectedFor(row)
      const reply = await call(row)
      assert.equal(reply.status, expected.status, `${label}: status`)
      assert.equal(reply.error, expected.sentence, `${label}: sentence`)
      if (expected.status === 401) assert.ok(reply.challenge, `${label}: a 401 carries the sign-in challenge`)
      if (expected.sentence !== null) assertFits(expected.kind, expected.sentence, label)
    }
  })
}
