'use client'

import { useEffect, useRef, useState } from 'react'
import { useServiceColor } from '@/lib/colors'
import { paint } from '@/lib/solid/able'
import type { Trace } from '@/lib/types'
import { Space, spot, useSpace, useTheme } from './space'

/** The request as a small city. It follows the playback and shares the chosen span with the rows below. */
export function RequestSpace({ trace, at, picked, onPick }: { trace: Trace; at: number | null; picked: string | null; onPick: (id: string | null) => void }) {
  const color = useServiceColor(), theme = useTheme()
  const services = [...new Set(trace.spans.map((s) => s.service))]
  const of = useSpace(async (canvas, o) => (await import('@/lib/solid/request')).requestStage(canvas, trace, paint(['page', 'wait-fill', 'line-strong', 'ink', 'bad-fill', ...new Set(services.map(color))]), color, o), `${theme} ${trace.trace_id} ${trace.spans.length} ${services.map(color)}`)
  const from = useRef<{ x: number; y: number; far: boolean } | null>(null)
  const [turned, setTurned] = useState(false)
  useEffect(() => { of.space.current?.set({ at, picked }) }, [at, picked, of.depth])
  // Ctrl or Cmd and the wheel come closer. A plain wheel scrolls the page.
  useEffect(() => {
    const el = of.canvas.current
    const wheel = (e: WheelEvent) => { if (e.ctrlKey || e.metaKey) { e.preventDefault(); of.space.current?.zoom(Math.exp(-e.deltaY * 0.004)); setTurned(true) } }
    el?.addEventListener('wheel', wheel, { passive: false })
    return () => el?.removeEventListener('wheel', wheel)
  }, [of.id, of.canvas, of.space])
  if (of.depth === 'flat') return <p className="hint">This browser cannot draw in 3D. The rows below show the same request.</p>
  const back = () => { of.space.current?.reset(); setTurned(false) }
  return (
    <Space of={of} count={services.length + 12} className="request-space" label={`The request in 3D: a lane for each of ${services.length} services, a slab for every span as long as it took, and orange where the request waited. The rows below hold the same spans.`}
      onPointerDown={(e) => { if (e.button) return; from.current = { x: e.clientX, y: e.clientY, far: false }; e.currentTarget.setPointerCapture(e.pointerId) }}
      onPointerMove={(e) => {
        const f = from.current
        if (f) {
          if (!f.far && Math.hypot(e.clientX - f.x, e.clientY - f.y) < 5) return
          if (!f.far) { f.far = true; setTurned(true) }
          of.space.current?.turn(e.clientX - f.x, e.clientY - f.y)
          Object.assign(f, { x: e.clientX, y: e.clientY })
          return
        }
        const [x, y] = spot(e), id = of.space.current?.hit(x, y) ?? null
        of.space.current?.over(id)
        e.currentTarget.style.cursor = id ? 'pointer' : 'grab'
      }}
      onPointerUp={(e) => { const f = from.current; from.current = null; if (f && !f.far) { const [x, y] = spot(e), id = of.space.current?.hit(x, y) ?? null; onPick(id === picked ? null : id) } }}
      onPointerCancel={() => { from.current = null }} onPointerLeave={() => of.space.current?.over(null)} onDoubleClick={back}>
      {turned && <button className="btn space-back" onClick={back}>Turn back</button>}
      {trace.spans.length > 600 && <p className="hint space-note">The first 600 of {trace.spans.length} spans</p>}
    </Space>
  )
}
