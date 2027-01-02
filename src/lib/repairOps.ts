/**
 * Model repair operations (pure — return a new FERS).
 *
 *   mergeNodes              — unify coincident nodes and all that stands on them.
 *   mergeOverlappingMembers — unify members on the same nodes, loads included.
 *   intersectMembers        — add a node at crossing members and split both.
 *   splitMember             — split one member into pieces.
 *
 * Nodes live on `data.nodes`; members reference them by id. Coordinates are
 * resolved through a node-id → Node map. ID assignment mirrors `transformOps.ts`.
 */
import type FERS from "~/types/extendedFERS";
import type { Member, Node } from "~/types";
import {
  deleteMembers,
  maxNodeId,
  maxMemberId,
  findNode,
} from "~/lib/transformOps";
import {
  withModel,
  getNodes,
  getMembers,
  getMemberSets,
} from "~/lib/modelTree";
import {
  handOver,
  lyingOn,
  type Piece,
  type Pieces,
  replaceMembers,
} from "~/lib/memberPieces";
import { withBeamsThatGoOn } from "~/lib/beamsGoOn";
import { leaningSets, renameSelected } from "~/lib/memberNames";
import { beamsInParts } from "~/lib/memberSets";
import { closeNodeGaps, mapNodeNumbers } from "~/lib/nodeNumbers";
import { jointSupport } from "~/lib/supportUnion";
import {
  closestBetweenSegments,
  distance,
  lerp,
  type Vec3,
} from "~/lib/geometry";

export const DEFAULT_TOL = 1e-3;

function coordKey(n: Vec3, tol: number): string {
  return `${Math.round(n.X / tol)}|${Math.round(n.Y / tol)}|${Math.round(
    n.Z / tol,
  )}`;
}

/** node id → Node lookup over `model.nodes`. */
function nodeCoordMap(data: FERS): Map<number, Node> {
  const m = new Map<number, Node>();
  getNodes(data).forEach((n) => {
    if (!m.has(n.id)) m.set(n.id, n);
  });
  return m;
}

// ── Merge nodes ──────────────────────────────────────────────────────────────

export interface NodeMerge {
  data: FERS;
  /** How many nodes went into another. */
  merged: number;
  /** Nodes, as numbered in `data`, where supports met that one cannot simply stand for. */
  supportsToCheck: number[];
  /** Nodes, as numbered in `data`, that others went into. */
  joints: number[];
}

/**
 * Merge coincident nodes (within `tol`). When `nodeIds` is given only those are
 * considered; otherwise the whole model is scanned. The lowest id in each
 * coincident group survives and takes over what stood on the others, their
 * supports included.
 */
export function mergeNodes(
  data: FERS,
  nodeIds: number[] | null,
  tol = DEFAULT_TOL,
): NodeMerge {
  const scope = nodeIds?.length ? new Set(nodeIds) : null;
  const merge = mergeInto(
    data,
    coincidentNodes(
      getNodes(data).filter((n) => !scope || scope.has(n.id)),
      tol,
    ),
  );
  return {
    ...merge,
    data: withBeamsThatGoOn(data, merge.data, new Set(merge.joints)),
  };
}

