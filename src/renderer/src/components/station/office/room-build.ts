// 房间壳体：地台、拼木地板、奶油后墙与左墙、落地窗与窗外蓝天城市（真实 3D 纵深），静态部件按材质合批。

import {
  Color,
  Float32BufferAttribute,
  BoxGeometry,
  PlaneGeometry,
  Group,
  Mesh,
  MeshBasicMaterial,
  MeshLambertMaterial,
  MeshPhysicalMaterial,
  MeshStandardMaterial,
  SphereGeometry
} from 'three'
import { CITY_DISTANT, CITY_FAR, CITY_NEAR, FLOOR_PLANKS, ROOM_COLORS } from './room-palette'
import { box, clamp, darken, GeoPart, mergeParts, mulberry32, roundedBox } from './room-kit'

/** 壳体关键尺寸（米），供装饰件对位 */
export interface ShellInfo {
  width: number
  depth: number
  half: number
  /** 后墙内侧面 z */
  zb: number
  winCx: number
  winW: number
  winX0: number
  winX1: number
  sillY: number
  headY: number
  wallH: number
  /** 左墙沿 z 的长度 */
  leftLen: number
  /** 后墙右段中心与宽度（品牌墙/书柜区） */
  rightCx: number
  rightW: number
}

export interface ShellBuild {
  group: Group
  info: ShellInfo
  /** 云组：pose 里做缓漂，不新建对象 */
  cloudGroup: Group
}

const PLANK_T = 0.024
const WALL_T = 0.18
const WALL_H = 3.1
const SILL_Y = 0.1
const HEAD_Y = 2.78

