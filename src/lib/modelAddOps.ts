/**
 * Viewport "add" operations — attach supports / loads / moments to nodes and
 * members, or assign a section. Pure (return a new FERS). Defaults mirror the
 * table editors (see Tablebar/*), so entities created here are valid and can be
 * fine-tuned in the tables afterwards.
 */
import type FERS from "~/types/extendedFERS";
import type {
  LoadCase,
  Node,
  NodalSupport,
  NodalLoad,
  NodalMoment,
  DistributedLoad,
  MemberPointLoad,
  MemberPointMoment,
  MemberEndOffset,
  SupportCondition,
  Section,
} from "~/types";
import { MemberType, SupportConditionType } from "~/types";
import {
  withModel,
  withAnalysis,
  getNodes,
  getMembers,
  getNodalSupports,
  getLoadCases,
  getSections,
} from "./modelTree";
import { bendingAxis, downAxis, upAxis } from "./gravityDirection";
import { usualSteel, withMetal } from "./materialGrades";

function maxId(arr: { id: number }[]): number {
  return arr.length ? Math.max(...arr.map((a) => a.id)) : 0;
}

/** Apply a patch to the node with the given id in `model.nodes`. */
function updateNodeById(
  data: FERS,
  nodeId: number,
  patch: Partial<Node>,
): FERS {
  return withModel(data, {
    nodes: getNodes(data).map((n) =>
      n.id === nodeId ? { ...n, ...patch } : n,
    ),
  });
}

const cond = (t: SupportConditionType): SupportCondition => ({
  condition_type: t,
});

export type SupportPreset = "fixed" | "pinned" | "roller-vertical";

type DofField = "X" | "Y" | "Z" | "RX" | "RY" | "RZ";
const DOF_FIELDS: DofField[] = ["X", "Y", "Z", "RX", "RY", "RZ"];
const FIX = SupportConditionType.Fixed;
const FREE = SupportConditionType.Free;

const gravityOf = (data: FERS) => data.analysis?.options?.gravity_direction;

function conditionsOf(
  preset: SupportPreset,
  gravity: unknown,
): Record<DofField, SupportConditionType> {
  const up = upAxis(gravity);
  const along = (axis: "X" | "Y" | "Z") =>
    preset === "roller-vertical" && up[axis] === 0 ? FREE : FIX;
  const about = preset === "fixed" ? FIX : FREE;
  return {
    X: along("X"),
    Y: along("Y"),
    Z: along("Z"),
    RX: about,
    RY: about,
    RZ: about,
  };
}

const PRESET_CLASSIFICATION: Record<SupportPreset, string> = {
  fixed: "Fixed",
  pinned: "Pinned",
  "roller-vertical": "Roller",
};

/**
 * Only a support that states all six conditions matches: the solver does not
 * read an absent condition as free.
 */
export function supportMatchesPreset(
  support: NodalSupport,
  preset: SupportPreset,
  gravity?: unknown,
): boolean {
  const warping = support.warping_condition?.condition_type;
  const conditions = conditionsOf(preset, gravity);
  return (
    (warping == null || warping === FREE) &&
    DOF_FIELDS.every((f) => support[f]?.condition_type === conditions[f])
  );
}

/** The id of a support row with this preset's conditions, added if missing. */
export function ensureSupportPreset(
  data: FERS,
  preset: SupportPreset,
): { data: FERS; supportId: number } {
  const supports = getNodalSupports(data);
  const gravity = gravityOf(data);
  const match = supports.find((s) => supportMatchesPreset(s, preset, gravity));
  if (match) return { data, supportId: match.id };
  const conditions = conditionsOf(preset, gravity);
  const support: NodalSupport = {
    id: maxId(supports) + 1,
    classification: PRESET_CLASSIFICATION[preset],
    X: cond(conditions.X),
    Y: cond(conditions.Y),
    Z: cond(conditions.Z),
    RX: cond(conditions.RX),
    RY: cond(conditions.RY),
    RZ: cond(conditions.RZ),
  };
  return {
    data: withModel(data, { nodal_supports: [...supports, support] }),
    supportId: support.id,
  };
}

export function supportOfNode(
  data: FERS,
  nodeId: number,
): NodalSupport | undefined {
  const id = getNodes(data).find((n) => n.id === nodeId)?.nodal_support;
  return id == null
    ? undefined
    : getNodalSupports(data).find((s) => s.id === Number(id));
}

