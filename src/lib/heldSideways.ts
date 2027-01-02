import type FERS from "~/types/extendedFERS";
import {
  type BucklingRestraint,
  type EntitySelector,
  type MemberSet,
  MemberType,
} from "~/types";
import { DESIGN_LENGTHS } from "./designLengths";
import { dot, sub, unitOf } from "./geometry";
import { upAxis } from "./gravityDirection";
import { axesOf } from "./memberAxes";
import { linesOf } from "./memberLines";
import { type IdsOf, leaningSets, namedSets } from "./memberNames";
import {
  firstSets,
  getMembers,
  getMemberSets,
  getNodes,
  getUnityChecks,
  maxMemberSetId,
  memberIndex,
  memberSetIdOf,
  readsMember,
  withModel,
} from "./modelTree";
import { metresPerModelLength } from "./section/modelUnits";
import { straightRunsOf } from "./straightRuns";

/**
 * Metres between two holds that say "all along": the solver has no other word
 * for it on some members only. At 0.2 m a small section in strong steel loses
 * a little of its moment again.
 */
const ALL_ALONG = 0.1;

const heldLength = (data: FERS): number => {
  const inFeet = /^(ft|in)$/.test(data.settings.unit_settings.lengthUnit ?? "");
  const metres = inFeet ? 0.25 * 0.3048 : ALL_ALONG;
  return Number((metres / metresPerModelLength(data)).toPrecision(6));
};

const holds = (data: FERS, set: MemberSet): boolean =>
  set.ltb_length != null &&
  set.ltb_length * metresPerModelLength(data) <= ALL_ALONG * 1.001;

/** The members that the checks take for held sideways along their whole length. */
export function heldSideways(data: FERS): Set<number> {
  const holding = new Set(
    getMemberSets(data)
      .filter((set) => holds(data, set))
      .map((set) => set.id),
  );
  if (holding.size === 0) return new Set();
  return new Set(
    [...memberSetIdOf(data)]
      .filter(([, set]) => holding.has(set))
      .map(([id]) => id),
  );
}

/**
 * Whether the members of a check are of several kinds: not all one way, as the
 * purlins of a roof are, nor all level, as the beams under a floor. What holds
 * one of them sideways then rarely holds them all.
 */
export function runSeveralWays(data: FERS, selector: EntitySelector): boolean {
  const places = new Map(getNodes(data).map((n) => [n.id, n]));
  const isRead = readsMember(data, selector);
  const ways = getMembers(data)
    .filter((m) => m.member_type === MemberType.Normal && isRead(m.id))
    .flatMap((m) => {
      const [a, b] = [places.get(m.start_node_id), places.get(m.end_node_id)];
      return (a && b && unitOf(sub(b, a))) ?? [];
    });
  const up = upAxis(data.analysis?.options?.gravity_direction);
  return (
    ways.some((way) => Math.abs(dot(way, ways[0]!)) < 0.98) &&
    ways.some((way) => Math.abs(dot(way, up)) > 0.02)
  );
}

const nameOf = (below: MemberSet | null) =>
  below?.classification
    ? `${below.classification}, held sideways`
    : "Held sideways";

const OTHER_LENGTHS = DESIGN_LENGTHS.filter((key) => key !== "ltb_length");

const isNear = (a?: number | null, b?: number | null) =>
  a == null || b == null ? a == b : Math.abs(a - b) <= 1e-6 * Math.abs(b);

/** Whether two sets have one name and say one thing of how their members buckle. */
const saysTheSame = (a: MemberSet, b: MemberSet): boolean =>
  a.classification === b.classification &&
  OTHER_LENGTHS.every((key) => isNear(a[key], b[key])) &&
  JSON.stringify(a.buckling_restraints ?? []) ===
    JSON.stringify(b.buckling_restraints ?? []);

/** What `of` says of a set, asked once: with thousands of members that takes long. */
export function perSet(of: (set: MemberSet) => boolean) {
  const known = new Map<MemberSet, boolean>();
  return (set: MemberSet) => {
    if (!known.has(set)) known.set(set, of(set));
    return known.get(set)!;
  };
}

