'use client'

import { ArrowLeft, ArrowRight, Download, GripVertical, Plus, Upload } from 'lucide-react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useRef, useState } from 'react'
import { Histogram, TimeChart, Volume, type Spread } from '@/components/charts'
import { ErrorChart, LatencyChart, RateChart } from '@/components/red'
import { Confirm, Dialog, Empty, Head, Load, Menu, Table, useSay } from '@/components/ui'
import { call, query, useApi, useLive } from '@/lib/api'
import { dur, num, pct, rate, stamp } from '@/lib/format'
import { type Metric, lines, show } from '@/lib/metric'
import { type Board, KINDS, type Kind, MAX, type PanelDef, STATS, WIDTHS, move, nameOf, panel, read, starter } from '@/lib/panels'
import { save } from '@/lib/store'
import { useTime } from '@/lib/time'
import type { MetricSeries, Point, Range, Red } from '@/lib/types'

export default function Page() {
  const id = useSearchParams().get('id')
  const r = useApi<{ dashboards: Board[] }>('dashboards', { live: false })
  return <Load of={r} height={420}>{(d) => { const b = d.dashboards.find((x) => String(x.id) === id); return id ? b ? <Detail key={b.id} board={b} reload={r.reload} /> : <Empty title="This dashboard does not exist"><Link className="btn" href="/dashboards/">All dashboards</Link></Empty> : <List all={d.dashboards} reload={r.reload} /> }}</Load>
}

const file = (b: { name: string; body: unknown }) => save(`${b.name.toLowerCase().replace(/\W+/g, '-')}.json`, JSON.stringify({ name: b.name, ...(b.body as object) }, null, 1), 'application/json')

function List({ all, reload }: { all: Board[]; reload: () => void }) {
  const { user } = useLive()
  const router = useRouter()
  const say = useSay()
  const { q } = useTime()
  const [ask, setAsk] = useState(false)
  const pick = useRef<HTMLInputElement>(null)
  const services = useApi<{ services: Red[] }>(`services${query(q)}`)
  const admin = user.role === 'admin'
  const create = (name: string, panels: PanelDef[]) => call<{ dashboard: Board }>('POST', 'dashboards', { name, body: { panels } }).then((d) => { reload(); router.push(`/dashboards/${query({ id: d.dashboard.id })}`) }, (e) => say(e.message))
  const load = (f?: File) => f?.text().then((t) => { const x = JSON.parse(t), panels = read(x); if (!panels.length) throw new Error(); return create(String(x.name || f.name.replace(/\.json$/, '')).slice(0, 100), panels) }).catch(() => say('This file does not hold a dashboard.'))
  const drop = (b: Board) => call('DELETE', `dashboards/${b.id}`).then(() => { reload(); say(`Deleted “${b.name}”.`, () => call('POST', 'dashboards', { name: b.name, body: b.body }).then(reload, (e) => say(e.message))) }, (e) => say(e.message))
  return (
    <div className="stack">
      <Head title="Dashboards" lead="Everyone who signs in sees them. Administrators change them.">
        {admin && <><input ref={pick} type="file" accept="application/json,.json" hidden onChange={(e) => { load(e.target.files?.[0]); e.target.value = '' }} /><button className="btn quiet" onClick={() => pick.current!.click()}><Upload size={16} aria-hidden="true" />Import</button><button className="btn primary" onClick={() => setAsk(true)}>New dashboard</button></>}
      </Head>
      {all.length ? <Table caption="Dashboards" rows={all} id={(b) => String(b.id)} columns={[
        { key: 'n', label: 'Name', sort: (b) => b.name, cell: (b) => <span className="row" style={{ gap: 14 }}><Mini panels={read(b.body)} /><Link href={`/dashboards/${query({ id: b.id })}`}>{b.name}</Link></span> },
        { key: 'p', label: 'Panels', num: true, sort: (b) => read(b.body).length, cell: (b) => read(b.body).length },
        { key: 'u', label: 'Changed', num: true, hide: 's', sort: (b) => b.updated, cell: (b) => stamp(b.updated * 1000) },
        { key: 'x', label: '', num: true, cell: (b) => <Menu label={`Actions for ${b.name}`} items={[['Open', () => router.push(`/dashboards/${query({ id: b.id })}`)], ['Export', () => file(b)], ...(admin ? [['Copy', () => create(`${b.name} (copy)`, read(b.body))], ['Delete', () => drop(b), 'bad']] as [string, () => void, 'bad'?][] : [])]} /> },
      ]} /> : <Empty title="No dashboards yet"><p>{admin ? 'Start with a service. You get its requests, failures and response times, and change the page from there.' : 'An administrator can make one.'}</p>{admin && <button className="btn" onClick={() => setAsk(true)}>Make the first one</button>}</Empty>}
      {ask && (
        <Dialog title="New dashboard" className="small" onClose={() => setAsk(false)}>
          <form className="form" onSubmit={(e) => { e.preventDefault(); const f = new FormData(e.currentTarget), s = String(f.get('service')); create(String(f.get('name')), s ? starter(s) : []) }}>
            <label className="field"><span>Name</span><input name="name" required maxLength={100} autoFocus /></label>
            <label className="field"><span>Start with</span><select name="service"><option value="">An empty page</option>{services.data?.services.map((s) => <option key={s.service} value={s.service}>The service {s.service}</option>)}</select></label>
            <div className="row end"><button className="btn primary">Create</button></div>
          </form>
        </Dialog>
      )}
    </div>
  )
}

