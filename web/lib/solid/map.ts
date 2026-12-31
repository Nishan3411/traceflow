import * as THREE from 'three'
import type { Paint } from './able'
import { bars } from './bars'
import { frame as fit, room, rules, stage, type Name } from './stage'

export interface Block { id: string; kind: 'service' | 'database' | 'external'; column: number; row: number; rows: number; load: number; color: string; bad: boolean }
export interface Link { from: string; to: string; load: number; ms: number; bad: boolean }
export interface MapStage {
  set(blocks: Block[], links: Link[], focus: string | null): void
  over(id: string | null): void
  turn(dx: number, dy: number): void
  hit(x: number, y: number): string | null
  dispose(): void
}
const { clamp, damp } = THREE.MathUtils
const VIEW = 26, GX = 6.2, GZ = 5.2, WIDE = 1.75, DEEP = 1.05, BEADS = 260
const HOME = { yaw: -0.24, pitch: 0.68 }

/** The services as blocks on a floor. The more requests, the higher. Calls travel over it, and take as long as real ones, 20 times slower. */
export async function mapStage(canvas: HTMLCanvasElement, first: [Block[], Link[], string | null], paint: Paint, o: { still: boolean; onNames(list: Name[]): void; onLost(): void; onPlaces(list: { id: string; x: number; y: number }[]): void }): Promise<MapStage> {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(VIEW, 1, 1, 200)
  let W = 1, H = 1
  const world = stage(canvas, { shadows: 1, onLost: o.onLost, frame: (dt, clock) => frame(dt, clock), size: (w, h) => { W = w; H = h; camera.aspect = w / h } })
  world.renderer.setClearColor(paint.page!)
  room(world, scene, paint.dark, 22)
  const MOST = 80
  const metal = world.keep(bars(MOST, new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.4, metalness: paint.dark ? 0.4 : 0.08 }), { bevel: 0.08, segments: 3, shadow: true }))
  const face = world.keep(bars(MOST, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.02, segments: 1 }))
  const beads = world.keep(bars(BEADS, new THREE.MeshBasicMaterial({ color: 0xffffff }), { bevel: 0.06, segments: 2 }))
  const drum = world.keep(new THREE.CylinderGeometry(0.95, 0.95, 1, 40)), steel = world.keep(new THREE.MeshStandardMaterial({ color: paint.dark ? 0x3f4651 : 0xcfd4dc, roughness: 0.45, metalness: paint.dark ? 0.45 : 0.1 }))
  const grid = rules(world, paint['line-strong']!, paint.dark ? 0.16 : 0.24)
  scene.add(metal.mesh, face.mesh, beads.mesh, grid.mesh)
  const drums = new THREE.Group(), tubes = new THREE.Group()
  scene.add(drums, tubes)
  const plain = world.keep(new THREE.MeshStandardMaterial({ color: new THREE.Color(paint['line-strong']), roughness: 0.6, metalness: 0.2 })), red = world.keep(new THREE.MeshBasicMaterial({ color: paint.bad })), dim = world.keep(new THREE.MeshStandardMaterial({ color: new THREE.Color(paint['bar-2']), roughness: 0.8 }))
  const ink = new THREE.Color(paint.ink), wait = new THREE.Color(paint['wait-fill']), body = new THREE.Color(paint.dark ? '#6a7385' : '#d3d8e0'), pale = new THREE.Color(paint.dark ? '#262a31' : '#e6e8ec'), strong = new THREE.Color(paint.dark ? '#dfe4ec' : '#5d6675'), tint = new THREE.Color()

  let blocks: Block[] = [], links: Link[] = [], focus: string | null = null, over: string | null = null, age = 0, rest = 0, shape = '', columns = 1, rows = 1, corners: [number, number, number][] = []
  let ways: { link: Link; curve: THREE.Curve<THREE.Vector3>; secs: number; many: number; mesh: THREE.Mesh }[] = []
  const now = new Map<string, { h: number; warm: number }>(), goal = { ...HOME }, view = { ...HOME }
  const high = (b: Block) => (b.kind === 'service' ? 0.32 + 1.15 * Math.sqrt(b.load) : 0.3)
  const at = (b: Block) => ({ x: (b.column - (columns - 1) / 2) * GX, z: (b.row - (b.rows - 1) / 2) * GZ })
  const arrange = (nextBlocks: Block[], nextLinks: Link[], nextFocus: string | null) => {
    blocks = nextBlocks.slice(0, MOST); links = nextLinks; focus = nextFocus
    columns = Math.max(1, ...blocks.map((b) => b.column + 1))
    rows = Math.max(1, ...blocks.map((b) => b.rows))
    const key = JSON.stringify([blocks.map((b) => [b.id, b.column, b.row]), links.map((l) => [l.from, l.to, l.bad, Math.round(l.load * 8)])])
    if (key !== shape) {
      shape = key
      for (const w of ways) w.mesh.geometry.dispose()
      tubes.clear()
      drums.clear()
      const of = new Map(blocks.map((b) => [b.id, b]))
      ways = links.flatMap((l) => {
        const a = of.get(l.from), b = of.get(l.to)
        if (!a || !b) return []
        const p = at(a), q = at(b), same = a === b, back = !same && q.x <= p.x, far = Math.abs(b.column - a.column)
        // A call that skips a column rises over what stands between.
        const up = same ? 2.6 : back ? 3 : far > 1 ? 2.2 + far * 0.5 : 0.34
        const curve = far > 1 || back || same
          ? new THREE.CubicBezierCurve3(new THREE.Vector3(p.x + (same ? -0.6 : back ? 0 : WIDE), 0.3, p.z - (back || same ? DEEP : 0)), new THREE.Vector3(p.x + (same ? -0.8 : back ? 0 : WIDE + 1.8), up, p.z - (back || same ? DEEP + 1.4 : 0)), new THREE.Vector3(q.x - (same ? -0.8 : back ? 0 : WIDE + 1.8), up, q.z - (back || same ? DEEP + 1.4 : 0)), new THREE.Vector3(q.x - (same ? -0.6 : back ? 0 : WIDE), 0.3, q.z - (back || same ? DEEP : 0)))
          : new THREE.CubicBezierCurve3(new THREE.Vector3(p.x + WIDE, 0.16, p.z), new THREE.Vector3(p.x + WIDE + 1.5, 0.16, p.z), new THREE.Vector3(q.x - WIDE - 1.5, 0.16, q.z), new THREE.Vector3(q.x - (b.kind === 'service' ? WIDE : 0.95), 0.16, q.z))
        const mesh = new THREE.Mesh(new THREE.TubeGeometry(curve, 40, 0.035 + 0.06 * Math.sqrt(l.load), 8), plain)
        mesh.castShadow = true
        tubes.add(mesh)
        return [{ link: l, curve, secs: 0, many: 1, mesh }]
      })
      const lines: number[] = [], w = (columns * GX) / 2 + 1, d = (rows * GZ) / 2 + 0.8
      for (let x = -Math.ceil(w); x <= w; x += 2) lines.push(x, 0.005, -d, x, 0.005, d)
      for (let z = -Math.ceil(d); z <= d; z += 2) lines.push(-w, 0.005, z, w, 0.005, z)
      grid.set(lines)
      for (const b of blocks) if (b.kind !== 'service') { const m = new THREE.Mesh(drum, steel); m.castShadow = m.receiveShadow = true; m.userData.id = b.id; drums.add(m) }
    }
    ways.forEach((w, i) => { const l = links.find((x) => x.from === w.link.from && x.to === w.link.to && x.bad === w.link.bad) ?? links[i]!; w.link = l; w.secs = clamp((l.ms * 20) / 1000, 0.35, 30); w.many = l.load > 0 ? clamp(Math.round(4 * Math.sqrt(l.load)), 1, 4) : 0 })
    corners = blocks.flatMap((b) => { const { x, z } = at(b); return [[-1, -1], [1, -1], [1, 1], [-1, 1]].flatMap(([u, v]) => [0, 1.6].map((y): [number, number, number] => [x + u! * WIDE, y, z + v! * DEEP])) })
    rest = 0
    world.wake()
  }

  const p = new THREE.Vector3(), q = new THREE.Vector3()
  const place = (x: number, y: number, z: number) => { p.set(x, y, z).project(camera); return { x: ((p.x + 1) / 2) * W, y: ((1 - p.y) / 2) * H } }
  const near = (l: Link) => { const f = over ?? focus; return !f || l.from === f || l.to === f }
  const frame = (dt: number, clock: number): boolean => {
    age += dt
    rest += dt
    const soft = (a: number, b: number, k: number) => (o.still ? b : damp(a, b, k, dt))
    for (const k of ['yaw', 'pitch'] as const) view[k] = soft(view[k], goal[k], 8)
    const f = over ?? focus, tied = new Set(links.filter((l) => l.from === f || l.to === f).flatMap((l) => [l.from, l.to]))
    blocks.forEach((b, i) => {
      const e = now.get(b.id) ?? { h: 0.02, warm: 0 }, open = o.still || age > 0.15 + b.column * 0.16, on = b.id === f ? 1 : 0
      now.set(b.id, e)
      e.h = soft(e.h, open ? high(b) : 0.02, 6)
      e.warm = soft(e.warm, on, 12)
      const { x, z } = at(b), h = e.h
      if (b.kind === 'service') {
        metal.set(i, x, h / 2, z, WIDE, h / 2, DEEP)
        face.set(i, x - WIDE + 0.07, h / 2 + 0.012, z, 0.09, h / 2 + 0.004, DEEP - 0.05)
        tint.copy(f && !tied.has(b.id) ? pale : body).lerp(strong, e.warm * 0.55).toArray(metal.tint.array, i * 3)
        new THREE.Color(b.color).toArray(face.tint.array, i * 3)
      } else {
        metal.set(i, 0, -99, 0, 0, 0, 0)
        face.set(i, 0, -99, 0, 0, 0, 0)
        const m = drums.children.find((c) => c.userData.id === b.id)!
        m.position.set(x, h / 2 + e.warm * 0.1, z)
        m.scale.set(1, h, 1)
      }
    })
    for (let i = blocks.length; i < MOST; i++) { metal.set(i, 0, -99, 0, 0, 0, 0); face.set(i, 0, -99, 0, 0, 0, 0) }
    metal.sent()
    face.sent()
    let k = 0
    for (const w of ways) {
      const show = near(w.link), slow = w.link.ms >= 1000
      w.mesh.material = !show ? dim : w.link.bad ? red : plain
      if (!show || o.still) continue
      const lap = w.secs + 0.9
      for (let i = 0; i < w.many && k < BEADS; i++) {
        const t = ((clock / lap + i / w.many) % 1) * (lap / w.secs)
        if (t > 1 || age < 1) continue
        w.curve.getPoint(t, p)
        w.curve.getTangent(t, q)
        const big = slow ? 0.16 : 0.1
        beads.set(k, p.x, p.y, p.z, big + Math.abs(q.x) * big * 0.9, big, big + Math.abs(q.z) * big * 0.9)
        ;(slow ? wait : ink).toArray(beads.tint.array, k * 3)
        k++
      }
    }
    for (; k < BEADS; k++) beads.set(k, 0, -99, 0, 0, 0, 0)
    beads.sent()
    fit(camera, view.yaw, view.pitch, corners, [W, H], [40, 46, 20, 24])
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    world.renderer.render(scene, camera)
    // The names are buttons of the page. They stand at the back edge of the blocks.
    o.onPlaces(blocks.map((b) => { const { x, z } = at(b), h = now.get(b.id)!.h; return { id: b.id, ...place(x, h + 0.1, z - (b.kind === 'service' ? DEEP : 0.95)) } }))
    return !o.still
  }
  arrange(...first)
  await world.open(scene, camera)
  return {
    set: arrange,
    over(id) { over = id; world.wake() },
    turn(dx, dy) { goal.yaw = clamp(goal.yaw - dx * 0.006, -1.2, 1.2); goal.pitch = clamp(goal.pitch + dy * 0.005, 0.25, 1.5); world.wake() },
    hit(x, y) {
      let best: string | null = null, close = 1e9
      for (const b of blocks) {
        const c = at(b), pts = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([u, v]) => place(c.x + u! * WIDE, now.get(b.id)?.h ?? 0, c.z + v! * DEEP)), mid = place(c.x, 0, c.z)
        const l = Math.min(...pts.map((s) => s.x)), r = Math.max(...pts.map((s) => s.x)), t = Math.min(...pts.map((s) => s.y)), u = Math.max(...pts.map((s) => s.y), mid.y)
        const far = Math.hypot(x - mid.x, y - mid.y)
        if (x >= l && x <= r && y >= t && y <= u && far < close) { close = far; best = b.id }
      }
      return best
    },
    dispose() { for (const w of ways) w.mesh.geometry.dispose(); world.dispose() },
  }
}
