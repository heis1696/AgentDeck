import { Euler, Group, MathUtils, Quaternion, Vector3 } from 'three'
import doc from '../avatar-assets/office-avatar.json'

// Runtime port of scripts/office-avatar/rig.py. Index 0 is the _L side (-X), index 1 the _R side.
export const tags = ['L', 'R'] as const
const { upperArm, foreArm, palm: palmOffset, thigh, shin, ankle: sole, standingLegScale } = doc.limb
const toe = 0.19
const heel = -0.095

/** Palm centre in root space at the nominal hip height. Euler XYZ turns the fingers from up (+Y). */
export interface ArmTarget { at: Vector3; pitch: number; yaw: number; roll: number; curl: number; elbow: number }
/** Negative pitch swings the thigh forward. All angles are local to the parent joint. */
export interface LegTarget { pitch: number; yaw: number; bend: number; ankle: number }

export function createBody() {
  const arm = (): ArmTarget => ({ at: new Vector3(), pitch: 0, yaw: 0, roll: 0, curl: 0, elbow: 0 })
  const leg = (): LegTarget => ({ pitch: 0, yaw: 0, bend: 0, ankle: 0 })
  return {
    lean: 0, twist: 0, sway: 0, lift: 0, nod: 0, turn: 0, tilt: 0,
    /** 0 = seated leg length and desk-edge clearance, 1 = standing. */
    stand: 0,
    arms: [arm(), arm()], legs: [leg(), leg()],
    gazeX: 0, gazeY: 0, eyes: 1, browY: 0, browRot: 0, mouthX: 1, mouthY: 1,
    folder: 0, folderPitch: 1.25, mug: 0,
    mouth: 'mouth_smile', joy: false
  }
}
export type Body = ReturnType<typeof createBody>

/** Two-bone leg solve. Ankle target is `forward` and `down` from the hip, `foot` is the sole pitch (toes down > 0). */
export function bendLeg(out: LegTarget, forward: number, down: number, foot: number, scale: number) {
  const a = thigh * scale
  const b = shin * scale
  const d = Math.min(Math.hypot(forward, down), (a + b) * 0.9999)
  out.pitch = -Math.atan2(forward, down) - Math.acos(MathUtils.clamp((a * a + d * d - b * b) / (2 * a * d), -1, 1))
  out.bend = Math.PI - Math.acos(MathUtils.clamp((a * a + b * b - d * d) / (2 * a * b), -1, 1))
  out.ankle = foot - out.pitch - out.bend
}

/** Rolls a planted foot over its heel or toe. `ground` is where the ankle would be if the sole were flat. */
export function rollFoot(out: LegTarget, ground: number, lift: number, foot: number, hip: number) {
  const pivot = foot > 0 ? toe : heel
  const forward = ground + pivot + sole * Math.sin(foot) - pivot * Math.cos(foot)
  const height = lift + sole * Math.cos(foot) + pivot * Math.sin(foot)
  bendLeg(out, forward, hip - height, foot, standingLegScale)
}

/** Joint groups by contract name. Arms hang off the root because the solver places them. */
export function createSkeleton() {
  const root = new Group()
  const joints: Record<string, Group> = { root }
  for (const [name, { position }] of Object.entries(doc.sockets)) {
    const joint = joints[name] = new Group()
    joint.name = name
    if (position) joint.position.fromArray(position)
  }
  for (const [name, { parent }] of Object.entries(doc.sockets)) joints[parent].add(joints[name])
  return { root, joints }
}

const up = new Vector3(0, 1, 0)
const euler = new Euler()
const palm = new Quaternion()
const wrist = new Vector3()
const axis = new Vector3()
const pole = new Vector3()

