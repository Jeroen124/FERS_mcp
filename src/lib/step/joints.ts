// Joints of a welded frame, from the solids themselves.
//
// In a weldment the tubes touch face to face: a rail stops at a post's side,
// so its centre line ends half the post's width short of the post's axis, and
// with eccentric parts the two axes may not meet at all (20 to 95 mm apart).
// The IFC converter joins ends by distance (a 50 mm gap), which misses those.
// Here an end is joined where its end face touches another body. The joint is
// on that body's axis, at the point nearest the end's own axis; the end moves
// along its own axis only, level with it, and where the two axes miss each
// other the converter spans the rest with a rigid offset (or, building-style,
// moves the end onto the joint).

import type { P2, V3 } from "~/lib/ifc/types";

export interface JointBody {
  /** Unit axis; the centre line is centre + axis · t for t in [t0, t1]. */
  axis: V3;
  centre: V3;
  t0: number;
  t1: number;
  u: V3;
  v: V3;
  /** Outer outline in (u, v), as a closed polygon. */
  outer: P2[];
  /** Largest outside size of the section [m]. */
  size: number;
  /** Vertices of the faces that cut each end: [at t0, at t1]. */
  ends: [V3[], V3[]];
}

/** Ends this close to another body's surface touch it [m]. */
export const CONTACT_TOL = 0.003;

// Below sin 20° two axes run alongside each other, as in the converter.
const PARALLEL_SIN = 0.35;

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const madd = (a: V3, b: V3, s: number): V3 => [
  a[0] + b[0] * s,
  a[1] + b[1] * s,
  a[2] + b[2] * s,
];
const dist = (a: V3, b: V3) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);

function nearOutline(p: P2, poly: P2[], tol: number): boolean {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[j]!;
    const b = poly[i]!;
    if (a[1] > p[1] !== b[1] > p[1]) {
      const x = a[0] + ((p[1] - a[1]) * (b[0] - a[0])) / (b[1] - a[1]);
      if (p[0] < x) inside = !inside;
    }
    const ab: P2 = [b[0] - a[0], b[1] - a[1]];
    const l2 = ab[0] * ab[0] + ab[1] * ab[1];
    const f =
      l2 > 0
        ? Math.max(
            0,
            Math.min(1, ((p[0] - a[0]) * ab[0] + (p[1] - a[1]) * ab[1]) / l2),
          )
        : 0;
    if (Math.hypot(p[0] - a[0] - ab[0] * f, p[1] - a[1] - ab[1] * f) <= tol)
      return true;
  }
  return inside;
}

interface Box {
  lo: V3;
  hi: V3;
}

function boxOf(ps: V3[], tol: number): Box {
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of ps)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]! - tol);
      hi[k] = Math.max(hi[k]!, p[k]! + tol);
    }
  return { lo, hi };
}

const overlap = (a: Box, b: Box) =>
  [0, 1, 2].every((k) => a.lo[k]! <= b.hi[k]! && b.lo[k]! <= a.hi[k]!);
const inBox = (p: V3, b: Box) =>
  [0, 1, 2].every((k) => p[k]! >= b.lo[k]! && p[k]! <= b.hi[k]!);

// A straight body lies within the box of its two ends' vertices.
const boxOfBody = (b: JointBody, tol: number) =>
  boxOf([...b.ends[0], ...b.ends[1]], tol);

function onBody(p: V3, b: JointBody, tol: number): boolean {
  const t = dot(p, b.axis);
  if (t < b.t0 - tol || t > b.t1 + tol) return false;
  return nearOutline([dot(p, b.u), dot(p, b.v)], b.outer, tol);
}

/** How many of the points lie on or in body b. */
const touching = (points: V3[], b: JointBody, tol: number): number =>
  points.reduce((n, p) => (onBody(p, b, tol) ? n + 1 : n), 0);

/**
 * Body b runs alongside a (within 20°) and a's end at `end` lies outside b's
 * outline seen along b: they touch along their sides, side by side or one on
 * the other, and no end joint is made there. In line, end to end, the end lies
 * within it.
 */
function alongside(a: JointBody, end: V3, b: JointBody, tol: number): boolean {
  const c = dot(a.axis, b.axis);
  return (
    1 - c * c < PARALLEL_SIN ** 2 &&
    !nearOutline([dot(end, b.u), dot(end, b.v)], b.outer, tol)
  );
}

