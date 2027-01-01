import { BufferGeometry, Color, CylinderGeometry, Group, Mesh, SphereGeometry, TorusGeometry } from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import type { CrewStateId } from '../stationModel'
import type { SeatSpec } from './contract'
import {
  STATE_SIGNALS,
  WORKSTATION_COLORS,
  type WorkstationMaterials,
  bakeTransform,
  clayMat,
  configureShadowMesh,
  createCurveTubeGeo,
  createShadowQuadGeo,
  mergePartGeometries,
  paintGeometry,
  shadowDecalMat
} from './workstation-geo'

export interface DeskAndMonitorController {
  group: Group
  updatePose(time: number, state: CrewStateId, hovered: boolean): void
}

/**
 * Builds the desk and left-front monitor:
 * - Desk bounds strictly within x in [-1.02, +1.02], z in [0.32, 1.18], top y = 0.83
 * - Monitor centered at (-0.39, 1.13, 0.98), max y <= 1.39, screen faces -Z (employee),
 *   sculpted rear design faces +Z (camera), leaving employee face unobstructed.
 */
export function buildDeskAndMonitor(seat: SeatSpec, mats: WorkstationMaterials): DeskAndMonitorController {
  const group = new Group()
  group.name = 'desk-and-monitor'

  // --- Desk Tabletop (y = 0.786 .. 0.830 exact) ---
  const tabletopMesh = configureShadowMesh(
    new Mesh(
      paintGeometry(
        bakeTransform(new RoundedBoxGeometry(2.0, 0.044, 0.84, 2, 0.016), { y: 0.808, z: 0.75 }),
        WORKSTATION_COLORS.deskTop
      ),
      mats.clayBatchMat
    )
  )
  tabletopMesh.name = 'desk-top'

  const apronParts: BufferGeometry[] = [
    paintGeometry(bakeTransform(new RoundedBoxGeometry(1.94, 0.036, 0.78, 2, 0.012), { y: 0.78, z: 0.75 }), WORKSTATION_COLORS.deskEdge),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(1.52, 0.046, 0.068, 2, 0.012), { y: 0.738, z: 1.08 }), WORKSTATION_COLORS.deskEdge),
    paintGeometry(bakeTransform(new CylinderGeometry(0.032, 0.032, 0.006, 14), { x: -0.66, y: 0.831, z: 1.05 }), WORKSTATION_COLORS.metalDark)
  ]
  const apronMesh = configureShadowMesh(new Mesh(mergePartGeometries(apronParts), mats.clayBatchMat))
  apronMesh.name = 'desk-apron'

  // --- Metal Sled Frame & Feet ---
  const frameParts: BufferGeometry[] = []
  for (const side of [-1, 1]) {
    const lx = side * 0.88
    frameParts.push(
      paintGeometry(
        createCurveTubeGeo(
          [
            [lx, 0.768, 0.43],
            [lx, 0.046, 0.43],
            [lx, 0.032, 0.465],
            [lx, 0.032, 1.035],
            [lx, 0.046, 1.07],
            [lx, 0.768, 1.07]
          ],
          0.023,
          18,
          8
        ),
        WORKSTATION_COLORS.metalSlate
      ),
      paintGeometry(
        bakeTransform(new RoundedBoxGeometry(0.088, 0.018, 0.68, 1, 0.006), { x: lx, y: 0.758, z: 0.75 }),
        WORKSTATION_COLORS.metalSlate
      )
    )
    for (const fz of [0.465, 1.035]) {
      frameParts.push(
        paintGeometry(bakeTransform(new CylinderGeometry(0.027, 0.031, 0.018, 12), { x: lx, y: 0.009, z: fz }), WORKSTATION_COLORS.metalDark),
        paintGeometry(bakeTransform(new CylinderGeometry(0.027, 0.027, 0.028, 12), { x: lx, y: 0.09, z: fz }), WORKSTATION_COLORS.metalSilver)
      )
    }
  }
  frameParts.push(
    paintGeometry(createCurveTubeGeo([[0.895, 0.68, 0.61], [0.948, 0.68, 0.61], [0.955, 0.7, 0.61]], 0.01, 7, 6), WORKSTATION_COLORS.metalSlate),
    paintGeometry(bakeTransform(new TorusGeometry(0.033, 0.005, 7, 16), { rx: Math.PI / 2, x: -0.66, y: 0.832, z: 1.05 }), WORKSTATION_COLORS.metalSilver)
  )
  const frameMesh = configureShadowMesh(new Mesh(mergePartGeometries(frameParts), mats.metalBatchMat))
  frameMesh.name = 'desk-frame'

  const deskFloorShadows = new Mesh(
    mergePartGeometries([
      createShadowQuadGeo(0.28, 0.94, -0.88, 0.002, 0.75),
      createShadowQuadGeo(0.28, 0.94, 0.88, 0.002, 0.75)
    ]),
    shadowDecalMat(mats.shadowTex, 0.22)
  )
  deskFloorShadows.name = 'desk-floor-shadows'
  deskFloorShadows.castShadow = false
  deskFloorShadows.receiveShadow = false

  group.add(tabletopMesh, apronMesh, frameMesh, deskFloorShadows)

  // --- Monitor at (-0.39, 1.13, 0.98) ---
  const monitorRoot = new Group()
  monitorRoot.name = 'monitor'
  monitorRoot.position.set(-0.39, 0.83, 0.98)
  monitorRoot.rotation.y = -0.16

  const screenMat = clayMat(WORKSTATION_COLORS.monitorScreen, {
    roughness: 0.34,
    metalness: 0.04,
    emissive: STATE_SIGNALS.executing.screenColor,
    emissiveIntensity: 0.5
  })
  const uiBlockMat = clayMat(mats.palette.light, {
    roughness: 0.55,
    emissive: STATE_SIGNALS.executing.screenColor,
    emissiveIntensity: 0.35
  })
  const statusRingMat = clayMat(STATE_SIGNALS.executing.color, {
    roughness: 0.38,
    emissive: STATE_SIGNALS.executing.color,
    emissiveIntensity: 1.0
  })

  const standMesh = configureShadowMesh(
    new Mesh(
      mergePartGeometries([
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.26, 0.018, 0.175, 2, 0.008), { y: 0.009, z: 0.02 }), WORKSTATION_COLORS.metalSilver),
        paintGeometry(createCurveTubeGeo([[0, 0.016, 0.052], [0, 0.14, 0.064], [0, 0.275, 0.042], [0, 0.295, 0.022]], 0.019, 11, 8), WORKSTATION_COLORS.metalSilver),
        paintGeometry(bakeTransform(new CylinderGeometry(0.042, 0.044, 0.022, 14), { rx: Math.PI / 2, y: 0.295, z: 0.028 }), WORKSTATION_COLORS.metalSilver),
        paintGeometry(
          createCurveTubeGeo(
            [[0.045, 0.22, 0.04], [0.065, 0.1, 0.068], [-0.12, 0.02, 0.09], [-0.255, 0.002, 0.11]],
            0.0075,
            10,
            6
          ),
          WORKSTATION_COLORS.metalDark
        )
      ]),
      mats.metalBatchMat
    )
  )
  standMesh.name = 'monitor-stand'

  const headGroup = new Group()
  headGroup.name = 'monitor-head'
  headGroup.position.set(0, 0.3, 0)

  const headClayParts: BufferGeometry[] = [
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.57, 0.45, 0.046, 3, 0.02), { z: 0 }), WORKSTATION_COLORS.monitorBody),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.36, 0.27, 0.026, 2, 0.013), { y: -0.012, z: 0.022 }), WORKSTATION_COLORS.monitorBody),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.24, 0.18, 0.012, 2, 0.005), { y: -0.012, z: 0.034 }), WORKSTATION_COLORS.monitorSpine),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.17, 0.03, 0.04, 2, 0.011), { y: 0.236, z: 0.002 }), WORKSTATION_COLORS.monitorSpine),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.535, 0.41, 0.014, 2, 0.005), { z: -0.02 }), WORKSTATION_COLORS.monitorBezel),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.16, 0.007, 0.008, 1, 0.002), { y: 0.092, z: 0.038 }), WORKSTATION_COLORS.monitorBezel),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.16, 0.007, 0.008, 1, 0.002), { y: 0.072, z: 0.038 }), WORKSTATION_COLORS.monitorBezel),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.16, 0.007, 0.008, 1, 0.002), { y: 0.052, z: 0.038 }), WORKSTATION_COLORS.monitorBezel),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.22, 0.014, 0.01, 1, 0.004), { y: -0.175, z: 0.022 }), mats.palette.base)
  ]
  const headBodyMesh = configureShadowMesh(new Mesh(mergePartGeometries(headClayParts), mats.clayBatchMat))
  headBodyMesh.name = 'monitor-body'

  const headMetalParts: BufferGeometry[] = [
    paintGeometry(
      bakeTransform(new CylinderGeometry(0.038, 0.042, 0.01, 18), { rx: Math.PI / 2, y: -0.01, z: 0.042 }),
      WORKSTATION_COLORS.metalSilver
    )
  ]
  if (seat.leader) {
    headMetalParts.push(
      paintGeometry(bakeTransform(new RoundedBoxGeometry(0.12, 0.013, 0.01, 1, 0.004), { y: 0.12, z: 0.038 }), WORKSTATION_COLORS.leaderGold)
    )
  }
  const headMetalMesh = configureShadowMesh(new Mesh(mergePartGeometries(headMetalParts), mats.metalBatchMat), false, true)
  headMetalMesh.name = 'monitor-rear-emblem'

  const rearStatusMesh = configureShadowMesh(
    new Mesh(
      mergePartGeometries([
        bakeTransform(new TorusGeometry(0.045, 0.0055, 8, 20), { y: -0.01, z: 0.044 }),
        bakeTransform(new RoundedBoxGeometry(0.24, 0.014, 0.012, 1, 0.005), { y: 0.168, z: 0.023 }),
        bakeTransform(new SphereGeometry(0.007, 8, 7), { y: 0.236, z: 0.022 })
      ]),
      statusRingMat
    ),
    false,
    false
  )
  rearStatusMesh.name = 'monitor-status-lights'

  const screenMesh = configureShadowMesh(
    new Mesh(bakeTransform(new RoundedBoxGeometry(0.495, 0.365, 0.008, 1, 0.003), { z: -0.025 }), screenMat),
    false,
    false
  )
  screenMesh.name = 'monitor-screen'

  const uiBlocksMesh = configureShadowMesh(
    new Mesh(
      mergePartGeometries([
        bakeTransform(new RoundedBoxGeometry(0.1, 0.29, 0.006, 1, 0.002), { x: 0.17, y: 0, z: -0.029 }),
        bakeTransform(new RoundedBoxGeometry(0.32, 0.048, 0.006, 1, 0.002), { x: -0.06, y: 0.115, z: -0.029 }),
        bakeTransform(new RoundedBoxGeometry(0.3, 0.1, 0.006, 1, 0.002), { x: -0.065, y: 0.02, z: -0.029 }),
        bakeTransform(new RoundedBoxGeometry(0.26, 0.08, 0.006, 1, 0.002), { x: -0.045, y: -0.095, z: -0.029 })
      ]),
      uiBlockMat
    ),
    false,
    false
  )
  uiBlocksMesh.name = 'monitor-screen-ui'

  headGroup.add(headBodyMesh, headMetalMesh, rearStatusMesh, screenMesh, uiBlocksMesh)
  monitorRoot.add(standMesh, headGroup)
  group.add(monitorRoot)

  const targetColor = new Color()
  const targetScreenColor = new Color()

  const updatePose = (time: number, state: CrewStateId, hovered: boolean): void => {
    const sig = STATE_SIGNALS[state]
    targetColor.setHex(sig.color)
    targetScreenColor.setHex(sig.screenColor)

    const wave = sig.pulseSpeed > 0 ? 0.5 + 0.5 * Math.sin(time * sig.pulseSpeed) : 0
    const hoverBoost = hovered ? 0.35 : 0

    statusRingMat.color.copy(targetColor)
    statusRingMat.emissive.copy(targetColor)
    statusRingMat.emissiveIntensity = sig.beaconGlow * (1 - sig.pulseAmp * 0.5 + sig.pulseAmp * wave) + hoverBoost

    screenMat.emissive.copy(targetScreenColor)
    const screenFlicker =
      state === 'executing'
        ? 0.92 + 0.08 * Math.sin(time * 5.2)
        : 1 - sig.pulseAmp * 0.35 + sig.pulseAmp * 0.35 * wave
    screenMat.emissiveIntensity = sig.screenGlow * screenFlicker + (hovered ? 0.15 : 0)

    uiBlockMat.emissive.copy(targetScreenColor)
    uiBlockMat.emissiveIntensity = screenMat.emissiveIntensity * 0.72
    uiBlocksMesh.visible = state !== 'cancelled'

    headGroup.rotation.x = hovered ? -0.03 : 0
  }

  return { group, updatePose }
}
