'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useState } from 'react'
import { TimeChart } from '@/components/charts'
import { Empty, Head, Load, Seg, Table } from '@/components/ui'
import { Views } from '@/components/views'
import { query, useApi } from '@/lib/api'
import { num } from '@/lib/format'
import { type How, type Metric, label, lines, show } from '@/lib/metric'
import { useTime } from '@/lib/time'
import type { MetricSeries, Range } from '@/lib/types'

export default function Page() {
  const { q } = useTime()
  const p = useSearchParams()
  const router = useRouter()
  const [text, setText] = useState('')
  const names = useApi<{ metrics: Metric[] }>('metrics')
  const f = { name: p.get('name') ?? '', service: p.get('service') ?? '', how: (p.get('how') ?? '') as How | '' }
  const all = names.data?.metrics ?? []
  const m = all.find((x) => x.name === f.name) ?? all.find((x) => x.name === 'system.cpu.utilization') ?? all[0]
  const r = useApi<Range & { series: MetricSeries[] }>(m ? `metrics/query${query({ ...q, name: m.name, service: f.service })}` : null)
  const set = (x: Partial<typeof f>) => router.replace(`/explore/${query({ ...f, name: m?.name, ...x })}`, { scroll: false })
  const how: How = f.how || (m?.type === 'histogram' ? 'p95' : 'avg')
  return (
    <div className="stack">
      <Head title="Metrics" lead="Every measurement that a service or a machine has sent." />
      <Load of={names}>
        {() => !m ? <Empty title="No metric has arrived yet"><p>Any OpenTelemetry meter works.</p><Link className="btn" href="/integrations/">Connect a service</Link></Empty> : (
          <div className="explore">
            <div className="picker">
              <input type="search" aria-label="Find a metric" placeholder={`Find among ${all.length}`} value={text} onChange={(e) => setText(e.target.value)} />
              <ul aria-label="Metrics">{all.filter((x) => x.name.includes(text.trim().toLowerCase())).map((x) => <li key={x.name}><button aria-pressed={x === m} onClick={() => set({ name: x.name, service: '', how: '' })}><span className="mono">{x.name}</span><small>{x.type}{x.unit && !x.unit.startsWith('{') && x.unit !== '1' ? `, ${x.unit}` : ''}</small></button></li>)}</ul>
            </div>
            <div className="stack">
              <div className="row between">
                <h2 className="mono">{m.name}</h2>
                <div className="row">
                  {m.services.length > 1 && <select aria-label="Service" value={f.service} onChange={(e) => set({ service: e.target.value })}><option value="">Every service</option>{m.services.map((s) => <option key={s}>{s}</option>)}</select>}
                  {m.type !== 'sum' && <Seg label="Value of each point" value={how} options={m.type === 'histogram' ? [['p95', 'p95'], ['avg', 'Mean'], ['max', 'Highest']] : [['avg', 'Mean'], ['min', 'Lowest'], ['max', 'Highest']]} onChange={(how) => set({ how })} />}
                  <Views page="/explore/" query={query({ ...f, name: m.name })} />
                </div>
              </div>
              <Load of={r} height={320}>
                {(d) => d.series.length ? <>
                  <TimeChart title={m.type === 'sum' ? 'Increase per point' : how === 'p95' ? 'p95 per point' : { avg: 'Mean', min: 'Lowest', max: 'Highest', sum: 'Sum' }[how]} range={d} height={320} format={show(m)} binary={m.unit === 'By'} series={lines(d.series, how)} />
                  {d.series.length > 8 && <p className="hint">The chart has the first 8 of {d.series.length} series. The table has all.</p>}
                  <Table caption="Series" file={m.name} rows={d.series} id={(s) => label(s) + s.host} columns={[
                    { key: 'n', label: 'Series', sort: label, cell: (s) => <span className="row"><i className="dot" style={{ background: d.series.indexOf(s) < 8 ? `var(--s-${d.series.indexOf(s) + 1})` : 'transparent', margin: 0 }} />{label(s)}</span> },
                    { key: 'l', label: m.type === 'sum' ? 'In total' : 'Latest', num: true, sort: (s) => m.type === 'sum' ? (s.points ?? []).reduce((n, p) => n + p.sum, 0) : (s.points?.at(-1)?.last ?? 0), cell: (s) => show(m)(m.type === 'sum' ? (s.points ?? []).reduce((n, p) => n + p.sum, 0) : (s.points?.at(-1)?.last || s.points?.at(-1)?.avg || 0)) },
                    { key: 'x', label: 'Highest', num: true, sort: (s) => Math.max(...(s.points ?? []).map((p) => m.type === 'sum' ? p.sum : p.max)), cell: (s) => show(m)(Math.max(...(s.points ?? []).map((p) => m.type === 'sum' ? p.sum : p.max))) },
                    { key: 'c', label: 'Points', num: true, hide: 's', sort: (s) => s.points?.length ?? 0, cell: (s) => num(s.points?.length ?? 0) },
                  ]} />
                </> : <Empty title="No values in this period" />}
              </Load>
            </div>
          </div>
        )}
      </Load>
    </div>
  )
}
