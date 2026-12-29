'use client'

import Link from 'next/link'
import { Sparkline } from '@/components/charts'
import { Setup } from '@/components/setup'
import { TraceTable } from '@/components/tracelist'
import { Empty, ErrorRate, Load, Panel, Service, SeverityTag, Stats, Table } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { ago, dur, num, pct, rate } from '@/lib/format'
import type { Alert, ErrorGroup, Range, Red, TraceSummary } from '@/lib/types'

type Overview = Range & { services: Red[]; alerts: Alert[]; errors: ErrorGroup[]; slow_traces: TraceSummary[] }

export default function Page() {
  const { range } = useLive()
  const o = useApi<Overview>(`overview?range=${range}`)
  return (
    <div className="stack">
      <h1>Overview</h1>
      <Load of={o} height={420}>
        {(d) => {
          if (!d.services.length) return <div className="panel"><Setup /></div>
          const count = d.services.reduce((n, s) => n + s.count, 0), errors = d.services.reduce((n, s) => n + s.errors, 0)
          return (
            <div className="stack">
              {d.alerts.length > 0 && (
                <Panel title={`${d.alerts.length} firing ${d.alerts.length === 1 ? 'alert' : 'alerts'}`} flush>
                  <Table caption="Firing alerts" rows={d.alerts} id={(a) => String(a.id)} columns={[
                    { key: 'sev', label: 'Severity', cell: (a) => <SeverityTag severity={a.severity} /> },
                    { key: 'what', label: 'What', cell: (a) => <Link href={`/alerts/${query({ id: a.id })}`}>{a.summary}</Link> },
                    { key: 'why', label: 'Likely contributor', cell: (a) => a.root_cause?.services?.[0] && a.root_cause.confidence !== 'none' ? <span className="row" style={{ flexWrap: 'nowrap' }}><Service name={a.root_cause.services[0].service} /><span className="muted">{pct(a.root_cause.services[0].share, 0)}</span></span> : <span className="muted">none</span> },
                    { key: 'since', label: 'Since', num: true, cell: (a) => ago(a.onset_ns / 1e6) },
                  ]} />
                </Panel>
              )}
              <Stats items={[
                ['Services', num(d.services.length)],
                ['Requests', <>{num(count)} <small>{rate(count / ((d.to - d.from) / 1000))}</small></>],
                ['Failed', <span key="f" className={errors / count >= 0.05 ? 'bad' : undefined}>{pct(errors / count)}</span>],
                ['Open errors', num(d.errors.length)],
              ]} />
              <Panel title="Services" flush>
                <Table caption="Services" rows={d.services} id={(s) => s.service} initial="p95" columns={[
                  { key: 'name', label: 'Service', sort: (s) => s.service, cell: (s) => <Service name={s.service} /> },
                  { key: 'rate', label: 'Requests', num: true, sort: (s) => s.rate, cell: (s) => rate(s.rate) },
                  { key: 'err', label: 'Failed', num: true, sort: (s) => s.error_rate, cell: (s) => <ErrorRate value={s.error_rate} /> },
                  { key: 'p50', label: 'p50', num: true, sort: (s) => s.p50, cell: (s) => dur(s.p50) },
                  { key: 'p95', label: 'p95', num: true, sort: (s) => s.p95, cell: (s) => dur(s.p95) },
                  { key: 'p99', label: 'p99', num: true, sort: (s) => s.p99, cell: (s) => dur(s.p99) },
                  { key: 'spark', label: 'p95 over time', cell: (s) => <Sparkline range={d} label={`p95 of ${s.service} over time`} points={(s.spark ?? []).map((p) => ({ t: p.t, v: p.p95 }))} /> },
                ]} />
              </Panel>
              <Panel title="Slowest requests" actions={<Link href="/traces/">All traces</Link>} flush>{d.slow_traces.length ? <TraceTable traces={d.slow_traces} /> : <Empty title="No complete traces yet" />}</Panel>
              <Panel title="Recent errors" actions={<Link href="/errors/">All errors</Link>} flush>
                {d.errors.length ? <Table caption="Recent errors" rows={d.errors} id={(e) => e.fingerprint} columns={[
                  { key: 'type', label: 'Error', cell: (e) => <Link href={`/errors/${query({ id: e.fingerprint })}`} className="clip"><strong>{e.type}</strong> {e.message}</Link> },
                  { key: 'svc', label: 'Service', cell: (e) => <Service name={e.service} /> },
                  { key: 'n', label: 'Count', num: true, cell: (e) => num(e.count) },
                  { key: 'last', label: 'Last seen', num: true, cell: (e) => ago(e.last_seen_ns / 1e6) },
                ]} /> : <Empty title="No open errors in this period" />}
              </Panel>
            </div>
          )
        }}
      </Load>
    </div>
  )
}
