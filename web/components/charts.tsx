'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { point, useCross } from '@/lib/cross'
import { axis, ticks, time, timeTicks } from '@/lib/format'
import { useTime } from '@/lib/time'
import type { Range } from '@/lib/types'

export type Series = { name: string; color: string; points: { t: number; v: number }[]; area?: boolean; dash?: boolean }
export type Marker = { t: number; label: string }

export function useWidth<T extends HTMLElement = HTMLDivElement>() {
  const ref = useRef<T>(null)
  const [w, setW] = useState(0)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const o = new ResizeObserver(([e]) => setW(Math.floor(e!.contentRect.width)))
    o.observe(el)
    return () => o.disconnect()
  }, [])
  return [ref, w] as const
}

/** Splits a series where buckets are missing: no data is not the same as zero. */
export function runs(points: { t: number; v: number }[], step: number): { t: number; v: number }[][] {
  const out: { t: number; v: number }[][] = []
  for (const p of points) {
    const cur = out[out.length - 1]
    if (cur && p.t - cur[cur.length - 1]!.t <= step * 1.5) cur.push(p)
    else out.push([p])
  }
  return out
}

/** Dragging across a chart chooses that period for the whole dashboard. */
export function useDrag(at: (px: number) => number) {
  const { show } = useTime()
  const [drag, setDrag] = useState<[number, number] | null>(null)
  const moved = useRef(false)
  const x = (e: React.PointerEvent) => e.clientX - e.currentTarget.getBoundingClientRect().left
  return {
    drag, moved,
    on: {
      onPointerDown: (e: React.PointerEvent) => { if (e.button === 0 && e.pointerType !== 'touch') { moved.current = false; setDrag([x(e), x(e)]); e.currentTarget.setPointerCapture(e.pointerId) } },
      onPointerUp: (e: React.PointerEvent) => {
        if (drag && Math.abs(x(e) - drag[0]) > 6) { moved.current = true; show(at(drag[0]), at(x(e))) }
        setDrag(null)
      },
      onPointerCancel: () => setDrag(null),
    },
    move: (e: React.PointerEvent) => drag && setDrag([drag[0], x(e)]),
  }
}