/** The arrangement in small. */
const Mini = ({ panels }: { panels: PanelDef[] }) => <span className="mini-board" aria-hidden="true">{panels.slice(0, 12).map((p) => <i key={p.id} style={{ gridColumn: `span ${p.w}` }} />)}</span>

function Detail({ board, reload }: { board: Board; reload: () => void }) {
  const { user } = useLive()
  const say = useSay()
  const router = useRouter()
  const [panels, setPanels] = useState(() => read(board.body))
  const [editing, setEditing] = useState(false)
  const [form, setForm] = useState<PanelDef | null>(null)
  const [drag, setDrag] = useState<string | null>(null)
  const [leave, setLeave] = useState(false)
  const [name, setName] = useState(board.name)
  const admin = user.role === 'admin'
  const dirty = JSON.stringify(panels) !== JSON.stringify(read(board.body)) || name !== board.name
  const store = () => call('PUT', `dashboards/${board.id}`, { name, body: { panels } }).then(() => { setEditing(false); reload(); say('Saved for everyone.') }, (e) => say(e.message))
  const shift = (id: string, d: number) => setPanels((l) => { const i = l.findIndex((p) => p.id === id); return move(l, i, i + d) })
  const put = (p: PanelDef) => setPanels((l) => (l.some((x) => x.id === p.id) ? l.map((x) => (x.id === p.id ? p : x)) : [...l, p]))
  const remove = (p: PanelDef) => { const old = panels; setPanels(panels.filter((x) => x !== p)); say(`Removed “${nameOf(p)}”.`, () => setPanels(old)) }
  const back = () => { setPanels(read(board.body)); setName(board.name); setEditing(false) }
  return (
    <div className="stack">
      <Head title={editing ? <input className="title-input" aria-label="Name of the dashboard" value={name} maxLength={100} onChange={(e) => setName(e.target.value)} /> : board.name} crumbs={[['Dashboards', '/dashboards/']]}>
        {editing ? <><button className="btn" disabled={panels.length >= MAX} onClick={() => setForm(panel())}><Plus size={16} aria-hidden="true" />Add panel</button><button className="btn" onClick={() => (dirty ? setLeave(true) : setEditing(false))}>Cancel</button><button className="btn primary" disabled={!name.trim()} onClick={store}>Save</button></>
          : <><button className="btn quiet" onClick={() => file(board)}><Download size={16} aria-hidden="true" />Export</button>{admin && <button className="btn" onClick={() => setEditing(true)}>Edit</button>}</>}
      </Head>
      {editing && <p className="hint">Drag a panel by its handle, or use its arrows. Nobody else sees a change before you save.</p>}
      {panels.length ? (
        <div className="board" data-editing={editing || undefined}>
          {panels.map((p, i) => (
            <section key={p.id} className="tile" style={{ '--w': p.w } as React.CSSProperties} aria-label={nameOf(p)} data-drag={drag === p.id || undefined} data-menu
              onDragOver={(e) => { if (drag && drag !== p.id) { e.preventDefault(); setPanels((l) => move(l, l.findIndex((x) => x.id === drag), i)) } }} onDrop={(e) => e.preventDefault()}>
              {editing && (
                <div className="tile-do">
                  <span draggable className="grip" aria-hidden="true" onDragStart={(e) => { setDrag(p.id); e.dataTransfer.effectAllowed = 'move'; e.dataTransfer.setData('text/plain', p.id) }} onDragEnd={() => setDrag(null)}><GripVertical size={17} /></span>
                  <button className="btn quiet icon" aria-label={`Move ${nameOf(p)} back`} disabled={!i} onClick={() => shift(p.id, -1)}><ArrowLeft size={16} /></button>
                  <button className="btn quiet icon" aria-label={`Move ${nameOf(p)} on`} disabled={i === panels.length - 1} onClick={() => shift(p.id, 1)}><ArrowRight size={16} /></button>
                  <select aria-label={`Width of ${nameOf(p)}`} value={p.w} onChange={(e) => put({ ...p, w: Number(e.target.value) })}>{WIDTHS.map((w) => <option key={w} value={w}>{{ 3: 'Quarter', 4: 'Third', 6: 'Half', 8: 'Two thirds', 12: 'Full' }[w]}</option>)}</select>
                  <span className="wf-gap" />
                  <Menu label={`Actions for ${nameOf(p)}`} items={[['Edit', () => setForm(p)], ['Copy', () => setPanels((l) => { const n = [...l]; n.splice(i + 1, 0, { ...p, id: panel().id }); return n.slice(0, MAX) })], ['Remove', () => remove(p), 'bad']]} />
                </div>
              )}
              <Body p={p} />
            </section>
          ))}
        </div>
      ) : <Empty title="This dashboard is empty">{admin && <button className="btn" onClick={() => { setEditing(true); setForm(panel()) }}>Add the first panel</button>}</Empty>}
      {form && <Editor p={form} fresh={!panels.some((x) => x.id === form.id)} onClose={() => setForm(null)} onSave={(p) => { put(p); setForm(null) }} />}
      {leave && <Confirm title="Leave without saving?" text="Your changes to this dashboard are lost." verb="Discard changes" onClose={() => setLeave(false)} onYes={back} />}
      {!editing && admin && !panels.length && <button className="btn quiet" onClick={() => router.push('/dashboards/')}>All dashboards</button>}
    </div>
  )
}