/** Extra height that carries a hand over the front edge of a desk on its way to or from the lap. */
function edgeClearance(target: ArmTarget, flex: number) {
  const reach = 0.025 * Math.sin(target.pitch) + 0.081 * Math.max(0, Math.sin(target.pitch + flex))
  const forward = target.at.z + Math.max(0.048, reach + 0.023)
  const edge = 0.931 - 0.054 * MathUtils.smoothstep(target.at.z, 0.414, 0.493)
  const drop = -0.025 * Math.cos(target.pitch) - 0.081 * Math.cos(target.pitch + flex)
  return Math.max(0, Math.max(edge, 0.859 + drop) - target.at.y) * MathUtils.smoothstep(forward, 0.273, 0.316)
}

/** Writes one body pose into the joints. Returns the hip rise that keeps the lower sole on the floor. */
export function solve(joints: Record<string, Group>, body: Body) {
  const { pelvis, spine } = doc.sockets
  const scale = MathUtils.lerp(1, standingLegScale, body.stand)
  let low = Infinity
  tags.forEach((tag, i) => {
    const { pitch, yaw, bend, ankle } = body.legs[i]
    joints['hip_' + tag].rotation.set(pitch, (i ? 1 : -1) * yaw, 0, 'YXZ')
    joints['knee_' + tag].position.y = -thigh * scale
    joints['knee_' + tag].rotation.x = bend
    joints['ankle_' + tag].position.y = -shin * scale
    joints['ankle_' + tag].rotation.x = ankle
    const foot = pitch + bend + ankle
    const height = -scale * (thigh * Math.cos(pitch) + shin * Math.cos(pitch + bend)) - sole * Math.cos(foot)
    low = Math.min(low, height - Math.max(toe * Math.sin(foot), heel * Math.sin(foot), 0))
  })
  const rise = -low - pelvis.position[1]
  joints.pelvis.position.set(body.sway * 0.4, pelvis.position[1] + rise, pelvis.position[2])
  const torso = joints.spine
  torso.position.set(body.sway, spine.position[1] + rise + body.lift, spine.position[2])
  torso.rotation.set(body.lean, body.twist, body.sway * -0.8)
  torso.updateMatrix()
  joints.neck.rotation.set(body.nod, body.turn, body.tilt)

  tags.forEach((tag, i) => {
    const side = i ? 1 : -1
    const target = body.arms[i]
    const upper = joints['shoulder_' + tag]
    const fore = joints['elbow_' + tag]
    const hand = joints['wrist_' + tag]
    upper.position.set(side * 0.257, 0.351, 0.018).applyMatrix4(torso.matrix)
    palm.setFromEuler(euler.set(target.pitch, target.yaw, target.roll))
    const flex = target.curl * 1.45
    wrist.copy(up).applyQuaternion(palm).multiplyScalar(-palmOffset).add(target.at)
    wrist.y += rise + edgeClearance(target, flex) * (1 - body.stand)
    axis.subVectors(wrist, upper.position)
    const distance = MathUtils.clamp(axis.length(), 0.01, upperArm + foreArm - 0.0001)
    axis.normalize()
    const along = (distance * distance + upperArm ** 2 - foreArm ** 2) / (2 * distance)
    const away = Math.sqrt(Math.max(0, upperArm ** 2 - along * along))
    // Low `elbow` bends outward and down, high `elbow` keeps the forearm above the desk.
    pole.set(side * (0.92 - target.elbow * 0.57), -0.84 + target.elbow * 1.25, -0.28 - target.elbow * 0.34)
    pole.addScaledVector(axis, -pole.dot(axis)).normalize()
    fore.position.copy(upper.position).addScaledVector(axis, along).addScaledVector(pole, away)
    hand.position.copy(upper.position).addScaledVector(axis, distance)
    upper.quaternion.setFromUnitVectors(up, pole.subVectors(fore.position, upper.position).normalize())
    fore.quaternion.setFromUnitVectors(up, pole.subVectors(hand.position, fore.position).normalize())
    hand.quaternion.copy(palm)
    joints['fingers_' + tag].rotation.x = flex
    joints['thumb_' + tag].rotation.z = side * (0.62 - target.curl * 0.5)
  })
  return { rise, scale }
}
