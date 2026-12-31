'use client'

import { CircleAlert, CircleCheck, Copy, Download, Ellipsis, Info, OctagonAlert, TriangleAlert, X } from 'lucide-react'
import Link from 'next/link'
import { createContext, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react'
import type { Loaded } from '@/lib/api'
import { query } from '@/lib/api'
import { useServiceColor } from '@/lib/colors'
import { pct } from '@/lib/format'
import { csv, save } from '@/lib/store'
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
  if (severity === 'critical') return <span className="tag bad"><OctagonAlert size={14} aria-hidden="true" />critical</span>
  if (severity === 'warning') return <span className="tag warn"><TriangleAlert size={14} aria-hidden="true" />warning</span>
  return <span className="tag"><Info size={14} aria-hidden="true" />info</span>
}

export function StateTag({ state }: { state: Alert['state'] }) {
  if (state === 'firing') return <span className="tag bad"><CircleAlert size={14} aria-hidden="true" />firing</span>
  if (state === 'resolved') return <span className="tag ok"><CircleCheck size={14} aria-hidden="true" />resolved</span>
  return <span className="tag warn"><TriangleAlert size={14} aria-hidden="true" />pending</span>
}

export type Crumb = [string, string?]
export function Head({ title, lead, crumbs, children }: { title: React.ReactNode; lead?: React.ReactNode; crumbs?: Crumb[]; children?: React.ReactNode }) {
  return (
    <header className="head">
      <div>
        {crumbs && <nav className="crumbs" aria-label="Breadcrumb">{crumbs.map(([name, href]) => href ? <Link key={name} href={href}>{name}</Link> : <span key={name}>{name}</span>)}</nav>}
        <h1>{title}</h1>
        {lead && <p className="lead">{lead}</p>}
      </div>
      {children && <div className="row head-do">{children}</div>}
    </header>
  )
}

/** A part of a page: a rule, a heading, the content. No box around it. */
export function Panel({ title, hint, actions, children, className = '' }: { title: React.ReactNode; hint?: React.ReactNode; actions?: React.ReactNode; children: React.ReactNode; flush?: boolean; className?: string }) {
  return (
    <section className={`part ${className}`}>
      <header>
        <div><h2>{title}</h2>{hint && <p className="hint">{hint}</p>}</div>
        {actions && <div className="row">{actions}</div>}
      </header>
      {children}
    </section>
  )
}

/** Says what is missing and offers a way on. With `page` it is all there is, so its title heads the page. */
export function Empty({ title, page, children }: { title: string; page?: boolean; children?: React.ReactNode }) {
  return <div className="empty">{page ? <h1>{title}</h1> : <strong>{title}</strong>}{children}</div>
}

export function Failure({ message, retry }: { message: string; retry?: () => void }) {
  return (
    <div className="notice bad" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <span>{message}</span>
      {retry && <button className="btn" onClick={retry}>Try again</button>}
    </div>
  )
}

/** First load, failure and stale states for anything that comes from the API. */
export function Load<T>({ of, height = 180, children }: { of: Loaded<T>; height?: number; children: (data: T) => React.ReactNode }) {
  if (of.data === undefined) {
    if (of.error) return <Failure message={of.error.message} retry={of.reload} />
    return <div role="status" className="loading" style={{ height }}><span className="sr">Loading</span></div>
  }
  return (
    <div className={of.stale ? 'stale' : undefined} aria-busy={of.stale}>
      {of.error && <Failure message={`${of.error.message} Showing the last data received.`} retry={of.reload} />}
      {children(of.data)}
    </div>
  )
}

export type Column<T> = { key: string; label: string; num?: boolean; hide?: 'm' | 's'; sort?: (row: T) => number | string; cell: (row: T) => React.ReactNode }

