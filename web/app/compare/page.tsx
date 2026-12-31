'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { Histogram, type Spread } from '@/components/charts'
import { RootCauseView } from '@/components/rootcause'
import { Empty, Head, Load, Panel } from '@/components/ui'
import { query, useApi } from '@/lib/api'
import { dur, stamp } from '@/lib/format'
import { parse } from '@/lib/span'
import { useTime } from '@/lib/time'
import type { Red, RootCause } from '@/lib/types'

const BACK: [string, string][] = [['', 'the period just before'], ['3600000', 'an hour earlier'], ['86400000', 'a day earlier'], ['604800000', 'a week earlier']]

export default function Page() {
  const { q: when } = useTime()
  const q = useSearchParams()
  const router = useRouter()
  const service = q.get('service') ?? '', op = q.get('op') ?? '', back = q.get('back') ?? ''
  // The comparison stays as it is until the period changes, so that it can be read.
  const [opened] = useState(() => Date.now())
  const to = when.to ?? opened, len = parse(when.range)!, bt = back ? to - Number(back) : to - len
  const all = useApi<{ endpoints: Red[] }>(`endpoints${query(when)}`)
  const on = service && op
  const r = useApi<{ result: RootCause }>(on ? `rootcause${query({ range: when.range, to, service, op, baseline_from: bt - len, baseline_to: bt })}` : null, { live: false })
  const now = useApi<Spread>(on ? `distribution${query({ range: when.range, to, service, op })}` : null, { live: false })
  const before = useApi<Spread>(on ? `distribution${query({ range: when.range, to: bt, service, op })}` : null, { live: false })
  const list = (all.data?.endpoints ?? []).map((e) => ({ service: e.service, op: e.op ?? '' }))
  if (op && !list.some((c) => c.service === service && c.op === op)) list.push({ service, op })
  list.sort((a, b) => a.service.localeCompare(b.service) || a.op.localeCompare(b.op))
  const set = (x: Record<string, string>) => router.replace(`/compare/${query({ service, op, back, ...x })}`)
  return (
    <div className="stack">
      <Head title="Compare" lead={<>One endpoint in the last {when.range} of the strip above, against the same length of time before it.</>} />
      <div className="row">
        <select aria-label="Endpoint" value={op ? JSON.stringify([service, op]) : ''} onChange={(e) => { const [service, op] = JSON.parse(e.target.value); set({ service, op }) }}>
          <option value="" disabled>Choose an endpoint</option>
          {[...new Set(list.map((c) => c.service))].map((s) => <optgroup key={s} label={s}>{list.filter((c) => c.service === s).map((c) => <option key={c.op} value={JSON.stringify([s, c.op])}>{c.op}</option>)}</optgroup>)}
        </select>
        <span className="muted">against</span>
        <select aria-label="Compared with" value={back} onChange={(e) => set({ back: e.target.value })}>{BACK.map(([v, n]) => <option key={v} value={v} disabled={!!v && Number(v) < len}>{n}</option>)}</select>
        {on && <span className="hint">{stamp(bt - len)} to {stamp(bt)}</span>}
      </div>
      {on ? <Load of={r} height={300}>{(d) => <div className="stack">
        <RootCauseView result={d.result} />
        {!!now.data?.count && <Panel title="How response times are spread" hint={<><i className="dot" style={{ background: 'var(--q-2)' }} />now <i className="key" style={{ borderColor: 'var(--ink)', marginLeft: 12 }} />before</>}><Histogram now={now.data} before={before.data} format={dur} /></Panel>}
      </div>}</Load> : <Empty title="Choose an endpoint"><p>Alerts on response time come with this comparison already made.</p></Empty>}
    </div>
  )
}
