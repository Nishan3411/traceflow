'use client'

import { type CSSProperties, useEffect, useRef } from 'react'
import { calm } from '@/lib/solid/able'
import { BASE } from './repo'

const ROWS = 18

/** The picture of the app, cut into rows. Each one starts a little later than the one above it, like the spans of a request. */
export function Slats({ alt }: { alt: string }) {
  const root = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const e = root.current!
    if (calm()) return
    let goal = 0, now = 0, frame = 0, last = 0
    const tick = (t: number) => {
      now += (goal - now) * (1 - Math.exp(-Math.min(0.05, (t - last) / 1000) * 9))
      last = t
      if (Math.abs(goal - now) < 0.001) now = goal
      e.style.setProperty('--p', now.toFixed(4))
      frame = now === goal ? 0 : requestAnimationFrame(tick)
    }
    const update = () => {
      const r = e.getBoundingClientRect()
      if (r.top > innerHeight * 1.2 || r.bottom < -innerHeight * 0.2) return
      const run = r.height - (e.firstElementChild as HTMLElement).offsetHeight
      // Without room to stand still, the rows arrive while the picture moves up the window.
      goal = Math.max(0, Math.min(1.05, run > 80 ? (innerHeight * 0.55 - r.top) / (innerHeight * 0.5 + run * 0.8) : (innerHeight - r.top) / (innerHeight * 0.75)))
      if (!frame && goal !== now) { last = performance.now(); frame = requestAnimationFrame(tick) }
    }
    addEventListener('scroll', update, { passive: true })
    addEventListener('resize', update)
    update()
    return () => { cancelAnimationFrame(frame); removeEventListener('scroll', update); removeEventListener('resize', update) }
  }, [])
  return (
    <div className="slats" ref={root}>
      <div className="slats-stage">
        <div className="slats-app" role="img" aria-label={alt}>
          {Array.from({ length: ROWS }, (_, i) => (
            <i key={i} style={{ top: `${(100 * i) / ROWS}%`, height: `calc(${100 / ROWS}% + 0.6px)`, '--from': (i / ROWS) * 0.72 } as CSSProperties}>
              <img src={`${BASE}/app.webp`} width={1600} height={1000} loading="lazy" alt="" style={{ top: `${-100 * i}%` }} />
            </i>
          ))}
        </div>
      </div>
    </div>
  )
}
