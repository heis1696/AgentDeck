import {
  BufferGeometry,
  Color,
  CylinderGeometry,
  Group,
  LatheGeometry,
  Mesh,
  MeshStandardMaterial,
  PlaneGeometry,
  SphereGeometry,
  TorusGeometry,
  Vector2
} from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import type { CrewStateId } from '../stationModel'
import type { SeatSpec } from './contract'
import {
  STATE_SIGNALS,
  StaticMeshBatcher,
  WORKSTATION_COLORS,
  type WorkstationMaterials,
  bakeTransform,
  clayMat,
  configureShadowMesh,
  createCurveTubeGeo,
  createShadowQuadGeo,
  hoverRingMat,
  mergePartGeometries,
  paintGeometry,
  shadowDecalMat
} from './workstation-geo'

export interface PropsController {
  group: Group
  updatePose(time: number, state: CrewStateId, hovered: boolean): void
}

interface ShadowPatch {
  x: number
  y: number
  z: number
  w: number
  d: number
  ry?: number
}

function createLatheCupGeo(outerR: number, height: number, wall = 0.0065, radialSegments = 16): BufferGeometry {
  const innerR = Math.max(0.01, outerR - wall)
  const rimR = (outerR + innerR) * 0.5
  const pts = [
    new Vector2(0, 0),
    new Vector2(outerR * 0.82, 0),
    new Vector2(outerR * 0.96, 0.008),
    new Vector2(outerR, height * 0.45),
    new Vector2(outerR, height - 0.006),
    new Vector2(rimR + wall * 0.3, height),
    new Vector2(rimR - wall * 0.3, height),
    new Vector2(innerR, height - 0.008),
    new Vector2(innerR, 0.016),
    new Vector2(0, 0.014)
  ]
  return new LatheGeometry(pts, radialSegments)
}

function buildKeyboardGroup(
  mats: WorkstationMaterials,
  shadows: ShadowPatch[]
): { kbGroup: Group; kbLedMat: MeshStandardMaterial } {
  const kbGroup = new Group()
  kbGroup.name = 'keyboard'
  // Keycap tops align closely with (0, 0.86, 0.55) under hands at (+/-0.17, 0.90, 0.55)
  kbGroup.position.set(0, 0.8345, 0.55)
  kbGroup.rotation.x = 0.045

  const kbLedMat = clayMat(STATE_SIGNALS.executing.color, {
    roughness: 0.35,
    emissive: STATE_SIGNALS.executing.color,
    emissiveIntensity: 0.85
  })

  const trayMesh = configureShadowMesh(
    new Mesh(
      paintGeometry(bakeTransform(new RoundedBoxGeometry(0.44, 0.017, 0.155, 2, 0.006), { y: 0.0085 }), WORKSTATION_COLORS.keyboardTray),
      mats.metalBatchMat
    )
  )
  trayMesh.name = 'keyboard-tray'

  const keyParts: BufferGeometry[] = []
  const cols = 12
  const rows = 4
  const pitchX = 0.0325
  const pitchZ = 0.0315
  const startX = -((cols - 1) * pitchX) * 0.5
  const startZ = -((rows - 1) * pitchZ) * 0.5

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      if (r === 0 && c >= 3 && c <= 8) {
        if (c === 3) {
          keyParts.push(
            paintGeometry(
              bakeTransform(new RoundedBoxGeometry(pitchX * 5.75, 0.011, 0.025, 1, 0.003), {
                x: startX + 5.5 * pitchX,
                y: 0.02,
                z: startZ
              }),
              WORKSTATION_COLORS.keyCream
            )
          )
        }
        continue
      }
      const x = startX + c * pitchX
      const z = startZ + r * pitchZ
      const keyColor =
        (r === rows - 1 && c === cols - 1) || (r === 1 && c === 0)
          ? mats.palette.base
          : c === 0 || c === cols - 1 || r === 0
            ? WORKSTATION_COLORS.keyModifier
            : WORKSTATION_COLORS.keyCream
      keyParts.push(
        paintGeometry(
          bakeTransform(new RoundedBoxGeometry(0.026, 0.011, 0.025, 1, 0.003), { x, y: 0.02, z }),
          keyColor
        )
      )
    }
  }

  const keysMesh = configureShadowMesh(new Mesh(mergePartGeometries(keyParts), mats.clayBatchMat), true, false)
  keysMesh.name = 'keyboard-keys'

  const ledMesh = configureShadowMesh(
    new Mesh(bakeTransform(new SphereGeometry(0.004, 8, 6), { x: 0.195, y: 0.018, z: 0.062 }), kbLedMat),
    false,
    false
  )
  ledMesh.name = 'keyboard-led'

  kbGroup.add(trayMesh, keysMesh, ledMesh)
  shadows.push({ x: 0, y: 0.8352, z: 0.55, w: 0.49, d: 0.2 })
  return { kbGroup, kbLedMat }
}

