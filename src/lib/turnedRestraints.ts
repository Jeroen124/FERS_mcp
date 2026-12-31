import type { BucklingRestraint, MemberSet } from "~/types";
import type FERS from "~/types/extendedFERS";
import { getMembers, getMemberSets, memberIndex, withModel } from "./modelTree";
import { straightRunsOf } from "./straightRuns";

/** Whether it holds one of the member's local y and z, and not the other. */
const isUneven = (r: BucklingRestraint) =>
  !r.restrains_local_y !== !r.restrains_local_z;

/** 0 for none or half a turn, 1 for a quarter, null for any other. */
const quartersIn = (angle: number) => {
  const quarters = Math.round(angle / 90);
  return Math.abs(angle - 90 * quarters) < 0.5 ? Math.abs(quarters % 2) : null;
};

/**
 * The member sets of a model of which members are turned about their own length. A
 * buckling restraint stays where it is, but is named by their local axes: after a
 * quarter turn what held y holds z. After any other turn, or one of a part of the
 * straight beam there, neither is known to be held.
 */
export function turnRestraints(
  data: FERS,
  /** Member id → by how many degrees. */
  turnedBy: ReadonlyMap<number, number>,
  isAsked: (set: MemberSet) => boolean = () => true,
): MemberSet[] {
  const sets = getMemberSets(data);
  const isAbout = (set: MemberSet) =>
    isAsked(set) && !!set.buckling_restraints?.some(isUneven);
  if (![...turnedBy.values()].some(Boolean) || !sets.some(isAbout)) return sets;

  const members = memberIndex(data);
  const { beams } = straightRunsOf(data);
  const known = new Map<number[], number | null>();
  const quartersOf = (beam: number[]) => {
    if (!known.has(beam)) {
      const turns = new Set(
        beam.map((id) => quartersIn(turnedBy.get(id) ?? 0)),
      );
      known.set(beam, turns.size === 1 ? [...turns][0]! : null);
    }
    return known.get(beam)!;
  };
  return sets.map((set) => {
    if (!isAbout(set)) return set;
    const turnsAt = new Map<number, Set<number | null>>();
    for (const id of set.member_ids) {
      const m = members.get(id);
      if (!m) continue;
      const turn = quartersOf(beams.get(id) ?? [id]);
      for (const node of [m.start_node_id, m.end_node_id])
        turnsAt.set(node, (turnsAt.get(node) ?? new Set()).add(turn));
    }
    const buckling_restraints = set.buckling_restraints!.map((r) => {
      const [turn, ...others] = turnsAt.get(r.node_id) ?? [0];
      if (!isUneven(r) || (turn === 0 && others.length === 0)) return r;
      const isQuarter = turn === 1 && others.length === 0;
      return {
        ...r,
        restrains_local_y: isQuarter && r.restrains_local_z,
        restrains_local_z: isQuarter && r.restrains_local_y,
      };
    });
    return buckling_restraints.some((r, i) => r !== set.buckling_restraints![i])
      ? { ...set, buckling_restraints }
      : set;
  });
}

/** The nodes where that has what held y hold z, or the other way, and where neither. */
export function restraintsTurned(was: MemberSet, now: MemberSet) {
  const [swapped, lost]: number[][] = [[], []];
  if (was !== now)
    was.buckling_restraints!.forEach((r, i) => {
      const next = now.buckling_restraints![i]!;
      if (next !== r) (isUneven(next) ? swapped : lost)!.push(r.node_id);
    });
  return { swapped: swapped!, lost: lost! };
}

/**
 * The same for the members that an edit of `before` turned where they are. One that
 * moves nodes turns a part of the model as a whole, with what holds it.
 */
export function withTurnedRestraints(before: FERS, next: FERS): FERS {
  if (
    before.model.nodes !== next.model.nodes ||
    getMembers(before) === getMembers(next)
  )
    return next;

  const were = new Set(getMemberSets(before));
  const old = memberIndex(before);
  const turnedBy = new Map(
    getMembers(next).map((m) => {
      const was = old.get(m.id) ?? m;
      return [m.id, (m.rotation_angle || 0) - (was.rotation_angle || 0)];
    }),
  );
  const member_sets = turnRestraints(next, turnedBy, (set) => were.has(set));
  return member_sets === getMemberSets(next)
    ? next
    : withModel(next, { member_sets });
}

/** Where that lets go what held y or z alone: the sets, and the nodes. */
export function restraintsLetGo(before: FERS, next: FERS) {
  const turned = getMemberSets(withTurnedRestraints(before, next));
  const all = getMemberSets(next).map((set, i) => ({
    id: set.id,
    nodes: restraintsTurned(set, turned[i]!).lost,
  }));
  return all.filter(({ nodes }) => nodes.length > 0);
}
