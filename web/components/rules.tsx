'use client'

import { useState } from 'react'
import { call, useApi, useLive } from '@/lib/api'
import type { Rule } from '@/lib/types'
import { Confirm, Dialog, Failure, Load, Menu, SeverityTag, Table, useSay } from './ui'

const NEW: Rule = { id: 0, name: '', enabled: true, kind: 'threshold', metric: 'p95', service: '', op: '', compare: '>', threshold: 500, window_s: 60, min_count: 10, for_s: 60, resolve_s: 60, severity: 'warning' }
const LABEL: Record<string, string> = { p50: 'p50 response time', p95: 'p95 response time', p99: 'p99 response time', mean: 'Mean response time', error_rate: 'Error rate', request_rate: 'Requests per second', latency: 'Response time', traffic: 'Traffic drop' }

function describe(r: Rule): string {
  const where = [r.service || (r.metric.startsWith('system.') ? 'any host' : 'any service'), r.op].filter(Boolean).join(' ')
  if (r.metric === 'traffic' && r.kind === 'anomaly') return `Requests to ${where} fall far below their own recent baseline`
  if (r.kind === 'anomaly') return `${LABEL[r.metric]} of ${where} departs from its own recent baseline`
  const v = r.metric === 'error_rate' || r.metric.endsWith('utilization') ? `${+(100 * (r.threshold ?? 0)).toFixed(2)}%` : ['p50', 'p95', 'p99', 'mean'].includes(r.metric) ? `${r.threshold} ms` : r.threshold
  return `${LABEL[r.metric] ?? r.metric} of ${where} ${r.compare === '<' ? 'below' : 'above'} ${v} over ${r.window_s} s${r.for_s ? `, for ${r.for_s} s` : ''}`
}

export function Rules() {
  const { user } = useLive()
  const say = useSay()
  const r = useApi<{ rules: Rule[] }>('rules', { live: false })
  const [edit, setEdit] = useState<Rule | null>(null)
  const [gone, setGone] = useState<Rule | null>(null)
  const admin = user.role === 'admin'
  const act = (p: Promise<unknown>, done: string, undo?: () => void) => p.then(() => { r.reload(); say(done, undo) }, (e) => say(e.message))
  const flip = (x: Rule, undo = true) => act(call('PUT', `rules/${x.id}`, { ...x, enabled: !x.enabled }), `${x.name} is ${x.enabled ? 'off' : 'on'}.`, undo ? () => flip({ ...x, enabled: !x.enabled }, false) : undefined)
  return (
    <>
      {admin ? <div><button className="btn primary" onClick={() => setEdit(NEW)}>New rule</button></div> : <p className="muted">Only administrators can change rules.</p>}
      <Load of={r}>
        {(d) => <Table caption="Alert rules" rows={d.rules} id={(x) => String(x.id)} columns={[
          { key: 'e', label: 'On', cell: (x) => <input type="checkbox" checked={x.enabled} disabled={!admin} aria-label={`${x.name} is on`} onChange={() => flip(x)} /> },
          { key: 'n', label: 'Rule', sort: (x) => x.name, cell: (x) => <><b>{x.name}</b><div className="muted">{describe(x)}</div></> },
          { key: 'k', label: 'Kind', hide: 'm', sort: (x) => x.kind, cell: (x) => (x.kind === 'anomaly' ? 'departure from normal' : 'fixed limit') },
          { key: 's', label: 'Severity', hide: 's', cell: (x) => <SeverityTag severity={x.severity} /> },
          ...(admin ? [{ key: 'a', label: '', num: true, cell: (x: Rule) => <Menu label={`Actions for ${x.name}`} items={[['Edit', () => setEdit(x)], ['Copy', () => setEdit({ ...x, id: 0, name: `${x.name} (copy)` })], ['Delete', () => setGone(x), 'bad']]} /> }] : []),
        ]} />}
      </Load>
      {edit && <Editor rule={edit} close={(saved) => { setEdit(null); if (saved) { r.reload(); say('Rule saved.') } }} />}
      {gone && <Confirm title={`Delete “${gone.name}”?`} text="Its past alerts stay. The rule itself cannot be brought back." verb="Delete rule" onClose={() => setGone(null)} onYes={() => act(call('DELETE', `rules/${gone.id}`), 'Rule deleted.')} />}
    </>
  )
}