/** How the solver takes members together for their buckling lengths. */
function beamsIn(data: FERS) {
  const members = memberIndex(data);
  const places = new Map(getNodes(data).map((n) => [n.id, n]));
  const { runs, isShorterAsSet } = straightRunsOf(data);
  // In a set that is not straight AISC 360 calls every length a guess.
  const wantsLines = getUnityChecks(data).some(
    (check) => "Aisc360Steel" in (check.spec ?? {}),
  );

  const { endsOf, isStraight: isLine, lengthOf } = linesOf(data);
  const runOf = (id: number) => runs.get(id) ?? [id];
  /** The sets that leave these members the lengths they have: one that is no line, or a run each. */
  const setsFor = (ids: number[]) =>
    wantsLines || isLine(ids) ? [...new Set(ids.map(runOf))] : [ids];
  const isBeam = perSet((set) => isLine(set.member_ids));
  const settles = perSet(
    (set) =>
      !!set.buckling_restraints?.length ||
      OTHER_LENGTHS.some((key) => set[key] != null) ||
      isBeam(set),
  );
  /** Null too for a set that says nothing: its members have the lengths of their straight runs. */
  const settling = (set: MemberSet | undefined): MemberSet | null =>
    set && settles(set) ? set : null;

  /** The length of a run that the solver would take for a shorter one in a set. */
  const lengthsOf = (run: number[], below: MemberSet | null) => {
    if (!isShorterAsSet(run)) return {};
    const length = lengthOf(run);
    return Object.fromEntries(
      (["y", "z"] as const)
        .filter(
          (axis) =>
            below?.[`buckling_length_${axis}`] == null &&
            below?.[`effective_length_factor_${axis}`] == null,
        )
        .map((axis) => [`buckling_length_${axis}`, length]),
    );
  };
  const restraining = new Map<number, MemberSet[]>();
  const given = new Set(setsOnTop(data));
  for (const set of getMemberSets(data))
    if (set.buckling_restraints?.length && !given.has(set))
      for (const id of set.member_ids)
        restraining.set(id, [...(restraining.get(id) ?? []), set]);
  /** Those in the sets of its members: along a run they all count, along a set only its own. */
  const restraintsOf = (run: number[]) => {
    const sets = new Set(run.flatMap((id) => restraining.get(id) ?? []));
    if (sets.size === 0) return [];
    const [side, ...sides] = run.map(
      (id) => axesOf(members.get(id)!, places)[1]!,
    );
    // Their directions are those of the members they are given for.
    const alike = sides.every(
      (other) =>
        Math.abs(other.reduce((sum, v, i) => sum + v * side![i]!, 0)) > 0.98,
    );
    return alike ? [...sets].flatMap((set) => set.buckling_restraints!) : [];
  };
  /** Those at the nodes of these members: the solver refuses one elsewhere. */
  const onThese = (restraints: Iterable<BucklingRestraint>, ids: number[]) => {
    const nodes = new Set(endsOf(ids).flat());
    return [...restraints].filter((r) => nodes.has(r.node_id));
  };
  /** The set that holds these members and leaves them the lengths of `below`, or of their runs. */
  const holding = (
    below: MemberSet | null,
    ids: number[],
    id: number,
  ): MemberSet => {
    const run = runOf(ids[0] ?? NaN);
    const isRun =
      ids.length > 1 &&
      run.length === ids.length &&
      ids.every((one) => runs.get(one) === run) &&
      !(below && isBeam(below));
    const restraints = new Set([
      ...(below?.buckling_restraints ?? []),
      ...(isRun ? restraintsOf(run) : []),
    ]);
    const set: MemberSet = {
      ...below,
      ...(isRun && lengthsOf(run, below)),
      id,
      classification: nameOf(below),
      ltb_length: heldLength(data),
      member_ids: [...ids].sort((a, b) => a - b),
      buckling_restraints: onThese(restraints, ids),
    };
    delete set.scissor_hinge;
    delete set.scissor_hinge_nodes;
    return set;
  };
  return { members, isBeam, settling, runOf, setsFor, onThese, holding };
}
type Beams = ReturnType<typeof beamsIn>;

/** The sets that hold members and that nothing else goes by. */
function setsOnTop(data: FERS): MemberSet[] {
  const some = getMemberSets(data).filter(
    (set) => holds(data, set) && set.scissor_hinge == null,
  );
  if (some.length === 0) return some;
  const inUse = new Set([...namedSets(data), ...leaningSets(data)]);
  return some.filter((set) => !inUse.has(set.id));
}

/**
 * The sets that `holdSideways` made. One that has been given something of its
 * own is not among them.
 */
function madeSets(data: FERS, beams: () => Beams): Set<MemberSet> {
  const maybe = new Set(setsOnTop(data));
  if (maybe.size === 0) return maybe;
  const { holding } = beams();
  const sets = getMemberSets(data);
  const first = firstSets(sets);
  const without = firstSets(sets.filter((set) => !maybe.has(set)));
  const isMade = (set: MemberSet) => {
    const fits = (below: MemberSet | null) =>
      saysTheSame(set, holding(below, set.member_ids, set.id));
    const under = new Set(
      set.member_ids
        .filter((id) => first.get(id) === set)
        .map((id) => without.get(id) ?? null),
    );
    // A copy of some parts of a beam lies on a set for each of them, and one
    // that said nothing when this was made can be a straight line by now.
    return fits(null) || (under.size > 0 && [...under].every(fits));
  };
  return new Set([...maybe].filter(isMade));
}

