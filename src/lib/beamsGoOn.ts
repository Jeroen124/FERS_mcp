import type { MemberSet } from "~/types";
import type FERS from "~/types/extendedFERS";
import { saysHowItBuckles } from "./designLengths";
import { perSet, underHolding } from "./heldSideways";
import { freeEndsIn, linesOf } from "./memberLines";
import {
  isNameOfMembers,
  leaningSets,
  namedSets,
  nameOfMembers,
  renameMembers,
} from "./memberNames";
import { isPlainBeam } from "./memberSets";
import {
  firstSets,
  getMemberSets,
  maxMemberSetId,
  memberIndex,
  withModel,
} from "./modelTree";
import { straightRunsOf, supportsIn } from "./straightRuns";

/** Whether nobody named a set but an edit, after its members or as the one it cut. */
function isNamedByEdits(data: FERS) {
  const members = memberIndex(data);
  return ({ classification, member_ids }: MemberSet) =>
    isNameOfMembers(classification) ||
    member_ids.some((id) => members.get(id)?.classification === classification);
}

/**
 * The solver takes a member set that is one straight line for one whole beam. Where
 * members in line meet at one of `nodes` and nothing else does, they are one beam,
 * whatever sets they came with: each by itself would buckle over its own length
 * only. So they get one set together, before the others. Without any set they need
 * one only on a support that leaves them free to twist: the solver stops there.
 */
function withOneSetEach(data: FERS, nodes: Set<number>): FERS {
  const were = getMemberSets(data);
  const { endsOf, isStraight, lengthOf } = linesOf(data);
  const { runs, beams, isShorterAsSet } = straightRunsOf(data);
  const goesOnAtNodes = (beam: number[]) => {
    const seen = new Set<number>();
    return endsOf(beam)
      .flat()
      .some((node) => (seen.has(node) ? nodes.has(node) : !seen.add(node)));
  };
  const found = [...new Set(beams.values())].filter(
    (beam) => beam.length > 1 && goesOnAtNodes(beam),
  );
  if (found.length === 0) return data;

  const isBeam = perSet(
    (set) => !saysHowItBuckles(set) && isStraight(set.member_ids),
  );
  const inUse = new Set([...namedSets(data), ...leaningSets(data)]);
  const isUnnamed = isNamedByEdits(data);
  /** One that nobody would miss. */
  const isSpare = (set: MemberSet) =>
    isBeam(set) &&
    !inUse.has(set.id) &&
    set.scissor_hinge == null &&
    isUnnamed(set);

  let sets = were;
  let nextId = maxMemberSetId(data) + 1;
  const firstOf = firstSets(were);
  for (const members of found) {
    const isCut = members.some((id) => runs.get(id) !== runs.get(members[0]!));
    const beam = new Set(members);
    // Such a set can go on past them: the solver takes it for one beam there too.
    const along = new Set<MemberSet>();
    for (const id of beam) {
      const set = firstOf.get(id);
      if (!set || along.has(set) || !isBeam(set)) continue;
      along.add(set);
      set.member_ids.forEach((other) => beam.add(other));
    }
    // A member with lengths that someone gave it keeps those.
    const silent = [...beam].filter((id) => {
      const set = firstOf.get(id);
      return !set || !saysHowItBuckles(set);
    });
    const theirs = new Set(silent.map((id) => firstOf.get(id)));
    const isWhole = silent.length === beam.size;
    const [first] = theirs;
    if (isWhole && theirs.size === 1 && first && isBeam(first)) continue;
    const readsSet = sets.findIndex(
      (set) => theirs.has(set) && (isCut || isBeam(set)),
    );
    if (silent.length === 0 || (readsSet < 0 && !isCut)) continue;
    const at = readsSet < 0 ? sets.length : readsSet;

    const spare = new Set(
      [...theirs].filter(
        (set) =>
          set && isSpare(set) && set.member_ids.every((id) => beam.has(id)),
      ),
    );
    const length = lengthOf([...beam]);
    const own: MemberSet = {
      id: [...spare][0]?.id ?? nextId++,
      classification: nameOfMembers(silent),
      member_ids: silent,
      ...((!isWhole || isShorterAsSet(members)) && {
        buckling_length_y: length,
        buckling_length_z: length,
        ltb_length: length,
      }),
    };
    sets = [...sets.slice(0, at), own, ...sets.slice(at)].filter(
      (set) => !spare.has(set),
    );
    for (const id of silent) firstOf.set(id, own);
  }
  return sets === were ? data : withModel(data, { member_sets: sets });
}

/** The same in `next`, which an edit made of `before`. */
export function withBeamsThatGoOn(
  before: FERS,
  next: FERS,
  nodes: Set<number>,
): FERS {
  if (nodes.size === 0) return next;
  const { bare, holdOn } = underHolding(before, next);
  const after = withOneSetEach(bare, nodes);
  return after === bare ? next : holdOn(after);
}

