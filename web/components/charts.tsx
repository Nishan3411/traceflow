'use client'

import { useEffect, useId, useRef, useState } from 'react'
import { axis, ticks, time, timeTicks } from '@/lib/format'
import type { Range } from '@/lib/types'

export type Series = { name: string; color: string; points: { t: number; v: number }[]; area?: boolean }
export type Marker = { t: number; label: string }

function useWidth() {
  const ref = useRef<HTMLDivElement>(null)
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

export function TimeChart({ title, series, range, format, markers = [], reference, height = 170, max, binary, onPick, pickHint }: {
  title: string; series: Series[]; range: Range; format: (v: number) => string; markers?: Marker[]; reference?: { value: number; label: string }
  height?: number; max?: number; binary?: boolean; onPick?: (t: number) => void; pickHint?: string
}) {
  const [ref, w] = useWidth()
  const [at, setAt] = useState<number | null>(null)
  const [table, setTable] = useState(false)
  const clip = useId()
  const left = 52, right = 12, top = markers.length ? 20 : 8, bottom = 22
  const pw = Math.max(w - left - right, 10), ph = height - top - bottom
  const top1 = max ?? Math.max(0, reference?.value ?? 0, ...series.flatMap((s) => s.points.map((p) => p.v)))
  const ys = ticks(top1, height < 120 ? 2 : 4, binary)
  const yMax = max ?? ys[ys.length - 1]!
  // A bucket is drawn at its middle.
  const x = (t: number) => left + ((t + range.step / 2 - range.from) / (range.to - range.from)) * pw
  const y = (v: number) => top + ph - (Math.min(v, yMax) / yMax) * ph
  const times = [...new Set(series.flatMap((s) => s.points.map((p) => p.t)))].sort((a, b) => a - b)
  const nearest = (px: number) => times.reduce<number | null>((best, t) => (best === null || Math.abs(x(t) - px) < Math.abs(x(best) - px) ? t : best), null)
  const key = (e: React.KeyboardEvent) => {
    const i = at === null ? times.length : times.indexOf(at)
    if (e.key === 'ArrowLeft') setAt(times[Math.max(0, i - 1)] ?? null)
    else if (e.key === 'ArrowRight') setAt(times[Math.min(times.length - 1, i + 1)] ?? null)
    else if (e.key === 'Escape') setAt(null)
    else if ((e.key === 'Enter' || e.key === ' ') && at !== null && onPick) onPick(at)
    else return
    e.preventDefault()
  }
  const shown = at !== null && times.includes(at) ? at : null
  const latest = series.map((s) => `${s.name} ${s.points.length ? format(s.points[s.points.length - 1]!.v) : 'no data'}`).join(', ')
  return (
    <figure className="chart">
      <div className="row between" style={{ minHeight: 28 }}>
        <h3>{title}</h3>
        <button className="btn quiet" style={{ minHeight: 26, fontSize: 12.5 }} aria-pressed={table} onClick={() => setTable(!table)}>{table ? 'Chart' : 'Table'}</button>
      </div>
      {table ? (
        <div className="scroll" style={{ maxHeight: height + 30, overflowY: 'auto' }}>
          <table>
            <thead><tr><th>Time</th>{series.map((s) => <th key={s.name} className="num">{s.name}</th>)}</tr></thead>
            <tbody>{[...times].reverse().map((t) => <tr key={t}><td className="num" style={{ textAlign: 'left' }}>{time(t)}</td>{series.map((s) => { const p = s.points.find((p) => p.t === t); return <td key={s.name} className="num">{p ? format(p.v) : '-'}</td> })}</tr>)}</tbody>
          </table>
        </div>
      ) : (
        <div ref={ref} style={{ position: 'relative', height }}>
          {w > 0 && (
            <svg height={height} viewBox={`0 0 ${w} ${height}`} role="img" aria-label={`${title}. Latest: ${latest}. Use the arrow keys to read values.`} tabIndex={0} onKeyDown={key} onBlur={() => setAt(null)}
              onPointerMove={(e) => setAt(nearest(e.clientX - e.currentTarget.getBoundingClientRect().left))} onPointerLeave={() => setAt(null)}
              onClick={() => shown !== null && onPick?.(shown)} style={{ cursor: onPick && shown !== null ? 'pointer' : 'default' }}>
              <clipPath id={clip}><rect x={left} y={0} width={pw} height={height} /></clipPath>
              {ys.filter((v) => v <= yMax * 1.0001).map((v) => (
                <g key={v}><line className="gridline" x1={left} x2={w - right} y1={y(v)} y2={y(v)} /><text x={left - 7} y={y(v) + 4} textAnchor="end">{axis(format(v))}</text></g>
              ))}
              {timeTicks(range.from, range.to, Math.max(2, Math.floor(pw / 78))).map(({ t, label }) => {
                const px = left + ((t - range.from) / (range.to - range.from)) * pw
                return px > left + 18 && px < w - 22 ? <text key={t} x={px} y={height - 5} textAnchor="middle">{label}</text> : null
              })}
              <g clipPath={`url(#${clip})`}>
                {series.map((s) => runs(s.points, range.step).map((r) => {
                  const d = r.map((p, i) => `${i ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join('')
                  return (
                    <g key={`${s.name}${r[0]!.t}`}>
                      {s.area && r.length > 1 && <path d={`${d}L${x(r[r.length - 1]!.t).toFixed(1)},${top + ph}L${x(r[0]!.t).toFixed(1)},${top + ph}Z`} fill={s.color} opacity={0.12} />}
                      {r.length > 1 ? <path d={d} fill="none" stroke={s.color} strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" /> : <circle cx={x(r[0]!.t)} cy={y(r[0]!.v)} r={2.5} fill={s.color} />}
                    </g>
                  )
                }))}
              </g>
              {reference && <g><line x1={left} x2={w - right} y1={y(reference.value)} y2={y(reference.value)} stroke="var(--ink2)" strokeWidth={1.5} strokeDasharray="6 4" /><text x={w - right} y={y(reference.value) - 5} textAnchor="end">{reference.label}</text></g>}
              {markers.filter((m) => m.t >= range.from && m.t <= range.to).map((m, i, all) => {
                const px = left + ((m.t - range.from) / (range.to - range.from)) * pw
                const next = all[i + 1]
                const flip = px > w - 62 || (!!next && ((next.t - m.t) / (range.to - range.from)) * pw < 80 && px - left > 50)
                return <g key={m.label}><line x1={px} x2={px} y1={4} y2={top + ph} stroke="var(--ink)" strokeWidth={1.5} /><text x={px + (flip ? -5 : 5)} y={12} textAnchor={flip ? 'end' : 'start'} style={{ fill: 'var(--ink)' }}>{m.label}</text></g>
              })}
              {shown !== null && (
                <g>
                  <line x1={x(shown)} x2={x(shown)} y1={top} y2={top + ph} stroke="var(--ink2)" />
                  {series.map((s) => { const p = s.points.find((p) => p.t === shown); return p && <circle key={s.name} cx={x(p.t)} cy={y(p.v)} r={4} fill={s.color} stroke="var(--surface)" strokeWidth={2} /> })}
                </g>
              )}
            </svg>
          )}
          {shown !== null && (
            <div className="tip" style={{ top: 8, ...(x(shown) > w / 2 ? { right: w - x(shown) + 12 } : { left: x(shown) + 12 }) }} aria-live="polite">
              <div className="muted">{time(shown)}</div>
              <ul>{series.map((s) => { const p = s.points.find((p) => p.t === shown); return <li key={s.name}><span className="key" style={{ borderColor: s.color }} /><b>{p ? format(p.v) : '-'}</b><span className="muted">{s.name}</span></li> })}</ul>
              {pickHint && <div className="muted">{pickHint}</div>}
            </div>
          )}
        </div>
      )}
      {series.length > 1 && <div className="legend">{series.map((s) => <span key={s.name}><i className="key" style={{ borderColor: s.color }} />{s.name}</span>)}</div>}
    </figure>
  )
}

export function Sparkline({ points, range, color = 'var(--s1)', label, width = 110 }: { points: { t: number; v: number }[]; range?: Range; color?: string; label: string; width?: number }) {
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
      <line x1={0} x2={w} y1={h - 0.5} y2={h - 0.5} className="gridline" stroke="var(--line)" />
      {points.map((p) => { const bh = Math.max(2, (p.count / max) * (h - 3)); return <rect key={p.t} x={Math.max(0, ((p.t - range.from) / (range.to - range.from)) * w)} y={h - 1 - bh} width={Math.max(1.5, slot - 1)} height={bh} fill="var(--crit)" /> })}
    </svg>
  )
}
