// What holds a flat model out of its plane: `build_model` with plane "XY" holds
// every joint in Z, RX and RY. It is the only thing standing between a planar
// truss and a 16 km out-of-plane displacement reported as converged.
//
// Not where nothing holds the real one. With its tip held a cantilever passed
// 0.643 for 0.773 in lateral-torsional buckling, with a node halfway an IPE300 of
// 6 m 0.635 for 1.042, with a bracket halfway a column 0.368 for 0.578, and an
// angle whose ends could not turn sideways 0.979 for 1.116 in bending.
import type { BucklingRestraint } from "~/types";

import { OFF_LINE } from "./straightRuns";

export type DofName = "X" | "Y" | "Z" | "RX" | "RY" | "RZ";
export interface Cond {
  condition_type: "Fixed" | "Free" | "Spring";
  stiffness: number | null;
}
export type Dof6 = Record<DofName, Cond>;

export const DOF_NAMES: DofName[] = ["X", "Y", "Z", "RX", "RY", "RZ"];
export const FIXED = (): Cond => ({ condition_type: "Fixed", stiffness: null });
export const FREE = (): Cond => ({ condition_type: "Free", stiffness: null });

export interface FlatMember {
  start: number;
  end: number;
  type: string;
  hinge: "start" | "end" | "both" | null;
  section: number;
  /** The name of its member set. */
  set: string;
  /** Its local x, y and z. */
  axes: number[][];
  /** A load in the plane bends it out of it too, as it does an angle. */
  bendsSideways: boolean;
}

export interface FlatHolds {
  /** What it takes for held though no support says so, for the answer to name. */
  joints: number[];
  /** Where one beam goes on from a member set into another, with nothing that holds it. */
  splits: number[];
  /** Springs that a hold took the place of. */
  unused: string[];
  /** Whether a node can leave the plane, or turn out of it. */
  letGo: boolean;
  /** Per member set: held nodes on a beam that the checks do not see as held. */
  restraints: Map<string, BucklingRestraint[]>;
}

/** The sine of the largest turn that rounded coordinates give, 3°. A ridge has more. */
const KINK = 0.05;

const cosine = (u: number[], v: number[]) => u[0] * v[0] + u[1] * v[1];
const sine = (u: number[], v: number[]) => Math.abs(u[0] * v[1] - u[1] * v[0]);

/** Whether all but 1 % of a direction is held: the engine's own measure. */
const holds = (direction: number[], held: boolean[]) =>
  direction.reduce((sum, c, k) => sum + (held[k] ? 0 : c * c), 0) < 1e-4;

const isHinged = (m: FlatMember, node: number) =>
  m.hinge === "both" || m.hinge === (m.start === node ? "start" : "end");
/** Whether it turns along with the node. */
const turnsWith = (m: FlatMember, node: number) =>
  (m.type === "Normal" || m.type === "Rigid") && !isHinged(m, node);

/** A beam's end turns sideways about Y, a column's about X. The other is its twist. */
const isSteep = ({ axes: [along] }: FlatMember) =>
  Math.abs(along[1]) > Math.abs(along[0]);
const turnOf = (m: FlatMember) => (isSteep(m) ? "RX" : "RY");
const twistOf = (m: FlatMember) => (isSteep(m) ? "RY" : "RX");

/** What ends free holds nothing: an overhang, a bracket, a hanger. From its tip inwards. */
export function hangingNodes(
  around: ReadonlyMap<number, ReadonlyMap<number, unknown>>,
  isHeld: (node: number) => boolean,
): Set<number> {
  const hanging = new Set<number>();
  const left = new Map([...around].map(([node, near]) => [node, near.size]));
  const endsFree = (node: number) => left.get(node) === 1 && !isHeld(node);
  const tips = [...around.keys()].filter(endsFree);
  while (tips.length > 0) {
    const tip = tips.pop()!;
    const on = [...around.get(tip)!.keys()].find((node) => !hanging.has(node));
    if (on === undefined) continue;
    hanging.add(tip);
    left.set(on, left.get(on)! - 1);
    if (endsFree(on)) tips.push(on);
  }
  return hanging;
}

