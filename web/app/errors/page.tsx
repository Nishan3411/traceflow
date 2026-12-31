'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { CountBars } from '@/components/charts'
import { traceHref } from '@/components/tracelist'
import { Code, Empty, Head, Load, Panel, Seg, Service, Stats, Table, useSay } from '@/components/ui'
import { call, query, useApi, useLive } from '@/lib/api'
import { ago, num, stamp } from '@/lib/format'
import { useTime } from '@/lib/time'
import type { ErrorGroup, Range } from '@/lib/types'

export default function Page() {
  const id = useSearchParams().get('id')
  return id ? <Detail id={id} /> : <List />
}

const Status = ({ e }: { e: ErrorGroup }) => <span className="row" style={{ gap: 8 }}><span className={`tag ${e.status === 'resolved' ? 'ok' : ''}`}>{e.status}</span>{e.regressed && <span className="tag warn">came back</span>}</span>

function useStatus(reload: () => void) {
  const say = useSay()
  const set = (e: ErrorGroup, status: string, undo = true) => call('PATCH', `errors/${encodeURIComponent(e.fingerprint)}`, { status }).then(() => { reload(); say(`${e.type || 'Error'} is ${status}.`, undo ? () => set({ ...e, status: status as ErrorGroup['status'] }, e.status, false) : undefined) }, (x) => say(x.message))
  return set
}

function List() {
  const { q: when } = useTime()
  const q = useSearchParams()
  const router = useRouter()
  const { user } = useLive()
  const status = q.get('status') ?? 'open'
  const r = useApi<Range & { errors: ErrorGroup[] }>(`errors${query({ ...when, status: status === 'all' ? '' : status })}`)
  const change = useStatus(r.reload)
  return (
    <div className="stack">
      <Head title="Errors" lead="Exceptions of the same type from the same place are one entry. A resolved one opens again if it comes back.">
        <Seg label="Status" value={status} options={[['open', 'Open'], ['resolved', 'Resolved'], ['ignored', 'Ignored'], ['all', 'All']]} onChange={(s) => router.replace(`/errors/${query({ status: s === 'open' ? '' : s })}`)} />
      </Head>
      <Load of={r} height={300}>
        {(d) => d.errors.length ? <Table caption="Error groups" file="errors" rows={d.errors} id={(e) => e.fingerprint} initial="last" columns={[
          { key: 'e', label: 'Error', sort: (e) => e.type, cell: (e) => <><Link href={`/errors/${query({ id: e.fingerprint })}`}><b>{e.type || 'Error'}</b></Link><span className="clip muted">{e.message}</span></> },
          { key: 's', label: 'Service', hide: 's', sort: (e) => e.service, cell: (e) => <><Service name={e.service} /><div className="muted">{e.op}</div></> },
          { key: 'spark', label: 'In this period', hide: 'm', cell: (e) => <CountBars range={d} points={e.spark ?? []} label={`${e.in_range} in this period`} /> },
          { key: 'in', label: 'Count', num: true, sort: (e) => e.in_range ?? 0, cell: (e) => num(e.in_range ?? 0) },
          { key: 'all', label: 'All time', num: true, hide: 'm', sort: (e) => e.count, cell: (e) => num(e.count) },
          { key: 'first', label: 'First seen', num: true, hide: 'm', sort: (e) => e.first_seen_ns, cell: (e) => ago(e.first_seen_ns / 1e6) },
          { key: 'last', label: 'Last seen', num: true, sort: (e) => e.last_seen_ns, cell: (e) => ago(e.last_seen_ns / 1e6) },
          ...(status !== 'open' || d.errors.some((e) => e.regressed) ? [{ key: 'st', label: 'Status', hide: 's' as const, cell: (e: ErrorGroup) => <Status e={e} /> }] : []),
          ...(user.role === 'admin' ? [{ key: 'do', label: '', num: true, hide: 's' as const, cell: (e: ErrorGroup) => e.status === 'open' ? <button className="btn quiet" onClick={() => change(e, 'resolved')}>Resolve</button> : <button className="btn quiet" onClick={() => change(e, 'open')}>Reopen</button> }] : []),
        ]} /> : <Empty title={status === 'open' ? 'No open errors in this period' : 'Nothing here in this period'} />}
      </Load>
    </div>
  )
}

function Detail({ id }: { id: string }) {
  const { user } = useLive()
  const r = useApi<{ error: ErrorGroup }>(`errors/${encodeURIComponent(id)}`)
  const set = useStatus(r.reload)
  if (r.error?.status === 404) return <Empty page title="This error does not exist"><Link className="btn" href="/errors/">All errors</Link></Empty>
  return (
    <Load of={r} height={300}>
      {({ error: e }) => (
        <div className="stack">
          <Head title={e.type || 'Error'} crumbs={[['Errors', '/errors/'], [e.service, `/services/${query({ name: e.service, tab: 'errors' })}`]]} lead={e.message}>
            {e.sample_trace && <Link className="btn" href={traceHref(e.sample_trace)}>Open an example</Link>}
            {user.role === 'admin' && <>
              {e.status === 'open' && <button className="btn" onClick={() => set(e, 'ignored')}>Ignore</button>}
              {e.status !== 'open' && <button className="btn" onClick={() => set(e, 'open')}>Reopen</button>}
              {e.status !== 'resolved' && <button className="btn primary" onClick={() => set(e, 'resolved')}>Resolve</button>}
            </>}
          </Head>
          <Stats items={[['Occurrences', num(e.count)], ['First seen', <small key="f">{stamp(e.first_seen_ns / 1e6)}</small>, ago(e.first_seen_ns / 1e6)], ['Last seen', <small key="l">{stamp(e.last_seen_ns / 1e6)}</small>, ago(e.last_seen_ns / 1e6)], ['Status', <small key="s"><Status e={e} /></small>], ['Endpoint', <small key="o">{e.op || 'none'}</small>]]} />
          <Panel title="Where it was thrown">{e.stack ? <Code text={e.stack} name="Stack trace" /> : <p className="muted">It was recorded without a stack trace.</p>}</Panel>
        </div>
      )}
    </Load>
  )
}
