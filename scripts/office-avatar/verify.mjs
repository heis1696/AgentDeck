// Loads the GLB with the real three.js GLTFLoader and checks the module contract.
// node scripts/office-avatar/verify.mjs
import assert from 'node:assert/strict'
import { readFileSync, statSync } from 'node:fs'
import { Box3, Vector3 } from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

const dir = new URL('../../src/renderer/src/components/station/office/avatar-assets/', import.meta.url)
const manifest = JSON.parse(readFileSync(new URL('office-avatar.json', dir), 'utf8'))
const file = new URL(manifest.asset, dir)
const bytes = readFileSync(file)
const json = JSON.parse(bytes.subarray(20, 20 + bytes.readUInt32LE(12)).toString())
assert.equal(json.extensionsRequired, undefined, 'no decoder extensions')
assert.equal(json.images, undefined, 'no textures')
assert.ok(json.buffers.every(b => !b.uri), 'self-contained')

const { scene } = await new GLTFLoader().parseAsync(
  bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength), '')
assert.deepEqual(scene.children.map(c => c.name).sort(), Object.keys(manifest.modules).sort())

const parts = {}
let triangles = 0
for (const node of scene.children) {
  const spec = manifest.modules[node.name]
  assert.deepEqual([...node.position, ...node.scale, node.quaternion.w], [0, 0, 0, 1, 1, 1, 1], node.name + ' keeps its local origin')
  const meshes = []
  node.traverse(o => { if (o.isMesh) meshes.push(o) })
  assert.deepEqual(meshes.map(m => m.material.name), spec.slots.map(s => 'slot_' + s), node.name + ' slots')
  let count = 0
  for (const mesh of meshes) {
    const { position, normal, color } = mesh.geometry.attributes
    // Equal plain layouts let the renderer merge parts per joint.
    assert.ok(!position.isInterleavedBufferAttribute && !normal.isInterleavedBufferAttribute && !color.isInterleavedBufferAttribute)
    assert.ok(color.itemSize === 4 && color.normalized && mesh.material.vertexColors)
    assert.ok([...position.array, ...normal.array].every(Number.isFinite), node.name)
    count += mesh.geometry.index.count / 3
  }
  assert.equal(count, spec.triangles, node.name)
  triangles += count
  parts[node.name] = new Box3().setFromObject(node)
}

const category = name => Object.keys(manifest.modules).filter(k => manifest.modules[k].category === name)
assert.ok(category('hair').length >= 4 && category('torso').length >= 3 && category('accessory').length >= 3)
const size = name => parts[name].getSize(new Vector3())
assert.ok(Math.abs(parts.shoe_sneaker.min.y + manifest.limb.ankle) < 1e-3, 'sole meets the floor')
assert.ok(Math.abs(size('pelvis_base').y - 0.18) < 0.01 && Math.abs(manifest.sockets.pelvis.position[1] + parts.pelvis_base.min.y - 0.54) < 0.005, 'pelvis rests on the 0.54 seat')
assert.ok(parts.upperarm_sleeve.max.y > manifest.limb.upperArm && parts.forearm_ribcuff.max.y < manifest.limb.foreArm, 'arms extend along +Y')
assert.ok(parts.thigh_base.min.y < -manifest.limb.thigh, 'legs extend along -Y')
for (const look of Object.values(manifest.looks)) {
  for (const name of [look.hair, look.torso, look.forearm, ...look.accessories]) assert.ok(manifest.modules[name], name)
}
console.log(`office-avatar OK: ${scene.children.length} modules, ${triangles} triangles, ${(statSync(file).size / 1024).toFixed(0)} KB`)
