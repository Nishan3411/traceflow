'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Space, spot, useSpace } from '@/components/space'
import { dur, glue, pct, signed } from '@/lib/format'
import type { Field } from '~/scene/field'
import { FROM, TO, incident, quantile } from '~/lib/incident'

const SPEED = 16, WINDOW = 20_000
const LOW = Math.log10(100), HIGH = Math.log10(12_000)
const LINES: [number, string][] = [[100, '100 ms'], [1000, '1 s'], [10_000, '10 s']]
const clock = (ms: number) => `${ms < 0 ? '−' : ''}${Math.floor(Math.abs(ms) / 60_000)}:${String(Math.floor(Math.abs(ms) / 1000) % 60).padStart(2, '0')}`

/** A recorded incident, played back from the first normal minute to the last. */
export function Replay() {
  const canvas = useRef<HTMLCanvasElement>(null), box = useRef<HTMLDivElement>(null)
  const [at, setAt] = useState(FROM)
  const [on, setOn] = useState(false)
  const touched = useRef(false)
  const dots = useMemo(() => [...incident.traces].sort((a, b) => a[0] - b[0]), [])
  const { fired_ms: fired, resolved_ms: over, root_cause: cause } = incident

  const solid = useSpace<Field>(async (canvas, o) => {
    const made = await (await import('~/scene/field')).field(canvas, dots.map(([t, ms]) => [t, ms]), FROM, TO, [{ at: 0, name: 'gets slow' }, { at: fired, name: 'alert' }, { at: over, name: 'resolved' }], o)
    made.at(latest.current)
    return made
  })
  const latest = useRef(at)
  latest.current = at
  const flat = solid.depth === 'flat'
  useEffect(() => solid.space.current?.at(at), [at, solid.depth])
  const paint = useCallback(() => {
    const cv = canvas.current, g = cv?.getContext('2d')
    if (!cv || !g) return
    const w = cv.clientWidth, h = cv.clientHeight, r = Math.min(devicePixelRatio, 2)
    if (cv.width !== Math.round(w * r) || cv.height !== Math.round(h * r)) { cv.width = Math.round(w * r); cv.height = Math.round(h * r) }
    g.setTransform(r, 0, 0, r, 0, 0)
    g.clearRect(0, 0, w, h)
    const x = (t: number) => ((t - FROM) / (TO - FROM)) * w, y = (v: number) => h - ((Math.log10(Math.max(v, 100)) - LOW) / (HIGH - LOW)) * h
    if (at > 0) { g.fillStyle = 'rgb(255 115 36 / 9%)'; g.fillRect(x(0), 0, x(Math.min(at, over)) - x(0), h) }
    g.fillStyle = '#2b2e36'
    for (const [v] of LINES) g.fillRect(0, Math.min(h - 1, y(v)), w, 1)
    for (const [t, v] of dots) {
      if (t > at) break
      const age = (at - t) / 1000, slow = v > 1000
      g.fillStyle = slow ? '#ff7324' : '#8b919d'
      g.globalAlpha = slow ? 0.95 : 0.7
      const s = age < 1.5 ? 3 + 5 * (1 - age / 1.5) : 3
      g.fillRect(x(t) - s / 2, y(v) - s / 2, s, s)
    }
    g.globalAlpha = 1
    g.fillStyle = '#f4f4f5'
    for (const t of [0, fired, over]) if (at >= t) g.fillRect(x(t), 0, 1, h)
    if (at < TO) g.fillRect(x(at), 0, 2, h)
  }, [at, dots, fired, over])
  useEffect(paint, [paint, flat])
  useEffect(() => { const size = new ResizeObserver(paint); if (canvas.current) size.observe(canvas.current); return () => size.disconnect() }, [paint, flat])

  useEffect(() => {
    if (!on) return
    let last = performance.now(), id = 0
    const step = (now: number) => {
      const d = Math.min(now - last, 60) * SPEED
      last = now
      setAt((v) => { if (v + d >= TO) { setOn(false); return TO } return v + d })
      id = requestAnimationFrame(step)
    }
    id = requestAnimationFrame(step)
    return () => cancelAnimationFrame(id)
  }, [on])
  // It starts by itself once, when it comes into view. Without motion, the whole incident is there from the start.
  useEffect(() => {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) { setAt(TO); return }
    const seen = new IntersectionObserver(([e]) => { if (e && e.intersectionRatio >= 0.45 && !touched.current) { touched.current = true; setOn(true) } if (e && e.intersectionRatio === 0) setOn(false) }, { threshold: [0, 0.45] })
    seen.observe(box.current!)
    return () => seen.disconnect()
  }, [])

  const recent = dots.filter((d) => d[0] <= at && d[0] > at - WINDOW).map((d) => d[1]).sort((a, b) => a - b), p95 = quantile(recent, 0.95)
  const state = at < 0 ? ['Normal', 'Checkouts take about 0.16 s.'] : at < fired ? ['Something is wrong', 'Checkouts take 5 to 10 s. Nobody has been told yet.'] : at < over ? ['The alert fires', `${dur(fired)} after the first slow checkout.`] : ['It is over', `Resolved ${dur(over)} after it began.`]
  const place = (t: number) => `${(100 * (t - FROM)) / (TO - FROM)}%`
  return (
    <section className="replay" id="incident" data-part="An incident" aria-labelledby="replay-title">
      <header>
        <h2 id="replay-title">Then watch it happen.</h2>
        <p className="lede">{dots.length.toLocaleString('en')} checkouts of the demo shop, recorded while its payment service was made slow and repaired again. One needle is one checkout. It stands at the moment it was finished, and it is as high as the time it took.</p>
      </header>
      <div className="replay-body" ref={box} data-flat={flat || undefined}>
        <div className="replay-now" data-hot={at >= 0 && at < over}>
          <h3>{state[0]}</h3>
          <p>{glue(state[1]!)}</p>
          <b className="num">{p95 ? dur(p95) : '-'}</b>
          <p className="hint">95 of 100 checkouts were faster, last {WINDOW / 1000} s</p>
        </div>
        {!flat && <Space of={solid} count={6} className="needles" label={`A field of ${dots.length} needles, one for each checkout. They are about 160 ms high, then 5 to 10 seconds for about a minute, then 160 ms again.`} onPointerMove={(e) => { if (e.pointerType !== 'mouse') return; const [px, py, w, h] = spot(e); solid.space.current?.pointer((px / w) * 2 - 1, 1 - (py / h) * 2) }} />}
        {flat && <div className="replay-plot">
          <canvas ref={canvas} role="img" aria-label={`Duration of every checkout over ${Math.round((TO - FROM) / 60_000)} minutes. They take about 160 ms, then 5 to 10 seconds for about a minute, then 160 ms again.`} />
          {LINES.map(([v, name]) => <span key={v} className="num" style={{ bottom: `${(100 * (Math.log10(v) - LOW)) / (HIGH - LOW)}%` }}>{name}</span>)}
          {([[0, 'gets slow'], [fired, 'alert'], [over, 'resolved']] as const).map(([t, name]) => at >= t && <em key={name} style={{ left: place(t) }} data-name={name}>{name}</em>)}
        </div>}
        <div className="replay-do">
          <button type="button" className="btn" onClick={() => { touched.current = true; if (at >= TO) setAt(FROM); setOn(!on) }}>{on ? 'Pause' : at >= TO ? 'Play again' : 'Play'}</button>
          <input type="range" aria-label="Moment of the incident" min={FROM} max={TO} step={1000} value={at} aria-valuetext={`${clock(at)} minutes since the first slow checkout. ${state[0]}.`} onChange={(e) => { touched.current = true; setOn(false); setAt(Number(e.target.value)) }} />
          <span className="num">{clock(at)}</span>
        </div>
        <div className="replay-why" data-on={at >= fired}>
          <h3>{at >= fired ? glue(`${dur(cause.delta_ms)} slower. Where did it go?`) : 'Where did the time go?'}</h3>
          <table>
            <thead><tr><th scope="col">Service</th><th scope="col" className="num">Before</th><th scope="col" className="num">Now</th><th scope="col" className="num">Change</th><th scope="col">Share</th></tr></thead>
            <tbody>{cause.services!.map((s, i) => <tr key={s.service}><th scope="row">{s.service}</th><td className="num">{at >= fired ? dur(s.baseline_ms) : ''}</td><td className="num">{at >= fired ? dur(s.current_ms) : ''}</td><td className="num">{at >= fired ? signed(s.delta_ms) : ''}</td><td><i style={{ width: at >= fired ? `max(2px, ${70 * Math.max(0, s.share)}%)` : 0, background: i ? 'var(--bar)' : undefined }} />{at >= fired && <span className="num">{pct(s.share, 1)}</span>}</td></tr>)}</tbody>
          </table>
          <p className="hint">{at >= fired ? glue(`The answer comes with the alert, from ${cause.current_traces} slow checkouts and ${cause.baseline_traces} normal ones. In payment, "authorize card" took the time. That shows where, not why.`) : 'The answer comes together with the alert.'}</p>
        </div>
      </div>
    </section>
  )
}
