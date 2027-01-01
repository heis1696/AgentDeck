import { BufferAttribute, BufferGeometry, Color, Euler, Matrix4, Mesh, Vector3, type Material } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import type { AvatarLook } from '../company'
import doc from '../avatar-assets/office-avatar.json'

/** One coloured chunk of a joint mesh. `tint` is multiplied with the baked vertex colours, if any. */
export interface Piece { geometry: BufferGeometry; tint: Color }
type Module = { slot: string; geometry: BufferGeometry }[]
type Palette = Record<string, string>

const modules: Record<string, { category: string; socket: string } | undefined> = doc.modules
const exclusive = doc.accessories.glasses

/** Concatenates plain position/normal/colour geometry into one vertex-coloured buffer. */
export function weld(pieces: readonly Piece[]): BufferGeometry {
  let vertices = 0
  let corners = 0
  for (const { geometry } of pieces) {
    vertices += geometry.attributes.position.count
    corners += geometry.index?.count ?? geometry.attributes.position.count
  }
  const position = new Float32Array(vertices * 3)
  const normal = new Float32Array(vertices * 3)
  const color = new Float32Array(vertices * 3)
  const index = vertices > 0xffff ? new Uint32Array(corners) : new Uint16Array(corners)
  let base = 0
  let corner = 0
  for (const { geometry, tint } of pieces) {
    const { position: p, normal: n, color: c } = geometry.attributes
    for (let i = 0; i < p.count; i++) {
      const at = (base + i) * 3
      position[at] = p.getX(i)
      position[at + 1] = p.getY(i)
      position[at + 2] = p.getZ(i)
      normal[at] = n.getX(i)
      normal[at + 1] = n.getY(i)
      normal[at + 2] = n.getZ(i)
      color[at] = tint.r * (c ? c.getX(i) : 1)
      color[at + 1] = tint.g * (c ? c.getY(i) : 1)
      color[at + 2] = tint.b * (c ? c.getZ(i) : 1)
    }
    const count = geometry.index?.count ?? p.count
    for (let i = 0; i < count; i++) index[corner++] = base + (geometry.index ? geometry.index.getX(i) : i)
    base += p.count
  }
  const out = new BufferGeometry()
  out.setAttribute('position', new BufferAttribute(position, 3))
  out.setAttribute('normal', new BufferAttribute(normal, 3))
  out.setAttribute('color', new BufferAttribute(color, 3))
  out.setIndex(new BufferAttribute(index, 1))
  return out
}

function choose(name: string, category: string) {
  if (!Object.hasOwn(doc.modules, name) || modules[name]?.category !== category) {
    throw new Error(`Unknown avatar ${category}: ${name}`)
  }
  return name
}

function swatch<T>(table: Record<string, T>, name: string, label: string): T {
  if (!Object.hasOwn(table, name)) throw new Error(`Unknown avatar ${label} colour: ${name}`)
  return table[name]
}

const defaults: Palette = Object.fromEntries(Object.entries(doc.slots).map(([slot, spec]) => [slot, spec.color]))

/** Slot colours of one look. Throws before anything is changed when the look is invalid. */
function paint(look: AvatarLook): Palette {
  const colors = { ...defaults }
  colors.skin = swatch(doc.palettes.skin, look.palette.skin, 'skin')
  colors.hair = swatch(doc.palettes.hair, look.palette.hair, 'hair')
  colors.pants = swatch(doc.palettes.pants, look.palette.pants, 'pants')
  return Object.assign(colors, swatch(doc.palettes.cloth, look.palette.cloth, 'cloth'))
}

/** Joint name -> modules welded onto it. The leader badge belongs to the seat, not to the saved look. */
function recipe(look: AvatarLook, leader: boolean): Record<string, string[]> {
  const extras = new Set(look.accessories.map(name => choose(name, 'accessory')))
  if (exclusive.every(name => extras.has(name))) throw new Error('Avatar glasses are mutually exclusive')
  if (leader) extras.add('badge_leader')
  // Sorted, so that the click order in the wardrobe does not defeat the cache.
  const worn = [...extras].sort()
  const joints: Record<string, string[]> = {
    head: [choose(look.head, 'head'), choose(look.hair, 'hair'), ...worn.filter(name => modules[name]?.socket === 'head')],
    spine: [choose(look.torso, 'torso'), 'neck_base', ...worn.filter(name => modules[name]?.socket !== 'head')],
    pelvis: ['pelvis_base']
  }
  const forearm = choose(look.forearm, 'forearm')
  for (const tag of ['L', 'R']) {
    joints['shoulder_' + tag] = ['upperarm_sleeve']
    joints['elbow_' + tag] = [forearm]
    for (const name of ['hand', 'fingers', 'thumb']) {
      joints[(name === 'hand' ? 'wrist' : name) + '_' + tag] = [name + '_' + tag]
    }
    joints['hip_' + tag] = ['thigh_base']
    joints['knee_' + tag] = ['shin_base']
    joints['ankle_' + tag] = ['shoe_sneaker']
  }
  return joints
}

