'use client'

import { useServiceColor } from '@/lib/colors'
import { dur, pct } from '@/lib/format'
import { line } from '@/lib/trace'
import type { Trace } from '@/lib/types'

/** A request as one line: what it waited for, from the first to the last moment. The longest wait is orange. */
export function PathStrip({ trace, scale, height = 14 }: { trace: Pick<Trace, 'spans' | 'critical_path' | 'duration_ms'>; scale?: number; height?: number }) {
  const color = useServiceColor()
  const pieces = line(trace), full = scale ?? trace.duration_ms
  const top = pieces.reduce((a, b) => (b.to - b.from > a.to - a.from ? b : a), pieces[0]!)
  return (
    <span className="path" style={{ height }} role="img" aria-label={pieces.length ? `Longest wait: ${top.service}, ${dur(top.to - top.from)}` : 'No path'}>
      {pieces.map((p) => <i key={p.from} title={`${p.service} ${dur(p.to - p.from)}`} style={{ left: `${(100 * p.from) / full}%`, width: `max(1px, calc(${(100 * (p.to - p.from)) / full}% - 1px))`, background: p === top ? 'var(--wait-fill)' : color(p.service) }} />)}
    </span>
  )
}

/** The same time added up per service, with names. */
export function Shares({ trace }: { trace: Trace }) {
  const color = useServiceColor()
  const list = trace.services.filter((s) => s.critical_ms > 0).sort((a, b) => b.critical_ms - a.critical_ms)
  return (
    <ul className="shares">
      {list.map((s, i) => <li key={s.service} style={{ flexGrow: Math.max(s.share, 0.02) }}><i style={{ background: i ? color(s.service) : 'var(--wait-fill)' }} /><b>{s.service}</b><span className="num">{dur(s.critical_ms)}</span><span className="num muted">{pct(s.share, s.share < 0.1 ? 1 : 0)}</span></li>)}
    </ul>
  )
}
