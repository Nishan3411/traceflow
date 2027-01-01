import * as THREE from 'three'

interface Options {
  /** Draws one picture. Returns true while something still moves. */
  frame(dt: number, clock: number): boolean
  size?(w: number, h: number): void
  onLost?(): void
  shadows?: number
}
export type Stage = ReturnType<typeof stage>
export const ease = (t: number) => 1 - (1 - Math.min(1, Math.max(0, t))) ** 3

/** What every 3D picture needs: a renderer, the right size, and no work while it is out of sight or at rest. */
export function stage(canvas: HTMLCanvasElement, o: Options) {
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' })
  renderer.toneMapping = THREE.NoToneMapping
  renderer.shadowMap.enabled = !!o.shadows
  renderer.shadowMap.type = THREE.PCFShadowMap
  renderer.debug.checkShaderErrors = process.env.NODE_ENV !== 'production'
  const junk: { dispose(): void }[] = [renderer]
  let ready = false, seen = false, dead = false, frame = 0, before = 0, clock = 0, ratio = Math.min(devicePixelRatio, 2), slow = 0, count = 0, awake = true
  const draw = (dt: number) => { clock += dt; return o.frame(dt, clock) }
  const tick = (now: number) => {
    frame = 0
    const real = (now - before) / 1000 || 0.016
    before = now
    if (real < 0.2 && real > 0.024) slow++
    // Fewer pixels when a slow machine falls behind.
    if (++count >= 90) { if (slow > 40 && ratio > 1) { ratio = Math.max(1, ratio - 0.35); fit() } slow = count = 0 }
    awake = draw(Math.min(0.05, real))
    if (awake) wake()
  }
  const wake = () => {
    if (frame || dead || !ready || !seen || document.hidden) return
    if (!awake) before = performance.now() - 16
    awake = true
    frame = requestAnimationFrame(tick)
  }
  const fit = () => {
    const w = canvas.clientWidth, h = canvas.clientHeight
    if (!w || !h) return
    renderer.setPixelRatio(Math.min(devicePixelRatio, ratio))
    renderer.setSize(w, h, false)
    o.size?.(w, h)
    if (ready) draw(0)
  }
  const size = new ResizeObserver(fit)
  const sight = new IntersectionObserver(([e]) => {
    seen = !!e?.isIntersecting
    if (seen) { before = performance.now() - 16; wake() } else { cancelAnimationFrame(frame); frame = 0 }
  }, { rootMargin: '60px' })
  const lost = (e: Event) => { e.preventDefault(); o.onLost?.() }
  canvas.addEventListener('webglcontextlost', lost)
  document.addEventListener('visibilitychange', wake)
  return {
    renderer,
    keep: <T extends { dispose(): void }>(x: T): T => (junk.push(x), x),
    wake,
    /** Call once when the scene is built. Shaders are prepared without holding up the page. */
    async open(scene: THREE.Scene, camera: THREE.Camera) {
      await renderer.compileAsync(scene, camera)
      if (dead) return
      ready = true
      fit()
      size.observe(canvas)
      sight.observe(canvas)
    },
    dispose() {
      dead = true
      cancelAnimationFrame(frame)
      size.disconnect()
      sight.disconnect()
      document.removeEventListener('visibilitychange', wake)
      canvas.removeEventListener('webglcontextlost', lost)
      for (const x of junk) x.dispose()
    },
  }
}

