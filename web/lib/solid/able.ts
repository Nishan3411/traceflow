/** True when the reader asked their system for less movement. */
export const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** Whether this browser can draw 3D at all. */
let able: boolean | undefined
export const webgl = () => (able ??= !!document.createElement('canvas').getContext('webgl2'))

export type Paint = Record<string, string> & { dark: boolean }
/** Colours of the current theme as plain values, for a canvas. */
export function paint(names: string[]): Paint {
  const probe = document.body.appendChild(document.createElement('i'))
  probe.style.setProperty('transition', 'none', 'important')
  const read = (value: string) => { probe.style.color = value; return getComputedStyle(probe).color }
  const out = Object.fromEntries(names.map((n) => [n, read(n.startsWith('var(') ? n : `var(--${n})`)])) as Paint
  out.dark = (read('var(--page)').match(/\d+/g) ?? ['0']).map(Number)[0]! < 128
  probe.remove()
  return out
}