/** Those in `next`, also where the edit of `before` changed what they lie on. */
function madeSince(before: FERS, next: FERS, beams: Beams): Set<MemberSet> {
  const made = madeSets(next, () => beams);
  if (before === next) return made;
  // Its own words are still those from before, whatever the set under it says now.
  const was = new Map(
    [...madeSets(before, () => beamsIn(before))].map((set) => [set.id, set]),
  );
  for (const set of setsOnTop(next)) {
    const { buckling_restraints: there = [], ...old } = was.get(set.id) ?? set;
    const left = beams.onThese(there, set.member_ids);
    if (
      was.has(set.id) &&
      saysTheSame(set, { ...old, buckling_restraints: left })
    )
      made.add(set);
  }
  return made;
}

/** The model without the sets in `made`, and with others on top of what is left. */
function onTopOf(data: FERS, beams: Beams, made: Set<MemberSet>) {
  const { members, isBeam, settling, runOf, setsFor, holding } = beams;
  const sets = getMemberSets(data).filter((set) => !made.has(set));
  const first = firstSets(sets);
  const setOf = (id: number) => settling(first.get(id));
  const readers = new Map<MemberSet | null, number[]>();
  for (const id of members.keys()) {
    const set = setOf(id);
    if (!readers.has(set)) readers.set(set, []);
    readers.get(set)!.push(id);
  }

  /** What the solver takes for one beam, but for the parts that another set speaks for. */
  const beamOf = (id: number) => {
    const set = setOf(id);
    return set && isBeam(set)
      ? readers.get(set)!
      : runOf(id).filter((other) => setOf(other) === set);
  };
  /** The sets given by hand that still hold all their members. */
  const holdingYet = (held: Set<number>) => {
    const letGo = new Set(
      [...first].filter(([id]) => !held.has(id)).map(([, set]) => set),
    );
    return new Set(sets.filter((set) => holds(data, set) && !letGo.has(set)));
  };
  /** Set → the members of each of those that are to go on top of it. */
  const listsFor = (held: Set<number>) => {
    const own = holdingYet(held);
    const lists = new Map<MemberSet | null, number[][]>();
    for (const [below, all] of readers) {
      const ids = all.filter((id) => held.has(id) && !own.has(first.get(id)!));
      if (ids.length === 0) continue;
      if (below && ids.length === all.length)
        lists.set(below, [below.member_ids]);
      else lists.set(below, below && isBeam(below) ? [all] : setsFor(ids));
    }
    return lists;
  };
  /** What is held in vain: by a list with a member that is not held, or that reads another set. */
  const unfit = (held: Set<number>) => {
    const own = holdingYet(held);
    return [...listsFor(held)].flatMap(([below, lists]) =>
      lists
        .filter(
          (ids) =>
            ids !== below?.member_ids &&
            ids.some((id) => setOf(id) !== below || !held.has(id)),
        )
        .flat()
        .filter(
          (id) =>
            setOf(id) === below && held.has(id) && !own.has(first.get(id)!),
        ),
    );
  };

  const heldBy = memberSetIdOf(data);
  const numbers = new Set([...made].map((set) => set.id));
  /**
   * The model with these members held, but for the parts of a beam that no set
   * can hold. With `isYetToChange` those too, for `holdAgain` to let go of.
   */
  const withHeld = (wanted: Set<number>, isYetToChange = false) => {
    const held = new Set(wanted);
    if (!isYetToChange) for (const id of unfit(wanted)) held.delete(id);
    const own = holdingYet(held);
    const lists = listsFor(held);
    if (isYetToChange)
      for (const [below, all] of lists)
        lists.set(
          below,
          all
            .map((ids) =>
              ids.filter((id) => held.has(id) && setOf(id) === below),
            )
            .filter((ids) => ids.length > 0),
        );
    const left = new Set(numbers);
    let nextId = maxMemberSetId(data) + 1;
    /** The number of the set that held them before, where there was one. */
    const numberFor = (ids: number[]) =>
      ids.map((id) => heldBy.get(id)!).find((id) => left.delete(id)) ??
      nextId++;
    const on = (below: MemberSet | null) =>
      (lists.get(below) ?? []).map((ids) =>
        holding(below, ids, numberFor(ids)),
      );
    return withModel(data, {
      member_sets: [
        ...on(null),
        ...sets.flatMap((set) => {
          const now =
            holds(data, set) && !own.has(set)
              ? { ...set, ltb_length: null }
              : set;
          return settling(set) ? [...on(set), now] : now;
        }),
      ],
    });
  };
  return { setOf, beamOf, listsFor, unfit, withHeld };
}

