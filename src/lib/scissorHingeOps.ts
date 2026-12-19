// src/lib/scissorHingeOps.ts
// ─────────────────────────────────────────────────────────────────────────────
// Putting a scissor hinge (engine 0.2.68) on a continuous beam. The hinge sits
// on a member set and applies wherever one of the set's members meets a member
// outside the set, so the beam's members need a set of their own: a set holding
// every member meets nothing, and the solver refuses it. These operations make
// that set when there is none — the editor has no other way to — and are shared
// by the Scissor Hinges table and the MCP set_scissor_hinge tool.
// ─────────────────────────────────────────────────────────────────────────────

import type FERS from "~/types/extendedFERS";
import type { MemberSet } from "~/types";
import {
  getMembers,
  getMemberSets,
  getScissorHinges,
  withModel,
} from "~/lib/modelTree";
import { maxMemberSetId } from "~/lib/transformOps";
import { withSchemaVersionAtLeast } from "~/lib/releaseAxes";

export type ScissorAssignResult =
  | {
      ok: true;
      data: FERS;
      setId: number;
      /** Sets the members were taken out of to form the new one. */
      takenFrom: number[];
      /** Sets left empty by that, and dropped. */
      dropped: number[];
    }
  | { ok: false; error: string };

const sameMembers = (set: MemberSet, ids: Set<number>) => {
  const own = set.member_ids ?? [];
  return own.length === ids.size && own.every((id) => ids.has(id));
};

/** The nodes the members of `memberIds` end at. */
function nodesOfMembers(data: FERS, memberIds: Iterable<number>): Set<number> {
  const wanted = new Set(memberIds);
  const nodes = new Set<number>();
  for (const m of getMembers(data)) {
    if (!wanted.has(m.id)) continue;
    nodes.add(m.start_node_id);
    nodes.add(m.end_node_id);
  }
  return nodes;
}

/**
 * Hinge the beam made of `memberIds` with scissor hinge `hingeId`, at `nodes`
 * only when given. A set holding exactly those members takes the hinge; when
 * there is none, the members leave their sets for a new one, and a set left
 * empty is dropped.
 */
export function assignScissorHinge(
  data: FERS,
  memberIds: number[],
  hingeId: number,
  nodes?: number[] | null,
): ScissorAssignResult {
  const ids = new Set(memberIds);
  if (!ids.size) return { ok: false, error: "no members to hinge" };
  const known = new Set(getMembers(data).map((m) => m.id));
  const missing = [...ids].filter((id) => !known.has(id));
  if (missing.length) {
    return { ok: false, error: `no member ${missing.join(", ")} in the model` };
  }
  if (!getScissorHinges(data).some((h) => h.id === hingeId)) {
    return { ok: false, error: `no scissor hinge ${hingeId} in the model` };
  }
  if (nodes != null) {
    if (!nodes.length) {
      return {
        ok: false,
        error:
          "the node list is empty; leave it out to hinge the beam wherever it meets another member",
      };
    }
    const own = nodesOfMembers(data, ids);
    const off = nodes.filter((n) => !own.has(n));
    if (off.length) {
      return {
        ok: false,
        error: `node ${off.join(", ")} is not a node of these members`,
      };
    }
  }

  const hinged = (set: MemberSet): MemberSet => {
    const next: MemberSet = { ...set, scissor_hinge: hingeId };
    if (nodes != null) next.scissor_hinge_nodes = [...nodes];
    else delete next.scissor_hinge_nodes;
    return next;
  };

  const sets = getMemberSets(data);
  const exact = sets.find((set) => sameMembers(set, ids));
  let member_sets: MemberSet[];
  let setId: number;
  const takenFrom: number[] = [];
  const dropped: number[] = [];
  if (exact) {
    setId = exact.id;
    member_sets = sets.map((set) => (set.id === exact.id ? hinged(set) : set));
  } else {
    setId = maxMemberSetId(data) + 1;
    member_sets = [];
    for (const set of sets) {
      const own = set.member_ids ?? [];
      const kept = own.filter((id) => !ids.has(id));
      if (kept.length === own.length) {
        member_sets.push(set);
        continue;
      }
      takenFrom.push(set.id);
      if (kept.length) member_sets.push({ ...set, member_ids: kept });
      else dropped.push(set.id);
    }
    member_sets.push(hinged({ id: setId, member_ids: [...ids] }));
  }
  return {
    ok: true,
    data: withSchemaVersionAtLeast(withModel(data, { member_sets }), 3),
    setId,
    takenFrom,
    dropped,
  };
}

/** Take the scissor hinge, and its node list, off member set `setId`. */
export function clearScissorHinge(data: FERS, setId: number): FERS {
  return withModel(data, {
    member_sets: getMemberSets(data).map((set) => {
      if (set.id !== setId) return set;
      const next = { ...set };
      delete next.scissor_hinge;
      delete next.scissor_hinge_nodes;
      return next;
    }),
  });
}

/**
 * Keep `hinges` as the model's scissor hinges. A set whose hinge is no longer
 * among them loses it and its node list, rather than pointing at nothing.
 */
export function withScissorHinges(
  data: FERS,
  hinges: NonNullable<FERS["model"]["scissor_hinges"]>,
): FERS {
  const ids = new Set(hinges.map((h) => h.id));
  const member_sets = getMemberSets(data).map((set) => {
    if (set.scissor_hinge == null || ids.has(set.scissor_hinge)) return set;
    const next = { ...set };
    delete next.scissor_hinge;
    delete next.scissor_hinge_nodes;
    return next;
  });
  const next = withModel(data, { scissor_hinges: hinges, member_sets });
  return hinges.length ? withSchemaVersionAtLeast(next, 3) : next;
}
