'use client'

import { type CSSProperties, useId, useMemo, useState } from 'react'
import { assign } from '@/lib/colors'
import { criticalPath, retime, waiting } from '@/lib/critical'
import { dur, signed, ticks } from '@/lib/format'
import type { TraceSpan } from '@/lib/types'
import { normal } from '~/lib/data'

const SERVICES = ['gateway', 'orders', 'inventory', 'payment', 'notification']
const color = assign(SERVICES)
const OPS = normal.spans.filter((s) => s.kind === 'internal')
const START = OPS.find((s) => s.name === 'authorize card')!
/** How long a service had something open: the time that its own dashboard would show. */
const open = (spans: TraceSpan[]) => {
  const of = new Map(spans.map((s) => [s.span_id, s.service])), out = new Map<string, number>()
  for (const s of spans) if (of.get(s.parent_id) !== s.service) out.set(s.service, (out.get(s.service) ?? 0) + s.duration_ms)
  return out
}
const waits = (spans: TraceSpan[]) => { const of = new Map(spans.map((s) => [s.span_id, s.service])); return waiting(spans, (id) => of.get(id)!) }
const list = (names: string[]) => (names.length < 2 ? names[0] : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`)

export function Slowdown() {
  const id = useId()
  const [op, setOp] = useState(START)
  const [step, setStep] = useState(54)
  // The slider moves in equal ratios, so that small and large faults are both easy to set.
  const factor = 1.055 ** step
  const { spans, total, path, opened, waited } = useMemo(() => {
    const spans = retime(normal.spans, op.span_id, op.duration_ms * factor)
    const was = [open(normal.spans), waits(normal.spans)], now = [open(spans), waits(spans)]
    const change = (i: number) => SERVICES.map((s) => ({ s, d: (now[i]!.get(s) ?? 0) - (was[i]!.get(s) ?? 0) }))
    return { spans, total: spans[0]!.duration_ms, path: criticalPath(spans), opened: change(0), waited: change(1) }
  }, [op, factor])
  const extra = total - normal.duration_ms, some = extra > normal.duration_ms * 0.05
  const guilty = (rows: typeof opened) => SERVICES.filter((s) => some && rows.find((r) => r.s === s)!.d > extra * 0.05)
  const [a, b] = [guilty(opened), guilty(waited)]
  const x = (ms: number) => `${(100 * ms) / total}%`
  return (
    <section className="slow" id="slow" data-part="Slow something down" aria-labelledby="slow-title">
      <header>
        <h2 id="slow-title">Slow something down.</h2>
        <p className="lede">Here is the same checkout on a good day. Choose a piece of work, make it slower, and see whom the usual charts would blame.</p>
      </header>
      <div className="slow-set">
        <fieldset>
          <legend>What gets slower</legend>
          {OPS.map((s) => (
            <label key={s.span_id} style={{ '--c': color.get(s.service) } as CSSProperties}>
              <input type="radio" name={`${id}op`} checked={s === op} onChange={() => setOp(s)} />
              <b>{s.name}</b><span>{s.service}</span>
            </label>
          ))}
        </fieldset>
        <div className="slow-by">
          <label htmlFor={`${id}by`}>By how much</label>
          <input id={`${id}by`} type="range" min={0} max={84} value={step} aria-valuetext={`${factor.toFixed(1)} times, ${dur(op.duration_ms * factor)}`} onChange={(e) => setStep(Number(e.target.value))} />
          <p><b className="num">{factor < 9.95 ? factor.toFixed(1) : factor.toFixed(0)}×</b> <span>{dur(op.duration_ms)} becomes {dur(op.duration_ms * factor)}</span></p>
        </div>
      </div>
      <div className="falls" role="img" aria-label={`Waterfall of the checkout. It takes ${dur(total)}, of which ${op.name} takes ${dur(op.duration_ms * factor)}.`}>
        <div className="falls-axis">{ticks(total, 6).filter((t) => t < total * 0.93).map((t) => <span key={t} style={{ left: x(t) }}>{t === 0 ? '0' : t >= 1000 ? `${+(t / 1000).toFixed(2)} s` : `${+t.toFixed(1)} ms`}</span>)}</div>
        {spans.map((s) => (
          <div key={s.span_id} data-on={s.span_id === op.span_id || undefined}>
            <span style={{ paddingLeft: `${s.depth * 0.7}rem` }}><i style={{ background: color.get(s.service) }} />{s.db_statement ? s.op : s.name}</span>
            <span><i style={{ left: x(s.offset_ms), width: `max(2px, ${x(s.duration_ms)})` }} />{path.filter((p) => p.span_id === s.span_id).map((p) => <b key={p.start_ms} style={{ left: x(p.start_ms), width: `max(1px, ${x(p.end_ms - p.start_ms)})` }} />)}</span>
          </div>
        ))}
      </div>
      <div className="blame">
        <Blame title="Who looks slow" hint="By how long each service was busy, which is what its own chart shows" rows={opened} top={extra} names={a} />
        <Blame title="Who is slow" hint="By what the request was waiting for, which is what TraceFlow compares" rows={waited} top={extra} names={b} hot />
      </div>
      <p className="verdict-site" role="status">{!some ? 'Nothing stands out yet. Move the slider to the right.' : a.length > b.length ? <>{list(a)} all got about {dur(extra)} slower. <b>Only {list(b)} is the reason.</b></> : <><b>{list(b)} is the reason,</b> and here both ways of looking agree. Nobody had to wait for it from outside.</>}</p>
    </section>
  )
}

function Blame({ title, hint, rows, top, names, hot }: { title: string; hint: string; rows: { s: string; d: number }[]; top: number; names: string[]; hot?: boolean }) {
  return (
    <div data-hot={hot}>
      <h3>{title}</h3>
      <p className="hint">{hint}</p>
      <ul>{SERVICES.map((s) => { const d = rows.find((r) => r.s === s)!.d; return <li key={s} data-on={names.includes(s) || undefined}><span>{s}</span><i><b style={{ width: `${top > 0.5 ? Math.max(0, Math.min(100, (100 * d) / top)) : 0}%` }} /></i><span className="num">{Math.abs(d) < 0.05 ? '0 ms' : signed(d)}</span></li> })}</ul>
    </div>
  )
}