const H = 190
function Body({ p }: { p: PanelDef }) {
  const { q } = useTime()
  const title = nameOf(p), at = { ...q, service: p.service, op: p.op }
  if (p.kind === 'note') return <div className="note-panel"><h3>{p.title || 'Note'}</h3><p>{p.text}</p></div>
  if (p.kind !== 'volume' && p.kind !== 'metric' && !p.service) return <Unset title={title} />
  if (p.kind === 'metric' && !p.metric) return <Unset title={title} />
  if (p.kind === 'latency' || p.kind === 'rate' || p.kind === 'errors') return <Series p={p} title={title} path={`timeseries${query(at)}`} />
  if (p.kind === 'stat') return <Stat p={p} title={title} path={`timeseries${query(at)}`} spread={`distribution${query(at)}`} />
  if (p.kind === 'spread') return <SpreadPanel title={title} path={`distribution${query(at)}`} />
  if (p.kind === 'endpoints') return <Ends title={title} service={p.service} path={`endpoints${query({ ...q, service: p.service })}`} />
  if (p.kind === 'volume') return <Lines title={title} path={`logs/volume${query({ ...q, service: p.service })}`} />
  return <MetricPanel p={p} title={title} path={`metrics/query${query({ ...q, name: p.metric, service: p.service })}`} />
}
const Unset = ({ title }: { title: string }) => <div><h3>{title}</h3><p className="muted">Nothing is chosen yet. Edit this panel to say what it shows.</p></div>

function Series({ p, title, path }: { p: PanelDef; title: string; path: string }) {
  const r = useApi<Range & { points: Point[] }>(path)
  const C = { latency: LatencyChart, rate: RateChart, errors: ErrorChart }[p.kind as 'latency' | 'rate' | 'errors']
  return <Load of={r} height={H}>{(d) => <C title={title} points={d.points} range={d} height={H} />}</Load>
}
function Stat({ p, title, path, spread }: { p: PanelDef; title: string; path: string; spread: string }) {
  const r = useApi<Range & { points: Point[] }>(path), s = useApi<Spread>(spread)
  return (
    <Load of={r} height={70}>
      {(d) => {
        const n = d.points.reduce((a, x) => a + x.count, 0), bad = d.points.reduce((a, x) => a + x.count * x.error_rate, 0)
        const v = p.stat === 'rate' ? rate(n / ((d.to - d.from) / 1000)) : p.stat === 'error_rate' ? pct(n ? bad / n : 0) : s.data ? dur(s.data[p.stat] ?? 0) : ''
        return <div className="stat"><h3>{title === nameOf({ ...p, title: '' }) ? `${p.service}, ${STATS[p.stat]}` : title}</h3><b className={`num ${p.stat === 'error_rate' && n && bad / n >= 0.05 ? 'bad' : ''}`}>{v}</b><span className="hint">{num(n)} requests</span></div>
      }}
    </Load>
  )
}
const SpreadPanel = ({ title, path }: { title: string; path: string }) => <div><h3>{title}</h3><Load of={useApi<Spread>(path)} height={H}>{(d) => <Histogram now={d} format={dur} height={H} />}</Load></div>
const Lines = ({ title, path }: { title: string; path: string }) => <div><h3>{title}</h3><Load of={useApi<Range & { buckets: { t: number; count: number; warn: number; error: number }[] }>(path)} height={H}>{(d) => <Volume title={title} height={H - 20} range={d} buckets={d.buckets.map((b) => ({ t: b.t, rest: b.count - b.warn - b.error, warn: b.warn, error: b.error }))} series={[{ key: 'error', name: 'errors', color: 'var(--bad-fill)' }, { key: 'warn', name: 'warnings', color: 'var(--warn)' }, { key: 'rest', name: 'other lines', color: 'var(--bar)' }]} />}</Load></div>
function Ends({ title, service, path }: { title: string; service: string; path: string }) {
  const r = useApi<{ endpoints: Red[] }>(path)
  return <div><h3>{title}</h3><Load of={r} height={H}>{(d) => { const l = [...d.endpoints].sort((a, b) => b.p95 - a.p95).slice(0, 6); return l.length ? <ul className="bars">{l.map((e) => <li key={e.op}><Link className="clip" href={`/services/${query({ name: service, op: e.op })}`}>{e.op}</Link><span className="num">{dur(e.p95)}</span><i style={{ width: `${(100 * e.p95) / l[0]!.p95}%` }} /></li>)}</ul> : <p className="muted">No requests in this period.</p> }}</Load></div>
}
function MetricPanel({ p, title, path }: { p: PanelDef; title: string; path: string }) {
  const r = useApi<Range & { series: MetricSeries[] }>(path)
  return <Load of={r} height={H}>{(d) => { const s = d.series[0]; return s ? <TimeChart title={title} range={d} height={H} binary={s.unit === 'By'} format={show(s)} series={lines(d.series, s.type === 'histogram' ? 'p95' : 'avg')} /> : <div><h3>{p.metric}</h3><p className="muted">No values in this period.</p></div> }}</Load>
}

