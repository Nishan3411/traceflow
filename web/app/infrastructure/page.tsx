'use client'

import { useState } from 'react'
import { TimeChart, type Series } from '@/components/charts'
import { Empty, Load, Panel } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { bytes, pct, unit } from '@/lib/format'
import type { MetricSeries, Range } from '@/lib/types'

type Hosts = Range & { system_cpu: MetricSeries[]; system_memory: MetricSeries[]; process_cpu: MetricSeries[]; process_memory: MetricSeries[] }
type Metric = { name: string; unit: string; type: string; series: number; services: string[] }

const line = (s: MetricSeries, name: string, color: string): Series => ({ name, color, points: (s.points ?? []).map((p) => ({ t: p.t, v: p.avg })) })

export default function Page() {
  const { range } = useLive()
  const color = useServiceColor()
  const r = useApi<Hosts>(`hosts?range=${range}`)
  return (
    <div className="stack">
      <h1>Infrastructure</h1>
      <Load of={r} height={420}>
        {(d) => {
          const hosts = [...new Set([...d.system_cpu, ...d.system_memory].map((s) => s.host))].sort()
          const fold = (list: MetricSeries[]) => list.slice(0, 8).map((s) => line(s, s.service + (list.filter((x) => x.service === s.service).length > 1 ? ` (${s.host} ${s.attrs?.['process.pid'] ?? ''})` : ''), color(s.service)))
          return (
            <div className="stack">
              {!hosts.length && <div className="panel"><Empty title="No machine has reported yet"><p>The server reports its own machine. Run <code>traceflow agent</code> on others.</p></Empty></div>}
              {hosts.map((h) => (
                <Panel key={h} title={h || 'unnamed host'}>
                  <div className="grid2">
                    <TimeChart title="CPU, all cores" range={d} max={1} format={(v) => pct(v, 0)} series={d.system_cpu.filter((s) => s.host === h).slice(0, 1).map((s) => ({ ...line(s, 'CPU', 'var(--s1)'), area: true }))} />
                    <TimeChart title="Memory in use" range={d} max={1} format={(v) => pct(v, 0)} series={d.system_memory.filter((s) => s.host === h).slice(0, 1).map((s) => ({ ...line(s, 'memory', 'var(--s1)'), area: true }))} />
                  </div>
                </Panel>
              ))}
              {d.process_cpu.length > 0 && (
                <Panel title="Processes" hint={d.process_cpu.length > 8 ? `The first 8 of ${d.process_cpu.length} processes.` : undefined}>
                  <div className="grid2">
                    <TimeChart title="CPU, share of the machine" range={d} format={(v) => pct(v)} series={fold(d.process_cpu)} />
                    <TimeChart title="Resident memory" range={d} binary format={bytes} series={fold(d.process_memory)} />
                  </div>
                </Panel>
              )}
            </div>
          )
        }}
      </Load>
      <Explorer />
    </div>
  )
}

function Explorer() {
  const { range } = useLive()
  const color = useServiceColor()
  const names = useApi<{ metrics: Metric[] }>('metrics')
  const [name, setName] = useState('')
  const chosen = names.data?.metrics.find((m) => m.name === name) ?? names.data?.metrics[0]
  const r = useApi<Range & { series: MetricSeries[] }>(chosen ? `metrics/query${query({ range, name: chosen.name })}` : null)
  if (!chosen) return null
  return (
    <Panel title="Any metric" actions={<select className="inline-select" aria-label="Metric" value={chosen.name} onChange={(e) => setName(e.target.value)}>{names.data!.metrics.map((m) => <option key={m.name}>{m.name}</option>)}</select>}>
      <Load of={r}>
        {(d) => d.series.length ? (
          <>
            <TimeChart title={`${chosen.name}, ${chosen.type}`} range={d} format={(v) => unit(v, chosen.type === 'sum' ? '' : chosen.unit)} binary={chosen.unit === 'By'}
              series={d.series.slice(0, 8).map((s) => ({ name: [s.service, ...Object.values(s.attrs ?? {}).map(String)].join(' '), color: color(s.service), points: (s.points ?? []).map((p) => ({ t: p.t, v: s.type === 'sum' ? p.sum : p.p95 || p.avg })) }))} />
            <p className="muted">{chosen.type === 'sum' ? 'Increase per point.' : chosen.type === 'histogram' ? 'p95 per point, estimated from histogram buckets.' : 'Mean per point.'}{d.series.length > 8 && ` The first 8 of ${d.series.length} series.`}</p>
          </>
        ) : <Empty title="No values in this period" />}
      </Load>
    </Panel>
  )
}
