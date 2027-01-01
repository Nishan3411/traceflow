'use client'

import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Histogram, Sparkline, TimeChart, type Spread } from '@/components/charts'
import { ErrorChart, LatencyChart, RateChart } from '@/components/red'
import { Setup } from '@/components/setup'
import { traceHref } from '@/components/tracelist'
import { Empty, ErrorRate, Head, Load, Panel, Service, Stats, Table, Tabs } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { ago, bytes, dur, num, pct, rate } from '@/lib/format'
import { parse } from '@/lib/span'
import { useTime } from '@/lib/time'
import type { ErrorGroup, MetricSeries, Point, Query, Range, Red } from '@/lib/types'

type Edge = Red & { target: string; protocol: string }

export default function Page() {
  const q = useSearchParams()
  const name = q.get('name')
  return name ? <Detail name={name} op={q.get('op') ?? ''} tab={q.get('tab') ?? 'summary'} /> : <List />
}

function List() {
  const { q } = useTime()
  const r = useApi<{ services: Red[] }>(`services${query(q)}`)
  const [text, setText] = useState('')
  return (
    <div className="stack">
      <Head title="Services" lead="Everything that answered requests in this period."><input type="search" aria-label="Find a service" placeholder="Find a service" value={text} onChange={(e) => setText(e.target.value)} /></Head>
      <Load of={r} height={300}>{(d) => { const rows = d.services.filter((s) => s.service.includes(text.trim().toLowerCase())); return rows.length ? <RedTable rows={rows} /> : text ? <Empty title="No service has that name" /> : <Setup /> }}</Load>
    </div>
  )
}

function RedTable({ rows, service }: { rows: Red[]; service?: string }) {
  return (
    <Table caption={service ? 'Endpoints' : 'Services'} file={service ? `${service}-endpoints` : 'services'} rows={rows} id={(s) => `${s.service} ${s.op}`} initial="rate" columns={[
      { key: 'name', label: service ? 'Endpoint' : 'Service', sort: (s) => s.op || s.service, cell: (s) => service ? <Link className="clip" href={`/services/${query({ name: service, op: s.op })}`}>{s.op}</Link> : <Service name={s.service} /> },
      { key: 'rate', label: 'Requests', num: true, sort: (s) => s.rate, cell: (s) => rate(s.rate) },
      { key: 'count', label: 'Total', num: true, hide: 'm', sort: (s) => s.count, cell: (s) => num(s.count) },
      { key: 'err', label: 'Failed', num: true, sort: (s) => s.error_rate, cell: (s) => <ErrorRate value={s.error_rate} /> },
      { key: 'p50', label: 'p50', num: true, hide: 's', sort: (s) => s.p50, cell: (s) => dur(s.p50) },
      { key: 'p95', label: 'p95', num: true, sort: (s) => s.p95, cell: (s) => dur(s.p95) },
      { key: 'p99', label: 'p99', num: true, hide: 's', sort: (s) => s.p99, cell: (s) => dur(s.p99) },
      { key: 'max', label: 'Slowest', num: true, hide: 'm', sort: (s) => s.max, cell: (s) => s.exemplar ? <Link href={traceHref(s.exemplar)}>{dur(s.max)}</Link> : dur(s.max) },
      { key: 'spark', label: 'p95 over time', hide: 'm', cell: (s) => <Sparkline label={`p95 of ${s.op || s.service} over time`} width={150} points={(s.spark ?? []).map((p) => ({ t: p.t, v: p.p95 }))} /> },
    ]} />
  )
}

