import {
  BufferAttribute,
  BufferGeometry,
  CatmullRomCurve3,
  Color,
  DataTexture,
  Euler,
  Float32BufferAttribute,
  Group,
  LinearFilter,
  Matrix4,
  Mesh,
  MeshLambertMaterial,
  MeshStandardMaterial,
  PlaneGeometry,
  Quaternion,
  RGBAFormat,
  TubeGeometry,
  UnsignedByteType,
  Vector3
} from 'three'
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js'
import type { CrewStateId } from '../stationModel'

export const WORKSTATION_COLORS = {
  deskTop: 0xfff0ce,
  deskEdge: 0xb9714d,
  metalSlate: 0x535269,
  metalDark: 0x3b3b4e,
  metalSilver: 0xc7dce6,
  keyboardTray: 0xb1c0c9,
  keyCream: 0xf9f3e6,
  keyModifier: 0x7d90a0,
  chairShell: 0x314756,
  chairArmPad: 0x3d5566,
  chairTire: 0x2b313d,
  monitorBody: 0x4e6679,
  monitorSpine: 0x394d5d,
  monitorBezel: 0x263442,
  monitorScreen: 0x1d2d3b,
  mugTerracotta: 0xd16b42,
  ceramicCream: 0xfff5df,
  cork: 0xd7a87e,
  coffee: 0x593424,
  foam: 0xf9eed7,
  leafDeep: 0x347e6e,
  leafBright: 0x7eb56b,
  soil: 0x6f4a37,
  woodWarm: 0xd89d6b,
  paperCream: 0xfbf4e4,
  stickyYellow: 0xf6cf6b,
  stickyMint: 0x7cd1ae,
  leaderGold: 0xf2c166,
  shadowTint: 0x5e3428,
  lampBulb: 0xfff4d4
} as const

export interface AccentPalette {
  base: Color
  light: Color
  soft: Color
  deep: Color
}

export interface WorkstationMaterials {
  palette: AccentPalette
  shadowTex: DataTexture
  hoverRingTex: DataTexture
  clayBatchMat: MeshStandardMaterial
  metalBatchMat: MeshStandardMaterial
  ceramicBatchMat: MeshStandardMaterial
  chairCushion: MeshStandardMaterial
}

export interface StateSignalSpec {
  color: number
  screenColor: number
  screenGlow: number
  beaconGlow: number
  pulseSpeed: number
  pulseAmp: number
  steamActive: boolean
}

export const STATE_SIGNALS: Record<CrewStateId, StateSignalSpec> = {
  executing: {
    color: 0x2fc79a,
    screenColor: 0x6ce5c8,
    screenGlow: 0.72,
    beaconGlow: 1.05,
    pulseSpeed: 3.1,
    pulseAmp: 0.28,
    steamActive: true
  },
  queued: {
    color: 0x6e98f0,
    screenColor: 0x678cd6,
    screenGlow: 0.34,
    beaconGlow: 0.72,
    pulseSpeed: 1.6,
    pulseAmp: 0.22,
    steamActive: false
  },
  parked: {
    color: 0xe6ad4c,
    screenColor: 0x454e63,
    screenGlow: 0.12,
    beaconGlow: 0.45,
    pulseSpeed: 0.9,
    pulseAmp: 0.16,
    steamActive: false
  },
  waiting: {
    color: 0xf59e35,
    screenColor: 0xf0b25d,
    screenGlow: 0.62,
    beaconGlow: 1.35,
    pulseSpeed: 4.8,
    pulseAmp: 0.45,
    steamActive: true
  },
  reviewing: {
    color: 0x7586ee,
    screenColor: 0x9aa8f8,
    screenGlow: 0.66,
    beaconGlow: 1.15,
    pulseSpeed: 2.6,
    pulseAmp: 0.34,
    steamActive: true
  },
  delivered: {
    color: 0x34cc7e,
    screenColor: 0x76e8aa,
    screenGlow: 0.8,
    beaconGlow: 1.25,
    pulseSpeed: 3.8,
    pulseAmp: 0.3,
    steamActive: true
  },
  rejected: {
    color: 0xe56b4e,
    screenColor: 0xe0785d,
    screenGlow: 0.56,
    beaconGlow: 1.3,
    pulseSpeed: 5.4,
    pulseAmp: 0.48,
    steamActive: false
  },
  failed: {
    color: 0xe6495c,
    screenColor: 0xba4555,
    screenGlow: 0.46,
    beaconGlow: 1.4,
    pulseSpeed: 6.4,
    pulseAmp: 0.52,
    steamActive: false
  },
  cancelled: {
    color: 0x86919e,
    screenColor: 0x26313c,
    screenGlow: 0.04,
    beaconGlow: 0.12,
    pulseSpeed: 0,
    pulseAmp: 0,
    steamActive: false
  }
}

