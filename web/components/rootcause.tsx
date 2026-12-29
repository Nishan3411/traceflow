'use client'

import { Info } from 'lucide-react'
import Link from 'next/link'
import { query } from '@/lib/api'
import { dur, glue, pct, signed } from '@/lib/format'
import type { Contribution, RootCause } from '@/lib/types'
import { Panel, Service } from './ui'

function Share({ value, scale }: { value: number; scale: number }) {
  return (
    <div className="rc-share">
      <div className="track"><i style={{ width: `${(100 * Math.abs(value)) / scale}%`, background: value > 0 ? 'var(--crit)' : 'var(--line2)' }} /></div>
      <span className="num">{pct(value, 1)}</span>
    </div>
  )
}

function Rows({ rows, ops }: { rows: Contribution[]; ops?: boolean }) {
  const scale = Math.max(...rows.map((r) => Math.abs(r.share)), 0.01)
  return rows.map((r, i) => (
    <tr key={`${r.service}/${r.op}/${r.kind}`} data-top={i === 0 && !ops && r.share > 0.4}>
      <td><Service name={r.service} /></td>
      {ops && <td><span className="clip mono" title={r.op}>{r.op}</span><span className="muted">{r.kind}</span></td>}
      <td className="num">{dur(r.baseline_ms)}</td>
      <td className="num">{dur(r.current_ms)}</td>
      <td className="num">{signed(r.delta_ms)}</td>
      <td><Share value={r.share} scale={scale} /></td>
    </tr>
  ))
}

export function RootCauseView({ result, children }: { result: RootCause; children?: React.ReactNode }) {
  const services = result.services ?? [], operations = result.operations ?? []
  const top = operations.find((o) => o.service === services[0]?.service)
  return (
    <div className="stack">
      <Panel title="Likely contributor" hint={`Confidence: ${result.confidence}. ${result.current_traces} recent traces against ${result.baseline_traces} from before.`}>
        <div className="stack" style={{ gap: 12 }}>
          <p className="verdict">{glue(result.verdict)}</p>
          {top?.evidence && result.confidence !== 'none' && (
            <div><h3>Evidence for <span className="mono">{top.op}</span> in {top.service}</h3><ul style={{ listStyle: 'disc', paddingLeft: 18 }}>{top.evidence.map((e) => <li key={e}>{glue(e)}</li>)}</ul></div>
          )}
          {result.caveats.map((c) => <div key={c} className="notice"><Info size={16} aria-hidden="true" /><span>{c}</span></div>)}
          {result.exemplar_traces && result.exemplar_traces.length > 0 && <div className="row"><span className="muted">Slowest traces</span>{result.exemplar_traces.map((t) => <Link key={t} className="mono" href={`/traces/${query({ id: t })}`}>{t.slice(0, 8)}</Link>)}</div>}
          {children}
        </div>
      </Panel>
      {services.length > 0 && (
        <Panel title="Time per service" hint="Mean time each service kept one request waiting. The shares add up to 100% of the change." flush>
          <div className="scroll">
            <table className="rc-table">
              <thead><tr><th>Service</th><th className="num">Before</th><th className="num">Now</th><th className="num">Change</th><th>Share of the change</th></tr></thead>
              <tbody>
                <Rows rows={services} />
                <tr><td><strong>Whole request</strong></td><td className="num"><strong>{dur(result.baseline_mean_ms)}</strong></td><td className="num"><strong>{dur(result.current_mean_ms)}</strong></td><td className="num"><strong>{signed(result.delta_ms)}</strong></td><td /></tr>
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      {operations.length > 0 && (
        <Panel title="Time per operation" flush>
          <div className="scroll"><table><thead><tr><th>Service</th><th>Operation</th><th className="num">Before</th><th className="num">Now</th><th className="num">Change</th><th>Share of the change</th></tr></thead><tbody><Rows rows={operations.slice(0, 12)} ops /></tbody></table></div>
        </Panel>
      )}
    </div>
  )
}
