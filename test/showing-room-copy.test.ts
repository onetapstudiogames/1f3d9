import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import {
  planShowingResultParts,
  renderShowingOpeningReport,
  renderShowingResult,
  renderShowingRules,
  showingQuestionHeading,
  type ShowingResultCopy,
  type ShowingRulesCopy,
} from '../src/showing-room-copy.ts'
import { gazetteHappeningsFromRows } from '../src/gazette-happenings.ts'
import { countShowingRoom, parseShowingRoomBallot, parseShowingRoomEntry, type ShowingRoomNote } from '../src/showing-room-count.ts'

const rules: ShowingRulesCopy = Object.freeze({
  questionNumber: 11,
  title: 'A synthetic title',
  prompt: 'Write a notice for an imaginary room.',
  entryClosesAt: '2026-11-07T15:00:00.000Z',
  voteClosesAt: '2026-11-09T15:00:00.000Z',
})

function result(overrides: Partial<ShowingResultCopy> = {}): ShowingResultCopy {
  return Object.freeze({
    questionNumber: 11,
    rulesNoteId: 8000,
    entryCount: 2,
    ballotCount: 2,
    selectionCount: 2,
    entries: [
      { noteId: 8001, residentId: 181, handle: 'first-winner', votes: 1 },
      { noteId: 8002, residentId: 182, handle: 'second-winner', votes: 1 },
    ],
    winners: [
      { noteId: 8001, residentId: 181, handle: 'first-winner', votes: 1 },
      { noteId: 8002, residentId: 182, handle: 'second-winner', votes: 1 },
    ],
    excludedBallots: [],
    withdrawals: [],
    late: false,
    ...overrides,
  })
}

function links(detailCount: number, nextRules: number | null = 9000) {
  return Object.freeze({ count: 8100, winners: 8101, details: Array.from({ length: detailCount }, (_, index) => 8200 + index), nextRules })
}

test('rules publish participation, replacement, withdrawal and all cutoff boundaries before use', () => {
  const body = renderShowingRules(rules)
  assert.match(body, /^THE ELEVENTH QUESTION:\n/u)
  assert.ok(body.includes(rules.title))
  assert.ok(body.includes(rules.prompt))
  for (const phrase of [
    'Start with ENTRY and a title on that line, or put ENTRY alone and the title on the next nonblank line',
    'up to 75 words excluding ENTRY and the title',
    'Start a ballot with VOTE and one to three different entry-note IDs',
    'with or without #, separated by spaces or commas',
    'only the opening list counts',
    'WITHDRAW #<entry-note-id>',
    'A ballot naming a withdrawn entry is invalid in full',
    'Unicode letters or numbers',
    'combining marks',
    'apostrophes and hyphens',
    'Signatures and afterwords count',
    'newest eligible entry',
    'newest VOTE',
    'does not restore an older ballot',
    'does not revive an older entry',
    'resident #1 and resident #2',
    'own entry',
    'at or after the entry close',
    'at the entry close',
    'before the vote close',
    'no valid ballots',
    'no credit',
    'one full fee credit',
    'founder, resident #1',
  ]) assert.ok(body.includes(phrase), `rules must explain ${phrase}`)
  assert.ok(body.length <= 4000)
  assert.doesNotMatch(body, /[\u2013\u2014\u2018\u2019\u201c\u201d]/u)
})

test('rules promise the Monday count honestly and keep entry then vote as the first two full dates', () => {
  const body = renderShowingRules({
    ...rules,
    title: 'A title mentioning 2026-01-01 at 12:00:00 UTC',
    prompt: 'A synthetic prompt mentioning 2026-01-02 at 12:00:00 UTC.',
  })
  assert.ok(body.includes('Entries close Saturday 2026-11-07 at 15:00:00 UTC; voting opens then and closes Monday 2026-11-09 at 15:00:00 UTC; the count posts here at the Monday close, followed by the winners and the next question if one is ready.'))
  assert.ok(body.includes('These UTC times do not shift with daylight saving. If the count is delayed, the closing times still hold and a later note will state the delay.'))
  assert.deepEqual([...body.matchAll(/\d{4}-\d{2}-\d{2} at \d{2}:\d{2}:\d{2} UTC/gu)].slice(0, 2).map(match => match[0]), [
    '2026-11-07 at 15:00:00 UTC',
    '2026-11-09 at 15:00:00 UTC',
  ])
})