export function deriveAccentPalette(accent: number): AccentPalette {
  const safeAccent = Number.isFinite(accent) ? (Math.floor(accent) >>> 0) & 0xffffff : 0x7182e3
  const base = new Color(safeAccent)
  const white = new Color(0xffffff)
  const ink = new Color(0x272a3a)
  return {
    base,
    light: base.clone().lerp(white, 0.38),
    soft: base.clone().lerp(new Color(0xf7efe1), 0.62),
    deep: base.clone().lerp(ink, 0.3)
  }
}

export function clayMat(
  color: number | Color,
  opts?: { roughness?: number; metalness?: number; emissive?: number | Color; emissiveIntensity?: number }
): MeshStandardMaterial {
  return new MeshStandardMaterial({
    color,
    roughness: opts?.roughness ?? 0.78,
    metalness: opts?.metalness ?? 0.02,
    emissive: opts?.emissive ?? 0x000000,
    emissiveIntensity: opts?.emissiveIntensity ?? 0
  })
}

export function createRadialShadowTexture(size = 64): DataTexture {
  const data = new Uint8Array(size * size * 4)
  const half = (size - 1) * 0.5
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half
      const dy = (y - half) / half
      const dist = Math.sqrt(dx * dx + dy * dy)
      const alpha = dist >= 1 ? 0 : Math.pow(1 - dist, 2.2)
      const idx = (y * size + x) * 4
      data[idx] = 255
      data[idx + 1] = 255
      data[idx + 2] = 255
      data[idx + 3] = Math.round(alpha * 255)
    }
  }
  const tex = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType)
  tex.magFilter = LinearFilter
  tex.minFilter = LinearFilter
  tex.needsUpdate = true
  return tex
}

export function createHoverRingTexture(size = 64): DataTexture {
  const data = new Uint8Array(size * size * 4)
  const half = (size - 1) * 0.5
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = (x - half) / half
      const dy = (y - half) / half
      const dist = Math.sqrt(dx * dx + dy * dy)
      const band = Math.exp(-Math.pow((dist - 0.82) / 0.1, 2))
      const edgeFade = dist >= 0.98 ? 0 : 1
      const alpha = band * edgeFade
      const idx = (y * size + x) * 4
      data[idx] = 255
      data[idx + 1] = 255
      data[idx + 2] = 255
      data[idx + 3] = Math.round(alpha * 255)
    }
  }
  const tex = new DataTexture(data, size, size, RGBAFormat, UnsignedByteType)
  tex.magFilter = LinearFilter
  tex.minFilter = LinearFilter
  tex.needsUpdate = true
  return tex
}

/** Per-workstation material & procedural texture bank (zero global state). */
export function createWorkstationMaterials(accent: number): WorkstationMaterials {
  const palette = deriveAccentPalette(accent)
  return {
    palette,
    shadowTex: createRadialShadowTexture(64),
    hoverRingTex: createHoverRingTexture(64),
    clayBatchMat: new MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.76,
      metalness: 0.02
    }),
    metalBatchMat: new MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.34,
      metalness: 0.44
    }),
    ceramicBatchMat: new MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.28,
      metalness: 0.04
    }),
    chairCushion: clayMat(palette.base, { roughness: 0.78, emissive: palette.base, emissiveIntensity: 0 })
  }
}

export function shadowDecalMat(map: DataTexture, opacity = 0.24): MeshLambertMaterial {
  return new MeshLambertMaterial({
    color: WORKSTATION_COLORS.shadowTint,
    emissive: WORKSTATION_COLORS.shadowTint,
    emissiveIntensity: 0.55,
    map,
    transparent: true,
    opacity,
    depthWrite: false
  })
}

export function hoverRingMat(map: DataTexture, accent: Color): MeshLambertMaterial {
  return new MeshLambertMaterial({
    color: accent,
    emissive: accent,
    emissiveIntensity: 0.9,
    map,
    transparent: true,
    opacity: 0.44,
    depthWrite: false
  })
}

export interface TransformSpec {
  x?: number
  y?: number
  z?: number
  rx?: number
  ry?: number
  rz?: number
  sx?: number
  sy?: number
  sz?: number
}

export function bakeTransform(geo: BufferGeometry, t?: TransformSpec): BufferGeometry {
  if (!t) return geo
  const pos = new Vector3(t.x ?? 0, t.y ?? 0, t.z ?? 0)
  const quat = new Quaternion()
  if (t.rx || t.ry || t.rz) {
    quat.setFromEuler(new Euler(t.rx ?? 0, t.ry ?? 0, t.rz ?? 0))
  }
  const scl = new Vector3(t.sx ?? 1, t.sy ?? 1, t.sz ?? 1)
  const mat = new Matrix4().compose(pos, quat, scl)
  geo.applyMatrix4(mat)
  return geo
}

