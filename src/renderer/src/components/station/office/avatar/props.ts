import { CircleGeometry, Color, LatheGeometry, TorusGeometry, Vector2, type BufferGeometry } from 'three'
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js'
import { weld, type Piece } from './parts'

type Point = readonly [number, number, number]

/** Welds throwaway primitives into one vertex-coloured mesh that shares the avatar material. */
function assemble(build: (add: (geometry: BufferGeometry, color: number) => void) => void) {
  const pieces: Piece[] = []
  build((geometry, color) => pieces.push({ geometry, tint: new Color(color) }))
  const out = weld(pieces)
  pieces.forEach(piece => piece.geometry.dispose())
  return out
}

/** Review board, also handed over as the finished document. The paper faces local -Z. */
export function clipboardGeometry() {
  return assemble(add => {
    const box = (color: number, at: Point, size: Point, radius: number) =>
      add(new RoundedBoxGeometry(...size, 2, radius).translate(...at), color)
    const ink = 0x627d8b
    box(0xc88654, [0, 0, 0], [0.343, 0.36, 0.037], 0.017)
    box(0xfff1d3, [0, -0.01, -0.021], [0.291, 0.29, 0.012], 0.005)
    box(0xf1ba6a, [0, 0.147, -0.032], [0.094, 0.047, 0.035], 0.012)
    for (let i = 0; i < 4; i++) {
      const y = 0.076 - i * 0.051
      box(i ? ink : 0x438574, [-0.106, y, -0.029], [0.024, 0.022, 0.006], 0.003)
      box(ink, [i % 2 ? -0.01 : 0.013, y, -0.029], [i % 2 ? 0.131 : 0.179, 0.012, 0.005], 0.002)
    }
  })
}

/** Coffee mug standing on its local origin, +Y up, handle towards -Z. */
export function mugGeometry() {
  return assemble(add => {
    const wall = ([[0, 0], [0.042, 0], [0.052, 0.009], [0.056, 0.116], [0.052, 0.121], [0.047, 0.116], [0.046, 0.1]] as const)
      .map(([x, y]) => new Vector2(x, y))
    add(new LatheGeometry(wall, 20), 0xfff1d8)
    add(new CircleGeometry(0.047, 20).rotateX(-Math.PI / 2).translate(0, 0.102, 0), 0x6f4430)
    add(new LatheGeometry([new Vector2(0.0525, 0.034), new Vector2(0.0552, 0.039), new Vector2(0.0562, 0.066),
      new Vector2(0.054, 0.071)], 20), 0xe58a55)
    add(new TorusGeometry(0.031, 0.009, 7, 14, Math.PI).rotateZ(-Math.PI / 2).translate(0.05, 0.061, 0).rotateY(Math.PI / 2), 0xfff1d8)
  })
}
