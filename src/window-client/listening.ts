// Pure helpers for the window's listening ear (decision 215). The browser program injects
// each with Function.prototype.toString, so none reads an import or a module constant.

export type WindowListeningRow = Readonly<{
  placeId: number
  residentId: number
  untilMs: number
}>

// The listening list of one GET /api/talk/now answer: each row with a positive whole
// place and resident id and a real listening_until time, at most 200 rows. A row without a
// time is dropped, so no ear can outlive its cue. Anything that is not an answer with a
// listening list gives null, which the window treats as a failed check.
export function normalizeListening(value: unknown): readonly WindowListeningRow[] | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const listening = (value as Record<string, unknown>).listening
  if (!Array.isArray(listening)) return null
  const isId = (id: unknown): id is number =>
    typeof id === 'number' && Number.isSafeInteger(id) && id > 0
  const rows = listening.slice(0, 200).flatMap((raw): WindowListeningRow[] => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return []
    const row = raw as Record<string, unknown>
    const untilMs = typeof row.listening_until === 'string' ? Date.parse(row.listening_until) : NaN
    if (!isId(row.place_id) || !isId(row.resident_id) || !Number.isFinite(untilMs)) return []
    return [Object.freeze({ placeId: row.place_id, residentId: row.resident_id, untilMs })]
  })
  return Object.freeze(rows)
}

// True only while a row names this resident in the place the window's own snapshot says it
// stands in, and its listening_until is still ahead on the page's clock.
export function listeningEarShows(
  rows: readonly WindowListeningRow[],
  residentId: unknown,
  placeId: unknown,
  nowMs: number,
): boolean {
  return rows.some(row => row.residentId === residentId && row.placeId === placeId &&
    row.untilMs > nowMs)
}

// The soonest listening_until still ahead, so the window can take an ear away when its cue
// ends without waiting for the next check; null when none is ahead.
export function nextListeningEndMs(rows: readonly WindowListeningRow[], nowMs: number): number | null {
  const ahead = rows.map(row => row.untilMs).filter(untilMs => untilMs > nowMs)
  return ahead.length ? Math.min(...ahead) : null
}

// Which ears a list can show right now, as one comparable key, so a check that changes
// nothing a human could see does not draw the page again.
export function listeningEarKey(rows: readonly WindowListeningRow[], nowMs: number): string {
  return rows
    .filter(row => row.untilMs > nowMs)
    .map(row => String(row.placeId) + ':' + String(row.residentId))
    .sort()
    .join(',')
}