function buildMouseGroup(mats: WorkstationMaterials, shadows: ShadowPatch[]): Group {
  const mouseGroup = new Group()
  mouseGroup.name = 'mouse'
  mouseGroup.position.set(0.35, 0.8345, 0.55)

  const mouseMesh = configureShadowMesh(
    new Mesh(
      mergePartGeometries([
        paintGeometry(bakeTransform(new RoundedBoxGeometry(0.064, 0.028, 0.104, 2, 0.014), { y: 0.014 }), WORKSTATION_COLORS.paperCream),
        paintGeometry(
          bakeTransform(new CylinderGeometry(0.0075, 0.0075, 0.008, 10), { rz: Math.PI / 2, y: 0.026, z: -0.02 }),
          mats.palette.base
        )
      ]),
      mats.clayBatchMat
    )
  )
  mouseMesh.name = 'mouse-body'
  mouseGroup.add(mouseMesh)
  shadows.push({ x: 0.35, y: 0.8352, z: 0.55, w: 0.11, d: 0.15 })
  return mouseGroup
}

function addMugStaticParts(
  x: number,
  z: number,
  useTerracotta: boolean,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): { steamMeshes: Mesh[] } {
  const y0 = 0.83
  batch.add(mats.clayBatchMat, bakeTransform(new CylinderGeometry(0.06, 0.063, 0.007, 16), { x, y: y0 + 0.0035, z }), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.cork
  })

  const mugColor = useTerracotta ? WORKSTATION_COLORS.mugTerracotta : WORKSTATION_COLORS.ceramicCream
  const stripeColor = useTerracotta ? WORKSTATION_COLORS.ceramicCream : mats.palette.base
  batch.add(mats.ceramicBatchMat, bakeTransform(createLatheCupGeo(0.044, 0.104, 0.007, 16), { x, y: y0 + 0.007, z }), {
    name: 'desk-props-ceramic',
    color: mugColor
  })
  batch.add(
    mats.ceramicBatchMat,
    bakeTransform(
      createCurveTubeGeo([[0.04, 0.088, 0], [0.068, 0.082, 0], [0.068, 0.042, 0], [0.039, 0.034, 0]], 0.0075, 10, 7),
      { x, y: y0, z, ry: -0.35 }
    ),
    { name: 'desk-props-ceramic', color: mugColor }
  )
  batch.add(
    mats.ceramicBatchMat,
    bakeTransform(new CylinderGeometry(0.045, 0.045, 0.016, 16, 1, true), { x, y: y0 + 0.045, z }),
    { name: 'desk-props-ceramic', color: stripeColor, castShadow: false, receiveShadow: true }
  )
  batch.add(
    mats.ceramicBatchMat,
    bakeTransform(new CylinderGeometry(0.036, 0.036, 0.004, 14), { x, y: y0 + 0.091, z }),
    { name: 'desk-props-ceramic', color: WORKSTATION_COLORS.coffee, castShadow: false, receiveShadow: true }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new SphereGeometry(0.011, 9, 7), { x, y: y0 + 0.094, z, sx: 1, sy: 0.25, sz: 1 }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.foam, castShadow: false, receiveShadow: false }
  )

  const steamMat = clayMat(WORKSTATION_COLORS.ceramicCream, {
    roughness: 0.85,
    emissive: WORKSTATION_COLORS.ceramicCream,
    emissiveIntensity: 0.12
  })
  const steam1 = configureShadowMesh(new Mesh(new SphereGeometry(0.012, 9, 7), steamMat), false, false)
  steam1.name = 'mug-steam-1'
  steam1.position.set(x - 0.008, y0 + 0.13, z + 0.005)
  const steam2 = configureShadowMesh(new Mesh(new SphereGeometry(0.009, 9, 7), steamMat), false, false)
  steam2.name = 'mug-steam-2'
  steam2.position.set(x + 0.01, y0 + 0.155, z - 0.004)

  shadows.push({ x, y: 0.8312, z, w: 0.17, d: 0.17 })
  return { steamMeshes: [steam1, steam2] }
}

