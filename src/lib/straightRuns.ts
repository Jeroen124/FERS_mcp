import type FERS from "~/types/extendedFERS";
import { type SupportCondition, SupportConditionType } from "~/types";
import {
  collinear,
  distance,
  dot,
  lengthOf,
  looseEnds,
  scale,
  sub,
  unitOf,
  type Vec3,
} from "./geometry";
import { AXES, heldAxis } from "./gravityDirection";
import {
  getMembers,
  getMemberSets,
  getNodalSupports,
  getNodes,
  getPlateElements,
  getPlateSurfaces,
  memberIndex,
} from "./modelTree";

/** The share a line may be off: a node beside its chord, 1 − cos of a turn (11°). */
export const OFF_LINE = 0.02;
/** A member this short beside the next takes its direction from rounding. */
const SPECK = 0.002;

type Condition = SupportCondition | null | undefined;

const isFree = (condition: Condition) =>
  condition?.condition_type === SupportConditionType.Free;
/** A support that says nothing of a direction holds it. */
const isFixed = (condition: Condition) =>
  (condition?.condition_type ?? SupportConditionType.Fixed) ===
  SupportConditionType.Fixed;

const sorted = (a: number, b: number) => (a < b ? [a, b] : [b, a]) as Pair;
type Pair = [number, number];
const keyOf = (a: number, b: number) => sorted(a, b).join(" ");

/** Which members meet where. */
function jointsOf(data: FERS) {
  const between = new Map<string, number[]>();
  const pairs: Pair[] = [];
  const around = new Map<number, number[]>();
  for (const m of getMembers(data)) {
    const key = keyOf(m.start_node_id, m.end_node_id);
    if (!between.has(key)) {
      between.set(key, []);
      pairs.push(sorted(m.start_node_id, m.end_node_id));
    }
    between.get(key)!.push(m.id);
  }
  // In the engine's order, which settles a tie between two ways on.
  pairs.sort((p, q) => p[0] - q[0] || p[1] - q[1]);
  for (const [a, b] of pairs) {
    around.set(a, [...(around.get(a) ?? []), b]);
    around.set(b, [...(around.get(b) ?? []), a]);
  }
  return { between, pairs, around };
}

/** What the supports do for the members on them, each from `at` to another node. */
export function supportsIn(data: FERS) {
  const places = new Map(getNodes(data).map((n) => [n.id, n]));
  const supports = new Map(getNodalSupports(data).map((s) => [s.id, s]));
  const flat = /^2d$/i.test(data.analysis?.options?.dimensionality ?? "")
    ? heldAxis(getNodes(data))
    : null;
  const supportAt = (node: number) =>
    supports.get(places.get(node)?.nodal_support ?? NaN);
  const way = (from: number, to: number): Vec3 => {
    const [a, b] = [places.get(from), places.get(to)];
    return a && b ? sub(b, a) : { X: 0, Y: 0, Z: 0 };
  };
  /** Whether it holds the member both ways across it. */
  const holdsAcross = (at: number, to: number) => {
    const support = supportAt(at);
    const along = unitOf(way(at, to));
    if (!support || !along) return false;
    const held = [along];
    for (const axis of AXES) {
      if (!isFixed(support[axis]) && axis !== flat) continue;
      const across = held.reduce(
        (left, q) => sub(left, scale(q, dot(q, left))),
        { X: 0, Y: 0, Z: 0, [axis]: 1 },
      );
      // Under a tenth of it across: this holds the member along itself.
      if (dot(across, across) >= 0.1) held.push(unitOf(across)!);
    }
    return held.length === 3;
  };
  /** Whether it leaves the member free to twist: a pinned one does. */
  const letsTwist = (at: number, to: number) => {
    const support = supportAt(at);
    const along = unitOf(way(at, to));
    if (!support || !along) return true;
    const held = AXES.filter((axis) => !isFree(support[`R${axis}`]));
    return held.reduce((sum, axis) => sum + along[axis] ** 2, 0) < 0.1;
  };
  return {
    ...{ places, flat, supportAt, way, holdsAcross, letsTwist },
    /** Whether a beam ends there, also where another member goes on. */
    endsBeam: (at: number, to: number) =>
      holdsAcross(at, to) && !letsTwist(at, to),
  };
}