/** Each node that `into` lists goes into the one it names, which stays. */
export function mergeInto(data: FERS, into: Map<number, number>): NodeMerge {
  if (into.size === 0)
    return { data, merged: 0, supportsToCheck: [], joints: [] };

  const joining = new Map<number, Node[]>();
  for (const node of getNodes(data)) {
    const id = into.get(node.id);
    if (id != null) joining.set(id, [...(joining.get(id) ?? []), node]);
  }

  let next = data;
  const nodes: Node[] = [];
  const toCheck: number[] = [];
  const joints: number[] = [];
  for (const node of getNodes(data)) {
    if (into.has(node.id)) continue;
    if (joining.has(node.id)) joints.push(nodes.length);
    const support = jointSupport(
      next,
      [node, ...(joining.get(node.id) ?? [])].map((n) => n.nodal_support),
    );
    next = support.data;
    if (support.toCheck) toCheck.push(nodes.length);
    nodes.push(
      joining.has(node.id) && support.supportId !== null
        ? { ...node, nodal_support: support.supportId }
        : node,
    );
  }

  next = mapNodeNumbers(withModel(next, { nodes }), (id) => into.get(id) ?? id);
  // A member no longer than the tolerance starts and ends at one node now, and
  // the solver refuses it.
  const points = getMembers(next).filter(
    (m) => m.start_node_id === m.end_node_id,
  );
  next = closeNodeGaps(
    deleteMembers(
      next,
      points.map((m) => m.id),
    ),
  );
  const numberAt = (at: number) => getNodes(next)[at]!.id;
  return {
    data: next,
    merged: into.size,
    supportsToCheck: toCheck.map(numberAt),
    joints: joints.map(numberAt),
  };
}

const NEIGHBOURS = [-1, 0, 1].flatMap((x) =>
  [-1, 0, 1].flatMap((y) => [-1, 0, 1].map((z) => [x, y, z] as const)),
);

/**
 * Each node that sits on one with a lower id → that id. By distance: rounded to
 * the tolerance, 0.1365 and its copy at 0.13649999999999998 fall on either side
 * of a half and never meet.
 */
export function coincidentNodes(
  nodes: Node[],
  tol = DEFAULT_TOL,
): Map<number, number> {
  const into = new Map<number, number>();
  const cells = new Map<string, Node[]>();
  const cellAt = (v: number, step = 0) => Math.floor(v / tol) + step;
  for (const node of [...nodes].sort((a, b) => a.id - b.id)) {
    const { X, Y, Z } = node;
    const on = NEIGHBOURS.flatMap(
      ([x, y, z]) =>
        cells.get(`${cellAt(X, x)}|${cellAt(Y, y)}|${cellAt(Z, z)}`) ?? [],
    ).filter((n) => distance(n, node) <= tol);
    if (on.length > 0) {
      into.set(node.id, Math.min(...on.map((n) => n.id)));
      continue;
    }
    const cell = `${cellAt(X)}|${cellAt(Y)}|${cellAt(Z)}`;
    cells.set(cell, [...(cells.get(cell) ?? []), node]);
  }
  return into;
}

// ── Merge overlapping members ────────────────────────────────────────────────

export interface MemberMerge {
  data: FERS;
  /** How many members went, into another or because they had no length. */
  merged: number;
  /**
   * Members that lie on another and stayed: of another type (a cable in a beam
   * is no double), or in a set that an imperfection leans, and would lean
   * otherwise without it.
   */
  stayed: number[];
  /** As in a NodeMerge: the ends of the merged members are merged too. */
  supportsToCheck: number[];
}

interface Double {
  member: Member;
  on: Member;
  reversed: boolean;
}

/**
 * The members, those in a beam in parts first, by the number of its parts: of
 * two in one place the first stays, and a beam that lost a part would be checked
 * as a shorter one.
 */
function partsFirst(data: FERS): Member[] {
  const inParts = beamsInParts(data);
  const parts = new Map(
    getMemberSets(data)
      .filter((s) => inParts.has(s.id))
      .flatMap((s) => s.member_ids.map((id) => [id, s.member_ids.length])),
  );
  const partsOf = (m: Member) => parts.get(m.id) ?? 0;
  return [...getMembers(data)].sort((a, b) => partsOf(b) - partsOf(a));
}

/**
 * `place` is the same for two members that lie on each other, either way round.
 * Side by side on the same nodes, they differ in their end offsets.
 */
export function placeOf(
  m: Member,
  tol = DEFAULT_TOL,
  nodeOf = (id: number) => id,
): { start: string; place: string } {
  const start = `${nodeOf(m.start_node_id)} ${coordKey(offsetAt(m, 0), tol)}`;
  const end = `${nodeOf(m.end_node_id)} ${coordKey(offsetAt(m, 1), tol)}`;
  return { start, place: [start, end].sort().join("#") };
}

