'use client'

import { ChevronRight } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { useWidth } from '@/components/charts'
import { PathStrip, Shares } from '@/components/path'
import { Setup } from '@/components/setup'
import { TraceTable, traceHref } from '@/components/tracelist'
import { CopyButton, Empty, Head, Load, Seg, Service, Stats } from '@/components/ui'
import { Views } from '@/components/views'
import { Waterfall } from '@/components/waterfall'
import { call, query, useApi } from '@/lib/api'
import { axis, dur, num, stamp, time, timeTicks } from '@/lib/format'
import { parse } from '@/lib/span'
import { useTime } from '@/lib/time'
import { save } from '@/lib/store'
import type { LogRow, Red, Trace, TraceSummary } from '@/lib/types'

export default function Page() {
  const id = useSearchParams().get('id')
  return id ? <Detail key={id} id={id} /> : <Search />
}

const LIMIT = 200

function Search() {
  const t = useTime()
  const q = useSearchParams()
  const router = useRouter()
  const f = { service: q.get('service') ?? '', op: q.get('op') ?? '', min_ms: q.get('min_ms') ?? '', errors: q.get('errors') ?? '', sort: q.get('sort') ?? '' }
  const ends = useApi<{ endpoints: Red[] }>(`endpoints${query(t.q)}`)
  const path = `traces${query({ ...t.q, ...f, limit: LIMIT })}`
  const r = useApi<{ traces: TraceSummary[] }>(path)
  const [older, setOlder] = useState<{ path: string; rows: TraceSummary[]; end: boolean; busy: boolean }>({ path: '', rows: [], end: false, busy: false })
  const extra = older.path === path ? older.rows : []
  const set = (p: Partial<typeof f>) => router.replace(`/traces/${query({ ...f, ...p })}`, { scroll: false })
  const names = [...new Set([...(ends.data?.endpoints ?? []).map((e) => e.service), f.service])].filter(Boolean).sort()
  const ops = [...new Set([...(ends.data?.endpoints ?? []).filter((e) => e.service === f.service).map((e) => e.op ?? ''), f.op])].filter(Boolean).sort()
  const more = (last: TraceSummary) => {
    setOlder({ path, rows: extra, end: false, busy: true })
    call<{ traces: TraceSummary[] }>('GET', `traces${query({ ...t.q, ...f, limit: LIMIT, before: last.start_ns })}`).then((d) => setOlder({ path, rows: [...extra, ...d.traces], end: d.traces.length < LIMIT, busy: false }), () => setOlder({ path, rows: extra, end: false, busy: false }))
  }
  return (
    <div className="stack">
      <Head title="Traces" lead="Every dot is one request. Drag across them to look closer, click one to open it." />
      <div className="row" role="search" aria-label="Filter traces">
        <select aria-label="Service" value={f.service} onChange={(e) => set({ service: e.target.value, op: '' })}><option value="">Any service</option>{names.map((s) => <option key={s}>{s}</option>)}</select>
        {f.service && <select aria-label="Endpoint" value={f.op} onChange={(e) => set({ op: e.target.value })}><option value="">Any endpoint</option>{ops.map((s) => <option key={s}>{s}</option>)}</select>}
        <select aria-label="Shortest duration" value={f.min_ms} onChange={(e) => set({ min_ms: e.target.value })}><option value="">Any duration</option>{[...new Set([50, 100, 250, 500, 1000, 5000, Number(f.min_ms) || 50])].sort((a, b) => a - b).map((v) => <option key={v} value={v}>Longer than {dur(v)}</option>)}</select>
        <Seg label="Outcome" value={f.errors} options={[['', 'All'], ['1', 'Failed']]} onChange={(errors) => set({ errors })} />
        <Seg label="Order" value={f.sort} options={[['', 'Newest'], ['slowest', 'Slowest']]} onChange={(sort) => set({ sort })} />
        {query(f) && <Link className="btn quiet" href="/traces/">Clear</Link>}
        <Views page="/traces/" query={query(f)} />
      </div>
      <Load of={r} height={420}>
        {(d) => {
          const rows = [...d.traces, ...extra]
          if (!rows.length) return query(f) ? <Empty title="No trace matches these filters"><p>Remove a filter or choose a longer period.</p></Empty> : <Setup />
          return (
            <div className="stack">
              <Dots rows={rows} filters={query({ ...f, sort: '' })} sorted={!!f.sort} />
              <TraceTable traces={rows} file="traces" more={!f.sort && d.traces.length === LIMIT && !(older.path === path && older.end) && <button className="btn" disabled={older.busy} onClick={() => more(rows[rows.length - 1]!)}>{older.busy ? 'Loading' : 'Load older traces'}</button>} />
            </div>
          )
        }}
      </Load>
    </div>
  )
}

