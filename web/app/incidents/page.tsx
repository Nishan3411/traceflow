'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { LatencyChart, ErrorChart } from '@/components/red'
import { useWidth } from '@/components/charts'
import { Empty, Head, Load, Panel, Service, SeverityTag, Stats, Table, useSay } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { ago, dur, glue, pct, signed, stamp, time, timeTicks } from '@/lib/format'
import { type Incident, group, mean } from '@/lib/incidents'
import { useTime } from '@/lib/time'
import type { Alert, Point, Range } from '@/lib/types'

const where = (a: Alert) => [a.service, a.op, a.host].filter(Boolean).join(' ')
const slow = (a: Alert) => a.metric === 'latency' || /^p\d|mean/.test(a.metric)
const name = (i: Incident) => `${where(i.lead) || i.lead.rule} ${slow(i.lead) ? 'slow' : i.lead.metric === 'error_rate' ? 'failing' : 'unusual'}`

export default function Page() {
  const r = useApi<{ alerts: Alert[] }>('alerts')
  const id = useSearchParams().get('id')
  return (
    <Load of={r} height={420}>
      {(d) => {
        const all = group(d.alerts), one = id ? all.find((i) => i.alerts.some((a) => String(a.id) === id)) : undefined
        if (id) return one ? <Detail key={one.id} i={one} /> : <Empty title="This incident is not among the last 200 alerts"><Link className="btn" href="/incidents/">All incidents</Link></Empty>
        return <List all={all} />
      }}
    </Load>
  )
}

function List({ all }: { all: Incident[] }) {
  if (!all.length) return <div className="stack"><Head title="Incidents" /><Empty title="Nothing has gone wrong yet"><p>Alerts that overlap in time become one incident here, with how long it took to notice and to recover.</p></Empty></div>
  const causes = new Map<string, number>()
  for (const i of all) if (i.cause) causes.set(i.cause.service, (causes.get(i.cause.service) ?? 0) + 1)
  const top = [...causes].sort((a, b) => b[1] - a[1])[0]
  return (
    <div className="stack">
      <Head title="Incidents" lead="Alerts that overlap in time are one incident, because a slow service makes everything that waits for it slow too." />
      <Stats items={[['Incidents', all.length, `since ${stamp(all.at(-1)!.from)}`], ['Noticed after', ((m) => (m === null ? '-' : dur(m)))(mean(all.map((i) => i.found))), 'on average'], ['Over after', ((m) => (m === null ? '-' : dur(m)))(mean(all.map((i) => i.lasted))), 'on average'], ...(top ? [['Most often in', <Service key="t" name={top[0]} />, `${top[1]} of ${all.length}`] as [string, React.ReactNode, string]] : [])]} />
      <Track all={all} />
      <Table caption="Incidents" file="incidents" rows={all} id={(i) => String(i.id)} columns={[
        { key: 'n', label: 'Incident', sort: name, cell: (i) => <Link href={`/incidents/${query({ id: i.id })}`}>{name(i)}</Link> },
        { key: 'c', label: 'Extra time was in', hide: 's', sort: (i) => i.cause?.service ?? '', cell: (i) => i.cause ? <span className="row"><Service name={i.cause.service} /><span className="num">{pct(i.cause.share, 0)}</span></span> : <span className="muted">not known</span> },
        { key: 'a', label: 'Alerts', num: true, hide: 'm', sort: (i) => i.alerts.length, cell: (i) => i.alerts.length },
        { key: 'f', label: 'Noticed after', num: true, hide: 's', sort: (i) => i.found ?? 0, cell: (i) => (i.found === null ? '-' : dur(i.found)) },
        { key: 'l', label: 'Lasted', num: true, sort: (i) => i.lasted ?? Infinity, cell: (i) => (i.lasted === null ? <span className="bad">still open</span> : dur(i.lasted)) },
        { key: 'b', label: 'Began', num: true, sort: (i) => i.from, cell: (i) => <span title={stamp(i.from)}>{ago(i.from)}</span> },
      ]} />
    </div>
  )
}

/** All incidents on one line of time. The width is how long each lasted. */
function Track({ all }: { all: Incident[] }) {
  const [ref, w] = useWidth()
  const router = useRouter()
  const [now] = useState(() => Date.now())
  const from = Math.min(all.at(-1)!.from, now - 3_600_000), len = (now - from) * 1.02 || 1, x = (t: number) => ((t - from) / len) * w
  return (
    <div ref={ref} className="plot" style={{ height: 66 }}>
      {w > 0 && <svg height={66} viewBox={`0 0 ${w} 66`} role="img" aria-label={`${all.length} incidents since ${stamp(from)}. The table lists them.`}>
        <path className="gridline" d={`M0,42.5H${w}`} />
        {all.map((i) => <rect key={i.id} x={x(i.from)} y={i.severity === 'critical' ? 6 : 18} width={Math.max(4, x(i.to ?? now) - x(i.from))} height={i.severity === 'critical' ? 36 : 24} fill="var(--wait-fill)" style={{ cursor: 'pointer' }} onClick={() => router.push(`/incidents/${query({ id: i.id })}`)}><title>{`${name(i)}, ${stamp(i.from)}`}</title></rect>)}
        {timeTicks(from, now, Math.max(2, Math.floor(w / 100))).map(({ t, label }) => x(t) > 24 && x(t) < w - 24 ? <text key={t} x={x(t)} y={60} textAnchor="middle">{label}</text> : null)}
      </svg>}
    </div>
  )
}

