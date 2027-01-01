'use client'

import { useMemo, useState } from 'react'
import { dur } from '@/lib/format'
import { TO, incident, quantile } from '~/lib/incident'

const MINUTES = [2, 3, 4, 5, 6, 7, 8]
const p95 = (v: number[]) => quantile([...v].sort((a, b) => a - b), 0.95)

/** The 95th percentile of a recorded period, computed rightly and as the average of its slices. */
export function Average() {
  const [n, setN] = useState(6)
  const { real, mean, slices, slow, all } = useMemo(() => {
    const from = TO - n * 60_000, dots = incident.traces.filter((d) => d[0] > from), slices = new Map<number, number[]>()
    for (const [t, v] of dots) { const k = Math.floor((t - from) / 10_000); slices.set(k, [...(slices.get(k) ?? []), v]) }
    const each = [...slices].sort((a, b) => a[0] - b[0]).map(([, v]) => p95(v))
    return { real: p95(dots.map((d) => d[1])), mean: each.reduce((a, b) => a + b, 0) / each.length, slices: each, slow: dots.filter((d) => d[1] > 1000).length, all: dots.length }
  }, [n])
  const top = Math.max(real, mean)
  return (
    <div className="average">
      <label className="average-set">The last <select value={n} onChange={(e) => setN(Number(e.target.value))}>{MINUTES.map((m) => <option key={m} value={m}>{m} minutes</option>)}</select> of the recorded incident</label>
      <svg viewBox={`0 0 ${slices.length} 40`} preserveAspectRatio="none" aria-hidden="true">{slices.map((v, i) => { const h = Math.max(1, (38 * Math.log10(v / 100)) / 2); return <rect key={i} x={i + 0.08} width={0.84} y={40 - h} height={h} fill={v > 1000 ? 'var(--wait-fill)' : 'var(--bar)'} /> })}</svg>
      <div className="measure" role="status">
        <div data-hot><span>From all requests</span><i style={{ width: `${(100 * real) / top}%` }} /><b className="num">{dur(real)}</b></div>
        <div><span>Average of the slices</span><i style={{ width: `${(100 * mean) / top}%` }} /><b className="num">{dur(mean)}</b></div>
      </div>
      <p className="hint">{slow} of {all} requests took longer than a second, that is {((100 * slow) / all).toFixed(1)}%. Above, one bar for the 95th percentile of every ten seconds.</p>
    </div>
  )
}
