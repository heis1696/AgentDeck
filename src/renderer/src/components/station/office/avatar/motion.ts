import { MathUtils } from 'three'
import type { Activity } from '../company'
import type { SeatSpec } from '../contract'
import { employeeMotion } from '../employee-motion'
import type { CrewStateId } from '../../stationModel'
import { bendLeg, createBody, rollFoot, type ArmTarget, type Body, type LegTarget } from './rig'

const { lerp, smoothstep } = MathUtils
const TAU = Math.PI * 2

// Longest frame gap that still animates. Anything else (same time, rewind, hidden tab) shows the final pose at once.
const GAP = 0.26
const FADE = 0.36

// Planted feet slide back at exactly 1 m/s, so a caller can pass the walked distance in metres as the walk time.
const STRIDE = 0.22
const DUTY = 0.58
const CYCLE = 2 * STRIDE / DUTY

type Point = readonly [number, number, number]

function arm(out: ArmTarget, at: Point, pitch: number, roll = 0, curl = 0.2, elbow = 0, yaw = 0) {
  out.at.set(...at)
  out.pitch = pitch
  out.roll = roll
  out.curl = curl
  out.elbow = elbow
  out.yaw = yaw
}

/** Right-hand target mirrored onto both arms. */
function bothArms(out: Body, [x, y, z]: Point, pitch: number, roll = 0, curl = 0.2, elbow = 0, yaw = 0) {
  arm(out.arms[0], [-x, y, z], pitch, -roll, curl, elbow, -yaw)
  arm(out.arms[1], [x, y, z], pitch, roll, curl, elbow, yaw)
}

function mixArm(out: ArmTarget, from: ArmTarget, to: ArmTarget, k: number) {
  out.at.lerpVectors(from.at, to.at, k)
  for (const key of ['pitch', 'yaw', 'roll', 'curl', 'elbow'] as const) out[key] = lerp(from[key], to[key], k)
}

const scalars = ['lean', 'twist', 'sway', 'lift', 'nod', 'turn', 'tilt', 'stand', 'gazeX', 'gazeY', 'eyes', 'browY', 'browRot',
  'mouthX', 'mouthY', 'folder', 'folderPitch', 'mug'] as const

function mixBody(out: Body, from: Body, to: Body, k: number) {
  for (const key of scalars) out[key] = lerp(from[key], to[key], k)
  for (const i of [0, 1]) {
    mixArm(out.arms[i], from.arms[i], to.arms[i], k)
    for (const key of ['pitch', 'yaw', 'bend', 'ankle'] as const) {
      out.legs[i][key] = lerp(from.legs[i][key], to.legs[i][key], k)
    }
  }
  const face = k < 0.5 ? from : to
  out.mouth = face.mouth
  out.joy = face.joy
}

function seated(out: Body) {
  out.stand = 0
  for (const leg of out.legs) Object.assign(leg, { pitch: -1.453, yaw: 0.12, bend: 1.453, ankle: 0 })
}

function standing(out: Body) {
  out.stand = 1
  for (const leg of out.legs) Object.assign(leg, { pitch: 0, yaw: 0.12, bend: 0, ankle: 0 })
}

/** One foot of the gait at cycle position u. Stance keeps the contact point still relative to the ground. */
function stepLeg(out: LegTarget, u: number, hip: number) {
  let ground: number
  let lift = 0
  let foot: number
  if (u < DUTY) {
    const k = u / DUTY
    ground = STRIDE * (1 - 2 * k)
    foot = -0.22 * (1 - smoothstep(k, 0, 0.16)) + 0.6 * smoothstep(k, 0.62, 1)
  } else {
    const k = (u - DUTY) / (1 - DUTY)
    const slope = -2 * STRIDE * (1 - DUTY) / DUTY
    // Cubic return that leaves and meets the ground at ground speed.
    ground = STRIDE * (-4 * k ** 3 + 6 * k * k - 1) + slope * (2 * k ** 3 - 3 * k * k + k)
    lift = 0.055 * Math.sin(Math.PI * k) ** 2
    foot = lerp(0.6, -0.22, smoothstep(k, 0, 0.9))
  }
  out.yaw = 0
  rollFoot(out, ground, lift, foot, hip)
}

