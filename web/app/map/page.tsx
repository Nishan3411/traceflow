'use client'

import { Database, Globe } from 'lucide-react'
import { useRouter } from 'next/navigation'
import { useMemo, useState } from 'react'
import { Setup } from '@/components/setup'
import { ErrorRate, Load, Panel, Service, Table } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { dur, pct, rate } from '@/lib/format'
import { layered } from '@/lib/layout'
import type { Red } from '@/lib/types'

type Node = Red & { kind: 'service' | 'database' | 'external' }
type Edge = Red & { target: string; protocol: string }

const W = 172, H = 58, GX = 88, GY = 26

export default function Page() {
  const { range } = useLive()
  const r = useApi<{ nodes: Node[]; edges: Edge[] }>(`map?range=${range}`)
  const [focus, setFocus] = useState<string | null>(null)
  return (
    <div className="stack">
      <h1>Service map</h1>
      <Load of={r} height={420}>
        {(d) => {
          if (!d.nodes.length) return <div className="panel"><Setup /></div>
          const edges = focus ? d.edges.filter((e) => e.service === focus || e.target === focus) : d.edges
          return (
            <div className="stack">
              <Panel title="Who calls whom" hint="Derived from spans. Thicker lines carry more requests, red lines fail at least 5% of them. Select a box to see only its calls."><Graph nodes={d.nodes} edges={d.edges} focus={focus} setFocus={setFocus} /></Panel>
              <Panel title={focus ? `Calls of ${focus}` : 'Calls'} actions={focus && <button className="btn" onClick={() => setFocus(null)}>Show all</button>} flush>
                <Table caption="Calls between services" rows={edges} id={(e) => `${e.service} ${e.target} ${e.protocol}`} initial="rate" columns={[
                  { key: 'a', label: 'From', sort: (e) => e.service, cell: (e) => <Service name={e.service} /> },
                  { key: 'b', label: 'To', sort: (e) => e.target, cell: (e) => d.nodes.find((n) => n.service === e.target)?.kind === 'service' ? <Service name={e.target} /> : e.target },
                  { key: 'k', label: 'Kind', cell: (e) => <span className="tag">{e.protocol}</span> },
                  { key: 'rate', label: 'Calls', num: true, sort: (e) => e.rate, cell: (e) => rate(e.rate) },
                  { key: 'err', label: 'Failed', num: true, sort: (e) => e.error_rate, cell: (e) => <ErrorRate value={e.error_rate} /> },
                  { key: 'p50', label: 'p50', num: true, sort: (e) => e.p50, cell: (e) => dur(e.p50) },
                  { key: 'p95', label: 'p95', num: true, sort: (e) => e.p95, cell: (e) => dur(e.p95) },
                ]} />
              </Panel>
            </div>
          )
        }}
      </Load>
    </div>
  )
}

