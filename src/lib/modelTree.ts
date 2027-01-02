/**
 * Helpers for the nested FERS document shape (post 2026-06 schema).
 *
 * The wire/model is now nested: `data.model` (nodes, members, member_sets,
 * materials, sections, nodal_supports, member_hinges, shape_paths,
 * plate_surfaces, plate_elements, workspace) and `data.analysis` (options,
 * load_cases, load_combinations, imperfection_cases, unity_checks).
 *
 * `members` is a top-level `model.members` collection; a `MemberSet` references
 * its members by `member_ids` (it no longer nests member objects). These helpers
 * centralise the nested spreads (so we never accidentally drop a sibling branch)
 * and the member_id ↔ member-object resolution.
 */
import type FERS from "~/types/extendedFERS";
import type {
  Model,
  Analysis,
  Workspace,
  EntitySelector,
  Member,
  MemberSet,
} from "~/types";

/** Patch `data.model`, preserving every other branch. */
export function withModel(data: FERS, patch: Partial<Model>): FERS {
  return { ...data, model: { ...data.model, ...patch } };
}

/** Patch `data.analysis`, preserving every other branch. */
export function withAnalysis(data: FERS, patch: Partial<Analysis>): FERS {
  return { ...data, analysis: { ...data.analysis, ...patch } };
}

/** Patch `data.model.workspace`, preserving every other branch. */
export function withWorkspace(data: FERS, patch: Partial<Workspace>): FERS {
  return withModel(data, {
    workspace: { ...(data.model.workspace ?? {}), ...patch },
  });
}

// ─── Convenience readers (all default to []) ──────────────────────────────────

export const getNodes = (data: FERS) => data.model.nodes ?? [];
export const getMembers = (data: FERS) => data.model.members ?? [];
export const getMemberSets = (data: FERS) => data.model.member_sets ?? [];
export const getSections = (data: FERS) => data.model.sections ?? [];
export const getMaterials = (data: FERS) => data.model.materials ?? [];
export const getNodalSupports = (data: FERS) => data.model.nodal_supports ?? [];
export const getMemberHinges = (data: FERS) => data.model.member_hinges ?? [];
export const getScissorHinges = (data: FERS) => data.model.scissor_hinges ?? [];
export const getShapePaths = (data: FERS) => data.model.shape_paths ?? [];
export const getPlateSurfaces = (data: FERS) => data.model.plate_surfaces ?? [];
export const getPlateElements = (data: FERS) => data.model.plate_elements ?? [];
// The same list at every render: the scene lays its shadows anew for another one.
const NO_SOLIDS: readonly never[] = [];
export const getSolidBodies = (data: FERS) =>
  data.model.solid_bodies ?? (NO_SOLIDS as never[]);
export const getWorkAxes = (data: FERS) =>
  data.model.workspace?.work_axes ?? [];
export const getWorkPlanes = (data: FERS) =>
  data.model.workspace?.work_planes ?? [];
export const getEntityGroups = (data: FERS) =>
  data.model.workspace?.entity_groups ?? [];
/** The nodes on a plate element's corner or on a plate surface's or opening's boundary. */
export function plateNodeIds(data: FERS): Set<number> {
  const ids = new Set<number>();
  for (const p of getPlateElements(data)) {
    for (const id of p.node_ids ?? []) ids.add(id);
  }
  for (const s of getPlateSurfaces(data)) {
    for (const id of s.boundary_node_ids ?? []) ids.add(id);
    for (const o of s.openings ?? []) {
      for (const id of o.boundary_node_ids ?? []) ids.add(id);
    }
  }
  return ids;
}

/** Nodes that something is built on: a member end or a plate. Every other node is loose. */
export function connectedNodeIds(data: FERS): Set<number> {
  const ids = plateNodeIds(data);
  for (const m of getMembers(data)) {
    ids.add(m.start_node_id);
    ids.add(m.end_node_id);
  }
  return ids;
}

/** Member id → the first set that lists it: the one the solver reads. */
export const firstSets = (sets: MemberSet[]): Map<number, MemberSet> =>
  new Map(
    [...sets]
      .reverse()
      .flatMap((set) => set.member_ids.map((id) => [id, set] as const)),
  );
export const maxMemberSetId = (data: FERS): number =>
  Math.max(0, ...getMemberSets(data).map((s) => s.id));

export const getLoadCases = (data: FERS) => data.analysis.load_cases ?? [];
export const getLoadCombinations = (data: FERS) =>
  data.analysis.load_combinations ?? [];
export const getImperfectionCases = (data: FERS) =>
  data.analysis.imperfection_cases ?? [];
export const getUnityChecks = (data: FERS) => data.analysis.unity_checks ?? [];

// ─── Member-id resolution ─────────────────────────────────────────────────────

// Cache the id→member index per `data` object. Every edit replaces `data` with a
// fresh object reference (the withModel/withAnalysis spreads above), so a WeakMap
// keyed on `data` is invalidated automatically on any change and collected with
// the old document — no manual invalidation, no leak. Without this cache,
// membersOf() rebuilt the whole map on every call, and it is called once per
// member_set inside several render loops (member-mesh build, diagrams, deformed
// shape, load glyphs) → O(memberSets × members) work per pass.
const _memberIndexCache = new WeakMap<FERS, Map<number, Member>>();

/** Map of member id → member, built from the top-level `model.members`. */
export function memberIndex(data: FERS): Map<number, Member> {
  let idx = _memberIndexCache.get(data);
  if (!idx) {
    idx = new Map(getMembers(data).map((m) => [m.id, m]));
    _memberIndexCache.set(data, idx);
  }
  return idx;
}

const _memberSetCache = new WeakMap<FERS, Map<number, number>>();

/**
 * Member id → the first set that lists it. A member that no set lists is
 * absent: the schema allows that and the solver solves it. So whatever shows
 * or counts members goes over `getMembers` and asks here for the set; going
 * over the sets alone leaves such a member solved and never shown.
 */
export function memberSetIdOf(data: FERS): Map<number, number> {
  let idx = _memberSetCache.get(data);
  if (!idx) {
    idx = new Map();
    for (const set of getMemberSets(data)) {
      for (const id of set.member_ids ?? []) {
        if (!idx.has(id)) idx.set(id, set.id);
      }
    }
    _memberSetCache.set(data, idx);
  }
  return idx;
}

/** Whether a check or a result request with this selector reads a member. */
export function readsMember(
  data: FERS,
  selector: EntitySelector,
): (id: number) => boolean {
  const members = memberIndex(data);
  switch (selector.type) {
    case "AllMembers":
      return (id) => members.has(id);
    case "Members":
      return (id) => selector.ids.includes(id);
    case "MemberSets": {
      const ids = new Set(
        getMemberSets(data)
          .filter((set) => selector.ids.includes(set.id))
          .flatMap((set) => set.member_ids ?? []),
      );
      return (id) => ids.has(id);
    }
    case "MemberClassification":
      return (id) => members.get(id)?.classification === selector.value;
    default:
      return () => false;
  }
}

/** Resolve the member objects belonging to a set (via its `member_ids`). */
export function membersOf(data: FERS, set: MemberSet): Member[] {
  const byId = memberIndex(data);
  return (set.member_ids ?? [])
    .map((id) => byId.get(id))
    .filter((m): m is Member => m != null);
}