/**
 * The members of no length, those that lie on another one of their type from
 * end to end and can go, and those that lie on another and stay.
 */
function overlapsIn(data: FERS, tol: number) {
  const nodes = nodeCoordMap(data);
  const into = coincidentNodes(getNodes(data), tol);
  const nodeOf = (id: number) => into.get(id) ?? id;
  const at = new Map<string, { member: Member; start: string }[]>();
  const points: Member[] = [];
  const doubles: Double[] = [];
  const others: Member[] = [];
  for (const m of partsFirst(data)) {
    const [a, b] = [nodeOf(m.start_node_id), nodeOf(m.end_node_id)];
    if (!nodes.has(a) || !nodes.has(b)) continue;
    if (a === b) {
      points.push(m);
      continue;
    }
    const { start, place } = placeOf(m, tol, nodeOf);
    const there = at.get(place) ?? [];
    const on = there.find((t) => t.member.member_type === m.member_type);
    if (on) {
      doubles.push({
        member: m,
        on: on.member,
        reversed: start !== on.start,
      });
      continue;
    }
    if (there.length > 0) others.push(m);
    at.set(place, [...there, { member: m, start }]);
  }

  // An imperfection leans a set from where its first member starts. A double in
  // it goes when the set has the other as well, and leans the same without it.
  const leaning = leaningSets(data);
  const leaningWith = getMemberSets(data).filter((s) => leaning.has(s.id));
  const isDouble = new Set(doubles.map((d) => d.member.id));
  const startOf = new Map(
    getMembers(data).map((m) => [m.id, nodeOf(m.start_node_id)]),
  );
  const canGo = ({ member, on }: Double) =>
    leaningWith.every(({ member_ids: ids }) => {
      if (!ids.includes(member.id)) return true;
      const start = ids.slice(0, ids.findIndex((id) => !isDouble.has(id)) + 1);
      return (
        ids.includes(on.id) &&
        (ids[0] !== member.id ||
          start.every((id) => startOf.get(id) === startOf.get(member.id)))
      );
    });
  return {
    nodes,
    nodeOf,
    points,
    going: doubles.filter(canGo),
    staying: [
      ...others,
      ...doubles.filter((d) => !canGo(d)).map((d) => d.member),
    ],
  };
}

/** The members that merging takes out for the ones they lie on. */
export const doublesIn = (data: FERS, tol = DEFAULT_TOL) =>
  overlapsIn(data, tol).going.map(({ member, on }) => ({
    member: member.id,
    on: on.id,
  }));

/**
 * Drop zero-length members, and every member that lies on another one from end
 * to end: that one takes over its loads and its names.
 */
export function mergeOverlappingMembers(
  data: FERS,
  tol = DEFAULT_TOL,
): MemberMerge {
  // The ends first: a double can stand on nodes of its own in the same place,
  // and would leave the members beside it there loose.
  const found = overlapsIn(data, tol);
  const ends = [
    ...found.points,
    ...found.going.flatMap(({ member, on }) => [member, on]),
  ].flatMap((m) => [m.start_node_id, m.end_node_id]);
  const joined =
    ends.length > 0
      ? mergeNodes(data, [...ends, ...ends.map(found.nodeOf)], tol)
      : { data, supportsToCheck: [] };

  const { nodes, points, going, staying } = overlapsIn(joined.data, tol);
  const gone = new Set(
    [...points, ...going.map((d) => d.member)].map((m) => m.id),
  );
  // A set that is left empty goes too. What named it names the sets of the
  // members that stay in its place.
  const sets = getMemberSets(joined.data);
  const setsOf = (id: number) => {
    const ids = sets.find((s) => s.id === id)?.member_ids ?? [];
    if (ids.some((m) => !gone.has(m))) return [id];
    const on = going
      .filter((d) => ids.includes(d.member.id))
      .map((d) => d.on.id);
    const theirs = sets.filter((s) => s.member_ids.some((m) => on.includes(m)));
    return theirs.length > 0 ? theirs.map((s) => s.id) : [id];
  };
  const pieces: Pieces = new Map(
    going.map(({ member, on, reversed }) => [
      member.id,
      [lyingOn(member, on, reversed, nodes)],
    ]),
  );
  const next =
    gone.size > 0
      ? deleteMembers(
          renameSelected(handOver(joined.data, pieces), (id) => [id], setsOf),
          [...gone],
        )
      : joined.data;
  return {
    data: next,
    merged: getMembers(data).length - getMembers(next).length,
    stayed: staying.map((m) => m.id),
    supportsToCheck: joined.supportsToCheck,
  };
}