function Graph({ nodes, edges, focus, setFocus }: { nodes: Node[]; edges: Edge[]; focus: string | null; setFocus: (s: string | null) => void }) {
  const color = useServiceColor()
  const router = useRouter()
  const placed = useMemo(() => layered(nodes.map((n) => n.service), edges.map((e) => [e.service, e.target])), [nodes, edges])
  const cols = Math.max(...placed.map((p) => p.column)) + 1
  const heights = Array.from({ length: cols }, (_, c) => placed.filter((p) => p.column === c).length)
  const rows = Math.max(...heights)
  const w = cols * (W + GX) - GX + 8, h = rows * (H + GY) - GY + 8
  const pos = new Map(placed.map((p) => [p.id, { x: 4 + p.column * (W + GX), y: 4 + p.row * (H + GY) + ((rows - heights[p.column]!) * (H + GY)) / 2 }]))
  const top = Math.max(...edges.map((e) => e.rate), 0.001)
  return (
    <div className="scroll map">
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="group" aria-label="Service dependency graph" style={{ display: 'block', margin: '6px auto' }}>
        <defs>
          {['line', 'bad'].map((k) => <marker key={k} id={`arrow-${k}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="8" markerHeight="8" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L8 4L0 8z" fill={k === 'bad' ? 'var(--crit)' : 'var(--ink2)'} /></marker>)}
        </defs>
        {edges.map((e) => {
          const a = pos.get(e.service)!, b = pos.get(e.target)!
          const bad = e.error_rate >= 0.05
          const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x - 2, y2 = b.y + H / 2
          const back = b.x <= a.x
          const mid = Math.max(40, (x2 - x1) / 2)
          // A line that skips a column turns in the first or the last gap,
          // whichever keeps it clear of the boxes between.
          const blocked = (y: number) => placed.some((q) => { const b2 = pos.get(q.id)!; return b2.x > a.x && b2.x < b.x && y > b2.y - 8 && y < b2.y + H + 8 })
          const skips = !back && b.x - a.x > W + GX
          const bend = GX * 0.6
          const forward = !skips ? `M${x1},${y1}C${x1 + mid},${y1} ${x2 - mid},${y2} ${x2},${y2}` : blocked(y2) && !blocked(y1) ? `M${x1},${y1}H${x2 - GX}C${x2 - GX + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}` : `M${x1},${y1}C${x1 + bend},${y1} ${x1 + GX - bend},${y2} ${x1 + GX},${y2}H${x2}`
          const d = e.service === e.target ? `M${a.x + W - 30},${a.y}c0,-22 26,-22 26,0` : back ? `M${a.x + W / 2},${a.y + H}C${a.x + W / 2},${a.y + H + 40} ${b.x + W / 2},${b.y + H + 40} ${b.x + W / 2},${b.y + H + 2}` : forward
          return <path key={`${e.service} ${e.target} ${e.protocol}`} d={d} fill="none" stroke={bad ? 'var(--crit)' : 'var(--ink2)'} strokeWidth={1.2 + 3 * Math.sqrt(e.rate / top)} opacity={focus && focus !== e.service && focus !== e.target ? 0.12 : 0.75} markerEnd={`url(#arrow-${bad ? 'bad' : 'line'})`}><title>{`${e.service} to ${e.target}: ${rate(e.rate)}, p95 ${dur(e.p95)}, ${pct(e.error_rate)} failed`}</title></path>
        })}
        {nodes.map((n) => {
          const p = pos.get(n.service)!
          const name = n.service.length > 19 ? `${n.service.slice(0, 18)}…` : n.service
          const choose = () => setFocus(focus === n.service ? null : n.service)
          return (
            <g key={n.service} className="map-node" transform={`translate(${p.x},${p.y})`} role="button" tabIndex={0} aria-pressed={focus === n.service}
              aria-label={`${n.service}${n.kind === 'service' && n.count ? `, ${rate(n.rate)}, p95 ${dur(n.p95)}, ${pct(n.error_rate)} failed` : `, ${n.kind}`}`}
              onClick={choose} onDoubleClick={() => n.kind === 'service' && router.push(`/services/${query({ name: n.service })}`)}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); choose() } }}>
              <rect className="box" width={W} height={H} rx={n.kind === 'service' ? 5 : 16} />
              {n.kind === 'service' ? <rect x={0.5} y={0.5} width={5} height={H - 1} rx={2} fill={color(n.service)} /> : n.kind === 'database' ? <Database x={13} y={11} size={15} strokeWidth={1.7} /> : <Globe x={13} y={11} size={15} strokeWidth={1.7} />}
              <text x={n.kind === 'service' ? 16 : 34} y={24} fontWeight={500}>{name}</text>
              <text className="sub" x={16} y={44}>{n.kind !== 'service' ? n.kind : n.count ? `${rate(n.rate)}  p95 ${dur(n.p95)}${n.error_rate >= 0.001 ? `  ${pct(n.error_rate, 0)} err` : ''}` : 'no incoming requests'}</text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}
