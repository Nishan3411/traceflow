import type { Trace, TraceSpan } from './types'

export type Piece = { service: string; from: number; to: number }

/** The critical path as one line, with neighbouring pieces of the same service joined. */
export function line(t: Pick<Trace, 'spans' | 'critical_path'>): Piece[] {
  const of = new Map(t.spans.map((s) => [s.span_id, s.service]))
  const out: Piece[] = []
  for (const c of [...t.critical_path].sort((a, b) => a.start_ms - b.start_ms)) {
    const service = of.get(c.span_id) ?? 'unknown', last = out[out.length - 1]
    if (last?.service === service && c.start_ms - last.to < 0.001) last.to = c.end_ms
    else out.push({ service, from: c.start_ms, to: c.end_ms })
  }
  return out
}

/** The span that the request waits for at one moment. */
export const waitingFor = (t: Pick<Trace, 'critical_path'>, ms: number) => t.critical_path.find((c) => ms >= c.start_ms && ms < c.end_ms)?.span_id

/** The spans above one span, from the root down. */
export function above(spans: TraceSpan[], id: string): Set<string> {
  const m = new Map(spans.map((s) => [s.span_id, s.parent_id])), out = new Set<string>()
  for (let p = m.get(id); p && m.has(p) && !out.has(p); p = m.get(p)) out.add(p)
  return out
}

/** Finds text in names, services, statements and attributes. Words with = compare an attribute: http.method=POST. */
export function matches(s: TraceSpan, text: string): boolean {
  return text.toLowerCase().split(/\s+/).filter(Boolean).every((w) => {
    const [k, v] = w.split('=')
    if (v !== undefined) return Object.entries(s.attrs ?? {}).some(([a, b]) => a.toLowerCase() === k && String(b).toLowerCase().includes(v))
    if (w === 'error') return s.error
    return `${s.service} ${s.name} ${s.op} ${s.db_statement ?? ''} ${Object.values(s.attrs ?? {}).join(' ')}`.toLowerCase().includes(w)
  })
}