// ── Split helpers ────────────────────────────────────────────────────────────

export interface Cut {
  t: number;
  node: Node;
}

/** How far the member lies from its node line, `t` along it. */
function offsetAt({ start_offset: a, end_offset: b }: Member, t: number): Vec3 {
  const at = (from = 0, to = 0) => from + (to - from) * t;
  return { X: at(a?.X, b?.X), Y: at(a?.Y, b?.Y), Z: at(a?.Z, b?.Z) };
}

/** A member as a chain of members through the given cut nodes. */
export function chainMembers(
  member: Member,
  cuts: Cut[],
  nextMemberId: () => number,
): Piece[] {
  const stops = [
    { t: 0, id: member.start_node_id },
    ...cuts.map(({ t, node }) => ({ t, id: node.id })),
    { t: 1, id: member.end_node_id },
  ].sort((a, b) => a.t - b.t);
  const eccentric = member.start_offset != null || member.end_offset != null;
  return stops.slice(1).map((end, i) => {
    const start = stops[i]!;
    const last = i === stops.length - 2;
    return {
      from: start.t,
      to: end.t,
      member: {
        ...member,
        id: nextMemberId(),
        start_node_id: start.id,
        end_node_id: end.id,
        // Only the outer ends keep the original hinges.
        start_hinge: i === 0 ? member.start_hinge : null,
        end_hinge: last ? member.end_hinge : null,
        // A cut lies as far off the node line as the member does there, or the
        // pieces would bend towards it.
        ...(eccentric && {
          start_offset: offsetAt(member, start.t),
          end_offset: offsetAt(member, end.t),
        }),
        ...(member.unstretched_length != null && {
          unstretched_length: member.unstretched_length * (end.t - start.t),
        }),
      },
    };
  });
}

export type SplitBy =
  | { kind: "segments"; count: number }
  | { kind: "fraction"; t: number }
  | { kind: "node"; nodeId: number };

/** Split a single member. Returns unchanged data when the split is degenerate. */
export function splitMember(data: FERS, memberId: number, by: SplitBy): FERS {
  const coords = nodeCoordMap(data);
  let nextNodeId = maxNodeId(data) + 1;
  let nextMemberId = maxMemberId(data) + 1;
  const allocMember = () => nextMemberId++;
  const newNodes: Node[] = [];

  const m = getMembers(data).find((x) => x.id === memberId);
  if (!m) return data;
  const a = coords.get(m.start_node_id);
  const b = coords.get(m.end_node_id);
  if (!a || !b) return data;

  let cuts: Cut[] = [];
  if (by.kind === "segments") {
    const n = Math.max(2, Math.floor(by.count));
    for (let i = 1; i < n; i++) {
      const t = i / n;
      const node = makeNode(nextNodeId++, lerp(a, b, t));
      newNodes.push(node);
      cuts.push({ t, node });
    }
  } else if (by.kind === "fraction") {
    const t = by.t;
    if (t > 1e-6 && t < 1 - 1e-6) {
      const node = makeNode(nextNodeId++, lerp(a, b, t));
      newNodes.push(node);
      cuts = [{ t, node }];
    }
  } else {
    const src = findNode(data, by.nodeId);
    if (src) {
      const t = projectParam(src, a, b);
      if (t > 1e-6 && t < 1 - 1e-6) cuts = [{ t, node: src }];
    }
  }
  if (cuts.length === 0) return data;

  return replaceMembers(
    withModel(data, { nodes: [...getNodes(data), ...newNodes] }),
    new Map([[memberId, chainMembers(m, cuts, allocMember)]]),
  );
}

