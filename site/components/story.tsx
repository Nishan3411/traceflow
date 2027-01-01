'use client'

import { type ReactNode, useEffect, useRef, useState } from 'react'
import { PathStrip } from '@/components/path'
import { ServiceColors, assign } from '@/lib/colors'
import { dur, glue } from '@/lib/format'
import { waitingFor } from '@/lib/trace'
import type { Label, Scene } from '~/scene/scene'
import type { Recorded } from '~/scene/world'
import { BASE } from './repo'
import { webgl } from '@/lib/solid/able'

const LAST = 8
const LABELS = 34

export function Story({ slow, normal, fact }: { slow: Recorded; normal: Recorded; fact: Record<'session' | 'pick' | 'fraud' | 'card' | 'share' | 'reprice', string> }) {
  const root = useRef<HTMLDivElement>(null)
  const canvas = useRef<HTMLCanvasElement>(null)
  const names = useRef<HTMLDivElement>(null)
  const clock = useRef<HTMLDivElement>(null)
  const [mode, setMode] = useState<'wait' | 'live' | 'none'>('wait')
  const [here, setHere] = useState(0)

  const stages: { title: string; text: ReactNode }[] = [
    { title: 'Somebody presses Pay.', text: 'Five services work on it. One slab is one piece of work, and its length is the time it took.' },
    { title: 'The gateway checks the session.', text: <>{fact.session}. The <b className="hot">orange line</b> is what the request is waiting for, moment by moment.</> },
    { title: 'Orders asks inventory for stock.', text: `Both are at work now, but only inventory holds the request up. Picking a warehouse takes ${fact.pick}.` },
    { title: 'Payment charges the card.', text: `The fraud check is done in ${fact.fraud}. Then the bank has to authorise the card.` },
    { title: 'And everyone waits.', text: 'gateway and orders are still open, so all three look slow. Only one of them is.' },
    { title: 'Back, far too late.', text: `The reserved stock has expired in the meantime. Orders calculates the price again, for ${fact.reprice}, and reserves once more.` },
    { title: 'From the side, it is a waterfall.', text: `The same slabs, seen in the way you will read them every day. The orange parts never overlap, and they add up to ${dur(slow.duration_ms)}.` },
    { title: `${fact.share} of the wait was payment.`, text: `TraceFlow compares slow requests with normal ones in exactly this way. Before the fault, the same checkout took ${dur(normal.duration_ms)}.` },
  ]

  useEffect(() => {
    const box = root.current!, cv = canvas.current!, calm = matchMedia('(prefers-reduced-motion: reduce)').matches
    let gone = false, visible = true, scene: Scene | undefined
    const progress = () => { const r = box.getBoundingClientRect(); return Math.max(0, Math.min(1, -r.top / Math.max(1, r.height - innerHeight))) * LAST }
    const update = () => { const p = progress(); setHere(Math.round(p)); scene?.set(p) }
    const run = () => scene?.run(visible && !document.hidden)
    const byId = new Map(slow.spans.map((s) => [s.span_id, s]))
    const write = (labels: Label[], ms: number) => {
      const pool = names.current?.children, c = clock.current
      if (!pool || !c) return
      for (let i = 0; i < pool.length; i++) {
        const e = pool[i] as HTMLElement, l = labels[i]
        if (!l) { if (e.style.visibility !== 'hidden') e.style.visibility = 'hidden'; continue }
        if (e.textContent !== l.text) e.textContent = l.text
        e.className = `${l.tone} side${l.side}`
        e.style.visibility = 'visible'
        e.style.opacity = l.show.toFixed(2)
        e.style.transform = `translate(${l.x.toFixed(1)}px, ${l.y.toFixed(1)}px)`
      }
      c.dataset.on = String(ms >= 0)
      if (ms < 0) return
      const s = byId.get(waitingFor(slow, Math.min(ms, slow.duration_ms - 0.01)) ?? '')
      const [big, small, head] = [c.querySelector('b')!, c.querySelector('span')!, c.querySelector<HTMLElement>('.head-at')!]
      big.textContent = ms < 1000 ? `${ms.toFixed(1)} ms` : `${(ms / 1000).toFixed(3)} s`
      small.textContent = ms >= slow.duration_ms ? 'done' : s ? `${s.service}, ${s.db_statement ? 'database' : s.name}` : ''
      head.style.left = `${(100 * ms) / slow.duration_ms}%`
    }
    const start = async () => {
      try {
        if (!webgl()) throw new Error('no graphics card')
        const { createScene } = await import('~/scene/scene')
        if (gone) return
        const made = await createScene(cv, slow, normal, { still: calm, small: innerWidth < 760, dur, onReady: () => setMode('live'), onFrame: write })
        if (gone) return made.dispose()
        scene = made
        made.resize()
        made.set(progress(), true)
        run()
      } catch (e) {
        if (process.env.NODE_ENV !== 'production') console.warn(e)
        if (!gone) setMode('none')
      }
    }
    const idle = 'requestIdleCallback' in window ? requestIdleCallback(() => void start(), { timeout: 1200 }) : setTimeout(() => void start(), 200)
    const seen = new IntersectionObserver(([e]) => { visible = !!e?.isIntersecting; run() }, { rootMargin: '80px' })
    seen.observe(box)
    const size = new ResizeObserver(() => { scene?.resize(); update() })
    size.observe(cv)
    const move = (e: PointerEvent) => { if (e.pointerType === 'mouse') scene?.pointer((e.clientX / innerWidth) * 2 - 1, 1 - (e.clientY / innerHeight) * 2) }
    const lost = (e: Event) => { e.preventDefault(); setMode('none'); scene?.run(false) }
    addEventListener('scroll', update, { passive: true })
    addEventListener('pointermove', move, { passive: true })
    document.addEventListener('visibilitychange', run)
    cv.addEventListener('webglcontextlost', lost)
    update()
    return () => {
      gone = true
      if ('cancelIdleCallback' in window) cancelIdleCallback(idle as number)
      else clearTimeout(idle)
      seen.disconnect()
      size.disconnect()
      removeEventListener('scroll', update)
      removeEventListener('pointermove', move)
      document.removeEventListener('visibilitychange', run)
      cv.removeEventListener('webglcontextlost', lost)
      scene?.dispose()
    }
  }, [slow, normal])

  return (
    <div className="story" ref={root} id="ride" data-part="One request" data-story data-mode={mode} data-here={here}>
      <div className="stage">
        {mode === 'none' && <img className="poster" src={`${BASE}/poster.webp`} alt="A checkout as long dark slabs on a dark floor, one lane for each service. An orange line leaps from lane to lane and then runs to the horizon." />}
        <canvas ref={canvas} aria-hidden="true" />
        <i className="veil-site" />
        <div className="names-3d" ref={names} aria-hidden="true">{Array.from({ length: LABELS }, (_, i) => <span key={i} />)}</div>
        <div className="clock" ref={clock} data-on="false" aria-hidden="true">
          <p><b /><span /></p>
          <div><ServiceColors.Provider value={assign(slow.spans.map((s) => s.service))}><PathStrip trace={slow} height={10} /></ServiceColors.Provider><i className="head-at" /></div>
        </div>
      </div>
      <section className="chapter hero">
        <h1>Follow every request.</h1>
        <div>
          <p className="lede">TraceFlow receives the traces, metrics and logs of your services. When something gets slow, it says which one the time went to.</p>
          <p className="after"><a className="btn primary" href="#slow">Slow something down</a><a className="btn" href="#docs">Install it</a></p>
        </div>
        <p className="hero-what">{glue(`A real checkout from the demo shop, recorded during a fault. ${slow.spans.length} pieces of work, ${dur(slow.duration_ms)}. Scroll to ride along.`)}</p>
      </section>
      {stages.map((s, i) => <section className="chapter" key={s.title} data-off={(mode === 'live' && here !== i + 1) || undefined}><div><h2>{s.title}</h2><p>{typeof s.text === 'string' ? glue(s.text) : s.text}</p></div></section>)}
    </div>
  )
}
