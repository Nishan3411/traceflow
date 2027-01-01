import * as THREE from 'three'
import { bars, sign } from '@/lib/solid/bars'
import { LANE, MS, legAt, world, type Recorded } from './world'

export interface Label { text: string; x: number; y: number; show: number; tone: 'lane' | 'row' | 'hot' | 'over' | 'time'; side: -1 | 0 | 1 }
export interface Scene {
  set(s: number, now?: boolean): void
  pointer(x: number, y: number): void
  resize(): void
  run(on: boolean): void
  dispose(): void
}
interface Options { still: boolean; small: boolean; dur(ms: number): string; onReady(): void; onFrame(labels: Label[], ms: number): void }

const { clamp, lerp, smoothstep, degToRad } = THREE.MathUtils
const between = (s: number, a: number, b: number, c = 99, d = 100) => smoothstep(s, a, b) * (1 - smoothstep(s, c, d))
const breathe = () => new Promise<void>((ok) => setTimeout(ok))
const PAGE = new THREE.Color('#101114'), WAIT = new THREE.Color('#ff7324')
const COLORS: Record<string, string> = { gateway: '#64abff', inventory: '#4fd1c5', notification: '#ab91ff', orders: '#f08cc0', payment: '#a5d977' }

/** Where the camera stands at every stage. It looks at the request while it rides (at = null), and at a place otherwise. */
type Pose = { at: [number, number, number] | null; dist: number; around: number; above: number; fov: number; ahead: number }
const POSES: Pose[] = [
  { at: [9, -0.5, 1.6], dist: 25, around: 27, above: 17, fov: 34, ahead: 0 },
  { at: [19, 0, 0.6], dist: 56, around: 15, above: 66, fov: 34, ahead: 0 },
  { at: null, dist: 10.5, around: 40, above: 26, fov: 38, ahead: 1.2 },
  { at: null, dist: 12, around: -24, above: 24, fov: 38, ahead: 2 },
  { at: null, dist: 15, around: 21, above: 23, fov: 40, ahead: 1 },
  { at: null, dist: 11, around: 13, above: 15, fov: 56, ahead: 4.5 },
  { at: null, dist: 30, around: 36, above: 30, fov: 36, ahead: 5 },
]
const RIDE_ENDS = 6.3, SIDEWAYS = 7
/** Which moment of the request belongs to which place on the page. */
const CLOCK: [number, number][] = [[1.35, 0], [2, 4.6], [2.35, 9], [3, 34], [3.45, 48], [4, 58], [4.25, 90], [5, 3945], [5.62, 7560], [5.75, 7584.6], [6, 7650], [RIDE_ENDS, 7785]]

