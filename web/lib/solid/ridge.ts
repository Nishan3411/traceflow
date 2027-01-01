import * as THREE from 'three'
import { timeTicks } from '../format'
import type { Paint } from './able'
import { bars } from './bars'
import { frame as fit, room, rules, stage, type Name } from './stage'

export interface Row { name: string; color: string; cells: { t: number; h: number; hot: boolean; bad: number }[] }
export interface Ridge {
  set(rows: Row[], from: number, to: number, step: number): void
  cross(t: number | null, row: number | null): void
  hit(x: number, y: number): { t: number; row: number } | null
  pointer(x: number, y: number): void
  dispose(): void
}
const { clamp, damp, degToRad } = THREE.MathUtils
const LONG = 34, LANE = 1.5, HIGH = 2.5, VIEW = 24, MOST = 2400

/** All services on one floor of time, one behind the other. A slowdown that spreads from one to the next is a shape that can be seen. */
export async function ridge(canvas: HTMLCanvasElement, first: [Row[], number, number, number], paint: Paint, o: { still: boolean; onNames(list: Name[]): void; onLost(): void }): Promise<Ridge> {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW, 1, 1, 200)
  let W = 1, H = 1
  const world = stage(canvas, { shadows: 1, onLost: o.onLost, frame: (dt) => frame(dt), size: (w, h) => { W = w; H = h; camera.aspect = w / h } })
  world.renderer.setClearColor(paint.page!)
  room(world, scene, paint.dark, 21)
  const metal = world.keep(bars(MOST, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42, metalness: 0.06 }), { bevel: 0.03, segments: 1, shadow: true }))
  const flags = world.keep(bars(MOST, new THREE.MeshBasicMaterial({ color: paint['bad-fill'] }), { bevel: 0.01, segments: 1 }))
  const edge = world.keep(bars(24, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.01, segments: 1 }))
  const grid = rules(world, paint['line-strong']!, paint.dark ? 0.3 : 0.4)
  scene.add(metal.mesh, flags.mesh, edge.mesh, grid.mesh)
  const sheet = new THREE.Mesh(world.keep(new THREE.PlaneGeometry(1, HIGH + 0.8)), world.keep(new THREE.MeshBasicMaterial({ color: paint.ink, transparent: true, opacity: 0.13, side: THREE.DoubleSide, depthWrite: false })))
  sheet.rotation.y = Math.PI / 2
  sheet.visible = false
  scene.add(sheet)
  const plain = new THREE.Color(paint.dark ? '#5b6372' : '#c3c8d2'), hot = new THREE.Color(paint['wait-fill']), strong = new THREE.Color(paint.dark ? '#c9d0dc' : '#7d8594'), tint = new THREE.Color()
  let rows: Row[] = [], from = 0, to = 1, step = 1, age = 0, sx = 0, sy = 0, px = 0, py = 0, line: number | null = null, lane: number | null = null
  // Heights are kept by service and moment, so that a bar stays the same bar when the period moves on.
  let tall = new Map<string, number>()
  const Z = (i: number) => (i - (rows.length - 1) / 2) * LANE, X = (t: number) => ((t - from) / (to - from) - 0.5) * LONG
  const arrange = (next: Row[], a: number, b: number, s: number) => {
    const fresh = step !== s
    rows = next.slice(0, 12); from = a; to = b; step = s
    if (fresh) { tall = new Map(); age = 0 }
    const lines: number[] = [], near = Z(rows.length - 1) + LANE * 0.62, back = Z(0) - LANE * 0.62
    for (const { t } of timeTicks(from, to, 7)) lines.push(X(t), 0.01, back, X(t), 0.01, near)
    lines.push(-LONG / 2, 0.01, back, LONG / 2, 0.01, back, -LONG / 2, 0.01, near, LONG / 2, 0.01, near)
    grid.set(lines)
    sheet.scale.x = near - back
    world.wake()
  }
  const p = new THREE.Vector3()
  const place = (x: number, y: number, z: number) => { p.set(x, y, z).project(camera); return { x: ((p.x + 1) / 2) * W, y: ((1 - p.y) / 2) * H } }
  const frame = (dt: number): boolean => {
    age += dt
    const soft = (a: number, b: number, k: number) => (o.still ? b : damp(a, b, k, dt))
    sx = soft(sx, px, 3)
    sy = soft(sy, py, 3)
    let k = 0, f = 0, moving = Math.abs(sx - px) + Math.abs(sy - py) > 0.003
    const half = Math.max(0.03, ((step / (to - from)) * LONG) / 2 - 0.02), kept = new Map<string, number>()
    rows.forEach((r, i) => {
      edge.set(i, -LONG / 2 - 0.22, 0.16, Z(i), 0.05, 0.16, LANE * 0.34)
      new THREE.Color(r.color).toArray(edge.tint.array, i * 3)
      for (const c of r.cells) {
        if (k >= MOST) break
        const x = X(c.t + step / 2)
        if (x < -LONG / 2 || x > LONG / 2 + half) continue
        const key = `${r.name} ${c.t}`, open = o.still || age > 0.1 + ((x + LONG / 2) / LONG) * 0.7 + i * 0.05, goal = open ? Math.max(0.03, c.h * HIGH) : 0.01
        let h = soft(tall.get(key) ?? 0.01, goal, 7)
        if (Math.abs(h - goal) < 0.004) h = goal
        else moving = true
        if (!open) moving = true
        kept.set(key, h)
        metal.set(k, x, h / 2, Z(i), half, h / 2, LANE * 0.3)
        const on = line !== null && line >= c.t && line < c.t + step
        tint.copy(c.hot ? hot : plain).lerp(strong, on ? (c.hot ? 0.35 : 0.8) : lane !== null && lane !== i ? 0 : 0).toArray(metal.tint.array, k * 3)
        k++
        if (c.bad > 0 && f < MOST) { flags.set(f, x, 0.03, Z(i) + LANE * 0.4, half, 0.03, 0.03 + Math.min(1, c.bad * 4) * 0.05); f++ }
      }
    })
    tall = kept
    for (let i = rows.length; i < 24; i++) edge.set(i, 0, -99, 0, 0, 0, 0)
    metal.mesh.geometry.instanceCount = k
    flags.mesh.geometry.instanceCount = f
    for (const b of [metal, flags, edge]) b.sent()
    sheet.visible = line !== null
    if (line !== null) sheet.position.set(X(Math.floor((line - from) / step) * step + from + step / 2), (HIGH + 0.8) / 2, 0)
    const narrow = W < 700, deep = Z(rows.length - 1) + LANE / 2
    fit(camera, degToRad(-9 + sx * 8), degToRad((narrow ? 48 : 36) + sy * 5), [-LONG / 2, LONG / 2].flatMap((x) => [-deep, deep].flatMap((z) => [0, HIGH].map((y): [number, number, number] => [x, y, z]))), [W, H], narrow ? [8, 8, 24, 8] : [8, 8, 26, 96])
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    world.renderer.render(scene, camera)
    // On a phone the lanes are too close for names. The rows below carry the same colours and names.
    const names: Name[] = narrow ? [] : rows.map((r, i) => ({ text: r.name, ...place(-LONG / 2 - 0.6, 0.15, Z(i)), tone: lane === i ? 'on' : 'lane' }))
    for (const { t, label } of timeTicks(from, to, narrow ? 3 : 7)) { const q = place(X(t), 0, Z(rows.length - 1) + LANE * 0.9); names.push({ text: label, x: q.x, y: q.y, tone: 'tick' }) }
    o.onNames(names)
    return !o.still && moving
  }
  const ray = new THREE.Raycaster(), at = new THREE.Vector2(), out = new THREE.Vector3(), plane = new THREE.Plane()
  arrange(...first)
  await world.open(scene, camera)
  return {
    set: arrange,
    cross(t, row) { if (t === line && row === lane) return; line = t; lane = row; world.wake() },
    hit(x, y) {
      at.set((x / W) * 2 - 1, 1 - (y / H) * 2)
      ray.setFromCamera(at, camera)
      // From the front row to the back: the first bar in the way is the one that is meant.
      for (let i = rows.length - 1; i >= 0; i--) {
        plane.setComponents(0, 0, 1, -(Z(i) + LANE * 0.3))
        if (!ray.ray.intersectPlane(plane, out) || Math.abs(out.x) > LONG / 2) continue
        const t = from + (out.x / LONG + 0.5) * (to - from), c = rows[i]!.cells.find((v) => t >= v.t && t < v.t + step)
        if (out.y >= -0.05 && out.y <= Math.max(0.16, (c?.h ?? 0) * HIGH)) return { t, row: i }
      }
      plane.setComponents(0, 1, 0, 0)
      if (!ray.ray.intersectPlane(plane, out) || Math.abs(out.x) > LONG / 2) return null
      const i = Math.round(out.z / LANE + (rows.length - 1) / 2)
      return i < 0 || i >= rows.length ? null : { t: from + (out.x / LONG + 0.5) * (to - from), row: i }
    },
    pointer(x, y) { if (!o.still) { px = x; py = y; world.wake() } },
    dispose: () => world.dispose(),
  }
}
