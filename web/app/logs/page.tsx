'use client'

import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { Empty, Load, Service } from '@/components/ui'
import { query, useApi, useLive } from '@/lib/api'
import { num, stamp } from '@/lib/format'
import type { LogRow, Red } from '@/lib/types'

const LEVELS: [string, string][] = [['', 'Any level'], ['9', 'Info and above'], ['13', 'Warnings and errors'], ['17', 'Errors only']]
const NONE = /^0*$/

export default function Page() {
  const { range } = useLive()
  const p = useSearchParams()
  const router = useRouter()
  const f = { q: p.get('q') ?? '', service: p.get('service') ?? '', severity: p.get('severity') ?? '' }
  const services = useApi<{ services: Red[] }>(`services?range=${range}`)
  const r = useApi<{ logs: LogRow[] }>(`logs${query({ range, ...f, limit: 300 })}`)
  const set = (x: Partial<typeof f>) => router.replace(`/logs/${query({ ...f, ...x })}`, { scroll: false })
  return (
    <div className="stack">
      <h1>Logs</h1>
      <form className="row" role="search" onSubmit={(e) => { e.preventDefault(); set({ q: String(new FormData(e.currentTarget).get('q')) }) }}>
        <input key={f.q} name="q" className="inline-input" type="search" aria-label="Text in the message" placeholder="Text in the message" defaultValue={f.q} style={{ width: 280 }} />
        <button className="btn">Search</button>
        <select className="inline-select" aria-label="Service" value={f.service} onChange={(e) => set({ service: e.target.value })}><option value="">Any service</option>{services.data?.services.map((s) => <option key={s.service}>{s.service}</option>)}</select>
        <select className="inline-select" aria-label="Level" value={f.severity} onChange={(e) => set({ severity: e.target.value })}>{LEVELS.map(([v, l]) => <option key={v} value={v}>{l}</option>)}</select>
      </form>
      <Load of={r} height={420}>
        {(d) => (
          <div className="panel scroll">
            {d.logs.length ? (
              <table>
                <caption className="sr">Logs, newest first</caption>
                <thead><tr><th>Time</th><th>Level</th><th>Service</th><th>Message</th><th>Trace</th></tr></thead>
                <tbody>
                  {d.logs.map((l, i) => (
                    <tr key={`${l.time_ns}${i}`}>
                      <td className="num" style={{ textAlign: 'left' }}>{stamp(l.time_ns / 1e6)}</td>
                      <td><span className={`tag ${l.severity >= 17 ? 'crit' : l.severity >= 13 ? 'warn' : ''}`}>{l.severity_text || 'unset'}</span></td>
                      <td><Service name={l.service} /></td>
                      <td style={{ minWidth: 260, overflowWrap: 'anywhere' }}>{l.body} {l.attrs && <span className="muted mono">{Object.entries(l.attrs).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' ')}</span>}</td>
                      <td>{!NONE.test(l.trace_id) && <Link className="mono" href={`/traces/${query({ id: l.trace_id })}`}>{l.trace_id.slice(0, 8)}</Link>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            ) : <Empty title="No logs match">Remove a filter or choose a longer time range.</Empty>}
            {d.logs.length === 300 && <p className="muted" style={{ padding: 14 }}>Showing the newest {num(300)}. Narrow the search to see older ones.</p>}
          </div>
        )}
      </Load>
    </div>
  )
}