export async function createScene(canvas: HTMLCanvasElement, slow: Recorded, normal: Recorded, o: Options): Promise<Scene> {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' })
  renderer.toneMapping = THREE.NoToneMapping
  renderer.setClearColor(PAGE)
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = THREE.PCFShadowMap
  renderer.debug.checkShaderErrors = process.env.NODE_ENV !== 'production'
  const junk: { dispose(): void }[] = [renderer]
  const keep = <T extends { dispose(): void }>(x: T): T => (junk.push(x), x)
  const scene = new THREE.Scene()
  const fog = (scene.fog = new THREE.FogExp2(PAGE, 0.012))
  const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 4000)
  await Promise.all(['500 96px "Geist Mono Variable"'].map((f) => document.fonts.load(f))).catch(() => {})

  // -- light: a dark room with three long lamps, which show on the edges of the slabs ---------------------------------
  {
    const room = new THREE.Scene(), pmrem = new THREE.PMREMGenerator(renderer)
    room.background = new THREE.Color(0x0b0c0f)
    const lamp = (x: number, y: number, z: number, w: number, h: number, d: number, power: number, tint = 0xffffff) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: new THREE.Color(tint).multiplyScalar(power) })); m.position.set(x, y, z); room.add(m); junk.push(m.geometry, m.material) }
    lamp(0, 9, -4, 16, 0.2, 2.2, 9)
    lamp(3, 5, 10, 14, 1.2, 0.2, 3.4, 0xb9d0ff)
    lamp(-10, 4, 0, 0.2, 2.2, 10, 3.2)
    scene.environment = keep(pmrem.fromScene(room, 0.03)).texture
    scene.environmentIntensity = 0.62
    pmrem.dispose()
  }
  const sun = new THREE.DirectionalLight(0xffffff, 1.7)
  sun.castShadow = true
  sun.shadow.mapSize.set(o.small ? 1024 : 2048, o.small ? 1024 : 2048)
  Object.assign(sun.shadow.camera, { left: -44, right: 44, top: 26, bottom: -26, near: 1, far: 90 })
  sun.shadow.bias = -0.0006
  sun.shadow.normalBias = 0.03
  sun.shadow.radius = 5
  scene.add(sun, sun.target)
  await breathe()

  // -- the request ----------------------------------------------------------------------------------------------------
  const w = world(slow), was = world(normal)
  const N = w.slabs.length, M = was.slabs.length, L = w.legs.length
  const end = w.total / MS
  const time = { now: { value: 0 }, rest: { value: 0.4 }, clock: { value: 0 }, fade: { value: 1 }, soft: { value: 1 } }
  const slabs = keep(bars(N + M, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.42, metalness: 0.35 }), { bevel: 0.045, segments: 3, shadow: true }))
  const caps = keep(bars(N + M, new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }), { bevel: 0.01, segments: 1 }))
  // The line of the critical path. It is bright where the request has been.
  const glow = `float past = smoothstep(now + soft, now, vWorld.x); float head = exp(-max(now - vWorld.x, 0.) / 5.) * past;
    float flow = pow(.5 + .5 * sin(vWorld.x * .22 - clock * 5.), 10.);
    diffuseColor.rgb = mix(diffuseColor.rgb * .8, vec3(1., .74, .5), head * .55 + flow * .22 * past * fade); diffuseColor.a = mix(rest, 1., past);`
  const route = keep(bars(L, new THREE.MeshBasicMaterial({ color: WAIT, transparent: true, toneMapped: false, fog: false }), { bevel: 0.02, segments: 1, uniforms: time, color: glow }))
  const haze = keep(bars(L, new THREE.MeshBasicMaterial({ color: WAIT, transparent: true, toneMapped: false, depthWrite: false, blending: THREE.AdditiveBlending }), { bevel: 0.001, segments: 1, uniforms: time, color: 'if (abs(vIn.y) < .9 && abs(vIn.z) > .5) discard; float past = smoothstep(now + soft, now, vWorld.x); float g = 1. - abs(vIn.z); diffuseColor.a = g * g * g * mix(rest * .3, .42, past) * fade;' }))
  scene.add(slabs.mesh, caps.mesh, route.mesh, haze.mesh)
  const mirror = new THREE.Group() // what the floor reflects
  mirror.scale.y = -1
  for (const x of [slabs, caps, route]) { const m = new THREE.Mesh(x.mesh.geometry, x.mesh.material); m.frustumCulled = false; mirror.add(m) }
  scene.add(mirror)

  const top = (i: number) => w.slabs[i]!.y + w.slabs[i]!.half[1]
  const bridge = keep(new THREE.MeshBasicMaterial({ color: WAIT, transparent: true, toneMapped: false, fog: false }))
  bridge.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, time)
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vWorld;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvWorld = position;')
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying vec3 vWorld; uniform float now, rest, clock, fade, soft;').replace('#include <color_fragment>', `${glow}\ndiffuseColor.a *= fade;`)
  }
  const arches = new THREE.Group()
  w.legs.forEach((l, i) => {
    const next = w.legs[i + 1]
    if (!next) return
    const a = w.slabs[l.slab]!, b = w.slabs[next.slab]!, x = l.to / MS, ya = top(l.slab) + 0.03, yb = top(next.slab) + 0.03
    if (a === b || (a.z === b.z && Math.abs(ya - yb) < 0.02)) return
    const up = Math.max(ya, yb) + Math.abs(a.z - b.z) * 0.42
    const curve = a.z === b.z ? new THREE.LineCurve3(new THREE.Vector3(x, ya, a.z), new THREE.Vector3(x, yb, b.z)) : new THREE.CubicBezierCurve3(new THREE.Vector3(x, ya, a.z), new THREE.Vector3(x, up, lerp(a.z, b.z, 0.12)), new THREE.Vector3(x, up, lerp(a.z, b.z, 0.88)), new THREE.Vector3(x, yb, b.z))
    arches.add(new THREE.Mesh(keep(new THREE.TubeGeometry(curve, a.z === b.z ? 1 : 26, 0.045, 6)), bridge))
  })
  scene.add(arches)
  mirror.add(arches.clone())

  const tint = (b: typeof slabs, i: number, c: THREE.Color) => c.toArray(b.tint.array, i * 3)
  const all = [...w.slabs, ...was.slabs]
  all.forEach((s, i) => { tint(slabs, i, new THREE.Color(s.db ? '#3c4a5e' : s.y > 0.3 ? '#4a505c' : '#2f333b')); tint(caps, i, new THREE.Color(COLORS[s.service])) })
  await breathe()

  // -- the floor: a ruler ----------------------------------------------------------------------------------------------
  const ground = keep(new THREE.MeshStandardMaterial({ envMapIntensity: 0.45, color: 0x0c0d10, roughness: 0.62, metalness: 0.2, transparent: true, opacity: 0.9 }))
  const ruler = { hush: { value: 0 } }
  ground.onBeforeCompile = (s) => {
    Object.assign(s.uniforms, ruler)
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vAt;').replace('#include <begin_vertex>', '#include <begin_vertex>\nvAt = (modelMatrix * vec4(position, 1.)).xyz;')
    s.fragmentShader = s.fragmentShader.replace('#include <common>', `#include <common>\nvarying vec3 vAt; uniform float hush;
      float rule(float x, float every, float wide) { float d = abs(fract(x / every + .5) - .5) * every, f = fwidth(x); return (1. - smoothstep(wide, wide + f * 1.3, d)) * clamp(1. - f / every * 2.4, 0., 1.); }`)
      .replace('#include <color_fragment>', `float out_ = smoothstep(${(LANE * 2.5 + 7).toFixed(1)}, ${(LANE * 2.5 + 1.2).toFixed(1)}, abs(vAt.z)) * step(-.03, vAt.x);
        float r = rule(vAt.x, 2.5, .008) * .1 + rule(vAt.x, 25., .016) * .3 + rule(vAt.x, 250., .05) * .6; diffuseColor.rgb += vec3(.62, .68, .8) * r * out_;`)
  }
  const floor = new THREE.Mesh(keep(new THREE.PlaneGeometry(3200, 700)), ground)
  floor.rotation.x = -Math.PI / 2
  floor.position.set(1000, 0, 0)
  floor.receiveShadow = true
  scene.add(floor)
  const marks: ReturnType<typeof sign>[] = []
  for (const ms of [0, 20, 40, 60, 80, 100, 120, 140]) {
    const m = keep(sign(`${ms}`, 0.8, '#8b919d'))
    m.mesh.rotation.set(-Math.PI / 2, 0, -Math.PI / 2)
    m.mesh.position.set(ms / MS + 0.45, 0.012, LANE * 2 + 2.3)
    marks.push(m)
    scene.add(m.mesh)
  }

  // -- the corridor: a gate for every second, a pair of posts for every tenth ------------------------------------------
  const pay = w.lanes.find((l) => l.name === 'payment')!.z, seconds = Math.floor(w.total / 1000)
  const gates = keep(bars(seconds * 3, new THREE.MeshStandardMaterial({ color: 0x59606d, roughness: 0.4, metalness: 0.5 }), { bevel: 0.03 }))
  const posts = keep(bars(150, new THREE.MeshBasicMaterial({ color: 0x8fa3c4, transparent: true, opacity: 0.8 }), { bevel: 0.01, segments: 1 }))
  const numbers: ReturnType<typeof sign>[] = []
  for (let k = 1; k <= seconds; k++) {
    const x = (k * 1000) / MS, i = (k - 1) * 3
    gates.set(i, x, 1.75, pay - 1.62, 0.09, 1.75, 0.07)
    gates.set(i + 1, x, 1.75, pay + 1.62, 0.09, 1.75, 0.07)
    gates.set(i + 2, x, 3.5, pay, 0.09, 0.09, 1.7)
    const n = keep(sign(`${k} s`, 1.15, '#f4f4f5', 600))
    n.mesh.rotation.y = -Math.PI / 2
    n.mesh.position.set(x - 0.12, 4.25, pay)
    numbers.push(n)
    scene.add(n.mesh)
  }
  scene.add(gates.mesh, posts.mesh)
  await breathe()

  // -- the moving light -------------------------------------------------------------------------------------------------
  const bead = new THREE.Mesh(keep(new THREE.CapsuleGeometry(0.11, 0.5, 6, 14)), keep(new THREE.MeshBasicMaterial({ color: 0xfff1e4, toneMapped: false, fog: false })))
  bead.rotation.z = Math.PI / 2
  const aura = (() => {
    const c = document.createElement('canvas')
    c.width = c.height = 128
    const g = c.getContext('2d')!, f = g.createRadialGradient(64, 64, 0, 64, 64, 64)
    f.addColorStop(0, 'rgba(255,190,130,.85)')
    f.addColorStop(0.22, 'rgba(255,120,40,.35)')
    f.addColorStop(1, 'rgba(255,115,36,0)')
    g.fillStyle = f
    g.fillRect(0, 0, 128, 128)
    const map = keep(new THREE.CanvasTexture(c))
    map.colorSpace = THREE.SRGBColorSpace
    return new THREE.Sprite(keep(new THREE.SpriteMaterial({ map, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, fog: false })))
  })()
  const lamp = new THREE.PointLight(0xff8a47, 0, 16, 1.25)
  scene.add(bead, aura, lamp)

  // -- state ------------------------------------------------------------------------------------------------------------
  let s = 0, goal = 0, W = 1, H = 1, ratio = 1, going = false, frame = 0, before = 0, clock = 0, ready = false, dead = false
  let sx = 0, sy = 0, px = 0, py = 0, slowFrames = 0, count = 0, rush = 0, lastX = 0, morphed = -1, dimmed = -1
  const spot = new THREE.Vector3(), look = new THREE.Vector3(), eye = new THREE.Vector3(), p = new THREE.Vector3(), side = { z: 0, y: 0 }
  let shiftX = 0, shiftY = 0, pitch = 40, wide = 1, rowTop = 0, fullDist = 3000

  const moment = (at: number) => {
    if (at < CLOCK[0]![0]) { const loop = clock % 11; return loop < 9 ? (loop / 9) ** 1.05 * 118 : 118 + ((loop - 9) / 2) ** 2.4 * 2600 }
    for (let i = 1; i < CLOCK.length; i++) { const [a, b] = [CLOCK[i - 1]!, CLOCK[i]!]; if (at <= b[0]) return lerp(a[1], b[1], (at - a[0]) / (b[0] - a[0])) }
    return w.total
  }
  /** The place of the request at one moment. Between two services it takes a short way round, or it would jump. */
  const place = (ms: number, out: THREE.Vector3) => {
    const x = ms / MS, blur = 0.5
    let y = 0, z = 0, sum = 0
    for (const l of w.legs) {
      const a = l.from / MS, b = l.to / MS, d = x < a ? a - x : x > b ? x - b : 0, k = Math.max(0, 1 - d / blur) ** 2 * Math.min(1, 0.02 + b - a)
      if (k > 0) { y += k * top(l.slab); z += k * w.slabs[l.slab]!.z; sum += k }
    }
    const leg = legAt(w, ms)
    return sum ? out.set(x, y / sum + 0.05, z / sum) : out.set(x, top(leg.slab), w.slabs[leg.slab]!.z)
  }

  /** Between the city of slabs (m = 0) and the waterfall (m = 1), all sizes grow with the distance of the camera. */
  const grow = (m: number) => { const r = fullDist / POSES[6]!.dist; return m <= 0 ? 0 : m >= 1 ? 1 : (r ** m - 1) / (r - 1) }
  const arrange = (m: number) => {
    if (m === morphed) return
    morphed = m
    dimmed = -1
    const k = grow(m), least = pitch * 0.1
    const y = (row: number) => rowTop - row * pitch
    w.slabs.forEach((b, i) => {
      const hx = lerp(b.half[0], Math.max(b.half[0], least), k), x = lerp((b.from + b.to) / 2 / MS, Math.max((b.from + b.to) / 2 / MS, b.from / MS + hx), k)
      const cy = lerp(b.y, y(b.row), k), cz = lerp(b.z, 0, k), hy = lerp(b.half[1], pitch * 0.33, k), hz = lerp(b.half[2], pitch * 0.4, k)
      slabs.set(i, x, cy, cz, hx, hy, hz)
      caps.set(i, x - hx - lerp(0.03, pitch * 0.03, k), cy, cz, lerp(0.05, pitch * 0.045, k), hy * 0.98, hz * 0.98)
    })
    was.slabs.forEach((b, i) => {
      slabs.set(N + i, (b.from + b.to) / 2 / MS, rowTop - (N + 1.6) * pitch, 0, 0, pitch * 0.33, pitch * 0.4)
      caps.set(N + i, 0, -9999, 0, 0, 0, 0)
    })
    w.legs.forEach((l, i) => {
      const b = w.slabs[l.slab]!, hx = Math.max((l.to - l.from) / MS / 2, lerp(0.012, least * 0.5, k)), x = (l.from + l.to) / 2 / MS
      const cy = lerp(b.y + b.half[1] + 0.03, y(b.row), k), z = lerp(b.z, pitch * 0.09, k)
      route.set(i, x, cy, z, hx, lerp(0.028, pitch * 0.335, k), lerp(0.085, pitch * 0.4, k))
      haze.set(i, x, cy + 0.02, b.z, hx, 0.002, 1.5)
    })
    for (const b of [slabs, caps, route, haze]) b.sent()
    slabs.uniforms.bevel!.value = lerp(0.045, pitch * 0.05, k)
    route.uniforms.bevel!.value = lerp(0.02, pitch * 0.05, k)
    caps.uniforms.bevel!.value = lerp(0.01, pitch * 0.01, k)
  }

  const portrait = () => W / H < 0.95
  const aim = () => {
    const ms = moment(s), m = smoothstep(s, RIDE_ENDS + 0.05, SIDEWAYS - 0.02)
    arrange(m)
    place(ms, spot)
    const k = grow(m)
    const i = clamp(Math.floor(s), 0, POSES.length - 1), j = Math.min(i + 1, POSES.length - 1), t = smoothstep(s - i, 0.12, 0.94), a = POSES[i]!, b = POSES[j]!
    // The camera follows calmly: the light may turn a corner faster than the view does.
    const ridge = clamp((s - 4) / 0.4, 0, 1) * (1 - clamp((s - 5.6) / 0.3, 0, 1))
    const want = place(ms, p)
    side.z = o.still || !going ? want.z : THREE.MathUtils.damp(side.z, want.z, 4.2, step)
    side.y = o.still || !going ? want.y : THREE.MathUtils.damp(side.y, want.y, 4.2, step)
    const ride = (q: Pose, v: THREE.Vector3) => (q.at ? v.set(...q.at) : v.set(want.x + q.ahead, lerp(side.y, 0.9, ridge), side.z))
    ride(a, look).lerp(ride(b, eye), t)
    const tall = portrait()
    let dist = Math.exp(lerp(Math.log(a.dist), Math.log(b.dist), t)) * (tall ? 1.5 : 1), around = lerp(a.around, b.around, t), above = lerp(a.above, b.above, t), fov = lerp(a.fov, b.fov, t)
    if (m > 0) {
      look.lerp(p.set(wide, 0, 0), k)
      dist = Math.exp(lerp(Math.log(dist), Math.log(fullDist), m))
      around = lerp(around, 90, smoothstep(m, 0, 0.75))
      above = lerp(above, 0, smoothstep(m, 0.1, 0.85))
      fov = lerp(fov, 26, m)
    }
    const az = degToRad(around + sx * 3.2 * (1 - m)), el = degToRad(Math.max(0, above + sy * 2.2 * (1 - m)))
    eye.set(-Math.cos(az) * Math.cos(el), Math.sin(el), Math.sin(az) * Math.cos(el)).multiplyScalar(dist).add(look)
    camera.position.copy(eye)
    camera.lookAt(look)
    camera.fov = fov
    camera.near = Math.max(0.12, dist * 0.02)
    camera.far = Math.max(2600, dist * 3)
    // Room for the words: the picture moves aside.
    const [toX, toY] = tall ? [0, 0.17] : [lerp(-0.13, -0.17, smoothstep(s, 0, 1)), lerp(-0.03, 0.02, smoothstep(s, 0, 1))]
    shiftX = toX * (1 - m) * W
    shiftY = toY * (1 - m) * H
    camera.setViewOffset(W, H, shiftX, shiftY, W, H)
    camera.updateProjectionMatrix()

    const calm = 1 - smoothstep(m, 0, 0.35)
    time.now.value = m > 0 ? lerp(ms / MS, end + 50, m) : spot.x
    time.rest.value = lerp(0.62, 0.16, smoothstep(s, 0.9, 1.6))
    time.soft.value = lerp(0.12, 6, k)
    time.fade.value = calm
    time.clock.value = clock
    fog.density = 0.0125 * between(s, -2, -1, 4.1, 4.7) + 0.0068 * between(s, 4.1, 4.7, 5.6, 5.9) + 0.0085 * smoothstep(s, 5.6, 5.9) * calm
    ground.opacity = 0.9 * calm
    floor.visible = mirror.visible = calm > 0.01
    arches.visible = haze.mesh.visible = calm > 0.01
    gates.mesh.visible = posts.mesh.visible = s > 3 && calm > 0.5
    for (const x of [...marks, ...numbers]) { x.material.opacity = calm; x.mesh.visible = calm > 0.01 }
    for (const x of numbers) x.mesh.visible = s > 3 && calm > 0.01 && x.mesh.position.x > eye.x - 1
    sun.intensity = lerp(1.7, 2.1, k)
    sun.castShadow = calm > 0.01
    const mid = m > 0 ? look : p.set(look.x + 12, 0, 0)
    sun.target.position.copy(mid)
    sun.position.copy(mid).add(eye.set(-10, 26, 14 + 26 * k))

    const lit = calm
    bead.visible = aura.visible = lit > 0.02
    bead.position.copy(spot)
    bead.position.y += 0.07
    bead.scale.y = 1 + rush * 2.2
    aura.position.copy(bead.position)
    aura.scale.setScalar(3.6 * lit)
    lamp.position.copy(bead.position)
    lamp.position.y += 1.5
    lamp.intensity = 10 * lit
    // Posts near the camera only: they pass by, and at speed they become lines.
    if (posts.mesh.visible) {
      const every = 5, first = Math.max(1, Math.ceil((camera.position.x - 6) / every)), last = Math.floor(7560 / MS / every), long = 0.3 + rush * 9
      for (let n = 0; n < 75; n++) for (const e of [0, 1]) { const at = first + n; posts.set(n * 2 + e, at <= last ? at * every : 0, at <= last ? 0.04 : -99, pay + (e ? 1.62 : -1.62), long, 0.035, 0.03) }
      posts.sent()
    }
  }

  // -- words that belong to things ----------------------------------------------------------------------------------------
  type Box = [number, number, number, number]
  const lines = w.slabs.map((b, i) => ({ b, i })).sort((a, b) => b.b.wait - a.b.wait || a.i - b.i)
  const tell = () => {
    const out: Label[] = [], taken: Box[] = []
    const put = (v: THREE.Vector3, text: string, show: number, tone: Label['tone'], to: Label['side'], gap = 12, x?: number) => {
      if (show < 0.02) return
      p.copy(v).project(camera)
      if (p.z > 1 || Math.abs(p.x) > 1.05 || Math.abs(p.y) > 1.02) return
      const at = [x ?? ((p.x + 1) / 2) * W + to * gap, ((1 - p.y) / 2) * H] as const, long = text.length * (tone === 'lane' ? 9 : 7.6)
      const from = to > 0 ? at[0] : to < 0 ? at[0] - long : at[0] - long / 2, box: Box = [from, at[1] - 9, from + long, at[1] + 9]
      if (box[0] < 6 || box[2] > W - 6 || at[1] < 70 || taken.some((q) => q[0] < box[2] && q[2] > box[0] && q[1] < box[3] && q[3] > box[1])) return
      taken.push(box)
      out.push({ text, x: at[0], y: at[1], show, tone, side: to })
    }
    const names = between(s, 0.5, 0.85, 1.25, 1.55)
    for (const l of w.lanes) put(eye.set(l.from / MS - 0.4, 0.3, l.z), l.name, names, 'lane', -1)
    const waits = between(s, 4.45, 4.75, 5.45, 5.6)
    if (waits > 0.02 && !portrait()) for (const n of ['gateway', 'orders']) put(eye.set(camera.position.x + 27, 1, w.lanes.find((l) => l.name === n)!.z), `${n} is waiting`, waits, 'lane', 0)
    const rows = smoothstep(s, SIDEWAYS - 0.1, SIDEWAYS)
    if (rows > 0.02) {
      const hot = smoothstep(s, 7.5, 7.85), narrow = portrait()
      const edge = (() => { p.set(0, 0, 0).project(camera); return ((p.x + 1) / 2) * W })()
      const left = narrow ? 0 : Math.max(18, W * 0.04)
      for (const { b } of lines) {
        const big = b.wait > w.total / 2, y = rowTop - b.row * pitch, dim = hot && !big ? 1 - 0.62 * hot : 1
        if (narrow && !big && b.wait < 12) continue
        if (!narrow) put(eye.set(0, y, 0), `${b.service} ${b.name}`, rows * dim, big ? 'hot' : 'row', 1, 0, left)
        else put(eye.set(b.from / MS, y, 0), `${b.service} ${b.name}`, rows * dim, big ? 'over' : 'row', b.from > w.total / 2 ? -1 : 1, big ? 8 : 10, big ? edge + 10 : undefined)
      }
      put(eye.set(0, rowTop - (N + 1.6) * pitch, 0), narrow ? `before: ${o.dur(was.total)}` : 'the same checkout before the fault', hot, 'hot', narrow ? 1 : 1, 0, narrow ? edge + 24 : left)
      if (!narrow) put(eye.set(was.total / MS, rowTop - (N + 1.6) * pitch, 0), o.dur(was.total), hot, 'time', 1, 10)
      for (let k = 0; k <= seconds; k += narrow ? 2 : 1) put(eye.set((k * 1000) / MS, rowTop + 1.5 * pitch, 0), `${k} s`, rows * 0.9, 'time', 1, 0)
    }
    o.onFrame(out, s < CLOCK[0]![0] ? -1 : moment(s))
  }

  // Bars that are not the answer step back at the end.
  const base = Float32Array.from(route.tint.array)
  const dim = () => {
    const k = smoothstep(s, 7.5, 7.85)
    if (Math.abs(k - dimmed) < 0.004) return
    dimmed = k
    w.legs.forEach((l, i) => { const f = w.slabs[l.slab]!.wait > w.total / 2 ? 1 : 1 - 0.62 * k; for (let c = 0; c < 3; c++) route.tint.array[i * 3 + c] = base[i * 3 + c]! * f })
    route.tint.needsUpdate = true
    slabs.half.setX(N, was.slabs[0]!.half[0] * k)
    slabs.half.needsUpdate = true
  }

  let step = 0.016
  const render = () => { aim(); dim(); renderer.render(scene, camera); tell() }
  const tick = (now: number) => {
    if (!going) return
    frame = requestAnimationFrame(tick)
    step = Math.min(0.05, (now - before) / 1000 || 0.016)
    before = now
    clock += step
    s = THREE.MathUtils.damp(s, goal, 6, step)
    if (Math.abs(s - goal) < 0.0004) s = goal
    sx = THREE.MathUtils.damp(sx, px, 3, step)
    sy = THREE.MathUtils.damp(sy, py, 3, step)
    const speed = Math.abs(spot.x - lastX) / step
    rush = THREE.MathUtils.damp(rush, s > 4 && s < 5.8 ? clamp(speed / 900, 0, 1) : 0, 7, step)
    lastX = spot.x
    if (step > 0.024) slowFrames++
    if (++count >= 90) { if (slowFrames > 40 && ratio > 1) { ratio = Math.max(1, ratio - 0.35); resize() } slowFrames = count = 0 }
    render()
  }
  const resize = () => {
    const r = canvas.getBoundingClientRect()
    W = Math.max(1, r.width)
    H = Math.max(1, r.height)
    renderer.setPixelRatio(Math.min(devicePixelRatio, ratio))
    renderer.setSize(W, H, false)
    camera.aspect = W / H
    // The waterfall fits between the names and the right edge, above the words.
    const tall = portrait(), from = tall ? 0.05 : Math.max(0.25, 300 / W), to = tall ? 0.95 : 0.945, upper = tall ? 0.13 : 0.12, lower = tall ? 0.6 : 0.775
    const perPx = end / ((to - from) * W), rows = N + 4
    pitch = ((lower - upper) * H * perPx) / rows
    fullDist = (H * perPx) / 2 / Math.tan(degToRad(26 / 2))
    wide = (0.5 - from) * W * perPx
    rowTop = (0.5 - upper) * H * perPx - 2 * pitch
    morphed = -1
    if (ready && !going && !dead) render()
  }
  ratio = Math.min(devicePixelRatio, 2)
  resize()
  aim()
  gates.mesh.visible = posts.mesh.visible = true
  await renderer.compileAsync(scene, camera)
  for (const x of [...marks, ...numbers]) renderer.initTexture(x.material.map!)
  await breathe()
  ready = true
  render()
  o.onReady()
  return {
    set(v, now) { goal = v; if (now || o.still || !going) { s = v; if (ready) render() } },
    pointer(x, y) { if (!o.still) [px, py] = [x, y] },
    resize,
    run(on) {
      if (on === going) return
      if (on && o.still) return render()
      going = on
      if (on) { before = performance.now(); frame = requestAnimationFrame(tick) } else cancelAnimationFrame(frame)
    },
    dispose() { dead = true; going = false; cancelAnimationFrame(frame); for (const x of junk) x.dispose() },
  }
}
