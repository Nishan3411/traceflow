'use client'

import { useState } from 'react'
import { Code, Confirm, Failure, Head, Load, Panel, Seg, Stats, Table, useSay } from '@/components/ui'
import { call, useApi, useLive } from '@/lib/api'
import { bytes, num, stamp, words, zoneName } from '@/lib/format'
import { PREFIX, setPrefs, useStored } from '@/lib/store'
import type { Key, Status, User } from '@/lib/types'

const LABELS: [string, string][] = [['bucket', 'Finest interval'], ['span_retention', 'Traces kept for'], ['log_retention', 'Logs kept for'], ['hour_rollups', 'Hourly totals kept for'], ['max_db_mb', 'Size limit in MB, 0 is none'], ['eval_interval', 'Rules checked every'], ['grpc', 'OTLP/gRPC address']]

export default function Page() {
  const { user } = useLive()
  const s = useApi<Status>('status')
  return (
    <div className="stack">
      <Head title="Settings" />
      <Look />
      <Load of={s} height={200}>
        {(d) => (
          <div className="stack">
            <Panel title="Stored"><Stats items={[['Spans', num(d.stats.spans)], ['Traces', num(d.stats.traces)], ['Log lines', num(d.stats.logs)], ['Metric series', num(d.stats.series)], ['On disk', bytes(d.stats.bytes)], ['Waiting to be written', num(d.stats.queued)]]} /></Panel>
            <Panel title="Server" hint={`Version ${d.version}. Set by environment variables when the server starts.`}>
              <dl className="kv narrow">
                {LABELS.map(([k, l]) => <div key={k}><dt>{l}</dt><dd>{words(String(d.settings[k]))}</dd></div>)}
                <div><dt>Alerts are sent to</dt><dd>{d.channels?.length ? d.channels.join(', ') : 'nowhere, only shown here'}</dd></div>
                <div><dt>Explanations</dt><dd>{d.claude ? 'Claude, with a local template if it cannot be reached' : 'local template, because no AI key is set'}</dd></div>
              </dl>
            </Panel>
          </div>
        )}
      </Load>
      {user.role === 'admin' ? <><Keys /><Users /></> : <p className="muted">Keys and users are managed by administrators.</p>}
    </div>
  )
}

function Look() {
  const [p] = useStored('prefs')
  const [ask, setAsk] = useState(false)
  return (
    <Panel title="Your view" hint="Kept in this browser only." actions={<button className="btn quiet" onClick={() => setAsk(true)}>Reset</button>}>
      <div className="prefs">
        <div><span>Colours</span><Seg label="Colours" value={p.theme} options={[['dark', 'Dark'], ['light', 'Light'], ['system', 'As the system']]} onChange={(theme) => setPrefs({ theme })} /></div>
        <div><span>Clock <small className="muted">{zoneName()}</small></span><Seg label="Clock" value={p.zone} options={[['local', 'Local'], ['utc', 'UTC']]} onChange={(zone) => setPrefs({ zone })} /></div>
        <div><span>Rows of tables</span><Seg label="Rows of tables" value={p.dense ? 'y' : 'n'} options={[['n', 'Roomy'], ['y', 'Tight']]} onChange={(v) => setPrefs({ dense: v === 'y' })} /></div>
        <div><span>Moving dots on the map</span><Seg label="Moving dots on the map" value={p.motion ? 'y' : 'n'} options={[['y', 'On'], ['n', 'Off']]} onChange={(v) => setPrefs({ motion: v === 'y' })} /></div>
      </div>
      {ask && <Confirm title="Reset your view?" text="Colours, column widths and saved filters go back to how they were at first. Dashboards, rules and data on the server stay." verb="Reset" onClose={() => setAsk(false)} onYes={() => { for (const k of Object.keys(localStorage)) if (k.startsWith(PREFIX)) localStorage.removeItem(k); location.reload() }} />}
    </Panel>
  )
}

