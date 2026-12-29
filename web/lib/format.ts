export function dur(ms: number): string {
  const a = Math.abs(ms)
  if (!Number.isFinite(ms)) return '-'
  if (a >= 60_000) return `${(ms / 60_000).toFixed(1)} min`
  if (a >= 1000) return `${(ms / 1000).toFixed(2)} s`
  if (a >= 10) return `${ms.toFixed(0)} ms`
  if (a >= 1) return `${ms.toFixed(1)} ms`
  if (a === 0) return '0 ms'
  return `${(ms * 1000).toFixed(0)} µs`
}

export function signed(ms: number): string {
  return `${ms > 0 ? '+' : ms < 0 ? '−' : ''}${dur(Math.abs(ms))}`
}

export function num(n: number): string {
  const a = Math.abs(n)
  if (a >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (a >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (a >= 1e4) return `${(n / 1e3).toFixed(1)}K`
  if (a >= 100 || Number.isInteger(n)) return Math.round(n).toLocaleString('en-US')
  return n.toFixed(a >= 10 ? 1 : 2)
}

export function rate(n: number): string {
  return n > 0 && n < 0.01 ? '<0.01/s' : `${num(n)}/s`
}

export function pct(f: number, digits = 1): string {
  if (f > 0 && f < 0.001) return '<0.1%'
  return `${(100 * f).toFixed(f === 0 || f === 1 ? 0 : digits)}%`
}

export function bytes(n: number): string {
  const u = ['B', 'KB', 'MB', 'GB', 'TB']
  let i = 0
  while (n >= 1024 && i < u.length - 1) {
    n /= 1024
    i++
  }
  return `${n >= 100 || i === 0 ? n.toFixed(0) : n.toFixed(1)} ${u[i]}`
}

export function unit(v: number, u: string): string {
  if (u === 'By') return bytes(v)
  if (u === '1') return pct(v)
  if (u === 'ms') return dur(v)
  if (u === 's') return dur(v * 1000)
  return `${num(v)}${u && !u.startsWith('{') ? ` ${u}` : ''}`
}

const clock = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit' })
const short = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const day = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

export const time = (ms: number) => clock.format(ms)
export const stamp = (ms: number) => `${day.format(ms)} ${clock.format(ms)}`

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000)
  if (s < 60) return `${Math.floor(s)} s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

/** Round axis ticks that cover 0 to max. */
export function ticks(max: number, count = 4): number[] {
  if (!(max > 0)) return [0, 1]
  const raw = max / count
  const mag = 10 ** Math.floor(Math.log10(raw))
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((s) => s >= raw) ?? raw
  const out: number[] = []
  for (let i = 0; i * step < max + step * 0.999; i++) out.push(Number((i * step).toPrecision(12)))
  return out
}

/** Time ticks on whole steps of the clock. */
export function timeTicks(from: number, to: number, count: number): { t: number; label: string }[] {
  const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 21600, 43200, 86400, 172800, 604800, 1209600].map((s) => s * 1000)
  const step = steps.find((s) => (to - from) / s <= count) ?? 2592000000
  const zone = new Date(from).getTimezoneOffset() * 60_000
  const out = []
  for (let t = Math.ceil((from - zone) / step) * step + zone; t <= to; t += step) out.push({ t, label: step >= 86400000 ? day.format(t) : step < 60000 ? clock.format(t) : short.format(t) })
  return out
}
