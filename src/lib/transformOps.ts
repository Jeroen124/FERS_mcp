/**
 * Pure transform operations on FERS model data.
 * All functions return a new FERS object — no mutation.
 *
 * Nodes are the single source of truth on `data.model.nodes`; members are the
 * single source of truth on `data.model.members` and reference nodes by
 * `start_node_id` / `end_node_id`. A `MemberSet` references its members by
 * `member_ids` (it no longer nests member objects).
 */
import type FERS from "~/types/extendedFERS";
import { type Member, type MemberSet, type Node, MemberType } from "~/types";
import { underHolding } from "./heldSideways";
import { renameInRequests, withoutJointsOn } from "./memberNames";
import { setOfCopies, setsApart, withSetsOfCopies } from "./memberSets";
import { withNewMembers } from "./newMembers";
import { closeNodeGaps, mapNodeNumbers } from "./nodeNumbers";
import { withMovedNodes } from "./surfaceLoads";
import { withoutTargets } from "./temperatureLoads";
import {
  withModel,
  withAnalysis,
  withWorkspace,
  getNodes,
  getMembers,
  getMemberSets,
  getEntityGroups,
  getImperfectionCases,
  memberIndex,
} from "./modelTree";

// ─── ID helpers ─────────────────────────────────────────────────────────────

export function maxNodeId(data: FERS): number {
  const nodes = getNodes(data);
  return nodes.length ? Math.max(...nodes.map((n) => n.id)) : 0;
}

export function maxMemberId(data: FERS): number {
  const members = getMembers(data);
  return members.length ? Math.max(...members.map((m) => m.id)) : 0;
}

/** Collect the unique node IDs that belong to the given member IDs. */
export function nodeIdsForMembers(
  data: FERS,
  memberIds: Set<number>,
): Set<number> {
  const result = new Set<number>();
  getMembers(data).forEach((m) => {
    if (memberIds.has(m.id)) {
      result.add(m.start_node_id);
      result.add(m.end_node_id);
    }
  });
  return result;
}

/** Find the raw node object by ID. */
export function findNode(data: FERS, nodeId: number): Node | null {
  return getNodes(data).find((n) => n.id === nodeId) ?? null;
}

// ════════════════════════════════════════════════════════════════════════════
// MEMBERS
// ════════════════════════════════════════════════════════════════════════════

/**
 * The model with the given members copied once for each of `onNodes`: the copies of
 * their nodes, by the number of the original. The members go in the sets of their
 * originals or, for a set in `apart`, in a copy of it.
 */
export function withMemberCopies(
  data: FERS,
  memberIds: Set<number>,
  onNodes: Map<number, Node>[],
  apart = setsApart(data),
): FERS {
  const originals = getMembers(data).filter((m) => memberIds.has(m.id));
  let nextId = maxMemberId(data) + 1;
  const copies = onNodes.map((nodes) => {
    const idOf = new Map(originals.map((m) => [m.id, nextId++]));
    const nodeOf = (id: number) => nodes.get(id)?.id ?? id;
    return {
      nodes,
      members: new Map(
        originals.map((m): [number, Member] => [
          m.id,
          {
            ...m,
            id: idOf.get(m.id)!,
            start_node_id: nodeOf(m.start_node_id),
            end_node_id: nodeOf(m.end_node_id),
            // Its partner in a check, where that is copied along.
            ...(m.reference_member != null && {
              reference_member:
                idOf.get(m.reference_member) ?? m.reference_member,
            }),
            ...(m.reference_node != null && {
              reference_node: nodeOf(m.reference_node),
            }),
          },
        ]),
      ),
    };
  });
  return withSetsOfCopies(
    withModel(data, {
      nodes: [
        ...getNodes(data),
        ...copies.flatMap(({ nodes }) => [...nodes.values()]),
      ],
      members: [
        ...getMembers(data),
        ...copies.flatMap(({ members }) => [...members.values()]),
      ],
    }),
    copies,
    apart,
  );
}

