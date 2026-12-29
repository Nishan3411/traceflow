'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { Sparkline } from '@/components/charts'
import { ErrorChart, LatencyChart, RateChart } from '@/components/red'
import { Setup } from '@/components/setup'
import { Empty, ErrorRate, Load, Panel, Service, Table } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { dur, num, rate } from '@/lib/format'
import type { Point, Range, Red } from '@/lib/types'

export default function Page() {
  const q = useSearchParams()
  const name = q.get('name')
  return name ? <Detail name={name} op={q.get('op') ?? ''} /> : <List />
}

function List() {
  const { range } = useLive()
  const r = useApi<{ services: Red[] }>(`services?range=${range}`)
  return (
    <div className="stack">
      <h1>Services</h1>
      <Load of={r} height={300}>{(d) => <div className="panel">{d.services.length ? <RedTable rows={d.services} /> : <Setup />}</div>}</Load>
    </div>
  )
}

function RedTable({ rows, service }: { rows: Red[]; service?: string }) {
  return (
    <Table caption={service ? 'Endpoints' : 'Services'} rows={rows} id={(s) => `${s.service} ${s.op}`} initial="rate" columns={[
      { key: 'name', label: service ? 'Endpoint' : 'Service', sort: (s) => s.op || s.service, cell: (s) => service ? <Link className="clip" href={`/services/${query({ name: service, op: s.op })}`}>{s.op}</Link> : <Service name={s.service} /> },
      { key: 'rate', label: 'Requests', num: true, sort: (s) => s.rate, cell: (s) => rate(s.rate) },
      { key: 'count', label: 'Total', num: true, sort: (s) => s.count, cell: (s) => num(s.count) },
      { key: 'err', label: 'Failed', num: true, sort: (s) => s.error_rate, cell: (s) => <ErrorRate value={s.error_rate} /> },
      { key: 'p50', label: 'p50', num: true, sort: (s) => s.p50, cell: (s) => dur(s.p50) },
      { key: 'p95', label: 'p95', num: true, sort: (s) => s.p95, cell: (s) => dur(s.p95) },
      { key: 'p99', label: 'p99', num: true, sort: (s) => s.p99, cell: (s) => dur(s.p99) },
      { key: 'max', label: 'Slowest', num: true, sort: (s) => s.max, cell: (s) => s.exemplar ? <Link href={`/traces/${query({ id: s.exemplar })}`}>{dur(s.max)}</Link> : dur(s.max) },
      { key: 'spark', label: 'Requests over time', cell: (s) => <Sparkline label={`Requests of ${s.op || s.service} over time`} points={(s.spark ?? []).map((p) => ({ t: p.t, v: p.rate }))} /> },
    ]} />
  )
}

function Detail({ name, op }: { name: string; op: string }) {
  const { range } = useLive()
  const series = useApi<Range & { points: Point[] }>(`timeseries${query({ range, service: name, op })}`)
  const ops = useApi<{ endpoints: Red[] }>(`endpoints${query({ range, service: name })}`)
  return (
    <div className="stack">
      <div className="row between">
        <div>
          <p><Link href="/services/">Services</Link>{op && <> / <Link href={`/services/${query({ name })}`}>{name}</Link></>}</p>
          <h1>{op ? <span className="mono">{op}</span> : <Service name={name} link={false} />}</h1>
        </div>
        <div className="row">
          <Link className="btn" href={`/traces/${query({ service: name, op })}`}>Traces</Link>
          {op ? <Link className="btn" href={`/compare/${query({ service: name, op })}`}>Compare with before</Link> : <Link className="btn" href={`/databases/${query({ service: name })}`}>Queries</Link>}
        </div>
      </div>
      <Load of={series} height={260}>
        {(d) => d.points.length ? (
          <div className="stack">
            <div className="panel"><div className="body"><LatencyChart points={d.points} range={d} /></div></div>
            <div className="grid2"><div className="panel"><div className="body"><RateChart points={d.points} range={d} /></div></div><div className="panel"><div className="body"><ErrorChart points={d.points} range={d} /></div></div></div>
          </div>
        ) : <div className="panel"><Empty title={`${name} served no requests in this period`}>Choose a longer time range.</Empty></div>}
      </Load>
      {!op && <Panel title="Endpoints" flush><Load of={ops}>{(d) => d.endpoints.length ? <RedTable rows={d.endpoints} service={name} /> : <Empty title="No endpoints in this period" />}</Load></Panel>}
    </div>
  )
}
