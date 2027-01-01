'use client'

import { useCallback, useSyncExternalStore } from 'react'
import { setZone } from './format'

/** What a person arranges for themselves stays in this browser. Dashboards are on the server. */
export type Prefs = { theme: 'system' | 'light' | 'dark'; rail: boolean; zone: 'local' | 'utc'; dense: boolean; motion: boolean }
export type SavedView = { name: string; page: string; query: string }
const START = {
  prefs: { theme: 'dark', rail: true, zone: 'local', dense: false, motion: true } as Prefs,
  views: [] as SavedView[],
  /** Width in px of the panel next to the waterfall. */
  dock: 380,
  nameWidth: 300,
  /** Whether a request is also shown in 3D over its rows. */
  solid: true,
}
type Key = keyof typeof START
export const PREFIX = 'traceflow.'
const memory = new Map<Key, unknown>()
const ears = new Set<() => void>()

export function peek<K extends Key>(key: K): (typeof START)[K] {
  if (!memory.has(key)) {
    let v: unknown = START[key]
    try {
      const raw = localStorage.getItem(PREFIX + key)
      if (raw) v = key === 'prefs' ? { ...START.prefs, ...JSON.parse(raw) } : JSON.parse(raw)
    } catch { /* unreadable or blocked: start with the defaults */ }
    memory.set(key, v)
    if (key === 'prefs') setZone((v as Prefs).zone)
  }
  return memory.get(key) as (typeof START)[K]
}

export function put<K extends Key>(key: K, v: (typeof START)[K]) {
  memory.set(key, v)
  try { localStorage.setItem(PREFIX + key, JSON.stringify(v)) } catch { /* it lasts until the page closes */ }
  if (key === 'prefs') setZone((v as Prefs).zone)
  ears.forEach((f) => f())
}

const listen = (f: () => void) => { ears.add(f); return () => { ears.delete(f) } }

export function useStored<K extends Key>(key: K): [(typeof START)[K], (v: (typeof START)[K]) => void] {
  return [useSyncExternalStore(listen, () => peek(key), () => START[key]), useCallback((v) => put(key, v), [key])]
}
export const setPrefs = (p: Partial<Prefs>) => {
  const next = { ...peek('prefs'), ...p }
  put('prefs', next)
  paint(next)
}
export function paint(p: Prefs) {
  const el = document.documentElement
  if (p.theme === 'system') el.removeAttribute('data-theme')
  else el.dataset.theme = p.theme
  el.dataset.dense = String(p.dense)
}

export function save(name: string, text: string, type = 'text/plain') {
  const url = URL.createObjectURL(new Blob([text], { type: `${type};charset=utf-8` }))
  Object.assign(document.createElement('a'), { href: url, download: name }).click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

export function csv(rows: (string | number)[][]): string {
  // Names come from the services that send data. A cell that starts like a formula would run in a spreadsheet.
  const cell = (v: string | number) => {
    const t = typeof v === 'string' && /^[=+\-@\t\r]/.test(v) ? `'${v}` : String(v)
    return /[",\n]/.test(t) ? `"${t.replaceAll('"', '""')}"` : t
  }
  return rows.map((r) => r.map(cell).join(',')).join('\n') + '\n'
}
