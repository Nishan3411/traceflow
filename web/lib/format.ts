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
  const d = dur(Math.abs(ms))
  return d.startsWith('0 ') ? d : `${ms > 0 ? '+' : '−'}${d}`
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
  if (f < 0) return f > -0.0005 ? '0%' : `−${pct(-f, digits)}`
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

const formats = (timeZone?: string) => ({
  clock: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', second: '2-digit', timeZone }),
  short: new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit', timeZone }),
  day: new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', timeZone }),
})
let zone: 'local' | 'utc' = 'local'
let { clock, short, day } = formats()
/** Clock times in the zone of the reader, or in UTC as in most logs. */
export function setZone(z: 'local' | 'utc') {
  if (z !== zone) ({ clock, short, day } = formats(z === 'utc' ? 'UTC' : undefined))
  zone = z
}
export const zoneName = () => (zone === 'utc' ? 'UTC' : Intl.DateTimeFormat().resolvedOptions().timeZone)

export const time = (ms: number) => clock.format(ms)
export const stamp = (ms: number) => `${day.format(ms)} ${clock.format(ms)}`

export function ago(ms: number, now = Date.now()): string {
  const s = Math.max(0, (now - ms) / 1000)
  if (s < 60) return `${Math.floor(s)} s ago`
  if (s < 3600) return `${Math.floor(s / 60)} min ago`
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`
  return `${Math.floor(s / 86400)} d ago`
}

/** Drops decimals that say nothing on an axis: 5.00 s becomes 5 s. */
export const axis = (label: string) => label.replace(/(\.\d*?)0+(?=\D|$)/, '$1').replace(/\.(?=\D|$)/, '')

/** Keeps a number and its unit on one line. */
export const glue = (text: string) => text.replace(/(\d) (ms|s|µs|min)\b/g, '$1\u00a0$2')

/** Round axis ticks that cover 0 to max. Sizes step in powers of two. */
export function ticks(max: number, count = 4, binary = false): number[] {
  if (!(max > 0)) return [0, 1]
  if (binary) {
    const step = 2 ** Math.ceil(Math.log2(max / count))
    return Array.from({ length: Math.ceil(max / step) + 1 }, (_, i) => i * step)
  }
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
  const offset = zone === 'utc' ? 0 : new Date(from).getTimezoneOffset() * 60_000
  const out = []
  for (let t = Math.ceil((from - offset) / step) * step + offset; t <= to; t += step) out.push({ t, label: step >= 86400000 ? day.format(t) : step < 60000 ? clock.format(t) : short.format(t) })
  return out
}

/** Turns a Go duration such as 168h0m0s into words. */
export function words(d: string): string {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?$/.exec(d)
  if (!m || !d) return d
  const s = Number(m[1] ?? 0) * 3600 + Number(m[2] ?? 0) * 60 + Number(m[3] ?? 0)
  for (const [n, u] of [[86400, 'day'], [3600, 'hour'], [60, 'minute'], [1, 'second']] as const) if (s >= n && s % n === 0) return `${s / n} ${u}${s === n ? '' : 's'}`
  return d
}
