'use client'

import { useRouter } from 'next/navigation'
import { useEffect, useMemo, useState } from 'react'
import { useServiceColor } from '@/lib/colors'
import { point, useCross } from '@/lib/cross'
import { dur, num, time } from '@/lib/format'
import { paint } from '@/lib/solid/able'
import type { Row } from '@/lib/solid/ridge'
import type { Alert, Range, Red } from '@/lib/types'
import { alarmed } from './lanes'
import { Space, spot, useSpace, useTheme } from './space'
import { traceHref } from './tracelist'

/** The lanes below as one landscape. It shares the moment under the pointer with them. */
export function Skyline({ services, range, alerts }: { services: Red[]; range: Range; alerts: Alert[] }) {
  const color = useServiceColor(), theme = useTheme(), cross = useCross(), router = useRouter()
  const rows = useMemo(() => services.slice(0, 12), [services])
  const open = alerts.map((a) => `${a.id} ${a.state} ${a.resolved_ns}`).join()
  const data = useMemo<Row[]>(() => rows.map((s) => {
    const pts = s.spark ?? [], top = Math.max(...pts.map((p) => p.p95), 0.001), hot = alarmed(alerts, s.service, range.step)
    return { name: s.service, color: color(s.service), cells: pts.map((p) => ({ t: p.t, h: p.p95 / top, hot: hot(p.t), bad: p.error_rate })) }
  }), [rows, open, range.step, [...new Set(rows.map((s) => color(s.service)))].join()])
  // The scene works with plain colours.
  const plain = (c: ReturnType<typeof paint>) => data.map((r) => ({ ...r, color: c[r.color]! }))
  const colors = () => paint(['page', 'line-strong', 'bad-fill', 'wait-fill', 'ink', ...new Set(data.map((r) => r.color))])
  const of = useSpace(async (canvas, o) => { const c = colors(); return (await import('@/lib/solid/ridge')).ridge(canvas, [plain(c), range.from, range.to, range.step], c, o) }, theme)
  const [on, setOn] = useState<{ row: number; x: number; y: number; right: boolean } | null>(null)
  useEffect(() => { of.space.current?.set(plain(colors()), range.from, range.to, range.step) }, [data, range.from, range.to, range.step, of.depth])
  useEffect(() => { of.space.current?.cross(cross, on?.row ?? null) }, [cross, on, of.depth])
  if (of.depth === 'flat') return null
  const mark = cross === null ? null : Math.floor((cross - range.from) / range.step)
  const s = on && rows[on.row], at = s && mark !== null ? s.spark?.find((p) => Math.floor((p.t - range.from) / range.step + 0.5) === mark) : undefined
  return (
    <Space of={of} count={rows.length + 14} className="skyline" label="The services below as a landscape: time runs to the right, the height is p95, and orange is the time of an alert."
      onPointerMove={(e) => {
        const [x, y, w, h] = spot(e), hit = of.space.current?.hit(x, y)
        of.space.current?.pointer((x / w) * 2 - 1, (y / h) * 2 - 1)
        point(hit?.t ?? null)
        setOn(hit ? { row: hit.row, x, y, right: x > w / 2 } : null)
        e.currentTarget.style.cursor = hit ? 'pointer' : ''
      }}
      onPointerLeave={() => { point(null); setOn(null); of.space.current?.pointer(0, 0) }}
      onPointerUp={(e) => { if (e.pointerType === 'mouse' && at?.exemplar) router.push(traceHref(at.exemplar)) }}>
      {s && at && <span className="tip" style={{ top: Math.max(4, on.y - 46), ...(on.right ? { right: `calc(100% - ${on.x - 14}px)` } : { left: on.x + 14 }) }}>{s.service} <span className="muted">{time(at.t)} </span> <b>{dur(at.p95)}</b><b>{num(at.count)}</b>requests</span>}
    </Space>
  )
}