export function TimeChart({ title, series, range, format, markers = [], reference, height = 176, max, binary, onPick, pickHint, actions }: {
  title: string; series: Series[]; range: Range; format: (v: number) => string; markers?: Marker[]; reference?: { value: number; label: string }
  height?: number; max?: number; binary?: boolean; onPick?: (t: number) => void; pickHint?: string; actions?: React.ReactNode
}) {
  const [ref, w] = useWidth()
  const [at, setAt] = useState<number | null>(null)
  const [table, setTable] = useState(false)
  const cross = useCross()
  const clip = useId()
  const left = 54, right = 8, top = markers.length ? 20 : 8, bottom = 22
  const pw = Math.max(w - left - right, 10), ph = height - top - bottom
  const top1 = max ?? Math.max(0, reference?.value ?? 0, ...series.flatMap((s) => s.points.map((p) => p.v)))
  const ys = ticks(top1, height < 120 ? 2 : 4, binary)
  const yMax = max ?? ys[ys.length - 1]!
  // A bucket is drawn at its middle.
  const x = (t: number) => left + ((t + range.step / 2 - range.from) / (range.to - range.from)) * pw
  const y = (v: number) => top + ph - (Math.min(v, yMax) / yMax) * ph
  const times = [...new Set(series.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b)
  const nearest = (px: number) => times.reduce<number | null>((best, t) => (best === null || Math.abs(x(t) - px) < Math.abs(x(best) - px) ? t : best), null)
  const { drag, on, move, moved } = useDrag((px) => range.from + ((px - left) / pw) * (range.to - range.from))
  const aim = (t: number | null) => { setAt(t); point(t) }
  const key = (e: React.KeyboardEvent) => {
    const i = at === null ? times.length : times.indexOf(at)
    if (e.key === 'ArrowLeft') aim(times[Math.max(0, i - 1)] ?? null)
    else if (e.key === 'ArrowRight') aim(times[Math.min(times.length - 1, i + 1)] ?? null)
    else if (e.key === 'Escape') aim(null)
    else if ((e.key === 'Enter' || e.key === ' ') && at !== null && onPick) onPick(at)
    else return
    e.preventDefault()
  }
  const shown = at !== null && times.includes(at) ? at : null
  // Another chart is pointed at: show the same moment here.
  const echo = shown === null && cross !== null && cross >= range.from - range.step && cross <= range.to ? nearest(x(cross)) : null
  const mark = shown ?? echo
  const latest = series.map((s) => `${s.name} ${s.points.length ? format(s.points[s.points.length - 1]!.v) : 'no data'}`).join(', ')
  return (
    <figure className="chart">
      <div className="row between chart-head">
        <h3>{title}</h3>
        <div className="legend">{series.length > 1 && series.map((s) => <span key={s.name}><i className="key" style={{ borderColor: s.color, borderTopStyle: s.dash ? 'dashed' : 'solid' }} />{s.name}</span>)}
          {actions}
          <button className="btn quiet tiny" aria-pressed={table} onClick={() => setTable(!table)}>{table ? 'Chart' : 'Table'}<span className="sr"> of {title}</span></button>
        </div>
      </div>
      {table ? (
        <div className="scroll" tabIndex={0} role="region" aria-label={`${title} as a table`} style={{ maxHeight: height, overflowY: 'auto' }}>
          <table>
            <thead><tr><th scope="col">Time</th>{series.map((s) => <th key={s.name} scope="col" className="num">{s.name}</th>)}</tr></thead>
            <tbody>{[...times].reverse().map((t) => <tr key={t}><td className="mono">{time(t)}</td>{series.map((s) => { const p = s.points.find((p) => p.t === t); return <td key={s.name} className="num">{p ? format(p.v) : '-'}</td> })}</tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} className="plot" style={{ height }}>
          {w > 0 && (
            <svg height={height} viewBox={`0 0 ${w} ${height}`} role="img" aria-label={`${title}. Latest: ${latest || 'no data'}. Use the arrow keys to read values.`} tabIndex={0} onKeyDown={key} onBlur={() => aim(null)} {...on}
              onPointerMove={(e) => { move(e); aim(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left)) }} onPointerLeave={() => aim(null)}
              onClick={() => !moved.current && shown !== null && onPick?.(shown)} style={{ cursor: onPick && shown !== null ? 'pointer' : 'crosshair' }}>
              <clipPath id={clip}><rect x={left} y={0} width={pw} height={height} /></clipPath>
              {ys.filter((v) => v <= yMax * 1.0001).map((v) => (
                <g key={v}><line className="gridline" x1={left} x2={w - right} y1={y(v)} y2={y(v)} /><text x={left - 8} y={y(v) + 4} textAnchor="end">{axis(format(v))}</text></g>
              ))}
              {timeTicks(range.from, range.to, Math.max(2, Math.floor(pw / 84))).map(({ t, label }) => {
                const px = left + ((t - range.from) / (range.to - range.from)) * pw
                return px > left + 18 && px < w - 22 ? <text key={t} x={px} y={height - 5} textAnchor="middle">{label}</text> : null
              })}
              <g clipPath={`url(#${clip})`}>
                {series.map((s) => runs(s.points, range.step).map((r) => {
                  const d = r.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')
                  return (
                    <g key={`${s.name}${r[0]!.t}`}>
                      {s.area && r.length > 1 && <path d={`${d}L${x(r[r.length - 1]!.t).toFixed(1)},${top + ph}L${x(r[0]!.t).toFixed(1)},${top + ph}Z`} fill={s.color} opacity={0.14} />}
                      {r.length > 1 ? <path d={d} fill="none" stroke={s.color} strokeWidth={1.75} strokeDasharray={s.dash ? '5 4' : undefined} strokeLinejoin="round" strokeLinecap="round" /> : <circle cx={x(r[0]!.t)} cy={y(r[0]!.v)} r={2.5} fill={s.color} />}
                    </g>
                  )
                }))}
              </g>
              {reference && <g><line x1={left} x2={w - right} y1={y(reference.value)} y2={y(reference.value)} stroke="var(--ink-2)" strokeWidth={1.5} strokeDasharray="6 4" /><text x={w - right} y={y(reference.value) - 5} textAnchor="end">{reference.label}</text></g>}
              {markers.filter((m) => m.t >= range.from && m.t <= range.to).map((m, i, all) => {
                const px = left + ((m.t - range.from) / (range.to - range.from)) * pw
                const next = all[i + 1]
                const flip = px > w - 62 || (!!next && ((next.t - m.t) / (range.to - range.from)) * pw < 80 && px - left > 50)
                return <g key={m.label + m.t}><line x1={px} x2={px} y1={4} y2={top + ph} stroke="var(--ink)" strokeWidth={1.5} /><text className="mark" x={px + (flip ? -5 : 5)} y={12} textAnchor={flip ? 'end' : 'start'}>{m.label}</text></g>
              })}
              {drag && Math.abs(drag[1] - drag[0]) > 6 && <rect className="brush" x={Math.min(...drag)} width={Math.abs(drag[1] - drag[0])} y={top} height={ph} />}
              {mark !== null && !drag && (
                <g>
                  <line x1={x(mark)} x2={x(mark)} y1={top} y2={top + ph} stroke="var(--line-strong)" />
                  {series.map((s) => { const p = s.points.find((p) => p.t === mark); return p && <circle key={s.name} cx={x(p.t)} cy={y(p.v)} r={3.5} fill={s.color} stroke="var(--page)" strokeWidth={2} /> })}
                </g>
              )}
            </svg>
          )}
          {mark !== null && !drag && w > 0 && (
            <div className="tip" style={{ top: 6, ...(x(mark) > w / 2 ? { right: w - x(mark) + 12 } : { left: x(mark) + 12 }) }} aria-live={shown !== null ? 'polite' : undefined}>
              {shown !== null && <div className="muted">{time(mark)}</div>}
              <ul>{series.map((s) => { const p = s.points.find((p) => p.t === mark); return <li key={s.name}><i className="key" style={{ borderColor: s.color }} /><b>{p ? format(p.v) : '-'}</b>{shown !== null && <span className="muted">{s.name}</span>}</li> })}</ul>
              {shown !== null && pickHint && <div className="muted">{pickHint}</div>}
            </div>
          )}
        </div>
      )}
    </figure>
  )
}

export function Sparkline({ points, range, color = 'var(--q-2)', label, width = 110 }: { points: { t: number; v: number }[]; range?: Range; color?: string; label: string; width?: number }) {
  const h = 26
  if (!points.length) return <span className="muted">no data</span>
  const from = range?.from ?? points[0]!.t, to = range?.to ?? points[points.length - 1]!.t
  const max = Math.max(...points.map((p) => p.v)) || 1
  const step = range?.step ?? (points.length > 1 ? Math.min(...points.slice(1).map((p, i) => p.t - points[i]!.t)) : 1)
  const x = (t: number) => 2 + ((t - from) / Math.max(to - from, 1)) * (width - 4), y = (v: number) => h - 2 - (v / max) * (h - 5)
  return (
    <svg width={width} height={h} role="img" aria-label={label} style={{ display: 'block' }}>
      {runs(points, step).map((r) => r.length > 1
        ? <path key={r[0]!.t} d={r.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')} fill="none" stroke={color} strokeWidth={1.5} strokeLinejoin="round" />
        : <circle key={r[0]!.t} cx={x(r[0]!.t)} cy={y(r[0]!.v)} r={1.5} fill={color} />)}
    </svg>
  )
}

export function CountBars({ points, range, label }: { points: { t: number; count: number }[]; range: Range; label: string }) {
  const w = 150, h = 26, n = Math.max(1, Math.round((range.to - range.from) / range.step))
  const max = Math.max(1, ...points.map((p) => p.count))
  const slot = w / n
  return (
    <svg width={w} height={h} role="img" aria-label={label} style={{ display: 'block' }}>
      <line x1={0} x2={w} y1={h - 0.5} y2={h - 0.5} className="gridline" />
      {points.map((p) => { const bh = Math.max(2, (p.count / max) * (h - 3)); return <rect key={p.t} x={Math.max(0, ((p.t - range.from) / (range.to - range.from)) * w)} y={h - 1 - bh} width={Math.max(1.5, slot - 1)} height={bh} fill="var(--bad-fill)" /> })}
    </svg>
  )
}

/** Counts per interval, stacked. The first series is at the bottom. */
export function Volume({ title, buckets, series, range, height = 84 }: { title: string; buckets: ({ t: number } & Record<string, number>)[]; series: { key: string; name: string; color: string }[]; range: Range; height?: number }) {
  const [ref, w] = useWidth()
  const [at, setAt] = useState<number | null>(null)
  const max = Math.max(1, ...buckets.map((b) => series.reduce((n, s) => n + b[s.key]!, 0)))
  const span = range.to - range.from, slot = (w * range.step) / span, ph = height - 20
  const { drag, on, move } = useDrag((px) => range.from + (px / w) * span)
  const hit = buckets.find((b) => b.t === at)
  return (
    <div ref={ref} className="plot" style={{ height }}>
      {w > 0 && <svg height={height} viewBox={`0 0 ${w} ${height}`} role="img" aria-label={`${title}: ${series.map((s) => `${buckets.reduce((n, b) => n + b[s.key]!, 0)} ${s.name}`).join(', ')}`} {...on} style={{ cursor: 'crosshair' }}
        onPointerMove={(e) => { move(e); const t = range.from + ((e.clientX - e.currentTarget.getBoundingClientRect().left) / w) * span; const b = buckets.find((b) => t >= b.t && t < b.t + range.step); setAt(b?.t ?? null); point(b?.t ?? null) }} onPointerLeave={() => { setAt(null); point(null) }}>
        {buckets.map((b) => { let base = ph; const x = ((b.t - range.from) / span) * w; return <g key={b.t} opacity={at !== null && at !== b.t ? 0.55 : 1}>{series.map((s) => { const v = b[s.key]!; if (!v) return null; const bh = Math.max(1.5, (v / max) * (ph - 4)); base -= bh; return <rect key={s.key} x={Math.max(0, x)} y={base} width={Math.max(1, slot - 1)} height={bh} fill={s.color} /> })}</g> })}
        <line className="gridline" x1={0} x2={w} y1={ph + 0.5} y2={ph + 0.5} />
        {timeTicks(range.from, range.to, Math.max(2, Math.floor(w / 90))).map(({ t, label }) => { const px = ((t - range.from) / span) * w; return px > 20 && px < w - 20 ? <text key={t} x={px} y={height - 5} textAnchor="middle">{label}</text> : null })}
        {drag && Math.abs(drag[1] - drag[0]) > 6 && <rect className="brush" x={Math.min(...drag)} width={Math.abs(drag[1] - drag[0])} y={0} height={ph} />}
      </svg>}
      {hit && !drag && <div className="tip" style={{ top: 0, ...(((hit.t - range.from) / span) * w > w / 2 ? { right: w - ((hit.t - range.from) / span) * w + 10 } : { left: ((hit.t + range.step - range.from) / span) * w + 10 }) }}><div className="muted">{time(hit.t)}</div><ul>{series.map((s) => <li key={s.key}><i className="dot" style={{ background: s.color }} /><b>{hit[s.key]}</b><span className="muted">{s.name}</span></li>)}</ul></div>}
    </div>
  )
}

export type Spread = { buckets: [number, number][]; count: number; p50?: number; p95?: number; p99?: number }
/** How response times are spread, on a logarithmic axis. With a second set, both are drawn as shares. */
export function Histogram({ now, before, format, height = 176 }: { now: Spread; before?: Spread; format: (v: number) => string; height?: number }) {
  const [ref, w] = useWidth()
  const all = [...now.buckets, ...(before?.buckets ?? [])].map(([v]) => Math.max(v, 0.01))
  if (!all.length) return <p className="muted">No requests in this period.</p>
  const lo = Math.log10(Math.min(...all)) - 0.05, hi = Math.log10(Math.max(...all)) + 0.05
  const left = 4, pw = Math.max(w - left * 2, 10), ph = height - 24
  const n = Math.max(12, Math.min(90, Math.round(pw / 8)))
  const bins = (s: Spread) => { const b = Array<number>(n).fill(0); for (const [v, c] of s.buckets) { const i = Math.min(n - 1, Math.floor(((Math.log10(Math.max(v, 0.01)) - lo) / (hi - lo)) * n)); b[i]! += c / s.count } return b }
  const a = bins(now), b = before?.count ? bins(before) : null
  const max = Math.max(...a, ...(b ?? []))
  const x = (v: number) => left + ((Math.log10(v) - lo) / (hi - lo)) * pw
  const marks: number[] = []
  for (let e = Math.floor(lo); e <= hi; e++) for (const m of [1, 2, 5]) { const v = m * 10 ** e; if (Math.log10(v) > lo && Math.log10(v) < hi) marks.push(v) }
  const room = marks.filter((v) => (marks.length * 46 > pw ? /^1/.test(String(v / 10 ** Math.floor(Math.log10(v)))) : true))
  return (
    <div ref={ref} className="plot" style={{ height }}>
      {w > 0 && <svg height={height} viewBox={`0 0 ${w} ${height}`} role="img" aria-label={`Spread of response times: median ${format(now.p50 ?? 0)}, 95th percentile ${format(now.p95 ?? 0)}, 99th ${format(now.p99 ?? 0)}`}>
        {a.map((v, i) => v > 0 && <rect key={i} x={left + (i / n) * pw} width={pw / n - 1} y={ph - (v / max) * (ph - 18)} height={(v / max) * (ph - 18)} fill="var(--q-2)"><title>{`${format(10 ** (lo + (i / n) * (hi - lo)))} to ${format(10 ** (lo + ((i + 1) / n) * (hi - lo)))}: ${(v * 100).toFixed(1)}%`}</title></rect>)}
        {b && <path d={`M${left},${ph}` + b.map((v, i) => `V${(ph - (v / max) * (ph - 18)).toFixed(1)}H${(left + ((i + 1) / n) * pw).toFixed(1)}`).join('') + `V${ph}`} fill="none" stroke="var(--ink)" strokeWidth={1.5} />}
        <line className="gridline" x1={0} x2={w} y1={ph + 0.5} y2={ph + 0.5} />
        {room.map((v) => <text key={v} x={x(v)} y={height - 5} textAnchor="middle">{axis(format(v))}</text>)}
        {([['p50', now.p50], ['p95', now.p95], ['p99', now.p99]] as const).map(([k, v], i, m) => v ? <g key={k}><line x1={x(v)} x2={x(v)} y1={14} y2={ph} stroke="var(--ink-2)" strokeDasharray="2 3" />{(i === 2 || !m[i + 1]![1] || x(m[i + 1]![1]!) - x(v) > 26) && <text x={x(v)} y={10} textAnchor="middle">{k}</text>}</g> : null)}
      </svg>}
    </div>
  )
}
