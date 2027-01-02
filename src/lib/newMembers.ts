import type { Member, MemberSet } from "~/types";
import type FERS from "~/types/extendedFERS";
import { withSelected } from "./memberNames";
import { getMembers, getMemberSets, readsMember, withModel } from "./modelTree";
import { straightRunsOf } from "./straightRuns";

/**
 * The model with members that are new in it, and with sets of them. They go in no
 * set that was there: how its members lean or buckle, or how warm they are, was
 * never said of these. Only what looked at every member, a check of the whole
 * model say, looks at them as well.
 */
export function withNewMembers(
  data: FERS,
  members: Member[],
  sets: MemberSet[] = [],
): FERS {
  const were = getMembers(data);
  const next = withModel(data, {
    members: [...were, ...members],
    member_sets: [...getMemberSets(data), ...sets],
  });
  if (were.length === 0 || members.length === 0) return next;

  /** For a check that goes by sets. The solver takes a set for a beam, so each beam has its own. */
  const setsOfTheOthers = (): MemberSet[] => {
    const inSets = new Set(sets.flatMap((set) => set.member_ids));
    const others = new Set(
      members.map((m) => m.id).filter((id) => !inSets.has(id)),
    );
    const { beams } = straightRunsOf(next);
    const own = new Map<number, number[]>();
    for (const id of others) {
      const beam = (beams.get(id) ?? [id]).filter((one) => others.has(one));
      own.set(beam[0]!, beam);
    }
    let nextId = Math.max(0, ...getMemberSets(next).map((s) => s.id)) + 1;
    return [...own.values()].map((member_ids) => ({
      id: nextId++,
      member_ids,
    }));
  };
  let own: MemberSet[] | undefined;
  const looked = withSelected(next, (selector) => {
    if (selector.type !== "Members" && selector.type !== "MemberSets")
      return selector;
    const reads = readsMember(data, selector);
    if (!were.every((m) => reads(m.id))) return selector;
    if (selector.type === "Members")
      return {
        ...selector,
        ids: [...selector.ids, ...members.map((m) => m.id)],
      };
    own ??= setsOfTheOthers();
    const added = [...sets, ...own].map((set) => set.id);
    return { ...selector, ids: [...selector.ids, ...added] };
  });
  return own
    ? withModel(looked, { member_sets: [...getMemberSets(next), ...own] })
    : looked;
}
