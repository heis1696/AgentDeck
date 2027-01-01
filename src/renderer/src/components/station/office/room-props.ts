// 房间装饰件：矮柜茶水角、书柜、AgentDeck 品牌墙、绿植、挂旗与叙事小道具。
// 家具绿植只落「左右边缘 0.98m 内或后墙前 0.85m 内」，工位区留空；动画仅改变换，不分配资源。

import { CircleGeometry, CylinderGeometry, ExtrudeGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial, Shape, SphereGeometry, TorusGeometry } from 'three'
import type { ShellInfo } from './room-build'
import { BOOK_COLORS, LEAF_COLORS, PENNANTS, ROOM_COLORS } from './room-palette'
import { box, capsule, clamp, flatDisc, GeoPart, mergeParts, mulberry32, roundedBox } from './room-kit'

export interface PropsBuild {
  group: Group
  /** 绝对时间驱动（秒）：绿植摇曳/蒸汽/钟摆/风扇/云漂移；仅改变换与相位 */
  tick(time: number, sway: number): void
}

/** 5×7 点阵字模（品牌墙 AGENTDECK） */
const GLYPHS: Record<string, string[]> = {
  A: ['.###.', '#...#', '#...#', '#####', '#...#', '#...#', '#...#'],
  G: ['.###.', '#...#', '#....', '#.###', '#...#', '#...#', '.###.'],
  E: ['#####', '#....', '#....', '####.', '#....', '#....', '#####'],
  N: ['#...#', '##..#', '#.#.#', '#..##', '#...#', '#...#', '#...#'],
  T: ['#####', '..#..', '..#..', '..#..', '..#..', '..#..', '..#..'],
  D: ['####.', '#...#', '#...#', '#...#', '#...#', '#...#', '####.'],
  C: ['.###.', '#...#', '#....', '#....', '#....', '#...#', '.###.'],
  K: ['#...#', '#..#.', '#.#..', '##...', '#.#..', '#..#.', '#...#']
}

