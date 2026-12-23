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
import { onOneLine, rowOnOneLine } from "./geometry";
import { nameNewSets, renameInRequests, renameMembers } from "./memberNames";
import { closeNodeGaps, mapNodeNumbers } from "./nodeNumbers";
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

export function maxMemberSetId(data: FERS): number {
  const sets = getMemberSets(data);
  return sets.length ? Math.max(...sets.map((s) => s.id)) : 0;
}

/**
 * The sets that are one straight beam in parts, and named: what a member
 * becomes when it is split. The solver measures a buckling length along such a
 * set only while it stays straight, and each part on its own after that, so a
 * member that is drawn, pasted or copied goes in another set.
 */
export function beamsInParts(data: FERS): Set<number> {
  const members = memberIndex(data);
  const named = getMemberSets(data).filter(
    (set) => set.classification && (set.member_ids?.length ?? 0) > 1,
  );
  if (named.length === 0) return new Set();
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const straight = named.filter((set) =>
    onOneLine(
      set.member_ids.flatMap((id) => {
        const m = members.get(id);
        return m ? [[m.start_node_id, m.end_node_id] as const] : [];
      }),
      (id) => nodes.get(id) ?? null,
    ),
  );
  return new Set(straight.map((set) => set.id));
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

// ─── Mirror helper ──────────────────────────────────────────────────────────

export type MirrorPlane = "XY" | "XZ" | "YZ";

function reflectCoords(
  x: number,
  y: number,
  z: number,
  plane: MirrorPlane,
): { X: number; Y: number; Z: number } {
  switch (plane) {
    case "XY":
      return { X: x, Y: y, Z: -z };
    case "XZ":
      return { X: x, Y: -y, Z: z };
    case "YZ":
      return { X: -x, Y: y, Z: z };
  }
}

// ════════════════════════════════════════════════════════════════════════════
// MEMBERS
// ════════════════════════════════════════════════════════════════════════════

/**
 * Translate all nodes that belong to the selected members.
 * Nodes shared with unselected members move too — keeps topology connected.
 */
export function moveMembers(
  data: FERS,
  memberIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  const idSet = new Set(memberIds);
  const affectedNodes = nodeIdsForMembers(data, idSet);
  return withModel(data, {
    nodes: getNodes(data).map((n) =>
      affectedNodes.has(n.id)
        ? { ...n, X: n.X + dx, Y: n.Y + dy, Z: n.Z + dz }
        : n,
    ),
  });
}

/** Copies of the given members on the copied nodes, by the id they are of. */
function memberCopies(
  data: FERS,
  idSet: Set<number>,
  nodeIdRemap: Map<number, number>,
): Map<number, Member> {
  let nextMemberId = maxMemberId(data) + 1;
  return new Map(
    getMembers(data)
      .filter((m) => idSet.has(m.id))
      .map((m) => [
        m.id,
        {
          ...m,
          id: nextMemberId++,
          start_node_id: nodeIdRemap.get(m.start_node_id) ?? m.start_node_id,
          end_node_id: nodeIdRemap.get(m.end_node_id) ?? m.end_node_id,
        },
      ]),
  );
}

/** What `set` says, for members on copies of its nodes. */
export function setOfCopies(
  set: MemberSet,
  id: number,
  memberIds: number[],
  nodeIdRemap: Map<number, number>,
): MemberSet {
  return {
    ...set,
    id,
    member_ids: memberIds,
    // A copied hinged set applies its hinge at the copy's own nodes, and a
    // restraint anywhere else the solver refuses.
    ...(set.scissor_hinge_nodes && {
      scissor_hinge_nodes: set.scissor_hinge_nodes.map(
        (node) => nodeIdRemap.get(node) ?? node,
      ),
    }),
    ...(set.buckling_restraints && {
      buckling_restraints: set.buckling_restraints.flatMap((r) => {
        const node_id = nodeIdRemap.get(r.node_id);
        return node_id == null ? [] : [{ ...r, node_id }];
      }),
    }),
  };
}

/**
 * Append member copies (with remapped node ids) to `model.members`, registering
 * each into the member sets of its original; parts of one beam make a beam of
 * their own (see beamsInParts), and so do copies that would make the set pass
 * for one (see rowOnOneLine). Shared by copy / mirror / pattern operations.
 */
function appendMemberCopies(
  data: FERS,
  idSet: Set<number>,
  newNodes: Node[],
  nodeIdRemap: Map<number, number>,
  inParts = beamsInParts(data),
): FERS {
  const copies = memberCopies(data, idSet, nodeIdRemap);
  const nodes = [...getNodes(data), ...newNodes];
  const members = [...getMembers(data), ...copies.values()];
  const nodeAt = new Map(nodes.map((n) => [n.id, n]));
  const endsOf = new Map(
    members.map((m) => [m.id, [m.start_node_id, m.end_node_id] as const]),
  );
  let nextSetId = maxMemberSetId(data) + 1;
  const newSetOf = new Map<number, number>();

  const next = withModel(data, {
    nodes,
    members,
    member_sets: getMemberSets(data).flatMap((set) => {
      const extra = (set.member_ids ?? []).flatMap(
        (id) => copies.get(id)?.id ?? [],
      );
      if (extra.length === 0) return [set];
      const all = [...set.member_ids, ...extra];
      const isRow = rowOnOneLine(
        all.flatMap((id) => (endsOf.has(id) ? [endsOf.get(id)!] : [])),
        (id) => nodeAt.get(id) ?? null,
      );
      if (!inParts.has(set.id) && !isRow) {
        return [{ ...set, member_ids: all }];
      }
      newSetOf.set(set.id, nextSetId);
      return [set, setOfCopies(set, nextSetId++, extra, nodeIdRemap)];
    }),
  });
  if (newSetOf.size === 0) return next;
  return renameMembers(
    next,
    (id) => [id],
    (id) => [id, ...(newSetOf.has(id) ? [newSetOf.get(id)!] : [])],
  );
}

/**
 * Duplicate the selected members at an offset.
 * Copies are registered into the same member sets as their originals; new nodes
 * are appended to `model.nodes`.
 */
export function copyMembers(
  data: FERS,
  memberIds: number[],
  dx: number,
  dy: number,
  dz: number,
  inParts = beamsInParts(data),
): FERS {
  const idSet = new Set(memberIds);
  const affectedNodes = nodeIdsForMembers(data, idSet);
  const nodeIdRemap = new Map<number, number>();
  let nextNodeId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  getNodes(data).forEach((n) => {
    if (affectedNodes.has(n.id)) {
      const newId = nextNodeId++;
      nodeIdRemap.set(n.id, newId);
      newNodes.push({ ...n, id: newId, X: n.X + dx, Y: n.Y + dy, Z: n.Z + dz });
    }
  });
  return appendMemberCopies(data, idSet, newNodes, nodeIdRemap, inParts);
}

/**
 * Mirror-copy the selected members. Originals are kept; copies get new IDs.
 */
export function mirrorMembers(
  data: FERS,
  memberIds: number[],
  plane: MirrorPlane,
): FERS {
  const idSet = new Set(memberIds);
  const affectedNodes = nodeIdsForMembers(data, idSet);
  const nodeIdRemap = new Map<number, number>();
  let nextNodeId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  getNodes(data).forEach((n) => {
    if (affectedNodes.has(n.id)) {
      const newId = nextNodeId++;
      nodeIdRemap.set(n.id, newId);
      newNodes.push({
        ...n,
        id: newId,
        ...reflectCoords(n.X, n.Y, n.Z, plane),
      });
    }
  });
  return appendMemberCopies(data, idSet, newNodes, nodeIdRemap);
}

/**
 * The set without the members in `removed`. A restraint goes when no member of
 * the set is left at its node: the solver refuses one elsewhere.
 */
export function setWithout(
  set: MemberSet,
  removed: Set<number>,
  members: Map<number, Member>,
): MemberSet {
  const member_ids = (set.member_ids ?? []).filter((id) => !removed.has(id));
  if (
    !set.buckling_restraints?.length ||
    member_ids.length === set.member_ids?.length
  ) {
    return { ...set, member_ids };
  }
  const nodes = new Set(
    member_ids.flatMap((id) => {
      const m = members.get(id);
      return m ? [m.start_node_id, m.end_node_id] : [];
    }),
  );
  return {
    ...set,
    member_ids,
    buckling_restraints: set.buckling_restraints.filter((r) =>
      nodes.has(r.node_id),
    ),
  };
}

/**
 * Remove members and every reference to them, so nothing points at a member
 * that is gone: the loads on them go with them, sets and groups drop their
 * ids (a set left empty goes too, as do the `setIds` given), so do the result
 * requests, a restraint goes when no member of its set is left at its node, and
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
  next = renameInRequests(next, unless(removed), unless(goneSets));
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

/** Move all members in the given member sets. */
export function moveMemberSets(
  data: FERS,
  setIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  const setIdSet = new Set(setIds);
  const memberIds: number[] = [];
  getMemberSets(data).forEach((s) => {
    if (setIdSet.has(s.id))
      (s.member_ids ?? []).forEach((mid) => memberIds.push(mid));
  });
  return moveMembers(data, memberIds, dx, dy, dz);
}

/**
 * Append copies of the given member sets (new sets + new members), shared by
 * copy / mirror / pattern operations. A beam in parts that lies in one of them
 * is copied along, before it as it was: the solver goes by the first set that
 * lists a member.
 */
function appendMemberSetCopies(
  data: FERS,
  setIdSet: Set<number>,
  newNodes: Node[],
  nodeIdRemap: Map<number, number>,
): FERS {
  const copies = memberCopies(
    data,
    new Set(
      getMemberSets(data)
        .filter((s) => setIdSet.has(s.id))
        .flatMap((s) => s.member_ids ?? []),
    ),
    nodeIdRemap,
  );
  const inParts = beamsInParts(data);
  let nextSetId = maxMemberSetId(data) + 1;

  return withModel(data, {
    nodes: [...getNodes(data), ...newNodes],
    members: [...getMembers(data), ...copies.values()],
    member_sets: [
      ...getMemberSets(data),
      ...getMemberSets(data)
        .filter(
          (s) =>
            setIdSet.has(s.id) ||
            (inParts.has(s.id) && s.member_ids.every((id) => copies.has(id))),
        )
        .map((s) =>
          setOfCopies(
            s,
            nextSetId++,
            (s.member_ids ?? []).flatMap((id) => copies.get(id)?.id ?? []),
            nodeIdRemap,
          ),
        ),
    ],
  });
}

/**
 * Duplicate the given member sets at an offset.
 * Each copy becomes a new member set with new IDs; new nodes go into `model.nodes`.
 */
export function copyMemberSets(
  data: FERS,
  setIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  const setIdSet = new Set(setIds);
  const memberIds = new Set<number>();
  getMemberSets(data).forEach((s) => {
    if (setIdSet.has(s.id))
      (s.member_ids ?? []).forEach((mid) => memberIds.add(mid));
  });
  const affectedNodes = nodeIdsForMembers(data, memberIds);
  const nodeIdRemap = new Map<number, number>();
  let nextNodeId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  getNodes(data).forEach((n) => {
    if (affectedNodes.has(n.id)) {
      const newId = nextNodeId++;
      nodeIdRemap.set(n.id, newId);
      newNodes.push({ ...n, id: newId, X: n.X + dx, Y: n.Y + dy, Z: n.Z + dz });
    }
  });
  return appendMemberSetCopies(data, setIdSet, newNodes, nodeIdRemap);
}

/** Mirror-copy the given member sets. Originals are kept; copies become new member sets. */
export function mirrorMemberSets(
  data: FERS,
  setIds: number[],
  plane: MirrorPlane,
): FERS {
  const setIdSet = new Set(setIds);
  const memberIds = new Set<number>();
  getMemberSets(data).forEach((s) => {
    if (setIdSet.has(s.id))
      (s.member_ids ?? []).forEach((mid) => memberIds.add(mid));
  });
  const affectedNodes = nodeIdsForMembers(data, memberIds);
  const nodeIdRemap = new Map<number, number>();
  let nextNodeId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  getNodes(data).forEach((n) => {
    if (affectedNodes.has(n.id)) {
      const newId = nextNodeId++;
      nodeIdRemap.set(n.id, newId);
      newNodes.push({
        ...n,
        id: newId,
        ...reflectCoords(n.X, n.Y, n.Z, plane),
      });
    }
  });
  return appendMemberSetCopies(data, setIdSet, newNodes, nodeIdRemap);
}

/** Delete the given member sets entirely, along with the members they own. */
export function deleteMemberSets(data: FERS, setIds: number[]): FERS {
  const idSet = new Set(setIds);
  const removedMembers = new Set<number>();
  getMemberSets(data).forEach((s) => {
    if (idSet.has(s.id))
      (s.member_ids ?? []).forEach((mid) => removedMembers.add(mid));
  });
  return withoutMembers(data, removedMembers, idSet);
}

// ════════════════════════════════════════════════════════════════════════════
// NODES
// ════════════════════════════════════════════════════════════════════════════

/**
 * Move the given nodes in `model.nodes`. Connected members stretch accordingly
 * since they reference these nodes by id.
 */
export function moveNodes(
  data: FERS,
  nodeIds: number[],
  dx: number,
  dy: number,
  dz: number,
): FERS {
  const idSet = new Set(nodeIds);
  return withModel(data, {
    nodes: getNodes(data).map((n) =>
      idSet.has(n.id) ? { ...n, X: n.X + dx, Y: n.Y + dy, Z: n.Z + dz } : n,
    ),
  });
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

/**
 * Create mirrored copies of the given nodes, appended to `model.nodes`.
 */
export function mirrorNodes(
  data: FERS,
  nodeIds: number[],
  plane: MirrorPlane,
): FERS {
  let nextId = maxNodeId(data) + 1;
  const newNodes: Node[] = [];
  for (const nodeId of nodeIds) {
    const src = findNode(data, nodeId);
    if (src) {
      newNodes.push({
        ...src,
        id: nextId++,
        ...reflectCoords(src.X, src.Y, src.Z, plane),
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
): FERS {
  // Of the model as it was: end to end, a member and its first copy pass for one
  // beam in parts, and the next copies would go in other sets than the first.
  const inParts = beamsInParts(data);
  let result = data;
  for (let i = 1; i <= count; i++) {
    result = copyMembers(result, memberIds, dx * i, dy * i, dz * i, inParts);
  }
  return result;
}

/**
 * Create `count` copies of the selected member sets.
 * Copy i is offset from the originals by i*(dx, dy, dz).
 */
export function patternMemberSets(
  data: FERS,
  setIds: number[],
  count: number,
  dx: number,
  dy: number,
  dz: number,
): FERS {
  let result = data;
  for (let i = 1; i <= count; i++) {
    result = copyMemberSets(result, setIds, dx * i, dy * i, dz * i);
  }
  return result;
}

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
 * The model with new members in the first set that is no beam of its own, or in
 * a new set. A set with a scissor hinge is one continuous beam, and so is one
 * in parts: a member drawn or pasted beside it is not part of it.
 *
 * The members of `beams`, sets of new members too, go in that first set as
 * well, so what leans or checks it takes them along. Their own set comes before
 * it: the solver takes the buckling lengths from the first.
 */
export function withMembersInPlainSet(
  data: FERS,
  memberIds: number[],
  beams: MemberSet[] = [],
): FERS {
  if (memberIds.length === 0) return data;
  const sets = getMemberSets(data);
  const inParts = beamsInParts(data);
  const plain = sets.find(
    (set) => set.scissor_hinge == null && !inParts.has(set.id),
  );
  const inBeams = new Set(beams.flatMap((set) => set.member_ids));
  const loose = memberIds.filter((id) => !inBeams.has(id));
  const added =
    plain || loose.length === 0
      ? beams
      : [
          ...beams,
          {
            id: Math.max(maxMemberSetId(data), ...beams.map((s) => s.id)) + 1,
            member_ids: loose,
          },
        ];
  return withModel(nameNewSets(data, added), {
    member_sets: plain
      ? sets.flatMap((set) =>
          set === plain
            ? [
                ...added,
                {
                  ...set,
                  member_ids: [...(set.member_ids ?? []), ...memberIds],
                },
              ]
            : [set],
        )
      : [...sets, ...added],
  });
}

/**
 * Add a member between two existing nodes (by id).
 * The member is appended to `model.members` and registered into a member set
 * (see withMembersInPlainSet). Returns the updated data and member id.
 */
export function addMember(
  data: FERS,
  startNodeId: number,
  endNodeId: number,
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
  };

  return {
    data: withModel(withMembersInPlainSet(data, [memberId]), {
      members: [...getMembers(data), newMember],
    }),
    memberId,
  };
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