function Keys() {
  const say = useSay()
  const r = useApi<{ keys: Key[] }>('keys', { live: false })
  const [secret, setSecret] = useState('')
  const [error, setError] = useState('')
  const [gone, setGone] = useState<Key | null>(null)
  const add = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, f = new FormData(form)
    call<{ secret: string }>('POST', 'keys', { name: f.get('name'), scope: f.get('scope') }).then((d) => { setSecret(d.secret); setError(''); form.reset(); r.reload() }, (x) => setError(x.message))
  }
  return (
    <Panel title="Keys" hint="Ingest keys send data. Read keys ask the API. The server stores only a hash.">
      <div className="stack" style={{ gap: 12 }}>
        {error && <Failure message={error} />}
        {secret && <div role="status"><Code name="Copy it now. It is not shown again." text={secret} /></div>}
        <form className="row" onSubmit={add}>
          <input name="name" aria-label="Name of the key" placeholder="Name of the key" required maxLength={100} />
          <select name="scope" aria-label="Scope"><option value="ingest">ingest</option><option value="read">read</option></select>
          <button className="btn">Create key</button>
        </form>
        <Load of={r} height={80}>{(d) => d.keys.length ? <Table caption="Keys" rows={d.keys} id={(k) => String(k.id)} columns={[
          { key: 'n', label: 'Name', sort: (k) => k.name, cell: (k) => k.name }, { key: 's', label: 'Scope', sort: (k) => k.scope, cell: (k) => k.scope }, { key: 'p', label: 'Starts with', hide: 's', cell: (k) => <code>{k.prefix}</code> }, { key: 'c', label: 'Created', hide: 's', sort: (k) => k.created, cell: (k) => stamp(k.created * 1000) },
          { key: 'x', label: '', num: true, cell: (k) => <button className="btn quiet" aria-label={`Delete key ${k.name}`} onClick={() => setGone(k)}>Delete</button> },
        ]} /> : <p className="muted">No keys yet.</p>}</Load>
      </div>
      {gone && <Confirm title={`Delete the key “${gone.name}”?`} text="Whatever uses it stops working at once." verb="Delete key" onClose={() => setGone(null)} onYes={() => call('DELETE', `keys/${gone.id}`).then(() => { r.reload(); say('Key deleted.') }, (e) => setError(e.message))} />}
    </Panel>
  )
}

function Users() {
  const { user } = useLive()
  const say = useSay()
  const r = useApi<{ users: User[] }>('users', { live: false })
  const [error, setError] = useState('')
  const [gone, setGone] = useState<User | null>(null)
  const add = (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const form = e.currentTarget, f = new FormData(form)
    call('POST', 'users', { name: f.get('name'), password: f.get('password'), role: f.get('role') }).then(() => { setError(''); say(`Saved ${f.get('name')}.`); form.reset(); r.reload() }, (x) => setError(x.message))
  }
  return (
    <Panel title="Users" hint="Saving a name that exists sets a new password and signs that user out.">
      <div className="stack" style={{ gap: 12 }}>
        {error && <Failure message={error} />}
        <form className="row" onSubmit={add}>
          <input name="name" aria-label="User name" placeholder="User name" autoComplete="off" required />
          <input name="password" type="password" aria-label="Password" placeholder="Password, 10 or more characters" autoComplete="new-password" required className="wide-input" />
          <select name="role" aria-label="Role"><option value="viewer">viewer</option><option value="admin">admin</option></select>
          <button className="btn">Save user</button>
        </form>
        <Load of={r} height={80}>{(d) => <Table caption="Users" rows={d.users} id={(u) => String(u.id)} columns={[
          { key: 'n', label: 'Name', sort: (u) => u.name, cell: (u) => u.name }, { key: 'r', label: 'Role', sort: (u) => u.role, cell: (u) => u.role },
          { key: 'x', label: '', num: true, cell: (u) => u.name !== user.name && <button className="btn quiet" aria-label={`Delete user ${u.name}`} onClick={() => setGone(u)}>Delete</button> },
        ]} />}</Load>
      </div>
      {gone && <Confirm title={`Delete the user “${gone.name}”?`} text="They are signed out at once." verb="Delete user" onClose={() => setGone(null)} onYes={() => call('DELETE', `users/${gone.id}`).then(() => { r.reload(); say('User deleted.') }, (e) => setError(e.message))} />}
    </Panel>
  )
}