function Editor({ rule, close }: { rule: Rule; close: (saved: boolean) => void }) {
  const [r, setR] = useState(rule)
  const [error, setError] = useState('')
  const set = (p: Partial<Rule>) => setR((x) => ({ ...x, ...p }))
  const n = (k: 'threshold' | 'window_s' | 'min_count' | 'for_s' | 'resolve_s') => ({ type: 'number', min: 0, step: k === 'threshold' ? 'any' : 1, required: true, value: r[k] ?? 0, onChange: (e: React.ChangeEvent<HTMLInputElement>) => set({ [k]: e.target.valueAsNumber || 0 }) }) as const
  const anomaly = r.kind === 'anomaly'
  const custom = !anomaly && !(r.metric in LABEL && !['latency', 'traffic'].includes(r.metric))
  const save = (e: React.FormEvent) => {
    e.preventDefault()
    const { id, ...body } = r
    const out = anomaly ? { ...body, compare: undefined, threshold: undefined, window_s: undefined, min_count: undefined } : body
    call(id ? 'PUT' : 'POST', id ? `rules/${id}` : 'rules', out).then(() => close(true), (x) => setError(x.message))
  }
  return (
    <Dialog title={rule.id ? 'Edit rule' : 'New rule'} onClose={() => close(false)}>
      <form className="form" onSubmit={save}>
        {error && <Failure message={error} />}
        <label className="field"><span>Name</span><input value={r.name} required maxLength={100} autoFocus onChange={(e) => set({ name: e.target.value })} /></label>
        <div className="two">
          <label className="field"><span>Kind</span><select value={r.kind} onChange={(e) => set(e.target.value === 'anomaly' ? { kind: 'anomaly', metric: 'latency' } : { ...NEW, id: r.id, name: r.name, service: r.service, op: r.op, severity: r.severity })}><option value="threshold">Fixed limit</option><option value="anomaly">Departure from normal</option></select></label>
          <label className="field"><span>Measure</span>
            <select value={custom ? 'custom' : r.metric} onChange={(e) => set({ metric: e.target.value === 'custom' ? 'system.cpu.utilization' : e.target.value })}>
              {(anomaly ? ['latency', 'error_rate', 'traffic'] : ['p50', 'p95', 'p99', 'mean', 'error_rate', 'request_rate']).map((m) => <option key={m} value={m}>{LABEL[m]}</option>)}
              {!anomaly && <option value="custom">Any stored metric</option>}
            </select>
          </label>
        </div>
        {custom && <label className="field"><span>Metric name</span><input value={r.metric} required onChange={(e) => set({ metric: e.target.value })} /></label>}
        <div className="two">
          <label className="field"><span>Service</span><input value={r.service} placeholder="Any" onChange={(e) => set({ service: e.target.value })} /></label>
          {!custom && <label className="field"><span>Endpoint</span><input value={r.op} placeholder="Any" onChange={(e) => set({ op: e.target.value })} /></label>}
        </div>
        {!anomaly && (
          <div className="two">
            <label className="field"><span>Fires when</span><select value={r.compare} onChange={(e) => set({ compare: e.target.value })}><option value=">">above the limit</option><option value="<">below the limit</option></select></label>
            <label className="field"><span>Limit</span><input {...n('threshold')} /><small>{r.metric === 'error_rate' ? 'A fraction: 0.05 is 5%.' : ['p50', 'p95', 'p99', 'mean'].includes(r.metric) ? 'Milliseconds.' : 'In the unit of the metric.'}</small></label>
            <label className="field"><span>Measured over (s)</span><input {...n('window_s')} min={1} /></label>
            {!custom && <label className="field"><span>Fewest requests</span><input {...n('min_count')} /><small>Fewer than this are not judged.</small></label>}
          </div>
        )}
        <p className="says"><span className="muted">In words:</span> {describe(r)}</p>
        <div className="two">
          <label className="field"><span>Must hold for (s)</span><input {...n('for_s')} /></label>
          <label className="field"><span>Resolves after (s)</span><input {...n('resolve_s')} /></label>
          <label className="field"><span>Severity</span><select value={r.severity} onChange={(e) => set({ severity: e.target.value as Rule['severity'] })}><option>info</option><option>warning</option><option>critical</option></select></label>
        </div>
        <div className="row end"><button type="button" className="btn" onClick={() => close(false)}>Cancel</button><button className="btn primary">Save rule</button></div>
      </form>
    </Dialog>
  )
}
