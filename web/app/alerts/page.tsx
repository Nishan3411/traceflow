'use client'

import { Bot, FileText } from 'lucide-react'
import Link from 'next/link'
import { useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { ErrorChart, LatencyChart, RateChart } from '@/components/red'
import { RootCauseView } from '@/components/rootcause'
import { Rules } from '@/components/rules'
import { Empty, Failure, Load, Panel, Service, SeverityTag, StateTag, Stats, Table } from '@/components/ui'
import { call, query, useApi } from '@/lib/api'
import { ago, dur, glue, num, pct, stamp } from '@/lib/format'
import type { Alert, Delivery, Point, Range } from '@/lib/types'

export default function Page() {
  const q = useSearchParams()
  const id = q.get('id')
  if (id) return <Detail id={id} />
  const tab = q.get('tab') === 'rules' ? 'rules' : 'alerts'
  return (
    <div className="stack">
      <h1>Alerts</h1>
      <nav className="tabs" aria-label="Alerts and rules">
        <Link aria-current={tab === 'alerts' ? 'page' : undefined} href="/alerts/">Alerts</Link>
        <Link aria-current={tab === 'rules' ? 'page' : undefined} href="/alerts/?tab=rules">Rules</Link>
      </nav>
      {tab === 'rules' ? <Rules /> : <List />}
    </div>
  )
}

function List() {
  const r = useApi<{ alerts: Alert[] }>('alerts')
  return (
    <Load of={r} height={300}>
      {(d) => (
        <div className="panel">
          {d.alerts.length ? <Table caption="Alerts" rows={d.alerts} id={(a) => String(a.id)} columns={[
            { key: 'state', label: 'State', cell: (a) => <StateTag state={a.state} /> },
            { key: 'sev', label: 'Severity', cell: (a) => <SeverityTag severity={a.severity} /> },
            { key: 'what', label: 'What', cell: (a) => <div style={{ minWidth: 260 }}><Link href={`/alerts/${query({ id: a.id })}`}>{a.rule}: {[a.service, a.op, a.host].filter(Boolean).join(' ')}</Link><div className="muted">{a.summary}</div></div> },
            { key: 'start', label: 'Began', num: true, sort: (a) => a.onset_ns, cell: (a) => <span title={stamp(a.onset_ns / 1e6)}>{ago(a.onset_ns / 1e6)}</span> },
            { key: 'len', label: 'Lasted', num: true, cell: (a) => dur(((a.resolved_ns || Date.now() * 1e6) - a.onset_ns) / 1e6) },
          ]} /> : <Empty title="No alert has fired"><p>Rules watch every service from the first request. Anomaly rules need 18 normal intervals before they can judge.</p><Link href="/alerts/?tab=rules">See the rules</Link></Empty>}
        </div>
      )}
    </Load>
  )
}

function reading(a: Alert, v: number): string {
  if (a.metric === 'error_rate' || a.metric.endsWith('utilization')) return pct(v)
  if (['latency', 'p50', 'p95', 'p99', 'mean'].includes(a.metric)) return dur(v)
  return a.metric === 'request_rate' || a.metric === 'traffic' ? `${num(v)}/s` : num(v)
}

function Detail({ id }: { id: string }) {
  const r = useApi<{ alert: Alert; deliveries: Delivery[] | null }>(`alerts/${encodeURIComponent(id)}`)
  if (r.error?.status === 404) return <div className="panel"><Empty title="This alert does not exist"><Link href="/alerts/">All alerts</Link></Empty></div>
  return (
    <Load of={r} height={420}>
      {({ alert: a, deliveries }) => (
        <div className="stack">
          <div className="stack" style={{ gap: 6 }}>
            <p><Link href="/alerts/">Alerts</Link></p>
            <h1>{a.rule}: {[a.service, a.op, a.host].filter(Boolean).join(' ')}</h1>
            <div className="row"><StateTag state={a.state} /><SeverityTag severity={a.severity} />{a.service && <Service name={a.service} />}</div>
            <p>{a.state === 'pending' ? '' : 'Latest reading: '}{glue(a.summary)}</p>
          </div>
          <Stats items={[
            ['Worst value', reading(a, a.peak)],
            [a.kind === 'anomaly' ? 'Normal value' : 'Limit', reading(a, a.expected)],
            ['Data went wrong', <small key="a">{stamp(a.onset_ns / 1e6)}</small>],
            ['Fired', <small key="b">{a.fired_ns ? <>{stamp(a.fired_ns / 1e6)}, {dur((a.fired_ns - a.onset_ns) / 1e6)} later</> : 'not yet'}</small>],
            ['Resolved', <small key="c">{a.resolved_ns ? stamp(a.resolved_ns / 1e6) : 'not yet'}</small>],
          ]} />
          {a.service && <Around alert={a} />}
          {a.root_cause && <RootCauseView result={a.root_cause}><Explain id={a.id} /></RootCauseView>}
          <Panel title="Notifications" flush>
            {deliveries?.length ? <Table caption="Notifications" rows={deliveries} id={(d) => String(d.id)} columns={[
              { key: 'c', label: 'Channel', cell: (d) => d.channel },
              { key: 'e', label: 'About', cell: (d) => d.event },
              { key: 's', label: 'State', cell: (d) => <span className={`tag ${d.state === 'sent' ? 'good' : d.state === 'failed' ? 'crit' : 'warn'}`}>{d.state}</span> },
              { key: 'n', label: 'Attempts', num: true, cell: (d) => d.attempts },
              { key: 't', label: 'Updated', num: true, cell: (d) => stamp(d.updated_ns / 1e6) },
              { key: 'x', label: 'Last problem', cell: (d) => d.error ?? '' },
            ]} /> : <Empty title="Nothing was sent">No webhook, mail server or SentinelX address is configured.</Empty>}
          </Panel>
        </div>
      )}
    </Load>
  )
}

/** The series the alert is about, from well before the onset to after the end. */
function Around({ alert: a }: { alert: Alert }) {
  const start = a.onset_ns / 1e6 - 5 * 60_000
  const end = a.resolved_ns ? a.resolved_ns / 1e6 + 2 * 60_000 : null
  const [now] = useState(() => Date.now())
  const to = Math.min(end ?? now, now)
  const r = useApi<Range & { points: Point[] }>(`timeseries${query({ service: a.service, op: a.op, range: `${Math.ceil((to - start) / 1000)}s`, to: end && end < now ? Math.round(end) : '' })}`)
  const markers = [{ t: a.onset_ns / 1e6, label: 'onset' }, ...(a.resolved_ns ? [{ t: a.resolved_ns / 1e6, label: 'resolved' }] : [])]
  return (
    <div className="panel"><div className="body">
      <Load of={r} height={210}>{(d) => a.metric === 'error_rate' ? <ErrorChart points={d.points} range={d} markers={markers} /> : a.metric === 'traffic' || a.metric === 'request_rate' ? <RateChart points={d.points} range={d} markers={markers} /> : <LatencyChart points={d.points} range={d} markers={markers} />}</Load>
    </div></div>
  )
}

function Explain({ id }: { id: number }) {
  const [state, set] = useState<{ busy?: boolean; error?: string; text?: string; source?: string; model?: string; note?: string }>({})
  const ask = () => {
    set({ busy: true })
    call<{ source: string; model?: string; text: string; note?: string }>('POST', 'explain', { alert_id: id }).then(set, (e) => set({ error: e.message }))
  }
  if (!state.text) return <div className="stack" style={{ gap: 8, justifyItems: 'start' }}>{state.error && <Failure message={state.error} />}<button className="btn" onClick={ask} disabled={state.busy}>{state.busy ? 'Writing' : 'Explain in plain words'}</button></div>
  return (
    <div className="stack" style={{ gap: 8 }} role="status">
      <h3 className="row" style={{ gap: 6 }}>{state.source === 'claude' ? <><Bot size={15} aria-hidden="true" />Written by Claude ({state.model}) from the table below</> : <><FileText size={15} aria-hidden="true" />Written from a local template, without AI</>}</h3>
      <p style={{ whiteSpace: 'pre-wrap', maxWidth: '80ch' }}>{state.text}</p>
      {state.note && <p className="muted">{state.note}</p>}
    </div>
  )
}
