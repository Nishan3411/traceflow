'use client'

import Link from 'next/link'
import { Lanes } from '@/components/lanes'
import { PathStrip } from '@/components/path'
import { Skyline } from '@/components/skyline'
import { Setup } from '@/components/setup'
import { traceHref } from '@/components/tracelist'
import { Empty, Load, Panel, Service, SeverityTag } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { ago, dur, num, pct } from '@/lib/format'
import { group } from '@/lib/incidents'
import { useTime } from '@/lib/time'
import type { Alert, ErrorGroup, Range, Red, Trace, TraceSummary } from '@/lib/types'

type Overview = Range & { services: Red[]; alerts: Alert[]; errors: ErrorGroup[]; slow_traces: TraceSummary[] }

export default function Page() {
  const { q } = useTime()
  const o = useApi<Overview>(`overview${query(q)}`)
  const all = useApi<{ alerts: Alert[] }>('alerts')
  return (
    <Load of={o} height={520}>
      {(d) => {
        if (!d.services.length) return <Setup />
        // Entry services see each request once. All services together would count a request several times.
        const inside = (all.data?.alerts ?? []).filter((a) => a.state !== 'pending' && a.onset_ns / 1e6 < d.to && (!a.resolved_ns || a.resolved_ns / 1e6 > d.from))
        return (
          <div className="stack">
            <State alerts={inside} services={d.services} live={q.to === undefined} />
            <Skyline services={d.services} range={d} alerts={inside} />
            <Lanes services={d.services} range={d} alerts={inside} />
            <div className="two wide">
              <Panel title="Slowest requests" hint="Each bar is one request from start to end. Orange is the longest wait." actions={<Link href={`/traces/${query({ sort: 'slowest' })}`}>All traces</Link>}>
                {d.slow_traces.length ? <ul className="strips">{d.slow_traces.slice(0, 5).map((t) => <Slow key={t.trace_id} t={t} max={Math.max(...d.slow_traces.map((x) => x.duration_ns)) / 1e6} />)}</ul> : <Empty title="No complete traces yet" />}
              </Panel>
              <Panel title="Open errors" actions={<Link href="/errors/">All errors</Link>}>
                {d.errors.length ? <ul className="errs">{d.errors.slice(0, 5).map((e) => (
                  <li key={e.fingerprint}><Link href={`/errors/${query({ id: e.fingerprint })}`}>{e.type || 'Error'}</Link><span className="num">{num(e.in_range ?? e.count)}</span><p>{e.message}</p><p><Service name={e.service} /> <span className="muted">last {ago(e.last_seen_ns / 1e6)}</span></p></li>
                ))}</ul> : <Empty title="No open errors in this period" />}
              </Panel>
            </div>
          </div>
        )
      }}
    </Load>
  )
}

/** One sentence that says whether anything is wrong, and what. */
function State({ alerts, services, live }: { alerts: Alert[]; services: Red[]; live: boolean }) {
  const { firing } = useLive()
  const worst = group(alerts)[0]
  const open = worst && worst.to === null
  const busiest = [...services].sort((a, b) => b.count - a.count)[0]!
  const failed = services.filter((s) => s.error_rate >= 0.05)
  if (!worst)
    return (
      <div className="state">
        <h1>{failed.length ? `${failed.map((s) => s.service).join(' and ')} ${failed.length > 1 ? 'fail' : 'fails'} more than 5% of requests` : live && !firing ? 'Nothing is wrong' : 'Nothing was wrong in this period'}</h1>
        <p className="lead">{services.length} services answered. {busiest.service} took {num(busiest.count)} requests, half of them within {dur(busiest.p50)} and 95% within {dur(busiest.p95)}. {pct(busiest.error_rate)} failed.</p>
      </div>
    )
  const a = worst.lead, slow = a.metric === 'latency' || /^p\d|mean/.test(a.metric)
  const what = [a.service, a.op, a.host].filter(Boolean).join(' ')
  const verb = slow ? (open ? 'is slow' : 'was slow') : a.metric === 'error_rate' ? (open ? 'is failing' : 'was failing') : open ? 'has an alert' : 'had an alert'
  return (
    <div className="state" data-open={open || undefined}>
      <h1>{what} {verb}</h1>
      <p className="lead">{worst.cause ? <>{pct(worst.cause.share, 0)} of the extra time {open ? 'is' : 'was'} spent in <Service name={worst.cause.service} />{worst.cause.op && <>, in “{worst.cause.op}”</>}. </> : <>{a.summary} </>}{open ? `It began ${ago(worst.from)}.` : `It lasted ${dur(worst.lasted ?? 0)}.`}</p>
      <div className="row"><SeverityTag severity={worst.severity} /><Link className="btn" href={`/alerts/${query({ id: a.id })}`}>Open the alert</Link>{worst.alerts.length > 1 && <Link className="btn quiet" href={`/incidents/${query({ id: worst.id })}`}>{worst.alerts.length} alerts in this incident</Link>}</div>
    </div>
  )
}

function Slow({ t, max }: { t: TraceSummary; max: number }) {
  const r = useApi<{ trace: Trace }>(`traces/${t.trace_id}`, { live: false })
  return <li><Link href={traceHref(t.trace_id)}><span className="strips-name">{t.root_op}</span><span className="num">{dur(t.duration_ns / 1e6)}</span>{r.data ? <PathStrip trace={r.data.trace} scale={max} /> : <span className="path" style={{ height: 14 }} />}</Link></li>
}