function addSucculentParts(
  x: number,
  z: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  const potPts = [
    new Vector2(0, 0),
    new Vector2(0.044, 0),
    new Vector2(0.06, 0.088),
    new Vector2(0.056, 0.095),
    new Vector2(0.046, 0.095),
    new Vector2(0.042, 0.075),
    new Vector2(0, 0.075)
  ]
  batch.add(mats.ceramicBatchMat, bakeTransform(new LatheGeometry(potPts, 14), { x, y: y0, z }), {
    name: 'desk-props-ceramic',
    color: WORKSTATION_COLORS.ceramicCream
  })
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.058, 0.055, 0.016, 14), { x, y: y0 + 0.068, z }),
    { name: 'desk-props-clay', color: mats.palette.base, castShadow: false, receiveShadow: true }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.045, 0.045, 0.008, 12), { x, y: y0 + 0.079, z }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.soil, castShadow: false, receiveShadow: true }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new SphereGeometry(0.022, 9, 7), { x, y: y0 + 0.145, z, sx: 0.72, sy: 1.95, sz: 0.55 }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.leafDeep }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new SphereGeometry(0.021, 9, 7), {
      x: x - 0.026,
      y: y0 + 0.125,
      z: z + 0.012,
      rz: 0.48,
      sx: 0.75,
      sy: 1.7,
      sz: 0.55
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.leafDeep }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new SphereGeometry(0.02, 9, 7), {
      x: x + 0.026,
      y: y0 + 0.132,
      z: z - 0.01,
      rz: -0.44,
      sx: 0.75,
      sy: 1.75,
      sz: 0.55
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.leafBright }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new SphereGeometry(0.017, 9, 7), {
      x: x + 0.005,
      y: y0 + 0.118,
      z: z + 0.024,
      rx: 0.42,
      sx: 0.75,
      sy: 1.5,
      sz: 0.55
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.leafBright }
  )
  shadows.push({ x, y: 0.8312, z, w: 0.16, d: 0.16 })
}

