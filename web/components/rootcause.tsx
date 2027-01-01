'use client'

import { Info } from 'lucide-react'
import Link from 'next/link'
import { dur, glue, pct, signed } from '@/lib/format'
import type { Contribution, RootCause } from '@/lib/types'
import { traceHref } from './tracelist'
import { Panel, Service } from './ui'

function Share({ value, scale, top }: { value: number; scale: number; top: boolean }) {
  return <span className={`meter ${top ? 'wait' : ''}`}><span className="num" style={{ width: 52, textAlign: 'right' }}>{pct(value, 1)}</span><i style={{ width: `calc((100% - 62px) * ${Math.abs(value) / scale})` }} /></span>
}

function Rows({ rows, ops, sure }: { rows: Contribution[]; ops?: boolean; sure: boolean }) {
  const scale = Math.max(...rows.map((r) => Math.abs(r.share)), 0.01)
  return rows.map((r, i) => (
    <tr key={`${r.service}/${r.op}/${r.kind}`}>
      <td><Service name={r.service} /></td>
      {ops && <td><span className="clip" title={r.op}>{r.op}</span></td>}
      <td className="num hide-s">{dur(r.baseline_ms)}</td>
      <td className="num hide-s">{dur(r.current_ms)}</td>
      <td className="num">{signed(r.delta_ms)}</td>
      <td className="share"><Share value={r.share} scale={scale} top={sure && i === 0 && r.share > 0.4} /></td>
    </tr>
  ))
}

export function RootCauseView({ result, children }: { result: RootCause; children?: React.ReactNode }) {
  // With too few requests on one side the server says so, and shares of a change would mean nothing.
  const enough = result.baseline_traces >= 5 && result.current_traces >= 5
  const services = enough ? (result.services ?? []) : [], operations = enough ? (result.operations ?? []) : []
  const top = operations.find((o) => o.service === services[0]?.service)
  const sure = result.confidence !== 'none'
  const scale = Math.max(result.baseline_mean_ms, result.current_mean_ms, 0.001)
  return (
    <>
      <Panel title="Where the extra time went" hint={`Confidence: ${result.confidence}. ${result.current_traces} traces of now against ${result.baseline_traces} from before.`}>
        <div className="stack" style={{ gap: 16 }}>
          <p className="verdict">{glue(result.verdict)}</p>
          {services.length > 0 && <Stack rows={services} scale={scale} result={result} sure={sure} />}
          {top?.evidence && sure && (
            <div><h3>Evidence for {top.op} in {top.service}</h3><ul className="dots">{top.evidence.map((e) => <li key={e}>{glue(e)}</li>)}</ul></div>
          )}
          {enough && result.caveats.map((c) => <div key={c} className="notice"><Info size={17} aria-hidden="true" /><span>{c}</span></div>)}
          {!!result.exemplar_traces?.length && <div className="row"><span className="muted">Slowest traces</span>{result.exemplar_traces.map((t) => <Link key={t} className="mono" href={traceHref(t)}>{t.slice(0, 8)}</Link>)}</div>}
          {children}
        </div>
      </Panel>
      {services.length > 0 && (
        <Panel title="Per service" hint="Mean time that one request waited for each service. The shares add up to 100% of the change.">
          <div className="scroll">
            <table>
              <thead><tr><th scope="col">Service</th><th scope="col" className="num hide-s">Before</th><th scope="col" className="num hide-s">Now</th><th scope="col" className="num">Change</th><th scope="col">Share of the change</th></tr></thead>
              <tbody>
                <Rows rows={services} sure={sure} />
                <tr><td><b>Whole request</b></td><td className="num hide-s"><b>{dur(result.baseline_mean_ms)}</b></td><td className="num hide-s"><b>{dur(result.current_mean_ms)}</b></td><td className="num"><b>{signed(result.delta_ms)}</b></td><td /></tr>
              </tbody>
            </table>
          </div>
        </Panel>
      )}
      {operations.length > 0 && (
        <Panel title="Per operation">
          <div className="scroll"><table><thead><tr><th scope="col">Service</th><th scope="col">Operation</th><th scope="col" className="num hide-s">Before</th><th scope="col" className="num hide-s">Now</th><th scope="col" className="num">Change</th><th scope="col">Share of the change</th></tr></thead><tbody><Rows rows={operations.slice(0, 12)} ops sure={sure} /></tbody></table></div>
        </Panel>
      )}
    </>
  )
}

/** The mean request before and now, to one scale. */
function Stack({ rows, scale, result, sure }: { rows: Contribution[]; scale: number; result: RootCause; sure: boolean }) {
  const line = (name: string, total: number, of: (r: Contribution) => number) => (
    <div className="ba"><span>{name}</span><span className="path" style={{ height: 22 }}>{rows.filter((r) => of(r) > 0).reduce<{ at: number; out: React.ReactNode[] }>((a, r) => {
      const w = (100 * of(r)) / scale, top = sure && r === rows[0]
      a.out.push(<i key={r.service} title={`${r.service} ${dur(of(r))}`} style={{ left: `${a.at}%`, width: `max(1px, calc(${w}% - 1px))`, background: top ? 'var(--wait-fill)' : 'var(--bar)' }} />)
      return { at: a.at + w, out: a.out }
    }, { at: 0, out: [] }).out}</span><b className="num">{dur(total)}</b></div>
  )
  return <div>{line('Before', result.baseline_mean_ms, (r) => r.baseline_ms)}{line('Now', result.current_mean_ms, (r) => r.current_ms)}</div>
}
