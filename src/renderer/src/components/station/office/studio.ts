import {
  Box3, DirectionalLight, Group, HemisphereLight, Mesh, MeshBasicMaterial, Plane, PlaneGeometry, Texture, Vector3,
  type BufferGeometry, type Material, type Object3D
} from 'three'
import type { AvatarLibrary, Resident } from './company'
import { createFloor } from './floor'
import { readLook } from './directory'
export { loadAvatars } from './avatar'
import { createRoom } from './room'

import { createRadialShadowTexture } from './workstation-geo'
import { createWorkstation } from './workstation'

const accents = [0x5275d8, 0xde8750, 0x309988, 0xd95e78, 0x8366b4, 0x499ebd]

function eachMaterial(mesh: Mesh, visit: (material: Material) => void) {
  if (Array.isArray(mesh.material)) mesh.material.forEach(visit)
  else visit(mesh.material)
}

export function disposeStudio(root: Object3D) {
  const resources = new Set<Material | BufferGeometry | Texture>()
  root.traverse(obj => {
    if (obj instanceof DirectionalLight) obj.shadow.dispose()
    if (!(obj instanceof Mesh)) return
    resources.add(obj.geometry)
    eachMaterial(obj, material => {
      if (resources.has(material)) return
      resources.add(material)
      for (const value of Object.values(material)) if (value instanceof Texture) resources.add(value)
    })
  })
  resources.forEach(resource => resource.dispose())
  root.removeFromParent()
}

// Crop the skyline to the window in camera space, including while orbiting the cutaway.
function windowPlanes(root: Group) {
  const glass = root.getObjectByName('window-glass')!
  const bounds = new Box3().setFromObject(glass)
  const planes = Array.from({ length: 4 }, () => new Plane())
  for (const name of ['room-city', 'room-sky']) {
    root.getObjectByName(name)?.traverse(obj => {
      if (obj instanceof Mesh) eachMaterial(obj, mat => { mat.clippingPlanes = planes })
    })
  }
  return (dir: Vector3) => {
    const { min, max } = bounds
    const a = dir.x / dir.z
    const b = dir.y / dir.z
    planes[0].setComponents(1, 0, -a, -min.x + min.z * a + 0.02).normalize()
    planes[1].setComponents(-1, 0, a, max.x - min.z * a + 0.02).normalize()
    planes[2].setComponents(0, 1, -b, -min.y + min.z * b + 0.02).normalize()
    planes[3].setComponents(0, -1, b, max.y - min.z * b + 0.02).normalize()
  }
}

export function createStudio(members: Resident[], avatars: AvatarLibrary) {
  const layout = createFloor(members)
  const root = new Group()
  const room = createRoom(layout)
  root.add(room.root, layout.root)
  const crop = windowPlanes(room.root)
  const sun = new DirectionalLight(0xffead5, 1.95)
  sun.position.set(-10, 20, 10)
  sun.castShadow = true
  const span = Math.max(layout.width, layout.depth) * 0.68
  Object.assign(sun.shadow.camera, { left: -span, right: span, top: span, bottom: -span, near: 0.1, far: 52 })
  sun.shadow.camera.updateProjectionMatrix()
  sun.shadow.mapSize.set(1024, 1024)
  sun.shadow.normalBias = 0.012
  sun.shadow.bias = -0.00035
  sun.shadow.radius = 3
  const rim = new DirectionalLight(0x9eccff, 1.4)
  rim.position.set(4, 4, -6)
  root.add(sun, rim, new HemisphereLight(0xf2f6ff, 0xf2c8b0, 1.81))
  const shade = new MeshBasicMaterial({
    map: createRadialShadowTexture(), color: 0x482539, opacity: 0.46, transparent: true, depthWrite: false
  })
  const shadow = new PlaneGeometry(3.7, 2.88)
  const seats = layout.desks.map(({x,z,yaw}, i) => {
    const member = members[i]
    const index = member.slot
    const seed = Array.from(member.id).reduce((h,c) => (Math.imul(h,31)+c.charCodeAt(0))>>>0,7) % 10007
    const spec = { index, leader: member.leader, seed, accent: accents[seed % accents.length] }
    const group = new Group()
    const look = readLook(member.id)
    const employee = avatars.create(spec, look)
    const desk = createWorkstation(spec)
    const occlusion = new Mesh(shadow, shade)
    occlusion.position.set(0, 0.006, 0.38)
    occlusion.rotation.x = -Math.PI / 2
    occlusion.raycast = () => {}
    group.add(occlusion, desk.root)
    root.add(employee.root)
    employee.root.position.set(x,0,z)
    group.position.set(x, 0, z)
    group.rotation.y = yaw
    root.add(group)
    return { group, employee, desk, look, anchor: new Vector3(x, 1.51, z) }
  })
  return { root, room, seats, layout, crop, dispose() {
    for (const { employee } of seats) employee.dispose()
    disposeStudio(root)
  } }
}