/** Duplicate the selected members at an offset, on new nodes. */
export const copyMembers = (
  data: FERS,
  memberIds: number[],
  dx: number,
  dy: number,
  dz: number,
  apart?: Set<number>,
): FERS => patternMembers(data, memberIds, 1, dx, dy, dz, apart);

/**
 * The set without the members in `removed`, nor what it says of a node where no
 * member of it is left.
 */
export function setWithout(
  set: MemberSet,
  removed: Set<number>,
  members: Map<number, Member>,
): MemberSet {
  const member_ids = (set.member_ids ?? []).filter((id) => !removed.has(id));
  if (member_ids.length === set.member_ids?.length)
    return { ...set, member_ids };
  const nodes = member_ids.flatMap((id) => {
    const m = members.get(id);
    return m ? [m.start_node_id, m.end_node_id] : [];
  });
  return setOfCopies(
    set,
    set.id,
    member_ids,
    new Map(nodes.map((id) => [id, { id }])),
  );
}

/**
 * Remove members and every reference to them, so nothing points at a member
 * that is gone: the loads on them go with them, sets and groups drop their
 * ids (a set left empty goes too, as do the `setIds` given), so do the result
 * requests and the joints at their ends, a restraint goes when no member of its set is left at its node, and
 * a member that took its orientation from one of them no longer names it.
 */
function withoutMembers(
  data: FERS,
  removed: Set<number>,
  setIds: Set<number> = new Set(),
): FERS {
  if (removed.size === 0 && setIds.size === 0) return data;
  const onRemoved = (l: { member: number }) => removed.has(l.member);
  const unless = (gone: Set<number>) => (id: number) =>
    gone.has(id) ? [] : [id];
  const member_sets = getMemberSets(data)
    .filter((set) => !setIds.has(set.id))
    .map((set) => setWithout(set, removed, memberIndex(data)))
    .filter((set) => set.member_ids.length > 0);
  const setsLeft = new Set(member_sets.map((s) => s.id));
  const goneSets = new Set(
    getMemberSets(data)
      .map((s) => s.id)
      .filter((id) => !setsLeft.has(id)),
  );
  let next = withModel(data, {
    members: getMembers(data)
      .filter((m) => !removed.has(m.id))
      .map((m) =>
        m.reference_member != null && removed.has(m.reference_member)
          ? { ...m, reference_member: null }
          : m,
      ),
    member_sets,
  });
  next = withoutJointsOn(
    renameInRequests(next, unless(removed), unless(goneSets)),
    removed,
  );
  const cases = data.analysis?.load_cases;
  if (cases?.length) {
    next = withAnalysis(next, {
      load_cases: cases.map((lc) => ({
        ...lc,
        distributed_loads: (lc.distributed_loads ?? []).filter(
          (l) => !onRemoved(l),
        ),
        member_point_loads: (lc.member_point_loads ?? []).filter(
          (l) => !onRemoved(l),
        ),
        member_point_moments: (lc.member_point_moments ?? []).filter(
          (l) => !onRemoved(l),
        ),
        ...(lc.temperature_loads && {
          temperature_loads: withoutTargets(lc.temperature_loads, {
            members: removed,
            sets: goneSets,
          }),
        }),
      })),
    });
  }
  // An imperfection of a set that is gone goes with it: the solver refuses one
  // that names a missing set.
  const imperfections = getImperfectionCases(data);
  if (goneSets.size > 0 && imperfections.length > 0) {
    next = withAnalysis(next, {
      imperfection_cases: imperfections.map((c) => ({
        ...c,
        translation_imperfections: (c.translation_imperfections ?? []).flatMap(
          (t) => {
            const memberset_ids = t.memberset_ids.filter(
              (id) => !goneSets.has(id),
            );
            return memberset_ids.length > 0 ? [{ ...t, memberset_ids }] : [];
          },
        ),
      })),
    });
  }
  const groups = getEntityGroups(data);
  if (
    groups.some(
      (g) =>
        g.member_ids?.some((id) => removed.has(id)) ||
        g.member_set_ids?.some((id) => goneSets.has(id)),
    )
  ) {
    next = withWorkspace(next, {
      entity_groups: groups.map((g) => ({
        ...g,
        ...(g.member_ids && {
          member_ids: g.member_ids.filter((id) => !removed.has(id)),
        }),
        ...(g.member_set_ids && {
          member_set_ids: g.member_set_ids.filter((id) => !goneSets.has(id)),
        }),
      })),
    });
  }
  return next;
}

