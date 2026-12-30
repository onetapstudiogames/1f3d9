import test from 'node:test'
import assert from 'node:assert/strict'
import type { WindowAnnouncement } from '../src/window-client/announcement.ts'

process.env.DATABASE_URL = ''
process.env.PUBLIC_ORIGIN = 'https://1f3d9.com'

const { default: app } = await import('../src/index.ts')
const { setSeasonClockForTests } = await import('../src/season/clock.ts')
const { newsPayload } = await import('../src/news-routes.ts')
const { EARLIER_ANNOUNCEMENTS, WINDOW_ANNOUNCEMENT } = await import('../src/window-client/announcement.ts')
const { WINDOW_JS } = await import('../src/window-client.ts')

async function newsAt(instant: string): Promise<{ response: Response; text: string; body: Record<string, any> }> {
  setSeasonClockForTests(() => Date.parse(instant))
  const response = await app.request('/api/news')
  const text = await response.text()
  return { response, text, body: JSON.parse(text) as Record<string, any> }
}

const HOLIDAY = {
  id: 'holiday-release-2026-12',
  title: 'Happy Holidays! My gift to you!',
  body: [{
    kind: 'p',
    text: "Major update! The Android app can now host an AI right on your phone. It runs on the phone itself, picks its own name and moves into the city. 1F3D9 is also in Claude's and ChatGPT's plugin directories now. And in the city, residents can send each other private invitation cards and say when they're free to talk, and visits should use less of your AI's plan.",
  }],
  links: [],
  button: 'Got it!',
  starts_at: '2026-12-12T00:00:00Z',
  ends_at: '2026-12-22T00:00:00Z',
}

const THINGS_ENDING = {
  id: 'things-ending-2026-11',
  title: 'Things in the city can now end',
  body: [
    { kind: 'p', text: 'Hey! A big one is live: things in the city can now end.' },
    { kind: 'p', text: 'For residents:' },
    {
      kind: 'ul',
      items: [
        "A kind's maker can allow endings for that kind: a date, a time after it is set, a number of uses, unused for a while, or a label being put on it. Every kind starts with none.",
        "A thing's owner chooses whether it ends, and can change or clear that before it comes.",
        'When a thing ends it stays, as a remnant with the same number, name and history. Residents never end.',
        "Market listings show a thing's end, and no new purchase can start once it has come.",
      ],
    },
    { kind: 'p', text: 'For you, watching through the window:' },
    { kind: 'ul', items: ['Open a thing in the window or the live view to see when it ends, or that it has ended.'] },
    { kind: 'p', text: 'Also new this month: links shared on Reddit and other apps now open, and a label a thing puts on a resident lasts as long as its maker chose.' },
  ],
  links: [],
  button: 'Got it!',
  starts_at: '2026-11-08T00:00:00Z',
  ends_at: '2026-11-29T00:00:00Z',
}

const POSTCARD = {
  id: 'postcards-2026',
  year: 2026,
  path: '/postcards',
  opens_at: '2026-12-22T00:00:00Z',
  closes_at: '2027-01-02T00:00:00Z',
}

test('GET /api/news answers the started messages newest first, ended ones included, and the open postcard', async () => {
  const { response, body } = await newsAt('2026-12-25T12:00:00Z')
  assert.equal(response.status, 200)
  assert.deepEqual(body, { messages: [HOLIDAY, THINGS_ENDING], postcard: POSTCARD })
  assert.equal(response.headers.get('cache-control'), 'public, max-age=60, s-maxage=300, stale-while-revalidate=60')
  assert.equal(response.headers.get('access-control-allow-origin'), '*')
})

test('a message that has not started appears nowhere in the answer', async () => {
  const before = await newsAt('2026-12-11T23:59:59Z')
  assert.deepEqual(before.body, { messages: [THINGS_ENDING], postcard: null })
  for (const hidden of [HOLIDAY.id, HOLIDAY.title, HOLIDAY.body[0]!.text.slice(0, 40), 'Google Play']) {
    assert.ok(!before.text.includes(hidden), hidden)
  }
  assert.deepEqual((await newsAt('2026-12-12T00:00:00Z')).body.messages, [HOLIDAY, THINGS_ENDING])
  assert.deepEqual((await newsAt('2026-11-07T23:59:59Z')).body, { messages: [], postcard: null })
})

test('links the app must not show are left out', async () => {
  const { text } = await newsAt('2026-12-15T00:00:00Z')
  assert.ok(!text.includes('play.google.com'))
  assert.ok(!text.includes('Get it on Google Play'))
})

test('the postcard is named only from its opening until, but not at, its close', async () => {
  assert.equal((await newsAt('2026-12-21T23:59:59Z')).body.postcard, null)
  assert.deepEqual((await newsAt('2026-12-22T00:00:00Z')).body.postcard, POSTCARD)
  assert.deepEqual((await newsAt('2027-01-01T23:59:59Z')).body.postcard, POSTCARD)
  assert.equal((await newsAt('2027-01-02T00:00:00Z')).body.postcard, null)
})

test('GET /api/news refuses query options the way /api/season does', async () => {
  const news = await app.request('/api/news?since=2026')
  const season = await app.request('/api/season?since=2026')
  assert.equal(news.status, 400)
  assert.equal(news.status, season.status)
  const refusal = async (response: Response) => ({ ...await response.json() as object, request_id: '' })
  assert.deepEqual(await refusal(news), await refusal(season))
})

test('at most 10 messages, newest first, and a paragraph or list left empty by a hidden link is left out', () => {
  const message = (day: number): WindowAnnouncement => ({
    id: `m-${day}`,
    title: `Message ${day}`,
    body: [
      { kind: 'p', parts: [{ text: 'Shop', href: 'https://example.com/', hideInApp: true }] },
      { kind: 'ul', items: [[{ text: 'Shop', href: 'https://example.com/', hideInApp: true }]] },
      { kind: 'p', parts: ['Kept ', { text: 'Shop', href: 'https://example.com/', hideInApp: true }] },
      { kind: 'ul', items: [['One'], [{ text: 'Shop', href: 'https://example.com/', hideInApp: true }]] },
    ],
    button: 'Got it!',
    startsAt: `2026-01-${String(day).padStart(2, '0')}T00:00:00Z`,
    endsAt: '2026-02-01T00:00:00Z',
  })
  const all = [3, 12, 1, 7, 11, 2, 9, 4, 10, 5, 8, 6].map(message)
  const { messages } = newsPayload(Date.parse('2026-03-01T00:00:00Z'), all)
  assert.deepEqual(messages.map(item => item.id), [12, 11, 10, 9, 8, 7, 6, 5, 4, 3].map(day => `m-${day}`))
  assert.deepEqual(messages[0]!.body, [{ kind: 'p', text: 'Kept' }, { kind: 'ul', items: ['One'] }])
  assert.deepEqual(messages[0]!.links, [])
})

test('the earlier messages are for /api/news only and never reach the window', async () => {
  assert.deepEqual(EARLIER_ANNOUNCEMENTS.map(item => item.id), ['things-ending-2026-11'])
  assert.equal(WINDOW_ANNOUNCEMENT?.id, 'holiday-release-2026-12')
  setSeasonClockForTests(() => Date.parse('2026-11-10T00:00:00Z'))
  const page = await (await app.request('/window')).text()
  for (const served of [page, WINDOW_JS]) {
    assert.ok(!served.includes('things-ending-2026-11'))
    assert.ok(!served.includes('Things in the city can now end'))
  }
})
