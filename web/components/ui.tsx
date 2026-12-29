'use client'

import { CircleAlert, CircleCheck, Info, OctagonAlert, TriangleAlert } from 'lucide-react'
import Link from 'next/link'
import { useMemo, useState } from 'react'
import type { Loaded } from '@/lib/api'
import { query } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { pct } from '@/lib/format'
import type { Alert, Severity } from '@/lib/types'

export function Service({ name, link = true }: { name: string; link?: boolean }) {
  const color = useServiceColor()(name)
  const inner = <><i style={{ background: color }} />{name}</>
  return link ? <Link className="svc" href={`/services/${query({ name })}`}>{inner}</Link> : <span className="svc">{inner}</span>
}

export function ErrorRate({ value }: { value: number }) {
  return value > 0 ? <span className={value >= 0.05 ? 'bad' : undefined}>{pct(value)}</span> : <span className="muted">0%</span>
}

export function SeverityTag({ severity }: { severity: Severity }) {
  if (severity === 'critical') return <span className="tag crit"><OctagonAlert size={13} aria-hidden="true" />critical</span>
  if (severity === 'warning') return <span className="tag warn"><TriangleAlert size={13} aria-hidden="true" />warning</span>
  return <span className="tag"><Info size={13} aria-hidden="true" />info</span>
}

export function StateTag({ state }: { state: Alert['state'] }) {
  if (state === 'firing') return <span className="tag crit"><CircleAlert size={13} aria-hidden="true" />firing</span>
  if (state === 'resolved') return <span className="tag good"><CircleCheck size={13} aria-hidden="true" />resolved</span>
  return <span className="tag warn">pending</span>
}

export function Panel({ title, hint, actions, children, flush }: { title: React.ReactNode; hint?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; flush?: boolean }) {
  return (
    <section className="panel">
      <header>
        <div><h2>{title}</h2>{hint && <p>{hint}</p>}</div>
        {actions}
      </header>
      {flush ? <div style={{ paddingTop: 6 }}>{children}</div> : <div className="body">{children}</div>}
    </section>
  )
}

export function Empty({ title, children }: { title: string; children?: React.ReactNode }) {
  return <div className="empty"><strong>{title}</strong>{children}</div>
}

export function Failure({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="notice crit" role="alert">
      <CircleAlert size={17} aria-hidden="true" />
      <div className="row between" style={{ flex: 1 }}><span>{message}</span>{retry && <button className="btn" onClick={retry}>Try again</button>}</div>
    </div>
  )
}

/** First load, failure and stale states for anything that comes from the API. */
export function Load<T>({ of, height = 180, children }: { of: Loaded<T>; height?: number; children: (data: T) => React.ReactNode }) {
  if (of.data === undefined) {
    if (of.error) return <div style={{ padding: 14 }}><Failure message={of.error.message} retry={of.reload} /></div>
    return <div role="status" style={{ padding: 14 }}><div className="skeleton" style={{ height }} /><span className="sr">Loading</span></div>
  }
  return (
    <div className={of.stale ? 'stale' : undefined} aria-busy={of.stale}>
      {of.error && <Failure message={`${of.error.message} Showing the last data received.`} retry={of.reload} />}
      {children(of.data)}
    </div>
  )
}

export type Column<T> = { key: string; label: string; num?: boolean; sort?: (row: T) => number | string; cell: (row: T) => React.ReactNode }

export function Table<T>({ rows, columns, id, initial, caption, limit = 100 }: { rows: T[]; columns: Column<T>[]; id: (row: T) => string; initial?: string; caption: string; limit?: number }) {
  const [sort, setSort] = useState<{ key: string; desc: boolean }>({ key: initial ?? '', desc: true })
  const [max, setMax] = useState(limit)
  const sorted = useMemo(() => {
    const by = columns.find((c) => c.key === sort.key)?.sort
    if (!by) return rows
    return [...rows].sort((a, b) => {
      const x = by(a), y = by(b)
      return (sort.desc ? -1 : 1) * (typeof x === 'string' ? x.localeCompare(String(y)) : x - (y as number))
    })
  }, [rows, columns, sort])
  return (
    <>
      <div className="scroll">
        <table>
          <caption className="sr">{caption}</caption>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} className={c.num ? 'num' : undefined} aria-sort={sort.key === c.key && c.sort ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                  {c.sort ? <button onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : !!c.num }))}>{c.label}{sort.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}</button> : c.label}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, max).map((r) => <tr key={id(r)}>{columns.map((c) => <td key={c.key} className={c.num ? 'num' : undefined}>{c.cell(r)}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
      {sorted.length > max && <div style={{ padding: '10px 14px' }}><button className="btn" onClick={() => setMax(max + limit)}>Show {Math.min(limit, sorted.length - max)} more of {sorted.length}</button></div>}
    </>
  )
}

export function Stats({ items }: { items: [string, React.ReactNode][] }) {
  return <dl className="stats">{items.map(([k, v]) => <div key={k}><dt>{k}</dt><dd>{v}</dd></div>)}</dl>
}

export function Attributes({ attrs }: { attrs: Record<string, unknown> }) {
  return <dl className="kv">{Object.entries(attrs).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => [<dt key={`k${k}`}>{k}</dt>, <dd key={`v${k}`} className="mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd>])}</dl>
}
