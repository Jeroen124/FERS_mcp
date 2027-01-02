/**
 * What a member set says of its members, and what it says of their copies: how
 * they buckle, their hinge, their lean and their temperature.
 */
import type { Member, MemberSet, Node, TranslationImperfection } from "~/types";
import type FERS from "~/types/extendedFERS";
import { saysHowItBuckles } from "./designLengths";
import { distance } from "./geometry";
import { underHolding } from "./heldSideways";
import { linesOf } from "./memberLines";
import { leaningSets, renameMembers, renameSelected } from "./memberNames";
import {
  getImperfectionCases,
  getMemberSets,
  maxMemberSetId,
  withAnalysis,
  withModel,
} from "./modelTree";

/**
 * The sets that are one straight beam in parts, and named: what a member
 * becomes when it is split. The solver measures along such a set only while it
 * stays straight. After that it follows the straight run through each part,
 * which the AISC 360 check takes for a guess.
 */
export function beamsInParts(data: FERS): Set<number> {
  const named = getMemberSets(data).filter(
    (set) => set.classification && (set.member_ids?.length ?? 0) > 1,
  );
  if (named.length === 0) return new Set();
  const { isStraight } = linesOf(data);
  return new Set(
    named.filter((set) => isStraight(set.member_ids)).map((set) => set.id),
  );
}

/**
 * The sets that are what they are by where their members stand. The solver takes
 * one straight line for one whole beam, also of a single member; it spreads a
 * lean over the whole set, and it puts a hinge or a restraint at nodes of the set.
 * With a copy in it, the members that were there would be calculated otherwise.
 */
export function setsApart(data: FERS): Set<number> {
  const { isStraight } = linesOf(data);
  const leaning = leaningSets(data);
  return new Set(
    getMemberSets(data)
      .filter(
        (set) =>
          set.scissor_hinge != null ||
          !!set.buckling_restraints?.length ||
          leaning.has(set.id) ||
          isStraight(set.member_ids),
      )
      .map((set) => set.id),
  );
}

/** Whether the solver measures its members along it, and it says nothing else of them. */
export const isPlainBeam = (
  set: MemberSet,
  leaning: Set<number>,
  { isStraight }: Pick<ReturnType<typeof linesOf>, "isStraight">,
) =>
  !saysHowItBuckles(set) &&
  set.scissor_hinge == null &&
  !leaning.has(set.id) &&
  isStraight(set.member_ids);

/** Copies made in one go, by the number of what each is a copy of. */
export interface Copies {
  nodes: Map<number, Node>;
  members: Map<number, Member>;
}

/** What `set` says, for members on copies of its nodes, or on some of its own. */
export function setOfCopies(
  set: MemberSet,
  id: number,
  memberIds: number[],
  copyOfNode: Map<number, Pick<Node, "id">>,
): MemberSet {
  const copy: MemberSet = { ...set, id, member_ids: memberIds };
  // The solver refuses a hinge or a restraint at a node that is not in the set.
  if (set.buckling_restraints)
    copy.buckling_restraints = set.buckling_restraints.flatMap((r) => {
      const node = copyOfNode.get(r.node_id);
      return node ? [{ ...r, node_id: node.id }] : [];
    });
  if (set.scissor_hinge_nodes)
    copy.scissor_hinge_nodes = set.scissor_hinge_nodes.flatMap(
      (node) => copyOfNode.get(node)?.id ?? [],
    );
  // An empty list is refused, as a hinge on no member is, and no list means every node.
  if (copy.scissor_hinge_nodes?.length === 0 || memberIds.length === 0) {
    delete copy.scissor_hinge;
    delete copy.scissor_hinge_nodes;
  }
  return copy;
}

const isAlike = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/**
 * A copy of a set leans as much a metre as the set does. The solver reaches the
 * given size at the node furthest from where the first member starts, so a copy
 * of a part of a set has less to reach.
 */
