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
import {
  withModel,
  withAnalysis,
  withWorkspace,
  getNodes,
  getMembers,
  getMemberSets,
  getEntityGroups,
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

/** Map of member id → owning member-set id (a member belongs to ≤ 1 set). */
function setOfMember(data: FERS): Map<number, number> {
  const map = new Map<number, number>();
  getMemberSets(data).forEach((s) =>
    (s.member_ids ?? []).forEach((mid) => map.set(mid, s.id)),
  );
  return map;
}

/** Collect the unique node IDs that belong to the given member IDs. */
function nodeIdsForMembers(data: FERS, memberIds: Set<number>): Set<number> {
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

/**
 * Append member copies (with remapped node ids) to `model.members`, registering
 * each new member id into the same member set as its original. Shared by copy /
 * mirror / pattern operations.
 */
function appendMemberCopies(
  data: FERS,
  idSet: Set<number>,
  newNodes: Node[],
  nodeIdRemap: Map<number, number>,
): FERS {
  let nextMemberId = maxMemberId(data) + 1;
  const ownerSet = setOfMember(data);
  const newMembers: Member[] = [];
  // old member id → set id it should be registered into
  const newIdsBySet = new Map<number, number[]>();

  getMembers(data).forEach((m) => {
    if (idSet.has(m.id)) {
      const newId = nextMemberId++;
      newMembers.push({
        ...m,
        id: newId,
        start_node_id: nodeIdRemap.get(m.start_node_id) ?? m.start_node_id,
        end_node_id: nodeIdRemap.get(m.end_node_id) ?? m.end_node_id,
      });
      const setId = ownerSet.get(m.id);
      if (setId != null) {
        const list = newIdsBySet.get(setId) ?? [];
        list.push(newId);
        newIdsBySet.set(setId, list);
      }
    }
  });

  return withModel(data, {
    nodes: [...getNodes(data), ...newNodes],
    members: [...getMembers(data), ...newMembers],
    member_sets: getMemberSets(data).map((set) => {
      const extra = newIdsBySet.get(set.id);
      return extra
        ? { ...set, member_ids: [...(set.member_ids ?? []), ...extra] }
        : set;
    }),
  });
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
  return appendMemberCopies(data, idSet, newNodes, nodeIdRemap);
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
 * Remove members and every reference to them, so nothing points at a member
 * that is gone: the loads on them go with them, sets and groups drop their
 * ids (a set left empty goes too), and a member that took its orientation
 * from one of them no longer names it.
 */
function withoutMembers(data: FERS, removed: Set<number>): FERS {
  if (removed.size === 0) return data;
  const onRemoved = (l: { member: number }) => removed.has(l.member);
  let next = withModel(data, {
    members: getMembers(data)
      .filter((m) => !removed.has(m.id))
      .map((m) =>
        m.reference_member != null && removed.has(m.reference_member)
          ? { ...m, reference_member: null }
          : m,
      ),
    member_sets: getMemberSets(data)
      .map((set) => ({
        ...set,
        member_ids: (set.member_ids ?? []).filter((mid) => !removed.has(mid)),
      }))
      .filter((set) => (set.member_ids ?? []).length > 0),
  });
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
  const groups = getEntityGroups(data);
  if (groups.some((g) => g.member_ids?.some((id) => removed.has(id)))) {
    next = withWorkspace(next, {
      entity_groups: groups.map((g) =>
        g.member_ids
          ? { ...g, member_ids: g.member_ids.filter((id) => !removed.has(id)) }
          : g,
      ),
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
 * copy / mirror / pattern operations.
 */
function appendMemberSetCopies(
  data: FERS,
  setIdSet: Set<number>,
  newNodes: Node[],
  nodeIdRemap: Map<number, number>,
): FERS {
  let nextMemberId = maxMemberId(data) + 1;
  let nextSetId = maxMemberSetId(data) + 1;
  const byId = new Map(getMembers(data).map((m) => [m.id, m]));
  const newMembers: Member[] = [];
  const newSets: MemberSet[] = [];

  getMemberSets(data)
    .filter((s) => setIdSet.has(s.id))
    .forEach((set) => {
      const newMemberIds: number[] = [];
      (set.member_ids ?? []).forEach((mid) => {
        const m = byId.get(mid);
        if (!m) return;
        const newId = nextMemberId++;
        newMembers.push({
          ...m,
          id: newId,
          start_node_id: nodeIdRemap.get(m.start_node_id) ?? m.start_node_id,
          end_node_id: nodeIdRemap.get(m.end_node_id) ?? m.end_node_id,
        });
        newMemberIds.push(newId);
      });
      // A copied hinged set applies its hinge at the copy's own nodes.
      const hingeNodes = set.scissor_hinge_nodes?.map(
        (id) => nodeIdRemap.get(id) ?? id,
      );
      newSets.push({
        ...set,
        id: nextSetId++,
        member_ids: newMemberIds,
        ...(hingeNodes ? { scissor_hinge_nodes: hingeNodes } : {}),
      });
    });

  return withModel(data, {
    nodes: [...getNodes(data), ...newNodes],
    members: [...getMembers(data), ...newMembers],
    member_sets: [...getMemberSets(data), ...newSets],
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
  return withoutMembers(
    withModel(data, {
      member_sets: getMemberSets(data).filter((s) => !idSet.has(s.id)),
    }),
    removedMembers,
  );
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
        nodal_support: undefined,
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
        nodal_support: undefined,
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
  let result = data;
  for (let i = 1; i <= count; i++) {
    result = copyMembers(result, memberIds, dx * i, dy * i, dz * i);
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
 * Register new members into the first member set that carries no scissor
 * hinge, or a new set. A set with one is one continuous beam: a member drawn
 * or pasted beside it is not part of it.
 */
export function withMembersInPlainSet(
  sets: MemberSet[],
  memberIds: number[],
  newSetId: number,
): MemberSet[] {
  const plain = sets.findIndex((set) => set.scissor_hinge == null);
  if (plain < 0) return [...sets, { id: newSetId, member_ids: memberIds }];
  return sets.map((set, i) =>
    i === plain
      ? { ...set, member_ids: [...(set.member_ids ?? []), ...memberIds] }
      : set,
  );
}

/**
 * Add a member between two existing nodes (by id).
 * The member is appended to `model.members` and registered into the first
 * MemberSet without a scissor hinge (or a new one is created). Returns the
 * updated data and member id.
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

  const newMemberSets = withMembersInPlainSet(
    getMemberSets(data),
    [memberId],
    maxMemberSetId(data) + 1,
  );

  return {
    data: withModel(data, {
      members: [...getMembers(data), newMember],
      member_sets: newMemberSets,
    }),
    memberId,
  };
}

/**
 * Delete the given nodes.
 * Any member whose start or end node is in the set is also deleted (and removed
 * from its member set). Empty member sets are removed.
 */
export function deleteNodes(data: FERS, nodeIds: number[]): FERS {
  const idSet = new Set(nodeIds);
  const removedMembers = new Set(
    getMembers(data)
      .filter((m) => idSet.has(m.start_node_id) || idSet.has(m.end_node_id))
      .map((m) => m.id),
  );
  return withoutMembers(
    withModel(data, {
      nodes: getNodes(data).filter((n) => !idSet.has(n.id)),
      member_sets: getMemberSets(data).map((set) => ({
        ...set,
        // A deleted node no longer limits where the hinge applies; a list
        // left empty is reported by validation rather than silently widened.
        ...(set.scissor_hinge_nodes
          ? {
              scissor_hinge_nodes: set.scissor_hinge_nodes.filter(
                (id) => !idSet.has(id),
              ),
            }
          : {}),
      })),
    }),
    removedMembers,
  );
}
