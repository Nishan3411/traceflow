'use client'

import { useState } from 'react'
import { Empty, Failure, Load, Panel, Stats, Table } from '@/components/ui'
import { call, useApi, useLive } from '@/lib/api'
import { bytes, num, stamp, words } from '@/lib/format'
import type { Key, Status, User } from '@/lib/types'

const LABELS: [string, string][] = [['bucket', 'Finest interval'], ['span_retention', 'Traces kept for'], ['log_retention', 'Logs kept for'], ['hour_rollups', 'Hourly totals kept for'], ['max_db_mb', 'Size limit in MB, 0 is none'], ['eval_interval', 'Rules checked every'], ['grpc', 'OTLP/gRPC address']]

export default function Page() {
  const { user } = useLive()
  const s = useApi<Status>('status')
  return (
    <div className="stack">
      <h1>Settings</h1>
      <Load of={s} height={200}>
        {(d) => (
          <div className="stack">
            <Stats items={[['Spans', num(d.stats.spans)], ['Traces', num(d.stats.traces)], ['Log lines', num(d.stats.logs)], ['Metric series', num(d.stats.series)], ['On disk', bytes(d.stats.bytes)], ['Waiting to be written', num(d.stats.queued)]]} />
            <Panel title="Configuration" hint={`Version ${d.version}. Set by environment variables when the server starts.`}>
              <dl className="kv" style={{ fontSize: 14 }}>
                {LABELS.map(([k, l]) => [<dt key={k}>{l}</dt>, <dd key={`${k}v`}>{words(String(d.settings[k]))}</dd>])}
                <dt>Alerts are sent to</dt><dd>{d.channels?.length ? d.channels.join(', ') : 'nowhere, only shown here'}</dd>
                <dt>Explanations</dt><dd>{d.claude ? 'Claude, with a local template if it cannot be reached' : 'local template, no AI key is set'}</dd>
              </dl>
            </Panel>
          </div>
        )}
      </Load>
      {user?.role === 'admin' ? <><Keys /><Users /></> : <p className="muted">Keys and users are managed by administrators.</p>}
    </div>
  )
}

function Keys() {
  const r = useApi<{ keys: Key[] }>('keys', { live: false })
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const add = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, f = new FormData(form)
    call<{ secret: string }>('POST', 'keys', { name: f.get('name'), scope: f.get('scope') }).then((d) => { setSecret(d.secret); setError(''); form.reset(); r.reload() }, (x) => setError(x.message))
  }
  return (
    <Panel title="Keys" hint="Ingest keys send telemetry. Read keys query the API. Only a hash is stored." flush>
      <div style={{ padding: '4px 14px 12px' }} className="stack">
        {error && <Failure message={error} />}
        {secret && <div className="notice" role="status"><div>Copy this key now, it is not shown again: <code style={{ overflowWrap: 'anywhere', userSelect: 'all' }}>{secret}</code></div></div>}
        <form className="row" onSubmit={add}>
          <input className="inline-input" name="name" aria-label="Name of the key" placeholder="Name of the key" required maxLength={100} />
          <select className="inline-select" name="scope" aria-label="Scope"><option value="ingest">ingest</option><option value="read">read</option></select>
          <button className="btn">Create key</button>
        </form>
      </div>
      <Load of={r} height={80}>{(d) => d.keys.length ? <Table caption="Keys" rows={d.keys} id={(k) => String(k.id)} columns={[
        { key: 'n', label: 'Name', cell: (k) => k.name }, { key: 's', label: 'Scope', cell: (k) => k.scope }, { key: 'p', label: 'Starts with', cell: (k) => <code>{k.prefix}</code> }, { key: 'c', label: 'Created', cell: (k) => stamp(k.created * 1000) },
        { key: 'x', label: '', num: true, cell: (k) => <button className="btn danger" aria-label={`Delete key ${k.name}`} onClick={() => window.confirm(`Delete the key "${k.name}"? Whatever uses it stops working at once.`) && call('DELETE', `keys/${k.id}`).then(r.reload, (e) => setError(e.message))}>Delete</button> },
      ]} /> : <Empty title="No keys yet" />}</Load>
    </Panel>
  )
}

function Users() {
  const { user } = useLive()
  const r = useApi<{ users: User[] }>('users', { live: false })
  const [msg, setMsg] = useState<{ ok?: string; error?: string }>({})
  const add = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, f = new FormData(form)
    call('POST', 'users', { name: f.get('name'), password: f.get('password'), role: f.get('role') }).then(() => { setMsg({ ok: `Saved ${f.get('name')}.` }); form.reset(); r.reload() }, (x) => setMsg({ error: x.message }))
  }
  return (
    <Panel title="Users" hint="Saving an existing name sets a new password and signs that user out." flush>
      <div style={{ padding: '4px 14px 12px' }} className="stack">
        {msg.error && <Failure message={msg.error} />}
        {msg.ok && <p role="status">{msg.ok}</p>}
        <form className="row" onSubmit={add}>
          <input className="inline-input" name="name" aria-label="User name" placeholder="User name" autoComplete="off" required />
          <input className="inline-input" name="password" type="password" aria-label="Password" placeholder="Password, 10 or more characters" autoComplete="new-password" required style={{ width: 260 }} />
          <select className="inline-select" name="role" aria-label="Role"><option value="viewer">viewer</option><option value="admin">admin</option></select>
          <button className="btn">Save user</button>
        </form>
      </div>
      <Load of={r} height={80}>{(d) => <Table caption="Users" rows={d.users} id={(u) => String(u.id)} columns={[
        { key: 'n', label: 'Name', cell: (u) => u.name }, { key: 'r', label: 'Role', cell: (u) => u.role },
        { key: 'x', label: '', num: true, cell: (u) => u.name !== user?.name && <button className="btn danger" aria-label={`Delete user ${u.name}`} onClick={() => window.confirm(`Delete the user "${u.name}"?`) && call('DELETE', `users/${u.id}`).then(r.reload, (e) => setMsg({ error: e.message }))}>Delete</button> },
      ]} />}</Load>
    </Panel>
  )
}
