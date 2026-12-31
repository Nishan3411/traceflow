'use client'

import { useSyncExternalStore } from 'react'

/** The moment under the pointer, shared by every chart on the page. */
let at: number | null = null
const ears = new Set<() => void>()
export const point = (t: number | null) => { if (t !== at) { at = t; ears.forEach((f) => f()) } }
export const useCross = () => useSyncExternalStore((f) => { ears.add(f); return () => { ears.delete(f) } }, () => at, () => null)