/** Sortable, in pages, exported as CSV. Columns marked with hide leave on a tablet (m) or a phone (s). */
export function Table<T>({ rows, columns, id, initial, caption, limit = 50, file, more }: { rows: T[]; columns: Column<T>[]; id: (row: T) => string; initial?: string; caption: string; limit?: number; file?: string; more?: React.ReactNode }) {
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
  const cls = (c: Column<T>) => [c.num && 'num', c.hide && `hide-${c.hide}`].filter(Boolean).join(' ') || undefined
  const out = columns.filter((c) => c.sort)
  return (
    <>
      <div className="scroll">
        <table>
          <caption className="sr">{caption}</caption>
          <thead>
            <tr>
              {columns.map((c) => (
                <th key={c.key} scope="col" className={cls(c)} aria-sort={sort.key === c.key && c.sort ? (sort.desc ? 'descending' : 'ascending') : undefined}>
                  {c.sort ? <button onClick={() => setSort((s) => ({ key: c.key, desc: s.key === c.key ? !s.desc : !!c.num }))}>{c.label}<span aria-hidden="true">{sort.key === c.key ? (sort.desc ? ' ↓' : ' ↑') : ''}</span></button> : c.label || <span className="sr">Actions</span>}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {sorted.slice(0, max).map((r) => <tr key={id(r)}>{columns.map((c) => <td key={c.key} className={cls(c)}>{c.cell(r)}</td>)}</tr>)}
          </tbody>
        </table>
      </div>
      {(sorted.length > max || file || more) && (
        <div className="row table-foot">
          {sorted.length > max && <button className="btn" onClick={() => setMax(max + limit)}>Show {Math.min(limit, sorted.length - max)} more of {sorted.length}</button>}
          {more}
          {file && rows.length > 0 && <button className="btn quiet" onClick={() => save(`${file}.csv`, csv([out.map((c) => c.label), ...sorted.map((r) => out.map((c) => c.sort!(r)))]), 'text/csv')}><Download size={16} aria-hidden="true" />CSV</button>}
        </div>
      )}
    </>
  )
}

export function Stats({ items }: { items: [string, React.ReactNode, React.ReactNode?][] }) {
  return <dl className="stats">{items.map(([k, v, note]) => <div key={k}><dt>{k}</dt><dd>{v}</dd>{note && <dd className="note">{note}</dd>}</div>)}</dl>
}

export function Attributes({ attrs }: { attrs: Record<string, unknown> }) {
  return <dl className="kv">{Object.entries(attrs).sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => <div key={k}><dt>{k}</dt><dd className="mono">{typeof v === 'object' ? JSON.stringify(v) : String(v)}</dd></div>)}</dl>
}

/** One of a few choices. */
export function Seg<T extends string>({ label, value, options, onChange }: { label: string; value: T; options: readonly (readonly [T, string])[]; onChange: (v: T) => void }) {
  return <div className="seg" role="group" aria-label={label}>{options.map(([v, name]) => <button key={v} type="button" aria-pressed={v === value} onClick={() => onChange(v)}>{name}</button>)}</div>
}

export function Tabs({ label, at, tabs }: { label: string; at: string; tabs: [string, string, string, number?][] }) {
  return <nav className="tabs" aria-label={label}>{tabs.map(([key, name, href, n]) => <Link key={key} href={href} replace scroll={false} aria-current={key === at ? 'page' : undefined}>{name}{n !== undefined && <span>{n}</span>}</Link>)}</nav>
}

export function Dialog({ title, onClose, children, className = '', bare }: { title: string; onClose: () => void; children: React.ReactNode; className?: string; bare?: boolean }) {
  const ref = useRef<HTMLDialogElement>(null)
  const id = useId()
  useEffect(() => { const d = ref.current; d?.showModal(); return () => d?.close() }, [])
  return (
    <dialog ref={ref} className={className} aria-labelledby={bare ? undefined : id} aria-label={bare ? title : undefined} onCancel={(e) => { e.preventDefault(); onClose() }} onPointerDown={(e) => { if (e.target === ref.current) onClose() }}>
      <div className="dialog-in">
        {!bare && <header className="row between"><h2 id={id}>{title}</h2><button className="btn quiet icon" aria-label="Close" onClick={onClose}><X size={18} /></button></header>}
        {children}
      </div>
    </dialog>
  )
}

export type Action = [string, () => void, 'bad'?]
/** The menu of a row, opened by its button or by a right click on the row. */
export function Menu({ label, items }: { label: string; items: Action[] }) {
  const [at, setAt] = useState<{ x: number; y: number } | null>(null)
  const btn = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const row = btn.current?.closest<HTMLElement>('tr, [data-menu]')
    const open = (e: MouseEvent) => { if (!getSelection()?.toString()) { e.preventDefault(); setAt({ x: e.clientX, y: e.clientY }) } }
    row?.addEventListener('contextmenu', open)
    return () => row?.removeEventListener('contextmenu', open)
  }, [])
  useEffect(() => {
    if (!at) return
    list.current?.querySelector('button')?.focus()
    const away = (e: Event) => { if (!list.current?.contains(e.target as Node)) setAt(null) }
    const esc = (e: KeyboardEvent) => {
      const all = [...(list.current?.querySelectorAll('button') ?? [])], i = all.indexOf(document.activeElement as HTMLButtonElement)
      if (e.key === 'Escape' || e.key === 'Tab') { setAt(null); btn.current?.focus() }
      else if (e.key === 'ArrowDown') all[(i + 1) % all.length]?.focus()
      else if (e.key === 'ArrowUp') all[(i - 1 + all.length) % all.length]?.focus()
      else return
      e.preventDefault()
    }
    addEventListener('pointerdown', away); addEventListener('keydown', esc); addEventListener('scroll', away, true)
    return () => { removeEventListener('pointerdown', away); removeEventListener('keydown', esc); removeEventListener('scroll', away, true) }
  }, [at])
  const open = () => { const r = btn.current!.getBoundingClientRect(); setAt({ x: r.right - 210, y: r.bottom + 4 }) }
  return (
    <>
      <button ref={btn} className="btn quiet icon" aria-label={label} aria-haspopup="menu" aria-expanded={!!at} onClick={() => (at ? setAt(null) : open())}><Ellipsis size={18} /></button>
      {at && <div ref={list} role="menu" aria-label={label} className="menu" style={{ left: Math.max(8, Math.min(at.x, innerWidth - 226)), top: Math.min(at.y, innerHeight - items.length * 36 - 20) }}>
        {items.map(([name, run, tone]) => <button key={name} role="menuitem" className={tone} onClick={() => { setAt(null); btn.current?.focus(); run() }}>{name}</button>)}
      </div>}
    </>
  )
}