/** Whether a member that meets others at a node holds one that comes from a node there. */
type Holds = (id: number, at: number, from: number) => boolean;

export interface StraightRuns {
  /**
   * Member id → the members end to end with it, nearly in line and with nothing
   * that holds them in between. The solver measures a member's buckling lengths
   * along them when no member set of it is one straight beam: `Joints` in the
   * engine's member_line.rs.
   *
   * Two things differ, both to a longer run and so to the safe side: a spring
   * holds nothing here, and of a plate surface only the corners are known, not
   * the nodes its mesh takes over.
   */
  runs: Map<number, number[]>;
  /**
   * The same, but on past a support that leaves them free to twist: a beam tips
   * over it in one piece. The solver ends a run there, and only says so in a note.
   */
  beams: Map<number, number[]>;
  /** The same, on past the members that do not hold them there. */
  beamsPast: (holds: Holds) => Map<number, number[]>;
  /** Whether what goes from a node to another ends free, as a bracket does. */
  hangs: (node: number, at: number) => boolean;
  /**
   * Whether the solver finds shorter lengths on a run once it is a member set. A
   * bracket at the end of a set holds that end, one at the end of a run does not,
   * and past a free end no support on the way counts.
   */
  isShorterAsSet: (run: number[]) => boolean;
}

export const straightRuns = (data: FERS) => straightRunsOf(data).runs;

