import * as THREE from 'three'
import { bars } from '@/lib/solid/bars'
import { room, rules, stage, type Name } from '@/lib/solid/stage'

export interface Piece { id: string; from: number; to: number; depth: number; name: string; color: string; waits: [number, number][]; on: boolean; grip: boolean }
export interface Bench {
  set(pieces: Piece[], total: number, ticks: [number, string][]): void
  /** The piece under a point of the canvas that can be pulled, and the time there. */
  hit(x: number, y: number): string | null
  timeAt(x: number, y: number, id: string): number
  over(id: string | null): void
  pointer(x: number, y: number): void
  dispose(): void
}
const { damp, degToRad } = THREE.MathUtils
const LONG = 20, STEP = 0.52, RISE = 0.3, VIEW = 26
const MAX = 40, WAITS = 60

/** One request on a stepped bench. Every bar is one piece of work, as long as it took, and can be pulled longer. */
export async function bench(canvas: HTMLCanvasElement, first: [Piece[], number, [number, string][]], o: { still: boolean; onNames(list: Name[]): void; onLost(): void }): Promise<Bench> {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW, 1, 1, 200)
  let W = 1, H = 1
  const world = stage(canvas, { shadows: 1, onLost: o.onLost, frame: (dt) => frame(dt), size: (w, h) => { W = w; H = h; camera.aspect = w / h } })
  world.renderer.setClearColor('#101114')
  const { floor } = room(world, scene, true, 18)
  let [pieces, total, ticks] = first
  const n = pieces.length
  const deep = n * STEP
  floor.position.y = -n * RISE - 0.35
  // The steps themselves are dark, so that the light stays on the bars.
  const stairs = world.keep(bars(n, new THREE.MeshStandardMaterial({ color: 0x15171b, roughness: 0.75, metalness: 0.2 }), { bevel: 0.03, shadow: true }))
  for (let i = 0; i < n; i++) { const y = -i * RISE - 0.16; stairs.set(i, LONG / 2, (y - n * RISE - 0.5) / 2, i * STEP, LONG / 2 + 0.4, (y + n * RISE + 0.5) / 2, STEP / 2) }
  stairs.sent()
  const metal = world.keep(bars(MAX, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.38, metalness: 0.4 }), { bevel: 0.045, segments: 3, shadow: true }))
  const caps = world.keep(bars(MAX, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.01, segments: 1 }))
  const clock = { flow: { value: 0 } }
  const hot = world.keep(bars(WAITS, new THREE.MeshBasicMaterial({ color: '#ff7324' }), { bevel: 0.02, segments: 1, uniforms: clock, color: 'diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1., .78, .56), pow(.5 + .5 * sin(vWorld.x * 1.1 - flow * 4.), 12.) * .7);' }))
  const glow = world.keep(bars(WAITS, new THREE.MeshBasicMaterial({ color: '#ff7324', transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }), { bevel: 0.001, segments: 1, uniforms: {}, color: 'float g = 1. - abs(vIn.z); diffuseColor.a = g * g * .3;' }))
  const grid = rules(world, '#6b7280', 0.42)
  scene.add(stairs.mesh, metal.mesh, caps.mesh, glow.mesh, hot.mesh, grid.mesh)

  const now = pieces.map((p) => ({ from: p.from / total, to: o.still ? p.to / total : p.from / total, lift: 0, warm: 0 }))
  let scale = total, over: string | null = null, age = 0, sx = 0, sy = 0, px = 0, py = 0, settled = 0
  const cool = new THREE.Color('#59616e'), live = new THREE.Color('#aeb6c3'), tint = new THREE.Color(), p = new THREE.Vector3()
  const place = (x: number, y: number, z: number) => { p.set(x, y, z).project(camera); return { x: ((p.x + 1) / 2) * W, y: ((1 - p.y) / 2) * H } }
  const colour = () => pieces.forEach((q, i) => new THREE.Color(q.color).toArray(caps.tint.array, i * 3))
  colour()

  const frame = (dt: number): boolean => {
    age += dt
    clock.flow.value += dt
    const soft = (a: number, b: number, k: number) => (o.still || dt === 0 ? (o.still ? b : a) : damp(a, b, k, dt))
    // The scale follows a little later than the bars, so that a longer one is seen to push.
    const was = scale
    scale = o.still ? total : Math.exp(damp(Math.log(scale), Math.log(total), 7, dt))
    let busy = Math.abs(scale / was - 1) > 1e-4
    sx = soft(sx, px, 3)
    sy = soft(sy, py, 3)
    pieces.forEach((q, i) => {
      const e = now[i]!, open = o.still ? 1 : Math.min(1, Math.max(0, (age - i * 0.03) / 0.7)), grown = 1 - (1 - open) ** 3
      e.from = soft(e.from, q.from / scale, 14)
      e.to = soft(e.to, (q.from + (q.to - q.from) * grown) / scale, 14)
      e.lift = soft(e.lift, q.id === over ? 0.09 : q.on ? 0.05 : 0, 12)
      e.warm = soft(e.warm, q.on || q.id === over ? 1 : 0, 12)
      busy ||= open < 1 || Math.abs(e.to - q.to / scale) > 1e-4 || Math.abs(e.warm - (q.on || q.id === over ? 1 : 0)) > 0.01
      const a = e.from * LONG, b = Math.max(a + 0.05, e.to * LONG), y = -i * RISE + e.lift
      metal.set(i, (a + b) / 2, y, i * STEP, (b - a) / 2, 0.13, 0.185)
      caps.set(i, a - 0.05, y, i * STEP, 0.045, 0.125, 0.18)
      tint.copy(cool).lerp(live, e.warm).toArray(metal.tint.array, i * 3)
    })
    let k = 0
    pieces.forEach((q, i) => {
      const e = now[i]!, len = Math.max(1e-6, q.to - q.from)
      for (const [a, b] of q.waits) {
        if (k >= WAITS) return
        const x1 = (e.from + ((a - q.from) / len) * (e.to - e.from)) * LONG, x2 = (e.from + ((b - q.from) / len) * (e.to - e.from)) * LONG, half = Math.max(0.012, (x2 - x1) / 2)
        hot.set(k, (x1 + x2) / 2, -i * RISE + e.lift + 0.145, i * STEP, half, 0.02, 0.1)
        glow.set(k, (x1 + x2) / 2, -i * RISE + e.lift + 0.17, i * STEP, half, 0.002, 0.75)
        k++
      }
    })
    for (; k < WAITS; k++) { hot.set(k, 0, -99, 0, 0, 0, 0); glow.set(k, 0, -99, 0, 0, 0, 0) }
    for (const b of [metal, caps, hot, glow]) b.sent()
    const lines: number[] = []
    for (const [t] of ticks) { const x = (t / scale) * LONG; if (x <= LONG + 0.01) for (let i = 0; i < n; i++) { const y = -i * RISE - 0.15, z = i * STEP; lines.push(x, y, z - STEP / 2, x, y, z + STEP / 2, x, y, z + STEP / 2, x, y - RISE, z + STEP / 2) } }
    grid.set(lines)

    // Fit the bench into the picture, with room for the names on the left.
    const narrow = W < 760, left = narrow ? 0.4 : 5.2, high = degToRad(34 + sy * 3), side = degToRad(-9 + sx * 5), mid = p.set((LONG - left) / 2, (-n * RISE) / 2, deep / 2).clone()
    const tan = Math.tan(degToRad(VIEW / 2)), d = Math.max((LONG + left) / 2 / (tan * camera.aspect) + 2.5, (n * RISE * Math.cos(high) + deep * Math.sin(high)) / 2 / tan) * 1.04
    const come = o.still ? 1 : 1 + 0.35 * (1 - Math.min(1, age / 1.4)) ** 3
    camera.position.set(mid.x + Math.sin(side) * Math.cos(high) * d * come, mid.y + Math.sin(high) * d * come, mid.z + Math.cos(side) * Math.cos(high) * d * come)
    camera.lookAt(mid)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    world.renderer.render(scene, camera)
    const names: Name[] = []
    if (!narrow) pieces.forEach((q, i) => { const s = place(-0.45, -i * RISE, i * STEP); names.push({ text: q.name, x: s.x, y: s.y, tone: q.on ? 'on' : q.waits.length ? 'row' : 'dim' }) })
    else pieces.forEach((q, i) => { if (q.on) { const s = place(Math.min(LONG * 0.5, now[i]!.from * LONG), -i * RISE + 0.5, i * STEP); names.push({ text: q.name, x: s.x, y: s.y - 12, tone: 'over' }) } })
    for (const [t, text] of ticks) if (t / scale <= 1) { const s = place((t / scale) * LONG, -(n - 1) * RISE - 0.45, (n - 0.5) * STEP + 0.1); names.push({ text, x: s.x, y: s.y + 10, tone: 'tick' }) }
    const grip = pieces.findIndex((q) => q.on)
    if (grip >= 0) { const s = place(now[grip]!.to * LONG, -grip * RISE + now[grip]!.lift, grip * STEP); names.push({ text: 'pull', x: Math.min(s.x, W - 58), y: s.y, tone: 'grip' }) }
    o.onNames(names)
    settled = busy || Math.abs(sx - px) + Math.abs(sy - py) > 0.004 ? 0 : settled + dt
    // The light on the orange keeps running for a moment after everything else has come to rest.
    return !o.still && settled < 4
  }

  const ray = new THREE.Raycaster(), at = new THREE.Vector2(), plane = new THREE.Plane(), out = new THREE.Vector3()
  const aim = (x: number, y: number) => { at.set((x / W) * 2 - 1, 1 - (y / H) * 2); ray.setFromCamera(at, camera) }
  await world.open(scene, camera)
  return {
    set(next, sum, marks) { pieces = next; total = sum; ticks = marks; colour(); settled = 0; world.wake() },
    hit(x, y) {
      let best: string | null = null, close = 16
      pieces.forEach((q, i) => {
        if (!q.grip) return
        const e = now[i]!, a = place(e.from * LONG, -i * RISE, i * STEP), b = place(Math.max(e.to, e.from + 0.004) * LONG, -i * RISE, i * STEP)
        const k = Math.max(0, Math.min(1, ((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / Math.max(1, (b.x - a.x) ** 2 + (b.y - a.y) ** 2))), far = Math.hypot(x - a.x - k * (b.x - a.x), y - a.y - k * (b.y - a.y))
        if (far < close) { close = far; best = q.id }
      })
      return best
    },
    timeAt(x, y, id) {
      const i = pieces.findIndex((q) => q.id === id)
      aim(x, y)
      plane.setComponents(0, 0, 1, -i * STEP)
      return ray.ray.intersectPlane(plane, out) ? (out.x / LONG) * scale : 0
    },
    over(id) { over = id; settled = 0; world.wake() },
    pointer(x, y) { if (!o.still) { px = x; py = y; settled = Math.min(settled, 3); world.wake() } },
    dispose: () => world.dispose(),
  }
}