function withLeaningCopies(data: FERS, copiesOf: Map<number, number[]>): FERS {
  const leaning = leaningSets(data);
  if (![...copiesOf.keys()].some((id) => leaning.has(id))) return data;
  const { at, endsOf } = linesOf(data);
  const sets = new Map(getMemberSets(data).map((s) => [s.id, s]));
  const reachOf = (id: number) => {
    const nodes = endsOf(sets.get(id)?.member_ids ?? []).flat();
    const [base, ...others] = nodes.flatMap((node) => at(node) ?? []);
    return base ? Math.max(0, ...others.map((p) => distance(base, p))) : 0;
  };
  const isSame = (a: TranslationImperfection, b: TranslationImperfection) =>
    isAlike(a.magnitude, b.magnitude) && String(a.axis) === String(b.axis);
  return withAnalysis(data, {
    imperfection_cases: getImperfectionCases(data).map((c) => {
      const leans = c.translation_imperfections ?? [];
      const all = [...leans];
      for (const lean of leans)
        for (const id of lean.memberset_ids) {
          const copies = copiesOf.get(id) ?? [];
          const reach = copies.length > 0 ? reachOf(id) : 0;
          if (reach === 0) continue;
          // Each copy has the same members, on nodes as far apart.
          const own = {
            ...lean,
            memberset_ids: copies,
            magnitude: (lean.magnitude * reachOf(copies[0]!)) / reach,
          };
          const there = all.findIndex((one) => isSame(one, own));
          if (there < 0) all.push(own);
          else
            all[there] = {
              ...all[there]!,
              memberset_ids: [...all[there]!.memberset_ids, ...copies],
            };
        }
      return leans.length > 0 ? { ...c, translation_imperfections: all } : c;
    }),
  });
}

/**
 * The model with the copies that are in it in the sets of their originals, or in
 * copies of the set where it is in `apart`; what looked at an original looks at
 * its copies too.
 */
export function withSetsOfCopies(
  given: FERS,
  copies: Copies[],
  apart: Set<number>,
): FERS {
  const { bare: data, holdOn } = underHolding(given, given);
  const sets = getMemberSets(data);
  const lines = linesOf(data);
  const leaning = leaningSets(data);
  /** Of some pieces of a beam: the solver goes on over a gap in a set. */
  const inBeams = (set: MemberSet, ids: number[]) =>
    ids.length > 1 &&
    ids.length < set.member_ids.length &&
    isPlainBeam(set, leaning, lines) &&
    lines.partsOf(set.member_ids).length === 1
      ? lines.partsOf(ids)
      : [ids];
  let nextSetId = maxMemberSetId(data) + 1;
  const copiesOfSet = new Map<number, number[]>();
  const next = withModel(data, {
    member_sets: sets.flatMap((set) => {
      const theirs = copies
        .map(({ nodes, members }) => ({
          nodes,
          ids: (set.member_ids ?? []).flatMap(
            (id) => members.get(id)?.id ?? [],
          ),
        }))
        .filter(({ ids }) => ids.length > 0);
      if (theirs.length === 0) return [set];
      if (!apart.has(set.id)) {
        const added = theirs.flatMap(({ ids }) => ids);
        return [{ ...set, member_ids: [...set.member_ids, ...added] }];
      }
      const own = theirs.flatMap(({ nodes, ids }) =>
        inBeams(set, ids).map((beam) =>
          setOfCopies(set, nextSetId++, beam, nodes),
        ),
      );
      copiesOfSet.set(
        set.id,
        own.map((s) => s.id),
      );
      return [set, ...own];
    }),
  });
  const asItIs = (id: number) => [id];
  const withCopies = (id: number) => [
    id,
    ...copies.flatMap(({ members }) => members.get(id)?.id ?? []),
  ];
  // Not the groups: those are what someone put in them.
  const looked = renameSelected(next, withCopies, asItIs);
  if (copiesOfSet.size === 0) return holdOn(looked, withCopies);
  const leant = withLeaningCopies(
    renameMembers(looked, asItIs, (id) => [id, ...(copiesOfSet.get(id) ?? [])]),
    copiesOfSet,
  );
  return holdOn(leant, withCopies);
}