export function straightRunsOf(data: FERS): StraightRuns {
  const { between, pairs, around } = jointsOf(data);
  const { places, flat, supportAt, way, holdsAcross, endsBeam } =
    supportsIn(data);
  const onPlates = new Set([
    ...getPlateElements(data)
      .filter((p) => p.source_surface_id == null)
      .flatMap((p) => p.node_ids),
    ...getPlateSurfaces(data).flatMap((s) => [
      ...s.boundary_node_ids,
      ...(s.openings ?? []).flatMap((o) => o.boundary_node_ids),
    ]),
  ]);
  const restrained = new Set(
    getMemberSets(data).flatMap((s) =>
      (s.buckling_restraints ?? []).map((r) => r.node_id),
    ),
  );

  const far = (from: number, to: number) => lengthOf(way(from, to));
  const turn = (from: number, at: number, to: number) => {
    const [a, b] = [unitOf(way(from, at)), unitOf(way(at, to))];
    return a && b ? 1 - dot(a, b) : 0;
  };

  const moves = (node: number, axis: (typeof AXES)[number]) => {
    const support = supportAt(node);
    return !support || isFree(support[axis]);
  };
  // Where every node is held along an axis, a tip is as well, and that is no hold
  // of the line it hangs on.
  const moving = AXES.filter(
    (axis) => axis !== flat && [...around.keys()].some((n) => moves(n, axis)),
  );
  // A branch that ends free, as a bracket does, holds nothing. From its tip
  // inwards: the node it goes on to.
  const hangsOn = new Map<number, number>();
  const reach = new Map<number, number>();
  const left = new Map([...around].map(([node, to]) => [node, to.length]));
  const endsFree = (node: number) =>
    left.get(node) === 1 &&
    moving.every((axis) => moves(node, axis)) &&
    !onPlates.has(node) &&
    !restrained.has(node);
  const tips = [...around.keys()].filter(endsFree);
  while (tips.length > 0) {
    const tip = tips.pop()!;
    const on = around.get(tip)!.find((node) => !hangsOn.has(node));
    if (on === undefined) continue;
    hangsOn.set(tip, on);
    const out = (reach.get(tip) ?? 0) + far(tip, on);
    reach.set(on, Math.max(reach.get(on) ?? 0, out));
    left.set(on, left.get(on)! - 1);
    if (endsFree(on)) tips.push(on);
  }
  const hangs = (node: number, at: number) => hangsOn.get(node) === at;
  const goesOn = (at: number, node: number) =>
    far(at, node) + (hangs(node, at) ? (reach.get(node) ?? 0) : 0);

  /** Of several nearly in line: what does not end free, then what goes farthest. */
  const next = (from: number, at: number): number | null => {
    const others = around.get(at)!.filter((node) => node !== from);
    const isSpeck = (to: number) => {
      const [l, m] = [far(from, at), far(at, to)];
      return (
        Math.min(l, m) <= SPECK * Math.max(l, m) &&
        others.every((node) => node === to || hangs(node, at))
      );
    };
    const better = (to: number, than: number) =>
      hangs(to, at) === hangs(than, at)
        ? goesOn(at, to) >= goesOn(at, than)
        : hangs(than, at);
    return others
      .filter((to) => turn(from, at, to) <= OFF_LINE || isSpeck(to))
      .reduce<
        number | null
      >((best, to) => (best === null || better(to, best) ? to : best), null);
  };

  /** The node that the line from `from` goes on to past `at`, a support there or not. */
  const inLine = (from: number, at: number, holds?: Holds): number | null => {
    const to = next(from, at);
    if (to === null || next(to, at) !== from || onPlates.has(at)) return null;
    const rest = around.get(at)!.filter((n) => n !== from && n !== to);
    const isPassed = (node: number) =>
      holds
        ? !between.get(keyOf(at, node))!.some((id) => holds(id, at, from))
        : hangs(node, at);
    return rest.every(isPassed) ? to : null;
  };

  const isStraight = (path: number[]) => {
    const [a, b] = [places.get(path[0]!), places.get(path[path.length - 1]!)];
    if (!a || !b || distance(a, b) < 1e-9) return false;
    const off = OFF_LINE * distance(a, b);
    return path.every((node) => {
      const place = places.get(node);
      return !!place && collinear(a, b, place, off);
    });
  };
  /** Cut where it turns most until every part is straight; an arch in the middle. */
  const straightParts = (path: number[]): number[][] => {
    if (path.length === 2 || isStraight(path)) return [path];
    const turns = path
      .slice(2)
      .map((to, i) => turn(path[i]!, path[i + 1]!, to));
    const middle = Math.floor(turns.length / 2);
    const [at = 0] = [...turns.keys()]
      .filter((i) => turns[i]! >= 0.5 * Math.max(...turns))
      .sort((i, j) => Math.abs(i - middle) - Math.abs(j - middle) || i - j);
    return [
      ...straightParts(path.slice(0, at + 2)),
      ...straightParts(path.slice(at + 1)),
    ];
  };

  /** The runs that end where the support at a node `ends` the members on either side. */
  const runsThatEnd = (
    ends: (at: number, to: number) => boolean,
    holds?: Holds,
  ) => {
    const runs = new Map<number, number[]>();
    const seen = new Set<string>();
    const follow = (from: number, at: number) => {
      const found: number[] = [];
      for (;;) {
        const to = inLine(from, at, holds);
        if (to === null || seen.has(keyOf(at, to))) return found;
        if (ends(at, from) && ends(at, to)) return found;
        seen.add(keyOf(at, to));
        found.push(to);
        [from, at] = [at, to];
      }
    };
    for (const [a, b] of pairs) {
      if (seen.has(keyOf(a, b))) continue;
      seen.add(keyOf(a, b));
      const after = follow(a, b);
      const path = [...follow(b, a).reverse(), a, b, ...after];
      for (const part of straightParts(path)) {
        const ids = part
          .slice(1)
          .flatMap((node, i) => between.get(keyOf(part[i]!, node))!);
        // Members side by side between two nodes are no run.
        for (const id of ids) runs.set(id, part.length === 2 ? [id] : ids);
      }
    }
    return runs;
  };

  const members = memberIndex(data);
  const isShorterAsSet = (run: number[]) => {
    const ends = run.map((id) => {
      const m = members.get(id)!;
      return [m.start_node_id, m.end_node_id] as const;
    });
    const [nodes, tips] = [new Set(ends.flat()), looseEnds(ends)];
    const isOnBracket = (tip: number) => {
      const others = around.get(tip)!.filter((node) => !nodes.has(node));
      return others.length > 0 && others.every((node) => hangs(node, tip));
    };
    return (
      tips.some((tip) => !supportAt(tip) && isOnBracket(tip)) &&
      [...nodes].some((node) => supportAt(node) && !tips.includes(node))
    );
  };
  return {
    runs: runsThatEnd(holdsAcross),
    beams: runsThatEnd(endsBeam),
    beamsPast: (holds) => runsThatEnd(endsBeam, holds),
    hangs,
    isShorterAsSet,
  };
}
