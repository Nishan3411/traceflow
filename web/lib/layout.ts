export type Placed = { id: string; column: number; row: number }

/**
 * Places a call graph in columns: callers left of callees. Back edges of a
 * cycle are ignored for placement, so any graph terminates. Within a column,
 * nodes are ordered by the mean position of their callers to avoid crossings.
 */
export function layered(nodes: string[], edges: [string, string][]): Placed[] {
  const out = new Map<string, string[]>(nodes.map((n) => [n, []]))
  const into = new Map<string, number>(nodes.map((n) => [n, 0]))
  for (const [a, b] of edges) if (a !== b && out.has(a) && out.has(b)) { out.get(a)!.push(b); into.set(b, into.get(b)! + 1) }
  const state = new Map<string, 1 | 2>()
  const order: string[] = []
  const forward: [string, string][] = []
  const visit = (root: string) => {
    if (state.has(root)) return
    const stack: { n: string; i: number }[] = [{ n: root, i: 0 }]
    state.set(root, 1)
    while (stack.length) {
      const f = stack[stack.length - 1]!
      const next = out.get(f.n)![f.i++]
      if (next === undefined) { state.set(f.n, 2); order.unshift(f.n); stack.pop() }
      else if (state.get(next) !== 1) {
        forward.push([f.n, next])
        if (!state.has(next)) { state.set(next, 1); stack.push({ n: next, i: 0 }) }
      }
    }
  }
  const sorted = [...nodes].sort((a, b) => into.get(a)! - into.get(b)! || a.localeCompare(b))
  sorted.forEach(visit)
  const column = new Map(nodes.map((n) => [n, 0]))
  for (const n of order) for (const [a, b] of forward) if (a === n) column.set(b, Math.max(column.get(b)!, column.get(a)! + 1))
  const row = new Map<string, number>()
  const result: Placed[] = []
  for (let c = 0; c <= Math.max(0, ...column.values()); c++) {
    const weight = (n: string) => { const r = forward.filter(([a, b]) => b === n && row.has(a)).map(([a]) => row.get(a)!); return r.length ? r.reduce((x, y) => x + y, 0) / r.length : 0 }
    nodes.filter((n) => column.get(n) === c).sort((a, b) => weight(a) - weight(b) || a.localeCompare(b)).forEach((n, i) => { row.set(n, i); result.push({ id: n, column: c, row: i }) })
  }
  return result
}
