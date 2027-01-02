// What the numbered faces of a solid body are: flat, round or bent, where and how large. The
// same as FERS_core's `SolidBody.faces`.

import type { P2, V3 } from "~/lib/ifc/types";
import { add, cross, dot, norm, scale, sub } from "~/lib/step/vector";

export interface SolidFace {
  face: number;
  kind: "flat" | "round" | "bent";
  area: number;
  /** The middle of its area; of a round one the middle of its axis. */
  centre: V3;
  /** Of a flat face, out of the body. */
  normal?: V3;
  radius?: number;
  axis?: V3;
  /** The wall of a hole, or at least half of it. */
  hole?: boolean;
}

export interface NumberedSurface {
  points: number[][];
  triangles: number[][];
  triangle_faces: number[];
}

// A flat face turns by less than half a degree, the wall of a hole stands square to its axis
// within as much, and it lies this near to a circle, over its radius.
const FLAT = Math.cos((0.5 * Math.PI) / 180);
const ROUND = 0.01;
// Many a STEP file has a hole as two halves; a wall that goes less far round is a rounded inner
// corner.
const HALF = (175 * Math.PI) / 180;

interface Piece {
  corners: [V3, V3, V3];
  /** Twice its area, along its normal. */
  across: V3;
  area: number;
  middle: V3;
}

export function facesOf({
  points,
  triangles,
  triangle_faces,
}: NumberedSurface): SolidFace[] {
  const pieces = new Map<number, Piece[]>();
  triangles.forEach((triangle, i) => {
    const [a, b, c] = triangle.map((p) => points[p] as V3) as [V3, V3, V3];
    const across = cross(sub(b, a), sub(c, a));
    const piece: Piece = {
      corners: [a, b, c],
      across,
      area: norm(across) / 2,
      middle: scale(add(add(a, b), c), 1 / 3),
    };
    const face = triangle_faces[i]!;
    const own = pieces.get(face);
    if (own) own.push(piece);
    else pieces.set(face, [piece]);
  });
  return [...pieces]
    .sort(([a], [b]) => a - b)
    .map(([face, own]) => faceOf(face, own));
}

function faceOf(face: number, own: Piece[]): SolidFace {
  const area = own.reduce((sum, piece) => sum + piece.area, 0);
  const centre = scale(
    own.reduce((sum, piece) => add(sum, scale(piece.middle, piece.area)), [
      0, 0, 0,
    ] as V3),
    1 / area,
  );
  const mean = own.reduce((sum, piece) => add(sum, piece.across), [
    0, 0, 0,
  ] as V3);
  const long = norm(mean);
  const normals = own.map((piece) =>
    scale(piece.across, 1 / Math.max(2 * piece.area, 1e-300)),
  );
  if (long > 0 && normals.every((n) => dot(n, mean) / long > FLAT))
    return { face, kind: "flat", area, centre, normal: scale(mean, 1 / long) };
  return { face, area, centre, ...bent(own, normals, centre) };
}

/** A round wall has an axis that all its normals are square to, and lies on a circle about it. */
function bent(
  own: Piece[],
  normals: V3[],
  centre: V3,
): Pick<SolidFace, "kind"> & Partial<SolidFace> {
  const [along, u, v] = leastFirst(
    [0, 1, 2].map((i) =>
      [0, 1, 2].map((j) =>
        normals.reduce((sum, n, k) => sum + n[i]! * n[j]! * own[k]!.area, 0),
      ),
    ),
  );
  if (normals.some((n) => Math.abs(dot(n, along)) >= 1.01 - FLAT))
    return { kind: "bent" };
  const corners = own.flatMap((piece) => piece.corners);
  const seen = corners.map((p): P2 => [dot(p, u), dot(p, v)]);
  const found = circleThrough(seen);
  if (!found) return { kind: "bent" };
  const { at, radius } = found;
  const middle = add(
    add(scale(u, at[0]), scale(v, at[1])),
    scale(along, dot(centre, along)),
  );
  const outwards = own.reduce(
    (sum, piece, i) =>
      sum + dot(normals[i]!, sub(piece.middle, middle)) * piece.area,
    0,
  );
  const most = along.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
  return {
    kind: "round",
    centre: middle,
    radius,
    axis: scale(along, Math.sign(most)),
    hole: outwards < 0 && turnAround(at, seen) > HALF,
  };
}

