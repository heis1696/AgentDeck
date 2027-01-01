import { BufferGeometry, CylinderGeometry, Group, Mesh, SphereGeometry } from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import type { CrewStateId } from '../stationModel'
import type { SeatSpec } from './contract'
import {
  WORKSTATION_COLORS,
  type WorkstationMaterials,
  bakeTransform,
  configureShadowMesh,
  createCurveTubeGeo,
  createShadowQuadGeo,
  mergePartGeometries,
  paintGeometry,
  shadowDecalMat
} from './workstation-geo'

export interface ChairController {
  group: Group
  updatePose(time: number, state: CrewStateId, hovered: boolean): void
}

/**
 * Builds the collectible soft-clay swivel chair:
 * - Caster wheels rest on y = 0
 * - Seat cushion top center is fixed at (0, 0.54, 0)
 * - Backrest is placed on -Z (max y <= 1.15, well clear of head center y = 1.50)
 */
export function buildChair(seat: SeatSpec, mats: WorkstationMaterials): ChairController {
  const group = new Group()
  group.name = 'chair'

  const metalParts: BufferGeometry[] = []
  const clayParts: BufferGeometry[] = []

  // Central hub, pneumatic gas column, tilt plate & lever
  metalParts.push(
    paintGeometry(bakeTransform(new CylinderGeometry(0.044, 0.048, 0.058, 14), { y: 0.125 }), WORKSTATION_COLORS.metalSlate),
    paintGeometry(bakeTransform(new CylinderGeometry(0.022, 0.022, 0.29, 12), { y: 0.285 }), WORKSTATION_COLORS.metalSlate),
    paintGeometry(bakeTransform(new CylinderGeometry(0.028, 0.028, 0.12, 12), { y: 0.22 }), WORKSTATION_COLORS.metalSilver),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.18, 0.034, 0.2, 2, 0.011), { y: 0.436, z: -0.01 }), WORKSTATION_COLORS.metalSlate),
    paintGeometry(createCurveTubeGeo([[0.08, 0.422, 0.02], [0.16, 0.418, 0.02], [0.2, 0.415, 0.04]], 0.008, 7, 6), WORKSTATION_COLORS.metalSlate),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.042, 0.014, 0.028, 1, 0.005), { x: 0.215, y: 0.415, z: 0.045 }), WORKSTATION_COLORS.metalDark)
  )

  const casterCount = 5
  const casterRadius = 0.27
  const wheelRadius = 0.027
  for (let i = 0; i < casterCount; i++) {
    const angle = (i * Math.PI * 2) / casterCount - Math.PI / 2
    const dirX = Math.cos(angle)
    const dirZ = Math.sin(angle)
    const cx = dirX * casterRadius
    const cz = dirZ * casterRadius
    const yaw = -angle + Math.PI / 2

    metalParts.push(
      paintGeometry(
        createCurveTubeGeo(
          [
            [dirX * 0.035, 0.132, dirZ * 0.035],
            [dirX * 0.15, 0.12, dirZ * 0.15],
            [cx, 0.088, cz]
          ],
          0.02,
          8,
          7
        ),
        WORKSTATION_COLORS.metalSlate
      ),
      paintGeometry(bakeTransform(new SphereGeometry(0.022, 9, 7), { x: cx, y: 0.088, z: cz }), WORKSTATION_COLORS.metalSlate),
      paintGeometry(bakeTransform(new CylinderGeometry(0.011, 0.011, 0.036, 9), { x: cx, y: 0.072, z: cz }), WORKSTATION_COLORS.metalSlate),
      paintGeometry(
        bakeTransform(new RoundedBoxGeometry(0.04, 0.03, 0.044, 1, 0.009), { x: cx, y: 0.052, z: cz, ry: yaw }),
        WORKSTATION_COLORS.metalSlate
      )
    )

    for (const side of [-0.013, 0.013]) {
      const tire = bakeTransform(new CylinderGeometry(wheelRadius, wheelRadius, 0.014, 12), {
        rz: Math.PI / 2,
        x: side
      })
      bakeTransform(tire, { ry: yaw })
      bakeTransform(tire, { x: cx, y: wheelRadius, z: cz })
      clayParts.push(paintGeometry(tire, WORKSTATION_COLORS.chairTire))
    }
    for (const side of [-0.021, 0.021]) {
      const cap = bakeTransform(new CylinderGeometry(0.014, 0.014, 0.006, 10), {
        rz: Math.PI / 2,
        x: side
      })
      bakeTransform(cap, { ry: yaw })
      bakeTransform(cap, { x: cx, y: wheelRadius, z: cz })
      metalParts.push(paintGeometry(cap, WORKSTATION_COLORS.metalSilver))
    }
  }

  // Seat outer cradle shell, hip bolsters, armrests
  clayParts.push(
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.54, 0.064, 0.48, 3, 0.026), { y: 0.468, z: 0 }), WORKSTATION_COLORS.chairShell),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.056, 0.07, 0.34, 2, 0.022), { x: -0.245, y: 0.494, z: -0.02 }), WORKSTATION_COLORS.chairShell),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.056, 0.07, 0.34, 2, 0.022), { x: 0.245, y: 0.494, z: -0.02 }), WORKSTATION_COLORS.chairShell),
    paintGeometry(createCurveTubeGeo([[-0.24, 0.465, 0.02], [-0.335, 0.498, 0.02], [-0.335, 0.625, 0.02]], 0.015, 8, 7), WORKSTATION_COLORS.chairShell),
    paintGeometry(createCurveTubeGeo([[0.24, 0.465, 0.02], [0.335, 0.498, 0.02], [0.335, 0.625, 0.02]], 0.015, 8, 7), WORKSTATION_COLORS.chairShell),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.062, 0.032, 0.21, 2, 0.013), { x: -0.335, y: 0.64, z: 0.025 }), WORKSTATION_COLORS.chairArmPad),
    paintGeometry(bakeTransform(new RoundedBoxGeometry(0.062, 0.032, 0.21, 2, 0.013), { x: 0.335, y: 0.64, z: 0.025 }), WORKSTATION_COLORS.chairArmPad)
  )

  const chairMetalMesh = configureShadowMesh(new Mesh(mergePartGeometries(metalParts), mats.metalBatchMat))
  chairMetalMesh.name = 'chair-metal-base'
  const chairShellMesh = configureShadowMesh(new Mesh(mergePartGeometries(clayParts), mats.clayBatchMat))
  chairShellMesh.name = 'chair-seat-shell'

  // Seat cushion: top center exact at (0, 0.54, 0)
  const seatCushionMesh = configureShadowMesh(
    new Mesh(bakeTransform(new RoundedBoxGeometry(0.46, 0.06, 0.42, 3, 0.024), { y: 0.51, z: 0.005 }), mats.chairCushion)
  )
  seatCushionMesh.name = 'chair-seat-cushion'

  group.add(chairMetalMesh, chairShellMesh, seatCushionMesh)

  // --- Backrest pivot group at (0, 0.52, -0.24) ---
  const backrestPivot = new Group()
  backrestPivot.name = 'chair-backrest-pivot'
  backrestPivot.position.set(0, 0.52, -0.24)

  const backMetalParts: BufferGeometry[] = [
    paintGeometry(createCurveTubeGeo([[0, -0.065, 0.14], [0, -0.055, -0.03], [0, 0.22, -0.075]], 0.021, 9, 7), WORKSTATION_COLORS.metalSlate)
  ]
  if (seat.leader) {
    backMetalParts.push(
      paintGeometry(bakeTransform(new RoundedBoxGeometry(0.18, 0.022, 0.022, 2, 0.008), { y: 0.606, z: -0.045 }), WORKSTATION_COLORS.leaderGold)
    )
  }
  const backMetalMesh = configureShadowMesh(new Mesh(mergePartGeometries(backMetalParts), mats.metalBatchMat))
  backMetalMesh.name = 'chair-spine-arm'

  const backShellMesh = configureShadowMesh(
    new Mesh(
      mergePartGeometries([
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.55, 0.56, 0.084, 3, 0.034), { y: 0.32, z: -0.045 }), WORKSTATION_COLORS.chairShell),
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.064, 0.4, 0.095, 2, 0.026), { x: -0.252, y: 0.3, z: -0.02 }), WORKSTATION_COLORS.chairShell),
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.064, 0.4, 0.095, 2, 0.026), { x: 0.252, y: 0.3, z: -0.02 }), WORKSTATION_COLORS.chairShell),
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.18, 0.28, 0.024, 2, 0.01), { y: 0.23, z: -0.084 }), WORKSTATION_COLORS.chairArmPad)
      ]),
      mats.clayBatchMat
    )
  )
  backShellMesh.name = 'chair-back-shell'

  const backCushionMesh = configureShadowMesh(
    new Mesh(bakeTransform(new RoundedBoxGeometry(0.45, 0.47, 0.06, 3, 0.025), { y: 0.32, z: -0.016 }), mats.chairCushion)
  )
  backCushionMesh.name = 'chair-back-cushion'

  backrestPivot.add(backMetalMesh, backShellMesh, backCushionMesh)
  group.add(backrestPivot)

  // --- Soft floor contact shadow ---
  const chairShadow = new Mesh(
    createShadowQuadGeo(0.84, 0.8, 0, 0.002, -0.03),
    shadowDecalMat(mats.shadowTex, 0.22)
  )
  chairShadow.name = 'chair-contact-shadow'
  chairShadow.castShadow = false
  chairShadow.receiveShadow = false
  group.add(chairShadow)

  const updatePose = (time: number, state: CrewStateId, hovered: boolean): void => {
    let flex = 0
    if (state === 'executing') {
      flex = Math.sin(time * 2.4) * 0.018
    } else if (state === 'delivered') {
      flex = -0.025 + Math.sin(time * 4.2) * 0.02
    } else if (state === 'waiting' || state === 'reviewing') {
      flex = Math.sin(time * 1.8) * 0.012
    } else if (state === 'parked' || state === 'queued') {
      flex = -0.03
    } else if (state === 'failed' || state === 'rejected') {
      flex = -0.045
    }
    backrestPivot.rotation.x = flex - (hovered ? 0.02 : 0)
    mats.chairCushion.emissiveIntensity = hovered ? 0.16 : 0
  }

  return { group, updatePose }
}
