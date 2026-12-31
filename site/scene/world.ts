import type { Trace } from '@/lib/types'

/** One unit of the world is this many milliseconds, along x, from the first picture to the last. */
export const MS = 4
/** Distance between two services. */
export const LANE = 3.6
const ORDER = ['gateway', 'orders', 'inventory', 'payment', 'notification']

export type Slab = { id: string; service: string; name: string; from: number; to: number; row: number; z: number; y: number; half: [number, number, number]; db: boolean; wait: number }
export type Leg = { from: number; to: number; slab: number }
export type World = { slabs: Slab[]; legs: Leg[]; lanes: { name: string; z: number; from: number }[]; total: number }
export type Recorded = Pick<Trace, 'spans' | 'critical_path' | 'services' | 'duration_ms'>

/** Puts a recorded trace into the world: one lane per service, and work of the same service on top of its caller. */
export function world(t: Recorded): World {
  const lane = (s: string) => (ORDER.indexOf(s) - 2) * LANE
  const of = new Map(t.spans.map((s) => [s.span_id, s]))
  const slabs = t.spans.map((s, row): Slab => {
    const upper = of.get(s.parent_id)?.service === s.service, db = !!s.db_statement
    const half: Slab['half'] = [Math.max(s.duration_ms / MS / 2, 0.035), upper ? (db ? 0.44 : 0.17) : 0.2, upper ? (db ? 0.72 : 0.62) : 1.05]
    return { id: s.span_id, service: s.service, name: s.db_statement?.split(/[ (]/).slice(0, 3).join(' ').replace(/ (SET|INTO)$/, '') ?? s.name, from: s.offset_ms, to: s.offset_ms + s.duration_ms, row, z: lane(s.service), y: upper ? 0.4 + half[1] : 0.2, half, db, wait: s.critical_ms }
  })
  const legs = [...t.critical_path].sort((a, b) => a.start_ms - b.start_ms).map((c): Leg => ({ from: c.start_ms, to: c.end_ms, slab: slabs.findIndex((s) => s.id === c.span_id) }))
  return { slabs, legs, lanes: ORDER.map((name) => ({ name, z: lane(name), from: Math.min(...slabs.filter((s) => s.service === name).map((s) => s.from)) })), total: t.duration_ms }
}

/** What the request waits for at one moment. */
export const legAt = (w: World, ms: number) => w.legs.find((l) => ms < l.to) ?? w.legs[w.legs.length - 1]!