/** Radians that a wall through these points goes around: all but the largest gap between them. */
function turnAround(at: P2, points: P2[]): number {
  const around = points
    .map((p) => Math.atan2(p[1] - at[1], p[0] - at[0]))
    .sort((a, b) => a - b);
  const gaps = around.map(
    (a, i) => (around[i + 1] ?? around[0]! + 2 * Math.PI) - a,
  );
  return 2 * Math.PI - gaps.reduce((most, gap) => Math.max(most, gap));
}

/** By least squares; none where a point lies farther than `ROUND` from it. */
function circleThrough(points: P2[]): { at: P2; radius: number } | undefined {
  // About their mean, or far from the origin the squares lose their last digits.
  const mean: P2 = [0, 1].map(
    (k) => points.reduce((sum, p) => sum + p[k]!, 0) / points.length,
  ) as P2;
  let [xx, xy, yy, xr, yr, rr] = [0, 0, 0, 0, 0, 0];
  for (const p of points) {
    const [x, y] = [p[0] - mean[0], p[1] - mean[1]];
    const r = x * x + y * y;
    xx += x * x;
    xy += x * y;
    yy += y * y;
    xr += x * r;
    yr += y * r;
    rr += r;
  }
  const det = xx * yy - xy * xy;
  if (!(det > 0)) return undefined;
  const a = (xr * yy - yr * xy) / (2 * det);
  const b = (yr * xx - xr * xy) / (2 * det);
  const radius = Math.sqrt(rr / points.length + a * a + b * b);
  const at: P2 = [mean[0] + a, mean[1] + b];
  const off = (p: P2) =>
    Math.abs(Math.hypot(p[0] - at[0], p[1] - at[1]) - radius);
  return radius > 0 && points.every((p) => off(p) < ROUND * radius)
    ? { at, radius }
    : undefined;
}

/** The three axes of a symmetric matrix, the one with the least value first (Jacobi). */
function leastFirst(given: number[][]): [V3, V3, V3] {
  const m = given.map((row) => [...row]);
  const turned = [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1],
  ];
  for (let round = 0; round < 30; round++) {
    for (const [p, q] of [
      [0, 1],
      [0, 2],
      [1, 2],
    ] as const) {
      if (m[p]![q] === 0) continue;
      const angle = 0.5 * Math.atan2(2 * m[p]![q]!, m[q]![q]! - m[p]![p]!);
      const [c, s] = [Math.cos(angle), Math.sin(angle)];
      for (const row of [...m, ...turned]) {
        const [a, b] = [row[p]!, row[q]!];
        row[p] = c * a - s * b;
        row[q] = s * a + c * b;
      }
      for (let k = 0; k < 3; k++) {
        const [a, b] = [m[p]![k]!, m[q]![k]!];
        m[p]![k] = c * a - s * b;
        m[q]![k] = s * a + c * b;
      }
    }
  }
  const order = [0, 1, 2].sort((a, b) => m[a]![a]! - m[b]![b]!);
  return order.map((k) => turned.map((row) => row[k]!) as V3) as [V3, V3, V3];
}

/** What the surface encloses. */
export function volumeOf({
  points,
  triangles,
}: Omit<NumberedSurface, "triangle_faces">): number {
  if (!triangles.length) return 0;
  const from = points[triangles[0]![0]!] as V3;
  return triangles.reduce((sum, triangle) => {
    const [a, b, c] = triangle.map((p) => sub(points[p] as V3, from)) as [
      V3,
      V3,
      V3,
    ];
    return sum + dot(a, cross(b, c)) / 6;
  }, 0);
}
