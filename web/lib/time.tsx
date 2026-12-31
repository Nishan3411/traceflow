'use client'

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { type Window, fit, parse, write } from './span'

/**
 * One period for the whole dashboard. Live, it ends now and moves along. Otherwise it stands still, or a playback
 * moves it through the past. Every page and the strip under the header read it from here.
 */
export type Time = {
  range: string
  /** End in ms, or null while live. */
  to: number | null
  speed: number
  playing: boolean
  /** Parameters for the server. */
  q: { range: string; to?: number }
  window: () => Window
  setRange: (range: string) => void
  show: (from: number, to: number) => void
  goLive: () => void
  play: (speed?: number) => void
  pause: () => void
  setSpeed: (n: number) => void
}
export const SPEEDS = [1, 10, 60, 300]
const Ctx = createContext<Time | null>(null)
export const useTime = () => useContext(Ctx)!

const TICK = 1000

export function TimeProvider({ children }: { children: React.ReactNode }) {
  const [s, set] = useState({ range: '15m', to: null as number | null, speed: 60, playing: false })
  const at = useRef(s)
  at.current = s
  const ready = useRef(false)

  useEffect(() => {
    const p = new URLSearchParams(location.search)
    let kept: { range?: string; to?: number | null } = {}
    try { kept = JSON.parse(sessionStorage.getItem('traceflow.time') ?? '{}') } catch { /* nothing usable */ }
    const range = p.get('range') ?? kept.range ?? localStorage.getItem('traceflow.range') ?? '15m'
    const to = p.has('range') ? Number(p.get('to')) || null : (kept.to ?? null)
    set((x) => ({ ...x, range: parse(range) ? range : '15m', to: to && to < Date.now() ? to : null }))
    ready.current = true
  }, [])
  useEffect(() => {
    if (ready.current) try { sessionStorage.setItem('traceflow.time', JSON.stringify({ range: s.range, to: s.to })) } catch { /* private mode */ }
  }, [s.range, s.to])

  useEffect(() => {
    if (!s.playing) return
    const t = setInterval(() => set((x) => {
      if (x.to === null) return { ...x, playing: false }
      const to = x.to + TICK * x.speed
      return to >= Date.now() ? { ...x, to: null, playing: false } : { ...x, to }
    }), TICK)
    return () => clearInterval(t)
  }, [s.playing])

  const window = useCallback((): Window => { const to = at.current.to ?? Date.now(); return { from: to - parse(at.current.range)!, to } }, [])
  const value = useMemo<Time>(() => ({
    ...s,
    q: s.to === null ? { range: s.range } : { range: s.range, to: Math.round(s.to) },
    window,
    setRange: (range) => { localStorage.setItem('traceflow.range', range); set((x) => ({ ...x, range })) },
    show: (a, b) => { const w = fit(a, b, Date.now()); set((x) => ({ ...x, range: write(w.to - w.from), to: w.to, playing: false })) },
    goLive: () => set((x) => ({ ...x, to: null, playing: false })),
    // Playing from the present starts at the beginning of what is on screen.
    play: (speed) => set((x) => ({ ...x, speed: speed ?? x.speed, to: x.to ?? Date.now() - parse(x.range)!, playing: true })),
    pause: () => set((x) => ({ ...x, playing: false, to: x.to ?? Date.now() })),
    setSpeed: (speed) => set((x) => ({ ...x, speed })),
  }), [s, window])
  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}
