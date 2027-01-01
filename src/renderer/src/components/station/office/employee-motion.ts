import { Vector3 } from 'three'
import type { CrewStateId } from '../stationModel'

type Expression = 'smile' | 'grin' | 'pout' | 'surprise' | 'ponder'
type Point = readonly [number, number, number]
type Hand = { at: Point; pitch: number; roll: number; curl: number; elbow: number }
type Stance = {
  lean: number; sway: number; lift: number
  nod: number; turn: number; tilt: number
  gazeX: number; gazeY: number; eyes: number; brow: number
  mouth: Expression; left: Hand; right: Hand; folder: number
}

function hand(at: Point, pitch: number, roll = 0, curl = 0.2, elbow = 0): Hand {
  return { at, pitch, roll, curl, elbow }
}

// Palm centres are in seat coordinates. Pitch rotates the fingers from up towards the desk.
const typingLeft = hand([-0.17, 0.90, 0.55], 1.57, 0.06, 0.33, 0.85)
const typingRight = hand([0.17, 0.90, 0.55], 1.57, -0.06, 0.33, 0.85)
const lapLeft = hand([-0.214, 0.745, 0.183], 2.18, 0.15, 0.28)
const lapRight = hand([0.214, 0.745, 0.183], 2.18, -0.15, 0.28)
const stances: Record<CrewStateId, Stance> = {
  executing: {
    lean: 0.052, sway: 0, lift: 0, nod: 0.08, turn: -0.11, tilt: 0,
    gazeX: -0.008, gazeY: -0.014, eyes: 0.87, brow: -0.16,
    mouth: 'smile', left: typingLeft, right: typingRight, folder: 0
  },
  queued: {
    lean: -0.03, sway: -0.018, lift: 0.013, nod: -0.045, turn: 0.02, tilt: -0.06,
    gazeX: 0.008, gazeY: 0.004, eyes: 1, brow: 0.14,
    mouth: 'smile', left: lapLeft, right: hand([0.328, 0.922, 0.257], 1.69, -0.1, 0.42, 0.46), folder: 0
  },
  parked: {
    lean: -0.079, sway: -0.09, lift: -0.035, nod: 0.19, turn: 0.045, tilt: 0.19,
    gazeX: 0, gazeY: 0, eyes: 0, brow: 0,
    mouth: 'surprise', left: lapLeft, right: lapRight, folder: 0
  },
  waiting: {
    lean: -0.021, sway: 0.047, lift: 0.012, nod: -0.04, turn: 0.11, tilt: -0.065,
    gazeX: 0.009, gazeY: 0.006, eyes: 1.04, brow: 0.32,
    mouth: 'smile', left: lapLeft, right: hand([0.495, 1.48, 0.205], 0.07, -0.15, 0.03), folder: 0
  },
  reviewing: {
    lean: 0.055, sway: -0.013, lift: 0, nod: 0.225, turn: -0.045, tilt: 0.06,
    gazeX: -0.009, gazeY: -0.019, eyes: 0.78, brow: -0.28,
    mouth: 'ponder', left: hand([-0.182, 1.016, 0.39], 1.1, -0.47, 0.84, 0.48),
    right: hand([0.182, 1.016, 0.39], 1.1, 0.47, 0.84, 0.48), folder: 1
  },
  delivered: {
    lean: -0.058, sway: 0, lift: 0.021, nod: -0.11, turn: 0.04, tilt: -0.07,
    gazeX: 0.004, gazeY: 0.007, eyes: 0.92, brow: 0.38,
    mouth: 'grin', left: hand([-0.495, 1.58, 0.12], -0.23, 0.28, 0.75),
    right: hand([0.495, 1.62, 0.135], -0.18, -0.28, 0.75), folder: 0
  },
  rejected: {
    lean: 0.026, sway: 0.042, lift: -0.009, nod: 0.129, turn: -0.18, tilt: -0.145,
    gazeX: -0.015, gazeY: -0.007, eyes: 0.73, brow: -0.38,
    mouth: 'ponder', left: lapLeft, right: hand([0.227, 1.246, 0.36], 0.17, 0.64, 0.68, 0.12), folder: 0
  },
  failed: {
    lean: 0.14, sway: -0.069, lift: -0.054, nod: 0.32, turn: -0.024, tilt: 0.135,
    gazeX: 0, gazeY: -0.017, eyes: 0.60, brow: 0.50,
    mouth: 'pout', left: hand([-0.29, 0.688, 0.226], 2.85, -0.18, 0.38),
    right: hand([0.299, 0.669, 0.211], 2.93, 0.22, 0.38), folder: 0
  },
  cancelled: {
    lean: -0.101, sway: 0.015, lift: -0.008, nod: 0.045, turn: 0.11, tilt: 0.035,
    gazeX: 0.008, gazeY: -0.004, eyes: 0.82, brow: -0.04,
    mouth: 'ponder', left: hand([-0.32, 0.879, 0.213], 2.12, -0.67, 0.43),
    right: hand([0.32, 0.895, 0.218], 2.06, 0.66, 0.43), folder: 0
  }
}