/** Speech: opens the mouth in syllables during the active part of a turn. */
function speak(out: Body, t: number, amount: number) {
  if (amount < 0.4) return
  out.mouth = 'mouth_grin'
  out.mouthX = 0.86
  out.mouthY = 0.52 + 0.5 * amount * Math.abs(Math.sin(t * 7.1) * Math.sin(t * 3.3 + 0.6))
}

function neutral(out: Body, t: number) {
  out.sway = out.twist = out.turn = out.tilt = out.gazeX = out.gazeY = out.browY = out.browRot = 0
  out.lean = out.nod = out.folder = out.mug = 0
  out.folderPitch = 1.25
  out.eyes = out.mouthX = out.mouthY = 1
  out.mouth = 'mouth_smile'
  out.joy = false
  out.lift = 0.006 * Math.sin(t * 2.31)
}

// Scratch target for blending one gesture into a resting arm.
const speaker = createBody().arms[0]

type Play = (out: Body, t: number, time: number) => void
const plays: Record<Exclude<Activity, 'desk'>, Play> = {
  // Break at the desk: leaning back, hands on the belly, legs stretched out.
  idle(out, t) {
    seated(out)
    const look = Math.sin(t * 0.62)
    bothArms(out, [0.082, 0.925 + 0.006 * Math.sin(t * 2.31), 0.178], 2.75, 1.18, 0.36, 0.1)
    bendLeg(out.legs[0], 0.33, 0.545, 0, 1)
    bendLeg(out.legs[1], 0.4, 0.545 + 0.012, -0.12 - 0.09 * Math.sin(t * 2.6), 1)
    out.lean = -0.085
    out.nod = -0.03 + 0.02 * Math.sin(t * 1.1)
    out.turn = 0.3 * look
    out.tilt = 0.085 * Math.sin(t * 0.47 + 1)
    out.gazeX = 0.01 * look
    out.gazeY = 0.005
    // A content, closed-eye moment every now and then.
    out.joy = Math.sin(t * 0.55 + 2) > 0.72
  },
  // Table talk: attentive posture, people take turns speaking with open hands.
  meeting(out, t) {
    seated(out)
    const turn = smoothstep(Math.sin(t * 0.74), -0.1, 0.35)
    const beat = Math.sin(t * 3.4)
    bothArms(out, [0.214, 0.745, 0.183], 2.18, -0.15, 0.28)
    arm(speaker, [0.3, 1.045 + 0.03 * beat, 0.37 + 0.02 * Math.cos(t * 2.3)], 1.02, -0.1, 0.16 + 0.08 * beat, 0.3, -1.15)
    mixArm(out.arms[1], out.arms[1], speaker, turn)
    arm(speaker, [-0.26, 1.0 - 0.025 * beat, 0.38], 1.12, 0.1, 0.22, 0.3, 1.1)
    mixArm(out.arms[0], out.arms[0], speaker, turn * smoothstep(Math.sin(t * 1.9), -0.2, 0.5))
    out.lean = 0.04 + 0.03 * turn
    out.turn = 0.4 * Math.sin(t * 0.9 + 0.7)
    out.nod = 0.03 + 0.07 * (1 - turn) * Math.max(0, Math.sin(t * 3.1)) ** 2
    out.tilt = 0.05 * Math.sin(t * 0.8)
    out.gazeX = 0.011 * Math.sin(t * 0.9 + 0.7)
    out.browY = 0.008 * turn
    out.browRot = -0.08 * (1 - turn)
    speak(out, t, turn)
  },
  // Coffee break: mug at the chest, a sip every few seconds.
  coffee(out, t) {
    standing(out)
    const sip = smoothstep(Math.sin(t * 1.05), 0.45, 0.82)
    arm(out.arms[0], [-0.345, 0.535, 0.02], 3, 0.06, 0.45, 0.8, 1.1)
    arm(out.arms[1], [lerp(0.25, 0.135, sip), lerp(0.985, 1.245, sip), lerp(0.25, 0.305, sip)],
      1.57 - 0.6 * sip, 0, 0.9, 0.12, -1.57)
    out.mug = 1
    out.sway = -0.012
    out.turn = 0.14 * (1 - sip) * Math.sin(t * 0.7)
    out.nod = lerp(0.02, -0.07, sip)
    out.tilt = -0.03 - 0.03 * sip
    out.gazeX = 0.006 * (1 - sip)
    out.browY = 0.01 * sip
    out.joy = sip > 0.55
  },
  // Small talk: standing, hands alternate, now and then a laugh.
  chat(out, t) {
    standing(out)
    const turn = smoothstep(Math.sin(t * 0.83), -0.45, 0)
    const swap = 0.5 + 0.5 * Math.sin(t * 1.65)
    const beat = Math.sin(t * 4.2)
    bothArms(out, [0.345, 0.535, 0.02], 3, -0.06, 0.45, 0.8, -1.1)
    arm(speaker, [0.41, 1.17 + 0.035 * beat, 0.25], 0.5, -0.25, 0.12 + 0.08 * beat, 0.1, -0.6)
    mixArm(out.arms[1], out.arms[1], speaker, turn * lerp(0.72, 1, swap))
    arm(speaker, [-0.37, 1.1 - 0.035 * beat, 0.27], 0.7, 0.2, 0.16, 0.1, 0.8)
    mixArm(out.arms[0], out.arms[0], speaker, turn * lerp(1, 0, swap))
    out.twist = 0.09 * Math.sin(t * 1.65)
    out.turn = 0.1 * Math.sin(t * 0.9)
    out.nod = 0.03 * beat * turn + 0.05 * (1 - turn) * Math.sin(t * 2.7)
    out.tilt = -0.07 + 0.05 * Math.sin(t * 1.3)
    out.gazeX = 0.007 * Math.sin(t * 0.9)
    out.browY = 0.012 * turn
    out.browRot = 0.05
    out.joy = turn < 0.2
    speak(out, t, turn)
    if (out.joy) out.mouth = 'mouth_grin'
  },
  // Delivery: both hands hold the finished board out, with a slight bow.
  handoff(out, t) {
    standing(out)
    const offer = 0.5 + 0.5 * Math.sin(t * 1.9)
    bothArms(out, [0.184, 1.005 + 0.012 * offer, 0.4 + 0.045 * offer], 1.25, 0.42, 0.84, 0.3)
    out.folder = 1
    // The sheet leans towards the receiver.
    out.folderPitch = 1.95
    out.lean = 0.07 + 0.045 * offer
    out.nod = -0.02 + 0.05 * offer
    out.tilt = -0.05
    out.gazeY = 0.004
    out.browY = 0.014
    out.browRot = 0.06
    out.mouth = 'mouth_grin'
    out.mouthY = 0.85
  },
  walk(out, _t, time) {
    out.stand = 1
    const u = ((time / CYCLE) % 1 + 1) % 1
    // Highest over the planted foot, lowest while both feet touch the ground.
    const hip = 0.588 + 0.012 * Math.cos(TAU * 2 * (u - DUTY / 2))
    stepLeg(out.legs[0], u, hip)
    stepLeg(out.legs[1], (u + 0.5) % 1, hip)
    const swing = Math.cos(TAU * (u - 0.03))
    for (const i of [0, 1]) {
      const side = i ? 1 : -1
      const s = side * swing
      arm(out.arms[i], [side * 0.345, 0.56 + 0.045 * Math.abs(s), 0.01 + 0.19 * s],
        2.95 - 0.55 * Math.max(0, s), side * -0.06, 0.5, 0.8, side * -1.1)
    }
    out.lift = 0
    out.lean = 0.05
    out.twist = 0.09 * swing
    out.turn = -0.07 * swing
    out.sway = 0.01 * Math.sin(TAU * u)
    out.tilt = -0.02 * Math.sin(TAU * u)
  }
}