/** On line b, the point nearest line a; null when they run alongside. */
function nearestOn(
  a: { p: V3; d: V3 },
  b: { p: V3; d: V3 },
): { point: V3; t: number } | null {
  const c = dot(a.d, b.d);
  const s2 = 1 - c * c;
  if (s2 < PARALLEL_SIN ** 2) return null;
  const w = sub(a.p, b.p);
  const t = (dot(w, b.d) - c * dot(w, a.d)) / s2;
  return { point: madd(b.p, b.d, t), t };
}

export interface Contact {
  body: number;
  end: 0 | 1;
  other: number;
}

/** Where an end is welded: the body it touches, and the joint on that body's axis. */
export interface Anchor {
  other: number;
  at: V3;
}

/**
 * New centre-line ends for the bodies whose end faces touch another body, on
 * their own axes, and the joint each is welded to. Ends that touch nothing keep
 * their place.
 */
export function joinByContact(
  bodies: JointBody[],
  tol = CONTACT_TOL,
): {
  lines: [V3, V3][];
  contacts: Contact[];
  anchors: [Anchor | null, Anchor | null][];
} {
  const lines = bodies.map((b): [V3, V3] => [
    madd(b.centre, b.axis, b.t0),
    madd(b.centre, b.axis, b.t1),
  ]);
  const contacts: Contact[] = [];
  const boxes = bodies.map((b) => boxOfBody(b, tol));
  bodies.forEach((a, i) => {
    for (const end of [0, 1] as const) {
      const box = boxOf(a.ends[end], tol);
      let best: { other: number; n: number } | null = null;
      bodies.forEach((b, j) => {
        if (j === i || !overlap(box, boxes[j]!)) return;
        if (alongside(a, lines[i]![end], b, tol)) return;
        const n = touching(a.ends[end], b, tol);
        if (
          n > 0 &&
          (!best ||
            n > best.n ||
            (n === best.n && b.size > bodies[best.other]!.size))
        )
          best = { other: j, n };
      });
      if (best)
        contacts.push({
          body: i,
          end,
          other: (best as { other: number }).other,
        });
    }
  });

  // The other body's ends may themselves move along its axis when they join:
  // a few passes settle a frame whose joints lean on each other.
  const anchors = bodies.map((): [Anchor | null, Anchor | null] => [
    null,
    null,
  ]);
  for (let pass = 0; pass < 4; pass++) {
    for (const { body, end, other } of contacts) {
      const a = bodies[body]!;
      const b = bodies[other]!;
      const [pa, qa] = lines[body]!;
      const [pb, qb] = lines[other]!;
      const la = dist(pa, qa);
      const lb = dist(pb, qb);
      if (la === 0 || lb === 0) continue;
      const da = sub(qa, pa).map((x) => x / la) as V3;
      const db = sub(qb, pb).map((x) => x / lb) as V3;
      const at = nearestOn({ p: pa, d: da }, { p: pb, d: db });
      const here = lines[body]![end];
      let node: V3;
      if (at) {
        if (at.t < -b.size || at.t > lb + b.size) continue;
        node = at.point;
      } else {
        // In line, end to end: meet halfway between the two nearest ends.
        const near = dist(here, pb) < dist(here, qb) ? pb : qb;
        node = madd(here, sub(near, here), 0.5);
      }
      if (dist(node, here) > a.size + b.size + tol) continue;
      lines[body]![end] = madd(pa, da, dot(sub(node, pa), da));
      anchors[body]![end] = { other, at: node };
    }
  }
  return { lines, contacts, anchors };
}

/**
 * For each set of points (the edges of a part that is not a member), the
 * bodies it touches and the points that touch each.
 */
export function bodiesTouched(
  parts: V3[][],
  bodies: JointBody[],
  tol = CONTACT_TOL,
): { body: number; points: V3[] }[][] {
  const boxes = bodies.map((b) => boxOfBody(b, tol));
  return parts.map((points) => {
    if (!points.length) return [];
    const box = boxOf(points, 0);
    const out: { body: number; points: V3[] }[] = [];
    bodies.forEach((b, j) => {
      if (!overlap(box, boxes[j]!)) return;
      const on = points.filter((p) => inBox(p, boxes[j]!) && onBody(p, b, tol));
      if (on.length) out.push({ body: j, points: on });
    });
    return out;
  });
}
