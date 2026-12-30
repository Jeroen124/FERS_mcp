import { type Member, MemberType, type Node } from "~/types";
import { distance, lerp, pointOnSegment, type Vec3 } from "./geometry";

/**
 * Whether a member can be cut for a node on its way. Any other type fails then: a
 * member that carries axial force only folds at the joint, and the solver cannot
 * hold two rigid ones in a row.
 */
export const canBeCut = (m: Member) => m.member_type === MemberType.Normal;

export interface NodeOnTheWay<N extends Vec3 = Node> {
  node: N;
  /** Along the member: `at` in model units, `t` as a share of its length. */
  at: number;
  t: number;
  /** How far it lies beside the member. */
  off: number;
}

/** The `nodes` between the ends of a member from `a` to `b`, in their order. */
export const onTheWay = <N extends Vec3>(
  nodes: N[],
  a: Vec3,
  b: Vec3,
  tol: number,
): NodeOnTheWay<N>[] =>
  nodes
    .flatMap((node) => {
      const t = pointOnSegment(node, a, b, tol);
      if (t === null || distance(node, a) <= tol || distance(node, b) <= tol)
        return [];
      const off = distance(node, lerp(a, b, t));
      return [{ node, at: t * distance(a, b), t, off }];
    })
    .sort((p, q) => p.t - q.t);

const SIDES = ["X", "Y", "Z"] as const;

/**
 * Finds the nodes in the box around two places. Ten thousand members times as
 * many nodes is too many to look at: it starts along the longest side.
 */
export function nodesAround<N extends Vec3>(
  nodes: N[],
  tol: number,
): (a: Vec3, b: Vec3) => N[] {
  const length = (side: (typeof SIDES)[number]) => {
    let [low, high] = [Infinity, -Infinity];
    for (const n of nodes) {
      low = Math.min(low, n[side]);
      high = Math.max(high, n[side]);
    }
    return high - low;
  };
  const along = [...SIDES].sort((a, b) => length(b) - length(a))[0]!;
  const sorted = [...nodes].sort((a, b) => a[along] - b[along]);
  return (a, b) => {
    const at = (side: (typeof SIDES)[number]): [number, number] => [
      Math.min(a[side], b[side]) - tol,
      Math.max(a[side], b[side]) + tol,
    ];
    const box = { X: at("X"), Y: at("Y"), Z: at("Z") };
    const { X, Y, Z } = box;
    let [from, to] = [0, sorted.length];
    while (from < to) {
      const half = (from + to) >> 1;
      if (sorted[half]![along] < box[along][0]) from = half + 1;
      else to = half;
    }
    const found: N[] = [];
    for (let i = from; i < sorted.length; i++) {
      const n = sorted[i]!;
      if (n[along] > box[along][1]) break;
      const isIn =
        n.X >= X[0] &&
        n.X <= X[1] &&
        n.Y >= Y[0] &&
        n.Y <= Y[1] &&
        n.Z >= Z[0] &&
        n.Z <= Z[1];
      if (isIn) found.push(n);
    }
    return found;
  };
}
