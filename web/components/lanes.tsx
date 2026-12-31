'use client'

import { useRouter } from 'next/navigation'
import { point, useCross } from '@/lib/cross'
import { useState } from 'react'
import { dur, num, pct, rate, time, timeTicks } from '@/lib/format'
import type { Alert, Range, Red } from '@/lib/types'
import { useDrag, useWidth } from './charts'
import { traceHref } from './tracelist'
import { Service } from './ui'

const H = 48

/** Whether an alert of this service was open during the step that begins at t. */
export const alarmed = (alerts: Alert[], service: string, step: number) => {
  const mine = alerts.filter((a) => a.service === service && a.state !== 'pending')
  return (t: number) => mine.some((a) => t + step > a.onset_ns / 1e6 && (!a.resolved_ns || t < a.resolved_ns / 1e6))
}

/** Every service on the same time axis. The height is p95, each to its own scale; orange marks the time of an alert. The line below is red where requests failed. */
export function Lanes({ services, range, alerts }: { services: Red[]; range: Range; alerts: Alert[] }) {
  const [ref, w] = useWidth()
  const cross = useCross()
  const router = useRouter()
  const [on, setOn] = useState<string | null>(null)
  const span = range.to - range.from
  const x = (t: number) => ((t - range.from) / span) * w
  const { drag, on: hold, move, moved } = useDrag((px) => range.from + (px / w) * span)
  const mark = cross !== null ? Math.floor((cross - range.from) / range.step) : null
  const bw = Math.max(1, (range.step / span) * w)
  return (
    <div className="lanes" role="table" aria-label="Services over time">
      <div className="lane lane-head" role="row">
        <span role="columnheader">Service</span>
        <span role="columnheader" className="lane-plot" ref={ref}>{w > 0 && <svg width={w} height={18} aria-hidden="true">{timeTicks(range.from, range.to, Math.max(2, Math.floor(w / 96))).map(({ t, label }) => x(t) > 20 && x(t) < w - 20 ? <text key={t} x={x(t)} y={13} textAnchor="middle">{label}</text> : null)}</svg>}<span className="sr">p95 over time</span></span>
        <span role="columnheader" className="num hide-m">Requests</span><span role="columnheader" className="num hide-s">p50</span><span role="columnheader" className="num">p95</span><span role="columnheader" className="num">Failed</span>
      </div>
      {services.map((s) => {
        const pts = s.spark ?? [], top = Math.max(...pts.map((p) => p.p95), 0.001)
        const mine = alerts.filter((a) => a.service === s.service && a.state !== 'pending')
        const hot = alarmed(alerts, s.service, range.step)
        const at = mark === null ? undefined : pts.find((p) => Math.floor((p.t - range.from) / range.step + 0.5) === mark)
        return (
          <div className="lane" role="row" key={s.service}>
            <span role="rowheader"><Service name={s.service} /></span>
            <span role="cell" className="lane-plot">
              {w > 0 && (
                <svg width={w} height={H} role="img" aria-label={`${s.service}: p95 ${dur(s.p95)}, at most ${dur(top)}${mine.length ? `, ${mine.length} alerts` : ''}`} {...hold}
                  onPointerMove={(e) => { move(e); setOn(s.service); const t = range.from + ((e.clientX - e.currentTarget.getBoundingClientRect().left) / w) * span; point(t) }} onPointerLeave={() => { setOn(null); point(null) }}
                  onClick={() => { if (!moved.current && at?.exemplar) router.push(traceHref(at.exemplar)) }} style={{ cursor: at?.exemplar ? 'pointer' : 'crosshair' }}>
                  {pts.map((p) => { const h = Math.max(1.5, (p.p95 / top) * (H - 16)); return <g key={p.t}><rect x={x(p.t)} y={H - 7 - h} width={Math.max(1, bw - 1)} height={h} fill={hot(p.t) ? 'var(--wait-fill)' : 'var(--bar)'} />{p.error_rate > 0 && <rect x={x(p.t)} y={H - 5} width={Math.max(1, bw - 1)} height={4} fill="var(--bad-fill)" opacity={Math.min(1, 0.3 + p.error_rate * 2.5)} />}</g> })}
                  <path d={`M0,${H - 0.5}H${w}`} className="gridline" />
                  {drag && Math.abs(drag[1] - drag[0]) > 6 && <rect className="brush" x={Math.min(...drag)} width={Math.abs(drag[1] - drag[0])} y={0} height={H} />}
                  {cross !== null && !drag && cross >= range.from && cross <= range.to && <path d={`M${x(cross)},0V${H}`} stroke="var(--ink-2)" />}
                </svg>
              )}
              {at && !drag && w > 0 && (on === s.service
                ? <span className="tip" style={{ top: -30, ...(x(at.t) > w / 2 ? { right: w - x(at.t) + 10 } : { left: x(at.t) + bw + 8 }) }}><span className="muted">{time(at.t)} </span> <b>{dur(at.p95)}</b><b>{num(at.count)}</b>requests{at.error_rate > 0 && <>, {pct(at.error_rate)} failed</>}</span>
                : <span className="lane-at num" style={x(at.t) > w - 80 ? { right: w - x(at.t) + 6 } : { left: x(at.t) + bw + 5 }}>{dur(at.p95)}</span>)}
            </span>
            <span role="cell" className="num hide-m">{rate(s.rate)}</span><span role="cell" className="num hide-s">{dur(s.p50)}</span><span role="cell" className="num">{dur(s.p95)}</span><span role="cell" className={`num ${s.error_rate >= 0.05 ? 'bad' : s.error_rate ? '' : 'muted'}`}>{pct(s.error_rate)}</span>
          </div>
        )
      })}
    </div>
  )
}
