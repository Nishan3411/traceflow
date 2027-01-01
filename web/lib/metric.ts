import type { Series } from '@/components/charts'
import { unit } from './format'
import type { MetricSeries } from './types'

export type Metric = { name: string; unit: string; type: string; series: number; services: string[] }
export type How = 'avg' | 'max' | 'min' | 'p95' | 'sum'
type Point = NonNullable<MetricSeries['points']>[number]
export const label = (s: MetricSeries) => [s.service, s.host, ...Object.values(s.attrs ?? {}).map(String)].filter(Boolean).join(' ')
export const show = (m: { type: string; unit: string }) => (v: number) => unit(v, m.type === 'sum' ? '' : m.unit)

/** One line per series. Metrics that count are shown as the increase per point. */
export const lines = (list: MetricSeries[], how: How): Series[] => list.slice(0, 8).map((s, i) => ({ name: label(s), color: `var(--s-${i + 1})`, points: (s.points ?? []).map((p: Point) => ({ t: p.t, v: s.type === 'sum' ? p.sum : (p[how] ?? p.avg) })) }))
