'use client'

import { ChevronRight, Download } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Volume } from '@/components/charts'
import { traceHref } from '@/components/tracelist'
import { Attributes, CopyButton, Empty, Head, Load, Service } from '@/components/ui'
import { Views } from '@/components/views'
import { call, query, useApi } from '@/lib/api'
import { num, stamp, time } from '@/lib/format'
import { useTime } from '@/lib/time'
import { save } from '@/lib/store'
import type { LogRow, Range, Red } from '@/lib/types'

const LEVELS: [string, string][] = [['', 'Any level'], ['9', 'Info and above'], ['13', 'Warnings and errors'], ['17', 'Errors only']]
const NONE = /^0*$/
const LIMIT = 200
const key = (l: LogRow, i: number) => `${l.time_ns}${l.span_id}${i}`

export default function Page() {
  const t = useTime()
  const p = useSearchParams()
  const router = useRouter()
  const f = { q: p.get('q') ?? '', service: p.get('service') ?? '', severity: p.get('severity') ?? '', trace: p.get('trace') ?? '' }
  const services = useApi<{ services: Red[] }>(`services${query(t.q)}`)
  const path = `logs${query({ ...t.q, ...f, limit: LIMIT })}`
  const r = useApi<{ logs: LogRow[] }>(path)
  const v = useApi<Range & { buckets: { t: number; count: number; warn: number; error: number }[] }>(`logs/volume${query({ ...t.q, ...f })}`)
  const [open, setOpen] = useState<string | null>(null)
  const [older, setOlder] = useState<{ path: string; rows: LogRow[]; end: boolean; busy: boolean }>({ path: '', rows: [], end: false, busy: false })
  const mine = older.path === path
  const set = (x: Partial<typeof f>) => router.replace(`/logs/${query({ ...f, ...x })}`, { scroll: false })
  const more = (last: LogRow) => {
    const rows = mine ? older.rows : []
    setOlder({ path, rows, end: false, busy: true })
    call<{ logs: LogRow[] }>('GET', `logs${query({ ...t.q, ...f, limit: LIMIT, before: last.time_ns })}`).then((d) => setOlder({ path, rows: [...rows, ...d.logs], end: d.logs.length < LIMIT, busy: false }), () => setOlder({ path, rows, end: false, busy: false }))
  }
  return (
    <div className="stack">
      <Head title="Logs" lead={t.to === null ? 'New lines appear at the top while the period is live.' : 'The period stands still, so nothing moves while you read.'} />
      <form className="row" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: String(new FormData(e.currentTarget).get('q')) }) }}>
        <input key={f.q} name="q" type="search" aria-label="Text in the message" placeholder="Text in the message" defaultValue={f.q} className="wide-input" />
        <button className="btn">Search</button>
        <select aria-label="Service" value={f.service} onChange={(e) => set({ service: e.target.value })}><option value="">Any service</option>{[...new Set([...(services.data?.services ?? []).map((s) => s.service), f.service])].filter(Boolean).map((s) => <option key={s}>{s}</option>)}</select>
        <select aria-label="Level" value={f.severity} onChange={(e) => set({ severity: e.target.value })}>{LEVELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
        {f.trace && <button type="button" className="btn" onClick={() => set({ trace: '' })}>Trace {f.trace.slice(0, 8)} only, show all</button>}
        {query(f) && <Link className="btn quiet" href="/logs/">Clear</Link>}
        <Views page="/logs/" query={query(f)} />
      </form>
      <Load of={v} height={84}>{(d) => <Volume title="Lines" range={d} buckets={d.buckets.map((b) => ({ t: b.t, rest: b.count - b.warn - b.error, warn: b.warn, error: b.error }))} series={[{ key: 'error', name: 'errors', color: 'var(--bad-fill)' }, { key: 'warn', name: 'warnings', color: 'var(--warn)' }, { key: 'rest', name: 'other lines', color: 'var(--bar)' }]} />}</Load>
      <Load of={r} height={420}>
        {(d) => {
          const rows = [...d.logs, ...(mine ? older.rows : [])]
          if (!rows.length) return <Empty title="No lines match"><p>Remove a filter or choose a longer period.</p></Empty>
          return (
            <div>
              <ul className="logs" aria-label="Log lines, newest first">
                {rows.map((l, i) => {
                  const k = key(l, i), on = open === k
                  return (
                    <li key={k} data-level={l.severity >= 17 ? 'bad' : l.severity >= 13 ? 'warn' : undefined}>
                      <button aria-expanded={on} onClick={() => setOpen(on ? null : k)}><ChevronRight size={15} aria-hidden="true" /><time>{time(l.time_ns / 1e6)}<small>.{String(Math.floor(l.time_ns / 1e6) % 1000).padStart(3, '0')}</small></time><b>{l.severity_text || 'unset'}</b><Service name={l.service} link={false} /><span className="log-body">{l.body}{!on && l.attrs && <em> {Object.entries(l.attrs).map(([a, b]) => `${a}=${typeof b === 'object' ? JSON.stringify(b) : b}`).join(' ')}</em>}</span></button>
                      {on && <div className="log-more"><div className="row"><span className="muted">{stamp(l.time_ns / 1e6)}</span>{!NONE.test(l.trace_id) && <Link className="btn" href={traceHref(l.trace_id, NONE.test(l.span_id) ? undefined : l.span_id)}>Open the trace</Link>}<button className="btn quiet" onClick={() => set({ service: l.service })}>Only {l.service}</button><CopyButton text={JSON.stringify(l, null, 1)} label="Copy as JSON" /></div><p>{l.body}</p>{(l.attrs || l.host) && <Attributes attrs={{ ...(l.host ? { host: l.host } : {}), ...l.attrs }} />}</div>}
                    </li>
                  )
                })}
              </ul>
              <div className="row table-foot">
                {d.logs.length === LIMIT && !(mine && older.end) ? <button className="btn" disabled={mine && older.busy} onClick={() => more(rows[rows.length - 1]!)}>{mine && older.busy ? 'Loading' : 'Load older lines'}</button> : <span className="hint">These are all {num(rows.length)} lines of the period.</span>}
                <button className="btn quiet" onClick={() => save('logs.jsonl', rows.map((l) => JSON.stringify(l)).join('\n') + '\n', 'application/x-ndjson')}><Download size={16} aria-hidden="true" />JSON lines</button>
              </div>
            </div>
          )
        }}
      </Load>
    </div>
  )
}
