// Flat polygons, read as the engine reads those of a surface load
// (`surface_loads.rs`): the same planes, tolerances and convexity.

import {
  cross,
  dot,
  lengthOf,
  lerp,
  scale,
  sub,
  unitOf,
  type Vec3,
} from "~/lib/geometry";

export type Point = [number, number];

export interface Plane {
  origin: Vec3;
  normal: Vec3;
  u: Vec3;
  v: Vec3;
}

/** The cosine of 5.85°: two directions closer than that are one to the engine. */
export const PARALLEL = 0.9948;
/** How far off its plane or edge a member is still under a load, in metres. */
const REACH = 3e-3;
const REACH_OF_SIZE = 0.01;

export const cross2 = (a: Point, b: Point) => a[0] * b[1] - a[1] * b[0];
export const dot2 = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1];
export const minus = (a: Point, b: Point): Point => [a[0] - b[0], a[1] - b[1]];
export const between = (a: Point, b: Point, t: number): Point => [
  a[0] + (b[0] - a[0]) * t,
  a[1] + (b[1] - a[1]) * t,
];

export const meanOf = (points: Vec3[]): Vec3 =>
  scale(
    points.reduce(
      (sum, p) => ({ X: sum.X + p.X, Y: sum.Y + p.Y, Z: sum.Z + p.Z }),
      { X: 0, Y: 0, Z: 0 },
    ),
    1 / points.length,
  );

/** The plane that fits a ring of corners best, or null where they lie on a line. */
export function planeOf(corners: Vec3[]): Plane | null {
  if (corners.length < 3) return null;
  const origin = meanOf(corners);
  const arms = corners.map((c) => sub(c, origin));
  const twiceArea = arms.reduce(
    (sum, arm, i) => {
      const part = cross(arm, arms[(i + 1) % arms.length]!);
      return { X: sum.X + part.X, Y: sum.Y + part.Y, Z: sum.Z + part.Z };
    },
    { X: 0, Y: 0, Z: 0 },
  );
  const size = Math.max(...arms.map(lengthOf));
  if (!(lengthOf(twiceArea) > 1e-9 * size * size)) return null;
  const normal = unitOf(twiceArea)!;
  const edge = sub(corners[1]!, corners[0]!);
  const longest = arms.reduce((a, b) => (lengthOf(b) > lengthOf(a) ? b : a));
  const inPlane = (v: Vec3) => unitOf(sub(v, scale(normal, dot(v, normal))));
  const u = inPlane(lengthOf(edge) > 1e-6 * size ? edge : longest)!;
  return { origin, normal, u, v: cross(normal, u) };
}

export const heightOver = ({ origin, normal }: Plane, p: Vec3): number =>
  dot(sub(p, origin), normal);

export const flatten = ({ origin, u, v }: Plane, p: Vec3): Point => {
  const arm = sub(p, origin);
  return [dot(arm, u), dot(arm, v)];
};

/** Positive where the corners go round from u to v. */
export const signedArea = (ring: Point[]): number =>
  ring.reduce((sum, p, i) => sum + cross2(p, ring[(i + 1) % ring.length]!), 0) /
  2;

/** The engine's tolerance [model lengths] for a load on `area`. */
export const reachOf = (area: number, metres: number): number =>
  Math.min(REACH / metres, REACH_OF_SIZE * Math.sqrt(area));

export function isConvex(ring: Point[], metres: number): boolean {
  let turn = 0;
  for (let i = 0; i < ring.length; i++) {
    const [a, b, c] = [0, 1, 2].map((k) => ring[(i + k) % ring.length]!);
    const bend = cross2(minus(b!, a!), minus(c!, b!));
    if (Math.abs(bend) * metres ** 2 <= 1e-12) continue;
    if (turn * bend < 0) return false;
    turn = Math.sign(bend);
  }
  return turn !== 0;
}

/** The corners of the smallest convex outline, less those within `tol` of a side. */
export function hullOf(points: Point[], tol: number): number[] {
  const order = points
    .map((_, i) => i)
    .sort(
      (a, b) => points[a]![0] - points[b]![0] || points[a]![1] - points[b]![1],
    );
  const half = (ids: number[]) => {
    const chain: number[] = [];
    for (const i of ids) {
      while (chain.length > 1) {
        const [a, b] = chain.slice(-2).map((k) => points[k]!);
        if (cross2(minus(b!, a!), minus(points[i]!, b!)) > 0) break;
        chain.pop();
      }
      chain.push(i);
    }
    return chain.slice(0, -1);
  };
  const ring = [...half(order), ...half(order.reverse())];
  const offItsSide = (k: number) => {
    const [a, p, b] = [-1, 0, 1].map(
      (step) => points[ring[(k + step + ring.length) % ring.length]!]!,
    );
    const side = minus(b!, a!);
    return Math.abs(cross2(side, minus(p!, a!))) / Math.hypot(...side);
  };
  while (ring.length > 3) {
    const off = ring.map((_, k) => offItsSide(k));
    const flattest = off.indexOf(Math.min(...off));
    if (off[flattest]! > tol) break;
    ring.splice(flattest, 1);
  }
  return ring;
}

export const isInside = (p: Point, ring: Point[], tol = 0): boolean => {
  const way = Math.sign(signedArea(ring));
  return ring.every((a, i) => {
    const side = minus(ring[(i + 1) % ring.length]!, a);
    return way * cross2(side, minus(p, a)) >= -tol * Math.hypot(...side);
  });
};

/** What a cut leaves of a ring: the part where `inside` is not negative. */
const cutOff = <T>(
  ring: T[],
  inside: (p: T) => number,
  between: (a: T, b: T, t: number) => T,
): T[] =>
  ring.flatMap((p, k) => {
    const next = ring[(k + 1) % ring.length]!;
    const [from, to] = [inside(p), inside(next)];
    const cut = from * to < 0 ? [between(p, next, from / (from - to))] : [];
    return from >= 0 ? [p, ...cut] : cut;
  });

/** The area of `ring`, of any shape, inside a convex one. */
export function overlapOf(ring: Point[], convex: Point[]): number {
  const way = Math.sign(signedArea(convex));
  const left = convex.reduce((rest, a, i) => {
    const side = minus(convex[(i + 1) % convex.length]!, a);
    return cutOff(rest, (p) => way * cross2(side, minus(p, a)), between);
  }, ring);
  return Math.abs(signedArea(left));
}

/** The part of a flat outline within `tol` of a plane, laid down in it. */
export const nearPlane = (plane: Plane, outline: Vec3[], tol: number) =>
  [1, -1]
    .reduce(
      (rest, way) =>
        cutOff(rest, (p) => tol - way * heightOver(plane, p), lerp),
      outline,
    )
    .map((p) => flatten(plane, p));
