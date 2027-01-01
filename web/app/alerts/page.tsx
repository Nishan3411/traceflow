'use client'

import { Bot, FileText } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { ErrorChart, LatencyChart, RateChart } from '@/components/red'
import { RootCauseView } from '@/components/rootcause'
import { Rules } from '@/components/rules'
import { Empty, Failure, Head, Load, Panel, Seg, Service, SeverityTag, StateTag, Stats, Table, Tabs } from '@/components/ui'
import { call, query, useApi } from '@/lib/api'
import { ago, dur, glue, num, pct, stamp } from '@/lib/format'
import { useTime } from '@/lib/time'
import type { Alert, Delivery, Point, Range } from '@/lib/types'

export default function Page() {
  const q = useSearchParams()
  const id = q.get('id')
  if (id) return <Detail key={id} id={id} />
  const tab = q.get('tab') === 'rules' ? 'rules' : 'alerts'
  return (
    <div className="stack">
      <Head title="Alerts" lead={tab === 'rules' ? 'What is watched, and when it becomes an alert.' : 'The last 200, newest first.'} />
      <Tabs label="Alerts and rules" at={tab} tabs={[['alerts', 'Alerts', '/alerts/'], ['rules', 'Rules', '/alerts/?tab=rules']]} />
      {tab === 'rules' ? <Rules /> : <List state={q.get('state') ?? ''} />}
    </div>
  )
}

const where = (a: Alert) => [a.service, a.op, a.host].filter(Boolean).join(' ')

function List({ state }: { state: string }) {
  const r = useApi<{ alerts: Alert[] }>(`alerts${query({ state })}`)
  const router = useRouter()
  return (
    <>
      <div><Seg label="State" value={state} options={[['', 'All'], ['firing', 'Firing'], ['pending', 'Pending'], ['resolved', 'Resolved']]} onChange={(state) => router.replace(`/alerts/${query({ state })}`)} /></div>
      <Load of={r} height={300}>
        {(d) => d.alerts.length ? <Table caption="Alerts" file="alerts" rows={d.alerts} id={(a) => String(a.id)} columns={[
          { key: 'state', label: 'State', sort: (a) => a.state, cell: (a) => <StateTag state={a.state} /> },
          { key: 'what', label: 'What', sort: where, cell: (a) => <><Link href={`/alerts/${query({ id: a.id })}`}>{where(a) || a.rule}</Link><div className="muted">{a.rule}</div></> },
          { key: 'sev', label: 'Severity', hide: 'm', sort: (a) => a.severity, cell: (a) => <SeverityTag severity={a.severity} /> },
          { key: 'why', label: 'Likely contributor', hide: 's', cell: (a) => a.root_cause?.services?.[0] && a.root_cause.confidence !== 'none' ? <span className="row"><Service name={a.root_cause.services[0].service} /><span className="num">{pct(a.root_cause.services[0].share, 0)}</span></span> : <span className="muted">not known</span> },
          { key: 'since', label: 'Began', num: true, sort: (a) => a.onset_ns, cell: (a) => <span title={stamp(a.onset_ns / 1e6)}>{ago(a.onset_ns / 1e6)}</span> },
          { key: 'len', label: 'Lasted', num: true, hide: 's', sort: (a) => (a.resolved_ns ?? Date.now() * 1e6) - a.onset_ns, cell: (a) => a.resolved_ns ? dur((a.resolved_ns - a.onset_ns) / 1e6) : <span className="bad">still open</span> },
        ]} /> : <Empty title={state ? `No ${state} alerts` : 'No alert has fired yet'}><p>Rules watch every service from its first request. Response time and errors are compared with their own recent past.</p><Link className="btn" href="/alerts/?tab=rules">See the rules</Link></Empty>}
      </Load>
    </>
  )
}

function reading(a: Alert, v: number): string {
  if (a.metric === 'error_rate' || a.metric.endsWith('utilization')) return pct(v)
  if (a.metric === 'latency' || /^(p\d+|mean)$/.test(a.metric)) return dur(v)
  if (a.metric === 'traffic' || a.metric === 'request_rate') return `${num(v)}/s`
  return num(v)
}

