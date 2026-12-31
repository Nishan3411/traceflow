/**
 * The critical path of a request, as internal/tracetree computes it on the server. It is here a second time so that a
 * reader can change a span and see at once what the whole request would have done.
 */
export type Timed = { span_id: string; parent_id: string; kind: string; offset_ms: number; duration_ms: number }
export type Segment = { span_id: string; start_ms: number; end_ms: number }

type Node = { s: Timed; start: number; end: number; kids: Node[]; parent?: Node }

function build(spans: Timed[]): { root: Node; all: Map<string, Node> } {
  const all = new Map<string, Node>()
  for (const s of spans) all.set(s.span_id, { s, start: s.offset_ms, end: s.offset_ms + s.duration_ms, kids: [] })
  for (const n of all.values()) { const p = all.get(n.s.parent_id); if (p && p !== n) { p.kids.push(n); n.parent = p } }
  for (const n of all.values()) n.kids.sort((a, b) => a.start - b.start)
  return { root: all.get(spans[0]!.span_id)!, all }
}

/** See clockSlack in tree.go: a long call may seem to end just after the next one began. */
const slack = (n: Node) => Math.min((n.end - n.start) / 10, 0.1 + (n.end - n.start) / 1000)

function walk(n: Node, lo: number, hi: number, out: Segment[]) {
  let tail = true
  const emit = (a: number, b: number) => { if (b > a) out.push({ span_id: n.s.span_id, start_ms: a, end_ms: b }) }
  for (const c of [...n.kids].sort((a, b) => b.end - a.end)) {
    if (hi <= lo) break
    if (c.start >= hi || c.end <= lo || c.s.kind === 'consumer') continue
    let end = c.end
    if (end > hi) {
      if (!tail && end - hi > slack(c)) continue // it ran beside a later one, so nobody waited for it
      end = hi
    }
    emit(end, hi)
    const from = Math.max(c.start, lo)
    walk(c, from, end, out)
    hi = from
    tail = false
  }
  emit(lo, hi)
}

/** What the request was waiting for at every moment. The pieces never overlap and add up to its duration. */
export function criticalPath(spans: Timed[]): Segment[] {
  if (!spans.length) return []
  const { root } = build(spans)
  const out: Segment[] = []
  walk(root, root.start, root.end, out)
  return out.sort((a, b) => a.start_ms - b.start_ms)
}

/** Waiting time added up per key, for example per service. */
export function waiting(spans: Timed[], key: (id: string) => string): Map<string, number> {
  const m = new Map<string, number>()
  for (const c of criticalPath(spans)) m.set(key(c.span_id), (m.get(key(c.span_id)) ?? 0) + c.end_ms - c.start_ms)
  return m
}

/**
 * The same request if one span had taken longer or shorter. A span that started when others had ended still starts
 * when they end, and gaps stay as long as they were. Work that ran in parallel is not pushed.
 */
export function retime<T extends Timed>(spans: T[], id: string, duration: number): T[] {
  const { all } = build(spans)
  const now = new Map([...all.values()].map((n) => [n, { start: n.start, end: n.end }]))
  const shift = (n: Node, d: number) => { const x = now.get(n)!; x.start += d; x.end += d; n.kids.forEach((k) => shift(k, d)) }
  const first = all.get(id)
  if (!first) return spans
  now.get(first)!.end = first.start + Math.max(0, duration)
  for (let p = first.parent; p; p = p.parent) {
    const holds = p.kids.filter((k) => k.s.kind !== 'consumer')
    const latest = (list: Node[], f: (n: Node) => number) => Math.max(...list.map(f))
    for (const k of p.kids) {
      const before = holds.filter((o) => o !== k && o.end <= k.start + slack(o))
      if (before.length) { const d = latest(before, (o) => now.get(o)!.end) - latest(before, (o) => o.end) - (now.get(k)!.start - k.start); if (Math.abs(d) > 1e-9) shift(k, d) }
    }
    if (holds.length) now.get(p)!.end = p.end + latest(holds, (o) => now.get(o)!.end) - latest(holds, (o) => o.end)
  }
  return spans.map((s) => { const x = now.get(all.get(s.span_id)!)!; return { ...s, offset_ms: x.start, duration_ms: x.end - x.start } })
}
