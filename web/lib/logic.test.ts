import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { criticalPath, retime, waiting, type Timed } from './critical'
import { group, mean } from './incidents'
import { move, panel, read } from './panels'
import { fit, parse, scope, write } from './span'
import { csv } from './store'
import { line, matches, waitingFor } from './trace'
import type { Alert, Trace, TraceSpan } from './types'

const load = (f: string) => JSON.parse(readFileSync(new URL(`../../site/data/${f}.json`, import.meta.url), 'utf8')) as { duration_ms: number; spans: (TraceSpan & Timed)[]; critical_path: Trace['critical_path'] }
const s = (span_id: string, parent_id: string, offset_ms: number, duration_ms: number, kind = 'internal'): Timed => ({ span_id, parent_id, kind, offset_ms, duration_ms })

describe('critical path', () => {
  // The recorded traces hold what the Go code answered.
  for (const f of ['normal', 'slow'])
    it(`agrees with the server on the recorded ${f} trace`, () => {
      const t = load(f), mine = waiting(t.spans, (id) => id)
      for (const x of t.spans) expect(mine.get(x.span_id) ?? 0, x.name).toBeCloseTo(x.critical_ms, 2)
      expect([...mine.values()].reduce((a, b) => a + b)).toBeCloseTo(t.duration_ms, 6)
    })
  it('gives parallel work to the one that ends last, and never waits for a consumer', () => {
    const w = waiting([s('r', '', 0, 100), s('a', 'r', 10, 40), s('b', 'r', 10, 80), s('q', 'r', 95, 500, 'consumer')], (id) => id)
    expect(Object.fromEntries(w)).toEqual({ r: 20, b: 80 })
  })
})

describe('retime', () => {
  it('changes nothing for the same duration', () => {
    const t = load('slow'), x = t.spans.find((x) => x.name === 'authorize card')!
    retime(t.spans, x.span_id, x.duration_ms).forEach((y, i) => { expect(y.offset_ms).toBeCloseTo(t.spans[i]!.offset_ms, 6); expect(y.duration_ms).toBeCloseTo(t.spans[i]!.duration_ms, 6) })
  })
  it('pushes what came after and lengthens everything around it', () => {
    const t = load('normal'), x = t.spans.find((x) => x.name === 'authorize card')!
    const y = retime(t.spans, x.span_id, x.duration_ms + 1000)
    expect(y[0]!.duration_ms).toBeCloseTo(t.duration_ms + 1000, 6)
    const mail = (l: Timed[]) => (l as TraceSpan[]).find((x) => x.name === 'render template')!.offset_ms
    expect(mail(y)).toBeCloseTo(mail(t.spans) + 1000, 6)
    expect(criticalPath(y).reduce((n, c) => n + c.end_ms - c.start_ms, 0)).toBeCloseTo(y[0]!.duration_ms, 6)
  })
  it('gains nothing from work that nobody waits for', () => {
    const t = [s('r', '', 0, 100), s('a', 'r', 0, 40), s('b', 'r', 0, 90), s('c', 'r', 92, 8)]
    expect(retime(t, 'a', 1)[0]!.duration_ms).toBe(100)
    expect(retime(t, 'b', 10)[0]!.duration_ms).toBe(50) // now a is the last to end
  })
})

describe('trace', () => {
  it('joins the path per service and knows what is waited for', () => {
    const t = load('slow'), l = line(t)
    expect(l.map((p) => p.service).slice(0, 4)).toEqual(['gateway', 'orders', 'inventory', 'orders'])
    expect(l[l.length - 1]!.to).toBeCloseTo(t.duration_ms, 6)
    expect(t.spans.find((x) => x.span_id === waitingFor(t, 3000))!.name).toBe('authorize card')
  })
  it('searches words and attributes', () => {
    const root = load('normal').spans[0]!
    expect([matches(root, 'gateway check'), matches(root, 'http.route=/check'), matches(root, 'http.route=/x'), matches(root, 'error')]).toEqual([true, true, false, false])
  })
})

describe('period', () => {
  it('reads and writes lengths', () => { expect([parse('15m'), parse('90s'), parse('0m'), parse('100d'), parse('x')]).toEqual([900_000, 90_000, null, null, null]); expect([write(900_000), write(90_000), write(86_400_000)]).toEqual(['15m', '90s', '1d']) })
  it('never leaves the past', () => { const w = fit(900, 5000, 3000); expect(w.to).toBe(3000); expect(w.to - w.from).toBe(5000) })
  it('shows the surroundings', () => { const f = scope({ from: 85e5, to: 94e5 }, 94e5); expect(f.to).toBe(94e5); expect(f.to - f.from).toBe(36e5) })
})

describe('incidents', () => {
  const a = (id: number, from: number, fired: number, to: number | null, x: Partial<Alert> = {}) => ({ id, state: to ? 'resolved' : 'firing', severity: 'warning', onset_ns: from * 1e9, fired_ns: fired * 1e9, resolved_ns: to ? to * 1e9 : undefined, ...x }) as Alert
  it('joins overlapping alerts and names the largest explained change', () => {
    const rc = (service: string, delta_ms: number) => ({ root_cause: { confidence: 'strong', delta_ms, services: [{ service, share: 0.9 }], operations: [{ service, op: 'x' }] } }) as unknown as Partial<Alert>
    const g = group([a(1, 100, 120, 200, rc('orders', 5)), a(2, 105, 118, 230, { severity: 'critical', ...rc('payment', 50) }), a(3, 900, 920, null), a(4, 950, 960, 990), { ...a(5, 10, 0, null), state: 'pending' }])
    expect(g.map((i) => [i.id, i.alerts.length, i.to, i.found, i.lasted, i.severity])).toEqual([[3, 2, null, 20_000, null, 'warning'], [1, 2, 230_000, 18_000, 130_000, 'critical']])
    expect(g[1]!.cause).toEqual({ service: 'payment', share: 0.9, op: 'x' })
    expect(mean(g.map((i) => i.lasted))).toBe(130_000)
  })
})

describe('dashboards', () => {
  it('drops what it does not know', () => {
    expect(read({ panels: [{ kind: 'rate', w: 5, title: 7, id: '<b>', extra: 1 }, { kind: 'script' }, null] })).toMatchObject([{ kind: 'rate', w: 6, title: '' }])
    expect(read(null)).toEqual([])
    expect(read({ panels: Array(40).fill(panel()) })).toHaveLength(24)
  })
  it('moves', () => expect([move([1, 2, 3], 0, 2), move([1, 2, 3], 2, -4)]).toEqual([[2, 3, 1], [3, 1, 2]]))
  it('writes CSV that no spreadsheet runs', () => expect(csv([['a,b', '=1+1', 2]])).toBe('"a,b",\'=1+1,2\n'))
})
