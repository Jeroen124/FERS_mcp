/**
 * What names a member or a member set, apart from the loads on a member: the
 * checks, the result requests, the groups and a temperature of a set. When
 * members make way for others, or go, the names have to follow.
 */
import type { EntitySelector, MemberEndRef, TemperatureLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  getEntityGroups,
  getImperfectionCases,
  getLoadCases,
  getUnityChecks,
  withAnalysis,
  withWorkspace,
} from "./modelTree";

/** What a set is called that an edit made. */
export const nameOfMembers = (ids: number[]) =>
  `${ids.length === 1 ? "Member" : "Members"} ${ids.join(", ")}`;

/** Whether nobody named it. The numbers can be old: a cut member has other ones. */
export const isNameOfMembers = (name: string | null | undefined) =>
  !name || /^Members? \d+(, \d+)*$/.test(name);

/** The members (or sets) that a named one stands for from now on. */
export type IdsOf = (id: number) => number[];

const named = (ids: number[], idsOf: IdsOf) => [...new Set(ids.flatMap(idsOf))];

type Selected = (selector: EntitySelector) => EntitySelector;

const renamed =
  (membersOf: IdsOf, setsOf: IdsOf): Selected =>
  (selector) => {
    if (selector.type === "Members")
      return { ...selector, ids: named(selector.ids, membersOf) };
    if (selector.type === "MemberSets")
      return { ...selector, ids: named(selector.ids, setsOf) };
    return selector;
  };

/** A request that is left without any name goes: the solver refuses one for nothing. */
function inRequests(data: FERS, selected: Selected): FERS {
  const requests = data.analysis.options?.result_requests;
  if (!requests?.length) return data;
  const all = (selectors: EntitySelector[]) =>
    selectors
      .map(selected)
      .filter((s) => !Array.isArray(s.ids) || s.ids.length > 0);
  return withAnalysis(data, {
    options: {
      ...data.analysis.options,
      result_requests: requests.flatMap((r) => {
        const members = r.members && all(r.members);
        const nodes =
          r.nodes?.type === "NodesOfMembers"
            ? { ...r.nodes, members: all(r.nodes.members as EntitySelector[]) }
            : null;
        const emptied =
          (r.members?.length && !members!.length) ||
          (nodes && !nodes.members.length);
        return emptied
          ? []
          : [{ ...r, ...(members && { members }), ...(nodes && { nodes }) }];
      }),
    },
  });
}

function inChecks(data: FERS, selected: Selected): FERS {
  const checks = getUnityChecks(data);
  if (checks.length === 0) return data;
  return withAnalysis(data, {
    unity_checks: checks.map((c) => ({
      ...c,
      applies_to: selected(c.applies_to),
    })),
  });
}

/**
 * The joints without the ends of members that go: the next member could take
 * the number, and the joint with it.
 */
export function withoutJointsOn(data: FERS, removed: Set<number>): FERS {
  return inChecks(data, (selector) =>
    selector.type === "MemberEnds"
      ? {
          ...selector,
          ends: (selector.ends as MemberEndRef[])
            .filter((e) => !removed.has(e.member_id))
            .map((e) =>
              e.supporting_member != null && removed.has(e.supporting_member)
                ? { ...e, supporting_member: null }
                : e,
            ),
        }
      : selector,
  );
}

/** The result requests with their names replaced. */
export const renameInRequests = (
  data: FERS,
  membersOf: IdsOf,
  setsOf: IdsOf,
): FERS => inRequests(data, renamed(membersOf, setsOf));

/** The checks and the result requests, each about what `selected` makes of it. */
export const withSelected = (data: FERS, selected: Selected): FERS =>
  inChecks(inRequests(data, selected), selected);

/** The checks and the result requests with their names replaced. */
export const renameSelected = (
  data: FERS,
  membersOf: IdsOf,
  setsOf: IdsOf,
): FERS => withSelected(data, renamed(membersOf, setsOf));

/** The temperatures of a set, each on all that stand for that set. */
function heatOfSets(
  loads: TemperatureLoad[],
  setsOf: IdsOf,
): TemperatureLoad[] {
  let nextId = Math.max(0, ...loads.map((l) => l.id)) + 1;
  return loads.flatMap((load) => {
    const { target } = load;
    if (target.kind !== "MemberSet") return [load];
    return setsOf(target.member_set_id).map((member_set_id, i) =>
      i === 0 && member_set_id === target.member_set_id
        ? load
        : {
            ...load,
            // Loads of one case are told apart by their id.
            id: i === 0 ? load.id : nextId++,
            target: { ...target, member_set_id },
          },
    );
  });
}

/** The model with every named member and set replaced by those given. */
export function renameMembers(
  data: FERS,
  membersOf: IdsOf,
  setsOf: IdsOf,
): FERS {
  let next = renameSelected(data, membersOf, setsOf);
  const cases = getLoadCases(data);
  if (cases.some((lc) => lc.temperature_loads?.length)) {
    next = withAnalysis(next, {
      load_cases: cases.map((lc) =>
        lc.temperature_loads?.length
          ? {
              ...lc,
              temperature_loads: heatOfSets(lc.temperature_loads, setsOf),
            }
          : lc,
      ),
    });
  }
  const groups = getEntityGroups(data);
  if (groups.length > 0) {
    next = withWorkspace(next, {
      entity_groups: groups.map((g) => ({
        ...g,
        ...(g.member_ids && { member_ids: named(g.member_ids, membersOf) }),
        ...(g.member_set_ids && {
          member_set_ids: named(g.member_set_ids, setsOf),
        }),
      })),
    });
  }
  return next;
}

/** The sets whose nodes an imperfection moves, by their place in the set. */
export const leaningSets = (data: FERS): Set<number> =>
  new Set(
    getImperfectionCases(data).flatMap((c) =>
      (c.translation_imperfections ?? []).flatMap((t) => t.memberset_ids),
    ),
  );

/** The sets that a check, a result request, a temperature or a group names. */
export function namedSets(data: FERS): Set<number> {
  const found = new Set<number>();
  renameMembers(
    data,
    (id) => [id],
    (id) => {
      found.add(id);
      return [id];
    },
  );
  return found;
}
