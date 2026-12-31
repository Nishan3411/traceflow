'use client'

import { Database, Globe, X } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useMemo } from 'react'
import { Solid } from '@/components/solidmap'
import { Setup } from '@/components/setup'
import { ErrorRate, Head, Load, Panel, Service, Stats, Table } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { dur, pct, rate } from '@/lib/format'
import { layered } from '@/lib/layout'
import { useStored } from '@/lib/store'
import { useTime } from '@/lib/time'
import type { MapEdge as Edge, MapNode as Node } from '@/lib/types'




const W = 178, H = 58, GX = 104, GY = 28

export default function Page() {
  const { q } = useTime()
  const r = useApi<{ nodes: Node[]; edges: Edge[] }>(`map${query(q)}`)
  const focus = useSearchParams().get('at')
  const router = useRouter()
  const setFocus = (at: string | null) => router.replace(`/map/${query({ at })}`, { scroll: false })
  return (
    <div className="stack">
      <Head title="Service map" lead="Read from the calls themselves. A dot takes as long to cross as the median call, slowed down 20 times, so slow calls look slow." />
      <Load of={r} height={420}>
        {(d) => {
          if (!d.nodes.length) return <Setup />
          const on = d.nodes.find((n) => n.service === focus)
          const edges = on ? d.edges.filter((e) => e.service === focus || e.target === focus) : d.edges
          return (
            <div className="stack">
              <div className="map-split" data-open={!!on}>
                <Solid nodes={d.nodes} edges={d.edges} focus={on?.service ?? null} setFocus={setFocus} flat={<Graph nodes={d.nodes} edges={d.edges} focus={on?.service ?? null} setFocus={setFocus} />} />
                {on && <aside className="dock" aria-label={`About ${on.service}`}>
                  <header><div><h2>{on.service}</h2><span className="hint">{on.kind}</span></div><button className="btn quiet icon" aria-label="Close" onClick={() => setFocus(null)}><X size={18} /></button></header>
                  <div className="dock-in">
                    {on.kind === 'service' && on.count > 0 && <Stats items={[['Requests', rate(on.rate)], ['p95', dur(on.p95)], ['Failed', pct(on.error_rate)]]} />}
                    <div><h3>Called by</h3><p>{edges.filter((e) => e.target === focus).map((e) => e.service).join(', ') || 'nothing that sends traces'}</p></div>
                    <div><h3>Calls</h3><p>{edges.filter((e) => e.service === focus).map((e) => e.target).join(', ') || 'nothing'}</p></div>
                    {on.kind === 'service' && <div className="row"><Link className="btn" href={`/services/${query({ name: on.service })}`}>Open service</Link><Link className="btn" href={`/traces/${query({ service: on.service })}`}>Traces</Link></div>}
                  </div>
                </aside>}
              </div>
              <Panel title={on ? `Calls of ${focus}` : 'Every call'} actions={on && <button className="btn" onClick={() => setFocus(null)}>Show all</button>}>
                <Table caption="Calls between services" file="calls" rows={edges} id={(e) => `${e.service} ${e.target} ${e.protocol}`} initial="rate" columns={[
                  { key: 'a', label: 'From', sort: (e) => e.service, cell: (e) => <Service name={e.service} /> },
                  { key: 'b', label: 'To', sort: (e) => e.target, cell: (e) => d.nodes.find((n) => n.service === e.target)?.kind === 'service' ? <Service name={e.target} /> : e.target },
                  { key: 'k', label: 'Kind', hide: 's', sort: (e) => e.protocol, cell: (e) => <span className="muted">{e.protocol}</span> },
                  { key: 'rate', label: 'Calls', num: true, sort: (e) => e.rate, cell: (e) => rate(e.rate) },
                  { key: 'err', label: 'Failed', num: true, sort: (e) => e.error_rate, cell: (e) => <ErrorRate value={e.error_rate} /> },
                  { key: 'p50', label: 'p50', num: true, hide: 's', sort: (e) => e.p50, cell: (e) => dur(e.p50) },
                  { key: 'p95', label: 'p95', num: true, hide: 's', sort: (e) => e.p95, cell: (e) => dur(e.p95) },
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
  const [prefs] = useStored('prefs')
  const placed = useMemo(() => layered(nodes.map((n) => n.service), edges.map((e) => [e.service, e.target])), [nodes, edges])
  const cols = Math.max(...placed.map((p) => p.column)) + 1
  const heights = Array.from({ length: cols }, (_, c) => placed.filter((p) => p.column === c).length)
  const rows = Math.max(...heights)
  const w = cols * (W + GX) - GX + 8, h = rows * (H + GY) - GY + 8
  const pos = new Map(placed.map((p) => [p.id, { x: 4 + p.column * (W + GX), y: 4 + p.row * (H + GY) + ((rows - heights[p.column]!) * (H + GY)) / 2 }]))
  const top = Math.max(...edges.map((e) => e.rate), 0.001)
  return (
    <div className="map scroll" tabIndex={0} role="region" aria-label="Map, scrolls sideways">
      <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} role="group" aria-label="Which service calls which" data-still={!prefs.motion || undefined}>
        <defs>
          {['line', 'bad'].map((k) => <marker key={k} id={`arrow-${k}`} viewBox="0 0 8 8" refX="7" refY="4" markerWidth="9" markerHeight="9" markerUnits="userSpaceOnUse" orient="auto"><path d="M0 0L8 4L0 8z" fill={k === 'bad' ? 'var(--bad)' : 'var(--line-strong)'} /></marker>)}
        </defs>
        {edges.map((e) => {
          const a = pos.get(e.service)!, b = pos.get(e.target)!
          const bad = e.error_rate >= 0.05, dim = focus && focus !== e.service && focus !== e.target
          const x1 = a.x + W, y1 = a.y + H / 2, x2 = b.x - 2, y2 = b.y + H / 2
          const back = b.x <= a.x
          const mid = Math.max(40, (x2 - x1) / 2)
          // A line that skips a column turns in the first or the last gap, whichever keeps it clear of the boxes between.
          const blocked = (y: number) => placed.some((q) => { const b2 = pos.get(q.id)!; return b2.x > a.x && b2.x < b.x && y > b2.y - 8 && y < b2.y + H + 8 })
          const skips = !back && b.x - a.x > W + GX
          const bend = GX * 0.6
          const forward = !skips ? `M${x1},${y1}C${x1 + mid},${y1} ${x2 - mid},${y2} ${x2},${y2}` : blocked(y2) && !blocked(y1) ? `M${x1},${y1}H${x2 - GX}C${x2 - GX + bend},${y1} ${x2 - bend},${y2} ${x2},${y2}` : `M${x1},${y1}C${x1 + bend},${y1} ${x1 + GX - bend},${y2} ${x1 + GX},${y2}H${x2}`
          const d = e.service === e.target ? `M${a.x + W - 30},${a.y}c0,-22 26,-22 26,0` : back ? `M${a.x + W / 2},${a.y + H}C${a.x + W / 2},${a.y + H + 40} ${b.x + W / 2},${b.y + H + 40} ${b.x + W / 2},${b.y + H + 2}` : forward
          const secs = Math.min(30, Math.max(0.35, (e.p50 * 20) / 1000)), slow = e.p50 >= 1000
          const n = Math.max(1, Math.min(4, Math.round(4 * Math.sqrt(e.rate / top))))
          return (
            <g key={`${e.service} ${e.target} ${e.protocol}`} opacity={dim ? 0.13 : 1}>
              <path d={d} fill="none" stroke={bad ? 'var(--bad)' : 'var(--line-strong)'} strokeWidth={1 + 2.5 * Math.sqrt(e.rate / top)} opacity={0.75} markerEnd={`url(#arrow-${bad ? 'bad' : 'line'})`}><title>{`${e.service} to ${e.target}: ${rate(e.rate)}, median ${dur(e.p50)}, ${pct(e.error_rate)} failed`}</title></path>
              {!dim && e.count > 0 && Array.from({ length: n }, (_, i) => <rect key={i} className="go" width={slow ? 14 : 7} height={5} x={slow ? -7 : -3.5} y={-2.5} fill={slow ? 'var(--wait-fill)' : 'var(--ink)'} style={{ offsetPath: `path("${d}")`, animationDuration: `${Math.max(secs, 0.35) + 0.9}s`, animationDelay: `${(-i * (secs + 0.9)) / n}s` }} />)}
            </g>
          )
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
              <rect className="box" width={W} height={H} rx={2} data-kind={n.kind} />
              {n.kind === 'service' ? <rect width={4} height={H} fill={color(n.service)} /> : n.kind === 'database' ? <Database x={13} y={12} size={15} strokeWidth={1.7} /> : <Globe x={13} y={12} size={15} strokeWidth={1.7} />}
              <text className="name" x={n.kind === 'service' ? 16 : 34} y={25}>{name}</text>
              <text x={16} y={44} style={n.error_rate >= 0.05 ? { fill: 'var(--bad)' } : undefined}>{n.kind !== 'service' ? n.kind : n.count ? `${rate(n.rate)}  ${n.error_rate >= 0.05 ? `${pct(n.error_rate, 0)} failed` : `p95 ${dur(n.p95)}`}` : 'only sends requests'}</text>
            </g>
          )
        })}
      </svg>
    </div>
  )
}
