export function isoTimestamp(value: unknown): string | null {
  if (value == null) return null
  const date = value instanceof Date ? value : new Date(String(value))
  if (Number.isNaN(date.getTime())) throw new TypeError('invalid timestamp row')
  return date.toISOString()
}

/** An ISO UTC timestamp as a plain date and minute, like 2026-12-26 15:00 UTC. */
export function utcSlot(isoUtc: string): string {
  return `${isoUtc.slice(0, 10)} ${isoUtc.slice(11, 16)} UTC`
}
