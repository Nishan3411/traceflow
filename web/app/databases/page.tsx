'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Empty, ErrorRate, Load, Panel, Service, Table } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { ago, dur, num, rate } from '@/lib/format'
import type { NPlusOne, Query } from '@/lib/types'

export default function Page() {
  const { range } = useLive()
  const service = useSearchParams().get('service') ?? ''
  const q = useApi<{ queries: Query[] }>(`queries${query({ range, service })}`)
  const n = useApi<{ findings: NPlusOne[] }>(`nplusone${query({ range, service })}`)
  return (
    <div className="stack">
      <div className="row between"><h1>Databases{service && ` of ${service}`}</h1>{service && <Link href="/databases/">All services</Link>}</div>
      <Panel title="Repeated queries (N+1)" hint="The same statement run five or more times by one span. One query with a join or an IN list usually replaces the loop." flush>
        <Load of={n} height={60}>
          {(d) => d.findings.length ? <Table caption="Repeated queries" rows={d.findings} id={(f) => f.service + f.op + f.hash} initial="cost" columns={[
            { key: 's', label: 'Service', cell: (f) => <Service name={f.service} /> },
            { key: 'op', label: 'Inside', cell: (f) => f.op },
            { key: 'q', label: 'Statement', cell: (f) => <div className="sql">{f.statement}</div> },
            { key: 'rep', label: 'Runs each time', num: true, sort: (f) => f.avg_repeats, cell: (f) => <>{num(f.avg_repeats)}{f.max_repeats > f.avg_repeats && <span className="muted"> (max {f.max_repeats})</span>}</> },
            { key: 'cost', label: 'Cost each time', num: true, sort: (f) => f.avg_total_ms, cell: (f) => dur(f.avg_total_ms) },
            { key: 'n', label: 'Traces', num: true, sort: (f) => f.traces, cell: (f) => num(f.traces) },
            { key: 'last', label: 'Last seen', num: true, cell: (f) => ago(f.last_seen_ns / 1e6) },
            { key: 'ex', label: 'Example', cell: (f) => <Link href={`/traces/${query({ id: f.sample_trace })}`} className="mono">{f.sample_trace.slice(0, 8)}</Link> },
          ]} /> : <Empty title="No repeated queries found in this period" />}
        </Load>
      </Panel>
      <Panel title="Queries by total time" hint="Literal values are removed before anything is stored, so calls that differ only in values count as one statement." flush>
        <Load of={q} height={260}>
          {(d) => {
            const all = d.queries.reduce((s, x) => s + x.total_ms, 0) || 1
            return d.queries.length ? <Table caption="Queries" rows={d.queries} id={(x) => x.service + x.hash} initial="total" columns={[
              { key: 'q', label: 'Statement', cell: (x) => <div className="sql">{x.statement || 'statement not stored'}</div> },
              { key: 's', label: 'Service', sort: (x) => x.service, cell: (x) => <Service name={x.service} /> },
              { key: 'sys', label: 'System', cell: (x) => x.system },
              { key: 'total', label: 'Share of time', sort: (x) => x.total_ms, cell: (x) => <div className="row" style={{ flexWrap: 'nowrap' }} title={dur(x.total_ms)}><span className="num" style={{ width: 40 }}>{((100 * x.total_ms) / all).toFixed(0)}%</span><span style={{ width: Math.max(2, (70 * x.total_ms) / all), height: 8, background: 'var(--s1)', borderRadius: '0 2px 2px 0' }} /></div> },
              { key: 'rate', label: 'Calls', num: true, sort: (x) => x.rate, cell: (x) => rate(x.rate) },
              { key: 'p50', label: 'p50', num: true, sort: (x) => x.p50, cell: (x) => dur(x.p50) },
              { key: 'p95', label: 'p95', num: true, sort: (x) => x.p95, cell: (x) => dur(x.p95) },
              { key: 'max', label: 'Slowest', num: true, sort: (x) => x.max, cell: (x) => x.exemplar ? <Link href={`/traces/${query({ id: x.exemplar })}`}>{dur(x.max)}</Link> : dur(x.max) },
              { key: 'err', label: 'Failed', num: true, sort: (x) => x.error_rate, cell: (x) => <ErrorRate value={x.error_rate} /> },
            ]} /> : <Empty title="No database spans in this period"><p>Wrap the driver with the TraceFlow SDK, or use any OpenTelemetry database instrumentation.</p></Empty>
          }}
        </Load>
      </Panel>
    </div>
  )
}