/** Seat-stable offset in seconds plus a personal blink rhythm. */
function temper({ seed, index }: SeatSpec) {
  const hash = (Math.imul((seed | 0) + 0x9e37, 0x45d9f3b) ^ Math.imul(index + 1, 0x2545f491)) >>> 0
  return { shift: hash % 9973 / 9973 * 17 + index * 2.39, pace: 3.7 + (hash >>> 16) % 997 / 997 * 1.9 }
}

/** 0 = open, 1 = shut. Roughly every third blink is a double one. */
function blinkAt(t: number, pace: number) {
  const round = Math.floor(t / pace)
  const at = t - round * pace
  const pulse = Math.max(0, 1 - Math.abs(at - 1.4) / 0.1)
  return round % 3 ? pulse : Math.max(pulse, 1 - Math.abs(at - 1.68) / 0.085)
}

/**
 * Body pose over time. `desk` keeps the nine task states of employee-motion, the other activities replace
 * the whole body. Every visible change of state or activity cross-fades from whatever was on screen.
 */
export function createMotion(seat: SeatSpec) {
  const desk = employeeMotion(seat.seed, seat.index)
  const { shift, pace } = temper(seat)
  const target = createBody()
  const from = createBody()
  const out = createBody()
  let mode: Activity | undefined
  let task: CrewStateId | undefined
  let last: number | undefined
  let fade = 0
  let attention = 0

  function atDesk(time: number, state: CrewStateId, hovered: boolean) {
    const { current: p, expression } = desk(time, state, hovered)
    seated(target)
    for (const key of ['lean', 'sway', 'nod', 'turn', 'tilt', 'eyes', 'folder', 'folderPitch'] as const) target[key] = p[key]
    target.lift = p.lift + p.breath
    target.gazeX = p.gazeX
    target.gazeY = p.gazeY
    ;[p.left, p.right].forEach((source, i) => {
      const hand = target.arms[i]
      const side = i ? 1 : -1
      arm(hand, [source.at.x, source.at.y, source.at.z], source.pitch, source.roll, source.curl, source.elbow)
      // The modular head is wider than the old one. Raised hands move out to stay clear of the ears.
      const raised = smoothstep(source.at.y, 1.18, 1.42)
      hand.at.x += side * 0.08 * raised
      // The new cheeks are fuller too, so a thinking hand rests under the chin instead of on the glasses.
      const chin = smoothstep(source.at.y, 1.1, 1.22) * (1 - smoothstep(source.at.y, 1.28, 1.45))
      hand.at.y -= 0.035 * raised + 0.075 * chin
    })
    // Foot tap: the heel stays down, so hip and knee give way by the same small angle.
    const tap = p.foot * 0.38
    target.legs[1].pitch -= tap
    target.legs[1].bend += tap
    target.legs[1].ankle -= p.foot
    target.browY = 0.045 * p.brow
    target.browRot = p.brow * (p.brow < 0 || expression === 'pout' ? 0.6 : 0.2)
    target.mouth = 'mouth_' + expression
    target.mouthX = expression === 'surprise' ? Math.min(1, p.mouthScale * 1.7) : p.mouthScale
    target.mouthY = target.mouthX
    target.joy = expression === 'grin'
  }

  /** Reads the face up towards the pointer without interrupting the activity. */
  function greet(k: number) {
    target.turn *= 1 - 0.7 * k
    target.nod -= 0.07 * k
    target.tilt -= 0.05 * k
    target.gazeX += 0.008 * k
    target.gazeY += 0.006 * k
    target.browY += 0.013 * k
    target.browRot += 0.05 * k
  }

  return function motion(time: number, state: CrewStateId, hovered: boolean, activity: Activity): Body {
    const dt = last === undefined ? 0 : time - last
    // Walking runs on its own clock, so entering or leaving it says nothing about the elapsed time.
    const clockChanged = dt !== 0 && (activity === 'walk') !== (mode === 'walk')
    const step = dt > 0 && dt < GAP ? dt : clockChanged ? 1 / 60 : 0
    last = time
    // Task states only show at the desk.
    if (activity !== mode || (activity === 'desk' && state !== task)) {
      mixBody(from, out, out, 1)
      fade = 1
      mode = activity
    }
    task = state
    fade = step ? Math.max(0, fade - step / FADE) : 0
    const t = time + shift
    if (activity === 'desk') {
      atDesk(time, state, hovered)
      attention = hovered ? 1 : 0
    } else {
      attention = step ? attention + ((hovered ? 1 : 0) - attention) * (1 - Math.exp(-step * 14)) : hovered ? 1 : 0
      neutral(target, t)
      plays[activity](target, t, time)
      greet(attention)
    }
    target.eyes *= 1 - 0.98 * blinkAt(t, pace)
    mixBody(out, target, from, smoothstep(fade, 0, 1))
    out.gazeX = MathUtils.clamp(out.gazeX, -0.012, 0.012)
    out.gazeY = MathUtils.clamp(out.gazeY, -0.012, 0.012)
    return out
  }
}