/** Which members meet where, and what of it ends free. */
function jointsOf(
  places: number[][],
  members: FlatMember[],
  isGiven: (node: number) => boolean,
) {
  /** Node → the nodes around it → the members that go there. */
  const around = new Map<number, Map<number, FlatMember[]>>();
  for (let node = 1; node <= places.length; node++) around.set(node, new Map());
  for (const m of members)
    for (const [from, to] of [
      [m.start, m.end],
      [m.end, m.start],
    ]) {
      const near = around.get(from)!;
      near.set(to, [...(near.get(to) ?? []), m]);
    }
  const hanging = hangingNodes(around, isGiven);

  const way = (from: number, to: number) => {
    const [m] = around.get(from)!.get(to)!;
    return m.start === from ? m.axes[0] : m.axes[0].map((c) => -c);
  };
  /** The turn at a node on the way from one node beside it to another. */
  const turn = (from: number, node: number, to: number) => {
    const [back, on] = [way(node, from), way(node, to)];
    return { cos: -cosine(back, on), sin: sine(back, on) };
  };
  /** What meets at a node, but for what ends free. */
  const joined = (node: number) =>
    [...around.get(node)!].filter(([to]) => !hanging.has(to));

  const ways = new Map(
    [...around].map(([node, near]) => [
      node,
      [...near.keys()].map((to) => ({ to, along: way(node, to) })),
    ]),
  );
  /** The nodes beside a node to which a beam goes on past it, for the checks. */
  const inLine = (node: number, back?: number[]) => {
    const from = ways.get(node)!;
    const goesOn = (u: number[], v: number[]) => 1 + cosine(u, v) <= OFF_LINE;
    return from
      .filter(({ along }) =>
        back
          ? goesOn(back, along)
          : from.some((other) => goesOn(other.along, along)),
      )
      .map(({ to }) => to);
  };
  /** The node that the line from one node goes on to past the next. */
  const onward = (from: number, node: number): number | undefined => {
    const ahead = inLine(node, way(node, from));
    return ahead.find((to) => !hanging.has(to)) ?? ahead[0];
  };
  return { around, hanging, turn, joined, inLine, onward };
}
type Joints = ReturnType<typeof jointsOf>;

/** A free end, and the last nodes on the way to it that hold the line in its y and z. */
interface FreeEnd {
  tip: number;
  last: (number | undefined)[];
}

/** The free end that the line from a node by the next one to it has, if it has one. */
function freeEnds(
  { hanging, onward }: Joints,
  isHeld: (node: number, to: number, axis: 1 | 2) => boolean,
) {
  const known = new Map<string, FreeEnd | null>();
  return (from: number, to: number): FreeEnd | null => {
    const path: [number, number][] = [];
    let [node, next]: [number, number | undefined] = [from, to];
    while (next !== undefined && !known.has(`${node} ${next}`)) {
      // Round a ring it comes back here.
      known.set(`${node} ${next}`, null);
      path.push([node, next]);
      [node, next] = [next, onward(node, next)];
    }
    let end =
      next !== undefined
        ? known.get(`${node} ${next}`)!
        : hanging.has(node)
          ? { tip: node, last: [] }
          : null;
    for (const [at, on] of end ? path.reverse() : []) {
      const last = ([1, 2] as const).map(
        (axis, i) => end!.last[i] ?? (isHeld(at, on, axis) ? at : undefined),
      );
      end = { tip: end!.tip, last };
      known.set(`${at} ${on}`, end);
    }
    return end;
  };
}

/** The members of a straight line of which a part is rolled by another angle. */
function rolledApart({ around, onward }: Joints, members: FlatMember[]) {
  const apart = new Set<FlatMember>();
  const seen = new Set<FlatMember>();
  /** How far its local y points out of the plane. */
  const roll = ({ axes: [, y] }: FlatMember) => Math.abs(y[2]);
  for (const first of members) {
    if (seen.has(first)) continue;
    const line = new Set(around.get(first.start)!.get(first.end)!);
    for (let [from, node] of [
      [first.start, first.end],
      [first.end, first.start],
    ])
      for (;;) {
        const next = onward(from, node);
        const on = next === undefined ? [] : around.get(node)!.get(next)!;
        if (on.length === 0 || line.has(on[0])) break;
        for (const m of on) line.add(m);
        [from, node] = [node, next!];
      }
    const isApart = [...line].some(
      (m) => Math.abs(roll(m) - roll(first)) > 0.01,
    );
    for (const m of line) {
      seen.add(m);
      if (isApart) apart.add(m);
    }
  }
  return apart;
}

