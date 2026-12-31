/**
 * Small 3D geometry helpers for model repairs (merge / intersect / split).
 * Pure functions operating on plain {X,Y,Z} points (model units).
 */
export interface Vec3 {
  X: number;
  Y: number;
  Z: number;
}

export const unit = (axis: keyof Vec3): Vec3 => ({
  X: 0,
  Y: 0,
  Z: 0,
  [axis]: 1,
});

export function sub(a: Vec3, b: Vec3): Vec3 {
  return { X: a.X - b.X, Y: a.Y - b.Y, Z: a.Z - b.Z };
}

export function add(a: Vec3, b: Vec3): Vec3 {
  return { X: a.X + b.X, Y: a.Y + b.Y, Z: a.Z + b.Z };
}

export function cross(a: Vec3, b: Vec3): Vec3 {
  return {
    X: a.Y * b.Z - a.Z * b.Y,
    Y: a.Z * b.X - a.X * b.Z,
    Z: a.X * b.Y - a.Y * b.X,
  };
}

export function dot(a: Vec3, b: Vec3): number {
  return a.X * b.X + a.Y * b.Y + a.Z * b.Z;
}

export function scale(a: Vec3, by: number): Vec3 {
  return { X: a.X * by, Y: a.Y * by, Z: a.Z * by };
}

export function lengthOf(a: Vec3): number {
  return Math.sqrt(dot(a, a));
}

/** Null for a vector without a length. */
export function unitOf(a: Vec3): Vec3 | null {
  const length = lengthOf(a);
  return length > 1e-12 ? scale(a, 1 / length) : null;
}

export function distance(a: Vec3, b: Vec3): number {
  return lengthOf(sub(a, b));
}

export function coincident(a: Vec3, b: Vec3, tol: number): boolean {
  return distance(a, b) <= tol;
}

/** Point at parameter t (0..1) along segment a→b. */
export function lerp(a: Vec3, b: Vec3, t: number): Vec3 {
  return {
    X: a.X + (b.X - a.X) * t,
    Y: a.Y + (b.Y - a.Y) * t,
    Z: a.Z + (b.Z - a.Z) * t,
  };
}

/** Parameter (0..1) of the projection of p onto segment a→b, or null if p is
 *  not within `tol` of the segment (excluding tiny stubs at the very ends). */
export function pointOnSegment(
  p: Vec3,
  a: Vec3,
  b: Vec3,
  tol: number,
): number | null {
  const ab = sub(b, a);
  const len2 = dot(ab, ab);
  if (len2 < 1e-12) return null; // degenerate segment
  const t = dot(sub(p, a), ab) / len2;
  if (t <= 1e-9 || t >= 1 - 1e-9) return null; // at/beyond an endpoint
  const proj = lerp(a, b, t);
  return distance(proj, p) <= tol ? t : null;
}

export function collinear(a: Vec3, b: Vec3, c: Vec3, tol: number): boolean {
  // Area of the triangle a,b,c via cross-product magnitude → perpendicular dist.
  const ab = sub(b, a);
  const ac = sub(c, a);
  const cx = ab.Y * ac.Z - ab.Z * ac.Y;
  const cy = ab.Z * ac.X - ab.X * ac.Z;
  const cz = ab.X * ac.Y - ab.Y * ac.X;
  const area2 = Math.sqrt(cx * cx + cy * cy + cz * cz);
  const base = lengthOf(ab);
  if (base < 1e-12) return true;
  return area2 / base <= tol;
}

/** Members by their two node ids. */
type Ends = (readonly [number, number])[];
type NodeAt = (id: number) => Vec3 | null;

/** The nodes where one of the members ends and no other: two for one beam. */
export function looseEnds(members: Ends): number[] {
  const degree = new Map<number, number>();
  for (const id of members.flat()) degree.set(id, (degree.get(id) ?? 0) + 1);
  return [...degree.keys()]
    .filter((id) => degree.get(id) === 1)
    .sort((x, y) => x - y);
}

const pointsOf = (members: Ends, at: NodeAt): Vec3[] =>
  [...new Set(members.flat())]
    .sort((x, y) => x - y)
    .map(at)
    .filter((p): p is Vec3 => p != null);

/**
 * The engine's chord of a set of members: from one loose end to the other, or
 * between the nodes furthest apart without two loose ends.
 */
export function chordOf(
  members: Ends,
  at: NodeAt,
): readonly [Vec3, Vec3] | null {
  const points = pointsOf(members, at);
  if (points.length < 2) return null;
  const ends = looseEnds(members);
  const loose = ends.length === 2 ? ends.map(at) : [];
  // On a line the node furthest from any other is an end of it.
  const furthestFrom = (from: Vec3) =>
    points.reduce(
      (far, p) => (distance(from, p) > distance(from, far) ? p : far),
      from,
    );
  const a = loose[0] ?? furthestFrom(points[0]!);
  return [a, loose[1] ?? furthestFrom(a)];
}

/**
 * Whether members lie on one straight line, as the pieces of one physical beam
 * do: no node more than 2 % of the chord off it, so rounded or imported
 * coordinates pass, and not all of them across it, as a row of short posts. The
 * engine asks the same of a member set, and that its members follow one another
 * there (`lines_of_set` in member_line.rs).
 */
export function onOneLine(members: Ends, at: NodeAt): boolean {
  const points = pointsOf(members, at);
  const chord = chordOf(members, at);
  if (!chord || points.length < 3) return true;
  const [a, b] = chord;
  const tol = 0.02 * distance(a, b);
  const way = sub(b, a);
  const runsAlong = members.some(([start, end]) => {
    const [p, q] = [at(start), at(end)];
    const own = p && q && sub(q, p);
    return (
      own && Math.abs(dot(own, way)) >= 0.98 * lengthOf(own) * lengthOf(way)
    );
  });
  return runsAlong && points.every((p) => collinear(a, b, p, tol));
}

export interface SegClosest {
  s: number; // param on segment 1 (p1→p2)
  t: number; // param on segment 2 (p3→p4)
  distance: number;
  point1: Vec3;
  point2: Vec3;
}

/**
 * Closest approach between two 3D segments p1→p2 and p3→p4.
 * Standard clamped solution (Ericson, Real-Time Collision Detection).
 */
export function closestBetweenSegments(
  p1: Vec3,
  p2: Vec3,
  p3: Vec3,
  p4: Vec3,
): SegClosest {
  const d1 = sub(p2, p1);
  const d2 = sub(p4, p3);
  const r = sub(p1, p3);
  const a = dot(d1, d1);
  const e = dot(d2, d2);
  const f = dot(d2, r);

  let s: number;
  let t: number;
  if (a < 1e-12 && e < 1e-12) {
    s = 0;
    t = 0;
  } else if (a < 1e-12) {
    s = 0;
    t = clamp01(f / e);
  } else {
    const c = dot(d1, r);
    if (e < 1e-12) {
      t = 0;
      s = clamp01(-c / a);
    } else {
      const b = dot(d1, d2);
      const denom = a * e - b * b;
      s = denom > 1e-12 ? clamp01((b * f - c * e) / denom) : 0;
      t = (b * s + f) / e;
      if (t < 0) {
        t = 0;
        s = clamp01(-c / a);
      } else if (t > 1) {
        t = 1;
        s = clamp01((b - c) / a);
      }
    }
  }

  const point1 = lerp(p1, p2, s);
  const point2 = lerp(p3, p4, t);
  return { s, t, distance: distance(point1, point2), point1, point2 };
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