function armPose() {
  return { at: new Vector3(), pitch: 0, roll: 0, curl: 0, elbow: 0 }
}

export type ArmPose = ReturnType<typeof armPose>

function frame() {
  return {
    lean: 0, sway: 0, lift: 0, nod: 0, turn: 0, tilt: 0, gazeX: 0, gazeY: 0, eyes: 1, brow: 0,
    left: armPose(), right: armPose(), folder: 0, folderPitch: 1.25, breath: 0, mouthScale: 1, foot: 0
  }
}

const stanceFields = ['lean', 'sway', 'lift', 'nod', 'turn', 'tilt', 'gazeX', 'gazeY', 'eyes', 'brow', 'folder'] as const
const fields = [...stanceFields, 'folderPitch', 'breath', 'mouthScale', 'foot'] as const

function setHand(out: ArmPose, source: Hand) {
  out.at.set(...source.at)
  out.pitch = source.pitch
  out.roll = source.roll
  out.curl = source.curl
  out.elbow = source.elbow
}

function mixHand(out: ArmPose, target: ArmPose, alpha: number) {
  out.at.lerp(target.at, alpha)
  out.pitch += (target.pitch - out.pitch) * alpha
  out.roll += (target.roll - out.roll) * alpha
  out.curl += (target.curl - out.curl) * alpha
  out.elbow += (target.elbow - out.elbow) * alpha
}

function blinkAt(time: number, shift: number) {
  const phase = ((time + shift) % 4.63 + 4.63) % 4.63
  const pulse = Math.max(0, 1 - Math.abs(phase - 2.24) / 0.093)
  const echo = Math.max(0, 1 - Math.abs(phase - 2.47) / 0.073)
  return Math.max(pulse, echo * 0.81)
}

