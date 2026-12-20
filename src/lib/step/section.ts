// A cross-section bounded by straight lines and circular arcs: its exact area,
// centroid and second moments, by Green's theorem on each boundary piece.
//
// ∫∫ f dA = ∮ F dy with ∂F/∂x = f. A line is a cubic in its parameter (Gauss
// is exact); an arc is a trigonometric polynomial, integrated by 8-point Gauss
// on pieces of at most π/8, which is exact to rounding.

import type { P2 } from "~/lib/ifc/types";

export type Piece =
  | { kind: "line"; a: P2; b: P2 }
  /** From angle a0, sweeping `sweep` radians (positive: counter-clockwise). */
  | { kind: "arc"; c: P2; r: number; a0: number; sweep: number };

export interface SectionProps {
  area: number;
  centroid: P2;
  /** About the centroid, in the axes the pieces are given in [length⁴]. */
  ixx: number;
  iyy: number;
  ixy: number;
}

const GX = [
  -0.9602898564975363, -0.7966664774136267, -0.525532409916329,
  -0.1834346424956498, 0.1834346424956498, 0.525532409916329,
  0.7966664774136267, 0.9602898564975363,
];
const GW = [
  0.1012285362903763, 0.2223810344533745, 0.3137066458778873, 0.362683783378362,
  0.362683783378362, 0.3137066458778873, 0.2223810344533745, 0.1012285362903763,
];

/** [∮x dy, ∮x²/2 dy, ∮xy dy, ∮x³/3 dy, ∮xy² dy, ∮x²y/2 dy] over one piece, about `o`. */
function pieceIntegrals(p: Piece, o: P2): number[] {
  const sums = [0, 0, 0, 0, 0, 0];
  const add = (x: number, y: number, dy: number, w: number) => {
    sums[0] += w * x * dy;
    sums[1] += (w * x * x * dy) / 2;
    sums[2] += w * x * y * dy;
    sums[3] += (w * x * x * x * dy) / 3;
    sums[4] += w * x * y * y * dy;
    sums[5] += (w * x * x * y * dy) / 2;
  };
  if (p.kind === "line") {
    const dx = p.b[0] - p.a[0];
    const dy = p.b[1] - p.a[1];
    for (let k = 0; k < 8; k++) {
      const s = (GX[k]! + 1) / 2;
      add(p.a[0] - o[0] + s * dx, p.a[1] - o[1] + s * dy, dy, GW[k]! / 2);
    }
    return sums;
  }
  const pieces = Math.max(1, Math.ceil(Math.abs(p.sweep) / (Math.PI / 8)));
  const step = p.sweep / pieces;
  for (let j = 0; j < pieces; j++) {
    const t0 = p.a0 + j * step;
    for (let k = 0; k < 8; k++) {
      const t = t0 + ((GX[k]! + 1) / 2) * step;
      const x = p.c[0] - o[0] + p.r * Math.cos(t);
      const y = p.c[1] - o[1] + p.r * Math.sin(t);
      add(x, y, p.r * Math.cos(t) * step, GW[k]! / 2);
    }
  }
  return sums;
}

export const pieceStart = (p: Piece): P2 =>
  p.kind === "line"
    ? p.a
    : [p.c[0] + p.r * Math.cos(p.a0), p.c[1] + p.r * Math.sin(p.a0)];
export const pieceEnd = (p: Piece): P2 =>
  p.kind === "line"
    ? p.b
    : [
        p.c[0] + p.r * Math.cos(p.a0 + p.sweep),
        p.c[1] + p.r * Math.sin(p.a0 + p.sweep),
      ];

/** Signed area of one closed loop: positive when counter-clockwise. */
export function loopArea(loop: Piece[]): number {
  const o = pieceStart(loop[0]!);
  return loop.reduce((s, p) => s + pieceIntegrals(p, o)[0]!, 0);
}

/**
 * Outer loop first, then holes, whatever their winding: each loop counts with
 * the sign it needs, as `profileGeometry` does for polygons.
 */
export function sectionProps(loops: Piece[][]): SectionProps {
  const o = pieceStart(loops[0]![0]!);
  const total = [0, 0, 0, 0, 0, 0];
  loops.forEach((loop, index) => {
    const s = [0, 0, 0, 0, 0, 0];
    for (const p of loop) pieceIntegrals(p, o).forEach((v, k) => (s[k] += v));
    const sign = (index === 0 ? 1 : -1) * Math.sign(s[0]!);
    s.forEach((v, k) => (total[k] += sign * v));
  });
  const [area, sx, sy, sxx, syy, sxy] = total as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const cx = sx / area;
  const cy = sy / area;
  return {
    area,
    centroid: [o[0] + cx, o[1] + cy],
    ixx: syy - area * cy * cy,
    iyy: sxx - area * cx * cx,
    ixy: sxy - area * cx * cy,
  };
}

/** The loop as points, arcs in steps of at most `step` radians; no closing repeat. */
export function polyline(loop: Piece[], step = Math.PI / 180): P2[] {
  const out: P2[] = [];
  for (const p of loop) {
    if (p.kind === "line") {
      out.push(p.a);
      continue;
    }
    const n = Math.max(1, Math.ceil(Math.abs(p.sweep) / step));
    for (let k = 0; k < n; k++) {
      const t = p.a0 + (p.sweep * k) / n;
      out.push([p.c[0] + p.r * Math.cos(t), p.c[1] + p.r * Math.sin(t)]);
    }
  }
  return out;
}

/** Turn and move pieces into other plane axes: x' = (p − o)·ex, y' = (p − o)·ey. */
export function reframe(p: Piece, o: P2, ex: P2, ey: P2): Piece {
  const map = (q: P2): P2 => [
    (q[0] - o[0]) * ex[0] + (q[1] - o[1]) * ex[1],
    (q[0] - o[0]) * ey[0] + (q[1] - o[1]) * ey[1],
  ];
  if (p.kind === "line") return { kind: "line", a: map(p.a), b: map(p.b) };
  // A mirror (ex × ey < 0) turns the sweep round.
  const hand = Math.sign(ex[0] * ey[1] - ex[1] * ey[0]);
  const start = map(pieceStart(p));
  const c = map(p.c);
  return {
    kind: "arc",
    c,
    r: p.r,
    a0: Math.atan2(start[1] - c[1], start[0] - c[0]),
    sweep: hand * p.sweep,
  };
}
