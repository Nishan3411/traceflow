import * as THREE from 'three'
import { axis, dur, ticks } from '../format'
import type { Trace } from '../types'
import type { Paint } from './able'
import { bars } from './bars'
import { frame as fit, room, rules, stage, type Name } from './stage'

export interface RequestStage {
  set(state: { at: number | null; picked: string | null }): void
  over(id: string | null): void
  turn(dx: number, dy: number): void
  zoom(by: number): void
  reset(): void
  hit(x: number, y: number): string | null
  dispose(): void
}
const { clamp, damp } = THREE.MathUtils
const LONG = 60, LANE = 3.4, VIEW = 28, MOST = 600
const HOME = { yaw: -0.27, pitch: 0.5, zoom: 1 }

/** One request as a small city: a lane for every service, a slab for every span as long as it took, and orange on top of what it waited for. */
export async function requestStage(canvas: HTMLCanvasElement, trace: Trace, paint: Paint, color: (service: string) => string, o: { still: boolean; onNames(list: Name[]): void; onLost(): void }): Promise<RequestStage> {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW, 1, 1, 600)
  let W = 1, H = 1
  const world = stage(canvas, { shadows: 1, onLost: o.onLost, frame: (dt, clock) => frame(dt, clock), size: (w, h) => { W = w; H = h; camera.aspect = w / h } })
  world.renderer.setClearColor(paint.page!)
  const total = Math.max(trace.duration_ms, 0.001), X = (ms: number) => (ms / total) * LONG
  const spans = trace.spans.slice(0, MOST), byId = new Map(spans.map((s) => [s.span_id, s]))
  // The lanes stand in the order in which the services were first called.
  const services = [...new Set(spans.map((s) => s.service))]
  const level = (id: string): number => { const s = byId.get(id), up = s && byId.get(s.parent_id); return up && up.service === s!.service ? level(up.span_id) + 1 : 0 }
  // Work that ran at the same time in one service stands side by side.
  const busy = new Map<string, number[]>(), slot = spans.map((s) => {
    const key = `${s.service} ${level(s.span_id)}`, ends = busy.get(key) ?? []
    let k = ends.findIndex((e) => e <= s.offset_ms + 1e-6)
    if (k < 0) k = ends.length
    ends[k] = s.offset_ms + Math.max(s.duration_ms, total / 400)
    busy.set(key, ends)
    return Math.min(k, 3)
  })
  const deep = (services.length - 1) * LANE, reach = Math.max(34, deep)
  const { sun } = room(world, scene, paint.dark, reach + 4)
  sun.target.position.set(LONG / 2, 0, 0)
  sun.position.add(sun.target.position)
  const slabs = spans.map((s, i) => {
    const l = level(s.span_id), a = X(s.offset_ms), half = Math.max(0.06, X(s.duration_ms) / 2)
    return { s, x: a + half, half, y: 0.24 + l * 0.42, z: services.indexOf(s.service) * LANE - deep / 2 + (slot[i]! ? (slot[i]! % 2 ? 1 : -1) * Math.ceil(slot[i]! / 2) * 0.55 : 0), wide: Math.max(0.3, 1.05 - l * 0.24), high: 0.19 }
  })
  const n = slabs.length
  const metal = world.keep(bars(n, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42, metalness: paint.dark ? 0.35 : 0.1 }), { bevel: 0.05, segments: 2, shadow: true }))
  const caps = world.keep(bars(n, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.01, segments: 1 }))
  const legs = [...trace.critical_path].filter((c) => byId.has(c.span_id)).sort((a, b) => a.start_ms - b.start_ms).map((c) => ({ a: X(c.start_ms), b: X(c.end_ms), on: slabs.find((q) => q.s.span_id === c.span_id)! }))
  const time = { now: { value: LONG + 9 }, flow: { value: 0 }, rest: { value: paint.dark ? 0.22 : 0.3 } }
  const glow = `float past = smoothstep(now + .05, now, vWorld.x), head = exp(-max(now - vWorld.x, 0.) / 2.5) * past; diffuseColor.rgb = mix(diffuseColor.rgb, vec3(1., .8, .6), max(head * .8, pow(.5 + .5 * sin(vWorld.x * .35 - flow * 2.4), 14.) * .5) * past); diffuseColor.a = mix(rest, 1., past);`
  const hot = world.keep(bars(Math.max(1, legs.length), new THREE.MeshBasicMaterial({ color: paint['wait-fill'], transparent: true }), { bevel: 0.02, segments: 1, uniforms: time, color: glow }))
  scene.add(metal.mesh, caps.mesh, hot.mesh)
  legs.forEach((l, i) => hot.set(i, (l.a + l.b) / 2, l.on.y + l.on.high + 0.03, l.on.z, Math.max(0.03, (l.b - l.a) / 2), 0.035, Math.min(0.2, l.on.wide * 0.4)))
  if (!legs.length) hot.set(0, 0, -99, 0, 0, 0, 0)
  hot.sent()
  // Where the waiting goes from one service to another, an arch leads over.
  const arch = world.keep(new THREE.MeshBasicMaterial({ color: paint['wait-fill'], transparent: true }))
  arch.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, time)
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWorld;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorld = position;')
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vWorld; uniform float now, flow, rest;').replace('#include <color_fragment>', glow)
  }
  legs.slice(0, 160).forEach((l, i) => {
    const next = legs[i + 1]
    if (!next || (next.on.z === l.on.z && next.on.y === l.on.y)) return
    const x = l.b, a = l.on.y + l.on.high + 0.04, b = next.on.y + next.on.high + 0.04, top = Math.max(a, b) + Math.abs(l.on.z - next.on.z) * 0.36
    const curve = new THREE.CubicBezierCurve3(new THREE.Vector3(x, a, l.on.z), new THREE.Vector3(x, top, l.on.z), new THREE.Vector3(x, top, next.on.z), new THREE.Vector3(x, b, next.on.z))
    scene.add(new THREE.Mesh(world.keep(new THREE.TubeGeometry(curve, 18, 0.05, 6)), arch))
  })
  // A ruler on the floor, and a line for every lane.
  const near = deep / 2 + LANE * 0.62, ruler = rules(world, paint['line-strong']!, paint.dark ? 0.34 : 0.42), marks = ticks(total, 6), line: number[] = []
  for (const t of marks) line.push(X(t), 0.01, -near, X(t), 0.01, near)
  services.forEach((_, i) => { const z = i * LANE - deep / 2; line.push(0, 0.01, z, LONG, 0.01, z) })
  ruler.set(line)
  scene.add(ruler.mesh)
  // The present, while the request is played back.
  const sheet = new THREE.Mesh(world.keep(new THREE.PlaneGeometry(near * 2, 5)), world.keep(new THREE.ShaderMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, uniforms: { tint: { value: new THREE.Color(paint.ink) } }, vertexShader: 'varying vec2 v; void main() { v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }', fragmentShader: 'uniform vec3 tint; varying vec2 v; void main() { gl_FragColor = vec4(tint, pow(1. - v.y, 2.) * .16 + smoothstep(.03, 0., v.y) * .8); }' })))
  sheet.rotation.y = Math.PI / 2
  scene.add(sheet)

  let state: { at: number | null; picked: string | null } = { at: null, picked: null }, over: string | null = null, age = 0, rest = 0
  // A narrow picture looks more from above, so that the lanes keep their distance.
  const home = canvas.clientWidth < 700 ? { yaw: -0.22, pitch: 0.95, zoom: 1 } : HOME, goal = { ...home }, view = { ...home }
  const plain = new THREE.Color(paint.dark ? '#5a6270' : '#c3c8d2'), lit = new THREE.Color(paint.dark ? '#d5dbe6' : '#6b7482'), bad = new THREE.Color(paint['bad-fill']), faint = new THREE.Color(paint.dark ? '#23262c' : '#e3e5ea'), tint = new THREE.Color(), hue = services.map((s) => new THREE.Color(paint[color(s)]))
  const warm = new Float32Array(n), p = new THREE.Vector3(), look = new THREE.Vector3(LONG / 2, 0, 0)
  const place = (x: number, y: number, z: number) => { p.set(x, y, z).project(camera); return { x: ((p.x + 1) / 2) * W, y: ((1 - p.y) / 2) * H, ok: p.z < 1 } }
  const frame = (dt: number, clock: number): boolean => {
    age += dt
    time.flow.value = clock
    const soft = (a: number, b: number, k: number) => (o.still ? b : damp(a, b, k, dt))
    for (const k of ['yaw', 'pitch', 'zoom'] as const) view[k] = soft(view[k], goal[k], 8)
    let moving = Math.abs(view.yaw - goal.yaw) + Math.abs(view.pitch - goal.pitch) + Math.abs(view.zoom - goal.zoom) > 0.001
    const now = state.at === null ? LONG + 9 : X(state.at)
    time.now.value = state.at === null ? LONG + 9 : now
    sheet.visible = state.at !== null && state.at < total
    sheet.position.set(now, 2.5, 0)
    slabs.forEach((q, i) => {
      const rise = o.still ? 1 : 1 - (1 - clamp((age - 0.1 - (q.x - q.half) * 0.012) / 0.6, 0, 1)) ** 3
      if (rise < 1) moving = true
      const on = q.s.span_id === over || q.s.span_id === state.picked ? 1 : 0, was = warm[i]!
      warm[i] = Math.abs(was - on) < 0.01 ? on : soft(was, on, 14)
      if (warm[i] !== on) moving = true
      // While it plays, a slab grows as the work goes on.
      const from = q.x - q.half, to = state.at === null ? q.x + q.half : clamp(now, from, q.x + q.half), begun = state.at === null || now >= from
      const half = begun ? Math.max(0.05, ((to - from) / 2) * rise) : q.half
      metal.set(i, from + half, q.y - (begun ? 0 : 0.16), q.z, half, begun ? q.high : 0.02, q.wide * (1 + warm[i]! * 0.35))
      caps.set(i, from - 0.06, q.y - (begun ? 0 : 0.16), q.z, 0.07, begun ? q.high * 0.98 : 0.02, q.wide * (0.98 + warm[i]! * 0.35))
      tint.copy(begun ? (q.s.error ? bad : plain) : faint).lerp(lit, warm[i]! * 0.8).toArray(metal.tint.array, i * 3)
      hue[services.indexOf(q.s.service)]!.toArray(caps.tint.array, i * 3)
    })
    metal.sent()
    caps.sent()
    const narrow = W < 700, high = 0.6 + Math.min(4, deep * 0.36)
    const far = fit(camera, view.yaw, view.pitch, [0, LONG].flatMap((x) => [-near, near].flatMap((z) => [0, high].map((y): [number, number, number] => [x, y, z]))), [W, H], narrow ? [26, 14, 26, 14] : [34, 26, 26, 110])
    // Closer, the picture stays on the present, or on the middle.
    look.set(soft(look.x, state.at === null ? LONG / 2 : Math.min(now, LONG), 5), 0.6, 0)
    camera.position.lerpVectors(look, camera.position, 1 / view.zoom)
    camera.near = Math.max(0.3, (far / view.zoom) * 0.05)
    camera.far = far * 5
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    world.renderer.render(scene, camera)
    const names: Name[] = []
    services.forEach((s, i) => { const q = place(-0.9, 0.2, i * LANE - deep / 2); if (q.ok) names.push({ text: s, x: Math.max(q.x, 0), y: q.y, tone: W < 700 ? 'over' : 'lane' }) })
    for (const t of marks) { const q = place(X(t), 0, near + 0.4); if (q.ok) names.push({ text: axis(dur(t)), x: q.x, y: q.y + 4, tone: 'tick' }) }
    const told = [over, state.picked].find((id) => id && byId.has(id)), s = told ? slabs.find((q) => q.s.span_id === told) : [...slabs].sort((a, b) => b.s.critical_ms - a.s.critical_ms)[0]
    if (s && (told || s.s.critical_ms > total * 0.3)) { const q = place(clamp(s.x, 3, LONG - 3), s.y + 0.8, s.z); names.push({ text: s.s.db_statement ?? s.s.name, more: dur(s.s.duration_ms), x: clamp(q.x, 90, W - 90), y: q.y - 14, tone: told ? 'on' : 'hot' }) }
    o.onNames(names)
    rest = moving ? 0 : rest + dt
    return !o.still && (moving || rest < 5 || (view.zoom !== 1 && state.at !== null))
  }
  await world.open(scene, camera)
  return {
    set(next) { state = next; rest = 0; world.wake() },
    over(id) { if (id === over) return; over = id; rest = 0; world.wake() },
    turn(dx, dy) { goal.yaw = clamp(goal.yaw - dx * 0.006, -1.35, 1.35); goal.pitch = clamp(goal.pitch + dy * 0.005, 0.08, 1.5); world.wake() },
    zoom(by) { goal.zoom = clamp(goal.zoom * by, 0.7, 8); world.wake() },
    reset() { Object.assign(goal, home); world.wake() },
    hit(x, y) {
      let best: string | null = null, close = 9
      for (const q of slabs) {
        const a = place(q.x - q.half, q.y, q.z), b = place(q.x + q.half, q.y, q.z), l = (b.x - a.x) ** 2 + (b.y - a.y) ** 2
        const k = clamp(((x - a.x) * (b.x - a.x) + (y - a.y) * (b.y - a.y)) / Math.max(1, l), 0, 1), far = Math.hypot(x - a.x - k * (b.x - a.x), y - a.y - k * (b.y - a.y)) + q.half * 0.02
        if (far < close) { close = far; best = q.s.span_id }
      }
      return best
    },
    dispose: () => world.dispose(),
  }
}