function Detail({ id }: { id: string }) {
  const r = useApi<{ alert: Alert; deliveries: Delivery[] | null }>(`alerts/${encodeURIComponent(id)}`)
  const { show } = useTime()
  const router = useRouter()
  if (r.error?.status === 404) return <Empty page title="This alert does not exist"><Link className="btn" href="/alerts/">All alerts</Link></Empty>
  return (
    <Load of={r} height={420}>
      {({ alert: a, deliveries }) => {
        const at = a.onset_ns / 1e6, end = a.resolved_ns ? a.resolved_ns / 1e6 : Date.now()
        return (
          <div className="stack">
            <Head title={where(a) || a.rule} crumbs={[['Alerts', '/alerts/'], [a.rule]]} lead={glue(a.summary)}>
              <button className="btn" onClick={() => { show(at - 180_000, end + 120_000); router.push('/') }}>Show this period</button>
              {a.service && <Link className="btn" href={`/traces/${query({ service: a.service, op: a.op, range: `${Math.ceil((end - at) / 1000) + 60}s`, to: Math.round(end + 30_000) })}`} onClick={() => show(at - 30_000, end + 30_000)}>Its traces</Link>}
            </Head>
            <div className="row" style={{ gap: 16 }}><StateTag state={a.state} /><SeverityTag severity={a.severity} />{a.service && <Service name={a.service} />}</div>
            <Stats items={[
              ['Worst', <span key="w" className="wait">{reading(a, a.peak)}</span>],
              [a.kind === 'anomaly' ? 'Normal' : 'Limit', reading(a, a.expected)],
              ['Noticed after', a.fired_ns ? dur((a.fired_ns - a.onset_ns) / 1e6) : 'not yet', a.fired_ns ? stamp(a.fired_ns / 1e6) : undefined],
              ['Lasted', a.resolved_ns ? dur((a.resolved_ns - a.onset_ns) / 1e6) : 'still open', `since ${stamp(at)}`],
            ]} />
            {a.service && <Around alert={a} />}
            {a.root_cause && <RootCauseView result={a.root_cause}><Explain id={a.id} /></RootCauseView>}
            <Panel title="Notifications">
              {deliveries?.length ? <Table caption="Notifications" rows={deliveries} id={(d) => String(d.id)} columns={[
                { key: 'c', label: 'Channel', cell: (d) => d.channel },
                { key: 'e', label: 'About', cell: (d) => d.event },
                { key: 's', label: 'State', cell: (d) => <span className={`tag ${d.state === 'sent' ? 'ok' : d.state === 'failed' ? 'bad' : 'warn'}`}>{d.state}</span> },
                { key: 'n', label: 'Attempts', num: true, hide: 's', cell: (d) => d.attempts },
                { key: 't', label: 'Updated', num: true, hide: 's', cell: (d) => stamp(d.updated_ns / 1e6) },
                { key: 'x', label: 'Last problem', hide: 'm', cell: (d) => d.error ?? 'none' },
              ]} /> : <p className="muted">Nothing was sent, because no channel is set up. <Link href="/integrations/">Set one up</Link></p>}
            </Panel>
          </div>
        )
      }}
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
  const markers = [{ t: a.onset_ns / 1e6, label: 'began' }, ...(a.fired_ns ? [{ t: a.fired_ns / 1e6, label: 'noticed' }] : []), ...(a.resolved_ns ? [{ t: a.resolved_ns / 1e6, label: 'over' }] : [])]
  const Chart = a.metric === 'error_rate' ? ErrorChart : a.metric === 'traffic' || a.metric === 'request_rate' ? RateChart : LatencyChart
  return <Load of={r} height={230}>{(d) => <Chart points={d.points} range={d} markers={markers} height={230} />}</Load>
}

function Explain({ id }: { id: number }) {
  const [state, set] = useState<{ busy?: boolean; error?: string; text?: string; source?: string; model?: string; note?: string }>({})
  const ask = () => {
    set({ busy: true })
    call<{ source: string; model?: string; text: string; note?: string }>('POST', 'explain', { alert_id: id }).then(set, (e) => set({ error: e.message }))
  }
  if (!state.text) return <div>{state.error && <Failure message={state.error} />}<button className="btn" onClick={ask} disabled={state.busy}>{state.busy ? 'Writing' : 'Explain in plain words'}</button></div>
  return (
    <div role="status" className="told">
      <p className="tag">{state.source === 'claude' ? <><Bot size={16} aria-hidden="true" />Written by Claude ({state.model}) from the tables below</> : <><FileText size={16} aria-hidden="true" />Written from a template on this server, without AI</>}</p>
      <p>{state.text}</p>
      {state.note && <p className="muted">{state.note}</p>}
    </div>
  )
}
