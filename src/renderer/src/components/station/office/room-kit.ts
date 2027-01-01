// 房间建模工具：圆润倒角盒、顶点色合批（静态部件单次绘制）与确定性随机，零运行时第三方依赖。

import {
  BoxGeometry,
  BufferAttribute,
  BufferGeometry,
  CapsuleGeometry,
  CircleGeometry,
  Color,
  Euler,
  ExtrudeGeometry,
  Matrix4,
  Quaternion,
  Shape,
  Vector3
} from 'three'

/** 确定性 PRNG（mulberry32）：同一尺寸重复构造产出一致布局，不引入运行时随机漂移 */
export function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export interface GeoPart {
  geo: BufferGeometry
  color: number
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

const _color = new Color()
const _pos = new Vector3()
const _quat = new Quaternion()
const _euler = new Euler()
const _scale = new Vector3()
const _mat4 = new Matrix4()

/** 把若干带色几何烘焙成一份顶点色几何（无 index、无 uv），输入件即用即弃 */
export function mergeParts(parts: GeoPart[]): BufferGeometry {
  const baked: { pos: Float32Array; nor: Float32Array; col: Float32Array }[] = []
  let total = 0
  for (const p of parts) {
    let g = p.geo.index ? p.geo.toNonIndexed() : p.geo
    if (g !== p.geo) p.geo.dispose()
    _mat4.compose(
      _pos.set(p.x ?? 0, p.y ?? 0, p.z ?? 0),
      _quat.setFromEuler(_euler.set(p.rx ?? 0, p.ry ?? 0, p.rz ?? 0)),
      _scale.set(p.sx ?? 1, p.sy ?? 1, p.sz ?? 1)
    )
    g.applyMatrix4(_mat4)
    _color.setHex(p.color)
    const src = g.getAttribute('position').array as ArrayLike<number>
    const nor = g.getAttribute('normal').array as ArrayLike<number>
    const n = src.length
    const col = new Float32Array(n)
    for (let i = 0; i < n; i += 3) {
      col[i] = _color.r
      col[i + 1] = _color.g
      col[i + 2] = _color.b
    }
    baked.push({ pos: new Float32Array(src), nor: new Float32Array(nor), col })
    total += n / 3
    g.dispose()
  }
  const out = new BufferGeometry()
  const pos = new Float32Array(total * 3)
  const nor = new Float32Array(total * 3)
  const col = new Float32Array(total * 3)
  let off = 0
  for (const b of baked) {
    pos.set(b.pos, off)
    nor.set(b.nor, off)
    col.set(b.col, off)
    off += b.pos.length
  }
  out.setAttribute('position', new BufferAttribute(pos, 3))
  out.setAttribute('normal', new BufferAttribute(nor, 3))
  out.setAttribute('color', new BufferAttribute(col, 3))
  return out
}

/** 圆角矩形轮廓（XY 平面，中心在原点） */
function roundedRectPath(shape: Shape, w: number, h: number, r: number): void {
  const x = -w / 2
  const y = -h / 2
  shape.moveTo(x + r, y)
  shape.lineTo(x + w - r, y)
  shape.quadraticCurveTo(x + w, y, x + w, y + r)
  shape.lineTo(x + w, y + h - r)
  shape.quadraticCurveTo(x + w, y + h, x + w - r, y + h)
  shape.lineTo(x + r, y + h)
  shape.quadraticCurveTo(x, y + h, x, y + h - r)
  shape.lineTo(x, y + r)
  shape.quadraticCurveTo(x, y, x + r, y)
}

/** 软陶圆角盒（w×h×d 米，中心在原点，带细倒角边），几何用后由调用方 dispose */
export function roundedBox(w: number, h: number, d: number, r = 0.03, curveSegments = 4): BufferGeometry {
  const bevel = Math.min(0.004, r * 0.6)
  const shape = new Shape()
  roundedRectPath(shape, Math.max(0.01, w - bevel * 2), Math.max(0.01, d - bevel * 2), Math.max(0.004, r - bevel))
  const geo = new ExtrudeGeometry(shape, {
    depth: Math.max(0.002, h - bevel * 2),
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel,
    bevelSegments: 2,
    curveSegments
  })
  geo.rotateX(-Math.PI / 2) // 挤出厚度轴转到 +Y，轮廓落 XZ
  geo.translate(0, h / 2 - bevel, 0)
  geo.center()
  return geo
}

/** 胶囊条（沿 axis 轴向），用于圆棒状细节 */
export function capsule(r: number, len: number, axis: 'x' | 'y' | 'z' = 'y'): BufferGeometry {
  const geo = new CapsuleGeometry(r, len, 3, 10)
  if (axis === 'x') geo.rotateZ(Math.PI / 2)
  if (axis === 'z') geo.rotateX(Math.PI / 2)
  return geo
}

/** 普通盒（快速小件） */
export function box(w: number, h: number, d: number): BufferGeometry {
  return new BoxGeometry(w, h, d)
}

/** 水平圆片（法线朝 +Y），接触阴影/盘面用 */
export function flatDisc(r: number, segments = 18): BufferGeometry {
  const geo = new CircleGeometry(r, segments)
  geo.rotateX(-Math.PI / 2)
  return geo
}

/** 整体压暗一个色值（用于窗纹/木纹等低调细节） */
export function darken(hex: number, f: number): number {
  return new Color(hex).multiplyScalar(f).getHex()
}

/** 区间收敛 */
export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v))
}
