// Whether a closed surface of triangles runs through itself: thin walls that are drawn
// coarsely do, and faces of a file that overlap.

import type { V3 } from "~/lib/ifc/types";

import { cross, distance, dot, norm, sub } from "./vector";

type Three = [number, number, number];

/** Triangles in a box that are looked at one by one. */
const FEW = 6;

/** A side counts as through a triangle where it is well inside both: rounding is no crossing. */
function pierces(
  p: V3,
  q: V3,
  [a, b, c]: readonly V3[],
  deep: number,
): boolean {
  const n = cross(sub(b!, a!), sub(c!, a!));
  const wide = norm(n);
  if (!(wide > 0)) return false;
  const [d, e] = [dot(n, sub(p, a!)) / wide, dot(n, sub(q, a!)) / wide];
  const least = Math.max(deep, 1e-4 * distance(p, q));
  if (d * e >= 0 || Math.abs(d) < least || Math.abs(e) < least) return false;
  const t = d / (d - e);
  const x = [0, 1, 2].map((k) => p[k]! + t * (q[k]! - p[k]!)) as V3;
  const part = (u: V3, v: V3) =>
    dot(n, cross(sub(v, u), sub(x, u))) / (wide * wide);
  return [part(a!, b!), part(b!, c!), part(c!, a!)].every((s) => s > 1e-3);
}

/**
 * Two triangles that cross and have no corner in common, if there are any: by more than
 * `deep`, for a fillet may have a wrinkle where it ends in a point.
 */
export function crossing(
  points: readonly V3[],
  triangles: readonly Three[],
  deep = 0,
): [number, number] | null {
  const n = triangles.length;
  const box = new Float64Array(6 * n);
  triangles.forEach(([a, b, c], i) => {
    const [p, q, r] = [points[a]!, points[b]!, points[c]!];
    for (let k = 0; k < 3; k++) {
      box[6 * i + k] = Math.min(p[k]!, q[k]!, r[k]!);
      box[6 * i + 3 + k] = Math.max(p[k]!, q[k]!, r[k]!);
    }
  });
  // A tree of boxes, each cut in the middle of its longest way: that asks for no sorting.
  const order = Uint32Array.from({ length: n }, (_, i) => i);
  const nodes: { box: number[]; from: number; to: number; next: number }[] = [];
  const build = (from: number, to: number): number => {
    const own = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
    for (let i = from; i < to; i++)
      for (let k = 0; k < 3; k++) {
        const at = 6 * order[i]! + k;
        own[k] = Math.min(own[k]!, box[at]!);
        own[k + 3] = Math.max(own[k + 3]!, box[at + 3]!);
      }
    const id = nodes.push({ box: own, from, to, next: -1 }) - 1;
    if (to - from > FEW) {
      const wide = [0, 1, 2].map((k) => own[k + 3]! - own[k]!);
      const k = wide.indexOf(Math.max(...wide));
      const twice = own[k]! + own[k + 3]!;
      let cut = from;
      for (let i = from; i < to; i++) {
        const own = order[i]!;
        if (box[6 * own + k]! + box[6 * own + 3 + k]! >= twice) continue;
        order[i] = order[cut]!;
        order[cut++] = own;
      }
      if (cut === from || cut === to) cut = (from + to) >> 1;
      build(from, cut);
      nodes[id]!.next = build(cut, to);
    }
    return id;
  };
  if (n) build(0, n);

  const apart = (a: ArrayLike<number>, i: number, b: ArrayLike<number>) => {
    for (let k = 0; k < 3; k++)
      if (a[i + k]! > b[k + 3]! || b[k]! > a[i + k + 3]!) return true;
    return false;
  };
  const meet = (i: number, j: number): boolean => {
    const [s, t] = [triangles[i]!, triangles[j]!];
    if (s.some((k) => t.includes(k))) return false;
    const [p, q] = [s, t].map((own) => own.map((k) => points[k]!));
    return [0, 1, 2].some(
      (k) =>
        pierces(p![k]!, p![(k + 1) % 3]!, q!, deep) ||
        pierces(q![k]!, q![(k + 1) % 3]!, p!, deep),
    );
  };
  for (let i = 0; i < n; i++) {
    const waiting = [0];
    while (waiting.length) {
      const at = waiting.pop()!;
      const node = nodes[at]!;
      if (apart(box, 6 * i, node.box)) continue;
      if (node.next >= 0) {
        waiting.push(at + 1, node.next);
        continue;
      }
      for (let k = node.from; k < node.to; k++) {
        const j = order[k]!;
        if (j > i && !apart(box, 6 * i, box.subarray(6 * j)) && meet(i, j))
          return [i, j];
      }
    }
  }
  return null;
}
