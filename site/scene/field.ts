import * as THREE from 'three'
import { bars } from '@/lib/solid/bars'
import { room, rules, stage, type Name } from '@/lib/solid/stage'

export interface Field { at(ms: number): void; pointer(x: number, y: number): void; dispose(): void }
const { clamp, damp, degToRad, smoothstep } = THREE.MathUtils
/** The whole recording is this long and a checkout of one second this high. */
const LONG = 60, HIGH = 0.95, DEEP = 7, VIEW = 30

/** Every checkout of the incident as a needle that grows out of the floor when it is finished. Its height is the time it took. */
export async function field(canvas: HTMLCanvasElement, dots: [number, number][], from: number, to: number, marks: { at: number; name: string }[], o: { still: boolean; onNames(list: Name[]): void; onLost(): void }): Promise<Field> {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW, 1, 0.5, 300)
  scene.fog = new THREE.Fog('#101114', 40, 95)
  let W = 1, H = 1
  const world = stage(canvas, { shadows: 1, onLost: o.onLost, frame: (dt) => frame(dt), size: (w, h) => { W = w; H = h; camera.aspect = w / h } })
  world.renderer.setClearColor('#101114')
  const { sun } = room(world, scene, true, 22)
  const n = dots.length, X = (t: number) => ((t - from) / (to - from) - 0.5) * LONG
  const time = { now: { value: 0 } }
  const needles = world.keep(bars(n, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.55, metalness: 0 }), { bevel: 0.02, segments: 1, shadow: true, color: 'diffuseColor.rgb *= mix(.55, 1.15, smoothstep(0., 7., vWorld.y));' }))
  const tips = world.keep(bars(n, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.01, segments: 1 }))
  const steel = new THREE.Color('#6d7685'), wait = new THREE.Color('#ff7324'), white = new THREE.Color('#dfe5ee')
  const spot = dots.map(([t, ms], i) => ({ x: X(t), z: (((i * 0.618034) % 1) - 0.5) * DEEP, h: (ms / 1000) * HIGH, slow: ms > 1000, t }))
  spot.forEach((s, i) => { (s.slow ? wait : steel).toArray(needles.tint.array, i * 3); (s.slow ? new THREE.Color('#ffd0b0') : white).toArray(tips.tint.array, i * 3) })
  scene.add(needles.mesh, tips.mesh)
  // The wall behind has a line for every five seconds, the floor one for every half minute.
  const wall = rules(world, '#6b7280', 0.5), lines: number[] = []
  for (const s of [5, 10]) for (let k = 0; k < 60; k++) lines.push(-LONG / 2 + k, s * HIGH, -DEEP / 2 - 0.8, -LONG / 2 + k + 0.55, s * HIGH, -DEEP / 2 - 0.8)
  for (let t = Math.ceil(from / 30_000) * 30_000; t < to; t += 30_000) lines.push(X(t), 0.01, -DEEP / 2 - 0.8, X(t), 0.01, DEEP / 2 + 0.8)
  lines.push(-LONG / 2, 0.01, -DEEP / 2 - 0.8, LONG / 2, 0.01, -DEEP / 2 - 0.8, -LONG / 2, 0.01, DEEP / 2 + 0.8, LONG / 2, 0.01, DEEP / 2 + 0.8)
  wall.set(lines)
  scene.add(wall.mesh)
  // The present is a sheet of light that moves over the field. What has happened stays behind it.
  const sheet = new THREE.Mesh(world.keep(new THREE.PlaneGeometry(DEEP + 1.6, 11)), world.keep(new THREE.ShaderMaterial({ transparent: true, depthWrite: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending, uniforms: { hot: { value: 0 } }, vertexShader: 'varying vec2 v; void main() { v = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.); }', fragmentShader: 'uniform float hot; varying vec2 v; void main() { float edge = smoothstep(.012, 0., v.y) + smoothstep(.008, 0., min(v.x, 1. - v.x)); gl_FragColor = vec4(mix(vec3(.75, .82, 1.), vec3(1., .5, .18), hot), pow(1. - v.y, 2.2) * .2 + edge * .8 * (1. - v.y)); }' })))
  sheet.rotation.y = Math.PI / 2
  scene.add(sheet)
  const posts = world.keep(bars(marks.length, new THREE.MeshBasicMaterial({ color: 0xf4f4f5 }), { bevel: 0.005, segments: 1 }))
  scene.add(posts.mesh)

  let goal = from, now = from, sx = 0, sy = 0, px = 0, py = 0, look = X(from), hot = 0
  const grown = new Float32Array(n), p = new THREE.Vector3(), eye = new THREE.Vector3()
  const place = (x: number, y: number, z: number) => { p.set(x, y, z).project(camera); return { x: ((p.x + 1) / 2) * W, y: ((1 - p.y) / 2) * H, ok: p.z < 1 && Math.abs(p.x) < 1.02 } }
  const frame = (dt: number): boolean => {
    now = o.still || Math.abs(goal - now) > 20_000 ? goal : damp(now, goal, 16, dt)
    time.now.value = X(now)
    sx = damp(sx, px, 3, dt)
    sy = damp(sy, py, 3, dt)
    let busy = Math.abs(now - goal) > 5 || Math.abs(sx - px) + Math.abs(sy - py) > 0.004
    spot.forEach((s, i) => {
      const to = s.t <= now ? 1 : 0, was = grown[i]!
      if (was !== to) { let v = o.still ? to : damp(was, to, to ? 6 : 12, dt); if (Math.abs(v - to) < 0.003) v = to; grown[i] = v; if (v !== to) busy = true }
      const h = Math.max(0.012, s.h * grown[i]!)
      if (was !== grown[i] || first) { if (grown[i]! < 0.01) { needles.set(i, s.x, -5, s.z, 0, 0, 0); tips.set(i, s.x, -5, s.z, 0, 0, 0) } else { needles.set(i, s.x, h / 2, s.z, 0.05, h / 2, 0.05); tips.set(i, s.x, h + 0.01, s.z, 0.055, 0.018, 0.055) } }
    })
    first = false
    needles.sent()
    tips.sent()
    const x = X(now), done = smoothstep(now, to - 12_000, to), inside = now >= marks[0]!.at && now < marks[2]!.at ? 1 : 0
    hot = o.still ? inside : damp(hot, inside, 5, dt)
    sheet.position.set(x, 5.5, 0)
    ;(sheet.material as THREE.ShaderMaterial).uniforms.hot!.value = hot
    sheet.visible = done < 0.99
    marks.forEach((m, i) => { const on = now >= m.at; posts.set(i, X(m.at), on ? 5.6 : -9, -DEEP / 2 - 0.8, 0.03, on ? 5.6 : 0, 0.03) })
    posts.sent()
    // It walks beside the present, and steps back at the end to show all of it.
    const narrow = W / H < 1.1, mid = clamp(x - (narrow ? 2 : 5), -LONG / 2 + 11, LONG / 2 - 10) * (1 - done) * 1 + X((marks[0]!.at + marks[2]!.at) / 2) * done
    look = o.still ? mid : damp(look, mid, 2.6, dt)
    busy ||= Math.abs(look - mid) > 0.01
    const d = THREE.MathUtils.lerp(narrow ? 34 : 27, narrow ? 62 : 38, done), az = degToRad(24 - 30 * done + sx * 7), el = degToRad(17 + 5 * done + sy * 5)
    eye.set(look, 3.4, 0)
    camera.position.set(eye.x + Math.sin(az) * Math.cos(el) * d, eye.y + Math.sin(el) * d, Math.cos(az) * Math.cos(el) * d)
    camera.lookAt(eye)
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    sun.position.set(look - 8, 22, 12)
    sun.target.position.set(look, 0, 0)
    world.renderer.render(scene, camera)
    const names: Name[] = []
    for (const s of [5, 10]) { const q = place(clamp(look - (narrow ? 5 : 11), -LONG / 2, LONG / 2), s * HIGH, -DEEP / 2 - 0.8); if (q.ok) names.push({ text: `${s} s`, x: q.x, y: q.y - 12, tone: 'tick' }) }
    // Where two posts stand close together, only the later one is named.
    const posted = marks.filter((m) => now >= m.at).map((m) => ({ name: m.name, ...place(X(m.at), 11, -DEEP / 2 - 0.8) }))
    posted.forEach((q, i) => { if (q.ok && !(posted[i + 1] && posted[i + 1]!.x - q.x < 88)) names.push({ text: q.name, x: q.x, y: Math.max(12, q.y), tone: 'on' }) })
    o.onNames(names)
    return !o.still && busy
  }
  let first = true
  spot.forEach((s, i) => { needles.set(i, s.x, -5, s.z, 0, 0, 0); tips.set(i, s.x, -5, s.z, 0, 0, 0) })
  await world.open(scene, camera)
  return {
    at(ms) { goal = ms; world.wake() },
    pointer(x, y) { if (!o.still) { px = x; py = y; world.wake() } },
    dispose: () => world.dispose(),
  }
}
