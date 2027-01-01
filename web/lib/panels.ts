/** What a dashboard is made of. The server keeps it as JSON and never looks inside, so it is checked here. */
export const KINDS = { latency: 'Response time', rate: 'Requests', errors: 'Error rate', spread: 'Spread of response times', stat: 'One number', endpoints: 'Slowest endpoints', volume: 'Log volume', metric: 'Stored metric', note: 'Text' } as const
export type Kind = keyof typeof KINDS
export const STATS = { rate: 'Requests per second', p50: 'Median', p95: 'p95', p99: 'p99', error_rate: 'Failed' } as const
export type PanelDef = { id: string; kind: Kind; title: string; w: number; service: string; op: string; metric: string; stat: keyof typeof STATS; text: string }
export type Board = { id: number; name: string; body: { panels: PanelDef[] }; updated: number }
export const WIDTHS = [3, 4, 6, 8, 12]
export const MAX = 24

export const panel = (p: Partial<PanelDef> = {}): PanelDef => ({ id: Math.random().toString(36).slice(2, 9), kind: 'latency', title: '', w: 6, service: '', op: '', metric: '', stat: 'p95', text: '', ...p })
export const nameOf = (p: PanelDef) => p.title || [KINDS[p.kind], p.kind === 'metric' ? p.metric : [p.service, p.op].filter(Boolean).join(' ')].filter(Boolean).join(', ')

/** Takes only what it knows out of a stored or imported dashboard. */
export function read(body: unknown): PanelDef[] {
  const list = (body as { panels?: unknown } | null)?.panels
  if (!Array.isArray(list)) return []
  const text = (v: unknown, max = 200) => (typeof v === 'string' ? v.slice(0, max) : '')
  return list.slice(0, MAX).flatMap((x: Record<string, unknown>) => {
    if (!x || typeof x !== 'object' || !(String(x.kind) in KINDS)) return []
    return [panel({ kind: x.kind as Kind, title: text(x.title), w: WIDTHS.includes(x.w as number) ? (x.w as number) : 6, service: text(x.service), op: text(x.op), metric: text(x.metric), stat: String(x.stat) in STATS ? (x.stat as keyof typeof STATS) : 'p95', text: text(x.text, 2000), ...(typeof x.id === 'string' && /^\w{1,20}$/.test(x.id) ? { id: x.id } : {}) })]
  })
}

export function move<T>(list: T[], from: number, to: number): T[] {
  const out = [...list], [x] = out.splice(from, 1)
  if (x !== undefined) out.splice(Math.min(out.length, Math.max(0, to)), 0, x)
  return out
}

/** A first dashboard for one service: the three questions, how they are spread, and where to look. */
export const starter = (service: string): PanelDef[] => [
  panel({ kind: 'stat', stat: 'rate', w: 3, service }), panel({ kind: 'stat', stat: 'p95', w: 3, service }), panel({ kind: 'stat', stat: 'p99', w: 3, service }), panel({ kind: 'stat', stat: 'error_rate', w: 3, service }),
  panel({ kind: 'latency', w: 8, service }), panel({ kind: 'spread', w: 4, service }), panel({ kind: 'rate', w: 6, service }), panel({ kind: 'errors', w: 6, service }), panel({ kind: 'endpoints', w: 12, service }),
]