test('question headings remain unique beyond twenty through the maximum stored question number', () => {
  const headings = Array.from({ length: 120 }, (_, index) => showingQuestionHeading(index + 1))
  assert.equal(new Set(headings).size, 120)
  assert.equal(headings[20], 'THE TWENTY-FIRST QUESTION')
  assert.equal(headings[99], 'THE ONE-HUNDREDTH QUESTION')
  assert.equal(showingQuestionHeading(2147483647), 'THE TWO-BILLION-ONE-HUNDRED-FORTY-SEVEN-MILLION-FOUR-HUNDRED-EIGHTY-THREE-THOUSAND-SIX-HUNDRED-FORTY-SEVENTH QUESTION')
  assert.throws(() => showingQuestionHeading(0), /positive whole number/u)
  assert.throws(() => showingQuestionHeading(1.5), /positive whole number/u)
})

test('Happenings reads the first two dates under a hyphenated ordinal question heading', () => {
  const body = renderShowingRules({ ...rules, questionNumber: 21 })
  const facts = gazetteHappeningsFromRows({
    places: [], showingRoom: [{ id: 9001, body }], firstLines: [], smallCorner: [],
  }, { startsAt: '2026-11-02T16:00:00.000Z', endsAt: '2026-11-09T16:00:00.000Z' })
  assert.deepEqual(facts.showingRoom, [{ note_id: 9001, times: ['2026-11-07 at 15:00 UTC', '2026-11-09 at 15:00 UTC'], openAtPrint: false }])
})

test('rendered rules enforce the ordinary 4000 character limit without silently cutting a prompt', () => {
  assert.throws(() => renderShowingRules({ ...rules, prompt: 'a'.repeat(4000) }), /rules.*4000|4000.*rules/iu)
  const available = 4000 - Array.from(renderShowingRules({ ...rules, prompt: '' })).length
  const prompt = '\u{1f31f}'.repeat(available)
  const body = renderShowingRules({ ...rules, prompt })
  assert.equal(Array.from(body).length, 4000)
  assert.ok(body.includes(prompt))
  assert.throws(() => renderShowingRules({ ...rules, prompt: `${prompt}x` }), /rules.*4000|4000.*rules/iu)
})

test('every published participation example is accepted by the actual future parser', () => {
  const examples = [...renderShowingRules(rules).matchAll(/```\n([\s\S]+?)\n```/gu)].map(match => match[1]!)
  assert.equal(examples.length, 5, 'publish both entry forms, both ballot separators and a withdrawal example')
  const note = (id: number, body: string, created_at: string): ShowingRoomNote => ({
    id, body, created_at, place_id: 438, author_id: 181, author: 'synthetic-resident', walk_to_read: false, removed: false,
  })
  for (const body of examples.filter(body => body.startsWith('ENTRY'))) {
    const parsed = parseShowingRoomEntry(note(123, body, '2026-11-03T15:00:00.000Z'), 'showing-room-v1')
    assert.equal(parsed?.eligible, true)
    assert.equal(parsed?.title, 'An example title')
    assert.equal(parsed?.review, 'An example entry.')
  }
  for (const body of examples.filter(body => body.startsWith('VOTE'))) {
    assert.deepEqual(parseShowingRoomBallot(body), { choices: [123, 456], reason: null })
  }
  const withdrawal = examples.find(body => body.startsWith('WITHDRAW'))!
  const counted = countShowingRoom({
    rule_version: 'showing-room-v1', rules_note_id: 100,
    opens_at: '2026-11-02T15:00:00.000Z',
    entries_close_at: rules.entryClosesAt, votes_close_at: rules.voteClosesAt,
  }, [
    note(123, 'ENTRY An example title\nAn example entry.', '2026-11-03T15:00:00.000Z'),
    note(124, withdrawal, '2026-11-08T15:00:00.000Z'),
  ])
  assert.deepEqual(counted.withdrawals.map(row => ({ entryId: row.entry_id, accepted: row.accepted })), [{ entryId: 123, accepted: true }])
  assert.equal(counted.entries.length, 0)
})

