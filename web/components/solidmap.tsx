'use client'

import { useRouter } from 'next/navigation'
import { type ReactNode, useEffect, useMemo, useRef } from 'react'
import { query } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { dur, pct, rate } from '@/lib/format'
import { layered } from '@/lib/layout'
import { paint } from '@/lib/solid/able'
import type { Block, Link } from '@/lib/solid/map'
import { useStored } from '@/lib/store'
import type { MapEdge, MapNode } from '@/lib/types'
import { Space, spot, useSpace, useTheme } from './space'

/** The map as a model on a table. The names are real buttons that lie on the blocks, so it works by keyboard too. */
export function Solid({ nodes, edges, focus, setFocus, flat }: { nodes: MapNode[]; edges: MapEdge[]; focus: string | null; setFocus: (s: string | null) => void; flat: ReactNode }) {
  const color = useServiceColor(), theme = useTheme(), router = useRouter()
  const [{ motion }] = useStored('prefs')
  const buttons = useRef(new Map<string, HTMLButtonElement>())
  const [blocks, links] = useMemo<[Block[], Link[]]>(() => {
    const placed = new Map(layered(nodes.map((n) => n.service), edges.map((e) => [e.service, e.target])).map((p) => [p.id, p])), all = [...placed.values()]
    const most = Math.max(...nodes.map((n) => n.rate), 0.001), top = Math.max(...edges.map((e) => e.rate), 0.001)
    return [
      nodes.map((n) => { const p = placed.get(n.service)!; return { id: n.service, kind: n.kind, column: p.column, row: p.row, rows: all.filter((q) => q.column === p.column).length, load: n.rate / most, color: color(n.service), bad: n.error_rate >= 0.05 } }),
      edges.map((e) => ({ from: e.service, to: e.target, load: e.rate / top, ms: e.p50, bad: e.error_rate >= 0.05 })),
    ]
  }, [nodes, edges, color])
  const colors = () => paint(['page', 'line-strong', 'bad', 'bar-2', 'ink', 'wait-fill', ...new Set(blocks.map((b) => b.color))])
  const plain = (c: ReturnType<typeof paint>) => blocks.map((b) => ({ ...b, color: c[b.color]! }))
  const of = useSpace(async (canvas, o) => {
    const c = colors()
    return (await import('@/lib/solid/map')).mapStage(canvas, [plain(c), links, focus], c, {
      ...o, still: o.still || !motion,
      onPlaces: (list) => { for (const p of list) { const b = buttons.current.get(p.id); if (b) b.style.transform = `translate(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px) translate(-50%, -100%)` } },
    })
  }, `${theme} ${motion}`)
  const from = useRef<{ x: number; y: number; far: boolean } | null>(null)
  useEffect(() => { of.space.current?.set(plain(colors()), links, focus) }, [blocks, links, focus, of.depth])
  if (of.depth === 'flat') return flat
  const choose = (id: string) => setFocus(focus === id ? null : id), columns = Math.max(...blocks.map((b) => b.column)) + 1, rows = Math.max(...blocks.map((b) => b.rows))
  return (
    <div className="map scroll" tabIndex={0} role="region" aria-label="Map, scrolls sideways">
      <Space of={of} count={0} className="map-space" style={{ minWidth: columns * 172, aspectRatio: `${columns * 6.2 + 1} / ${rows * 3.5 + 2}` }} label="Which service calls which. The more requests, the higher the block."
        onPointerDown={(e) => { if (e.button || e.pointerType !== 'mouse') return; from.current = { x: e.clientX, y: e.clientY, far: false }; e.currentTarget.setPointerCapture(e.pointerId) }}
        onPointerMove={(e) => {
          const f = from.current
          if (f) {
            if (!f.far && Math.hypot(e.clientX - f.x, e.clientY - f.y) < 5) return
            f.far = true
            of.space.current?.turn(e.clientX - f.x, e.clientY - f.y)
            Object.assign(f, { x: e.clientX, y: e.clientY })
            return
          }
          const [x, y] = spot(e), id = of.space.current?.hit(x, y) ?? null
          of.space.current?.over(id)
          e.currentTarget.style.cursor = id ? 'pointer' : 'grab'
        }}
        onPointerUp={(e) => { const f = from.current; from.current = null; if (!f || f.far) return; const [x, y] = spot(e), id = of.space.current?.hit(x, y); if (id) choose(id) }}
        onPointerCancel={() => { from.current = null }} onPointerLeave={() => of.space.current?.over(null)}>
        <div className="map-names">
          {nodes.map((n) => (
            <button key={n.service} ref={(e) => { if (e) buttons.current.set(n.service, e); else buttons.current.delete(n.service) }} className="map-node" aria-pressed={focus === n.service} data-bad={n.error_rate >= 0.05 || undefined}
              onClick={() => choose(n.service)} onDoubleClick={() => n.kind === 'service' && router.push(`/services/${query({ name: n.service })}`)}
              onPointerEnter={() => of.space.current?.over(n.service)} onPointerLeave={() => of.space.current?.over(null)} onFocus={() => of.space.current?.over(n.service)} onBlur={() => of.space.current?.over(null)}>
              <b>{n.service}</b><span>{n.kind !== 'service' ? n.kind : n.count ? `${rate(n.rate)}  ${n.error_rate >= 0.05 ? `${pct(n.error_rate, 0)} failed` : `p95 ${dur(n.p95)}`}` : 'only sends requests'}</span>
            </button>
          ))}
        </div>
      </Space>
    </div>
  )
}