/** Delete the given members and every reference to them (see withoutMembers). */
export function deleteMembers(data: FERS, memberIds: number[]): FERS {
  return withoutMembers(data, new Set(memberIds));
}

// ════════════════════════════════════════════════════════════════════════════
// MEMBER SETS
// ════════════════════════════════════════════════════════════════════════════

const membersIn = (data: FERS, setIds: number[]): number[] =>
  getMemberSets(data)
    .filter((s) => setIds.includes(s.id))
    .flatMap((s) => s.member_ids ?? []);

/**
 * The model with exactly these members in set `setId`. They leave the sets they
 * were in, as the solver reads the first one that lists a member. Only a set that
 * holds members sideways lies on top of the others: a member is in one of each.
 * What is left without members stays, for what looks at it: a check says so.
 */
export function putInSet(data: FERS, setId: number, ids: number[]): FERS {
  const its = new Set(ids);
  const members = memberIndex(data);
  const { bare } = underHolding(data, data);
  const below = new Set(getMemberSets(bare).map((set) => set.id));
  const sets = getMemberSets(data).map((set) => {
    if (set.id === setId) {
      const gone = (set.member_ids ?? []).filter((id) => !its.has(id));
      const left = setWithout(set, new Set(gone), members);
      return { ...left, member_ids: [...its] };
    }
    return below.has(set.id) === below.has(setId)
      ? setWithout(set, its, members)
      : set;
  });
  const isOnTop = (set: MemberSet) =>
    !below.has(set.id) && set.member_ids.some((id) => its.has(id));
  return withModel(data, {
    member_sets: [
      ...sets.filter(isOnTop),
      ...sets.filter((set) => !isOnTop(set)),
    ],
  });
}

/** Take the given member sets apart: their members stay, in no set. */
export const dissolveMemberSets = (data: FERS, setIds: number[]): FERS =>
  withoutMembers(data, new Set(), new Set(setIds));

/** Delete the given member sets entirely, along with the members they own. */
export function deleteMemberSets(data: FERS, setIds: number[]): FERS {
  return withoutMembers(
    data,
    new Set(membersIn(data, setIds)),
    new Set(setIds),
  );
}

// ════════════════════════════════════════════════════════════════════════════
// NODES
// ════════════════════════════════════════════════════════════════════════════

/**
 * Move the given nodes in `model.nodes`. Connected members stretch accordingly
 * since they reference these nodes by id, and surface loads go along.
 */
export function moveNodes(
  data: FERS,
  nodeIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  const idSet = new Set(nodeIds);
  return withMovedNodes(
    data,
    getNodes(data).map((n) =>
      idSet.has(n.id) ? { ...n, X: n.X + dx, Y: n.Y + dy, Z: n.Z + dz } : n,
    ),
  );
}

/**
 * Create new copies of the given nodes at an offset, appended to `model.nodes`.
 * They are unconnected until used by a member.
 */
export function copyNodes(
  data: FERS,
  nodeIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  let nextId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  for (const nodeId of nodeIds) {
    const src = findNode(data, nodeId);
    if (src) {
      newNodes.push({
        ...src,
        id: nextId++,
        X: src.X + dx,
        Y: src.Y + dy,
        Z: src.Z + dz,
      });
    }
  }
  return withModel(data, { nodes: [...getNodes(data), ...newNodes] });
}

// ════════════════════════════════════════════════════════════════════════════
// PATTERN (linear array)
// ════════════════════════════════════════════════════════════════════════════

