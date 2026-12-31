'use client'

import { Box, ChevronDown, ChevronRight, CircleAlert, Maximize2, Minus, Pause, Play, Plus, X } from 'lucide-react'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useServiceColor } from '@/lib/colors'
import { retime } from '@/lib/critical'
import { axis, dur, pct, ticks } from '@/lib/format'
import { useStored } from '@/lib/store'
import { matches, waitingFor } from '@/lib/trace'
import type { LogRow, Trace, TraceSpan } from '@/lib/types'
import { useWidth } from './charts'
import { RequestSpace } from './requestspace'
import { Attributes, CopyButton, Resizer, Service } from './ui'

const PAGE = 400
const PACE: [number, string][] = [[1, 'as it was'], [0.1, '10 times slower'], [0.01, '100 times slower'], [0.001, '1000 times slower']]
type View = [number, number]

export function Waterfall({ trace, logs, picked, onPick }: { trace: Trace; logs: LogRow[]; picked: string | null; onPick: (id: string | null) => void }) {
  const color = useServiceColor()
  const total = Math.max(trace.duration_ms, 0.001)
  const [closed, setClosed] = useState<Set<string>>(new Set())
  const [only, setOnly] = useState(false)
  const [text, setText] = useState('')
  const [max, setMax] = useState(PAGE)
  const [view, setView] = useState<View>([0, total])
  const [names, setNames] = useStored('nameWidth')
  const [dock, setDock] = useStored('dock')
  const [solid, setSolid] = useStored('solid')
  const list = useRef<HTMLDivElement>(null)

  const critical = useMemo(() => {
    const m = new Map<string, { start_ms: number; end_ms: number }[]>()
    for (const c of trace.critical_path) m.set(c.span_id, [...(m.get(c.span_id) ?? []), c])
    return m
  }, [trace])
  const found = useMemo(() => (text.trim() ? new Set(trace.spans.filter((s) => matches(s, text)).map((s) => s.span_id)) : null), [trace, text])
  const rows = useMemo(() => {
    const out: TraceSpan[] = []
    let hide = Infinity
    for (const s of trace.spans) { // depth-first order
      if (s.depth > hide && !found) continue
      hide = closed.has(s.span_id) ? s.depth : Infinity
      if ((!only || critical.has(s.span_id)) && (!found || found.has(s.span_id))) out.push(s)
    }
    return out
  }, [trace, closed, only, critical, found])
  const pins = useMemo(() => { const m = new Map<string, number[]>(); for (const l of logs) m.set(l.span_id, [...(m.get(l.span_id) ?? []), l.time_ns / 1e6 - trace.start]); return m }, [logs, trace])
  const span = trace.spans.find((s) => s.span_id === picked)

  const zoom = useCallback((k: number, at?: number) => setView(([a, b]) => {
    const len = Math.min(total, Math.max(total / 5000, (b - a) * k)), c = at ?? (a + b) / 2, left = c - ((c - a) / (b - a)) * len
    const from = Math.min(total - len, Math.max(0, left))
    return [from, from + len]
  }), [total])
  const pan = useCallback((d: number) => setView(([a, b]) => { const x = Math.min(total - b, Math.max(-a, d)); return [a + x, b + x] }), [total])
  // Zoom with Ctrl or Cmd and the wheel, as on a map. A plain wheel scrolls the page.
  useEffect(() => {
    const el = list.current!
    const wheel = (e: WheelEvent) => {
      const bar = el.querySelector('.wf-axis')!.getBoundingClientRect()
      if (e.ctrlKey || e.metaKey) { e.preventDefault(); const f = (e.clientX - bar.left) / bar.width; setView((v) => { zoom(Math.exp(e.deltaY * 0.004), v[0] + f * (v[1] - v[0])); return v }) }
      else if (Math.abs(e.deltaX) > Math.abs(e.deltaY) || e.shiftKey) { e.preventDefault(); setView((v) => { pan(((e.deltaX || e.deltaY) / bar.width) * (v[1] - v[0])); return v }) }
    }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [zoom, pan])

  // The ride: a clock that runs from the first to the last moment of the request.
  const [pace, setPace] = useState(() => PACE.reduce((a, b) => (Math.abs(Math.log(total / b[0] / 9000)) < Math.abs(Math.log(total / a[0] / 9000)) ? b : a))[0])
  const [at, setAt] = useState<number | null>(null)
  const [on, setOn] = useState(false)
  useEffect(() => {
    if (!on) return
    let last = performance.now(), id = 0
    const step = (now: number) => {
      const d = (now - last) * pace
      last = now
      setAt((x) => { const t = (x ?? 0) + d; if (t >= total) { setOn(false); return total } return t })
      id = requestAnimationFrame(step)
    }
    id = requestAnimationFrame(step)
    return () => cancelAnimationFrame(id)
  }, [on, pace, total])
  const ride = () => { if (on) return setOn(false); setView([0, total]); setAt((x) => (x === null || x >= total ? 0 : x)); setOn(true) }
  const waits = at === null ? undefined : waitingFor(trace, at)
  const now = trace.spans.find((s) => s.span_id === waits)

  const toggle = (id: string) => setClosed((c) => { const n = new Set(c); if (!n.delete(id)) n.add(id); return n })
  const key = (e: React.KeyboardEvent, s: TraceSpan) => {
    const all = [...(list.current?.querySelectorAll<HTMLButtonElement>('.wf-row') ?? [])], i = all.indexOf(e.currentTarget as HTMLButtonElement)
    if (e.key === 'ArrowDown') all[i + 1]?.focus()
    else if (e.key === 'ArrowUp') all[i - 1]?.focus()
    else if (e.key === 'ArrowLeft' && s.children && !closed.has(s.span_id)) toggle(s.span_id)
    else if (e.key === 'ArrowRight' && closed.has(s.span_id)) toggle(s.span_id)
    else if (e.key === '+' || e.key === '=') zoom(0.5, s.offset_ms + s.duration_ms / 2)
    else if (e.key === '-') zoom(2)
    else if (e.key === '0') setView([0, total])
    else return
    e.preventDefault()
  }
  const len = view[1] - view[0]
  const x = (ms: number) => ((ms - view[0]) / len) * 100
  const whole = len > total * 0.999
  const style = { '--names': `${names}px`, '--dock': `${dock}px` } as React.CSSProperties
  return (
    <div className="wf-split" data-open={!!span} style={style}>
      <section className="wf-main" aria-label="Waterfall">
        <div className="row wf-tools">
          <input type="search" aria-label="Find spans" placeholder="Name, service or http.route=/orders" value={text} onChange={(e) => setText(e.target.value)} />
          {found && <span className="hint" role="status">{found.size} of {trace.spans.length}</span>}
          <button className="btn" aria-pressed={only} onClick={() => setOnly(!only)}><i className="wait-key" aria-hidden="true" />Only what it waited for</button>
          <span className="wf-gap" />
          <button className="btn icon" aria-label="3D" title={solid ? 'Hide the 3D view' : 'Show in 3D'} aria-pressed={solid} onClick={() => setSolid(!solid)}><Box size={17} /></button>
          <button className="btn icon" aria-label={on ? 'Pause the request' : 'Play the request'} title={on ? 'Pause' : 'Play this request'} onClick={ride}>{on ? <Pause size={17} /> : <Play size={17} />}</button>
          <select aria-label="Pace of the playback" value={pace} onChange={(e) => setPace(Number(e.target.value))}>{PACE.map(([v, n]) => <option key={v} value={v}>{n}</option>)}</select>
          <button className="btn quiet icon" aria-label="Zoom in" onClick={() => zoom(0.5)}><Plus size={17} /></button>
          <button className="btn quiet icon" aria-label="Zoom out" disabled={whole} onClick={() => zoom(2)}><Minus size={17} /></button>
          <button className="btn quiet icon" aria-label="Show the whole request" disabled={whole} onClick={() => setView([0, total])}><Maximize2 size={16} /></button>
        </div>
        {solid && <RequestSpace trace={trace} at={at} picked={picked} onPick={onPick} />}
        <Minimap trace={trace} view={view} setView={setView} at={at} logs={[...pins.values()].flat()} />
        {at !== null && (
          <p className="wf-now"><b className="num">{dur(at)}</b>{at >= total ? 'The request is done.' : now ? <>waiting for <Service name={now.service} link={false} /> {now.db_statement ?? now.name}</> : 'between two spans'}<button className="btn quiet tiny" onClick={() => { setOn(false); setAt(null) }}>End playback</button></p>
        )}
        <div className="wf" ref={list} data-riding={at !== null}>
          <div className="wf-head">
            <div>Span</div>
            <div className="wf-axis">{ticks(len, 5).map((t) => t + Math.ceil(view[0] / (ticks(len, 5)[1] || 1)) * (ticks(len, 5)[1] || 1)).filter((t) => t <= view[1] * 1.0001).map((t) => <span key={t} style={{ left: `${x(t)}%` }}>{axis(dur(t))}</span>)}</div>
            <Resizer label="Width of the names" value={names} min={160} max={620} onChange={setNames} />
          </div>
          {rows.slice(0, max).map((s) => {
            const l = x(s.offset_ms), w = (s.duration_ms / len) * 100, r = l + w
            const name = s.db_statement ?? s.name
            return (
              <button key={s.span_id} id={`span-${s.span_id}`} className="wf-row" aria-current={s.span_id === picked} data-now={s.span_id === waits || undefined} data-later={(at !== null && s.offset_ms > at) || undefined}
                onClick={() => onPick(s.span_id === picked ? null : s.span_id)} onKeyDown={(e) => key(e, s)} onDoubleClick={() => { const m = s.duration_ms * 0.05; setView([Math.max(0, s.offset_ms - m), Math.min(total, s.offset_ms + s.duration_ms + m)]) }}
                aria-label={`${s.service} ${name}, ${dur(s.duration_ms)}, ${s.critical_ms > 0 ? `the request waited ${dur(s.critical_ms)} for it` : 'nothing waited for it'}${s.error ? ', failed' : ''}${closed.has(s.span_id) ? ', collapsed' : ''}`}>
                <span className="wf-name" style={{ paddingLeft: found ? 6 : 6 + Math.min(s.depth, 14) * 12 }}>
                  {s.children > 0 && !found ? <span className="wf-fold" onClick={(e) => { e.stopPropagation(); toggle(s.span_id) }}>{closed.has(s.span_id) ? <ChevronRight size={15} /> : <ChevronDown size={15} />}</span> : <span className="wf-fold" />}
                  <i style={{ background: color(s.service) }} /><span className="wf-svc">{s.service}</span><span className="wf-op">{name}</span>
                  {s.error && <CircleAlert size={15} className="bad" aria-hidden="true" />}
                </span>
                <span className="wf-bar">
                  <span className="bar" data-bad={s.error || undefined} style={{ left: `${l}%`, width: `${w}%`, borderLeftColor: color(s.service) }} />
                  {critical.get(s.span_id)?.map((c) => <span key={c.start_ms} className="cp" style={{ left: `${x(c.start_ms)}%`, width: `${((c.end_ms - c.start_ms) / len) * 100}%` }} />)}
                  {pins.get(s.span_id)?.map((p, i) => <span key={i} className="pin" style={{ left: `${x(p)}%` }} />)}
                  {r > 0 && l < 100 && <span className="d" data-in={(r > 82 && l <= 14) || undefined} style={r > 82 ? { right: `${Math.max(0, 100 - (l > 14 ? l : r))}%`, } : { left: `${r}%` }}>{dur(s.duration_ms)}</span>}
                </span>
              </button>
            )
          })}
          {at !== null && <div className="wf-line"><i style={{ left: `${x(at)}%` }} /></div>}
          {!rows.length && <p className="hint" style={{ padding: 16 }}>No span matches.</p>}
          {rows.length > max && <button className="btn" style={{ margin: 12 }} onClick={() => setMax(max + PAGE)}>Show {Math.min(PAGE, rows.length - max)} more of {rows.length} spans</button>}
        </div>
      </section>
      {span && <Resizer label="Width of the details" value={dock} min={300} max={680} reverse onChange={setDock} />}
      {span && <Details key={span.span_id} span={span} trace={trace} logs={logs.filter((l) => l.span_id === span.span_id)} close={() => { onPick(null); document.getElementById(`span-${span.span_id}`)?.focus() }} />}
    </div>
  )
}

/** The whole request in small. Drag to choose what the rows below show. */
function Minimap({ trace, view, setView, at, logs }: { trace: Trace; view: View; setView: (v: View) => void; at: number | null; logs: number[] }) {
  const color = useServiceColor()
  const [ref, w] = useWidth()
  const total = Math.max(trace.duration_ms, 0.001)
  const spans = trace.spans.slice(0, 600)
  const h = 54, rows = Math.min(spans.length, 24), rh = (h - 8) / Math.max(rows, 6)
  const x = (ms: number) => (ms / total) * w
  const from = useRef<{ x: number; v: View; move: boolean } | null>(null)
  const px = (e: React.PointerEvent) => Math.min(w, Math.max(0, e.clientX - ref.current!.getBoundingClientRect().left))
  const order = new Map(spans.map((s, i) => [s.span_id, i % 24]))
  const zoomed = view[1] - view[0] < total * 0.999
  return (
    <div ref={ref} className="minimap" title="Drag to zoom" onPointerDown={(e) => { if (e.button) return; const p = px(e); from.current = { x: p, v: view, move: zoomed && p > x(view[0]) && p < x(view[1]) }; e.currentTarget.setPointerCapture(e.pointerId) }}
      onPointerMove={(e) => {
        const f = from.current
        if (!f || Math.abs(px(e) - f.x) < 4) return
        const d = ((px(e) - f.x) / w) * total
        if (f.move) { const k = Math.min(total - f.v[1], Math.max(-f.v[0], d)); setView([f.v[0] + k, f.v[1] + k]) }
        else { const a = (Math.min(f.x, px(e)) / w) * total; setView([a, Math.max(a + total / 5000, (Math.max(f.x, px(e)) / w) * total)]) }
      }}
      onPointerUp={() => { from.current = null }} onDoubleClick={() => setView([0, total])}>
      {w > 0 && (
        <svg width={w} height={h} aria-hidden="true">
          {spans.map((s, i) => <rect key={s.span_id} x={x(s.offset_ms)} y={4 + (i % 24) * rh} width={Math.max(1, x(s.duration_ms))} height={Math.max(1, rh - 0.6)} fill={color(s.service)} opacity={0.38} />)}
          {trace.critical_path.map((c) => order.has(c.span_id) && <rect key={c.span_id + c.start_ms} x={x(c.start_ms)} y={4 + order.get(c.span_id)! * rh} width={Math.max(1, x(c.end_ms - c.start_ms))} height={Math.max(1, rh - 0.6)} fill="var(--wait-fill)" />)}
          {logs.map((l, i) => <path key={i} d={`M${x(l) - 3},${h}l3,-5l3,5z`} fill="var(--ink)" />)}
          {zoomed && <g className="veil"><rect x={0} y={0} width={x(view[0])} height={h} /><rect x={x(view[1])} y={0} width={Math.max(0, w - x(view[1]))} height={h} /><path d={`M${x(view[0])},0V${h}M${x(view[1])},0V${h}`} stroke="var(--ink)" strokeWidth={1.5} /></g>}
          {at !== null && <path d={`M${x(at)},0V${h}`} stroke="var(--ink)" strokeWidth={2} />}
        </svg>
      )}
    </div>
  )
}

function Details({ span: s, trace, logs, close }: { span: TraceSpan; trace: Trace; logs: LogRow[]; close: () => void }) {
  const events = s.events ?? []
  const attrs = Object.keys(s.attrs ?? {}).length
  const [tab, setTab] = useState(s.error && events.length ? 'events' : 'span')
  const tabs = ([['span', 'Span', 1], ['attrs', 'Attributes', attrs], ['logs', 'Logs', logs.length], ['events', 'Events', events.length]] as const).filter(([, , n]) => n > 0)
  return (
    <aside className="dock" aria-label="Selected span">
      <header><div><Service name={s.service} /><h2>{s.name}</h2></div><button className="btn quiet icon" aria-label="Close details" onClick={close}><X size={18} /></button></header>
      <div className="tabs" role="tablist" aria-label="About this span">{tabs.map(([k, n, c]) => <button key={k} role="tab" aria-selected={k === tab} onClick={() => setTab(k)}>{n}{k !== 'span' && <span>{c}</span>}</button>)}</div>
      <div className="dock-in" role="tabpanel" aria-label={tab} tabIndex={0}>
        {tab === 'span' && <>
          <dl className="kv">
            {([['Waited for it', <b key="w" className="wait num">{dur(s.critical_ms)}</b>], ['Share of the request', pct(s.critical_ms / Math.max(trace.duration_ms, 0.001))], ['Duration', dur(s.duration_ms)], ['Own time', dur(s.self_ms)], ['Starts at', `+${dur(s.offset_ms)}`], ['Kind', s.kind], ['Host', s.host],
              ['Clock corrected by', s.skew_ms ? dur(s.skew_ms) : null], ['Parent', s.orphan ? 'never received' : null], ['Status', s.status_msg ? <span key="s" className="bad">{s.status_msg}</span> : null]] as [string, React.ReactNode][]).filter(([, v]) => v).map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}
          </dl>
          {s.children === 0 && s.critical_ms > 0 && <WhatIf span={s} trace={trace} />}
          {s.db_statement && <div><div className="row between"><h3>Query</h3><CopyButton text={s.db_statement} /></div><pre className="wrap">{s.db_statement}</pre></div>}
          {s.resource?.attrs && <details><summary>Process that sent it</summary><Attributes attrs={s.resource.attrs} /></details>}
        </>}
        {tab === 'attrs' && <Attributes attrs={s.attrs!} />}
        {tab === 'logs' && <ul className="mini-logs">{logs.map((l, i) => <li key={i} data-level={l.severity >= 17 ? 'bad' : l.severity >= 13 ? 'warn' : undefined}><span>+{dur(l.time_ns / 1e6 - trace.start)} {l.severity_text}</span>{l.body}</li>)}</ul>}
        {tab === 'events' && events.map((e, i) => (
          <div key={i}>
            <h3>{e.name === 'exception' ? String(e.attrs?.['exception.type'] ?? 'Exception') : e.name} <span className="muted num">+{dur(e.time_ns / 1e6 - trace.start)}</span></h3>
            {e.name === 'exception' ? <><p>{String(e.attrs?.['exception.message'] ?? '')}</p>{e.attrs?.['exception.stacktrace'] ? <pre tabIndex={0} aria-label="Stack trace">{String(e.attrs['exception.stacktrace'])}</pre> : null}</> : e.attrs && <Attributes attrs={e.attrs} />}
          </div>
        ))}
      </div>
    </aside>
  )
}

/** The critical path makes this answerable: only waiting time that goes away makes the request shorter. */
function WhatIf({ span, trace }: { span: TraceSpan; trace: Trace }) {
  const [share, setShare] = useState(100)
  const length = useMemo(() => retime(trace.spans, span.span_id, (span.duration_ms * share) / 100)[0]!.duration_ms, [span, trace, share])
  return (
    <div className="whatif">
      <h3>If it had taken <span className="num">{dur((span.duration_ms * share) / 100)}</span></h3>
      <input type="range" min={0} max={200} step={5} value={share} aria-label="Duration of this span" aria-valuetext={dur((span.duration_ms * share) / 100)} onChange={(e) => setShare(Number(e.target.value))} />
      <p>The request would have taken <b className="num">{dur(length)}</b> in place of {dur(trace.root_duration_ms)}.</p>
      <p className="hint">Calculated from this trace, with everything else as it was.</p>
    </div>
  )
}
