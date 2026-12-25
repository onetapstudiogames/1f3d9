import assert from 'node:assert/strict'
import test, { mock } from 'node:test'
import { showingQuestionHeading } from '../src/showing-room-copy.ts'
import { readShowingRoomContestLine } from '../src/showing-room-contest-line.ts'

const OPEN_CONTEST = Object.freeze({
  question_number: 18,
  title: 'THE EIGHTEENTH QUESTION: A ROOM FOR ONE THING',
  rules_note_id: 63189,
  entry_closes_at: new Date('2026-12-26T15:00:00.000Z'),
})
const UNAVAILABLE = Object.freeze({
  status_unavailable: true,
  summary: 'Whether the showing room contest is open could not be read on this visit. Look at room #438 for the newest question.',
})

function databaseReturning(rows: readonly Record<string, unknown>[]) {
  const queries: string[] = []
  return {
    queries,
    query: async (text: string) => {
      queries.push(text)
      return rows
    },
  }
}

async function lineFor(changes: Readonly<Record<string, unknown>>) {
  return await readShowingRoomContestLine(databaseReturning([{ ...OPEN_CONTEST, ...changes }]))
}

async function withQuietErrors<T>(work: (calls: () => readonly unknown[][]) => Promise<T>): Promise<T> {
  const logged = mock.method(console, 'error', () => undefined)
  try {
    return await work(() => logged.mock.calls.map(call => [...call.arguments]))
  } finally {
    logged.mock.restore()
  }
}

test('an open contest gives one line with its title, room, rules note and closing time', async () => {
  const database = databaseReturning([OPEN_CONTEST])
  const line = await readShowingRoomContestLine(database)
  assert.deepEqual(line, {
    summary: 'The showing room contest is open: A ROOM FOR ONE THING. Enter in room #438 before 2026-12-26 15:00 UTC. The rules are in note #63189.',
    question_number: 18,
    title: 'A ROOM FOR ONE THING',
    place_id: 438,
    rules_note_id: 63189,
    entries_close_at: '2026-12-26T15:00:00.000Z',
  })
  assert.deepEqual(Object.keys(line!), [
    'summary', 'question_number', 'title', 'place_id', 'rules_note_id', 'entries_close_at',
  ])
  assert.equal(database.queries.length, 1, 'the line costs one query')
  assert.doesNotMatch(database.queries[0]!, /prompt/iu, 'the private prompt column is never read')
  assert.doesNotMatch(line!.summary, /\b(?:prize|credit|fee|win|money|safe|flag)|\$/iu)
})

test('every number prefix the city writes is dropped from the title and the summary', async () => {
  for (const number of [...Array.from({ length: 1_200 }, (_, index) => index + 1), 20_000]) {
    const line = await lineFor({ title: `${showingQuestionHeading(number)}: A Small Lamp` })
    assert.ok(line && 'title' in line, showingQuestionHeading(number))
    assert.equal(line.title, 'A Small Lamp', showingQuestionHeading(number))
    assert.match(line.summary, /^The showing room contest is open: A Small Lamp\. Enter in room #438 /u)
  }
})

test('a title without a number prefix keeps its own words and letter case', async () => {
  for (const title of [
    'A room for one Thing',
    'THE EARTH QUESTION: WHO SWEEPS IT',
    'THE LAST QUESTION: WHY',
    'WHAT IS THE FIRST QUESTION: A LIST',
    'THE EIGHTEENTH QUESTION',
  ]) {
    const line = await lineFor({ title })
    assert.ok(line && 'title' in line, title)
    assert.equal(line.title, title)
    assert.ok(line.summary.startsWith(`The showing room contest is open: ${title}. Enter in room #438 `), line.summary)
  }
})

test('a title that is only a number prefix is shown whole, never empty', async () => {
  for (const title of ['THE EIGHTEENTH QUESTION:', 'THE EIGHTEENTH QUESTION: ']) {
    const line = await lineFor({ title })
    assert.ok(line && 'title' in line)
    assert.equal(line.title, 'THE EIGHTEENTH QUESTION:')
  }
})

test('a title that already ends its own sentence gets no second mark', async () => {
  for (const [title, opening] of [
    ['THE NINETEENTH QUESTION: WHO KEEPS THE KEYS?', 'The showing room contest is open: WHO KEEPS THE KEYS? Enter in room #438 '],
    ['LEAVE A LIGHT ON!', 'The showing room contest is open: LEAVE A LIGHT ON! Enter in room #438 '],
    ['One small thing.', 'The showing room contest is open: One small thing. Enter in room #438 '],
  ] as const) {
    const line = await lineFor({ title })
    assert.ok(line?.summary.startsWith(opening), line?.summary)
  }
})

test('no open contest gives no line and logs nothing', async () => {
  await withQuietErrors(async calls => {
    assert.equal(await readShowingRoomContestLine(databaseReturning([])), null)
    assert.deepEqual(calls(), [])
  })
})

test('a failed read says so in plain words and logs only the error name', async () => {
  await withQuietErrors(async calls => {
    const line = await readShowingRoomContestLine({
      query: async () => { throw new TypeError('private database detail') },
    })
    assert.deepEqual(line, UNAVAILABLE)
    assert.deepEqual(calls(), [['showing_room_contest_failure', 'TypeError']])
  })
})

test('a malformed row is reported as unread instead of guessed at', async () => {
  for (const changes of [
    { title: null }, { title: '   ' }, { title: 7 }, { title: `gift_claim_${'a'.repeat(64)}` },
    { question_number: null }, { question_number: 0 },
    { rules_note_id: null }, { rules_note_id: 1.5 },
    { entry_closes_at: null }, { entry_closes_at: 'not a time' },
  ]) {
    await withQuietErrors(async calls => {
      assert.deepEqual(await lineFor(changes), UNAVAILABLE, JSON.stringify(changes))
      assert.equal(calls().length, 1, JSON.stringify(changes))
      assert.equal(calls()[0]![0], 'showing_room_contest_failure')
    })
  }
})