/** The nodes of what is a frame: its members do not all run one way. */
function framed({ around, hanging, joined }: Joints): Set<number> {
  const found = new Set<number>();
  const seen = new Set(hanging);
  for (const first of around.keys()) {
    if (seen.has(first)) continue;
    seen.add(first);
    const nodes = [first];
    let along: number[] | null = null;
    let isFrame = false;
    for (const node of nodes)
      for (const [to, [m]] of joined(node)) {
        along ??= m.axes[0];
        isFrame ||= sine(along, m.axes[0]) > KINK;
        if (!seen.has(to)) nodes.push(to);
        seen.add(to);
      }
    if (isFrame) for (const node of nodes) found.add(node);
  }
  return found;
}

/** The nodes that rigid members make one body of, itself among them. */
interface Body {
  nodes: number[];
  supports: number;
  isHeld: boolean;
}

function bodiesOf(members: FlatMember[], given: Set<number>) {
  const beside = new Map<number, number[]>();
  for (const { type, start, end } of members)
    if (type === "Rigid") {
      beside.set(start, [...(beside.get(start) ?? []), end]);
      beside.set(end, [...(beside.get(end) ?? []), start]);
    }
  const bodies = new Map<number, Body>();
  return (node: number) => {
    if (!bodies.has(node)) {
      const reached = new Set([node]);
      for (const one of reached)
        for (const other of beside.get(one) ?? []) reached.add(other);
      const nodes = [...reached];
      const supports = nodes.filter((one) => given.has(one)).length;
      const body = { nodes, supports, isHeld: false };
      for (const one of nodes) bodies.set(one, body);
    }
    return bodies.get(node)!;
  };
}

/**
 * Holds the joints of a flat model in `supports` itself. A free end, a node on a
 * bracket and one halfway a straight member are no joints. Where a support or a
 * hinged post leaves it free to, a member that bends sideways turns that way. So
 * does each member of a structure that runs one way: a strut buckles sideways,
 * where alpha_cr of a frame is wanted in its plane.
 */