function Editor({ p: start, fresh, onClose, onSave }: { p: PanelDef; fresh: boolean; onClose: () => void; onSave: (p: PanelDef) => void }) {
  const { q } = useTime()
  const [p, setP] = useState(start)
  const ends = useApi<{ endpoints: Red[] }>(`endpoints${query(q)}`, { live: false })
  const metrics = useApi<{ metrics: Metric[] }>('metrics', { live: false })
  const set = (x: Partial<PanelDef>) => setP((o) => ({ ...o, ...x }))
  const list = ends.data?.endpoints ?? [], services = [...new Set([...list.map((e) => e.service), p.service])].filter(Boolean).sort()
  const ops = [...new Set([...list.filter((e) => e.service === p.service).map((e) => e.op ?? ''), p.op])].filter(Boolean).sort()
  const needs = !['note', 'metric', 'volume'].includes(p.kind)
  return (
    <Dialog title={fresh ? 'Add panel' : 'Edit panel'} onClose={onClose}>
      <form className="form" onSubmit={(e) => { e.preventDefault(); onSave(p) }}>
        <div className="two">
          <label className="field"><span>Shows</span><select autoFocus value={p.kind} onChange={(e) => set({ kind: e.target.value as Kind, ...(e.target.value === 'stat' ? { w: 3 } : {}) })}>{Object.entries(KINDS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>
          <label className="field"><span>Title</span><input value={p.title} maxLength={100} placeholder={nameOf({ ...p, title: '' })} onChange={(e) => set({ title: e.target.value })} /></label>
          {p.kind === 'metric' && <label className="field"><span>Metric</span><select required value={p.metric} onChange={(e) => set({ metric: e.target.value })}><option value="" disabled>Choose one</option>{metrics.data?.metrics.map((m) => <option key={m.name}>{m.name}</option>)}</select></label>}
          {p.kind !== 'note' && <label className="field"><span>Service</span><select required={needs} value={p.service} onChange={(e) => set({ service: e.target.value, op: '' })}><option value="" disabled={needs}>{needs ? 'Choose one' : 'Every service'}</option>{services.map((s) => <option key={s}>{s}</option>)}</select></label>}
          {['latency', 'rate', 'errors', 'spread', 'stat'].includes(p.kind) && <label className="field"><span>Endpoint</span><select value={p.op} onChange={(e) => set({ op: e.target.value })}><option value="">All of them together</option>{ops.map((o) => <option key={o}>{o}</option>)}</select></label>}
          {p.kind === 'stat' && <label className="field"><span>Number</span><select value={p.stat} onChange={(e) => set({ stat: e.target.value as PanelDef['stat'] })}>{Object.entries(STATS).map(([k, n]) => <option key={k} value={k}>{n}</option>)}</select></label>}
        </div>
        {p.kind === 'note' && <label className="field"><span>Text</span><textarea rows={5} required maxLength={2000} value={p.text} onChange={(e) => set({ text: e.target.value })} /></label>}
        <div className="row end"><button type="button" className="btn" onClick={onClose}>Cancel</button><button className="btn primary">{fresh ? 'Add' : 'Done'}</button></div>
      </form>
    </Dialog>
  )
}
