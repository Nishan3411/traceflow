'use client'

import { ChevronDown, ChevronRight, CircleAlert, X } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { useServiceColor } from '@/lib/colors'
import { dur, ticks, time } from '@/lib/format'
import type { LogRow, Trace, TraceSpan } from '@/lib/types'
import { Attributes, Service } from './ui'

const KINDS = ['', 'internal', 'server', 'client', 'producer', 'consumer']
const PAGE = 500

export function Waterfall({ trace, logs }: { trace: Trace; logs: LogRow[] }) {
  const color = useServiceColor()
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [picked, setPicked] = useState<string | null>(null)
  const [criticalOnly, setCriticalOnly] = useState(false)
  const [max, setMax] = useState(PAGE)
  const list = useRef<HTMLDivElement>(null)

  const critical = useMemo(() => {
    const m = new Map<string, { start_ms: number; end_ms: number }[]>()
    for (const c of trace.critical_path) m.set(c.span_id, [...(m.get(c.span_id) ?? []), c])
    return m
  }, [trace])
  const visible = useMemo(() => {
    const out: TraceSpan[] = []
    let hide = Infinity
    for (const s of trace.spans) { // depth-first order
      if (s.depth > hide) continue
      hide = Infinity
      if (closed.has(s.span_id)) hide = s.depth
      if (!criticalOnly || critical.has(s.span_id)) out.push(s)
    }
    return out
  }, [trace, closed, criticalOnly, critical])
  const total = Math.max(trace.duration_ms, 0.001)
  const span = trace.spans.find((s) => s.span_id === picked)
  const toggle = (id: string) => setClosed((c) => { const n = new Set(c); if (!n.delete(id)) n.add(id); return n })
  const move = (e: React.KeyboardEvent, s: TraceSpan) => {
    const rows = [...(list.current?.querySelectorAll<HTMLButtonElement>('.wf-row') ?? [])]
    const i = rows.indexOf(e.currentTarget as HTMLButtonElement)
    if (e.key === 'ArrowDown') rows[i + 1]?.focus()
    else if (e.key === 'ArrowUp') rows[i - 1]?.focus()
    else if (e.key === 'ArrowLeft' && s.children && !closed.has(s.span_id)) toggle(s.span_id)
    else if (e.key === 'ArrowRight' && closed.has(s.span_id)) toggle(s.span_id)
    else return
    e.preventDefault()
  }
  return (
    <div className="split" data-open={!!span}>
      <section className="panel" aria-label="Waterfall">
        <header>
          <div className="legend" style={{ paddingTop: 0 }}>
            {trace.services.map((s) => <Service key={s.service} name={s.service} link={false} />)}
            <span><i style={{ width: 16, height: 3, background: 'var(--ink)' }} />critical path</span>
          </div>
          <button className="btn" aria-pressed={criticalOnly} onClick={() => setCriticalOnly(!criticalOnly)}>{criticalOnly ? 'Show all spans' : 'Only the critical path'}</button>
        </header>
        <div className="wf" ref={list}>
          <div className="wf-head"><div>Span</div><div className="wf-axis">{ticks(total, 4).filter((t) => t <= total).map((t) => <span key={t} style={{ left: `${(100 * t) / total}%` }}>{dur(t)}</span>)}</div></div>
          {visible.slice(0, max).map((s) => {
            const left = (100 * s.offset_ms) / total, width = (100 * s.duration_ms) / total
            return (
              <button key={s.span_id} className="wf-row" aria-current={s.span_id === picked} onClick={() => setPicked(s.span_id === picked ? null : s.span_id)} onKeyDown={(e) => move(e, s)}
                aria-label={`${s.service} ${s.name}, ${dur(s.duration_ms)}, ${s.critical_ms > 0 ? `${dur(s.critical_ms)} on the critical path` : 'not on the critical path'}${s.error ? ', failed' : ''}`}>
                <div className="wf-name" style={{ paddingLeft: 14 + Math.min(s.depth, 14) * 13 }}>
                  {s.children > 0
                    ? <span role="presentation" style={{ display: 'flex', flex: 'none' }} onClick={(e) => { e.stopPropagation(); toggle(s.span_id) }}>{closed.has(s.span_id) ? <ChevronRight size={14} /> : <ChevronDown size={14} />}</span>
                    : <span style={{ width: 14, flex: 'none' }} />}
                  <i style={{ background: color(s.service) }} />
                  <span className="s">{s.service}</span>
                  <span>{s.db_statement ?? s.name}</span>
                  {s.error && <CircleAlert size={14} color="var(--crit)" style={{ flex: 'none' }} />}
                </div>
                <div className="wf-bar">
                  <div className="bar" style={{ left: `${left}%`, width: `${width}%`, background: color(s.service) }} />
                  {critical.get(s.span_id)?.map((c) => <div key={c.start_ms} className="cp" style={{ left: `${(100 * c.start_ms) / total}%`, width: `${(100 * (c.end_ms - c.start_ms)) / total}%` }} />)}
                  <div className="d" style={{ left: `${Math.min(left + width, 100)}%` }}>{dur(s.duration_ms)}</div>
                </div>
              </button>
            )
          })}
          {visible.length > max && <div className="body"><button className="btn" onClick={() => setMax(max + PAGE)}>Show {Math.min(PAGE, visible.length - max)} more of {visible.length} spans</button></div>}
        </div>
      </section>
      {span && (
        <aside className="panel" aria-label="Selected span">
          <header><h2 style={{ overflowWrap: 'anywhere' }}>{span.name}</h2><button className="btn quiet" aria-label="Close" onClick={() => setPicked(null)}><X size={16} /></button></header>
          <div className="body stack">
            <dl className="kv">
              <dt>Service</dt><dd><Service name={span.service} /></dd>
              <dt>Kind</dt><dd>{KINDS[span.kind] || 'unspecified'}</dd>
              <dt>Starts at</dt><dd>+{dur(span.offset_ms)}</dd>
              <dt>Duration</dt><dd>{dur(span.duration_ms)}</dd>
              <dt>Self time</dt><dd>{dur(span.self_ms)}</dd>
              <dt>Critical path</dt><dd>{dur(span.critical_ms)}</dd>
              {span.skew_ms ? <><dt>Clock correction</dt><dd>{dur(span.skew_ms)}</dd></> : null}
              {span.orphan && <><dt>Parent</dt><dd>never received</dd></>}
              {span.status_msg && <><dt>Status</dt><dd className="bad">{span.status_msg}</dd></>}
            </dl>
            {span.db_statement && <div className="stack" style={{ gap: 6 }}><h3>Query</h3><pre style={{ whiteSpace: 'pre-wrap' }}>{span.db_statement}</pre></div>}
            {span.events?.map((e, i) => (
              <div key={i} className="stack" style={{ gap: 6 }}>
                <h3>{e.name === 'exception' ? String(e.attrs?.['exception.type'] ?? 'Exception') : e.name}</h3>
                {e.name === 'exception' ? <><p>{String(e.attrs?.['exception.message'] ?? '')}</p>{e.attrs?.['exception.stacktrace'] ? <pre>{String(e.attrs['exception.stacktrace'])}</pre> : null}</> : e.attrs && <Attributes attrs={e.attrs} />}
              </div>
            ))}
            {logs.some((l) => l.span_id === span.span_id) && <div className="stack" style={{ gap: 6 }}><h3>Logs</h3><ul className="mono">{logs.filter((l) => l.span_id === span.span_id).map((l, i) => <li key={i}>{time(l.time_ns / 1e6)} {l.severity_text} {l.body}</li>)}</ul></div>}
            {span.attrs && Object.keys(span.attrs).length > 0 && <div className="stack" style={{ gap: 6 }}><h3>Attributes</h3><Attributes attrs={span.attrs} /></div>}
            {span.resource?.attrs && <details><summary>Resource</summary><div style={{ paddingTop: 8 }}><Attributes attrs={span.resource.attrs} /></div></details>}
          </div>
        </aside>
      )}
    </div>
  )
}
