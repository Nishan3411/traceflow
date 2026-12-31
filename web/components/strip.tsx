'use client'

import { Pause, Play, SkipBack, SkipForward } from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { useApi, query } from '@/lib/api'
import { num, pct, stamp, time, timeTicks } from '@/lib/format'
import { RANGES, type Window, fit, parse, scope, write } from '@/lib/span'
import { SPEEDS, useTime } from '@/lib/time'
import type { Alert, Red } from '@/lib/types'
import { useWidth } from './charts'

const H = 46

/** The period that every page shows, inside the traffic around it. Drag to choose another, or play it back. */
export function Strip() {
  const t = useTime()
  const [ref, w] = useWidth()
  // The frame moves in steps of a fortieth, so that the picture does not crawl and few requests are made.
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => { const x = setInterval(() => setNow(Date.now()), 5000); return () => clearInterval(x) }, [])
  const win: Window = { from: (t.to ?? now) - parse(t.range)!, to: t.to ?? now }
  const held = useRef<Window | null>(null)
  const frame = useMemo(() => {
    const f = scope(win, now), k = held.current
    const keep = k && t.to !== null && k.to - k.from === f.to - f.from && win.from >= k.from && win.to <= k.to
    return (held.current = keep ? k : f)
  }, [win.from, win.to, now, t.to]) // eslint-disable-line react-hooks/exhaustive-deps
  const len = frame.to - frame.from
  const r = useApi<{ services: Red[] }>(`services${query({ range: write(len), to: t.to === null ? '' : Math.round(frame.to) })}`)
  const alerts = useApi<{ alerts: Alert[] }>('alerts')
  const bars = useMemo(() => {
    const m = new Map<number, { n: number; bad: number }>()
    for (const s of r.data?.services ?? []) for (const p of s.spark ?? []) { const b = m.get(p.t) ?? { n: 0, bad: 0 }; b.n += p.count; b.bad += p.count * p.error_rate; m.set(p.t, b) }
    return [...m].sort((a, b) => a[0] - b[0])
  }, [r.data])
  const step = bars.length > 1 ? Math.min(...bars.slice(1).map((b, i) => b[0] - bars[i]![0])) : len / 120
  const top = Math.max(1, ...bars.map(([, b]) => b.n))
  const x = (ms: number) => ((ms - frame.from) / len) * w
  const at = (px: number) => frame.from + (Math.min(w, Math.max(0, px)) / w) * len

  const [draft, setDraft] = useState<Window | null>(null)
  const [hover, setHover] = useState<number | null>(null)
  const grab = useRef<{ how: 'new' | 'move' | 'from' | 'to'; x: number; w: Window } | null>(null)
  const px = (e: React.PointerEvent) => e.clientX - ref.current!.getBoundingClientRect().left
  const down = (how: 'new' | 'move' | 'from' | 'to') => (e: React.PointerEvent) => {
    if (e.button !== 0) return
    e.stopPropagation()
    grab.current = { how, x: px(e), w: win }
    ref.current!.setPointerCapture(e.pointerId)
  }
  const drag = (e: React.PointerEvent) => {
    const g = grab.current
    if (!g) return setHover(px(e))
    const d = ((px(e) - g.x) / w) * len
    if (Math.abs(px(e) - g.x) < 4 && !draft) return
    setDraft(g.how === 'new' ? fit(at(g.x), at(px(e)), now) : g.how === 'move' ? fit(g.w.from + d, g.w.to + d, now) : g.how === 'from' ? fit(g.w.from + d, g.w.to, now) : fit(g.w.from, g.w.to + d, now))
  }
  const up = (e: React.PointerEvent) => {
    const g = grab.current
    grab.current = null
    if (draft) t.show(draft.from, draft.to)
    else if (g?.how === 'new') { const half = (win.to - win.from) / 2, c = at(px(e)); const f = fit(c - half, c + half, now); if (now - f.to < 1000) t.goLive(); else t.show(f.from, f.to) }
    setDraft(null)
  }
  const shown = draft ?? win
  const shift = (k: number) => { const d = (win.to - win.from) * k; const f = fit(win.from + d, win.to + d, Date.now()); if (Date.now() - f.to < 1000) t.goLive(); else t.show(f.from, f.to) }
  const key = (e: React.KeyboardEvent) => {
    const k = { ArrowLeft: -0.1, ArrowRight: 0.1, PageDown: -1, PageUp: 1 }[e.key]
    if (e.key === 'End') t.goLive()
    else if (e.key === ' ') { if (t.playing) t.pause(); else t.play() }
    else if (k && e.shiftKey) t.show(win.from + (win.to - win.from) * k, win.to)
    else if (k) shift(k)
    else return
    e.preventDefault()
  }
  const words = `${stamp(shown.from)} to ${new Date(shown.from).toDateString() === new Date(shown.to).toDateString() ? time(shown.to) : stamp(shown.to)}`
  const hit = hover !== null && !grab.current ? bars.find(([b]) => at(hover) >= b && at(hover) < b + step) : undefined
  const episodes = (alerts.data?.alerts ?? []).filter((a) => a.state !== 'pending' && a.onset_ns / 1e6 < frame.to && (a.resolved_ns ? a.resolved_ns / 1e6 : now) > frame.from)
  const custom = !(RANGES as readonly string[]).includes(t.range)
  return (
    <section className="strip" aria-label="Period of time" data-live={t.to === null}>
      <div className="strip-do">
        <button className="btn live" aria-pressed={t.to === null} onClick={t.goLive}><i aria-hidden="true" />Live</button>
        <button className="btn quiet icon" aria-label="One period back" onClick={() => shift(-1)}><SkipBack size={17} /></button>
        <button className="btn icon" aria-label={t.playing ? 'Pause' : 'Play back'} onClick={() => (t.playing ? t.pause() : t.play())}>{t.playing ? <Pause size={17} /> : <Play size={17} />}</button>
        <button className="btn quiet icon" aria-label="One period forward" disabled={t.to === null} onClick={() => shift(1)}><SkipForward size={17} /></button>
        <select aria-label="Playback speed" value={t.speed} onChange={(e) => t.setSpeed(Number(e.target.value))}>{SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}</select>
        <select aria-label="Length of the period" value={t.range} onChange={(e) => t.setRange(e.target.value)}>{custom && <option value={t.range}>{t.range}</option>}{RANGES.map((x) => <option key={x} value={x}>{x}</option>)}</select>
      </div>
      <div className="strip-track" ref={ref} onPointerDown={down('new')} onPointerMove={drag} onPointerUp={up} onPointerCancel={() => { grab.current = null; setDraft(null) }} onPointerLeave={() => setHover(null)}>
        {w > 0 && (
          <>
            <svg width={w} height={H} aria-hidden="true">
              {bars.map(([b, v]) => { const h = Math.max(1, Math.sqrt(v.n / top) * 26), bad = v.bad > 0 ? Math.max(1.5, h * Math.sqrt(v.bad / v.n)) : 0, bw = Math.max(1, (step / len) * w - 1); return <g key={b}><rect className="n" x={x(b)} y={30 - h} width={bw} height={h} />{bad > 0 && <rect className="f" x={x(b)} y={30 - bad} width={bw} height={bad} />}</g> })}
              {episodes.map((a) => { const x1 = Math.max(0, x(a.onset_ns / 1e6)), x2 = Math.min(w, x(a.resolved_ns ? a.resolved_ns / 1e6 : now)); return <rect key={a.id} className="ep" x={x1} width={Math.max(3, x2 - x1)} y={1} height={3} /> })}
              {timeTicks(frame.from, frame.to, Math.max(2, Math.floor(w / 92))).map(({ t: m, label }) => x(m) > 22 && x(m) < w - 22 ? <text key={m} x={x(m)} y={H - 3} textAnchor="middle">{label}</text> : null)}
            </svg>
            <div className="strip-win" role="slider" tabIndex={0} aria-label="Shown period" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(((shown.to - frame.from) / len) * 100)} aria-valuetext={t.to === null && !draft ? `Live, the last ${t.range}` : words}
              style={{ left: x(shown.from), width: Math.max(4, x(shown.to) - x(shown.from)) }} onKeyDown={key} onPointerDown={down('move')}>
              <i onPointerDown={down('from')} /><i onPointerDown={down('to')} />
            </div>
            {hit && <div className="tip" style={{ top: 34, ...(hover! > w / 2 ? { right: w - hover! + 8 } : { left: hover! + 8 }) }}><div className="muted">{stamp(hit[0])}</div><b>{num(hit[1].n)}</b> requests{hit[1].bad >= 0.5 && <>, <b>{pct(hit[1].bad / hit[1].n)}</b> failed</>}</div>}
          </>
        )}
      </div>
      <p className="strip-at mono" aria-live="off">{t.to === null && !draft ? `last ${t.range}` : words}</p>
    </section>
  )
}
