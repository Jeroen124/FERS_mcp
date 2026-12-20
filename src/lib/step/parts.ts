// Which parts that are not members touch each other: a bolt and the lugs it
// passes through, a bearing and its housing, a cylinder and its clevis. A run
// of touching parts is one connector; where it touches two welded groups, it
// joins them.
//
// A part is known by points on its edges only (brep.ts `bodyPoints`). Part A
// touches part B where a point of A lies on or in the convex hull of B. A
// bolt's hull is its shank, so the edge of the hole it passes through lies on
// it; a plate's hull holds the holes in it. The hull of a bent or hollow part
// also holds the space it wraps round, so a part inside that space counts as
// touching: a few rigid links too many, never a group left apart.
//
// The hull is built from a part's vertices and curve samples, not from the
// points sampled along its straight edges: three's quickhull, given runs of
// points in line, now and then returns a hull that misses the part's middle.

import { Vector3 } from "three";
import { ConvexHull } from "three/examples/jsm/math/ConvexHull.js";

import type { V3 } from "~/lib/ifc/types";

import { CONTACT_TOL } from "./joints";

interface Box {
  lo: V3;
  hi: V3;
}

function boxOf(ps: V3[]): Box {
  const lo: V3 = [Infinity, Infinity, Infinity];
  const hi: V3 = [-Infinity, -Infinity, -Infinity];
  for (const p of ps)
    for (let k = 0; k < 3; k++) {
      lo[k] = Math.min(lo[k]!, p[k]!);
      hi[k] = Math.max(hi[k]!, p[k]!);
    }
  return { lo, hi };
}

const near = (p: V3, b: Box, tol: number) =>
  [0, 1, 2].every((k) => p[k]! >= b.lo[k]! - tol && p[k]! <= b.hi[k]! + tol);

function hullOf(points: V3[]): ConvexHull | null {
  if (points.length < 4) return null;
  try {
    const hull = new ConvexHull().setFromPoints(
      points.map((p) => new Vector3(p[0], p[1], p[2])),
    );
    return hull.faces.length >= 4 ? hull : null;
  } catch {
    return null;
  }
}

/**
 * Pairs of parts that touch, by index: `parts` holds each part's edge points,
 * `corners` the points its hull is built from (its vertices and curve samples).
 */
export function partContacts(
  parts: V3[][],
  corners: V3[][] = parts,
  tol = CONTACT_TOL,
): [number, number][] {
  const boxes = parts.map((p) => (p.length ? boxOf(p) : null));
  const hulls: (ConvexHull | null | undefined)[] = parts.map(() => undefined);
  const hull = (i: number) => {
    if (hulls[i] === undefined) hulls[i] = hullOf(corners[i]!);
    return hulls[i];
  };
  const v = new Vector3();
  const inHull = (p: V3, h: ConvexHull) => {
    v.set(p[0], p[1], p[2]);
    return h.faces.every((f) => f.normal.dot(v) - f.constant <= tol);
  };
  // Some point of a within b's hull.
  const reaches = (a: number, b: number) => {
    const h = hull(b);
    return (
      !!h && parts[a]!.some((p) => near(p, boxes[b]!, tol) && inHull(p, h))
    );
  };
  const out: [number, number][] = [];
  for (let a = 0; a < parts.length; a++) {
    const A = boxes[a];
    if (!A) continue;
    for (let b = a + 1; b < parts.length; b++) {
      const B = boxes[b];
      if (!B) continue;
      const apart = [0, 1, 2].some(
        (k) => A.lo[k]! > B.hi[k]! + tol || B.lo[k]! > A.hi[k]! + tol,
      );
      if (!apart && (reaches(a, b) || reaches(b, a))) out.push([a, b]);
    }
  }
  return out;
}

/** The runs of touching parts, each listed by index, in the order first met. */
export function connectorsOf(
  n: number,
  contacts: [number, number][],
): number[][] {
  const root = Array.from({ length: n }, (_, i) => i);
  const find = (i: number): number => {
    while (root[i] !== i) {
      root[i] = root[root[i]!]!;
      i = root[i]!;
    }
    return i;
  };
  for (const [a, b] of contacts) {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) root[Math.max(ra, rb)] = Math.min(ra, rb);
  }
  const runs = new Map<number, number[]>();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    const run = runs.get(r);
    if (run) run.push(i);
    else runs.set(r, [i]);
  }
  return [...runs.values()];
}