/**
 * Attach a pinned support (X/Y/Z fixed, rotations free) to a node without one,
 * reusing an existing support only when it states those six conditions: the engine
 * reads a missing condition as fixed, so a row without its rotations is a clamp.
 */
export function addSupportToNode(data: FERS, nodeId: number): FERS {
  if (supportOfNode(data, nodeId)) return data;
  const { data: next, supportId } = ensureSupportPreset(data, "pinned");
  return updateNodeById(next, nodeId, { nodal_support: supportId });
}

/** The load case a new load goes into: the picked one, else the first. */
const targetCase = (
  lcs: LoadCase[],
  pickedCaseId?: number,
): LoadCase | undefined => lcs.find((lc) => lc.id === pickedCaseId) ?? lcs[0];

/** Add a default downward nodal load. */
export function addNodalLoad(
  data: FERS,
  nodeId: number,
  pickedCaseId?: number,
): FERS {
  const lcs = getLoadCases(data);
  const target = targetCase(lcs, pickedCaseId);
  if (!target) return data;
  const allLoads = lcs.flatMap((lc) => lc.nodal_loads ?? []);
  const load: NodalLoad = {
    id: maxId(allLoads) + 1,
    node: nodeId,
    load_type: "force",
    magnitude: 0,
    direction: downAxis(gravityOf(data)),
  };
  return withAnalysis(data, {
    load_cases: lcs.map((lc) =>
      lc === target
        ? { ...lc, nodal_loads: [...(lc.nodal_loads ?? []), load] }
        : lc,
    ),
  });
}

/** Add a default nodal moment. */
export function addNodalMoment(
  data: FERS,
  nodeId: number,
  pickedCaseId?: number,
): FERS {
  const lcs = getLoadCases(data);
  const target = targetCase(lcs, pickedCaseId);
  if (!target) return data;
  const all = lcs.flatMap((lc) => lc.nodal_moments ?? []);
  const moment: NodalMoment = {
    id: maxId(all) + 1,
    node: nodeId,
    load_type: "moment",
    magnitude: 0,
    direction: bendingAxis(gravityOf(data)),
  };
  return withAnalysis(data, {
    load_cases: lcs.map((lc) =>
      lc === target
        ? { ...lc, nodal_moments: [...(lc.nodal_moments ?? []), moment] }
        : lc,
    ),
  });
}

/** Add a default uniform distributed load to a member. */
export function addDistributedLoad(
  data: FERS,
  memberId: number,
  pickedCaseId?: number,
): FERS {
  const lcs = getLoadCases(data);
  const target = targetCase(lcs, pickedCaseId);
  if (!target) return data;
  const load: DistributedLoad = {
    id: maxId(lcs.flatMap((lc) => lc.distributed_loads ?? [])) + 1,
    member: memberId,
    start_frac: 0,
    end_frac: 1,
    magnitude: 0,
    end_magnitude: 0,
    direction: downAxis(gravityOf(data)),
  };
  return withAnalysis(data, {
    load_cases: lcs.map((lc) =>
      lc === target
        ? {
            ...lc,
            distributed_loads: [...(lc.distributed_loads ?? []), load],
          }
        : lc,
    ),
  });
}

/** Add a default point load to a member at mid-span. */
export function addMemberPointLoad(
  data: FERS,
  memberId: number,
  pickedCaseId?: number,
): FERS {
  const lcs = getLoadCases(data);
  const target = targetCase(lcs, pickedCaseId);
  if (!target) return data;
  const all = lcs.flatMap((lc) => lc.member_point_loads ?? []);
  const load: MemberPointLoad = {
    id: maxId(all) + 1,
    member: memberId,
    magnitude: 0,
    direction: downAxis(gravityOf(data)),
    position: 0.5,
    axes: "global",
  };
  return withAnalysis(data, {
    load_cases: lcs.map((lc) =>
      lc === target
        ? {
            ...lc,
            member_point_loads: [...(lc.member_point_loads ?? []), load],
          }
        : lc,
    ),
  });
}

