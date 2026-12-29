'use client'

import { useRouter, useSearchParams } from 'next/navigation'
import { RootCauseView } from '@/components/rootcause'
import { Empty, Load } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import type { Red, RootCause } from '@/lib/types'

export default function Page() {
  const { range } = useLive()
  const q = useSearchParams()
  const router = useRouter()
  const service = q.get('service') ?? '', op = q.get('op') ?? ''
  const all = useApi<{ endpoints: Red[] }>(`endpoints?range=${range}`)
  const r = useApi<{ result: RootCause }>(service && op ? `rootcause${query({ range, service, op })}` : null, { live: false })
  const choices = (all.data?.endpoints ?? []).map((e) => ({ service: e.service, op: e.op ?? '' }))
  if (op && !choices.some((c) => c.service === service && c.op === op)) choices.push({ service, op })
  choices.sort((a, b) => a.service.localeCompare(b.service) || a.op.localeCompare(b.op))
  return (
    <div className="stack">
      <div><h1>Compare with before</h1><p className="muted">Takes one endpoint and compares the last {range} with the {range} before it, to show where the difference in response time was spent.</p></div>
      <label className="field" style={{ maxWidth: 460 }}><span>Endpoint</span>
        <select value={op ? JSON.stringify([service, op]) : ''} onChange={(e) => { const [s, o] = JSON.parse(e.target.value); router.replace(`/compare/${query({ service: s, op: o })}`) }}>
          <option value="" disabled>Choose an endpoint</option>
          {choices.map((c) => <option key={c.service + c.op} value={JSON.stringify([c.service, c.op])}>{c.service}: {c.op}</option>)}
        </select>
      </label>
      {service && op ? <Load of={r} height={300}>{(d) => <RootCauseView result={d.result} />}</Load> : <div className="panel"><Empty title="Choose an endpoint to compare">Alerts on response time come with this comparison already made.</Empty></div>}
    </div>
  )
}
