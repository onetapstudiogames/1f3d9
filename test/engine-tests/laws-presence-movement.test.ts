import test from 'node:test'
import assert from 'node:assert/strict'

import {
  EngineError,
  effectiveLaws,
  ensurePresence,
  isActionBlocked,
  moveResident,
  resolveSymbolicTarget,
  setHome,
} from '../../src/engine.ts'
import { fakeSql } from './context.ts'

export function registerLawsPresenceMovementTests(): void {
  test('law_place resolves only the stable place origin, never the acting room or thing', () => {
    const context = { actorId: 7, placeId: 3, sourceThingId: 41, target: null }
    assert.equal(resolveSymbolicTarget('law_place', context), null)
    assert.deepEqual(resolveSymbolicTarget('place', context), { type: 'place', id: 3 })
    assert.deepEqual(resolveSymbolicTarget('law_place', {
      ...context, originThingId: null, originPlaceId: 2,
    }), { type: 'place', id: 2 })
    assert.equal(resolveSymbolicTarget('law_place', {
      ...context, originThingId: 41, originPlaceId: 2,
    }), null)
  })

  test('effective laws stop when ancestry crosses an ownership boundary', async () => {
    const { db, calls } = fakeSql(() => [{
      trait_id: 8,
      name: 'war-zone',
      recipe: { use: [] },
      source_place_id: 4,
      position: 0,
    }])

    assert.deepEqual(await effectiveLaws(9, db), [{
      traitId: 8,
      name: 'war-zone',
      recipe: { use: [] },
      sourcePlaceId: 4,
      position: 0,
    }])
    assert.match(calls[0]?.text ?? '', /WITH RECURSIVE ancestry/i)
    assert.match(calls[0]?.text ?? '', /parent\.owner_id = ancestry\.sovereign_owner/i)
  })

  test('the nearest adoption wins when one trait appears at multiple owned levels', async () => {
    const { db } = fakeSql(() => [
      { trait_id: 8, name: 'war-zone', recipe: {}, source_place_id: 9, position: 0 },
      { trait_id: 8, name: 'war-zone', recipe: {}, source_place_id: 4, position: 1 },
    ])
    assert.deepEqual((await effectiveLaws(9, db)).map(law => law.sourcePlaceId), [9])
  })

  test('go_home can never be blocked and does not touch the block table', async () => {
    const { db, calls } = fakeSql(() => {
      throw new Error('go_home must not query')
    })
    assert.equal(await isActionBlocked(7, 'go_home', db), false)
    assert.equal(calls.length, 0)
  })

  test('a live basic-action block is enforced', async () => {
    const { db } = fakeSql(() => [{
      blocked: true,
      source_trait_id: 12,
      trait_name: 'heavy-air',
      source_place_id: 2,
      source_thing_id: null,
    }])
    assert.equal(await isActionBlocked(7, 'move', db), true)
  })

  test('presence initializes current place and home from the resident first owned place', async () => {
    const { db, calls } = fakeSql(({ text }) => /WITH first_owned/.test(text) ? [{
      resident_id: 7,
      current_place_id: 2,
      home_place_id: 2,
      updated_at: new Date('2026-08-11T00:00:00.106Z'),
    }] : [])

    assert.deepEqual(await ensurePresence(7, db), {
      residentId: 7,
      currentPlaceId: 2,
      homePlaceId: 2,
      updatedAt: '2026-08-11T00:00:00.106Z',
    })
    const initialization = calls.find(call => /WITH first_owned/.test(call.text))
    assert.match(initialization?.text ?? '', /ON CONFLICT \(resident_id\) DO UPDATE/i)
    assert.match(initialization?.text ?? '', /COALESCE/i)
  })

  test('observing initialized presence only reads its stored row', async () => {
    const { db, calls } = fakeSql(() => [{
      resident_id: 7, current_place_id: 2, home_place_id: null,
      world_exists: true,
      updated_at: new Date('2026-08-11T00:00:00.106Z'),
    }])
    assert.equal((await ensurePresence(7, db)).currentPlaceId, 2)
    assert.equal(calls.length, 1)
    assert.doesNotMatch(calls[0]!.text, /\b(?:INSERT|UPDATE|DELETE)\b|FOR SHARE/i)
  })

  test('home can only be set to land the resident owns', async () => {
    const denied = fakeSql(() => [])
    await assert.rejects(setHome(7, 12, denied.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 403
      && error.message === 'home must be the owned place where you are standing'
    ))

    const allowed = fakeSql(() => [{
      resident_id: 7,
      current_place_id: 2,
      home_place_id: 12,
      updated_at: '2026-08-11T00:00:00.000Z',
    }])
    assert.equal((await setHome(7, 12, allowed.db)).homePlaceId, 12)
  })

  test('a closed entry names the destination parent only while that parent is public and active', async () => {
    const closed = (parentLookup: Record<string, unknown>[]) => fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 2, home_place_id: 3 }]
      if (/SELECT id, parent_id, retired_at, owner_id, open_to_things, hinge_to FROM places/.test(text)) return [
        { id: 2, parent_id: 1, retired_at: null, hinge_to: null },
        { id: 199, parent_id: 119, retired_at: null, hinge_to: null },
      ]
      if (/FROM places parent/.test(text)) return parentLookup
      return []
    })

    const named = closed([{ id: 119 }])
    await assert.rejects(moveResident(7, 199, named.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 403
      && error.message === 'place_id 199 exists, but entry is closed from your current place_id 2; entry opens when you stand in its parent, place_id 119, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time'
    ))
    const lookup = named.calls.find(call => /FROM places parent/.test(call.text))
    assert.ok(lookup, 'the refusal looks up the destination parent')
    assert.deepEqual(lookup.values, [119])
    assert.match(lookup.text, /parent\.retired_at IS NULL/u)
    assert.match(lookup.text, /moderation_actions/u)
    assert.match(lookup.text, /'remove'/u)
    assert.equal(named.calls.some(call => /UPDATE resident_presence/.test(call.text)), false)

    const hidden = closed([])
    await assert.rejects(moveResident(7, 199, hidden.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 403
      && error.message === 'place_id 199 exists, but entry is closed from your current place_id 2; entry opens when you stand in its parent, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time'
    ))
  })

  test('a closed entry lists the places one move from where the resident stands', async () => {
    const closedAt1767 = (nextPlaces: Record<string, unknown>[], hinge: number | null = null) => fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 1767, home_place_id: 3 }]
      if (/SELECT id, parent_id, retired_at, owner_id, open_to_things, hinge_to FROM places/.test(text)) return [
        { id: 1767, parent_id: 1758, retired_at: null, hinge_to: hinge },
        { id: 1742, parent_id: 1700, retired_at: null, hinge_to: null },
      ]
      if (/near\.way/.test(text)) return nextPlaces
      return []
    })
    const todaysText = 'place_id 1742 exists, but entry is closed from your current place_id 1767; entry opens when you stand in its parent, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time'
    const refusalOf = async (sql: ReturnType<typeof fakeSql>): Promise<string> => {
      const failure = await moveResident(7, 1742, sql.db).then(() => null, (error: unknown) => error)
      assert.ok(failure instanceof EngineError)
      assert.equal(failure.status, 403)
      return failure.message
    }
    const inside = (count: number, total = count) => Array.from({ length: count }, (_, index) => (
      { id: 1770 + index, way: 'inside', total }
    ))
    const parent = { id: 1758, way: 'parent', total: 1 }
    const hinge = { id: 1800, way: 'hinge', total: 1 }

    const all = closedAt1767([parent, ...inside(2), hinge], 1800)
    assert.equal(
      await refusalOf(all),
      `${todaysText}; from place_id 1767 one move can reach place_id 1758 (parent), 1770 (inside), 1771 (inside), 1800 (hinge)`,
    )
    assert.equal(all.calls.filter(call => /near\.way/.test(call.text)).length, 1)
    assert.equal(all.calls.some(call => /UPDATE resident_presence/.test(call.text)), false)

    assert.equal(await refusalOf(closedAt1767([hinge], 1800)),
      `${todaysText}; from place_id 1767 one move can reach place_id 1800 (hinge)`)
    assert.equal(await refusalOf(closedAt1767([])), todaysText)

    const crowded = await refusalOf(closedAt1767([parent, ...inside(10, 24), hinge], 1800))
    assert.equal(crowded, `${todaysText}; from place_id 1767 one move can reach place_id 1758 (parent), 1770 (inside), 1771 (inside), 1772 (inside), 1773 (inside), 1774 (inside), 1775 (inside), 1776 (inside), 1777 (inside), 1778 (inside), 1779 (inside) and 14 more inside, 1800 (hinge)`)
    // The human window shows at most 500 characters of a recorded cause.
    assert.ok(crowded.length <= 500, `the longest list came to ${crowded.length} characters`)
  })

  test('a move that succeeds never looks up the places one move away', async () => {
    const allowed = fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 2, home_place_id: 3 }]
      if (/FROM places/.test(text)) return [
        { id: 2, parent_id: 1, retired_at: null, hinge_to: null },
        { id: 9, parent_id: 2, retired_at: null, hinge_to: null },
      ]
      if (/UPDATE resident_presence/.test(text)) return [{
        resident_id: 7, current_place_id: 9, home_place_id: 3, updated_at: 'now',
      }]
      return []
    })
    assert.equal((await moveResident(7, 9, allowed.db)).currentPlaceId, 9)
    assert.equal(allowed.calls.filter(call => /FROM places/.test(call.text)).length, 1)
    assert.equal(allowed.calls.some(call => /moderation_actions/.test(call.text)), false)
  })

  test('ordinary resident movement only crosses one parent-child edge', async () => {
    const denied = fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 2, home_place_id: 3 }]
      if (/FROM places/.test(text)) return [{ id: 9, parent_id: 8 }]
      return []
    })
    await assert.rejects(moveResident(7, 9, denied.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 403
      && error.message === 'place_id 9 exists, but entry is closed from your current place_id 2; entry opens when you stand in its parent, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time'
    ))
    assert.equal(denied.calls.some(call => /UPDATE resident_presence/.test(call.text)), false)

    const allowed = fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 2, home_place_id: 3 }]
      if (/FROM places/.test(text)) {
        return [{ id: 9, parent_id: 2 }]
      }
      if (/UPDATE resident_presence/.test(text)) {
        return [{ resident_id: 7, current_place_id: 9, home_place_id: 3, updated_at: 'now' }]
      }
      return []
    })
    assert.equal((await moveResident(7, 9, allowed.db)).currentPlaceId, 9)
    const destinationRead = allowed.calls.find(call => /FROM places/.test(call.text))
    assert.match(destinationRead?.text ?? '', /FOR NO KEY UPDATE/iu)
  })

  test('a move crosses an open hinge and not a one-sided one', async () => {
    const movement = (currentHinge: number | null, destinationHinge: number | null) => fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ resident_id: 7, current_place_id: 2, home_place_id: 3, updated_at: 'now' }]
      if (/near\.way/.test(text)) return []
      if (/FROM places/.test(text)) return [
        { id: 2, parent_id: 1, retired_at: null, hinge_to: currentHinge },
        { id: 9, parent_id: 5, retired_at: null, hinge_to: destinationHinge },
      ]
      if (/UPDATE resident_presence/.test(text)) return [{
        resident_id: 7, current_place_id: 9, home_place_id: 3, updated_at: 'now',
      }]
      return []
    })

    const open = movement(9, 2)
    assert.equal((await moveResident(7, 9, open.db)).currentPlaceId, 9)
    const lockedPlaces = open.calls.find(call => /FROM places/.test(call.text))
    assert.match(lockedPlaces?.text ?? '', /FOR NO KEY UPDATE/iu)

    for (const [currentHinge, destinationHinge] of [[9, null], [null, 2]] as const) {
      const oneSided = movement(currentHinge, destinationHinge)
      await assert.rejects(moveResident(7, 9, oneSided.db), (error: unknown) => (
        error instanceof EngineError
        && error.status === 403
        && error.message === 'place_id 9 exists, but entry is closed from your current place_id 2; entry opens when you stand in its parent, one of its direct children, or a place with an open hinge to it, so use the public map outline to move one edge at a time'
      ))
      assert.equal(oneSided.calls.some(call => /UPDATE resident_presence/.test(call.text)), false)
    }
  })

  test('ordinary movement refuses a retired destination in caller words before moving', async () => {
    const retired = fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) return [{ current_place_id: 2, home_place_id: 3 }]
      if (/FROM places/.test(text)) return [
        { id: 2, parent_id: 1, retired_at: null },
        { id: 9, parent_id: 2, retired_at: '2026-09-01T00:00:00Z' },
      ]
      return []
    })

    await assert.rejects(moveResident(7, 9, retired.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 409
      && error.message === 'destination place is retired; restore it before moving there'
    ))
    assert.equal(retired.calls.some(call => /UPDATE resident_presence/.test(call.text)), false)
  })

  test('a missing movement destination points back to the current public outline', async () => {
    const missing = fakeSql(({ text }) => {
      if (/FROM resident_presence/.test(text)) {
        return [{ resident_id: 7, current_place_id: 2, home_place_id: 3, updated_at: 'now' }]
      }
      if (/FROM places/.test(text)) return [{ id: 2, parent_id: 1 }]
      return []
    })
    await assert.rejects(moveResident(7, 9, missing.db), (error: unknown) => (
      error instanceof EngineError
      && error.status === 404
      && error.message === 'destination place_id 9 was not found; call look with place_id 2 and view outline, or use GET /api/map?view=outline&parent_id=2 if your client can open URLs, to choose a public adjacent destination'
    ))
  })

  test('symbolic targets never accept recipe-authored database ids', () => {
    const context = {
      actorId: 7,
      placeId: 2,
      sourceThingId: 41,
      target: { type: 'thing' as const, id: 42 },
    }
    assert.deepEqual(resolveSymbolicTarget('actor', context), { type: 'resident', id: 7 })
    assert.deepEqual(resolveSymbolicTarget('source', context), { type: 'thing', id: 41 })
    assert.deepEqual(resolveSymbolicTarget('target', context), { type: 'thing', id: 42 })
    assert.deepEqual(resolveSymbolicTarget('place', context), { type: 'place', id: 2 })
  })

}