function addPenCupParts(
  x: number,
  z: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  batch.add(mats.clayBatchMat, bakeTransform(createLatheCupGeo(0.04, 0.095, 0.006, 14), { x, y: y0, z }), {
    name: 'desk-props-clay',
    color: mats.palette.soft
  })
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.0065, 0.0065, 0.125, 8), {
      x: x - 0.012,
      y: y0 + 0.078,
      z: z + 0.006,
      rz: 0.16,
      rx: 0.08
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.paperCream }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.007, 0.007, 0.135, 8), {
      x: x + 0.012,
      y: y0 + 0.082,
      z: z - 0.008,
      rz: -0.14,
      rx: -0.06
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.paperCream }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.008, 0.008, 0.11, 8), {
      x: x + 0.002,
      y: y0 + 0.072,
      z: z + 0.014,
      rz: -0.05,
      rx: 0.14
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.paperCream }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.0075, 0.0075, 0.028, 8), {
      x: x - 0.021,
      y: y0 + 0.134,
      z: z + 0.011,
      rz: 0.16,
      rx: 0.08
    }),
    { name: 'desk-props-clay', color: mats.palette.base, castShadow: false, receiveShadow: false }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.008, 0.008, 0.026, 8), {
      x: x + 0.021,
      y: y0 + 0.141,
      z: z - 0.012,
      rz: -0.14,
      rx: -0.06
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.stickyYellow, castShadow: false, receiveShadow: false }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.009, 0.009, 0.026, 8), {
      x: x + 0.004,
      y: y0 + 0.121,
      z: z + 0.022,
      rz: -0.05,
      rx: 0.14
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.leafDeep, castShadow: false, receiveShadow: false }
  )
  shadows.push({ x, y: 0.8312, z, w: 0.13, d: 0.13 })
}

function addNotebookParts(
  x: number,
  z: number,
  ry: number,
  withStylus: boolean,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  const cos = Math.cos(ry)
  const sin = Math.sin(ry)
  const place = (geo: BufferGeometry, lx: number, ly: number, lz: number, extraRz = 0, extraRx = 0): BufferGeometry => {
    bakeTransform(geo, { rx: extraRx, rz: extraRz })
    bakeTransform(geo, { ry })
    return bakeTransform(geo, {
      x: x + lx * cos + lz * sin,
      y: y0 + ly,
      z: z - lx * sin + lz * cos
    })
  }

  batch.add(mats.clayBatchMat, place(new RoundedBoxGeometry(0.165, 0.022, 0.225, 2, 0.005), 0, 0.011, 0), {
    name: 'desk-props-clay',
    color: mats.palette.deep
  })
  batch.add(mats.clayBatchMat, place(new RoundedBoxGeometry(0.152, 0.014, 0.212, 1, 0.003), 0.004, 0.011, 0), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.paperCream,
    castShadow: false,
    receiveShadow: true
  })
  batch.add(mats.clayBatchMat, place(new RoundedBoxGeometry(0.014, 0.004, 0.036, 1, 0.001), 0.03, 0.011, -0.118), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.mugTerracotta,
    castShadow: false,
    receiveShadow: false
  })
  if (withStylus) {
    batch.add(
      mats.metalBatchMat,
      place(new CylinderGeometry(0.0055, 0.0055, 0.145, 9), 0, 0.027, 0, 0.28, Math.PI / 2),
      { name: 'desk-props-metal', color: WORKSTATION_COLORS.metalSilver }
    )
  }
  shadows.push({ x, y: 0.8312, z, w: 0.21, d: 0.27, ry })
}

function addMemoPadParts(
  x: number,
  z: number,
  ry: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  batch.add(mats.clayBatchMat, bakeTransform(new RoundedBoxGeometry(0.11, 0.022, 0.11, 2, 0.003), { x, y: y0 + 0.011, z, ry }), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.paperCream
  })
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new RoundedBoxGeometry(0.108, 0.004, 0.108, 1, 0.001), { x, y: y0 + 0.0235, z, ry: ry + 0.12 }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.stickyYellow, castShadow: false, receiveShadow: true }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new RoundedBoxGeometry(0.088, 0.003, 0.052, 1, 0.001), {
      x: x + 0.018,
      y: y0 + 0.0265,
      z: z + 0.022,
      ry: ry - 0.18
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.stickyMint, castShadow: false, receiveShadow: false }
  )
  shadows.push({ x, y: 0.8312, z, w: 0.15, d: 0.15, ry })
}

