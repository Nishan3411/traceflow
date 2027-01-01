/** True when the reader asked their system for less movement. */
export const calm = () => matchMedia('(prefers-reduced-motion: reduce)').matches

/** Names of drivers that draw on the processor. That is so slow that it holds up the whole page. */
const SLOW = /swiftshader|llvmpipe|softpipe|software|basic render/i
function fast(): boolean {
  const gl = document.createElement('canvas').getContext('webgl2')
  if (!gl) return false
  const info = gl.getExtension('WEBGL_debug_renderer_info'), name = String(gl.getParameter(info ? info.UNMASKED_RENDERER_WEBGL : gl.RENDERER))
  gl.getExtension('WEBGL_lose_context')?.loseContext()
  return !SLOW.test(name)
}
let able: boolean | undefined
/** Whether this computer can draw 3D, with a graphics card. Otherwise pages show their flat pictures. This file loads nothing, so that pages can ask first. */
export const webgl = () => (able ??= fast())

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