const isSameIn = (
  lists: readonly (keyof FERS["model"])[],
  before: FERS,
  next: FERS,
) => lists.every((list) => before.model[list] === next.model[list]);

/**
 * A set in one line is one beam to the solver, over a gap too, and while it ends
 * free no support on its way counts. So where an edit took a piece out of one, or
 * put a support under it that ends a beam, what is on either side is a beam by
 * itself. A set that someone named stays one over such a support, unless it ends
 * free: then it ends where this edit made the support hold it.
 */
export function withBeamsBroken(before: FERS, next: FERS): FERS {
  // Where only the sets change, the beam still goes on through what one of them lost.
  if (isSameIn(["nodes", "members", "nodal_supports"], before, next))
    return next;
  // A new set can have the number of one that held members.
  const { bare } = underHolding(before, before);
  const were = new Map(getMemberSets(bare).map((s) => [s.id, s]));
  const [was, is] = [linesOf(before), linesOf(next)];
  const [stood, stands] = [supportsIn(before), supportsIn(next)];
  const leaning = leaningSets(next);
  const isUnnamed = isNamedByEdits(next);
  const endsFree = freeEndsIn(next);
  const isNewlyHeld = (at: number, to: number) =>
    stands.endsBeam(at, to) && !stood.endsBeam(at, to);

  const partsOf = (set: MemberSet): number[][] => {
    const old = were.get(set.id);
    const isOurs = isUnnamed(set);
    const isHeld = isOurs
      ? stands.endsBeam
      : old && endsFree(set.member_ids)
        ? isNewlyHeld
        : undefined;
    const parts = is.partsOf(set.member_ids, isHeld);
    if (parts.length < 2) return [];
    const hasNewGap =
      old &&
      is.partsOf(set.member_ids).length > 1 &&
      was.partsOf(old.member_ids).length === 1 &&
      isPlainBeam(old, leaning, was);
    const hadParts = old
      ? was.partsOf(old.member_ids, isOurs ? stood.endsBeam : undefined).length
      : 1;
    const isEnded =
      isHeld && parts.length > hadParts && isPlainBeam(set, leaning, is);
    return hasNewGap || isEnded ? parts : [];
  };

  let nextId = maxMemberSetId(next) + 1;
  const own = new Map<number, number[]>();
  const member_sets = getMemberSets(next).flatMap((set) => {
    const parts = partsOf(set);
    if (parts.length < 2) return [set];
    const sets = parts.map((member_ids, i) => ({
      ...set,
      id: i === 0 ? set.id : nextId++,
      member_ids,
      ...(isNameOfMembers(set.classification) && {
        classification: nameOfMembers(member_ids),
      }),
    }));
    own.set(
      set.id,
      sets.map((s) => s.id),
    );
    return sets;
  });
  if (own.size === 0) return next;
  return renameMembers(
    withModel(next, { member_sets }),
    (id) => [id],
    (id) => own.get(id) ?? [id],
  );
}

/**
 * Where members in line go on in one beam, and did not before the edit: what held
 * them apart went, or was not copied along. Also where a support that leaves them
 * free to twist came or went, for the solver stops there. `originals` has, by the
 * number of a copy, that of the member it was made of.
 */
export function nodesLetGo(
  before: FERS,
  next: FERS,
  originals?: Map<number, number>,
): Set<number> {
  const nodes = new Set<number>();
  const holds = [
    "nodes",
    "members",
    "nodal_supports",
    "plate_surfaces",
    "plate_elements",
  ] as const;
  if (isSameIn(holds, before, next)) return nodes;
  const [was, is] = [straightRunsOf(before), straightRunsOf(next)];
  const { endsOf } = linesOf(next);
  for (const beam of new Set(is.beams.values())) {
    if (beam.length < 2) continue;
    const at = new Map<number, number[]>();
    for (const id of beam) {
      const old = originals?.get(id) ?? id;
      if (!was.beams.has(old)) continue;
      for (const node of endsOf([id]).flat()) {
        const there = at.get(node) ?? [];
        const isNew = there.some((other) => {
          const oldOther = originals?.get(other) ?? other;
          const wereIn = (runs: Map<number, number[]>) =>
            runs.get(oldOther) === runs.get(old);
          const areInOneRun = is.runs.get(other) === is.runs.get(id);
          return !wereIn(was.beams) || wereIn(was.runs) !== areInOneRun;
        });
        if (isNew) nodes.add(node);
        at.set(node, [...there, id]);
      }
    }
  }
  return nodes;
}

/** Members in line that nothing holds apart any more are one beam from now on. */
export const withBeamsLeftOver = (
  before: FERS,
  next: FERS,
  originals?: Map<number, number>,
): FERS => withBeamsThatGoOn(before, next, nodesLetGo(before, next, originals));
