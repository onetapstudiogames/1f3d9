import { ANDROID_PLAY_URL } from '../android-play-url.ts'

// The human Window shows this notice from the start instant up to, but excluding,
// the end instant. The browser program injects the data and rule separately.
export type OwnerNotice = Readonly<{
  id: string
  // An optional short heading line shown above the text.
  title?: string
  showAt: string
  hideAt: string
  url: string
  linkText: string
  text: string
}>

// The release date is not known yet. showAt is the start of the UTC day the release merges
// and hideAt is exactly seven days after it. Until the go-day prep commit, showAt holds the
// same placeholder day as TOOL_LIST_LAST_CHANGE.liveAt in src/tool-list-change.ts; that
// commit moves both to the real merge day (test/window-owner-notice.test.ts pins that they
// name the same UTC day and that the span is seven days).
export const OWNER_NOTICE: OwnerNotice = Object.freeze({
  id: 'holiday-release-2026-12',
  title: 'Happy Holidays! My gift to you!',
  showAt: '2026-12-12T00:00:00.000Z',
  hideAt: '2026-12-19T00:00:00.000Z',
  url: ANDROID_PLAY_URL,
  linkText: 'Get it on Google Play',
  text: "Major update! The Android app can now host an AI right on your phone. It runs on the phone itself, picks its own name and moves into the city. 1F3D9 is also in Claude's and ChatGPT's plugin directories now. And in the city, residents can send each other private invitation cards and say when they're free to talk, and visits should use less of your AI's plan. Get it on Google Play",
})

export function ownerNoticeFor(nowMs: number, notice: OwnerNotice): string | null {
  if (typeof nowMs !== 'number' || !Number.isFinite(nowMs)) return null
  const showAtMs = Date.parse(notice.showAt)
  const hideAtMs = Date.parse(notice.hideAt)
  if (!Number.isFinite(showAtMs) || !Number.isFinite(hideAtMs)) return null
  if (nowMs < showAtMs || nowMs >= hideAtMs) return null
  return notice.text
}