/** Add a default point moment to a member at mid-span. */
export function addMemberPointMoment(
  data: FERS,
  memberId: number,
  pickedCaseId?: number,
): FERS {
  const lcs = getLoadCases(data);
  const target = targetCase(lcs, pickedCaseId);
  if (!target) return data;
  const all = lcs.flatMap((lc) => lc.member_point_moments ?? []);
  const moment: MemberPointMoment = {
    id: maxId(all) + 1,
    member: memberId,
    magnitude: 0,
    direction: bendingAxis(gravityOf(data)),
    position: 0.5,
    axes: "global",
  };
  return withAnalysis(data, {
    load_cases: lcs.map((lc) =>
      lc === target
        ? {
            ...lc,
            member_point_moments: [...(lc.member_point_moments ?? []), moment],
          }
        : lc,
    ),
  });
}

/** Set (or clear) a start/end offset on a member. */
export function setMemberEndOffset(
  data: FERS,
  memberId: number,
  which: "start" | "end",
  offset: MemberEndOffset | null,
): FERS {
  const key = which === "start" ? "start_offset" : "end_offset";
  return withModel(data, {
    members: getMembers(data).map((m) =>
      m.id === memberId ? { ...m, [key]: offset } : m,
    ),
  });
}

export function assignSection(
  data: FERS,
  memberIds: number[],
  sectionId: number,
): FERS {
  const chosen = new Set(memberIds);
  return withModel(data, {
    members: getMembers(data).map((m) =>
      chosen.has(m.id) ? { ...m, section: sectionId } : m,
    ),
  });
}

/**
 * The first section of a model also goes to the members drawn before it, as
 * `addMember` gives it to the ones drawn after. A rigid member needs none.
 */
export function withFirstSection(before: FERS, after: FERS): FERS {
  const first = getSections(after)[0];
  if (getSections(before).length > 0 || !first) return after;
  return withModel(after, {
    members: getMembers(after).map((m) =>
      m.section == null && m.member_type !== MemberType.Rigid
        ? { ...m, section: first.id }
        : m,
    ),
  });
}

/**
 * Resolve a catalogue section name to a section id in the model, creating the
 * row only if it is not already there.
 *
 * Deliberately deterministic against the state it is given, like
 * `ensurePinnedHinge` — so it is safe to call inside a `setData` updater, where
 * the previous behaviour (computing `max(id)+1` from a stale snapshot outside
 * the updater) could race and silently no-op while the caller still selected
 * the id it never created.
 *
 * Dedupe is on the NAME, not the geometry. A name is the user's identifier, and
 * two rows called "IPE300" is exactly the failure this replaces: picking the
 * same section from two members used to append two rows that then drifted apart
 * independently. If a same-named row exists whose properties have been
 * hand-edited away from the catalogue, it is still reused — never silently
 * overwritten, and never twinned; `drifted` lets the caller say so.
 */
export function ensureLibrarySection(
  data: FERS,
  name: string,
  patch: Partial<Section>,
): { data: FERS; sectionId: number; reused: boolean; drifted: boolean } {
  const wanted = name.trim();
  const key = wanted.toUpperCase().replace(/\s+/g, "");
  const sections = getSections(data);
  const existing = sections.find(
    (s) => (s.name ?? "").toUpperCase().replace(/\s+/g, "") === key,
  );

  if (existing) {
    // An angle saved before the library carried its principal axes has no
    // i_yz; reusing it as-is would keep solving it as a symmetric section.
    const drifted =
      (["area", "i_y", "i_z", "j"] as const).some((k) => {
        const want = patch[k];
        return typeof want === "number" && existing[k] !== want;
      }) ||
      (["i_yz", "principal_axis_angle"] as const).some(
        (k) => k in patch && (patch[k] ?? null) !== (existing[k] ?? null),
      ) ||
      // Tubes and angles saved before 31 December 2026 have another curve for LTB.
      (
        ["buckling_curve_y", "buckling_curve_z", "buckling_curve_lt"] as const
      ).some((k) => {
        const want = patch.ec3?.[k];
        return want != null && existing.ec3?.[k] !== want;
      });
    return { data, sectionId: existing.id, reused: true, drifted };
  }

  const sectionId =
    sections.length > 0 ? Math.max(...sections.map((s) => s.id)) + 1 : 1;
  const { data: made, materialId } = withMetal(data, usualSteel(wanted));
  const section: Section = {
    id: sectionId,
    name: wanted,
    material: materialId,
    area: 0,
    i_y: 0,
    i_z: 0,
    j: 0,
    ...patch,
  };
  return {
    data: withFirstSection(
      data,
      withModel(made, { sections: [...sections, section] }),
    ),
    sectionId,
    reused: false,
    drifted: false,
  };
}