function Detail({ i }: { i: Incident }) {
  const { show } = useTime()
  const router = useRouter()
  const say = useSay()
  const [now] = useState(() => Date.now())
  const from = i.from - 180_000, to = Math.min(now, (i.to ?? now) + 120_000)
  const a = i.lead, rc = a.root_cause
  const r = useApi<Range & { points: Point[] }>(a.service ? `timeseries${query({ service: a.service, op: a.op, range: `${Math.ceil((to - from) / 1000)}s`, to: Math.round(to) })}` : null, { live: i.to === null })
  const events = [
    { t: i.from, text: `Data begins to differ: ${where(a)}` },
    ...i.alerts.flatMap((x) => [...(x.fired_ns ? [{ t: x.fired_ns / 1e6, text: `Alert: ${where(x) || x.rule}`, id: x.id }] : []), ...(x.resolved_ns ? [{ t: x.resolved_ns / 1e6, text: `Over: ${where(x) || x.rule}`, id: x.id }] : [])]),
  ].sort((x, y) => x.t - y.t) as { t: number; text: string; id?: number }[]
  const report = () => [
    `# ${name(i)}`, '', `- Began: ${new Date(i.from).toISOString()}`, `- Noticed after: ${i.found === null ? 'not noticed' : dur(i.found)}`, `- Lasted: ${i.lasted === null ? 'still open' : dur(i.lasted)}`, `- Severity: ${i.severity}`, '',
    ...(rc ? ['## Where the extra time went', '', rc.verdict, '', '| Service | Before | During | Change | Share |', '| --- | --- | --- | --- | --- |', ...(rc.services ?? []).map((s) => `| ${s.service} | ${dur(s.baseline_ms)} | ${dur(s.current_ms)} | ${signed(s.delta_ms)} | ${pct(s.share)} |`), '', ...rc.caveats, ''] : []),
    '## What happened', '', ...events.map((e) => `- ${new Date(e.t).toISOString()} ${e.text}`), '',
  ].join('\n')
  return (
    <div className="stack">
      <Head title={name(i)} crumbs={[['Incidents', '/incidents/'], [stamp(i.from)]]} lead={rc && i.cause ? glue(rc.verdict) : glue(a.summary)}>
        <button className="btn" onClick={() => navigator.clipboard.writeText(report()).then(() => say('The report is copied as Markdown.'), () => say('The browser does not allow copying here.'))}>Copy as a report</button>
        <button className="btn primary" onClick={() => { show(from, to); router.push('/') }}>Show this period</button>
      </Head>
      <Stats items={[['Noticed after', i.found === null ? '-' : dur(i.found)], ['Lasted', i.lasted === null ? 'still open' : dur(i.lasted)], ['Alerts', i.alerts.length], ['Severity', <small key="s"><SeverityTag severity={i.severity} /></small>]]} />
      {a.service && <Load of={r} height={230}>{(d) => { const C = slow(a) ? LatencyChart : ErrorChart; return <C title={where(a)} points={d.points} range={d} height={230} markers={[{ t: i.from, label: 'began' }, ...(i.found !== null ? [{ t: i.from + i.found, label: 'noticed' }] : []), ...(i.to ? [{ t: i.to, label: 'over' }] : [])]} /> }}</Load>}
      <div className="two">
        <Panel title="What happened"><ol className="events">{events.map((e, n) => <li key={n}><time className="num">{time(e.t)}</time><span className="num muted">+{dur(e.t - i.from)}</span>{e.id ? <Link href={`/alerts/${query({ id: e.id })}`}>{e.text}</Link> : <span>{e.text}</span>}</li>)}</ol></Panel>
        <Panel title="Where to look next">
          <ul className="next">
            {i.cause && <li><Link href={`/services/${query({ name: i.cause.service })}`}>{i.cause.service}</Link><span>took {pct(i.cause.share, 0)} of the extra time{i.cause.op && `, in “${i.cause.op}”`}</span></li>}
            {rc?.exemplar_traces?.[0] && <li><Link href={`/traces/${query({ id: rc.exemplar_traces[0] })}`}>Its slowest request</Link><span>with the longest wait in orange</span></li>}
            {i.cause && <li><Link href={`/logs/${query({ service: i.cause.service, severity: 13 })}`} onClick={() => show(from, to)}>Warnings and errors</Link><span>that {i.cause.service} wrote in this period</span></li>}
            <li><Link href={`/alerts/${query({ id: a.id })}`}>The alert</Link><span>with every number behind the verdict</span></li>
          </ul>
        </Panel>
      </div>
    </div>
  )
}