function addSpeakerParts(
  x: number,
  z: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  const ry = 0.24
  const cos = Math.cos(ry)
  const sin = Math.sin(ry)
  const place = (geo: BufferGeometry, lx: number, ly: number, lz: number, extraRx = 0): BufferGeometry => {
    bakeTransform(geo, { rx: extraRx })
    bakeTransform(geo, { ry })
    return bakeTransform(geo, { x: x + lx * cos + lz * sin, y: y0 + ly, z: z - lx * sin + lz * cos })
  }
  batch.add(mats.ceramicBatchMat, place(new RoundedBoxGeometry(0.12, 0.125, 0.095, 2, 0.022), 0, 0.0625, 0), {
    name: 'desk-props-ceramic',
    color: WORKSTATION_COLORS.ceramicCream
  })
  batch.add(mats.clayBatchMat, place(new TorusGeometry(0.033, 0.007, 8, 18), 0, 0.068, 0.046), {
    name: 'desk-props-clay',
    color: mats.palette.base,
    castShadow: false,
    receiveShadow: true
  })
  batch.add(mats.clayBatchMat, place(new CylinderGeometry(0.027, 0.027, 0.006, 14), 0, 0.068, 0.044, Math.PI / 2), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.monitorSpine,
    castShadow: false,
    receiveShadow: true
  })
  batch.add(mats.metalBatchMat, place(new CylinderGeometry(0.009, 0.009, 0.012, 10), 0.034, 0.026, 0.047, Math.PI / 2), {
    name: 'desk-props-metal',
    color: WORKSTATION_COLORS.metalSilver,
    castShadow: false,
    receiveShadow: false
  })
  shadows.push({ x, y: 0.8312, z, w: 0.17, d: 0.15, ry })
}

function addPenTrayParts(
  x: number,
  z: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): void {
  const y0 = 0.83
  const ry = -0.1
  batch.add(mats.clayBatchMat, bakeTransform(new RoundedBoxGeometry(0.095, 0.016, 0.21, 2, 0.006), { x, y: y0 + 0.008, z, ry }), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.woodWarm
  })
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new CylinderGeometry(0.007, 0.007, 0.15, 9), {
      rx: Math.PI / 2,
      rz: 0.08,
      x: x - 0.014,
      y: y0 + 0.021,
      z: z - 0.01
    }),
    { name: 'desk-props-clay', color: mats.palette.base }
  )
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new RoundedBoxGeometry(0.028, 0.016, 0.044, 1, 0.004), {
      x: x + 0.018,
      y: y0 + 0.021,
      z: z + 0.045,
      ry
    }),
    { name: 'desk-props-clay', color: WORKSTATION_COLORS.stickyYellow }
  )
  shadows.push({ x, y: 0.8312, z, w: 0.14, d: 0.25, ry })
}