/** The light of every scene: a dark room with long lamps that show on the edges of the metal, and one sun that casts the shadows. */
export function room(world: Stage, scene: THREE.Scene, dark: boolean, reach: number, map = 2048) {
  const place = new THREE.Scene(), pmrem = new THREE.PMREMGenerator(world.renderer), junk: { dispose(): void }[] = []
  place.background = new THREE.Color(dark ? 0x0b0c0f : 0x9aa0ab)
  const lamp = (x: number, y: number, z: number, w: number, h: number, d: number, power: number, tint = 0xffffff) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), new THREE.MeshBasicMaterial({ color: new THREE.Color(tint).multiplyScalar(power) }))
    m.position.set(x, y, z)
    place.add(m)
    junk.push(m.geometry, m.material)
  }
  lamp(0, 9, -4, 16, 0.2, 2.2, 9)
  lamp(3, 5, 10, 14, 1.2, 0.2, 3.4, 0xb9d0ff)
  lamp(-10, 4, 0, 0.2, 2.2, 10, 3.2)
  scene.environment = world.keep(pmrem.fromScene(place, 0.03)).texture
  scene.environmentIntensity = dark ? 0.62 : 0.8
  pmrem.dispose()
  for (const x of junk) x.dispose()
  const sun = new THREE.DirectionalLight(0xffffff, dark ? 1.7 : 1.9)
  sun.position.set(-reach * 0.35, reach, reach * 0.55)
  sun.castShadow = true
  sun.shadow.mapSize.set(map, map)
  Object.assign(sun.shadow.camera, { left: -reach, right: reach, top: reach, bottom: -reach, near: 0.1, far: reach * 3 })
  sun.shadow.normalBias = 0.03
  sun.shadow.radius = 4
  const floor = new THREE.Mesh(world.keep(new THREE.PlaneGeometry(reach * 8, reach * 8)), world.keep(new THREE.ShadowMaterial({ opacity: dark ? 0.55 : 0.2 })))
  floor.rotation.x = -Math.PI / 2
  floor.receiveShadow = true
  scene.add(sun, sun.target, floor)
  return { sun, floor }
}

/** Fine straight lines, given as pairs of points. */
export function rules(world: Stage, color: string, opacity = 1) {
  const geometry = world.keep(new THREE.BufferGeometry()), material = world.keep(new THREE.LineBasicMaterial({ color: new THREE.Color(color), transparent: true, opacity, depthWrite: false }))
  const mesh = new THREE.LineSegments(geometry, material)
  mesh.frustumCulled = false
  return { mesh, material, set(points: number[]) { geometry.setAttribute('position', new THREE.Float32BufferAttribute(points, 3)) } }
}

export interface Name { text: string; more?: string; x: number; y: number; tone: string; show?: number }
/** Writes names into a fixed set of elements over the canvas. */
export function write(pool: HTMLCollection | undefined, list: Name[]) {
  if (!pool) return
  for (let i = 0; i < pool.length; i++) {
    const e = pool[i] as HTMLElement, l = list[i]
    if (!l) { if (e.dataset.tone) e.dataset.tone = ''; continue }
    if (e.dataset.tone !== l.tone) e.dataset.tone = l.tone
    const text = l.more ? `${l.text}\u2002${l.more}` : l.text
    if (e.textContent !== text) e.textContent = text
    e.style.opacity = String(l.show ?? 1)
    e.style.transform = `translate(${l.x.toFixed(1)}px, ${l.y.toFixed(1)}px)`
  }
}

/** Puts a camera that looks from yaw and pitch exactly so far away that all points lie inside the picture, `pad` pixels from its edges (top, right, bottom, left). */
export function frame(camera: THREE.PerspectiveCamera, yaw: number, pitch: number, points: [number, number, number][], [w, h]: [number, number], pad: [number, number, number, number]) {
  camera.rotation.set(-pitch, yaw, 0, 'YXZ')
  camera.updateMatrixWorld()
  const [right, up, back] = [new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]
  camera.matrixWorld.extractBasis(right, up, back)
  const tan = Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)), v = new THREE.Vector3()
  const side = (axis: THREE.Vector3, low: number, high: number) => {
    let a = -Infinity, b = Infinity
    for (const p of points) { v.set(...p); const x = v.dot(axis), c = v.dot(back); a = Math.max(a, x + high * c); b = Math.min(b, x + low * c) }
    return { far: (a - b) / (high - low), at: (far: number) => (a - high * far + b - low * far) / 2 }
  }
  const x = side(right, (-1 + (2 * pad[3]) / w) * tan * camera.aspect, (1 - (2 * pad[1]) / w) * tan * camera.aspect), y = side(up, (-1 + (2 * pad[2]) / h) * tan, (1 - (2 * pad[0]) / h) * tan)
  const far = Math.max(x.far, y.far)
  camera.position.set(0, 0, 0).addScaledVector(right, x.at(far)).addScaledVector(up, y.at(far)).addScaledVector(back, far)
  return far
}
