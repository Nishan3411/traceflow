'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { CountBars } from '@/components/charts'
import { Empty, Failure, Load, Panel, Service, Stats, Table } from '@/components/ui'
import { call, query, useApi, useLive } from '@/lib/api'
import { ago, num, stamp } from '@/lib/format'
import type { ErrorGroup, Range } from '@/lib/types'

export default function Page() {
  const id = useSearchParams().get('id')
  return id ? <Detail id={id} /> : <List />
}

function Status({ e }: { e: ErrorGroup }) {
  return <span className="row" style={{ gap: 5 }}><span className={`tag ${e.status === 'resolved' ? 'good' : ''}`}>{e.status}</span>{e.regressed && <span className="tag warn">came back</span>}</span>
}

function List() {
  const { range } = useLive()
  const q = useSearchParams()
  const router = useRouter()
  const status = q.get('status') ?? 'open'
  const r = useApi<Range & { errors: ErrorGroup[] }>(`errors${query({ range, status: status === 'all' ? '' : status })}`)
  return (
    <div className="stack">
      <h1>Errors</h1>
      <div className="seg" role="group" aria-label="Status" style={{ justifySelf: 'start' }}>
        {['open', 'resolved', 'ignored', 'all'].map((s) => <button key={s} aria-pressed={s === status} onClick={() => router.replace(`/errors/${query({ status: s })}`)}>{s}</button>)}
      </div>
      <Load of={r} height={300}>
        {(d) => (
          <div className="panel">
            {d.errors.length ? <Table caption="Error groups" rows={d.errors} id={(e) => e.fingerprint} initial="last" columns={[
              { key: 'e', label: 'Error', cell: (e) => <div style={{ minWidth: 220 }}><Link href={`/errors/${query({ id: e.fingerprint })}`}><strong style={{ fontWeight: 600 }}>{e.type || 'Error'}</strong></Link><span className="clip muted">{e.message}</span></div> },
              { key: 's', label: 'Service', sort: (e) => e.service, cell: (e) => <div><Service name={e.service} /><div className="muted">{e.op}</div></div> },
              { key: 'spark', label: 'In this period', cell: (e) => <CountBars range={d} points={e.spark ?? []} label={`${e.in_range} in this period`} /> },
              { key: 'in', label: 'Count', num: true, sort: (e) => e.in_range ?? 0, cell: (e) => num(e.in_range ?? 0) },
              { key: 'all', label: 'All time', num: true, sort: (e) => e.count, cell: (e) => num(e.count) },
              { key: 'first', label: 'First seen', num: true, sort: (e) => e.first_seen_ns, cell: (e) => ago(e.first_seen_ns / 1e6) },
              { key: 'last', label: 'Last seen', num: true, sort: (e) => e.last_seen_ns, cell: (e) => ago(e.last_seen_ns / 1e6) },
              { key: 'st', label: 'Status', cell: (e) => <Status e={e} /> },
            ]} /> : <Empty title={status === 'open' ? 'No open errors in this period' : 'Nothing here in this period'} />}
          </div>
        )}
      </Load>
    </div>
  )
}

function Detail({ id }: { id: string }) {
  const { user } = useLive()
  const r = useApi<{ error: ErrorGroup }>(`errors/${encodeURIComponent(id)}`)
  const [failed, setFailed] = useState('')
  const set = (status: string) => call('PATCH', `errors/${encodeURIComponent(id)}`, { status }).then(() => { setFailed(''); r.reload() }, (e) => setFailed(e.message))
  if (r.error?.status === 404) return <div className="panel"><Empty title="This error group does not exist"><Link href="/errors/">All errors</Link></Empty></div>
  return (
    <Load of={r} height={300}>
      {({ error: e }) => (
        <div className="stack">
          <div className="row between">
            <div><p><Link href="/errors/">Errors</Link></p><h1>{e.type || 'Error'}</h1><p>{e.message}</p></div>
            {user?.role === 'admin' && (
              <div className="row">
                {e.status !== 'resolved' && <button className="btn primary" onClick={() => set('resolved')}>Resolve</button>}
                {e.status === 'open' && <button className="btn" onClick={() => set('ignored')}>Ignore</button>}
                {e.status !== 'open' && <button className="btn" onClick={() => set('open')}>Reopen</button>}
              </div>
            )}
          </div>
          {failed && <Failure message={failed} />}
          <Stats items={[['Occurrences', num(e.count)], ['First seen', <small key="f">{stamp(e.first_seen_ns / 1e6)}</small>], ['Last seen', <small key="l">{stamp(e.last_seen_ns / 1e6)}</small>], ['Status', <Status key="s" e={e} />]]} />
          <Panel title="Where"><div className="row"><Service name={e.service} /><span className="mono">{e.op}</span>{e.sample_trace && <Link className="btn" href={`/traces/${query({ id: e.sample_trace })}`}>Open an example trace</Link>}</div></Panel>
          <Panel title="Stack trace">{e.stack ? <pre>{e.stack}</pre> : <p className="muted">The error was recorded without a stack trace.</p>}</Panel>
        </div>
      )}
    </Load>
  )
}