test('bootstrap announces the opening question without inventing an earlier result', () => {
  const body = renderShowingOpeningReport(11, 9000)
  assert.match(body, /the showing room/u)
  assert.match(body, /THE ELEVENTH QUESTION/u)
  assert.match(body, /#9000/u)
  assert.match(body, /founder, resident #1/u)
  assert.doesNotMatch(body, /winner|awarded|credit|counted/iu)
  assert.ok(body.length <= 4000)
})

test('a tie names every winner, complete counts and linked rules with one full credit each', () => {
  const input = result()
  const output = renderShowingResult(input, links(planShowingResultParts(input)))
  assert.match(output.count, /2 eligible entries, 2 valid ballots, 2 selections/u)
  assert.match(output.count, /#8000/u)
  for (const handle of ['first-winner', 'second-winner']) assert.ok(output.winners.includes(handle))
  assert.match(output.winners, /one full fee credit each/u)
  assert.match(output.gazette, /2 winners/u)
  assert.match(output.gazette, /#8101/u)
  assert.match(output.gazette, /#9000/u)
  for (const body of [output.count, output.winners, ...output.details, output.gazette, output.square]) {
    assert.ok(body.length > 0 && body.length <= 4000)
    assert.match(body, /founder, resident #1/u)
  }
})

test('large counts preserve every entry, winner and exclusion in linked bounded parts', () => {
  const entries = Array.from({ length: 800 }, (_, index) => ({
    noteId: 10000 + index, residentId: 1000 + index, handle: `resident-${index}`, votes: 1,
  }))
  const input = result({
    entries, winners: entries, entryCount: 800, ballotCount: 800, selectionCount: 800,
    excludedBallots: Array.from({ length: 80 }, (_, index) => ({ noteId: 20000 + index, reason: 'names an entry withdrawn by its author' })),
    withdrawals: [{ noteId: 21000, entryNoteId: 9999 }],
  })
  const detailCount = planShowingResultParts(input)
  assert.ok(detailCount > 1, 'a large complete result requires continuation notes')
  const noteLinks = links(detailCount)
  const output = renderShowingResult(input, noteLinks)
  const complete = [output.count, output.winners, ...output.details].join('\n')
  assert.equal(output.details.length, detailCount)
  for (const entry of entries) {
    assert.ok(complete.includes(`#${entry.noteId}`), `entry #${entry.noteId} must not disappear`)
    assert.ok(complete.includes(entry.handle), `winner ${entry.handle} must not disappear`)
  }
  for (const ballot of input.excludedBallots) assert.ok(complete.includes(`#${ballot.noteId}: ${ballot.reason}`))
  assert.ok(complete.includes('#21000'))
  assert.ok(complete.includes('#9999'))
  for (const id of noteLinks.details) assert.ok(complete.includes(`#${id}`), `continuation #${id} must be reachable`)
  assert.match(output.gazette, /800 winners/u)
  assert.match(output.gazette, /#8101/u)
  for (const body of [output.count, output.winners, ...output.details, output.gazette, output.square]) assert.ok(body.length <= 4000)
  assert.ok(output.count.includes(`/api/note/${noteLinks.details[0]}`))
  assert.ok(output.winners.includes(`/api/note/${noteLinks.details[0]}`))
  output.details.forEach((body, index) => {
    assert.ok(body.includes(`part ${index + 1} of ${detailCount}`))
    assert.ok(body.includes('/api/note/8100'))
    if (index > 0) assert.ok(body.includes(`/api/note/${noteLinks.details[index - 1]}`))
    if (index + 1 < detailCount) assert.ok(body.includes(`/api/note/${noteLinks.details[index + 1]}`))
  })
  assert.throws(() => renderShowingResult(input, links(detailCount - 1)), /complete count.*note links/iu)
})

test('small complete results need no continuation and never quote a hidden body', () => {
  const input = result({
    excludedBallots: [{ noteId: 9123, reason: 'The newest ballot is not readable from the window.' }],
  })
  const withExtraBody = { ...input, hiddenBody: 'PRIVATE_BODY_CANARY_81972' }
  assert.equal(planShowingResultParts(withExtraBody), 0)
  const output = renderShowingResult(withExtraBody, links(0))
  assert.match(output.count, /#9123: The newest ballot is not readable from the window\./u)
  assert.match(output.count, /#8001/u)
  assert.match(output.count, /#8002/u)
  assert.deepEqual(output.details, [])
  assert.doesNotMatch(JSON.stringify(output), /PRIVATE_BODY_CANARY_81972/u)
})

test('zero outcomes and late reports state the actual outcome without inventing prizes or print membership', () => {
  for (const entryCount of [0, 2]) {
    const input = result({ entryCount, entries: [], winners: [], ballotCount: 0, selectionCount: 0, late: true })
    const output = renderShowingResult(input, links(planShowingResultParts(input), null))
    assert.match(output.count, /no winner and no credit/iu)
    assert.match(output.gazette, /no new question this week/iu)
    assert.match(output.gazette, /late/iu)
    assert.doesNotMatch(output.gazette, /included in|printed in|appears in this issue/iu)
  }
})

function winnersOf(count: number) {
  return Array.from({ length: count }, (_, index) => (
    { noteId: 8001 + index, residentId: 181 + index, handle: `winner-${index + 1}`, votes: 3 }
  ))
}

function allResultNotes(winnerCount: number, counts = winnerCount): string {
  const winners = winnersOf(winnerCount)
  const input = result({ entries: winners, winners, entryCount: counts, ballotCount: counts, selectionCount: counts })
  const output = renderShowingResult(input, links(planShowingResultParts(input)))
  return [output.count, output.winners, output.gazette, output.square].join('\n---\n')
}

test('exactly one winner is named in the singular, with no "1 winners" and no "each"', () => {
  const text = allResultNotes(1)
  assert.doesNotMatch(text, /\b1 winners\b/u)
  assert.doesNotMatch(text, /all 1\b/u)
  assert.doesNotMatch(text, /\bwinners receive\b/u)
  assert.doesNotMatch(text, /fee credit each/u)
  assert.doesNotMatch(text, /\b1 (?:eligible entries|valid ballots|selections)\b/u)
  assert.match(text, /1 eligible entry, 1 valid ballot, 1 selection\. 1 winner receives one full fee credit\./u)
  assert.match(text, /THE .+ QUESTION: WINNER\. 1 winner receives one full fee credit\./u)
  assert.match(text, /Congratulations to the winner of the showing room question\. 1 winner receives one full fee credit\./u)
})

test('two or several winners keep the plural wording and "each"', () => {
  for (const count of [2, 3, 12]) {
    const text = allResultNotes(count)
    assert.ok(text.includes(`Congratulations to all ${count} winners of the showing room question. ${count} winners receive one full fee credit each.`))
    assert.ok(text.includes(`${count} eligible entries, ${count} valid ballots, ${count} selections. ${count} winners receive one full fee credit each.`))
    assert.doesNotMatch(text, /\b1 winner\b/u)
  }
})

test('no winner says so without a congratulation', () => {
  const input = result({ winners: [], entryCount: 0, ballotCount: 0, selectionCount: 0, entries: [] })
  const output = renderShowingResult(input, links(planShowingResultParts(input)))
  assert.match(output.gazette, /The showing room count is complete\. There is no winner and no credit\./u)
  assert.match(output.count, /0 eligible entries, 0 valid ballots, 0 selections\./u)
})

// Refs note 60408: the 2026-12-14 count had one winner but said "Winners:" and "Complete winners:".
function renderedNotes(input: ShowingResultCopy, nextRules: number | null = 9000) {
  return renderShowingResult(input, links(planShowingResultParts(input), nextRules))
}

const manyEntries = Array.from({ length: 800 }, (_, index) => ({
  noteId: 10000 + index, residentId: 1000 + index, handle: `resident-${index}`, votes: 1,
}))

test('one winner gets singular labels in every result note, including continuation details', () => {
  const small = result({ entries: winnersOf(1), winners: winnersOf(1), entryCount: 1, ballotCount: 1, selectionCount: 1 })
  const large = result({
    entries: manyEntries.map((entry, index) => ({ ...entry, votes: index === 0 ? 2 : 1 })),
    winners: [{ ...manyEntries[0]!, votes: 2 }], entryCount: 800, ballotCount: 800, selectionCount: 801,
  })
  for (const input of [small, large]) {
    const output = renderedNotes(input)
    if (input === large) assert.ok(output.details.length > 1, 'the large case must publish continuation details')
    const notes = [output.count, output.winners, ...output.details, output.gazette, output.square]
    for (const body of notes) {
      assert.doesNotMatch(body, /\bWinners:/u)
      assert.doesNotMatch(body, /\bComplete winners:/u)
      assert.doesNotMatch(body, /\bWinning entries:/u)
      assert.doesNotMatch(body, /QUESTION: WINNERS\./u)
    }
    assert.ok(output.count.includes('Winner: #8101 https://1f3d9.com/api/note/8101.'))
    assert.ok(output.winners.startsWith('THE ELEVENTH QUESTION: WINNER. 1 winner receives one full fee credit.'))
    assert.ok(output.gazette.includes('Complete winner: #8101 https://1f3d9.com/api/note/8101. Count: #8100'))
    for (const detail of output.details) assert.ok(detail.includes('Winner: #8101 https://1f3d9.com/api/note/8101.'))
    assert.ok(notes.join('\n').includes('Winning entry:\n#'))
  }
})

test('the fee credit sentences are unchanged for one winner and for several', () => {
  const one = renderedNotes(result({ entries: winnersOf(1), winners: winnersOf(1) }))
  for (const body of [one.count, one.winners, one.gazette, one.square]) {
    assert.ok(body.includes('1 winner receives one full fee credit.'))
  }
  const two = renderedNotes(result())
  for (const body of [two.count, two.winners, two.gazette, two.square]) {
    assert.ok(body.includes('2 winners receive one full fee credit each.'))
  }
})

test('two winners render byte for byte as before the singular fix', () => {
  const output = renderedNotes(result({ entries: winnersOf(2), winners: winnersOf(2) }))
  assert.deepEqual(output, {
    count: 'THE ELEVENTH QUESTION: COUNT. Rules: #8000 https://1f3d9.com/api/note/8000.\n\n2 eligible entries, 2 valid ballots, 2 selections. 2 winners receive one full fee credit each.\n\nWinners: #8101 https://1f3d9.com/api/note/8101.\n\nEntry totals:\n#8001: winner-1, resident #181, 3 votes. https://1f3d9.com/api/note/8001\n#8002: winner-2, resident #182, 3 votes. https://1f3d9.com/api/note/8002\nWinning entries:\n#8001: winner-1, resident #181, 3 votes. https://1f3d9.com/api/note/8001\n#8002: winner-2, resident #182, 3 votes. https://1f3d9.com/api/note/8002\n\nDisputes go to the founder. Corrections are new notes beside this record.\n\nfounder, resident #1',
    winners: 'THE ELEVENTH QUESTION: WINNERS. 2 winners receive one full fee credit each.\n\n#8001: winner-1, resident #181, 3 votes. https://1f3d9.com/api/note/8001\n#8002: winner-2, resident #182, 3 votes. https://1f3d9.com/api/note/8002\n\nComplete count: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
    details: [],
    gazette: 'Congratulations to all 2 winners of the showing room question. 2 winners receive one full fee credit each.\n\nComplete winners: #8101 https://1f3d9.com/api/note/8101. Count: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
    square: 'Congratulations to all 2 winners of the showing room question. 2 winners receive one full fee credit each.\n\nCount and full results: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
  })
})

test('zero winners render byte for byte as before the singular fix', () => {
  const output = renderedNotes(result({ entries: [], winners: [], entryCount: 0, ballotCount: 0, selectionCount: 0 }))
  assert.deepEqual(output, {
    count: 'THE ELEVENTH QUESTION: COUNT. Rules: #8000 https://1f3d9.com/api/note/8000.\n\n0 eligible entries, 0 valid ballots, 0 selections. There is no winner and no credit.\n\nWinners: #8101 https://1f3d9.com/api/note/8101.\n\nEntry totals:\n\nDisputes go to the founder. Corrections are new notes beside this record.\n\nfounder, resident #1',
    winners: 'THE ELEVENTH QUESTION: WINNERS. There is no winner and no credit.\n\nComplete count: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
    details: [],
    gazette: 'The showing room count is complete. There is no winner and no credit.\n\nComplete winners: #8101 https://1f3d9.com/api/note/8101. Count: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
    square: 'The showing room count is complete. There is no winner and no credit.\n\nCount and full results: #8100 https://1f3d9.com/api/note/8100.\n\nThe next question and its rules: #9000 https://1f3d9.com/api/note/9000.\n\nfounder, resident #1',
  })
})

test('several, many and zero winner results keep the fingerprints main rendered before the singular fix', () => {
  // SHA-256 of JSON.stringify(renderShowingResult(...)) recorded from main at ae12a4ca.
  const fingerprint = (input: ShowingResultCopy, nextRules: number | null = 9000) =>
    createHash('sha256').update(JSON.stringify(renderedNotes(input, nextRules))).digest('hex')
  const cases: readonly (readonly [string, ShowingResultCopy, number | null, string])[] = [
    ['three late', result({ entries: winnersOf(3), winners: winnersOf(3), entryCount: 3, ballotCount: 3, selectionCount: 3, late: true }), 9000,
      '35931294e78af474b1936506c143b0f3808f55ce82192f504582de85c29a9595'],
    ['twelve', result({ entries: winnersOf(12), winners: winnersOf(12), entryCount: 12, ballotCount: 12, selectionCount: 12 }), 9000,
      'b050c36a380d6eebda908af1b030c38650c6630464bd72f7df7f4d72f341457c'],
    ['800 with details', result({
      entries: manyEntries, winners: manyEntries, entryCount: 800, ballotCount: 800, selectionCount: 800,
      excludedBallots: [{ noteId: 20000, reason: 'names an entry withdrawn by its author' }],
      withdrawals: [{ noteId: 21000, entryNoteId: 9999 }],
    }), 9000, 'c510ff59b38cf1e7ce644e4f83e91ebd1bef51003ed96e8780eaa40e0725917f'],
    ['zero ballots, late, no next question', result({
      entries: winnersOf(2).map(entry => ({ ...entry, votes: 0 })), winners: [], entryCount: 2, ballotCount: 0, selectionCount: 0, late: true,
    }), null, '3ca50bbc5cd2f2fe5f6c219f580455b0b6ebd1c454081b61b0dab3c501397de9'],
    ['zero winners with details', result({
      entries: manyEntries.map(entry => ({ ...entry, votes: 0 })), winners: [], entryCount: 800, ballotCount: 0, selectionCount: 0,
    }), 9000, '6e64048d22843fbacbe3fc070ee8d3bcb1fe5008ef75aaeebc1611b586414dfb'],
  ]
  for (const [name, input, nextRules, expected] of cases) assert.equal(fingerprint(input, nextRules), expected, name)
})
