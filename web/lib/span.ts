/** Lengths of time as the server writes them: 90s, 15m, 6h, 7d. */
export const RANGES = ['5m', '15m', '1h', '6h', '24h', '7d', '30d'] as const
const UNIT: Record<string, number> = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 }

export function parse(range: string): number | null {
  const m = /^(\d+)([smhd])$/.exec(range)
  const v = m ? Number(m[1]) * UNIT[m[2]!]! : 0
  return v >= 1000 && v <= 90 * UNIT.d! ? v : null
}

/** The shortest way to write a length in whole seconds. */
export function write(ms: number): string {
  const s = Math.max(1, Math.round(ms / 1000))
  for (const [u, n] of [['d', 86400], ['h', 3600], ['m', 60]] as const) if (s % n === 0) return `${s / n}${u}`
  return `${s}s`
}

export type Window = { from: number; to: number }

/** What the strip shows: the window and what lies around it, up to now. */
export function scope(w: Window, now: number): Window {
  const len = w.to - w.from
  const wide = Math.min(Math.max(len * 4, 30 * 60_000), 90 * UNIT.d!)
  const to = Math.min(now, Math.max(w.to + wide * 0.35, w.from + wide))
  return { from: to - wide, to }
}

/** Keeps a chosen window inside the past and at least five seconds long. */
export function fit(a: number, b: number, now: number): Window {
  let from = Math.min(a, b), to = Math.max(a, b)
  if (to - from < 5000) { const mid = (from + to) / 2; from = mid - 2500; to = mid + 2500 }
  if (to > now) { from -= to - now; to = now }
  return { from: Math.round(from), to: Math.round(to) }
}