export function employeeMotion(seed: number, index: number) {
  const shift = (Math.imul(seed | 0, 0x45d9f3b) >>> 0) / 0x100000000 * 3.72 + index * 0.791
  const target = frame()
  const current = frame()
  let lastTime: number | undefined
  let expression: Expression = 'smile'
  let expressionBlend = 0
  const result: { current: typeof current; expression: Expression; mouthBlend: number; blink: number } = {
    current, expression, mouthBlend: 0, blink: 0
  }
  return function motion(time: number, state: CrewStateId, hover: boolean, initialize = false) {
    const stance = stances[state]
    const t = time + shift
    const dt = lastTime === undefined ? 0 : time - lastTime
    const blend = dt > 0 && dt < 0.26 ? 1 - Math.exp(-dt * 18) : 1
    if (!initialize) lastTime = time
    for (const key of stanceFields) target[key] = stance[key]
    target.folderPitch = 1.25
    target.mouthScale = 1
    target.foot = 0
    target.breath = 0.006 * Math.sin(t * 2.31)
    target.nod += 0.012 * Math.sin(t * 2.31 + 0.8)
    setHand(target.left, stance.left)
    setHand(target.right, stance.right)
    switch (state) {
      case 'executing': {
        const first = Math.sin(t * 17) + 0.4 * Math.sin(t * 30)
        const second = Math.cos(t * 20 + 0.8) + 0.35 * Math.sin(t * 33)
        target.left.at.y += 0.012 * first
        target.right.at.y += 0.012 * second
        target.left.at.x += 0.019 * Math.sin(t * 4)
        target.right.at.x += 0.018 * Math.sin(t * 4.9)
        target.left.at.z += 0.019 * Math.sin(t * 6.2)
        target.right.at.z += 0.017 * Math.cos(t * 7.3)
        target.left.curl += 0.15 * first
        target.right.curl += 0.15 * second
        target.turn += 0.077 * Math.sin(t * 1.6)
        break
      }
      case 'queued': {
        const look = Math.sin(t * 1.54)
        target.turn += 0.3 * look
        target.gazeX += 0.015 * look
        target.tilt += 0.034 * Math.cos(t * 1.54)
        target.foot = 0.11 * Math.max(0, Math.sin(t * 7.5)) ** 4
        target.right.curl += 0.35 * Math.max(0, Math.sin(t * 6)) ** 5
        break
      }
      case 'parked':
        target.nod += 0.1 * Math.sin(t * 1.4) ** 4
        target.tilt += 0.063 * Math.sin(t * 1.7)
        target.mouthScale = 0.49 + 0.12 * Math.sin(t * 2.31)
        break
      case 'waiting':
        target.right.at.y += 0.027 * Math.sin(t * 3.1)
        target.right.roll += 0.20 * Math.sin(t * 5.1)
        target.brow += 0.13 * Math.sin(t * 3.1)
        break
      case 'reviewing':
        target.gazeX += 0.013 * Math.sin(t * 4.2)
        target.nod += 0.045 * Math.max(0, Math.sin(t * 2.9)) ** 3
        target.folderPitch += 0.052 * Math.sin(t * 2.1)
        break
      case 'delivered': {
        const pump = Math.sin(t * 6.8)
        target.left.at.y += 0.087 * pump
        target.right.at.y -= 0.069 * pump
        target.lift += 0.016 * Math.sin(t * 13.6)
        target.tilt += 0.068 * pump
        target.mouthScale = 1.1 + 0.09 * Math.sin(t * 6.8)
        break
      }
      case 'rejected':
        target.right.at.y += 0.019 * Math.max(0, Math.sin(t * 4.1)) ** 3
        target.right.curl += 0.17 * Math.sin(t * 4.1)
        target.turn += 0.072 * Math.sin(t * 2)
        target.brow -= 0.14 * Math.sin(t * 2)
        break
      case 'failed':
        target.turn += 0.072 * Math.sin(t * 3.2) ** 3
        target.lift -= 0.017 * Math.sin(t * 2.05) ** 4
        target.mouthScale = 1.12
        break
      case 'cancelled':
        target.right.at.z -= 0.029 * Math.sin(t * 1.9) ** 2
        target.left.at.z -= 0.023 * Math.sin(t * 1.9) ** 2
        target.turn += 0.053 * Math.cos(t * 1.9)
        break
    }
    if (hover) {
      target.turn *= 0.28
      target.nod -= state === 'parked' ? 0.09 : 0.075
      target.tilt -= 0.05
      target.gazeX += 0.012
      target.gazeY += 0.006
      target.eyes = Math.max(target.eyes, state === 'parked' ? 0.46 : 0.98)
      target.brow += 0.32
    }
    for (const key of fields) current[key] += (target[key] - current[key]) * blend
    mixHand(current.left, target.left, blend)
    mixHand(current.right, target.right, blend)
    if (stance.mouth === expression) {
      expressionBlend *= 1 - blend
    } else {
      expressionBlend += blend * (1 - expressionBlend)
      if (expressionBlend >= 0.55) {
        expression = stance.mouth
        expressionBlend = 0.36 * (1 - blend)
      }
    }
    result.expression = expression
    result.mouthBlend = expressionBlend
    result.blink = blinkAt(time, shift)
    return result
  }
}
