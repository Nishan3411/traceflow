'use client'

import { useRouter } from 'next/navigation'
import { query } from '@/lib/api'
import { dur, pct, rate } from '@/lib/format'
import type { Point, Range } from '@/lib/types'
import { TimeChart, type Marker } from './charts'

const pick = (points: Point[], f: (p: Point) => number) => points.map((p) => ({ t: p.t, v: f(p) }))

/** The three questions about any service: how much, how broken, how slow. */
export function LatencyChart({ points, range, markers, height = 210 }: { points: Point[]; range: Range; markers?: Marker[]; height?: number }) {
  const router = useRouter()
  return (
    <TimeChart title="Response time" range={range} height={height} format={dur} markers={markers} pickHint="Click for the slowest trace"
      onPick={(t) => { const p = points.find((p) => p.t === t); if (p?.exemplar) router.push(`/traces/${query({ id: p.exemplar })}`) }}
      series={[{ name: 'p99', color: 'var(--q1)', points: pick(points, (p) => p.p99) }, { name: 'p95', color: 'var(--q2)', points: pick(points, (p) => p.p95) }, { name: 'p50', color: 'var(--q3)', points: pick(points, (p) => p.p50) }]} />
  )
}

export function RateChart({ points, range, markers }: { points: Point[]; range: Range; markers?: Marker[] }) {
  return <TimeChart title="Requests" range={range} format={rate} markers={markers} series={[{ name: 'requests', color: 'var(--s1)', area: true, points: pick(points, (p) => p.rate) }]} />
}

export function ErrorChart({ points, range, markers }: { points: Point[]; range: Range; markers?: Marker[] }) {
  return <TimeChart title="Error rate" range={range} format={(v) => pct(v)} markers={markers} series={[{ name: 'failed', color: 'var(--crit)', area: true, points: pick(points, (p) => p.error_rate) }]} />
}
