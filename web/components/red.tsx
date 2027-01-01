'use client'

import { useRouter } from 'next/navigation'
import { query } from '@/lib/api'
import { dur, pct, rate } from '@/lib/format'
import type { Point, Range } from '@/lib/types'
import { TimeChart, type Marker } from './charts'

const pick = (points: Point[], f: (p: Point) => number) => points.map((p) => ({ t: p.t, v: f(p) }))
type Props = { points: Point[]; range: Range; markers?: Marker[]; height?: number; title?: string }

/** The three questions about any service: how much, how broken, how slow. */
export function LatencyChart({ points, range, markers, height = 210, title = 'Response time' }: Props) {
  const router = useRouter()
  return (
    <TimeChart title={title} range={range} height={height} format={dur} markers={markers} pickHint="Click for the slowest trace"
      onPick={(t) => { const p = points.find((p) => p.t === t); if (p?.exemplar) router.push(`/traces/${query({ id: p.exemplar })}`) }}
      series={[{ name: 'p99', color: 'var(--q-1)', points: pick(points, (p) => p.p99) }, { name: 'p95', color: 'var(--q-2)', points: pick(points, (p) => p.p95) }, { name: 'p50', color: 'var(--q-3)', points: pick(points, (p) => p.p50) }]} />
  )
}

/** Buckets only partly inside the range would look like a drop in traffic. */
export const whole = (points: Point[], r: Range) => points.filter((p) => p.t >= r.from && p.t + r.step <= r.to)

export function RateChart({ points, range, markers, height, title = 'Requests' }: Props) {
  return <TimeChart title={title} range={range} height={height} format={rate} markers={markers} series={[{ name: 'requests', color: 'var(--q-2)', area: true, points: pick(whole(points, range), (p) => p.rate) }]} />
}

export function ErrorChart({ points, range, markers, height, title = 'Failed requests' }: Props) {
  return <TimeChart title={title} range={range} height={height} max={points.some((p) => p.error_rate > 0) ? undefined : 0.05} format={(v) => pct(v)} markers={markers} series={[{ name: 'failed', color: 'var(--bad-fill)', area: true, points: pick(points, (p) => p.error_rate) }]} />
}