export function buildProps(info: ShellInfo): PropsBuild {
  const { half, zb, winCx, winW, winX0, winX1, rightCx, rightW, leftLen } = info
  const rng = mulberry32(0xb00c5e)
  const group = new Group()
  group.name = 'room-props'

  const matProps = new MeshStandardMaterial({ vertexColors: true, roughness: 0.7 })
  const matInk = new MeshStandardMaterial({ color: ROOM_COLORS.ink, roughness: 0.6 })
  const matShadow = new MeshBasicMaterial({ color: ROOM_COLORS.shadow, transparent: true, opacity: 0.16, depthWrite: false })
  const matSteam = new MeshBasicMaterial({ color: ROOM_COLORS.steam, transparent: true, opacity: 0.5, depthWrite: false })
  const foliage: Group[] = []
  const steamPuffs: Mesh[] = []
  let steamX = 0
  let steamY = 0
  let steamZ = 0
  let blades: Mesh
  let minute: Mesh
  let hour: Mesh

  const meshOf = (parts: GeoPart[], name: string, cast = true, receive = true): Mesh => {
    const m = new Mesh(mergeParts(parts), matProps)
    m.name = name
    m.castShadow = cast
    m.receiveShadow = receive
    return m
  }

  // —— 矮柜（窗下茶水角台面）——
  const credLen = clamp(winW - 0.35, 1.2, 3.4)
  const credX = winCx
  const credZ = zb + 0.23
  const topY = 0.555
  const credParts: GeoPart[] = [
    { geo: roundedBox(credLen, 0.52, 0.42, 0.03), color: ROOM_COLORS.credenza, x: credX, y: 0.26, z: credZ },
    { geo: roundedBox(credLen + 0.06, 0.035, 0.46, 0.012), color: ROOM_COLORS.credenzaTop, x: credX, y: 0.5375, z: credZ },
    { geo: roundedBox(credLen - 0.08, 0.07, 0.36, 0.018), color: ROOM_COLORS.credenzaDark, x: credX, y: 0.035, z: credZ },
    { geo: box(0.014, 0.36, 0.01), color: ROOM_COLORS.credenzaDark, x: credX - credLen * 0.17, y: 0.3, z: credZ + 0.211 },
    { geo: box(0.014, 0.36, 0.01), color: ROOM_COLORS.credenzaDark, x: credX + credLen * 0.17, y: 0.3, z: credZ + 0.211 },
    { geo: new SphereGeometry(0.018, 8, 6), color: ROOM_COLORS.ink, x: credX - credLen * 0.17 - 0.06, y: 0.32, z: credZ + 0.215 },
    { geo: new SphereGeometry(0.018, 8, 6), color: ROOM_COLORS.ink, x: credX + credLen * 0.17 - 0.06, y: 0.32, z: credZ + 0.215 }
  ]
  group.add(meshOf(credParts, 'prop-credenza'))

  // —— 茶水角（台面静物合批）+ 蒸汽 ——
  const teaX = credX - credLen * 0.22
  const teaZ = credZ + 0.02
  const handleGeo = () => new TorusGeometry(0.042, 0.011, 6, 12, Math.PI)
  const mugHandle = () => new TorusGeometry(0.02, 0.007, 5, 10, Math.PI)
  const teaParts: GeoPart[] = [
    // 红茶壶
    { geo: new SphereGeometry(0.075, 12, 9), color: ROOM_COLORS.kettle, x: 0, y: 0.062, z: 0, sy: 0.82, sz: 0.9 },
    { geo: new SphereGeometry(0.03, 8, 6), color: ROOM_COLORS.kettle, x: 0, y: 0.125, z: 0, sy: 0.6 },
    { geo: new SphereGeometry(0.014, 6, 5), color: ROOM_COLORS.ink, x: 0, y: 0.148, z: 0 },
    { geo: capsule(0.016, 0.085), color: ROOM_COLORS.kettle, x: 0.07, y: 0.078, z: 0, rz: -0.75 },
    { geo: handleGeo(), color: ROOM_COLORS.ink, x: -0.062, y: 0.068, z: 0, rz: Math.PI / 2 },
    // 两只马克杯
    { geo: new CylinderGeometry(0.028, 0.024, 0.055, 10), color: ROOM_COLORS.mugA, x: 0.17, y: 0.0275, z: 0.07 },
    { geo: mugHandle(), color: ROOM_COLORS.mugA, x: 0.202, y: 0.03, z: 0.07, ry: Math.PI / 2 },
    { geo: new CylinderGeometry(0.028, 0.024, 0.055, 10), color: ROOM_COLORS.mugB, x: 0.21, y: 0.0275, z: -0.03 },
    { geo: mugHandle(), color: ROOM_COLORS.mugB, x: 0.242, y: 0.03, z: -0.03, ry: Math.PI / 2 },
    // 书摞
    { geo: box(0.17, 0.028, 0.12), color: BOOK_COLORS[0], x: 0.36, y: 0.014, z: 0.02, rz: 0.06 },
    { geo: box(0.15, 0.024, 0.1), color: BOOK_COLORS[3], x: 0.355, y: 0.04, z: 0.03, rz: -0.1 },
    // 多肉小盆
    { geo: new CylinderGeometry(0.045, 0.034, 0.05, 10), color: ROOM_COLORS.pot, x: 0.47, y: 0.025, z: -0.06 },
    { geo: flatDisc(0.036, 10), color: ROOM_COLORS.soil, x: 0.47, y: 0.05, z: -0.06 },
    { geo: new SphereGeometry(0.02, 7, 5), color: LEAF_COLORS[0], x: 0.47, y: 0.062, z: -0.06 },
    { geo: new SphereGeometry(0.015, 6, 5), color: LEAF_COLORS[1], x: 0.452, y: 0.055, z: -0.075 },
    { geo: new SphereGeometry(0.015, 6, 5), color: LEAF_COLORS[1], x: 0.487, y: 0.055, z: -0.048 },
    // 相框（斜倚墙面）
    { geo: roundedBox(0.1, 0.13, 0.02, 0.012), color: ROOM_COLORS.frame, x: 0.05, y: 0.068, z: -0.14, rx: -0.14 },
    { geo: box(0.075, 0.1, 0.006), color: ROOM_COLORS.plate, x: 0.05, y: 0.068, z: -0.132, rx: -0.14 }
  ]
  const teaMesh = meshOf(teaParts, 'prop-tea')
  teaMesh.position.set(teaX, topY, teaZ)
  group.add(teaMesh)
  steamX = teaX + 0.105
  steamY = topY + 0.16
  steamZ = teaZ
  for (let i = 0; i < 3; i++) {
    const puff = new Mesh(new SphereGeometry(0.032, 8, 6), matSteam)
    puff.castShadow = false
    puff.receiveShadow = false
    steamPuffs.push(puff)
    group.add(puff)
  }

  // —— 台式小风扇（风扇叶是独立动画件）——
  const fanX = credX + credLen * 0.32
  const fanZ = credZ - 0.02
  const fanParts: GeoPart[] = [
    { geo: new CylinderGeometry(0.052, 0.068, 0.045, 12), color: ROOM_COLORS.fan, x: fanX, y: topY + 0.0225, z: fanZ },
    { geo: new CylinderGeometry(0.011, 0.011, 0.09, 8), color: ROOM_COLORS.fan, x: fanX, y: topY + 0.09, z: fanZ },
    { geo: new SphereGeometry(0.034, 10, 8), color: ROOM_COLORS.fan, x: fanX, y: topY + 0.155, z: fanZ },
    { geo: new TorusGeometry(0.088, 0.01, 6, 20), color: ROOM_COLORS.fan, x: fanX, y: topY + 0.155, z: fanZ },
    { geo: new SphereGeometry(0.013, 8, 6), color: ROOM_COLORS.fanBlade, x: fanX, y: topY + 0.155, z: fanZ + 0.075 }
  ]
  group.add(meshOf(fanParts, 'prop-fan'))
  const bladeParts: GeoPart[] = [0, 1, 2].map((i) => ({
    geo: capsule(0.012, 0.045),
    color: ROOM_COLORS.fanBlade,
    y: 0.042,
    rz: (i * Math.PI * 2) / 3,
    sz: 0.5
  }))
  blades = new Mesh(mergeParts(bladeParts), matProps)
  blades.name = 'fan-blades'
  blades.position.set(fanX, topY + 0.155, fanZ + 0.012)
  blades.castShadow = true
  group.add(blades)

  // —— 书柜（右段，书脊错落 + 顶部小地球仪）——
  const bsW = clamp(rightW - 0.35, 0.55, 0.95)
  const bsX = rightCx
  const bsZ = zb + 0.21
  const bsParts: GeoPart[] = [
    { geo: roundedBox(bsW, 0.06, 0.34, 0.015), color: ROOM_COLORS.shelfWood, x: bsX, y: 0.03, z: bsZ },
    { geo: box(0.028, 1.44, 0.34), color: ROOM_COLORS.shelfWood, x: bsX - bsW / 2 + 0.014, y: 0.78, z: bsZ },
    { geo: box(0.028, 1.44, 0.34), color: ROOM_COLORS.shelfWood, x: bsX + bsW / 2 - 0.014, y: 0.78, z: bsZ },
    { geo: box(bsW, 0.03, 0.34), color: ROOM_COLORS.shelfWood, x: bsX, y: 1.485, z: bsZ },
    { geo: box(bsW - 0.05, 1.44, 0.02), color: ROOM_COLORS.credenzaDark, x: bsX, y: 0.78, z: zb + 0.1 },
    { geo: box(bsW - 0.056, 0.024, 0.3), color: ROOM_COLORS.shelfWood, x: bsX, y: 0.532, z: bsZ },
    { geo: box(bsW - 0.056, 0.024, 0.3), color: ROOM_COLORS.shelfWood, x: bsX, y: 1.032, z: bsZ }
  ]
  const rows: { y: number; h: number }[] = [
    { y: 0.06, h: 0.42 },
    { y: 0.544, h: 0.44 },
    { y: 1.044, h: 0.4 }
  ]
  for (const row of rows) {
    let cursor = bsX - bsW / 2 + 0.045
    const end = bsX + bsW / 2 - 0.045
    while (cursor < end - 0.04) {
      if (rng() < 0.12) {
        // 平放书摞
        const bw = 0.12 + rng() * 0.05
        bsParts.push({ geo: box(bw, 0.026, 0.2), color: BOOK_COLORS[Math.floor(rng() * BOOK_COLORS.length)], x: cursor + bw / 2, y: row.y + 0.013, z: bsZ })
        bsParts.push({ geo: box(bw - 0.02, 0.024, 0.18), color: BOOK_COLORS[Math.floor(rng() * BOOK_COLORS.length)], x: cursor + bw / 2, y: row.y + 0.038, z: bsZ, rz: rng() * 0.08 - 0.04 })
        cursor += bw + 0.02
      } else {
        const bw = 0.03 + rng() * 0.028
        const bh = row.h * (0.62 + rng() * 0.28)
        const lean = rng() < 0.14 ? 0.1 : 0
        bsParts.push({
          geo: box(bw, bh, 0.2 + rng() * 0.04),
          color: BOOK_COLORS[Math.floor(rng() * BOOK_COLORS.length)],
          x: cursor + bw / 2,
          y: row.y + bh / 2,
          z: bsZ - 0.02,
          rz: lean
        })
        cursor += bw + 0.008 + (lean > 0 ? 0.03 : 0)
      }
    }
  }
  // 顶排：小地球仪 + 迷你盆栽
  bsParts.push({ geo: new CylinderGeometry(0.012, 0.012, 0.03, 8), color: ROOM_COLORS.ink, x: bsX + bsW / 2 - 0.14, y: 1.515, z: bsZ })
  bsParts.push({ geo: new SphereGeometry(0.055, 10, 8), color: ROOM_COLORS.plate, x: bsX + bsW / 2 - 0.14, y: 1.575, z: bsZ, sy: 0.85 })
  bsParts.push({ geo: new CylinderGeometry(0.03, 0.024, 0.045, 8), color: ROOM_COLORS.pot, x: bsX - bsW / 2 + 0.12, y: 1.5225, z: bsZ })
  bsParts.push({ geo: new SphereGeometry(0.035, 8, 6), color: LEAF_COLORS[1], x: bsX - bsW / 2 + 0.12, y: 1.565, z: bsZ, sy: 0.85 })
  group.add(meshOf(bsParts, 'prop-bookshelf'))

  // —— AgentDeck 品牌墙（点阵字 + 暖橙下划线）与时钟布局 ——
  const dotsW = 9 * 0.129 - 0.0215
  const plateW = clamp(dotsW + 0.3, 1.2, Math.max(1.2, Math.min(2.1, rightW - 0.4)))
  let plateY = 2.3
  let clockCx = rightCx + plateW / 2 + 0.45
  let clockY = 2.3
  const stacked = clockCx + 0.22 > half - 0.06 || rightW < 2.3
  if (stacked) {
    plateY = 2.14
    clockCx = rightCx
    clockY = 2.84
  }
  const plateParts: GeoPart[] = [
    { geo: roundedBox(plateW, 0.66, 0.05, 0.05), color: ROOM_COLORS.plate, x: rightCx, y: plateY, z: zb + 0.028 },
    { geo: capsule(0.016, plateW * 0.55, 'x'), color: ROOM_COLORS.plateUnderline, x: rightCx, y: plateY - 0.235, z: zb + 0.058 }
  ]
  const word = 'AGENTDECK'
  const dotX0 = rightCx - dotsW / 2 + 0.01075
  for (let li = 0; li < word.length; li++) {
    const glyph = GLYPHS[word[li]]
    for (let r = 0; r < 7; r++) {
      for (let c = 0; c < 5; c++) {
        if (glyph[r][c] !== '#') continue
        plateParts.push({
          geo: new SphereGeometry(0.019, 6, 4),
          color: ROOM_COLORS.signDot,
          x: dotX0 + li * 0.129 + c * 0.0215,
          y: plateY + 0.115 - r * 0.0215,
          z: zb + 0.058
        })
      }
    }
  }
  group.add(meshOf(plateParts, 'prop-brand', true, false))

  // —— 挂钟（时针/分针独立动画）——
  const clockParts: GeoPart[] = [
    { geo: new CylinderGeometry(0.17, 0.17, 0.05, 24), color: ROOM_COLORS.clockBody, x: clockCx, y: clockY, z: zb + 0.03, rx: Math.PI / 2 },
    { geo: new CircleGeometry(0.145, 24), color: ROOM_COLORS.clockFace, x: clockCx, y: clockY, z: zb + 0.058 }
  ]
  for (let i = 0; i < 12; i++) {
    const a = (i * Math.PI) / 6
    clockParts.push({
      geo: box(0.012, 0.032, 0.006),
      color: ROOM_COLORS.ink,
      x: clockCx + Math.sin(a) * 0.115,
      y: clockY + Math.cos(a) * 0.115,
      z: zb + 0.06,
      rz: -a
    })
  }
  clockParts.push({ geo: new SphereGeometry(0.016, 8, 6), color: ROOM_COLORS.ink, x: clockCx, y: clockY, z: zb + 0.062 })
  group.add(meshOf(clockParts, 'prop-clock', false, true))
  const minGeo = box(0.016, 0.135, 0.008)
  minGeo.translate(0, 0.052, 0)
  minute = new Mesh(minGeo, matInk)
  minute.position.set(clockCx, clockY, zb + 0.058)
  minute.castShadow = false
  const hourGeo = box(0.02, 0.095, 0.008)
  hourGeo.translate(0, 0.036, 0)
  hour = new Mesh(hourGeo, matInk)
  hour.position.set(clockCx, clockY, zb + 0.052)
  hour.castShadow = false
  group.add(minute, hour)

  // —— 绿植：后左角大盆栽 + 右缘小盆栽（植冠独立摇曳）——
  const makePlant = (px: number, pz: number, scale: number, name: string): void => {
    const s = scale
    const baseParts: GeoPart[] = [
      { geo: new CylinderGeometry(0.155 * s, 0.115 * s, 0.22 * s, 12), color: ROOM_COLORS.pot, x: px, y: 0.11 * s, z: pz },
      { geo: flatDisc(0.125 * s, 12), color: ROOM_COLORS.soil, x: px, y: 0.202 * s, z: pz },
      { geo: new CylinderGeometry(0.02 * s, 0.026 * s, 0.52 * s, 8), color: ROOM_COLORS.trunk, x: px, y: (0.2 + 0.26) * s, z: pz }
    ]
    group.add(meshOf(baseParts, `${name}-base`))
    const crown = new Group()
    crown.name = `${name}-crown`
    crown.position.set(px, 0.7 * s, pz)
    const crownParts: GeoPart[] = [
      { geo: new SphereGeometry(0.23 * s, 12, 9), color: LEAF_COLORS[0], y: 0.14 * s, sy: 0.92 },
      { geo: new SphereGeometry(0.16 * s, 10, 8), color: LEAF_COLORS[1], x: 0.1 * s, y: 0.26 * s, z: 0.05 * s },
      { geo: new SphereGeometry(0.14 * s, 10, 8), color: LEAF_COLORS[2], x: -0.11 * s, y: 0.24 * s, z: -0.04 * s },
      { geo: new SphereGeometry(0.13 * s, 10, 8), color: LEAF_COLORS[0], y: 0.02 * s, z: 0.03 * s, sx: 1.1 }
    ]
    const crownMesh = new Mesh(mergeParts(crownParts), matProps)
    crownMesh.castShadow = true
    crown.add(crownMesh)
    group.add(crown)
    foliage.push(crown)
  }
  makePlant(-half + 0.42, zb + 0.42, 1, 'prop-plant-tall')
  makePlant(half - 0.33, zb + 0.5, 0.6, 'prop-plant-small')

  // —— 落地灯（左段足够宽时）——
  if (winX0 + half > 1.5) {
    const lampX = winX0 - 0.62
    const lampZ = zb + 0.4
    const lampParts: GeoPart[] = [
      { geo: new CylinderGeometry(0.095, 0.11, 0.025, 12), color: ROOM_COLORS.ink, x: lampX, y: 0.0125, z: lampZ },
      { geo: new CylinderGeometry(0.011, 0.011, 1.32, 8), color: ROOM_COLORS.ink, x: lampX, y: 0.69, z: lampZ },
      { geo: new CylinderGeometry(0.13, 0.185, 0.22, 14), color: ROOM_COLORS.lampShade, x: lampX, y: 1.42, z: lampZ }
    ]
    group.add(meshOf(lampParts, 'prop-lamp'))
    const glow = new Mesh(flatDisc(0.12, 14), new MeshStandardMaterial({ color: ROOM_COLORS.lampGlow, emissive: ROOM_COLORS.lampGlow, emissiveIntensity: 0.85, roughness: 0.5 }))
    glow.position.set(lampX, 1.31, lampZ)
    glow.rotation.x = Math.PI
    glow.castShadow = false
    glow.name = 'lamp-glow'
    group.add(glow)
  }

  // —— 左墙搁板（迷你书 + 小盆）——
  {
    const shZ = zb + leftLen * 0.45
    const shX = -half + 0.11
    const shelfParts: GeoPart[] = [
      { geo: roundedBox(0.2, 0.03, 0.66, 0.012), color: ROOM_COLORS.shelfWood, x: shX, y: 1.32, z: shZ }
    ]
    for (let i = 0; i < 3; i++) {
      shelfParts.push({
        geo: box(0.05, 0.14 + rng() * 0.03, 0.036),
        color: BOOK_COLORS[(i + 2) % BOOK_COLORS.length],
        x: shX,
        y: 1.335 + 0.075,
        z: shZ - 0.18 + i * 0.05,
        rz: i === 2 ? 0.08 : 0
      })
    }
    shelfParts.push({ geo: new CylinderGeometry(0.03, 0.024, 0.04, 8), color: ROOM_COLORS.kettle, x: shX, y: 1.355, z: shZ + 0.2 })
    shelfParts.push({ geo: new SphereGeometry(0.028, 8, 6), color: LEAF_COLORS[0], x: shX, y: 1.39, z: shZ + 0.2, sy: 0.8 })
    group.add(meshOf(shelfParts, 'prop-shelf'))
  }

  // —— 挂画两幅（后墙左段 + 左墙内面）——
  {
    const artParts: GeoPart[] = []
    if (winX0 + half >= 0.62) {
      const ax = (-half + winX0) / 2
      artParts.push(
        { geo: roundedBox(0.36, 0.46, 0.03, 0.014), color: ROOM_COLORS.frame, x: ax, y: 1.62, z: zb + 0.03 },
        { geo: box(0.28, 0.38, 0.012), color: ROOM_COLORS.pot, x: ax, y: 1.62, z: zb + 0.038 },
        { geo: new SphereGeometry(0.09, 10, 8), color: ROOM_COLORS.plate, x: ax + 0.02, y: 1.7, z: zb + 0.052, sy: 0.55 },
        { geo: capsule(0.02, 0.11, 'x'), color: ROOM_COLORS.mugA, x: ax - 0.06, y: 1.55, z: zb + 0.052, rz: 0.6 }
      )
    }
    const wx = -half + 0.035
    const wz = zb + leftLen * 0.72
    artParts.push(
      { geo: roundedBox(0.03, 0.4, 0.3, 0.012), color: ROOM_COLORS.frame, x: wx, y: 1.72, z: wz },
      { geo: box(0.012, 0.32, 0.23), color: ROOM_COLORS.pot, x: wx + 0.008, y: 1.72, z: wz },
      { geo: new SphereGeometry(0.055, 10, 8), color: ROOM_COLORS.beanbag, x: wx + 0.02, y: 1.78, z: wz, sy: 0.55, sz: 0.8 }
    )
    group.add(meshOf(artParts, 'prop-art', false, true))
  }

  // —— 豆袋沙发（左缘叙事件）+ 小踏凳（右缘）——
  {
    const bx = -half + 0.48
    const bz = zb + leftLen + 0.42
    const bagParts: GeoPart[] = [
      { geo: new SphereGeometry(0.27, 14, 10), color: ROOM_COLORS.beanbag, x: bx, y: 0.148, z: bz, sy: 0.55 },
      { geo: box(0.12, 0.02, 0.16), color: BOOK_COLORS[1], x: bx + 0.03, y: 0.3, z: bz, rz: 0.3 }
    ]
    group.add(meshOf(bagParts, 'prop-beanbag'))
  }
  {
    const stoolX = rightW < 2.3 ? rightCx - 0.62 : rightCx + Math.min(0.6, rightW * 0.25)
    const stoolZ = rightW < 2.3 ? zb + 0.55 : zb + 0.5
    const stoolParts: GeoPart[] = [
      { geo: roundedBox(0.32, 0.12, 0.24, 0.02), color: ROOM_COLORS.mugA, x: stoolX, y: 0.06, z: stoolZ },
      { geo: roundedBox(0.26, 0.1, 0.18, 0.02), color: ROOM_COLORS.mugA, x: stoolX + 0.03, y: 0.17, z: stoolZ, rz: 0.04 }
    ]
    group.add(meshOf(stoolParts, 'prop-stool'))
  }

  // —— 窗台小仙人掌 ——
  {
    const cacX = winCx + winW * 0.28
    const cacY = 0.15
    const cacParts: GeoPart[] = [
      { geo: new CylinderGeometry(0.032, 0.026, 0.05, 10), color: ROOM_COLORS.kettle, x: cacX, y: cacY + 0.025, z: zb + 0.015 },
      { geo: capsule(0.026, 0.07), color: LEAF_COLORS[0], x: cacX, y: cacY + 0.09, z: zb + 0.015 },
      { geo: capsule(0.011, 0.03), color: LEAF_COLORS[0], x: cacX + 0.03, y: cacY + 0.1, z: zb + 0.015, rz: 0.9 }
    ]
    group.add(meshOf(cacParts, 'prop-cactus', false, true))
  }

  // —— 挂旗串（左上斜跨，避开时钟；两端有固定圆钉）——
  {
    const gx0 = -half + 0.05
    const gy0 = 2.94
    const gx1 = Math.min(half - 0.25, winX1 + Math.max(0.7, rightW * 0.45), stacked ? clockCx - 0.34 : half - 0.25)
    const gy1 = 2.88
    const sag = 0.2
    const segs = clamp(Math.round((gx1 - gx0) / 0.34), 5, 12)
    const pt = (u: number): [number, number] => [gx0 + (gx1 - gx0) * u, gy0 + (gy1 - gy0) * u - sag * 4 * u * (1 - u)]
    const garlandParts: GeoPart[] = []
    const tri = (): ExtrudeGeometry =>
      new ExtrudeGeometry(
        (() => {
          const s = new Shape()
          s.moveTo(-0.05, 0)
          s.lineTo(0.05, 0)
          s.lineTo(0, -0.125)
          s.closePath()
          return s
        })(),
        { depth: 0.012, bevelEnabled: true, bevelThickness: 0.003, bevelSize: 0.003, bevelSegments: 1 }
      )
    for (let i = 0; i < segs; i++) {
      const [x0, y0] = pt(i / segs)
      const [x1, y1] = pt((i + 1) / segs)
      const mx = (x0 + x1) / 2
      const my = (y0 + y1) / 2
      garlandParts.push({ geo: box(Math.hypot(x1 - x0, y1 - y0) + 0.006, 0.011, 0.011), color: ROOM_COLORS.ink, x: mx, y: my, z: zb + 0.02, rz: Math.atan2(y1 - y0, x1 - x0) })
      if (i > 0) {
        const [px, py] = pt(i / segs)
        garlandParts.push({ geo: tri(), color: PENNANTS[i % PENNANTS.length], x: px, y: py - 0.004, z: zb + 0.026 })
      }
    }
    garlandParts.push(
      { geo: new SphereGeometry(0.022, 8, 6), color: ROOM_COLORS.ink, x: gx0, y: gy0, z: zb + 0.02 },
      { geo: new SphereGeometry(0.022, 8, 6), color: ROOM_COLORS.ink, x: gx1, y: gy1, z: zb + 0.02 }
    )
    group.add(meshOf(garlandParts, 'prop-garland', false, false))
  }

  // —— 接触阴影（贴地暗盘合批，半径按足迹缩放）——
  {
    const shParts: GeoPart[] = [
      { geo: flatDisc(1, 20), color: ROOM_COLORS.shadow, x: credX, y: 0.0045, z: credZ, sx: credLen / 2 + 0.08, sz: 0.3 },
      { geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: bsX, y: 0.0045, z: bsZ, sx: bsW / 2 + 0.05, sz: 0.22 },
      { geo: flatDisc(1, 16), color: ROOM_COLORS.shadow, x: -half + 0.42, y: 0.0045, z: zb + 0.42, sx: 0.21, sz: 0.21 },
      { geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: half - 0.33, y: 0.0045, z: zb + 0.5, sx: 0.14, sz: 0.14 },
      { geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: -half + 0.48, y: 0.0045, z: zb + leftLen + 0.42, sx: 0.32, sz: 0.3 }
    ]
    if (winX0 + half > 1.5) {
      shParts.push({ geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: winX0 - 0.62, y: 0.0045, z: zb + 0.4, sx: 0.12, sz: 0.12 })
    }
    if (rightW < 2.3) {
      shParts.push({ geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: rightCx - 0.62, y: 0.0045, z: zb + 0.55, sx: 0.2, sz: 0.16 })
    } else {
      shParts.push({ geo: flatDisc(1, 14), color: ROOM_COLORS.shadow, x: rightCx + Math.min(0.6, rightW * 0.25), y: 0.0045, z: zb + 0.5, sx: 0.2, sz: 0.16 })
    }
    const shMesh = new Mesh(mergeParts(shParts), matShadow)
    shMesh.name = 'room-shadows'
    shMesh.castShadow = false
    shMesh.receiveShadow = false
    shMesh.renderOrder = 1
    group.add(shMesh)
  }

  // —— 动画：仅改变换 ——
  const steamPhase = [0.12, 0.42, 0.72]
  const tick = (time: number, sway: number): void => {
    for (let i = 0; i < foliage.length; i++) {
      const f = foliage[i]
      f.rotation.z = Math.sin(time * 1.05 + i * 1.9) * 0.022 * sway
      f.rotation.x = Math.cos(time * 0.83 + i * 1.1) * 0.015 * sway
    }
    for (let i = 0; i < steamPuffs.length; i++) {
      const u = (time * 0.21 + steamPhase[i]) % 1
      const puff = steamPuffs[i]
      puff.position.set(steamX + Math.sin(time * 1.7 + i * 2.1) * 0.012, steamY + u * 0.3, steamZ)
      const s = (0.55 + u * 0.9) * (1 - u * 0.35)
      puff.scale.setScalar(s)
    }
    minute.rotation.z = -time * ((Math.PI * 2) / 60)
    hour.rotation.z = -time * ((Math.PI * 2) / 720)
    blades.rotation.z = time * (2.4 + sway * 1.6)
  }

  return { group, tick }
}
