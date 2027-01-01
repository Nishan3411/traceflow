'use client'

import Link from 'next/link'
import { TimeChart } from '@/components/charts'
import { Code, Empty, Head, Load, Panel, Service, Table } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { bytes, pct } from '@/lib/format'
import { useTime } from '@/lib/time'
import type { MetricSeries, Range } from '@/lib/types'

type Hosts = Range & { system_cpu: MetricSeries[]; system_memory: MetricSeries[]; process_cpu: MetricSeries[]; process_memory: MetricSeries[] }
const line = (s: MetricSeries, name: string, color: string, area = false) => ({ name, color, area, points: (s.points ?? []).map((p) => ({ t: p.t, v: p.avg })) })
const last = (s?: MetricSeries) => s?.points?.at(-1)?.avg ?? 0
const pid = (s: MetricSeries) => String(s.attrs?.['process.pid'] ?? '')

export default function Page() {
  const { q } = useTime()
  const r = useApi<Hosts>(`hosts${query(q)}`)
  return (
    <div className="stack">
      <Head title="Infrastructure" lead="The machines, and the processes of your services on them." />
      <Load of={r} height={420}>
        {(d) => {
          const hosts = [...new Set([...d.system_cpu, ...d.system_memory].map((s) => s.host))].sort()
          const procs = d.process_cpu.map((c) => ({ c, m: d.process_memory.find((m) => m.service === c.service && m.host === c.host && pid(m) === pid(c)) }))
          return (
            <div className="stack">
              {!hosts.length && <Empty title="No machine has reported in this period"><p>The server reports its own machine. On others, run the agent:</p><Code text="traceflow agent" /></Empty>}
              {hosts.map((h) => {
                const cpu = d.system_cpu.find((s) => s.host === h), mem = d.system_memory.find((s) => s.host === h)
                return (
                  <Panel key={h} title={h || 'unnamed host'}>
                    <div className="host">
                      <div className="gauges"><Gauge name="CPU" v={last(cpu)} /><Gauge name="Memory" v={last(mem)} /></div>
                      {cpu && <TimeChart title="CPU, all cores" range={d} max={1} format={(v) => pct(v, 0)} series={[line(cpu, 'CPU', 'var(--q-2)', true)]} />}
                      {mem && <TimeChart title="Memory in use" range={d} max={1} format={(v) => pct(v, 0)} series={[line(mem, 'memory', 'var(--q-2)', true)]} />}
                    </div>
                  </Panel>
                )
              })}
              {procs.length > 0 && (
                <Panel title="Processes" hint="CPU is a share of the whole machine.">
                  <Table caption="Processes" file="processes" rows={procs} id={(p) => p.c.service + p.c.host + pid(p.c)} initial="mem" columns={[
                    { key: 's', label: 'Service', sort: (p) => p.c.service, cell: (p) => <Service name={p.c.service} /> },
                    { key: 'h', label: 'Host', hide: 'm', sort: (p) => p.c.host, cell: (p) => p.c.host },
                    { key: 'p', label: 'Process', num: true, hide: 's', cell: (p) => pid(p.c) || '-' },
                    { key: 'cpu', label: 'CPU', num: true, sort: (p) => last(p.c), cell: (p) => pct(last(p.c)) },
                    { key: 'mem', label: 'Memory', num: true, sort: (p) => last(p.m), cell: (p) => bytes(last(p.m)) },
                    { key: 'x', label: '', num: true, hide: 's', cell: (p) => <Link href={`/services/${query({ name: p.c.service, tab: 'process' })}`}>Over time</Link> },
                  ]} />
                </Panel>
              )}
            </div>
          )
        }}
      </Load>
    </div>
  )
}

/** Twenty steps, each 5% of the machine. */
function Gauge({ name, v }: { name: string; v: number }) {
  return <div className="gauge" data-high={v >= 0.9 || undefined}><span>{name}</span><b className="num">{pct(v, 0)}</b><div aria-hidden="true">{Array.from({ length: 20 }, (_, i) => <i key={i} data-on={v * 20 > i || undefined} />)}</div></div>
}
