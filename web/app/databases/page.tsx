'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Sparkline } from '@/components/charts'
import { traceHref } from '@/components/tracelist'
import { Empty, ErrorRate, Head, Load, Panel, Service, Table } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { ago, dur, num, pct, rate } from '@/lib/format'
import { useTime } from '@/lib/time'
import type { NPlusOne, Query, Red } from '@/lib/types'

export default function Page() {
  const { q: when } = useTime()
  const router = useRouter()
  const service = useSearchParams().get('service') ?? ''
  const services = useApi<{ services: Red[] }>(`services${query(when)}`)
  const q = useApi<{ queries: Query[] }>(`queries${query({ ...when, service })}`)
  const n = useApi<{ findings: NPlusOne[] }>(`nplusone${query({ ...when, service })}`)
  return (
    <div className="stack">
      <Head title="Databases" lead="Values are taken out of every statement before it is stored, so calls that differ only in values count as one.">
        <select aria-label="Service" value={service} onChange={(e) => router.replace(`/databases/${query({ service: e.target.value })}`)}><option value="">Every service</option>{[...new Set([...(services.data?.services ?? []).map((s) => s.service), service])].filter(Boolean).map((s) => <option key={s}>{s}</option>)}</select>
      </Head>
      <Load of={n} height={60}>
        {(d) => d.findings.length ? (
          <Panel title="Queries in a loop" hint="One span ran the same statement five times or more. One query with a join or a list of values usually replaces the loop.">
            <Table caption="Repeated queries" rows={d.findings} id={(f) => f.service + f.op + f.hash} initial="cost" columns={[
              { key: 'q', label: 'Statement', cell: (f) => <div className="sql">{f.statement}</div> },
              { key: 'op', label: 'Inside', hide: 's', cell: (f) => <><Service name={f.service} /><div className="muted">{f.op}</div></> },
              { key: 'rep', label: 'Runs each time', num: true, sort: (f) => f.avg_repeats, cell: (f) => <><Loop n={f.avg_repeats} />{num(f.avg_repeats)}</> },
              { key: 'cost', label: 'Cost each time', num: true, hide: 's', sort: (f) => f.avg_total_ms, cell: (f) => dur(f.avg_total_ms) },
              { key: 'n', label: 'Traces', num: true, hide: 'm', sort: (f) => f.traces, cell: (f) => num(f.traces) },
              { key: 'last', label: 'Last seen', num: true, hide: 'm', cell: (f) => ago(f.last_seen_ns / 1e6) },
              { key: 'ex', label: 'Example', num: true, cell: (f) => <Link href={traceHref(f.sample_trace)}>{f.sample_trace.slice(0, 8)}</Link> },
            ]} />
          </Panel>
        ) : null}
      </Load>
      <Panel title="Where database time goes">
        <Load of={q} height={260}>
          {(d) => {
            const all = d.queries.reduce((s, x) => s + x.total_ms, 0) || 1
            return d.queries.length ? <Table caption="Queries" file="queries" rows={d.queries} id={(x) => x.service + x.hash} initial="total" columns={[
              { key: 'q', label: 'Statement', sort: (x) => x.statement, cell: (x) => <div className="sql">{x.statement || 'statement not stored'}</div> },
              { key: 's', label: 'Service', hide: 's', sort: (x) => x.service, cell: (x) => <><Service name={x.service} /><div className="muted">{x.system}</div></> },
              { key: 'total', label: 'Share of time', sort: (x) => x.total_ms, cell: (x) => <span className="meter" title={dur(x.total_ms)}><span className="num" style={{ width: 40 }}>{pct(x.total_ms / all, 0)}</span><i className="hide-s" style={{ width: Math.max(2, (90 * x.total_ms) / all) }} /></span> },
              { key: 'rate', label: 'Calls', num: true, hide: 's', sort: (x) => x.rate, cell: (x) => rate(x.rate) },
              { key: 'p50', label: 'p50', num: true, hide: 'm', sort: (x) => x.p50, cell: (x) => dur(x.p50) },
              { key: 'p95', label: 'p95', num: true, sort: (x) => x.p95, cell: (x) => dur(x.p95) },
              { key: 'max', label: 'Slowest', num: true, hide: 'm', sort: (x) => x.max, cell: (x) => x.exemplar ? <Link href={traceHref(x.exemplar)}>{dur(x.max)}</Link> : dur(x.max) },
              { key: 'err', label: 'Failed', num: true, hide: 'm', sort: (x) => x.error_rate, cell: (x) => <ErrorRate value={x.error_rate} /> },
              ...(d.queries.some((x) => x.spark?.length) ? [{ key: 'spark', label: 'p95 over time', hide: 'm' as const, cell: (x: Query) => <Sparkline label="p95 over time" points={(x.spark ?? []).map((p) => ({ t: p.t, v: p.p95 }))} /> }] : []),
            ]} /> : <Empty title="No database calls in this period"><p>Wrap the driver with the TraceFlow SDK, or use any OpenTelemetry instrumentation of a database.</p><Link className="btn" href="/integrations/">How to do that</Link></Empty>
          }}
        </Load>
      </Panel>
    </div>
  )
}

/** As many ticks as the query ran, up to 24. */
const Loop = ({ n }: { n: number }) => <span className="loop hide-s" aria-hidden="true">{Array.from({ length: Math.min(24, Math.round(n)) }, (_, i) => <i key={i} />)}</span>