function Detail({ name, op, tab }: { name: string; op: string; tab: string }) {
  const { q } = useTime()
  const ops = useApi<{ endpoints: Red[] }>(`endpoints${query({ ...q, service: name })}`)
  const errors = useApi<Range & { errors: ErrorGroup[] }>(`errors${query({ ...q, service: name, status: 'open' })}`)
  const list = ops.data?.endpoints ?? [], mine = op ? list.filter((e) => e.op === op) : list
  const href = (t: string) => `/services/${query({ name, op, tab: t === 'summary' ? '' : t })}`
  const open = (errors.data?.errors ?? []).filter((e) => !op || e.op === op)
  const tabs: [string, string, string, number?][] = [['summary', 'Summary', href('summary')], ...(op ? [] : [['endpoints', 'Endpoints', href('endpoints'), list.length] as [string, string, string, number]]), ...(op ? [] : [['calls', 'Calls', href('calls')], ['queries', 'Queries', href('queries')]] as [string, string, string][]), ['errors', 'Errors', href('errors'), open.length], ...(op ? [] : [['process', 'Process', href('process')] as [string, string, string]])]
  const at = tabs.some(([k]) => k === tab) ? tab : 'summary'
  return (
    <div className="stack">
      <Head title={op || <Service name={name} link={false} />} crumbs={[['Services', '/services/'], ...(op ? [[name, `/services/${query({ name })}`] as [string, string]] : [])]}>
        <Link className="btn" href={`/traces/${query({ service: name, op })}`}>Traces</Link>
        <Link className="btn" href={`/logs/${query({ service: name })}`}>Logs</Link>
        {op && <Link className="btn" href={`/compare/${query({ service: name, op })}`}>Compare with before</Link>}
      </Head>
      <Tabs label={`About ${name}`} at={at} tabs={tabs} />
      {at === 'summary' && <Summary name={name} op={op} mine={mine} />}
      {at === 'endpoints' && <Load of={ops}>{(d) => d.endpoints.length ? <RedTable rows={d.endpoints} service={name} /> : <Empty title="No endpoints in this period" />}</Load>}
      {at === 'calls' && <Calls name={name} />}
      {at === 'queries' && <Queries name={name} />}
      {at === 'errors' && (open.length ? <Table caption="Open errors" rows={open} id={(e) => e.fingerprint} columns={[
        { key: 'e', label: 'Error', cell: (e) => <><Link href={`/errors/${query({ id: e.fingerprint })}`}>{e.type || 'Error'}</Link><span className="clip muted">{e.message}</span></> },
        { key: 'w', label: 'Endpoint', hide: 's', cell: (e) => e.op }, { key: 'n', label: 'Count', num: true, sort: (e) => e.in_range ?? 0, cell: (e) => num(e.in_range ?? 0) }, { key: 'l', label: 'Last seen', num: true, cell: (e) => ago(e.last_seen_ns / 1e6) },
      ]} /> : <Empty title="No open errors in this period" />)}
      {at === 'process' && <Process name={name} />}
    </div>
  )
}

function Summary({ name, op, mine }: { name: string; op: string; mine: Red[] }) {
  const time = useTime()
  const { q } = time
  const len = parse(q.range)!
  const series = useApi<Range & { points: Point[] }>(`timeseries${query({ ...q, service: name, op })}`)
  const now = useApi<Spread>(`distribution${query({ ...q, service: name, op })}`)
  const [began] = useState(() => Date.now())
  const before = useApi<Spread>(`distribution${query({ range: q.range, to: Math.round((q.to ?? began) - len), service: name, op })}`, { live: false })
  return (
    <Load of={series} height={300}>
      {(d) => {
        if (!d.points.length) return <Empty title={`${name} answered no requests in this period`}><button className="btn" onClick={() => { time.goLive(); time.setRange('24h') }}>Show the last 24 hours</button></Empty>
        const count = d.points.reduce((n, p) => n + p.count, 0), bad = d.points.reduce((n, p) => n + p.count * p.error_rate, 0), s = now.data
        return (
          <div className="stack">
            <Stats items={[['Requests', num(count), rate(count / ((d.to - d.from) / 1000))], ['Failed', <span key="f" className={bad / count >= 0.05 ? 'bad' : ''}>{pct(bad / count)}</span>, `${num(Math.round(bad))} requests`], ['Median', dur(s?.p50 ?? 0)], ['p95', dur(s?.p95 ?? 0)], ['p99', dur(s?.p99 ?? 0)]]} />
            <LatencyChart points={d.points} range={d} height={230} />
            <div className="two"><RateChart points={d.points} range={d} /><ErrorChart points={d.points} range={d} /></div>
            <div className="two">
              <Panel title="How response times are spread" hint={<><i className="dot" style={{ background: 'var(--q-2)' }} />this period <i className="key" style={{ borderColor: 'var(--ink)', marginLeft: 12 }} />the {q.range} before it</>}><Load of={now}>{(x) => <Histogram now={x} before={before.data} format={dur} />}</Load></Panel>
              {!op && <Panel title="Slowest endpoints"><ul className="bars">{[...mine].sort((a, b) => b.p95 - a.p95).slice(0, 6).map((e, _, all) => <li key={e.op}><Link className="clip" href={`/services/${query({ name, op: e.op })}`}>{e.op}</Link><span className="num">{dur(e.p95)}</span><i style={{ width: `${(100 * e.p95) / all[0]!.p95}%` }} /></li>)}</ul></Panel>}
            </div>
          </div>
        )
      }}
    </Load>
  )
}

