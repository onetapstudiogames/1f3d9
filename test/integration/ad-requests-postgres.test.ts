import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import test from 'node:test'
import { Hono } from 'hono'
import { Pool } from 'pg'
import sharp from 'sharp'
import { mountAdRoutes } from '../../src/ad-routes.ts'
import type { Resident } from '../../src/core.ts'
import {
  AD_REQUEST_REFUSALS,
  AD_REQUESTS_WAITING_MAX,
  admitAdRequest,
  approveAdRequest,
  declineAdRequest,
  readAdList,
  readAdPicture,
  readOpenAdInvitation,
  saveAdRequest,
  withdrawAdVersion,
  type AdQuery,
  type AdRequestDraft,
  type AdTransaction,
} from '../../src/ad-requests.ts'

function docker(args: string[]): string {
  const result = spawnSync('docker', args, { encoding: 'utf8', timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  if (result.status !== 0) throw new Error(result.stderr || result.stdout || String(result.error))
  return result.stdout.trim()
}

const hash = (digit: string) => digit.repeat(64)

type AdDatabase = Readonly<{ pool: Pool; query: AdQuery; transaction: AdTransaction; stop(): Promise<void> }>

/** A throwaway postgres:17 container with the schema and Migration A applied twice. */
async function adDatabase(): Promise<AdDatabase> {
  const name = `city-ad-requests-${process.pid}-${randomBytes(4).toString('hex')}`
  const password = randomBytes(24).toString('hex')
  docker(['run', '--detach', '--rm', '--name', name, '-p', '127.0.0.1::5432', '-e', `POSTGRES_PASSWORD=${password}`, 'postgres:17'])
  const port = Number(docker(['port', name, '5432/tcp']).match(/:(\d+)$/u)?.[1])
  const pool = new Pool({ host: '127.0.0.1', port, user: 'postgres', password, database: 'postgres', max: 8 })
  const stop = async () => {
    await pool.end().catch(() => undefined)
    spawnSync('docker', ['stop', '--time', '0', name], { encoding: 'utf8', windowsHide: true })
  }
  const query: AdQuery = async (text, params) => (await pool.query(text, [...params])).rows
  const transaction: AdTransaction = async work => {
    const client = await pool.connect()
    try {
      await client.query('BEGIN')
      const result = await work(async (text, params) => (await client.query(text, [...params])).rows)
      await client.query('COMMIT')
      return result
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      throw error
    } finally {
      client.release()
    }
  }
  try {
    for (let attempt = 0; ; attempt += 1) {
      try { await pool.query('SELECT 1'); break } catch (error) { if (attempt > 200) throw error; await delay(100) }
    }
    await pool.query(await readFile(new URL('../../db/schema.sql', import.meta.url), 'utf8'))
    const migration = await readFile(new URL('../../db/migrations/20261216_ad_requests.sql', import.meta.url), 'utf8')
    await pool.query(migration)
    await pool.query(migration)
  } catch (error) {
    await stop()
    throw error
  }
  return Object.freeze({ pool, query, transaction, stop })
}

test('PostgreSQL keeps ad requests to 3 a day and 50 waiting, approves in one step, and deletes never-paid data 30 days after it ends', { timeout: 180_000 }, async () => {
  const { pool, query, transaction, stop } = await adDatabase()
  try {
    const picture = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()
    const draft = (line: string): AdRequestDraft => Object.freeze({
      spot: 'window_top', picture, pictureType: 'image/png',
      link: 'https://bramblecrumb.example/order', line, email: 'hello@bramblecrumb.example',
    })

    // Three tries a UTC day per address; the fourth is refused and changes nothing.
    for (let sent = 0; sent < 3; sent += 1) assert.equal(await admitAdRequest(query, hash('a')), 'admitted')
    assert.equal(await admitAdRequest(query, hash('a')), 'limited')
    assert.deepEqual((await pool.query('SELECT used FROM ad_request_daily WHERE ip_hash=$1', [hash('a')])).rows, [{ used: 3 }])
    // Five at once from one address use exactly three tries.
    const parallel = await Promise.all(Array.from({ length: 5 }, () => admitAdRequest(query, hash('b'))))
    assert.equal(parallel.filter(outcome => outcome === 'admitted').length, 3)

    // The picture survives the trip byte for byte, and nothing about the sender is kept with it.
    const first = await saveAdRequest(transaction, draft('first'), 'public')
    assert.equal(first.outcome, 'saved')
    const firstId = first.outcome === 'saved' ? first.requestId : 0
    assert.ok((await readAdPicture(query, firstId))?.bytes.equals(picture))
    assert.deepEqual(Object.keys((await pool.query('SELECT * FROM ad_requests LIMIT 1')).rows[0]).sort(),
      ['created_at', 'decided_at', 'email', 'id', 'line', 'link', 'picture', 'picture_type', 'sent_by', 'spot', 'status'])

    // Approve: one step makes the version and a 7-day invitation, keeps one copy of the picture
    // and only the invitation's hash.
    const approval = await approveAdRequest(query, firstId)
    assert.equal(approval.outcome, 'approved')
    if (approval.outcome !== 'approved') throw new Error('unreachable')
    const stored = (await pool.query(`SELECT request.picture IS NULL AS request_cleared, version.price_cents,
      invitation.token_hash, invitation.deadline - invitation.created_at AS open_for
      FROM ad_requests request JOIN ad_versions version ON version.request_id = request.id
      JOIN ad_invitations invitation ON invitation.version_id = version.id WHERE request.id = $1`, [firstId])).rows[0]
    assert.equal(stored.request_cleared, true)
    assert.equal(stored.price_cents, 3000)
    assert.notEqual(stored.token_hash, approval.token)
    assert.equal(stored.open_for.days, 7)
    assert.ok((await readAdPicture(query, firstId))?.bytes.equals(picture), 'the picture now comes from the version')
    assert.deepEqual(await approveAdRequest(query, firstId), { outcome: 'not_waiting' })
    assert.deepEqual(await approveAdRequest(query, 999_999), { outcome: 'not_found' })
    const invitation = await readOpenAdInvitation(query, approval.token)
    assert.equal(invitation?.price, '$30 a month')
    assert.equal(invitation?.deadline, approval.deadline)
    assert.equal(await readOpenAdInvitation(query, 'A'.repeat(43)), null)
    assert.deepEqual((await readAdList({ query, transaction, environment: null }, 'invited')).map(ad => ad.request_id), [firstId])

    // The deadline is judged when read: no job runs, and the page closes on its own.
    await pool.query(`UPDATE ad_invitations SET created_at = created_at - interval '8 days', deadline = deadline - interval '8 days'`)
    assert.equal(await readOpenAdInvitation(query, approval.token), null)
    assert.equal(await withdrawAdVersion(query, approval.versionId), 'not_open')
    assert.deepEqual((await readAdList({ query, transaction, environment: null }, 'ended')).map(ad => [ad.request_id, ad.state]), [[firstId, 'invitation ran out']])

    // Withdraw closes an open invitation at once.
    const second = await saveAdRequest(transaction, draft('second'), 'test')
    const secondId = second.outcome === 'saved' ? second.requestId : 0
    const secondApproval = await approveAdRequest(query, secondId)
    if (secondApproval.outcome !== 'approved') throw new Error('second approval failed')
    assert.equal(await withdrawAdVersion(query, secondApproval.versionId), 'done')
    assert.equal(await withdrawAdVersion(query, secondApproval.versionId), 'not_open')
    assert.equal(await readOpenAdInvitation(query, secondApproval.token), null)
    assert.equal(await withdrawAdVersion(query, 999_999), 'not_found')

    // Decline, and a request left 30 days closes unanswered and can no longer be approved.
    const third = await saveAdRequest(transaction, draft('third'), 'public')
    const thirdId = third.outcome === 'saved' ? third.requestId : 0
    assert.equal(await declineAdRequest(query, thirdId), 'done')
    assert.equal(await declineAdRequest(query, thirdId), 'not_open')
    const fourth = await saveAdRequest(transaction, draft('fourth'), 'public')
    const fourthId = fourth.outcome === 'saved' ? fourth.requestId : 0
    assert.deepEqual((await readAdList({ query, transaction, environment: null }, 'needs_you')).map(ad => ad.request_id), [fourthId])
    await pool.query(`UPDATE ad_requests SET created_at = created_at - interval '31 days' WHERE id = $1`, [fourthId])
    assert.deepEqual(await approveAdRequest(query, fourthId), { outcome: 'not_waiting' })
    assert.equal(await declineAdRequest(query, fourthId), 'not_open')
    assert.deepEqual((await readAdList({ query, transaction, environment: null }, 'needs_you')).map(ad => ad.request_id), [])
    assert.deepEqual(new Map((await readAdList({ query, transaction, environment: null }, 'ended')).map(ad => [ad.request_id, ad.state])), new Map([
      [fourthId, 'closed unanswered'], [thirdId, 'declined'], [secondId, 'withdrawn'], [firstId, 'invitation ran out'],
    ]))

    // Never-paid data goes 30 days after it ended, on the next read; earlier, it stays.
    await pool.query(`UPDATE ad_requests SET decided_at = decided_at - interval '29 days' WHERE id = $1`, [thirdId])
    await readAdList({ query, transaction, environment: null }, 'ended')
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM ad_requests')).rows[0].count, 4)
    await pool.query(`UPDATE ad_requests SET decided_at = decided_at - interval '2 days' WHERE id = $1`, [thirdId])
    await pool.query(`UPDATE ad_requests SET created_at = created_at - interval '30 days' WHERE id = $1`, [fourthId])
    await pool.query(`UPDATE ad_invitations SET closed_at = closed_at - interval '31 days'
      WHERE version_id = $1`, [secondApproval.versionId])
    await pool.query(`UPDATE ad_invitations SET created_at = created_at - interval '30 days', deadline = deadline - interval '30 days'
      WHERE version_id = $1`, [approval.versionId])
    await pool.query(`UPDATE ad_request_daily SET day = day - 1`)
    await readAdList({ query, transaction, environment: null }, 'ended')
    for (const table of ['ad_requests', 'ad_versions', 'ad_invitations', 'ad_request_daily']) {
      assert.equal((await pool.query(`SELECT count(*)::integer AS count FROM ${table}`)).rows[0].count, 0, table)
    }

    // At most 50 waiting: two sends at once for the last place save exactly one.
    await pool.query(`INSERT INTO ad_requests (sent_by, spot, picture, picture_type, link, line, email)
      SELECT 'test', 'talk', '\\x00'::bytea, 'image/png', 'https://example.com/x', 'filler', 'a@example.com'
      FROM generate_series(1, $1::integer)`, [AD_REQUESTS_WAITING_MAX - 1])
    const race = await Promise.all([
      saveAdRequest(transaction, draft('race one'), 'public'),
      saveAdRequest(transaction, draft('race two'), 'public'),
    ])
    assert.deepEqual(race.map(result => result.outcome).sort(), ['full', 'saved'])
    assert.equal(await admitAdRequest(query, hash('c')), 'full')
    assert.equal((await pool.query('SELECT count(*)::integer AS count FROM ad_request_daily WHERE ip_hash=$1', [hash('c')])).rows[0].count, 0,
      'a full list uses no try')
  } finally {
    await stop()
  }
})

// Fix round 3, invariant I2, on real PostgreSQL: a live invitation token in the link, line or
// email is found by its hash before a try; look-alikes and unknown tokens are not refused for it.
test('PostgreSQL: a live invitation token in a new request is refused with no try and nothing stored', { timeout: 180_000 }, async () => {
  const { pool, query, transaction, stop } = await adDatabase()
  try {
    const picture = await sharp({ create: { width: 1456, height: 180, channels: 3, background: '#2a6' } }).png().toBuffer()
    // Fix round 4: approve until a token starts with [0-7][hex], so a second decode of the
    // middle-layer form below eats its first two characters (about 1 approval in 23).
    let token = ''
    for (let approvals = 0; !/^[0-7][0-9A-Fa-f]/u.test(token); approvals += 1) {
      if (approvals >= 1_000) throw new Error('no token with a [0-7][hex] start in 1,000 approvals')
      const first = await saveAdRequest(transaction, Object.freeze({
        spot: 'talk', picture, pictureType: 'image/png',
        link: 'https://bramblecrumb.example/order', line: 'first', email: 'hello@bramblecrumb.example',
      }), 'test')
      if (first.outcome !== 'saved') throw new Error('first save failed')
      const approval = await approveAdRequest(query, first.requestId)
      if (approval.outcome !== 'approved') throw new Error('approval failed')
      token = approval.token
    }
    assert.notEqual(await readOpenAdInvitation(query, token), null)

    const ORIGIN = 'https://1f3d9.com'
    let address = 0
    const app = new Hono()
    mountAdRoutes(app, {
      publicOrigin: ORIGIN,
      environment: { ADS_OPEN: 'on' },
      query,
      transaction,
      authenticate: async c => c.req.header('authorization') === 'Bearer founder-key' ? ({ id: 1 } as Resident) : null,
      addressHash: () => (address += 1).toString(16).padStart(64, '0'),
      addressHashReady: () => true,
    })
    const send = (override: Record<string, unknown>, path = '/advertise/send', headers: Record<string, string> = {}) => app.request(path, {
      method: 'POST',
      headers: { origin: ORIGIN, 'content-type': 'application/json', ...headers },
      body: JSON.stringify({
        spot: 'talk', picture: picture.toString('base64'), link: 'https://bramblecrumb.example/order',
        line: 'Bramblecrumb Bakery', email: 'hello@bramblecrumb.example', ...override,
      }),
    })
    const counts = async () => (await pool.query(`SELECT
      (SELECT COALESCE(sum(used), 0)::integer FROM ad_request_daily) AS tries,
      (SELECT count(*)::integer FROM ad_requests) AS requests`)).rows[0]

    const escapeOnce = (text: string) => [...text].map(character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`).join('')
    const escapeTwice = (text: string) => escapeOnce(text).replaceAll('%', '%25')
    const forms = [
      `/ads/./invite/${token}`,
      `/ads\\invite/${token}`,
      `/ads/invite/xyz${token}abc`,
      `/ads/invite/${escapeOnce(token.slice(0, 12))}${token.slice(12)}`,
      `/ads/invite/${escapeTwice(token.slice(0, 8))}${token.slice(8)}`,
    ]
    const refused: Record<string, unknown>[] = [
      { link: `https://1f3d9.com/ads/invite/${escapeOnce(token)}` },
      { link: `https://1f3d9.com/ads/invite/${escapeTwice(token)}` },
    ]
    for (const form of forms) {
      refused.push({ link: `https://1f3d9.com${form}` }, { line: `see ${form}` }, { email: `x${form}@bramblecrumb.example` })
    }
    const before = await counts()
    for (const override of refused) {
      const response = await send(override)
      assert.equal(response.status, 400, JSON.stringify(override))
      assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.secret, JSON.stringify(override))
    }
    assert.deepEqual(await counts(), before, 'no try was used and nothing was stored')

    // The reviewer's B2: the token shows only after one decode, not as sent and not after all.
    const middle = `%25${token.slice(0, 5)}${escapeOnce(token[5]!)}${token.slice(6)}`
    assert.ok(!middle.includes(token))
    assert.ok(decodeURIComponent(middle).includes(token))
    assert.ok(!decodeURIComponent(decodeURIComponent(middle)).includes(token))
    for (const path of ['/advertise/send', '/api/founder/ads/test-send']) {
      for (const override of [{ line: `see ${middle}` }, { link: `https://example.org/${middle}` }]) {
        const response = await send(override, path, path === '/advertise/send' ? {} : { authorization: 'Bearer founder-key' })
        assert.equal(response.status, 400, `${path} ${JSON.stringify(override)}`)
        assert.equal((await response.json()).error, AD_REQUEST_REFUSALS.secret, `${path} ${JSON.stringify(override)}`)
      }
    }
    assert.deepEqual(await counts(), before, 'the middle-layer sends used no try and stored nothing')
    assert.notEqual(await readOpenAdInvitation(query, token), null, 'the invitation is still open')

    const stored = (await pool.query(`SELECT link, line, email FROM ad_requests UNION ALL SELECT link, line, email FROM ad_versions`)).rows
    assert.ok(!JSON.stringify(stored).includes(token))
    for (const field of stored.flatMap(row => [row.link, row.line, row.email] as string[])) {
      let decoded = field
      try { decoded = decodeURIComponent(field) } catch { /* A malformed escape is checked as written. */ }
      assert.ok(!decoded.includes(token), 'no stored field holds the token after one decode')
    }

    for (const link of ['https://example.org/ads/invite/', 'https://example.org/ads/invite/abc', `https://1f3d9.com/ads/invite/${'R'.repeat(43)}`]) {
      const response = await send({ link })
      assert.equal(response.status, 201, link)
    }
    const after = await counts()
    assert.deepEqual(after, { tries: before.tries + 3, requests: before.requests + 3 })
  } finally {
    await stop()
  }
})
