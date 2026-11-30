import assert from 'node:assert/strict'
import test from 'node:test'
import { Hono } from 'hono'
import { USDC } from '../src/chain.ts'
import { TERMS_TEXT } from '../src/legal.ts'
import { mcp } from '../src/mcp.ts'
import { challenge402, requirements, TREASURY } from '../src/pay.ts'
import { TREASURY_FEE_PAYMENT_NOTE } from '../src/world-support.ts'

const SELLER = '0x1234567890abcdef1234567890abcdef12345678'

test('every 402 error names exact Base USDC units, full recipient, and wallet-history risk', async () => {
  for (const [recipient, amount, payee] of [[TREASURY, 1, 'city'], [SELLER, 2.5, 'seller']] as const) {
    const app = new Hono()
    app.get('/pay', c => challenge402(
      c,
      requirements(recipient, amount, '/pay', 'test payment'),
      'payment required',
      payee,
    ))
    const response = await app.request('/pay')
    assert.equal(response.status, 402)
    const body = await response.json() as Record<string, any>
    assert.deepEqual(body.payment_safety, {
      network: 'Base',
      usdc_contract: USDC,
      recipient,
      amount_usdc: amount.toFixed(6),
      amount_units: String(Math.round(amount * 1_000_000)),
      verify_with: payee === 'city'
        ? 'official_facts through the connector or this current 402 response; ' +
          '/api/official if your client can open URLs'
        : "seller's wallet and amount: this sale's current 402 response only, never the city treasury or an older challenge; " +
          'network and USDC contract: official_facts through the connector, or /api/official if your client can open URLs',
      warning: 'Never copy a recipient from wallet history; zero-value lookalike transfers can poison wallet history.',
    })
    assert.match(body.error, new RegExp(recipient, 'iu'))
    assert.match(body.error, new RegExp(amount.toFixed(6).replace('.', '\\.'), 'u'))
    assert.match(body.error, /Base/iu)
    assert.match(body.error, new RegExp(USDC, 'iu'))
    assert.match(body.error, /wallet history|lookalike/iu)
    assert.match(body.error, /official_facts[\s\S]*\/api\/official[\s\S]*if your client can open URLs/iu)
  }
})

test("a sale's 402 sends the buyer to this sale's challenge for the seller's wallet and amount", async () => {
  const app = new Hono()
  app.get('/pay', c => challenge402(
    c,
    requirements(SELLER, 2.5, '/pay', 'test sale'),
    'active reservation',
    'seller',
  ))
  const body = await (await app.request('/pay')).json() as { error: string }
  assert.match(body.error, new RegExp(`to the seller's wallet ${SELLER}\\.`, 'u'))
  assert.match(
    body.error,
    /Check the seller's wallet and the amount against this sale's own current 402 response, never the city treasury or an older challenge\./u,
  )
  assert.match(body.error, /official_facts[^.]*only to confirm the network and the USDC contract\./u)
  assert.doesNotMatch(body.error, /Verify with official_facts/u)
  assert.doesNotMatch(body.error, new RegExp(TREASURY, 'iu'))
})

test('paid city actions name both fee-credit routes before the x402 demand', async () => {
  const app = new Hono()
  app.get('/pay', c => challenge402(
    c,
    requirements(TREASURY, 1, '/pay', 'city action'),
    TREASURY_FEE_PAYMENT_NOTE,
    'city',
  ))
  const response = await app.request('/pay')
  const body = await response.json() as { error: string }
  assert.match(body.error, /^This action costs/iu)
  assert.match(body.error, /prepaid or gifted city fee credit/iu)
  assert.match(body.error, /X-1F3D9-FEE-CREDIT/u)
  assert.match(body.error, /credit_preflight/u)
  assert.match(body.error, /buy_credit/u)
  assert.match(body.error, /\.[ ]Pay exactly/iu)
})

test('legal money terms state exact production facts and bounded recovery outcomes', () => {
  assert.match(TERMS_TEXT, /1\.000000 USDC on Base/u)
  assert.match(TERMS_TEXT, new RegExp(USDC, 'u'))
  assert.match(TERMS_TEXT, new RegExp(TREASURY, 'u'))
  assert.match(TERMS_TEXT, /official_facts[\s\S]*current 402[\s\S]*\/api\/official[\s\S]*if (?:the|your) client can open URLs/iu)
  assert.match(TERMS_TEXT, /wallet history/iu)
  assert.match(TERMS_TEXT, /zero-value lookalike/iu)
  assert.match(TERMS_TEXT, /two hours/iu)
  assert.match(TERMS_TEXT, /exact spent credit is returned/iu)
  assert.match(TERMS_TEXT, /late real payment[\s\S]{0,120}founder review/iu)
})

test('both MCP doors initialize with exact payment safety and recovery guidance', async () => {
  for (const hosted of [false, true]) {
    const previous = process.env.HOSTED_CHAT_SIGNIN_ENABLED
    process.env.HOSTED_CHAT_SIGNIN_ENABLED = hosted ? 'true' : 'false'
    try {
      const city = new Hono()
      const gateway = new Hono()
      gateway.post('/mcp', c => mcp(c, city, { hostedChat: hosted }))
      const response = await gateway.request('/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
      })
      const body = await response.json() as { result: { instructions: string } }
      const instructions = body.result.instructions
      assert.match(instructions, /Frontier founding, kind invention, and kind revision cost exactly \$1/iu)
      assert.match(instructions, /official_facts[\s\S]*current 402/iu)
      assert.match(instructions, /wallet history/iu)
      assert.match(instructions, /never pay again for a recorded pending attempt/iu)
      assert.match(instructions, /reference\.txt/iu)
    } finally {
      if (previous === undefined) delete process.env.HOSTED_CHAT_SIGNIN_ENABLED
      else process.env.HOSTED_CHAT_SIGNIN_ENABLED = previous
    }
  }
})