export function holdFlat(
  places: number[][],
  members: FlatMember[],
  supports: Map<number, Dof6>,
): FlatHolds {
  const given = new Set(
    [...supports]
      .filter(([, dofs]) =>
        DOF_NAMES.some((d) => dofs[d].condition_type !== "Free"),
      )
      .map(([node]) => node),
  );
  const found = jointsOf(places, members, (node) => given.has(node));
  const { around, hanging, turn, joined, inLine } = found;

  const goesStraightOn = (node: number) => {
    const near = joined(node);
    if (near.length !== 2) return false;
    const [[from], [to]] = near;
    const { cos, sin } = turn(from, node, to);
    return (
      cos > 0 &&
      sin <= KINK &&
      near.every(([, there]) => there.some((m) => turnsWith(m, node)))
    );
  };
  const loose = new Set(
    [...around.keys()].filter(
      (node) => hanging.has(node) || (!given.has(node) && goesStraightOn(node)),
    ),
  );

  const far = (one: number, other: number) => {
    const [[x, y], [u, v]] = [places[one - 1], places[other - 1]];
    return Math.hypot(u - x, v - y);
  };
  const frames = framed(found);
  const bodyOf = bodiesOf(members, given);
  /** The turn that members bending sideways there ask for, and whether it can be let go. */
  const turnAt = (node: number) => {
    const { nodes, supports: count } = bodyOf(node);
    // Two supports on one rigid member hold its turn between them.
    const isFixed = supports.get(node)?.RZ.condition_type === "Fixed";
    if (isFixed || count > 1) return null;
    const bending = nodes.flatMap((one) =>
      joined(one)
        .flatMap(([, there]) => there)
        .filter((m) => m.type === "Normal" && turnsWith(m, one)),
    );
    if (!bending.some((m) => m.bendsSideways || !frames.has(node))) return null;
    // What is the turn of a beam is the twist of a column.
    const [about, ...others] = new Set(bending.map(turnOf));
    // Another joint of a rigid member would swing out of the plane with it.
    const axis = about === "RX" ? 1 : 0;
    const swings = nodes.some(
      (one) =>
        !loose.has(one) &&
        Math.abs(places[one - 1][axis] - places[node - 1][axis]) >
          KINK * far(one, node),
    );
    return { about, isLetGo: others.length === 0 && !swings };
  };
  const joints: number[] = [];
  const unused: string[] = [];
  let letGo = loose.size > 0;
  for (const node of new Set([...given, ...around.keys()])) {
    // The solver takes a second hold on a rigid body for a mechanism.
    const body = bodyOf(node);
    if (loose.has(node) || (body.isHeld && !given.has(node))) continue;
    body.isHeld = true;

    const dofs =
      supports.get(node) ??
      (Object.fromEntries(DOF_NAMES.map((d) => [d, FREE()])) as Dof6);
    const turn = turnAt(node);
    const near = around.get(node)!.size;
    const isSaid =
      given.has(node) && (near === 1 || dofs.Z.condition_type !== "Free");
    if (near > 0 && (!isSaid || turn?.isLetGo === false)) joints.push(node);
    for (const d of ["Z", "RX", "RY"] as const) {
      const was = dofs[d];
      if (turn?.isLetGo && d === turn.about && was.condition_type !== "Fixed") {
        letGo = true;
        continue;
      }
      if (was.condition_type === "Spring")
        unused.push(`${d} at node ${node} (${was.stiffness})`);
      dofs[d] = FIXED();
    }
    supports.set(node, dofs);
  }

  // In a member set that is one line the checks count no support past a free end,
  // no twist held at a hinge, and at a slope none where the support lets RY go:
  // three bays of hinged beams read 2.596 for 1.042.
  const restraints: FlatHolds["restraints"] = new Map();
  const heldAt = (node: number, r: "" | "R") =>
    (["X", "Y", "Z"] as const).map(
      (d) => supports.get(node)?.[`${r}${d}`].condition_type === "Fixed",
    );
  const apart = rolledApart(found, members);
  /**
   * The checks count what is said of y for the y of every member in the line. Where
   * those differ, only what holds both ways across says something of either.
   */
  const holdsAlong = (node: number, m: FlatMember, axis: 1 | 2) =>
    (apart.has(m) ? [1, 2] : [axis]).every((k) =>
      holds(m.axes[k], heldAt(node, "")),
    );
  const freeEnd = freeEnds(found, (node, to, axis) =>
    holdsAlong(node, around.get(node)!.get(to)![0], axis),
  );
  /**
   * Past its last hold a beam is a cantilever. In compression that buckles along
   * with the bay behind it, so a hold sideways counts from twice as far from the
   * free end on: the engine's own measure for a long set. With no free end the
   * checks read those from the support, also when the member is turned later.
   */
  const countsSideways = (node: number, { tip, last }: FreeEnd, axis: 1 | 2) =>
    far(node, tip) >= 2 * far(last[axis - 1] ?? node, tip) * (1 - 1e-9);
  for (const [node, near] of around) {
    const dofs = supports.get(node);
    if (!dofs || loose.has(node)) continue;
    const turned = heldAt(node, "R");
    const beside = inLine(node);
    const along = beside.flatMap((to) => near.get(to)!);
    const hasHinge = along.some((m) => isHinged(m, node));
    // At a hinge between two beams nothing is known to hold it.
    if (hasHinge && near.size === 2 && !given.has(node)) continue;
    const ends = beside.flatMap((to) => freeEnd(node, to) ?? []);
    const isUnseen =
      hasHinge ||
      ends.length > 0 ||
      along.some((m) => !holds(m.axes[0], turned));
    if (!isUnseen) continue;
    const here = [...near.values()].flat();
    for (const set of new Set(along.map((m) => m.set))) {
      const own = here.filter((m) => m.set === set);
      if (!own.every((m) => dofs[twistOf(m)].condition_type === "Fixed"))
        continue;
      const isStated = (axis: 1 | 2) =>
        ends.length > 0 &&
        own.every((m) => holdsAlong(node, m, axis)) &&
        ends.every((end) => countsSideways(node, end, axis));
      if (!restraints.has(set)) restraints.set(set, []);
      restraints.get(set)!.push({
        node_id: node,
        restrains_local_y: isStated(1),
        restrains_local_z: isStated(2),
        restrains_torsion: true,
      });
    }
  }

  const splits = [...loose].filter((node) => {
    const along = inLine(node).flatMap((to) => around.get(node)!.get(to)!);
    return along.some(
      ({ set, section }) =>
        set !== along[0].set && section === along[0].section,
    );
  });
  const inOrder = (nodes: number[]) => nodes.sort((a, b) => a - b);
  return {
    ...{ joints: inOrder(joints), splits: inOrder(splits) },
    ...{ unused, letGo, restraints },
  };
}
