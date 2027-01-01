'use client'

import { createContext, useCallback, useContext, useEffect, useRef, useState } from 'react'
import { useTime } from './time'
import type { Alert, User } from './types'

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message)
  }
}

export async function call<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  let res: Response
  try {
    res = await fetch(`/api/v1/${path}`, { method, signal, headers: body === undefined ? undefined : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
  } catch (e) {
    if (signal?.aborted) throw e
    throw new ApiError(0, 'The TraceFlow server cannot be reached.')
  }
  const data = await res.json().catch((e) => { if (signal?.aborted) throw e; return null })
  if (!res.ok) {
    if (res.status === 401 && path !== 'login') window.dispatchEvent(new Event('traceflow:signed-out'))
    throw new ApiError(res.status, data?.error ?? `The server answered ${res.status}.`)
  }
  return data as T
}

type Live = { user: User; beat: number; connected: boolean; spansPerSecond: number | null; firing: number; refreshAlerts: () => void; notice: Alert | null; dismiss: () => void }

const Ctx = createContext<Live | null>(null)
export const useLive = () => useContext(Ctx)!

/** Holds the session and the one live connection of the app. */
export function LiveProvider({ children, user }: { children: React.ReactNode; user: User }) {
  const [beat, setBeat] = useState(0)
  const [connected, setConnected] = useState(false)
  const [spansPerSecond, setRate] = useState<number | null>(null)
  const [firing, setFiring] = useState(0)
  const [notice, setNotice] = useState<Alert | null>(null)
  const last = useRef(0)
  const refreshAlerts = useCallback(() => {
    call<{ alerts: Alert[] }>('GET', 'alerts?state=firing').then((r) => setFiring(r.alerts.length), () => {})
  }, [])

  useEffect(() => {
    refreshAlerts()
    const es = new EventSource('/api/v1/events')
    es.onopen = () => setConnected(true)
    es.onerror = () => setConnected(false) // the browser reconnects by itself
    es.addEventListener('tick', (e) => {
      const d = JSON.parse((e as MessageEvent).data)
      setRate(d.spans_per_s)
      const wait = document.hidden ? 60_000 : 5000
      if (d.spans_per_s + d.metrics_per_s + d.logs_per_s > 0 && Date.now() - last.current >= wait) {
        last.current = Date.now()
        setBeat((b) => b + 1)
      }
    })
    es.addEventListener('alert', (e) => {
      const a = JSON.parse((e as MessageEvent).data) as Alert
      refreshAlerts()
      setBeat((b) => b + 1)
      if (a.state === 'firing') setNotice((n) => (n && n.state === 'firing' && n.id !== a.id && n.severity === 'critical' ? n : a))
      else setNotice((n) => (n?.id === a.id ? null : n))
    })
    return () => es.close()
  }, [refreshAlerts])

  return <Ctx.Provider value={{ user, beat, connected, spansPerSecond, firing, refreshAlerts, notice, dismiss: () => setNotice(null) }}>{children}</Ctx.Provider>
}

export type Loaded<T> = { data?: T; error?: ApiError; stale: boolean; reload: () => void }

/**
 * Loads a path and reloads it on live updates. The previous answer stays on
 * screen while a new one is on its way, so nothing jumps or flashes.
 */
export function useApi<T>(path: string | null, opts: { live?: boolean } = {}): Loaded<T> {
  const { beat } = useLive()
  const { to } = useTime()
  const [n, setN] = useState(0)
  const [state, set] = useState<{ path: string | null; data?: T; error?: ApiError; busy: boolean }>({ path, busy: true })
  const tick = opts.live === false || to !== null ? 0 : beat
  useEffect(() => {
    if (path === null) return
    const c = new AbortController()
    set((s) => ({ ...s, busy: s.path !== path || !s.data }))
    call<T>('GET', path, undefined, c.signal).then(
      (data) => set({ path, data, busy: false }),
      (e) => !c.signal.aborted && set((s) => ({ path, data: s.path === path ? s.data : undefined, error: e instanceof ApiError ? e : new ApiError(0, String(e)), busy: false })),
    )
    return () => c.abort()
  }, [path, tick, n])
  return { data: state.data, error: state.error, stale: state.busy, reload: useCallback(() => setN((x) => x + 1), []) }
}

export function query(params: Record<string, string | number | undefined | null | false>): string {
  const q = new URLSearchParams()
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== false && v !== '') q.set(k, String(v))
  const s = q.toString()
  return s ? `?${s}` : ''
}
