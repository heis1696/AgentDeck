import {
  MathUtils, OrthographicCamera, PCFSoftShadowMap, Raycaster, Scene, Vector2, Vector3, WebGLRenderer
} from 'three'
import { readLook } from './directory'
import { createStudio } from './studio'
import type { Resident, AvatarLook, AvatarLibrary } from './company'

export interface Frame {
  members: Resident[]
  preview?: { id: string; look: AvatarLook }
  focus: number
  paused: boolean
  hidden: boolean
}
export type CameraCommand = 'reset' | 'near' | 'far' | 'left' | 'right' | 'focus'
export type Viewport = ReturnType<typeof mountOffice>

export function mountOffice(canvas: HTMLCanvasElement, initial: Frame, avatars: AvatarLibrary,
  open: (index: number) => void, hover: (index: number) => void, fail: () => void) {
  const renderer = new WebGLRenderer({ canvas, antialias: true, alpha: true, powerPreference: 'low-power' })
  renderer.shadowMap.enabled = true
  renderer.shadowMap.type = PCFSoftShadowMap
  renderer.localClippingEnabled = true
  renderer.setPixelRatio(MathUtils.clamp(window.devicePixelRatio || 1, 1.35, 1.75))
  const scene = new Scene()
  const camera = new OrthographicCamera(-1, 1, 1, -1, 0.01, 60)
  const ray = new Raycaster()
  const point = new Vector2()
  const direction = new Vector3()
  const target = new Vector3()
  const projection = new Vector3()
  const abort = new AbortController()
  const opts = { signal: abort.signal }
  const reduced = window.matchMedia('(prefers-reduced-motion: reduce)')
  let frame = initial
  let studio: ReturnType<typeof createStudio>
  let width = 0, height = 0, yaw = 0.29, pitch = 0.49, zoom = 1
  let selected = -1, over = -1, raf = 0, time = 0, last = 0
  let lastWalk = false
  let dirty = true, onScreen = true, disposed = false
  let drag: { id: number; x: number; y: number; yaw: number; pitch: number; moved: boolean } | undefined

  function compose() {
    const { layout, seats } = studio
    const focus = seats[selected]?.anchor
    direction.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), Math.cos(yaw) * Math.cos(pitch))
    studio.crop(direction)
    target.set(0, 1.45, 0)
    if (focus) target.set(focus.x, 1.12, focus.z + 0.25)
    seats.forEach((seat,i) => {
      seat.group.visible = !focus || seat.group.position.z <= focus.z + 0.56
      seat.employee.root.visible = !focus || i === selected || seat.anchor.z < focus.z - 1.6
    })
    const aspect = width / height
    const w = layout.width * Math.cos(yaw) + layout.depth * Math.abs(Math.sin(yaw))
    const d = layout.depth * Math.cos(yaw) + layout.width * Math.abs(Math.sin(yaw))
    const h = d * Math.sin(pitch) + 3.35 * Math.cos(pitch)
    const half = (focus ? Math.max(2.58, 3.1 / aspect) : Math.max(w / aspect, h) * 1.075) / (2 * zoom)
    camera.position.copy(target).addScaledVector(direction, 42)
    camera.lookAt(target)
    camera.left = -half * aspect
    camera.right = half * aspect
    camera.far = 90
    camera.top = half
    camera.bottom = -half
    camera.updateProjectionMatrix()
    camera.updateMatrixWorld()
    canvas.parentElement?.querySelectorAll<HTMLElement>('.office-label').forEach((tag, i) => {
      const seat = seats[i]
      if (!seat) return
      projection.copy(seat.anchor).setY(2.17).project(camera)
      tag.style.left = (projection.x + 1) * 50 + '%'
      tag.style.top = (1 - projection.y) * 50 + '%'
      tag.hidden = (!!focus && i !== selected) || (!focus && over !== i && width / seats.length < 48) || Math.abs(projection.x) > 0.89 || Math.abs(projection.y) > 0.94
    })
  }

  function animating() { return !frame.paused && !reduced.matches }
  function schedule() {
    if (!raf && !disposed && !frame.hidden && onScreen && width && height) raf = requestAnimationFrame(draw)
  }
  function invalidate() { dirty = true; schedule() }
  function draw(now: number) {
    raf = 0
    if (disposed || frame.hidden || !onScreen || !width || !height) return
    const moving = animating()
    const interval = frame.members.length > 12 ? 62 : frame.members.length > 6 ? 48 : 32
    if (dirty || (moving && now - last >= interval)) {
      try {
        if (moving && last) time += Math.min(0.09, (now - last) / 1000)
        last = moving ? now : 0
        const {members} = frame
        const actors = studio.layout.step(time, members, reduced.matches)
        studio.room.pose(time, members[0].state, over >= 0)
        studio.seats.forEach(({ employee, desk, anchor }, i) => {
          const p = actors[i]
          const m = members[i]
          employee.root.position.set(p.x, 0, p.z)
          // Show the face even when editing a participant seated sideways at the conference table.
          employee.root.rotation.y = frame.preview?.id === m.id ? 0 : p.yaw
          anchor.set(p.x, 1.5, p.z)
          const poseTime = p.activity === 'walk' ? p.walkTime : time
          employee.pose(poseTime, m.state, i === over, p.activity)
          if (!moving) employee.pose(poseTime, m.state, i === over, p.activity)
          desk.pose(time, p.activity === 'desk' ? m.state : 'cancelled', i === over)
        })
        if (dirty || actors.some(p => p.activity === 'walk') || selected >= 0 || lastWalk) compose()
        lastWalk = actors.some(p => p.activity === 'walk')
        renderer.render(scene, camera)
        dirty = false
        if (!canvas.dataset.ready) canvas.dataset.ready = 'true'
      } catch { dispose(); fail(); return }
    }
    if (moving) schedule()
  }

  function pick(e: PointerEvent) {
    const rect = canvas.getBoundingClientRect()
    point.set((e.clientX - rect.left) / rect.width * 2 - 1, 1 - (e.clientY - rect.top) / rect.height * 2)
    ray.setFromCamera(point, camera)
    const hit = ray.intersectObjects(studio.seats.flatMap(s => [s.employee.root,s.group]).filter(g => g.visible), true).find(item => {
      for (let obj: typeof item.object | null = item.object; obj; obj = obj.parent) if (!obj.visible) return false
      return true
    })
    if (!hit) return -1
    let obj = hit.object
    while (obj.parent && obj.parent !== studio.root) obj = obj.parent
    return studio.seats.findIndex(s => s.group === obj || s.employee.root === obj)
  }
  function highlight(i: number) {
    if (over === i) return
    over = i
    canvas.style.cursor = i < 0 ? 'grab' : 'pointer'
    hover(i)
    invalidate()
  }
  function command(action: CameraCommand, i = 0) {
    if (action === 'reset' || action === 'focus') {
      selected = action === 'focus' ? i : -1
      yaw = selected < 0 ? 0.29 : 0.24
      pitch = selected < 0 ? 0.49 : 0.26
      zoom = 1
    } else if (action === 'left' || action === 'right') {
      yaw = MathUtils.clamp(yaw + (action === 'left' ? -0.18 : 0.18), -0.48, 0.78)
    } else zoom = MathUtils.clamp(zoom * (action === 'near' ? 1.2 : 1 / 1.2), 0.78, 2.25)
    highlight(-1)
    invalidate()
  }
  canvas.addEventListener('pointerdown', e => {
    if (drag || e.button !== 0) return
    canvas.setPointerCapture(e.pointerId)
    drag = { id:e.pointerId, x:e.clientX, y:e.clientY, yaw, pitch, moved:false }
  }, opts)
  canvas.addEventListener('pointermove', e => {
    if (!drag) { highlight(pick(e)); return }
    if (drag.id !== e.pointerId) return
    const dx = e.clientX - drag.x, dy = e.clientY - drag.y
    if (!drag.moved && Math.hypot(dx, dy) < 5) return
    drag.moved = true
    highlight(-1)
    yaw = MathUtils.clamp(drag.yaw - dx * 0.006, -0.48, 0.78)
    pitch = MathUtils.clamp(drag.pitch + dy * 0.005, 0.17, 0.88)
    invalidate()
  }, opts)
  canvas.addEventListener('pointerup', e => {
    if (e.pointerId !== drag?.id) return
    const hit = drag.moved ? -1 : pick(e)
    drag = undefined
    if (hit >= 0) open(hit)
  }, opts)
  canvas.addEventListener('lostpointercapture', () => { drag = undefined }, opts)
  canvas.addEventListener('pointerleave', () => highlight(-1), opts)
  canvas.addEventListener('webglcontextlost', () => { dispose(); fail() }, opts)
  reduced.addEventListener('change', invalidate, opts)
  const resize = new ResizeObserver(() => {
    width = canvas.clientWidth
    height = canvas.clientHeight
    if (width && height) renderer.setSize(width, height, false)
    invalidate()
  })
  const visibility = new IntersectionObserver(([entry]) => {
    onScreen = entry.isIntersecting
    last = 0
    if (onScreen) invalidate()
  })
  function update(next: Frame) {
    if (disposed) return
    const changed = !studio || frame.members.length !== next.members.length || frame.members.some((m,i) => {
      const n = next.members[i]
      return m.id !== n.id || m.slot !== n.slot || m.department !== n.department || m.leader !== n.leader
    })
    if (changed) {
      renderer.shadowMap.enabled = next.members.length <= 12
      renderer.setPixelRatio(next.members.length > 12 ? 1 : MathUtils.clamp(window.devicePixelRatio || 1,1.35,1.75))
      studio?.dispose()
      studio = createStudio(next.members, avatars)
      scene.add(studio.root)
    }
    if (changed || frame.focus !== next.focus) command(next.focus < 0 ? 'reset' : 'focus', next.focus)
    if (changed || next.preview !== frame.preview) {
      studio.seats.forEach((seat,i) => {
        const id = next.members[i].id
        if (next.preview?.id === id || frame.preview?.id === id) {
          seat.employee.setLook(next.preview?.id === id ? next.preview.look : readLook(id))
        }
      })
    }
    frame = next
    if (next.hidden) last = 0
    invalidate()
  }
  function dispose() {
    if (disposed) return
    disposed = true
    abort.abort()
    cancelAnimationFrame(raf)
    resize.disconnect()
    visibility.disconnect()
    studio?.dispose()
    avatars.dispose()
    renderer.dispose()
    renderer.forceContextLoss()
  }
  try {
    update(initial)
    resize.observe(canvas)
    visibility.observe(canvas)
  } catch (error) { dispose(); throw error }
  return { update, command, highlight, dispose }
}
