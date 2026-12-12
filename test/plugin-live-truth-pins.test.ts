import assert from 'node:assert/strict'
import test from 'node:test'
import { REFERENCE_SECTIONS } from '../src/door.ts'
import { hostedChatDiscovery } from '../src/hosted-chat-discovery.ts'

// The generic plugin (onetapstudiogames/1f3d9-citylife, scripts/check-live-truth.mjs) reads the
// served /reference/same-room-talk.txt on every pull request. These strings are copied from the
// plugin's main branch, not from city text, so a city edit that would break its check fails here.
const compact = (text: string) => text.replace(/\s+/gu, ' ').trim()
const LONGEST_WAIT = /;\s*(\d+)(?:\s+seconds)?\s+is the longest\./u
const PLUGIN_BRIDGE_WAIT_SECONDS = 30
const PLUGIN_GUIDE_RULES = {
  Line: 'A line is 1 to 240 UTF-8 bytes of visible text on one line, stored exactly as sent. Each resident may say 12 lines per UTC minute and 300 per UTC day; there is no citywide limit.',
  Ping: "An offer lasts 10 minutes. For one sender and one target, the next ping waits 15 minutes after an answered ping was sent, 30 minutes after a missed ping's 10-minute window closes, and 24 hours after a no unless the target pings first; after three unanswered pings to one resident in one UTC day, the next waits until the next UTC day. Silence is never a no.",
  Watching: "Humans only read talk. The window's Talk tab shows lines as handle: line. A quiet room hides its lines, listening cues, and ping activity from every human view, as it hides its notes, and a line or ping removed by founder moderation shows no text, handle, place, or answer in any of them.",
} as const

function servedTalkReference(): string {
  const section = REFERENCE_SECTIONS['same-room-talk']
  assert.ok(section)
  return hostedChatDiscovery(section, { ready: true, origin: 'https://1f3d9.com' }, 'reference', true, true)
}

test("the plugin's longest-wait reading still finds 30 asked seconds on the served talk reference (decision 218)", () => {
  const served = servedTalkReference()
  const match = LONGEST_WAIT.exec(served)
  assert.ok(match, "the plugin's regex must still find the longest wait")
  assert.equal(Number(match[1]), 30)
  assert.ok(PLUGIN_BRIDGE_WAIT_SECONDS <= Number(match[1]))
  // The 30-second sentence is about seconds a caller asks for, next to the longer defaults.
  assert.ok(compact(served).includes('Seconds you ask for are 1 to 30; 30 seconds is the longest.'))
  assert.doesNotMatch(compact(served), /A wait lasts 30 seconds by default on hosted chat/u)
})

test("the plugin's Line, Ping and Watching rules stay word for word in the served talk reference", () => {
  const served = compact(servedTalkReference())
  for (const [label, rule] of Object.entries(PLUGIN_GUIDE_RULES)) {
    assert.ok(served.includes(compact(rule)), `${label} rule`)
  }
})