type Toast = { text: string; undo?: () => void }
const Say = createContext<(t: string, undo?: () => void) => void>(() => {})
export const useSay = () => useContext(Say)
export function Toasts({ children }: { children: React.ReactNode }) {
  const [t, set] = useState<Toast | null>(null)
  const timer = useRef(0)
  const hold = useCallback((ms: number) => { clearTimeout(timer.current); timer.current = window.setTimeout(() => set(null), ms) }, [])
  const say = useCallback((text: string, undo?: () => void) => { set({ text, undo }); hold(undo ? 9000 : 4000) }, [hold])
  return (
    <Say.Provider value={say}>
      {children}
      <div aria-live="polite">{t && <div className="toast" onPointerEnter={() => clearTimeout(timer.current)} onPointerLeave={() => hold(3000)}><span>{t.text}</span>{t.undo && <button className="btn" onClick={() => { t.undo!(); set(null) }}>Undo</button>}</div>}</div>
    </Say.Provider>
  )
}

export function CopyButton({ text, label = 'Copy' }: { text: string; label?: string }) {
  const say = useSay()
  return <button type="button" className="btn quiet" onClick={() => navigator.clipboard.writeText(text).then(() => say('Copied.'), () => say('The browser does not allow copying here.'))}><Copy size={16} aria-hidden="true" />{label}</button>
}

export function Code({ text, name }: { text: string; name?: string }) {
  return <div className="codebox"><div className="row between"><span className="hint">{name}</span><CopyButton text={text} /></div><pre tabIndex={0} aria-label={name}>{text}</pre></div>
}

/** Asks before something is lost that cannot be brought back. */
export function Confirm({ title, text, verb, onYes, onClose }: { title: string; text: string; verb: string; onYes: () => void; onClose: () => void }) {
  return <Dialog title={title} onClose={onClose} className="small"><p>{text}</p><div className="row end"><button className="btn" autoFocus onClick={onClose}>Cancel</button><button className="btn bad" onClick={() => { onClose(); onYes() }}>{verb}</button></div></Dialog>
}

export function Resizer({ label, value, min, max, onChange, reverse }: { label: string; value: number; min: number; max: number; onChange: (v: number) => void; reverse?: boolean }) {
  const set = (v: number) => onChange(Math.round(Math.min(max, Math.max(min, v))))
  return (
    <div className="resizer" role="separator" tabIndex={0} aria-label={label} aria-orientation="vertical" aria-valuenow={value} aria-valuemin={min} aria-valuemax={max}
      onKeyDown={(e) => { const d = { ArrowLeft: -20, ArrowRight: 20 }[e.key]; if (d) { e.preventDefault(); set(value + (reverse ? -d : d)) } }}
      onPointerDown={(e) => {
        const x = e.clientX, el = e.currentTarget
        el.setPointerCapture(e.pointerId)
        const move = (m: PointerEvent) => set(value + (reverse ? x - m.clientX : m.clientX - x))
        el.addEventListener('pointermove', move)
        el.addEventListener('pointerup', () => el.removeEventListener('pointermove', move), { once: true })
      }} />
  )
}
