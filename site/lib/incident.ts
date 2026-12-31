import raw from '~/data/incident.json'
import type { RootCause } from '@/lib/types'

/** One dot is one checkout: when it was finished, in milliseconds since the first slow one, how long it took, and whether it failed. */
export type Dot = [number, number, number]
type Incident = { service: string; op: string; from_ms: number; to_ms: number; fired_ms: number; resolved_ms: number; peak_ms: number; traces: Dot[]; root_cause: RootCause }
const file = raw as unknown as Incident
// The recording has the time at which each one began.
export const incident: Incident = { ...file, traces: file.traces.map(([t, ms, bad]) => [t + ms, ms, bad]) }
export const quantile = (sorted: number[], q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0
export const FROM = Math.min(...incident.traces.map((d) => d[0]))
export const TO = Math.max(...incident.traces.map((d) => d[0]))
