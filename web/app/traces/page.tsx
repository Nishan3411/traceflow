'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Setup } from '@/components/setup'
import { TraceTable } from '@/components/tracelist'
import { Empty, Load, Panel, Service, Stats, Table } from '@/components/ui'
import { Waterfall } from '@/components/waterfall'
import { query, useApi, useLive } from '@/lib/api'
import { dur, pct, stamp, time } from '@/lib/format'
import type { LogRow, Red, Trace, TraceSummary } from '@/lib/types'

export default function Page() {
  const id = useSearchParams().get('id')
  return id ? <Detail id={id} /> : <Search />
}

function Search() {
  const { range } = useLive()
  const q = useSearchParams()
  const router = useRouter()
  const f = { service: q.get('service') ?? '', op: q.get('op') ?? '', min_ms: q.get('min_ms') ?? '', errors: q.get('errors') ?? '', sort: q.get('sort') ?? '' }
  const services = useApi<{ services: Red[] }>(`services?range=${range}`)
  const ops = useApi<{ endpoints: Red[] }>(f.service ? `endpoints${query({ range, service: f.service })}` : null)
  const r = useApi<{ traces: TraceSummary[] }>(`traces${query({ range, ...f, limit: 100 })}`)
  const set = (p: Partial<typeof f>) => router.replace(`/traces/${query({ ...f, ...p })}`, { scroll: false })
  const filtered = Object.values(f).some(Boolean)
  return (
    <div className="stack">
      <h1>Traces</h1>
      <div className="row" role="search" aria-label="Filter traces">
        <select className="inline-select" aria-label="Service" value={f.service} onChange={(e) => set({ service: e.target.value, op: '' })}>
          <option value="">Any service</option>
          {[...new Set([...(services.data?.services ?? []).map((s) => s.service), f.service])].filter(Boolean).sort().map((s) => <option key={s}>{s}</option>)}
        </select>
        {f.service && (
          <select className="inline-select" aria-label="Endpoint" value={f.op} onChange={(e) => set({ op: e.target.value })}>
            <option value="">Any endpoint</option>
            {[...new Set([...(ops.data?.endpoints ?? []).map((s) => s.op ?? ''), f.op])].filter(Boolean).sort().map((s) => <option key={s}>{s}</option>)}
          </select>
        )}
        <select className="inline-select" aria-label="Shortest duration" value={f.min_ms} onChange={(e) => set({ min_ms: e.target.value })}>
          <option value="">Any duration</option>
          {[50, 100, 250, 500, 1000, 5000].map((v) => <option key={v} value={v}>Longer than {dur(v)}</option>)}
        </select>
        <div className="seg" role="group" aria-label="Outcome">
          <button aria-pressed={!f.errors} onClick={() => set({ errors: '' })}>All</button>
          <button aria-pressed={!!f.errors} onClick={() => set({ errors: '1' })}>With errors</button>
        </div>
        <div className="seg" role="group" aria-label="Order">
          <button aria-pressed={!f.sort} onClick={() => set({ sort: '' })}>Newest</button>
          <button aria-pressed={!!f.sort} onClick={() => set({ sort: 'slowest' })}>Slowest</button>
        </div>
        {filtered && <Link className="btn quiet" href="/traces/">Clear</Link>}
      </div>
      <Load of={r} height={420}>
        {(d) => <div className="panel">{d.traces.length ? <TraceTable traces={d.traces} /> : filtered ? <Empty title="No trace matches these filters">Remove a filter or choose a longer time range.</Empty> : <Setup />}</div>}
      </Load>
    </div>
  )
}

function Detail({ id }: { id: string }) {
  const r = useApi<{ trace: Trace; logs: LogRow[] }>(`traces/${encodeURIComponent(id)}`, { live: false })
  if (r.error?.status === 404) return <div className="panel"><Empty title="This trace is not stored"><p>It may have passed the retention period, or never arrived.</p><Link href="/traces/">Search traces</Link></Empty></div>
  return (
    <Load of={r} height={420}>
      {({ trace: t, logs }) => {
        const root = t.spans[0]!
        return (
          <div className="stack">
            <div>
              <p><Link href="/traces/">Traces</Link> / <span className="mono">{t.trace_id}</span></p>
              <h1>{root.service} <span className="mono">{root.op}</span></h1>
              <p className="muted">{stamp(t.start)}</p>
            </div>
            {!t.complete && <div className="notice warn">The root span has not arrived, so this trace may be incomplete.</div>}
            <Stats items={[['Duration', dur(t.root_duration_ms)], ['Spans', t.spans.length], ['Services', t.services.length], ['Failed spans', t.services.reduce((n, s) => n + s.errors, 0)]]} />
            {t.repeated_queries.map((q) => (
              <div key={q.parent_id + q.statement} className="notice warn"><div>One span in {q.service} ran the same query {q.count} times, {dur(q.total_ms)} in total: <span className="mono">{q.statement}</span></div></div>
            ))}
            <Waterfall trace={t} logs={logs} />
            <div className="grid2">
              <Panel title="Time per service" hint="Critical time is what the request waited for. It adds up to the duration." flush>
                <Table caption="Time per service" rows={t.services} id={(s) => s.service} columns={[
                  { key: 's', label: 'Service', cell: (s) => <Service name={s.service} /> },
                  { key: 'c', label: 'Critical', num: true, cell: (s) => dur(s.critical_ms) },
                  { key: 'p', label: 'Share', num: true, cell: (s) => pct(s.share) },
                  { key: 'w', label: 'Self', num: true, cell: (s) => dur(s.self_ms) },
                  { key: 'n', label: 'Spans', num: true, cell: (s) => s.spans },
                ]} />
              </Panel>
              <Panel title="Logs of this request" flush>
                {logs.length ? <ul className="mono" style={{ padding: '4px 14px 14px', display: 'grid', gap: 5 }}>{logs.map((l, i) => <li key={i}><span className="muted">{time(l.time_ns / 1e6)}</span> <span className={l.severity >= 17 ? 'bad' : undefined}>{l.severity_text}</span> {l.service}: {l.body}</li>)}</ul> : <Empty title="No logs carry this trace ID" />}
              </Panel>
            </div>
          </div>
        )
      }}
    </Load>
  )
}