export function buildShell(width: number, depth: number): ShellBuild {
  const half = width / 2
  const zb = -depth / 2
  const group = new Group()
  group.name = 'room-shell'

  // —— 窗位：中心略偏左，宽度随房间收放，右段保底留给品牌墙 ——
  const winW = clamp(width * 0.51, 1.9, 12.8)
  const winCx = clamp(-width * 0.08, -half + 0.55 + winW / 2, half - 1.05 - winW / 2)
  const winX0 = winCx - winW / 2
  const winX1 = winCx + winW / 2
  const leftLen = Math.max(1.2, Math.min(depth * 0.4, 2.8))
  const rightW = half - winX1
  const rightCx = (winX1 + half) / 2
  const info: ShellInfo = { width, depth, half, zb, winCx, winW, winX0, winX1, sillY: SILL_Y, headY: HEAD_Y, wallH: WALL_H, leftLen, rightCx, rightW }

  // —— 地台（两阶圆角底座 + 窗外露台面）——
  const gPlatform = new Group()
  gPlatform.name = 'room-platform'
  const matPlatform = new MeshStandardMaterial({ color: ROOM_COLORS.platform, roughness: 0.8 })
  const matPedestal = new MeshStandardMaterial({ color: ROOM_COLORS.pedestal, roughness: 0.8 })

  const slab = new Mesh(roundedBox(width + 0.5, 0.14, depth + 0.52, 0.05, 5), matPlatform)
  slab.position.set(0, -PLANK_T - 0.07, 0)
  slab.receiveShadow = true
  const pedestal = new Mesh(roundedBox(width + 0.86, 0.1, depth + 0.84, 0.06, 5), matPedestal)
  pedestal.position.set(0, -PLANK_T - 0.19, 0)
  gPlatform.add(slab, pedestal)

  // —— 拼木地板（顶点色合批；表面 y≈0，细木纹 + 缝隙露深色地台）——
  const gFloor = new Group()
  gFloor.name = 'room-floor'
  const rngFloor = mulberry32(0xa61027)
  const plankParts: GeoPart[] = []
  const pitch = width > 18 ? 0.34 : 0.202
  let rowZ = -depth / 2 + 0.004
  while (rowZ < depth / 2) {
    const rowD = Math.min(pitch, depth / 2 - rowZ)
    let x = -half - rngFloor() * 1.2
    while (x < half) {
      const len = 1.55 + rngFloor() * 0.9
      const x0 = Math.max(x, -half)
      const x1 = Math.min(x + len, half)
      if (x1 - x0 > 0.12) {
        const col = FLOOR_PLANKS[Math.floor(rngFloor() * FLOOR_PLANKS.length)]
        const tone = rngFloor() < 0.07 ? darken(col, 0.9) : col
        const jy = (rngFloor() - 0.5) * 0.0024
        plankParts.push({
          geo: box(x1 - x0 - 0.006, PLANK_T, rowD - 0.002),
          color: tone,
          x: (x0 + x1) / 2,
          y: -PLANK_T / 2 + jy,
          z: rowZ + rowD / 2
        })
        if (x1 - x0 > 0.5 && rngFloor() < 0.42) {
          // 低对比细木纹条（限制在板内）
          const w = (x1 - x0) * (0.2 + rngFloor() * 0.15)
          plankParts.push({
            geo: box(w, 0.0016, 0.02 + rngFloor() * 0.03),
            color: darken(col, 0.9),
            x: x0 + w / 2 + (x1 - x0) * (0.12 + rngFloor() * 0.45),
            y: 0.0009,
            z: rowZ + rowD * (0.3 + rngFloor() * 0.4)
          })
        }
      }
      x += len
    }
    rowZ += pitch
  }
  const matFloor = new MeshStandardMaterial({ vertexColors: true, roughness: 0.62 })
  const floorMesh = new Mesh(mergeParts(plankParts), matFloor)
  floorMesh.receiveShadow = true
  gFloor.add(floorMesh)

  // —— 墙体：后墙（留窗洞）+ 左墙 + 踢脚线/挂画轨 + 顶沿压条 ——
  const gWalls = new Group()
  gWalls.name = 'room-walls'
  const yWallMid = WALL_H / 2
  const wallParts: GeoPart[] = [
    { geo: box(winX0 + half, WALL_H, WALL_T), color: ROOM_COLORS.wall, x: (-half + winX0) / 2, y: yWallMid, z: zb - WALL_T / 2 },
    { geo: box(half - winX1, WALL_H, WALL_T), color: ROOM_COLORS.wall, x: (winX1 + half) / 2, y: yWallMid, z: zb - WALL_T / 2 },
    { geo: box(winW, SILL_Y, WALL_T), color: ROOM_COLORS.wall, x: winCx, y: SILL_Y / 2, z: zb - WALL_T / 2 },
    { geo: box(winW, WALL_H - HEAD_Y, WALL_T), color: ROOM_COLORS.wall, x: winCx, y: (HEAD_Y + WALL_H) / 2, z: zb - WALL_T / 2 },
    { geo: box(WALL_T, WALL_H, leftLen), color: ROOM_COLORS.wall, x: -half - WALL_T / 2, y: yWallMid, z: zb + leftLen / 2 },
    { geo: roundedBox(0.2, WALL_H, 0.2, 0.06), color: ROOM_COLORS.wall, x: -half - 0.09, y: yWallMid, z: zb + leftLen - 0.01 }
  ]
  const matWall = new MeshStandardMaterial({ vertexColors: true, roughness: 0.92 })
  const wallMesh = new Mesh(mergeParts(wallParts), matWall)
  wallMesh.receiveShadow = true
  gWalls.add(wallMesh)

  const trimParts: GeoPart[] = [
    { geo: box(width, 0.085, 0.02), color: ROOM_COLORS.trim, x: 0, y: 0.0425, z: zb + 0.012 },
    { geo: box(0.02, 0.085, leftLen + 0.02), color: ROOM_COLORS.trim, x: -half + 0.012, y: 0.0425, z: zb + leftLen / 2 }
  ]
  if (winX0 + half > 0.5) {
    trimParts.push({ geo: box(winX0 + half - 0.08, 0.018, 0.016), color: ROOM_COLORS.trim, x: (-half + winX0) / 2, y: 0.95, z: zb + 0.01 })
  }
  if (half - winX1 > 0.5) {
    trimParts.push({ geo: box(half - winX1 - 0.08, 0.018, 0.016), color: ROOM_COLORS.trim, x: (winX1 + half) / 2, y: 0.95, z: zb + 0.01 })
  }
  if (leftLen > 0.5) {
    trimParts.push({ geo: box(0.016, 0.018, leftLen - 0.1), color: ROOM_COLORS.trim, x: -half + 0.01, y: 0.95, z: zb + leftLen / 2 })
  }
  const matTrim = new MeshStandardMaterial({ vertexColors: true, roughness: 0.85 })
  const trimMesh = new Mesh(mergeParts(trimParts), matTrim)
  trimMesh.receiveShadow = true
  gWalls.add(trimMesh)

  const capParts: GeoPart[] = [
    { geo: roundedBox(width + 0.16, 0.07, WALL_T + 0.08, 0.022), color: ROOM_COLORS.frame, x: 0, y: WALL_H + 0.035, z: zb - WALL_T / 2 },
    { geo: roundedBox(WALL_T + 0.08, 0.07, leftLen + 0.14, 0.022), color: ROOM_COLORS.frame, x: -half - WALL_T / 2, y: WALL_H + 0.035, z: zb + leftLen / 2 + 0.02 }
  ]
  const matCap = new MeshStandardMaterial({ vertexColors: true, roughness: 0.6 })
  const capMesh = new Mesh(mergeParts(capParts), matCap)
  capMesh.receiveShadow = true
  gWalls.add(capMesh)

  // —— 落地窗：窗框 + 窗棂 + 内嵌玻璃 ——
  const frameParts: GeoPart[] = [
    { geo: box(winW + 0.14, 0.07, 0.09), color: ROOM_COLORS.frame, x: winCx, y: HEAD_Y + 0.035, z: zb - 0.04 },
    { geo: box(winW + 0.14, 0.07, 0.09), color: ROOM_COLORS.frame, x: winCx, y: SILL_Y - 0.035, z: zb - 0.04 },
    { geo: box(0.07, HEAD_Y - SILL_Y + 0.14, 0.09), color: ROOM_COLORS.frame, x: winX0 - 0.035, y: (SILL_Y + HEAD_Y) / 2, z: zb - 0.04 },
    { geo: box(0.07, HEAD_Y - SILL_Y + 0.14, 0.09), color: ROOM_COLORS.frame, x: winX1 + 0.035, y: (SILL_Y + HEAD_Y) / 2, z: zb - 0.04 }
  ]
  const paneH = HEAD_Y - SILL_Y - 0.14
  frameParts.push({ geo: box(0.05, paneH, 0.055), color: ROOM_COLORS.frame, x: winX0 + winW / 3, y: (SILL_Y + HEAD_Y) / 2, z: zb - 0.05 })
  frameParts.push({ geo: box(0.05, paneH, 0.055), color: ROOM_COLORS.frame, x: winX0 + (winW * 2) / 3, y: (SILL_Y + HEAD_Y) / 2, z: zb - 0.05 })
  if (winW > 2.6) {
    frameParts.push({ geo: box(winW - 0.14, 0.05, 0.055), color: ROOM_COLORS.frame, x: winCx, y: 1.58, z: zb - 0.05 })
  }
  const matFrame = new MeshStandardMaterial({ vertexColors: true, roughness: 0.55 })
  const frameMesh = new Mesh(mergeParts(frameParts), matFrame)
  frameMesh.receiveShadow = true
  gWalls.add(frameMesh)

  const sillMesh = new Mesh(roundedBox(winW + 0.22, 0.05, 0.13, 0.02), new MeshStandardMaterial({ color: ROOM_COLORS.frame, roughness: 0.55 }))
  sillMesh.position.set(winCx, SILL_Y + 0.025, zb + 0.015)
  sillMesh.receiveShadow = true
  gWalls.add(sillMesh)

  const matPelmet = new MeshStandardMaterial({ color: ROOM_COLORS.pelmet, roughness: 0.6 })
  const pelmetMesh = new Mesh(roundedBox(winW + 0.18, 0.06, 0.05, 0.018), matPelmet)
  pelmetMesh.position.set(winCx, HEAD_Y + 0.075, zb + 0.005)
  gWalls.add(pelmetMesh)

  // 玻璃：极淡青、低不透明度，透出真实窗外城市（renderOrder 压后，不写深度）
  const gGlass = new Group()
  gGlass.name = 'room-glass'
  const matGlass = new MeshPhysicalMaterial({
    color: ROOM_COLORS.glass,
    transparent: true,
    opacity: 0.14,
    roughness: 0.06,
    metalness: 0,
    depthWrite: false
  })
  const glassMesh = new Mesh(new BoxGeometry(winW + 0.02, HEAD_Y - SILL_Y + 0.02, 0.014), matGlass)
  glassMesh.position.set(winCx, (SILL_Y + HEAD_Y) / 2, zb - 0.07)
  glassMesh.renderOrder = 5
  glassMesh.name = 'window-glass'
  gGlass.add(glassMesh)

  // —— 蓝天弧幕（两层暖雾→蓝天）+ 云（缓漂）——
  const gSky = new Group()
  gSky.name = 'room-sky'
  // A continuous sky below the horizon is also needed for the steepest camera angle.
  const skyGeometry = new PlaneGeometry(width + 16, 10, 1, 8)
  const skyColors: number[] = []
  const heights = skyGeometry.getAttribute('position')
  const horizon = new Color(ROOM_COLORS.skyHorizon)
  const blue = new Color(0x55bcf5)
  for (let i = 0; i < heights.count; i++) {
    const tint = horizon.clone().lerp(blue, clamp((heights.getY(i) + 3.5) / 3.9, 0, 1))
    skyColors.push(tint.r, tint.g, tint.b)
  }
  skyGeometry.setAttribute('color', new Float32BufferAttribute(skyColors, 3))
  const sky = new Mesh(skyGeometry, new MeshBasicMaterial({ vertexColors: true, fog: false }))
  sky.position.set(0, 1.1, zb - 3.6)
  gSky.add(sky)

  const cloudGroup = new Group()
  cloudGroup.name = 'room-clouds'
  const cloudParts: GeoPart[] = []
  const rngCloud = mulberry32(0xc10d5)
  const cloudDefs = [
    { x: winCx - 1.6, y: 1.08, z: zb - 2.2, s: 1.0 },
    { x: winCx + 1.7, y: 1.01, z: zb - 2.9, s: 0.72 },
    { x: winCx + 0.2, y: 1.62, z: zb - 1.7, s: 0.5 }
  ]
  for (const c of cloudDefs) {
    const puffs = 3 + Math.floor(rngCloud() * 2)
    for (let i = 0; i < puffs; i++) {
      const r = (0.16 + rngCloud() * 0.14) * c.s
      cloudParts.push({
        geo: new SphereGeometry(r, 7, 5),
        color: ROOM_COLORS.cloud,
        x: c.x + (rngCloud() - 0.5) * 0.5 * c.s,
        y: c.y + (rngCloud() - 0.5) * 0.2 * c.s,
        z: c.z + (rngCloud() - 0.5) * 0.3 * c.s
      })
    }
  }
  const matCloud = new MeshLambertMaterial({ vertexColors: true })
  const cloudMesh = new Mesh(mergeParts(cloudParts), matCloud)
  cloudGroup.add(cloudMesh)
  gSky.add(cloudGroup)

  // —— 窗外城市：三排真实立体楼群，控制在画框内（高 ≤3.4、横向不出露台）——
  const gCity = new Group()
  gCity.name = 'room-city'
  const cityParts: GeoPart[] = []
  const rngCity = mulberry32(0x51e7)
  const xMin = Math.max(winX0 - 0.9, -half - 0.1)
  const xMax = Math.min(winX1 + 0.9, half + 0.1)
  const addBuilding = (bx: number, bz: number, bw: number, bh: number, bd: number, col: number, detail: boolean): void => {
    const baseY = -0.012
    cityParts.push({ geo: roundedBox(bw, bh, bd, 0.024, 2), color: col, x: bx, y: baseY + bh / 2, z: bz })
    const top = baseY + bh
    if (detail && rngCity() < 0.42) {
      const tw = bw * 0.55
      const th = 0.16 + rngCity() * 0.14
      cityParts.push({ geo: roundedBox(tw, th, bd * 0.7, 0.02, 2), color: col, x: bx, y: top + th / 2, z: bz })
      if (rngCity() < 0.4) {
        cityParts.push({ geo: box(0.016, 0.22, 0.016), color: darken(col, 0.85), x: bx, y: top + th + 0.11, z: bz })
      }
    }
    if (detail) {
      // 立面竖条纹窗带（低调）
      const stripes = 2 + Math.floor(rngCity() * 2)
      for (let s = 0; s < stripes; s++) {
        const sx = bx - bw / 2 + (bw * (s + 1)) / (stripes + 1)
        cityParts.push({
          geo: box(0.02, bh * 0.7, 0.012),
          color: darken(col, 0.8),
          x: sx,
          y: baseY + bh * 0.42,
          z: bz + bd / 2 + 0.004
        })
      }
    }
  }
  let cx = xMin
  while (cx < xMax - 0.25) {
    const bw = 0.34 + rngCity() * 0.4
    const bh = 0.52 + rngCity() * 1.07
    addBuilding(cx + bw / 2, zb - 0.55 + (rngCity() - 0.5) * 0.12, bw, bh, 0.3 + rngCity() * 0.25, CITY_NEAR[Math.floor(rngCity() * CITY_NEAR.length)], true)
    cx += bw + 0.06 + rngCity() * 0.18
  }
  cx = xMin + 0.18
  while (cx < xMax - 0.15) {
    const bw = 0.28 + rngCity() * 0.3
    const bh = 0.77 + rngCity() * 1.08
    addBuilding(cx + bw / 2, zb - 1.2 + (rngCity() - 0.5) * 0.16, bw, Math.min(bh, 3.2), 0.25 + rngCity() * 0.1, CITY_FAR[Math.floor(rngCity() * CITY_FAR.length)], rngCity() < 0.5)
    cx += bw + 0.05 + rngCity() * 0.22
  }
  cx = xMin + 0.4
  while (cx < xMax - 0.4) {
    const bw = 0.5 + rngCity() * 0.45
    addBuilding(cx + bw / 2, zb - 1.7, bw, 1.1 + rngCity() * 0.77, 0.2, CITY_DISTANT, false)
    cx += bw + 0.35 + rngCity() * 0.4
  }
  const matCity = new MeshStandardMaterial({ vertexColors: true, roughness: 0.88 })
  const cityMesh = new Mesh(mergeParts(cityParts), matCity)
  gCity.add(cityMesh)

  group.add(gPlatform, gFloor, gWalls, gGlass, gSky, gCity)
  return { group, info, cloudGroup }
}