export function paintGeometry(geo: BufferGeometry, color: number | Color): BufferGeometry {
  const c = color instanceof Color ? color : new Color(color)
  const count = geo.getAttribute('position').count
  const arr = new Float32Array(count * 3)
  for (let i = 0; i < count; i++) {
    const o = i * 3
    arr[o] = c.r
    arr[o + 1] = c.g
    arr[o + 2] = c.b
  }
  geo.setAttribute('color', new Float32BufferAttribute(arr, 3))
  return geo
}

function ensureNormalizedAttributes(src: BufferGeometry, withColor: boolean): BufferGeometry {
  let nonIndexed = src
  if (src.index) {
    nonIndexed = src.toNonIndexed()
    src.dispose()
  }
  const posAttr = nonIndexed.getAttribute('position')
  const count = posAttr.count
  if (!nonIndexed.getAttribute('normal')) {
    nonIndexed.computeVertexNormals()
  }
  if (!nonIndexed.getAttribute('uv')) {
    nonIndexed.setAttribute('uv', new BufferAttribute(new Float32Array(count * 2), 2))
  }
  if (withColor && !nonIndexed.getAttribute('color')) {
    const arr = new Float32Array(count * 3)
    arr.fill(1)
    nonIndexed.setAttribute('color', new Float32BufferAttribute(arr, 3))
  }
  for (const name of Object.keys(nonIndexed.attributes)) {
    if (name !== 'position' && name !== 'normal' && name !== 'uv' && (!withColor || name !== 'color')) {
      nonIndexed.deleteAttribute(name)
    }
  }
  return nonIndexed
}

export function mergePartGeometries(parts: BufferGeometry[]): BufferGeometry {
  const withColor = parts.some((g) => Boolean(g.getAttribute('color')))
  const normalized = parts.map((g) => ensureNormalizedAttributes(g, withColor))
  const merged = mergeGeometries(normalized, false)
  for (const g of normalized) g.dispose()
  if (!merged) {
    throw new Error('Failed to merge workstation geometries')
  }
  return merged
}

/** Collects static geometries grouped by material into one draw call per material. */
export class StaticMeshBatcher {
  private readonly buckets = new Map<
    MeshStandardMaterial,
    { name: string; castShadow: boolean; receiveShadow: boolean; geos: BufferGeometry[] }
  >()

  add(
    mat: MeshStandardMaterial,
    geo: BufferGeometry,
    opts?: { name?: string; color?: number | Color; castShadow?: boolean; receiveShadow?: boolean }
  ): void {
    if (opts?.color !== undefined) {
      paintGeometry(geo, opts.color)
    }
    let bucket = this.buckets.get(mat)
    if (!bucket) {
      bucket = {
        name: opts?.name ?? 'static-batch',
        castShadow: opts?.castShadow ?? true,
        receiveShadow: opts?.receiveShadow ?? true,
        geos: []
      }
      this.buckets.set(mat, bucket)
    } else {
      bucket.castShadow = bucket.castShadow || (opts?.castShadow ?? true)
      bucket.receiveShadow = bucket.receiveShadow || (opts?.receiveShadow ?? true)
    }
    bucket.geos.push(geo)
  }

  flushInto(target: Group): void {
    let idx = 0
    for (const [mat, bucket] of this.buckets) {
      const merged = bucket.geos.length === 1 ? bucket.geos[0] : mergePartGeometries(bucket.geos)
      const mesh = configureShadowMesh(new Mesh(merged, mat), bucket.castShadow, bucket.receiveShadow)
      mesh.name = `${bucket.name}-${idx++}`
      target.add(mesh)
    }
    this.buckets.clear()
  }
}

export function createShadowQuadGeo(width: number, depth: number, x: number, y: number, z: number, ry = 0): BufferGeometry {
  const geo = new PlaneGeometry(width, depth)
  bakeTransform(geo, { rx: -Math.PI / 2 })
  if (ry !== 0) bakeTransform(geo, { ry })
  bakeTransform(geo, { x, y, z })
  return geo
}

export function createCurveTubeGeo(
  points: readonly [number, number, number][],
  radius: number,
  tubularSegments = 12,
  radialSegments = 7
): BufferGeometry {
  const curve = new CatmullRomCurve3(points.map(([x, y, z]) => new Vector3(x, y, z)))
  return new TubeGeometry(curve, tubularSegments, radius, radialSegments, false)
}

export function configureShadowMesh(mesh: Mesh, cast = true, receive = true): Mesh {
  mesh.castShadow = cast
  mesh.receiveShadow = receive
  return mesh
}