function Calls({ name }: { name: string }) {
  const { q } = useTime()
  const r = useApi<{ edges: Edge[]; nodes: { service: string; kind: string }[] }>(`map${query(q)}`)
  return (
    <Load of={r}>
      {(d) => {
        const kind = (n: string) => d.nodes.find((x) => x.service === n)?.kind
        const table = (rows: Edge[], end: 'service' | 'target') => rows.length ? <Table caption={end === 'service' ? 'Callers' : 'Called'} rows={rows} id={(e) => e.service + e.target + e.protocol} initial="rate" columns={[
          { key: 'n', label: 'Service', sort: (e) => e[end], cell: (e) => kind(e[end]) === 'service' ? <Service name={e[end]} /> : <span>{e[end]} <span className="muted">{kind(e[end])}</span></span> },
          { key: 'rate', label: 'Calls', num: true, sort: (e) => e.rate, cell: (e) => rate(e.rate) }, { key: 'e', label: 'Failed', num: true, sort: (e) => e.error_rate, cell: (e) => <ErrorRate value={e.error_rate} /> },
          { key: 'p50', label: 'p50', num: true, hide: 's', sort: (e) => e.p50, cell: (e) => dur(e.p50) }, { key: 'p95', label: 'p95', num: true, sort: (e) => e.p95, cell: (e) => dur(e.p95) },
        ]} /> : <p className="muted">None in this period.</p>
        return <div className="two"><Panel title={`Who calls ${name}`}>{table(d.edges.filter((e) => e.target === name), 'service')}</Panel><Panel title={`What ${name} calls`}>{table(d.edges.filter((e) => e.service === name), 'target')}</Panel></div>
      }}
    </Load>
  )
}

function Queries({ name }: { name: string }) {
  const { q } = useTime()
  const r = useApi<{ queries: Query[] }>(`queries${query({ ...q, service: name })}`)
  return <Load of={r}>{(d) => d.queries.length ? <Table caption="Queries" rows={d.queries} id={(x) => x.hash} initial="total" more={<Link href={`/databases/${query({ service: name })}`}>Repeated queries and details</Link>} columns={[
    { key: 'q', label: 'Statement', cell: (x) => <div className="sql">{x.statement || 'statement not stored'}</div> }, { key: 'total', label: 'Total', num: true, sort: (x) => x.total_ms, cell: (x) => dur(x.total_ms) }, { key: 'rate', label: 'Calls', num: true, hide: 's', sort: (x) => x.rate, cell: (x) => rate(x.rate) }, { key: 'p95', label: 'p95', num: true, sort: (x) => x.p95, cell: (x) => dur(x.p95) },
  ]} /> : <Empty title="No database calls in this period" />}</Load>
}

function Process({ name }: { name: string }) {
  const { q } = useTime()
  const r = useApi<Range & { process_cpu: MetricSeries[]; process_memory: MetricSeries[] }>(`hosts${query(q)}`)
  return (
    <Load of={r}>
      {(d) => {
        const of = (l: MetricSeries[]) => l.filter((s) => s.service === name).slice(0, 8).map((s, i) => ({ name: `${s.host || 'process'} ${s.attrs?.['process.pid'] ?? ''}`.trim(), color: `var(--s-${i + 1})`, area: i === 0, points: (s.points ?? []).map((p) => ({ t: p.t, v: p.avg })) }))
        return of(d.process_cpu).length ? <div className="two"><TimeChart title="CPU, share of the machine" range={d} format={(v) => pct(v)} series={of(d.process_cpu)} /><TimeChart title="Memory in use" range={d} binary format={bytes} series={of(d.process_memory)} /></div> : <Empty title="This service sends no process metrics"><p>The TraceFlow SDKs send CPU and memory by themselves. Other SDKs need the process metrics of OpenTelemetry.</p></Empty>
      }}
    </Load>
  )
}