function makeNode(id: number, p: Vec3): Node {
  return { id, X: p.X, Y: p.Y, Z: p.Z };
}

function projectParam(p: Vec3, a: Vec3, b: Vec3): number {
  const abx = b.X - a.X,
    aby = b.Y - a.Y,
    abz = b.Z - a.Z;
  const len2 = abx * abx + aby * aby + abz * abz;
  if (len2 < 1e-12) return -1;
  return ((p.X - a.X) * abx + (p.Y - a.Y) * aby + (p.Z - a.Z) * abz) / len2;
}

// ── Intersect members ────────────────────────────────────────────────────────

/**
 * Find crossing members (within `tol`) among `memberIds` (or all members) and
 * add a shared node at each crossing, splitting both members so they connect.
 */
export function intersectMembers(
  data: FERS,
  memberIds: number[] | null,
  tol = DEFAULT_TOL,
): FERS {
  const filter = memberIds && memberIds.length ? new Set(memberIds) : null;
  const coords = nodeCoordMap(data);

  // Flat list of candidate members with their resolved endpoints.
  const located: { member: Member; a: Node; b: Node }[] = [];
  getMembers(data).forEach((member) => {
    if (filter && !filter.has(member.id)) return;
    const a = coords.get(member.start_node_id);
    const b = coords.get(member.end_node_id);
    if (a && b) located.push({ member, a, b });
  });

  let nextNodeId = maxNodeId(data) + 1;
  const nodeByCoord = new Map<string, Node>();
  const newNodes: Node[] = [];
  const cutsByMember = new Map<number, Cut[]>();

  const addCut = (memberId: number, t: number, node: Node) => {
    const arr = cutsByMember.get(memberId);
    if (arr) {
      if (!arr.some((c) => Math.abs(c.t - t) < 1e-6)) arr.push({ t, node });
    } else cutsByMember.set(memberId, [{ t, node }]);
  };

  for (let i = 0; i < located.length; i++) {
    for (let j = i + 1; j < located.length; j++) {
      const li = located[i]!;
      const lj = located[j]!;
      // Skip members that already share a node.
      const ids = new Set([
        li.member.start_node_id,
        li.member.end_node_id,
        lj.member.start_node_id,
        lj.member.end_node_id,
      ]);
      if (ids.size < 4) continue;

      const c = closestBetweenSegments(li.a, li.b, lj.a, lj.b);
      if (c.distance > tol) continue;
      if (c.s <= 1e-6 || c.s >= 1 - 1e-6) continue;
      if (c.t <= 1e-6 || c.t >= 1 - 1e-6) continue;

      const mid: Vec3 = {
        X: (c.point1.X + c.point2.X) / 2,
        Y: (c.point1.Y + c.point2.Y) / 2,
        Z: (c.point1.Z + c.point2.Z) / 2,
      };
      const key = coordKey(mid, tol);
      let node = nodeByCoord.get(key);
      if (!node) {
        node = makeNode(nextNodeId++, mid);
        nodeByCoord.set(key, node);
        newNodes.push(node);
      }
      addCut(li.member.id, c.s, node);
      addCut(lj.member.id, c.t, node);
    }
  }

  if (cutsByMember.size === 0) return data;

  let nextMemberId = maxMemberId(data) + 1;
  const allocMember = () => nextMemberId++;
  const pieces: Pieces = new Map();
  for (const m of getMembers(data)) {
    const cuts = cutsByMember.get(m.id);
    if (cuts?.length) pieces.set(m.id, chainMembers(m, cuts, allocMember));
  }

  return replaceMembers(
    withModel(data, { nodes: [...getNodes(data), ...newNodes] }),
    pieces,
  );
}

export function nodesAreCoincident(
  a: Vec3,
  b: Vec3,
  tol = DEFAULT_TOL,
): boolean {
  return distance(a, b) <= tol;
}
