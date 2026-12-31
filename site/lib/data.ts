import { dur, pct } from '@/lib/format'
import normalRaw from '~/data/normal.json'
import slowRaw from '~/data/slow.json'
import type { Recorded } from '~/scene/world'

export type Line = { at_ms: number; service: string; level: string; body: string; span_id: string }
type File = Recorded & { trace_id: string; logs: Line[] }
export const slow = slowRaw as unknown as File
export const normal = normalRaw as unknown as File

const took = (name: string) => dur(slow.spans.find((s) => s.name === name)!.duration_ms)
export const fact = { session: took('check session'), pick: took('pick warehouse'), fraud: took('fraud check'), card: took('authorize card'), reprice: took('reprice order'), share: pct(slow.services[0]!.share, 0) }