/** The list holds the newest requests. The dots show the whole period: an even sample of it, and all that were slow. */
function useSpread(rows: TraceSummary[], filters: string, sorted: boolean) {
  const { q } = useTime()
  const full = rows.length >= LIMIT && !sorted, all = Object.fromEntries(new URLSearchParams(filters))
  const some = useApi<{ traces: TraceSummary[] }>(full ? `traces${query({ ...q, ...all, spread: 1, limit: 500 })}` : null, { live: false })
  const slow = useApi<{ traces: TraceSummary[] }>(full ? `traces${query({ ...q, ...all, sort: 'slowest', limit: 150 })}` : null, { live: false })
  const { reload: a } = some, { reload: b } = slow, live = q.to === undefined
  useEffect(() => { if (!live) return; const t = setInterval(() => { a(); b() }, 30_000); return () => clearInterval(t) }, [live, a, b])
  return useMemo(() => (full && some.data && slow.data ? [...new Map([...some.data.traces, ...slow.data.traces, ...rows].map((t) => [t.trace_id, t])).values()] : rows), [full, some.data, slow.data, rows])
}

/** Time from left to right, duration from bottom to top on a logarithmic scale. */
function Dots({ rows: listed, filters, sorted }: { rows: TraceSummary[]; filters: string; sorted: boolean }) {
  const rows = useSpread(listed, filters, sorted)
  const t = useTime()
  const router = useRouter()
  const [ref, w] = useWidth()
  const [on, setOn] = useState<TraceSummary | null>(null)
  const [drag, setDrag] = useState<[number, number, number, number] | null>(null)
  const h = 190, left = 52, top = 8, ph = h - top - 22, pw = Math.max(10, w - left - 8)
  const to = t.q.to ?? Math.max(...rows.map((r) => r.start_ns)) / 1e6
  const from = Math.max(to - parse(t.q.range)!, rows.length ? Math.min(...rows.map((r) => r.start_ns)) / 1e6 - 1000 : 0)
  const lo = Math.log10(Math.max(0.1, Math.min(...rows.map((r) => r.duration_ns / 1e6)))) - 0.1, hi = Math.log10(Math.max(1, ...rows.map((r) => r.duration_ns / 1e6))) + 0.1
  const x = (ms: number) => left + ((ms - from) / (to - from || 1)) * pw
  const y = (ms: number) => top + ph - ((Math.log10(Math.max(ms, 0.1)) - lo) / (hi - lo)) * ph
  const at = (e: React.PointerEvent) => { const b = e.currentTarget.getBoundingClientRect(); return [Math.min(w - 8, Math.max(left, e.clientX - b.left)), Math.min(top + ph, Math.max(top, e.clientY - b.top))] as const }
  const marks = Array.from({ length: 8 }, (_, i) => 10 ** (i - 1)).filter((v) => Math.log10(v) >= lo && Math.log10(v) <= hi)
  const big = drag && Math.abs(drag[2] - drag[0]) > 6
  return (
    <div ref={ref} className="plot" style={{ height: h }}>
      {w > 0 && (
        <svg height={h} viewBox={`0 0 ${w} ${h}`} role="img" aria-label={`${num(rows.length)} requests from ${time(from)} to ${time(to)}, up to ${dur(10 ** (hi - 0.1))}. The table below lists them.`} style={{ cursor: on ? 'pointer' : 'crosshair' }}
          onPointerDown={(e) => { if (e.button || e.pointerType === 'touch') return; const [a, b] = at(e); setDrag([a, b, a, b]); e.currentTarget.setPointerCapture(e.pointerId) }}
          onPointerMove={(e) => {
            const [a, b] = at(e)
            if (drag) return setDrag([drag[0], drag[1], a, b])
            let best: TraceSummary | null = null, d = 14 * 14
            for (const r of rows) { const k = (x(r.start_ns / 1e6) - a) ** 2 + (y(r.duration_ns / 1e6) - b) ** 2; if (k < d) { d = k; best = r } }
            setOn(best)
          }}
          onPointerUp={() => { if (big) { const inv = (p: number) => from + ((p - left) / pw) * (to - from); t.show(inv(Math.min(drag[0], drag[2])), inv(Math.max(drag[0], drag[2]))) } else if (on) router.push(traceHref(on.trace_id)); setDrag(null) }}
          onPointerCancel={() => setDrag(null)} onPointerLeave={() => setOn(null)}>
          {marks.map((v) => <g key={v}><path className="gridline" d={`M${left},${y(v)}H${w - 8}`} /><text x={left - 8} y={y(v) + 4} textAnchor="end">{axis(dur(v))}</text></g>)}
          {timeTicks(from, to, Math.max(2, Math.floor(pw / 90))).map(({ t: m, label }) => x(m) > left + 18 && x(m) < w - 22 ? <text key={m} x={x(m)} y={h - 5} textAnchor="middle">{label}</text> : null)}
          {rows.map((r) => r.errors ? <path key={r.trace_id} d={`M${x(r.start_ns / 1e6) - 3},${y(r.duration_ns / 1e6) - 3}l6,6m0,-6l-6,6`} stroke="var(--bad)" strokeWidth={1.75} /> : <circle key={r.trace_id} cx={x(r.start_ns / 1e6)} cy={y(r.duration_ns / 1e6)} r={2.5} fill="var(--q-2)" opacity={0.75} />)}
          {on && !drag && <circle cx={x(on.start_ns / 1e6)} cy={y(on.duration_ns / 1e6)} r={7} fill="none" stroke="var(--ink)" strokeWidth={1.5} />}
          {big && <rect className="brush" x={Math.min(drag[0], drag[2])} width={Math.abs(drag[2] - drag[0])} y={top} height={ph} />}
        </svg>
      )}
      {on && !drag && <div className="tip" style={{ top: Math.min(h - 70, Math.max(0, y(on.duration_ns / 1e6) - 20)), ...(x(on.start_ns / 1e6) > w / 2 ? { right: w - x(on.start_ns / 1e6) + 14 } : { left: x(on.start_ns / 1e6) + 14 }) }}><b>{dur(on.duration_ns / 1e6)}</b>{on.root_service} {on.root_op}<div className="muted">{time(on.start_ns / 1e6)}, {on.spans} spans{on.errors ? `, ${on.errors} failed` : ''}</div></div>}
    </div>
  )
}