function buildDeskLamp(
  x: number,
  z: number,
  mats: WorkstationMaterials,
  batch: StaticMeshBatcher,
  shadows: ShadowPatch[]
): { shadeGroup: Group; bulbMat: MeshStandardMaterial } {
  const y0 = 0.83
  batch.add(mats.metalBatchMat, bakeTransform(new CylinderGeometry(0.058, 0.065, 0.02, 14), { x, y: y0 + 0.01, z }), {
    name: 'desk-props-metal',
    color: WORKSTATION_COLORS.metalSilver
  })
  batch.add(mats.metalBatchMat, bakeTransform(new CylinderGeometry(0.018, 0.022, 0.016, 10), { x, y: y0 + 0.024, z }), {
    name: 'desk-props-metal',
    color: WORKSTATION_COLORS.metalSilver
  })
  batch.add(
    mats.metalBatchMat,
    bakeTransform(
      createCurveTubeGeo([[0, 0.024, 0], [0.015, 0.16, 0.02], [-0.01, 0.275, -0.015], [-0.058, 0.26, -0.05]], 0.0085, 11, 7),
      { x, y: y0, z }
    ),
    { name: 'desk-props-metal', color: WORKSTATION_COLORS.metalSilver }
  )

  const bulbMat = clayMat(WORKSTATION_COLORS.lampBulb, {
    roughness: 0.4,
    emissive: WORKSTATION_COLORS.lampBulb,
    emissiveIntensity: 0.65
  })

  const shadeGroup = new Group()
  shadeGroup.name = 'lamp-shade-pivot'
  shadeGroup.position.set(x - 0.058, y0 + 0.258, z - 0.05)
  shadeGroup.rotation.set(0.32, 0.42, 0.22)

  const shadePts = [
    new Vector2(0.014, 0.036),
    new Vector2(0.036, 0.022),
    new Vector2(0.056, -0.022),
    new Vector2(0.048, -0.024),
    new Vector2(0.03, 0.014),
    new Vector2(0, 0.026)
  ]
  const shadeMesh = configureShadowMesh(
    new Mesh(paintGeometry(new LatheGeometry(shadePts, 14), mats.palette.base), mats.clayBatchMat)
  )
  shadeMesh.name = 'lamp-shade'

  const bulbMesh = configureShadowMesh(
    new Mesh(bakeTransform(new SphereGeometry(0.02, 10, 8), { y: -0.006 }), bulbMat),
    false,
    false
  )
  bulbMesh.name = 'lamp-bulb'

  shadeGroup.add(shadeMesh, bulbMesh)
  shadows.push({ x, y: 0.8312, z, w: 0.18, d: 0.18 })
  return { shadeGroup, bulbMat }
}

/**
 * Builds the keyboard, mouse, mug/stationery, seeded studio props, status beacon,
 * desk contact shadows, and floor hover ring.
 */
