import type { Alert } from './types'

export type Incident = { id: number; from: number; to: number | null; alerts: Alert[]; lead: Alert; severity: Alert['severity']; /** ms from the first wrong value to the first alert */ found: number | null; lasted: number | null; cause?: { service: string; share: number; op?: string } }
const RANK = { critical: 2, warning: 1, info: 0 }

/**
 * Alerts that overlap in time, with at most a minute between them, belong to one incident. A slow service makes its
 * callers slow too, so one fault often fires several alerts.
 */
export function group(alerts: Alert[], gap = 60_000): Incident[] {
  const out: { from: number; to: number; open: boolean; alerts: Alert[] }[] = []
  for (const a of alerts.filter((a) => a.state !== 'pending').sort((x, y) => x.onset_ns - y.onset_ns)) {
    const from = a.onset_ns / 1e6, to = a.resolved_ns ? a.resolved_ns / 1e6 : Infinity, last = out[out.length - 1]
    if (last && from <= last.to + gap) { last.alerts.push(a); last.to = Math.max(last.to, to); last.open ||= !a.resolved_ns }
    else out.push({ from, to, open: !a.resolved_ns, alerts: [a] })
  }
  return out.map((g) => {
    // The comparison that explains the most of a change is the best summary.
    const sure = g.alerts.filter((a) => a.root_cause && a.root_cause.confidence !== 'none' && a.root_cause.delta_ms > 0 && a.root_cause.services?.[0])
    const cause = sure.sort((a, b) => b.root_cause!.delta_ms - a.root_cause!.delta_ms)[0]
    const top = cause?.root_cause!.services![0]
    const lead = cause ?? [...g.alerts].sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.onset_ns - b.onset_ns)[0]!
    const fired = g.alerts.flatMap((a) => (a.fired_ns ? [a.fired_ns / 1e6] : []))
    return {
      id: g.alerts[0]!.id, from: g.from, to: g.open ? null : g.to, alerts: g.alerts, lead,
      severity: g.alerts.reduce<Alert['severity']>((s, a) => (RANK[a.severity] > RANK[s] ? a.severity : s), 'info'),
      found: fired.length ? Math.min(...fired) - g.from : null, lasted: g.open ? null : g.to - g.from,
      cause: top && { service: top.service, share: top.share, op: cause!.root_cause!.operations?.find((o) => o.service === top.service)?.op },
    }
  }).reverse()
}

export const mean = (list: (number | null)[]): number | null => { const v = list.filter((x): x is number => x !== null); return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null }