/**
 * Shared, reference-counted joint meshes. Two people wearing the same jacket in the same colours use one
 * GPU buffer. A buffer is released with its last wearer, so wardrobe previews do not pile up.
 */
export async function loadParts(buffer: ArrayBuffer) {
  const { scene } = await new GLTFLoader().parseAsync(buffer, '')
  const library = new Map<string, Module>()
  const materials = new Set<Material>()
  for (const node of scene.children) {
    const pieces: Module = []
    node.traverse(mesh => {
      if (!(mesh instanceof Mesh)) return
      const material = mesh.material as Material
      materials.add(material)
      pieces.push({ slot: material.name.replace(/^slot_/, ''), geometry: mesh.geometry })
    })
    library.set(node.name, pieces)
  }
  materials.forEach(material => material.dispose())
  for (const name of Object.keys(doc.modules)) {
    if (!library.get(name)?.length) throw new Error(`Avatar asset is missing module ${name}`)
  }
  // Neck filler and badge never move relative to the chest, so bake their sockets into the chest mesh.
  const { neck, badge } = doc.sockets
  const [x, y, z] = doc.badgeEuler
  const pin = new Matrix4().makeRotationFromEuler(new Euler(x, y, z))
  pin.setPosition(new Vector3().fromArray(badge.position))
  library.get('badge_leader')!.forEach(piece => piece.geometry.applyMatrix4(pin))
  pin.makeTranslation(new Vector3().fromArray(neck.position))
  library.get('neck_base')!.forEach(piece => piece.geometry.applyMatrix4(pin))

  const tints = new Map<string, Color>()
  const tint = (hex: string) => {
    let color = tints.get(hex)
    if (!color) tints.set(hex, color = new Color(hex))
    return color
  }
  const build = (names: readonly string[], colors: Palette) =>
    weld(names.flatMap(name => library.get(name)!.map(({ slot, geometry }) => ({ geometry, tint: tint(colors[slot]) }))))

  const cache = new Map<string, { geometry: BufferGeometry; users: number }>()
  /** Eye, brow and mouth shapes look the same on everyone, so they live as long as the library. */
  const face: Record<string, BufferGeometry> = {}
  for (const [name, { category }] of Object.entries(doc.modules)) {
    if (category === 'eye' || category === 'brow' || category === 'mouth') face[name] = build([name], defaults)
  }
  return {
    face,
    /** Joint -> cache key. Only colours that the joint really shows take part in the key. */
    plan(look: AvatarLook, leader: boolean) {
      const colors = paint(look)
      return Object.entries(recipe(look, leader)).map(([joint, names]) => {
        const slots = new Set(names.flatMap(name => library.get(name)!.map(piece => piece.slot)))
        return { joint, key: names.join('+') + '|' + [...slots].map(slot => slot + colors[slot]).join(), names, colors }
      })
    },
    acquire({ key, names, colors }: { key: string; names: string[]; colors: Palette }) {
      let entry = cache.get(key)
      if (!entry) cache.set(key, entry = { geometry: build(names, colors), users: 0 })
      entry.users++
      return entry.geometry
    },
    release(key: string) {
      const entry = cache.get(key)
      if (!entry || --entry.users > 0) return
      cache.delete(key)
      entry.geometry.dispose()
    },
    dispose() {
      cache.forEach(entry => entry.geometry.dispose())
      cache.clear()
      Object.values(face).forEach(geometry => geometry.dispose())
      library.forEach(pieces => pieces.forEach(piece => piece.geometry.dispose()))
      library.clear()
    }
  }
}

export type Parts = Awaited<ReturnType<typeof loadParts>>