export function buildDeskProps(seat: SeatSpec, mats: WorkstationMaterials): PropsController {
  const group = new Group()
  group.name = 'desk-props'

  const batch = new StaticMeshBatcher()
  const shadows: ShadowPatch[] = [{ x: -0.39, y: 0.8312, z: 0.995, w: 0.34, d: 0.25, ry: -0.16 }]

  // --- Felt Desk Mat ---
  batch.add(
    mats.clayBatchMat,
    bakeTransform(new RoundedBoxGeometry(0.76, 0.0045, 0.245, 2, 0.002), { x: 0.08, y: 0.8322, z: 0.555 }),
    { name: 'desk-props-clay', color: mats.palette.soft, castShadow: false, receiveShadow: true }
  )

  // --- Keyboard & Mouse (animated) ---
  const { kbGroup, kbLedMat } = buildKeyboardGroup(mats, shadows)
  const mouseGroup = buildMouseGroup(mats, shadows)
  group.add(kbGroup, mouseGroup)

  // --- Dedicated Desk Status Beacon Dock at front-right corner (+0.82, 0.83, 0.98) ---
  batch.add(mats.clayBatchMat, bakeTransform(new CylinderGeometry(0.048, 0.055, 0.024, 16), { x: 0.82, y: 0.842, z: 0.98 }), {
    name: 'desk-props-clay',
    color: WORKSTATION_COLORS.chairShell
  })
  batch.add(mats.metalBatchMat, bakeTransform(new CylinderGeometry(0.04, 0.044, 0.01, 16), { x: 0.82, y: 0.858, z: 0.98 }), {
    name: 'desk-props-metal',
    color: WORKSTATION_COLORS.metalSilver,
    castShadow: false,
    receiveShadow: true
  })

  const beaconMat = clayMat(STATE_SIGNALS.executing.color, {
    roughness: 0.3,
    metalness: 0.05,
    emissive: STATE_SIGNALS.executing.color,
    emissiveIntensity: 1.05
  })
  const beaconOrb = configureShadowMesh(
    new Mesh(bakeTransform(new SphereGeometry(0.034, 14, 10), { sx: 1, sy: 1.16, sz: 1 }), beaconMat),
    true,
    false
  )
  beaconOrb.name = 'beacon-orb'
  beaconOrb.position.set(0.82, 0.902, 0.98)

  const beaconRing = configureShadowMesh(new Mesh(new TorusGeometry(0.05, 0.0045, 7, 20), beaconMat), false, false)
  beaconRing.name = 'beacon-halo'
  beaconRing.position.set(0.82, 0.902, 0.98)
  beaconRing.rotation.x = Math.PI * 0.38
  group.add(beaconOrb, beaconRing)
  shadows.push({ x: 0.82, y: 0.8312, z: 0.98, w: 0.16, d: 0.16 })

  // --- Seed-varied Clean Studio Layouts (4 curated variants) ---
  const variant = Math.abs(Math.floor(seat.seed)) % 4
  const mugTerracotta = variant === 0 || variant === 2
  const mugX = variant === 1 ? 0.64 : variant === 2 ? 0.57 : 0.6
  const mugZ = variant === 1 ? 0.62 : 0.56
  const { steamMeshes } = addMugStaticParts(mugX, mugZ, mugTerracotta, mats, batch, shadows)
  group.add(...steamMeshes)

  let lampRefs: { shadeGroup: Group; bulbMat: MeshStandardMaterial } | null = null
  if (variant === 0) {
    addSucculentParts(-0.82, 0.68, mats, batch, shadows)
    addPenCupParts(0.6, 0.96, mats, batch, shadows)
    addMemoPadParts(0.81, 0.64, -0.22, mats, batch, shadows)
  } else if (variant === 1) {
    addNotebookParts(-0.8, 0.6, 0.16, true, mats, batch, shadows)
    lampRefs = buildDeskLamp(0.6, 0.98, mats, batch, shadows)
    group.add(lampRefs.shadeGroup)
  } else if (variant === 2) {
    addSpeakerParts(-0.82, 0.9, mats, batch, shadows)
    addSucculentParts(0.6, 0.96, mats, batch, shadows)
    addNotebookParts(0.83, 0.65, -0.14, false, mats, batch, shadows)
  } else {
    addPenTrayParts(-0.82, 0.62, mats, batch, shadows)
    lampRefs = buildDeskLamp(0.6, 0.98, mats, batch, shadows)
    group.add(lampRefs.shadeGroup)
    addMemoPadParts(0.81, 0.65, 0.18, mats, batch, shadows)
  }

  // --- Leader Desk Nameplate ---
  if (seat.leader) {
    batch.add(
      mats.clayBatchMat,
      bakeTransform(new RoundedBoxGeometry(0.22, 0.044, 0.036, 2, 0.008), { x: -0.08, y: 0.852, z: 1.11 }),
      { name: 'desk-props-clay', color: WORKSTATION_COLORS.chairShell }
    )
    batch.add(
      mats.metalBatchMat,
      bakeTransform(new RoundedBoxGeometry(0.18, 0.022, 0.01, 1, 0.003), { x: -0.08, y: 0.855, z: 1.127 }),
      { name: 'desk-props-metal', color: WORKSTATION_COLORS.leaderGold, castShadow: false, receiveShadow: false }
    )
    shadows.push({ x: -0.08, y: 0.8312, z: 1.11, w: 0.26, d: 0.08 })
  }

  batch.flushInto(group)

  // --- Unified Desk Prop Contact Shadows (single draw call) ---
  const shadowQuads = shadows.map((s) => createShadowQuadGeo(s.w, s.d, s.x, s.y, s.z, s.ry ?? 0))
  const deskShadowMesh = new Mesh(mergePartGeometries(shadowQuads), shadowDecalMat(mats.shadowTex, 0.2))
  deskShadowMesh.name = 'desk-prop-contact-shadows'
  deskShadowMesh.castShadow = false
  deskShadowMesh.receiveShadow = false
  group.add(deskShadowMesh)

  // --- Hover Floor Selection Ring (kept in tree, toggled via .visible) ---
  const hoverRingMatInstance = hoverRingMat(mats.hoverRingTex, mats.palette.base)
  const hoverRingGeo = new PlaneGeometry(1.96, 1.72)
  bakeTransform(hoverRingGeo, { rx: -Math.PI / 2, y: 0.003, z: 0.42 })
  const hoverRingMesh = new Mesh(hoverRingGeo, hoverRingMatInstance)
  hoverRingMesh.name = 'hover-floor-ring'
  hoverRingMesh.castShadow = false
  hoverRingMesh.receiveShadow = false
  hoverRingMesh.visible = false
  group.add(hoverRingMesh)

  const stateColor = new Color()

  const updatePose = (time: number, state: CrewStateId, hovered: boolean): void => {
    const sig = STATE_SIGNALS[state]
    stateColor.setHex(sig.color)

    const wave = sig.pulseSpeed > 0 ? 0.5 + 0.5 * Math.sin(time * sig.pulseSpeed) : 0
    const hoverLift = hovered ? 0.012 : 0
    const hoverGlow = hovered ? 0.45 : 0

    beaconMat.color.copy(stateColor)
    beaconMat.emissive.copy(stateColor)
    beaconMat.emissiveIntensity = sig.beaconGlow * (1 - sig.pulseAmp * 0.45 + sig.pulseAmp * wave) + hoverGlow

    const floatBob =
      state === 'executing' || state === 'delivered' || state === 'reviewing'
        ? Math.sin(time * 2.8) * 0.005
        : state === 'waiting'
          ? Math.abs(Math.sin(time * 4.5)) * 0.008
          : 0
    beaconOrb.position.y = 0.902 + floatBob + hoverLift
    beaconRing.position.y = 0.902 + floatBob + hoverLift
    beaconRing.rotation.z = time * (state === 'executing' ? 1.1 : state === 'cancelled' ? 0 : 0.45)

    kbLedMat.color.copy(stateColor)
    kbLedMat.emissive.copy(stateColor)
    kbLedMat.emissiveIntensity = sig.beaconGlow * 0.8 + hoverGlow * 0.6
    kbGroup.position.y = state === 'executing' ? 0.8345 + Math.sin(time * 18) * 0.0008 : 0.8345

    if (state === 'executing') {
      mouseGroup.position.x = 0.35 + Math.sin(time * 1.9) * 0.008
      mouseGroup.position.z = 0.55 + Math.cos(time * 2.5) * 0.006
    } else {
      mouseGroup.position.x = 0.35
      mouseGroup.position.z = 0.55
    }

    for (let i = 0; i < steamMeshes.length; i++) {
      const puff = steamMeshes[i]
      puff.visible = sig.steamActive
      if (sig.steamActive) {
        const rawPhase = (time * 0.38 + i * 0.5) % 1
        const phase = rawPhase < 0 ? rawPhase + 1 : rawPhase
        puff.position.y = 0.948 + phase * 0.068
        puff.position.x = mugX + (i === 0 ? -0.009 : 0.009) + Math.sin(time * 2.4 + i * 2) * 0.006
        const s = Math.max(0.25, Math.sin(phase * Math.PI) * 1.05)
        puff.scale.setScalar(s)
      }
    }

    if (lampRefs) {
      const lampOn = state !== 'cancelled'
      const dimScale = state === 'parked' ? 0.32 : state === 'queued' ? 0.55 : 0.9
      lampRefs.bulbMat.emissiveIntensity = (lampOn ? dimScale : 0.04) + (hovered ? 0.35 : 0)
      lampRefs.shadeGroup.rotation.x = 0.32 + (state === 'waiting' ? -0.08 : hovered ? -0.05 : 0)
    }

    hoverRingMesh.visible = hovered
    if (hovered) {
      hoverRingMatInstance.opacity = 0.38 + 0.12 * Math.sin(time * 3.4)
    }
  }

  return { group, updatePose }
}
