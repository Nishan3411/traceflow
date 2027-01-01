'use client'

import { type PointerEvent as Move, type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { calm, webgl } from '@/lib/solid/able'
import { useStored } from '@/lib/store'
import type { Name } from '@/lib/solid/stage'

export type Depth = 'wait' | 'deep' | 'flat'
interface Made { dispose(): void }

/**
 * A canvas for one 3D scene. The scene is built when it comes near the window, `make` is called again when `key` changes,
 * and without WebGL the `flat` picture takes its place.
 */
export function useSpace<T extends Made>(make: (canvas: HTMLCanvasElement, o: { still: boolean; onNames(list: Name[]): void; onLost(): void }) => Promise<T>, key: unknown = '') {
  const canvas = useRef<HTMLCanvasElement>(null), names = useRef<HTMLDivElement>(null), space = useRef<T>(undefined)
  const [depth, setDepth] = useState<Depth>('wait')
  const latest = useRef(make)
  latest.current = make
  useEffect(() => {
    if (!webgl()) return setDepth('flat')
    let gone = false
    const flat = () => { if (!gone) setDepth('flat') }
    const near = new IntersectionObserver(([e]) => {
      if (!e?.isIntersecting) return
      near.disconnect()
      void Promise.all([import('@/lib/solid/stage'), latest.current(canvas.current!, { still: calm(), onNames: (list) => write?.(names.current?.children, list), onLost: flat })]).then(([, made]) => {
        if (gone) return made.dispose()
        space.current = made
        setDepth('deep')
      }).catch(flat)
    }, { rootMargin: '400px' })
    let write: typeof import('@/lib/solid/stage').write | undefined
    void import('@/lib/solid/stage').then((m) => { write = m.write })
    near.observe(canvas.current!)
    return () => { gone = true; near.disconnect(); space.current?.dispose(); space.current = undefined }
  }, [key])
  return { canvas, names, space, depth, id: String(key) }
}
const listen = (f: () => void) => { const m = matchMedia('(prefers-color-scheme: dark)'); m.addEventListener('change', f); return () => m.removeEventListener('change', f) }
/** The theme in use. A scene takes its colours once, so it is built again when this changes. */
export function useTheme(): 'dark' | 'light' {
  const [{ theme }] = useStored('prefs')
  const system = useSyncExternalStore<'dark' | 'light'>(listen, () => (matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'), () => 'dark')
  return theme === 'system' ? system : theme
}

/** The canvas with its names. The names are drawn by the page, so that they stay sharp and can be selected by a theme. */
export function Space({ of, count, label, className, style, children, ...on }: { of: { canvas: React.RefObject<HTMLCanvasElement | null>; names: React.RefObject<HTMLDivElement | null>; depth: Depth; id: string }; count: number; label: string; className?: string; style?: React.CSSProperties; children?: ReactNode; onPointerDown?: (e: Move<HTMLCanvasElement>) => void; onPointerMove?: (e: Move<HTMLCanvasElement>) => void; onPointerUp?: (e: Move<HTMLCanvasElement>) => void; onPointerCancel?: () => void; onPointerLeave?: (e: Move<HTMLCanvasElement>) => void; onDoubleClick?: () => void }) {
  return (
    <div className={`space ${className ?? ''}`} style={style} data-depth={of.depth}>
      <canvas key={of.id} ref={of.canvas} role="img" aria-label={label} {...on} />
      <div className="space-names" ref={of.names} aria-hidden="true">{Array.from({ length: count }, (_, i) => <span key={i} />)}</div>
      {children}
    </div>
  )
}
/** Where the pointer is on the canvas, in pixels. */
export const spot = (e: { clientX: number; clientY: number; currentTarget: Element }) => { const b = e.currentTarget.getBoundingClientRect(); return [e.clientX - b.left, e.clientY - b.top, b.width, b.height] as const }