export interface Held {
  data: FERS;
  /** The members this changed something for. */
  changed: number[];
  /** Those of them that were not picked, but are one beam with one that was. */
  along: number[];
}

/**
 * The model with the picked members held sideways along their whole length, or
 * no longer. Nothing changes where no set can say so: for a part of a beam whose
 * other parts are in a set with buckling lengths of its own.
 *
 * The solver reads that from the first member set that lists a member, and takes
 * a set that is one straight line for one beam, which its other buckling lengths
 * then follow. So that those stay what they are, the members get a set of their
 * own that is no line, or else one straight run, before the sets they are in.
 */
export function holdSideways(
  data: FERS,
  picked: number[],
  hold: boolean,
): Held {
  const beams = beamsIn(data);
  const { setOf, beamOf, listsFor, unfit, withHeld } = onTopOf(
    data,
    beams,
    madeSets(data, () => beams),
  );
  const before = heldSideways(data);
  const held = new Set(before);
  // What the solver takes for one beam is held as one.
  const taken = new Set<number>();
  const take = (ids: number[]) => {
    for (const id of ids) {
      if (!beams.members.has(id) || taken.has(id)) continue;
      for (const part of beamOf(id)) {
        taken.add(part);
        if (hold) held.add(part);
        else held.delete(part);
      }
    }
  };
  take(picked);
  // One that was held in part, by hand or as it became longer, goes along.
  let lists = listsFor(held);
  for (let size = 0; size < taken.size; lists = listsFor(held)) {
    size = taken.size;
    for (const [below, own] of lists)
      take(own.flat().filter((id) => setOf(id) === below && !held.has(id)));
  }

  const changed = [...taken].filter((id) => before.has(id) !== hold);
  const isCut = unfit(held).some((id) => taken.has(id));
  if (changed.length === 0 || isCut) return { data, changed: [], along: [] };

  const wanted = new Set(picked);
  return {
    data: withHeld(held),
    changed: changed.sort((a, b) => a - b),
    along: changed.filter((id) => !wanted.has(id)),
  };
}

/**
 * `now`, halfway through an edit of `before`, as it is under the sets that
 * `holdSideways` made, and what holds the same members again in what the edit
 * makes of it: held or not, an edit then does the same to what lies under them.
 */
export function underHolding(before: FERS, now: FERS) {
  const made =
    setsOnTop(now).length === 0
      ? new Set<MemberSet>()
      : madeSince(before, now, beamsIn(now));
  const readBy = memberSetIdOf(now);
  return {
    bare:
      made.size === 0
        ? now
        : withModel(now, {
            member_sets: getMemberSets(now).filter((set) => !made.has(set)),
          }),
    /** `membersOf` has what is left in `data` of a member. */
    holdOn: (data: FERS, membersOf: IdsOf = (id) => [id]): FERS => {
      if (made.size === 0) return data;
      const there = memberIndex(data);
      const sets = getMemberSets(data);
      const taken = new Set(sets.map((set) => set.id));
      let nextId = Math.max(maxMemberSetId(now), maxMemberSetId(data)) + 1;
      const onTop = [...made]
        .map((set) => ({
          ...set,
          id: taken.has(set.id) ? nextId++ : set.id,
          member_ids: set.member_ids
            .filter((id) => readBy.get(id) === set.id)
            .flatMap(membersOf)
            .filter((id) => there.has(id)),
        }))
        .filter((set) => set.member_ids.length > 0);
      if (onTop.length === 0) return data;
      const next = withModel(data, { member_sets: [...onTop, ...sets] });
      return onTopOf(next, beamsIn(next), new Set(onTop)).withHeld(
        heldSideways(next),
        true,
      );
    },
  };
}

/** What the lengths of members come from, besides the members themselves. */
const isAsItWas = (before: FERS, next: FERS) =>
  before.model === next.model &&
  before.analysis?.options === next.analysis?.options &&
  before.analysis?.unity_checks === next.analysis?.unity_checks;

/**
 * `next`, which an edit made of `before`, with what is held in it in the sets
 * that `holdSideways` would make now. What the members are one beam with may have
 * changed, and so may the lengths in their own sets. A part of a beam that no set
 * can hold any longer is let go.
 */
export function holdAgain(before: FERS, next: FERS): FERS {
  if (isAsItWas(before, next) || setsOnTop(next).length === 0) return next;
  const beams = beamsIn(next);
  const made = madeSince(before, next, beams);
  if (made.size === 0) return next;

  const again = onTopOf(next, beams, made).withHeld(heldSideways(next));
  const isSame =
    JSON.stringify(getMemberSets(again)) ===
    JSON.stringify(getMemberSets(next));
  return isSame ? next : again;
}