/**
 * Create `count` copies of the selected members.
 * Copy i is offset from the originals by i*(dx, dy, dz).
 */
export function patternMembers(
  data: FERS,
  memberIds: number[],
  count: number,
  dx: number,
  dy: number,
  dz: number,
  apart?: Set<number>,
): FERS {
  const ids = new Set(memberIds);
  const onThem = nodeIdsForMembers(data, ids);
  const nodes = getNodes(data).filter((n) => onThem.has(n.id));
  let nextId = maxNodeId(data) + 1;
  const onNodes = Array.from(
    { length: count },
    (_, i) =>
      new Map(
        nodes.map((n): [number, Node] => [
          n.id,
          {
            ...n,
            id: nextId++,
            X: n.X + dx * (i + 1),
            Y: n.Y + dy * (i + 1),
            Z: n.Z + dz * (i + 1),
          },
        ]),
      ),
  );
  return withMemberCopies(data, ids, onNodes, apart);
}

/**
 * Create `count` copies of the selected member sets, each as a new set.
 * Copy i is offset from the originals by i*(dx, dy, dz).
 */
export const patternMemberSets = (
  data: FERS,
  setIds: number[],
  count: number,
  dx: number,
  dy: number,
  dz: number,
): FERS =>
  patternMembers(
    data,
    membersIn(data, setIds),
    count,
    dx,
    dy,
    dz,
    new Set([...setsApart(data), ...setIds]),
  );

/**
 * Create `count` copies of the selected nodes (appended to `model.nodes`).
 * Copy i is offset from the originals by i*(dx, dy, dz).
 */
export function patternNodes(
  data: FERS,
  nodeIds: number[],
  count: number,
  dx: number,
  dy: number,
  dz: number,
): FERS {
  let result = data;
  for (let i = 1; i <= count; i++) {
    result = copyNodes(result, nodeIds, dx * i, dy * i, dz * i);
  }
  return result;
}

/**
 * Add a node at the given model-unit coordinates to `model.nodes`.
 * Returns the updated data and the new node's id.
 */
export function addNode(
  data: FERS,
  x: number,
  y: number,
  z: number,
): { data: FERS; nodeId: number } {
  const nodeId = maxNodeId(data) + 1;
  const newNode: Node = { id: nodeId, X: x, Y: y, Z: z };
  return {
    data: withModel(data, { nodes: [...getNodes(data), newNode] }),
    nodeId,
  };
}

/**
 * Add a member between two existing nodes (by id), see withNewMembers.
 * Returns the updated data and member id.
 */
export function addMember(
  data: FERS,
  startNodeId: number,
  endNodeId: number,
  fields: Partial<Member> = {},
): { data: FERS; memberId: number } {
  const startNode = findNode(data, startNodeId);
  const endNode = findNode(data, endNodeId);
  if (!startNode || !endNode) return { data, memberId: -1 };

  const memberId = maxMemberId(data) + 1;
  const newMember: Member = {
    id: memberId,
    start_node_id: startNodeId,
    end_node_id: endNodeId,
    section: data.model.sections[0]?.id ?? null,
    rotation_angle: 0,
    classification: "",
    weight: 0,
    member_type: MemberType.Normal,
    ...fields,
  };

  return { data: withNewMembers(data, [newMember]), memberId };
}

/**
 * Delete the given nodes and what stands on them: a member that starts or ends
 * at one, and the loads, masses, restraints and plates there. The nodes after
 * them move up, so the numbers stay without a gap.
 */
export function deleteNodes(data: FERS, nodeIds: number[]): FERS {
  const gone = new Set(nodeIds);
  const onThem = getMembers(data)
    .filter((m) => gone.has(m.start_node_id) || gone.has(m.end_node_id))
    .map((m) => m.id);
  const left = withoutMembers(data, new Set(onThem));
  return closeNodeGaps(
    withModel(
      mapNodeNumbers(left, (id) => (gone.has(id) ? null : id)),
      { nodes: getNodes(data).filter((n) => !gone.has(n.id)) },
    ),
  );
}