function Detail({ id }: { id: string }) {
  const r = useApi<{ trace: Trace; logs: LogRow[] }>(`traces/${encodeURIComponent(id)}`, { live: false })
  const q = useSearchParams()
  const [picked, setPicked] = useState<string | null>(q.get('span'))
  useEffect(() => { const p = new URLSearchParams(location.search); if (picked) p.set('span', picked); else p.delete('span'); history.replaceState(history.state, '', `?${p}`) }, [picked])
  if (r.error?.status === 404) return <Empty page title="This trace is not stored"><p>It may be older than the time that traces are kept, or it never arrived.</p><Link className="btn" href="/traces/">Search traces</Link></Empty>
  return <Load of={r} height={520}>{({ trace, logs }) => <Found trace={trace} logs={logs} picked={picked} setPicked={setPicked} />}</Load>
}

function Found({ trace: t, logs, picked, setPicked }: { trace: Trace; logs: LogRow[]; picked: string | null; setPicked: (id: string | null) => void }) {
  const root = t.spans[0]!, failed = t.services.reduce((n, s) => n + s.errors, 0)
  const { show } = useTime()
  const ordered = useMemo(() => [...logs].sort((a, b) => a.time_ns - b.time_ns), [logs])
  return (
    <div className="stack">
      <Head title={root.op || root.name} crumbs={[['Traces', '/traces/'], [root.service, `/services/${query({ name: root.service })}`], [t.trace_id]]} lead={<>{stamp(t.start)}, {t.spans.length} spans in {t.services.length} services</>}>
        <CopyButton text={t.trace_id} label="Trace ID" />
        <button className="btn quiet" onClick={() => save(`trace-${t.trace_id.slice(0, 8)}.json`, JSON.stringify({ trace: t, logs }, null, 1), 'application/json')}>JSON</button>
        <button className="btn" onClick={() => show(t.start - 60_000, t.start + 60_000)}>Show this minute</button>
      </Head>
      {!t.complete && <div className="notice warn"><span>The first span has not arrived, so this trace may be incomplete.</span></div>}
      {t.repeated_queries.map((q) => <div key={q.parent_id + q.statement} className="notice warn"><span>One span in {q.service} ran the same query {q.count} times, {dur(q.total_ms)} in total: <code>{q.statement}</code></span><button className="btn" onClick={() => setPicked(q.parent_id)}>Show the span</button></div>)}
      <section className="ride">
        <Stats items={[['Duration', dur(t.root_duration_ms)], ...(failed ? [['Failed spans', <span key="f" className="bad">{failed}</span>] as [string, React.ReactNode]] : [])]} />
        <div><h2>What it waited for</h2><PathStrip trace={t} height={26} /><Shares trace={t} /></div>
      </section>
      <Waterfall trace={t} logs={logs} picked={picked} onPick={setPicked} />
      <section className="part"><header><h2>Logs of this request</h2>{logs.length > 0 && <Link href={`/logs/${query({ trace: t.trace_id })}`}>Open in logs</Link>}</header>
        {ordered.length ? <ul className="log-lines">{ordered.map((l, i) => (
          <li key={i}><button onClick={() => { setPicked(l.span_id); document.getElementById(`span-${l.span_id}`)?.scrollIntoView({ block: 'center', behavior: 'smooth' }) }} data-level={l.severity >= 17 ? 'bad' : l.severity >= 13 ? 'warn' : undefined}><span className="num">+{dur(l.time_ns / 1e6 - t.start)}</span><b>{l.severity_text || 'unset'}</b><Service name={l.service} link={false} /><span>{l.body}</span><ChevronRight size={16} aria-hidden="true" /></button></li>
        ))}</ul> : <p className="muted">No log line carries this trace ID.</p>}
      </section>
    </div>
  )
}
