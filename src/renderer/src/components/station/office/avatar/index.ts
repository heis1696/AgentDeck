import { Group, Mesh, MeshStandardMaterial, type BufferGeometry, type Object3D } from 'three'
import doc from '../avatar-assets/office-avatar.json'
import type { Avatar, AvatarLibrary, AvatarLook } from '../company'
import type { SeatSpec } from '../contract'
import { createMotion } from './motion'
import { loadParts } from './parts'
import { clipboardGeometry, mugGeometry } from './props'
import { createSkeleton, solve, tags, type Body } from './rig'

/**
 * Parses the avatar GLB and builds people from it. All people share one material and, where the outfit
 * matches, their joint meshes. The avatars own no GPU resource: remove them with `avatar.dispose()`,
 * never with a scene-wide geometry sweep.
 */
export async function loadAvatars(buffer: ArrayBuffer): Promise<AvatarLibrary> {
  const parts = await loadParts(buffer)
  const material = new MeshStandardMaterial({ vertexColors: true, roughness: 0.76, metalness: 0 })
  const clipboard = clipboardGeometry()
  const mug = mugGeometry()
  const avatars = new Set<Avatar>()
  let closed = false

  function attach(parent: Object3D, name: string, geometry?: BufferGeometry, shadow = false) {
    const mesh = new Mesh(geometry, material)
    mesh.name = name
    mesh.castShadow = shadow
    mesh.receiveShadow = true
    parent.add(mesh)
    return mesh
  }

  function create(seat: SeatSpec, look: AvatarLook): Avatar {
    if (closed) throw new Error('Avatar library is disposed')
    const first = parts.plan(look, seat.leader)
    const { root, joints } = createSkeleton()
    root.name = seat.leader ? 'office avatar · leader' : 'office avatar'
    const worn = new Map<string, { mesh: Mesh; key: string }>()
    for (const piece of first) {
      // Fingers are too small to matter in the shadow map.
      const mesh = attach(joints[piece.joint], piece.joint + ' mesh', parts.acquire(piece), !/^(fingers|thumb)/.test(piece.joint))
      worn.set(piece.joint, { mesh, key: piece.key })
    }
    const mouth = attach(joints.mouth, 'mouth mesh', parts.face.mouth_smile)
    const eyes = tags.map(tag => attach(joints['eye_' + tag], 'eye mesh', parts.face['eye_open_' + tag]))
    tags.forEach(tag => attach(joints['brow_' + tag], 'brow mesh', parts.face['brow_' + tag]))
    const folder = attach(root, 'clipboard', clipboard, true)
    const grip = new Group()
    grip.name = 'mug grip'
    // The fist closes around the handle. The mug is upright when the thumb points up.
    grip.position.set(0.058, 0.082, 0.118)
    grip.rotation.z = Math.PI / 2
    joints.wrist_R.add(grip)
    const cup = attach(grip, 'coffee mug', mug, true)
    const motion = createMotion(seat)
    let gone = false

    function apply(body: Body) {
      const { rise, scale } = solve(joints, body)
      tags.forEach((tag, i) => {
        const side = i ? 1 : -1
        // Limb length changes on the meshes only. Scaling the joints would distort the children.
        worn.get('hip_' + tag)!.mesh.scale.y = scale
        worn.get('knee_' + tag)!.mesh.scale.y = scale
        const shut = body.eyes <= 0.15
        const shape = body.joy ? 'eye_happy_' : shut ? 'eye_closed_' : 'eye_open_'
        const eye = eyes[i]
        eye.geometry = parts.face[shape + tag]
        eye.position.set(body.gazeX, body.gazeY, 0)
        eye.scale.y = body.joy || shut ? 1 : body.eyes
        const brow = joints['brow_' + tag]
        brow.position.y = doc.sockets.brow_L.position[1] + body.browY
        brow.rotation.z = -side * body.browRot
      })
      mouth.geometry = parts.face[body.mouth]
      mouth.scale.set(body.mouthX, body.mouthY, 1)
      folder.visible = body.folder >= 0.1
      folder.scale.setScalar(body.folder)
      folder.position.lerpVectors(body.arms[0].at, body.arms[1].at, 0.5)
      folder.position.y = Math.max(0.962, folder.position.y - 0.006) + rise
      folder.position.z += 0.034
      folder.rotation.x = body.folderPitch
      cup.visible = body.mug >= 0.1
      cup.scale.setScalar(body.mug)
    }

    const avatar: Avatar = {
      root,
      pose(time, state, hovered, activity) {
        if (!gone) apply(motion(time, state, hovered, activity))
      },
      setLook(next) {
        if (gone) return
        // Plan first: an invalid look throws here and leaves the current outfit untouched.
        for (const piece of parts.plan(next, seat.leader)) {
          const slot = worn.get(piece.joint)!
          if (slot.key === piece.key) continue
          slot.mesh.geometry = parts.acquire(piece)
          parts.release(slot.key)
          slot.key = piece.key
        }
      },
      dispose() {
        if (gone) return
        gone = true
        avatars.delete(avatar)
        root.removeFromParent()
        root.clear()
        worn.forEach(slot => parts.release(slot.key))
        worn.clear()
      }
    }
    avatars.add(avatar)
    // A complete figure before the first pose() call, without starting this person's clock.
    apply(createMotion(seat)(0, 'executing', false, 'idle'))
    return avatar
  }

  return {
    create,
    dispose() {
      if (closed) return
      closed = true
      for (const avatar of [...avatars]) avatar.dispose()
      parts.dispose()
      clipboard.dispose()
      mug.dispose()
      material.dispose()
    }
  }
}
