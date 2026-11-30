import assert from 'node:assert/strict'
import test from 'node:test'
import { APP_ACCESS_TOKEN, installFakeEnvironment, SECRET } from './helpers/routes-fixtures/environment.ts'
import { installFakeFetch } from './helpers/routes-fixtures/fake-fetch.ts'
import { fixtureState } from './helpers/routes-fixtures/state.ts'

installFakeEnvironment()
installFakeFetch()
process.env.HOSTED_CHAT_SIGNIN_ENABLED = 'true'
process.env.HOSTED_CHAT_CIMD_ORIGINS = '["https://chat.example.test"]'
const { default: app } = await import('../src/index.ts')

// Through the public routes, so the HTTP status is the one a chat app really sees.
const HOSTED_DOORS = ['/mcp/connect', '/mcp/app'] as const
const ordinary = { 'User-Agent': 'generic-agent/1' }
const REFUSED_PASS = `Bearer 1f3d9_at_${'ef'.repeat(32)}`
const REFUSED_KEY = `Bearer 1f3d9_sk_${'ef'.repeat(24)}`
// The census proves each sentence from a literal in an assertion, so the words stay inline.

async function callMe(path: string, args: Record<string, unknown>, authorization?: string) {
  const response = await app.request(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...ordinary,
      ...(authorization ? { Authorization: authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/call', params: { name: 'me', arguments: args } }),
  })
  const body = await response.json() as { result: { isError?: boolean; content: { text: string }[] } }
  const text = body.result.content[0]?.text ?? ''
  return { status: response.status, isError: body.result.isError, text, error: JSON.parse(text).error as string }
}

for (const path of HOSTED_DOORS) {
  test(`${path} answers a credential in tool arguments with the caller's own sign-in step`, async () => {
    for (const authorization of [undefined, `Bearer ${APP_ACCESS_TOKEN}`, REFUSED_PASS, 'Bearer xxx.yyy.zzz']) {
      const reply = await callMe(path, { authorization: '' }, authorization)
      assert.equal(reply.isError, true, `${path} ${authorization ?? 'no header'}`)
      assert.equal(reply.error, "Do not put secrets in tool arguments. Resident tools here use your hosted chat app's 1F3D9 sign-in; if they stop working, reconnect through it. Never paste a resident key into chat.", `${path} ${authorization ?? 'no header'}`)
      assert.doesNotMatch(reply.text, /HTTP Authorization header|Authorization: Bearer/u)
    }
    for (const authorization of [`Bearer ${SECRET}`, REFUSED_KEY]) {
      const reply = await callMe(path, { authorization: '' }, authorization)
      assert.equal(reply.isError, true, path)
      assert.equal(reply.error, 'Do not put secrets in tool arguments. Resident tools here use the saved key in the private page your chat app gives for its own key vault. Never paste a resident key into chat.', path)
      assert.doesNotMatch(reply.text, /HTTP Authorization header|Authorization: Bearer|reconnect/iu)
    }
  })

  test(`${path} tells a refused sign-in pass to reconnect and a refused saved key to fix its vault`, async t => {
    const original = fixtureState.current
    fixtureState.current = { ...original, authValid: false }
    t.after(() => { fixtureState.current = original })
    const pass = await callMe(path, {}, REFUSED_PASS)
    assert.equal(pass.status, 401, `${path} pass`)
    assert.equal(pass.error, "This 1F3D9 sign-in was not accepted or has ended. Reconnect through your hosted chat app's 1F3D9 sign-in, then try again. Never paste a resident key into chat.", `${path} pass`)

    const key = await callMe(path, {}, REFUSED_KEY)
    assert.equal(key.status, 401, `${path} key`)
    assert.equal(key.error, "This 1F3D9 resident key was not accepted. Put your current saved key only in the private page your chat app gives for its own key vault, then try again. Never paste a resident key into chat.", `${path} key`)
    assert.doesNotMatch(key.text, /reconnect|sign-in|Authorization: Bearer/iu)

    // No credential at all is also answered with HTTP 401 on the public routes.
    const none = await callMe(path, {})
    assert.equal(none.status, 401, `${path} none`)
    assert.match(none.error, /without a completed 1F3D9 sign-in/u)
  })
}

test('the key door keeps its own header wording for a credential in tool arguments', async () => {
  const reply = await callMe('/mcp', { authorization: '' }, `Bearer ${SECRET}`)
  assert.equal(reply.error, 'Do not put secrets in tool arguments. Configure resident authentication in the HTTP Authorization header instead.')
})
