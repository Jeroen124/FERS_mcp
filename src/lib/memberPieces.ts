/**
 * Members that make way for others: a split member for its pieces, a doubled
 * one for the member it lies on. What named the old member goes over to the
 * new ones, and each load to the pieces it lies on, so the model carries and
 * checks the same as before.
 */
import type FERS from "~/types/extendedFERS";
import type {
  Aisc360SteelSpec,
  DistributedLoad,
  Member,
  MemberEndRef,
  MemberSet,
  Node,
  TemperatureLoad,
} from "~/types";
import { saysHowItBuckles } from "./designLengths";
import { looseEnds } from "./geometry";
import { axesOf } from "./memberAxes";
import { perSet, underHolding } from "./heldSideways";
import { linesOf } from "./memberLines";
import {
  type IdsOf,
  leaningSets,
  nameOfMembers,
  renameMembers,
} from "./memberNames";
import {
  getMembers,
  getMemberSets,
  getUnityChecks,
  maxMemberSetId,
  memberIndex,
  withAnalysis,
  withModel,
} from "./modelTree";
import { type StraightRuns, straightRunsOf } from "./straightRuns";
import { setWithout } from "./transformOps";

/**
 * A member that takes over the stretch `from`–`to` of the old one, as
 * fractions of its length; `from` > `to` when it runs the other way.
 */
export interface Piece {
  member: Member;
  from: number;
  to: number;
  /** From the old member's axes to this one's; left out when they are the same. */
  turn?: (local: number[]) => number[];
}

/** Old member id → the members that take its place, from its start on. */
export type Pieces = Map<number, Piece[]>;

const EPS = 1e-9;

// ── Loads ────────────────────────────────────────────────────────────────────

/** Rounded to 0 and 1: the solver refuses a load a hair past either end. */
const fraction = (at: number, { from, to }: Piece): number => {
  const f = (at - from) / (to - from);
  if (Math.abs(f) < EPS) return 0;
  return Math.abs(f - 1) < EPS ? 1 : f;
};

const turnedOffset = (offset: number[] | null | undefined, piece: Piece) =>
  piece.turn && offset
    ? { offset: piece.turn([0, offset[0]!, offset[1]!]).slice(1) }
    : {};

/** The part of a load that lies on `piece`, or null when none of it does. */
function stretchOn(
  load: DistributedLoad,
  piece: Piece,
): DistributedLoad | null {
  const { from, to } = piece;
  const low = Math.max(load.start_frac, Math.min(from, to));
  const high = Math.min(load.end_frac, Math.max(from, to));
  if (high - low <= EPS) return null;
  const sizeAt = (x: number) => {
    if (x === load.end_frac) return load.end_magnitude;
    const share = (x - load.start_frac) / (load.end_frac - load.start_frac);
    return load.magnitude + share * (load.end_magnitude - load.magnitude);
  };
  const [start, end] = from < to ? [low, high] : [high, low];
  return {
    ...load,
    member: piece.member.id,
    start_frac: fraction(start, piece),
    end_frac: fraction(end, piece),
    magnitude: sizeAt(start),
    end_magnitude: sizeAt(end),
    ...turnedOffset(load.offset, piece),
  };
}

function distributedOnPieces(
  loads: DistributedLoad[],
  pieces: Pieces,
): DistributedLoad[] {
  let nextId = Math.max(0, ...loads.map((l) => l.id)) + 1;
  return loads.flatMap((load) => {
    const parts = pieces
      .get(load.member)
      ?.map((piece) => stretchOn(load, piece))
      .filter((part) => part !== null);
    // Loads of one case are told apart by their id.
    return (
      parts?.map((part, i) => (i === 0 ? part : { ...part, id: nextId++ })) ?? [
        load,
      ]
    );
  });
}

interface AtPoint {
  member: number;
  position: number;
}

const HAIR = 1e-4;

/**
 * Where a load goes on its piece: one a hair from a cut goes on it, and one a
 * hair from another load goes where that one is. The solver takes two that
 * close for one place as well.
 */
function placesOn(data: FERS, pieces: Pieces) {
  const inside = (at: number) => at > 0 && at < 1;
  const taken = new Map<number, number[]>();
  for (const { member, from, to } of [...pieces.values()].flat())
    taken.set(member.id, [
      ...(taken.get(member.id) ?? []),
      ...(inside(from) ? [0] : []),
      ...(inside(to) ? [1] : []),
    ]);
  for (const lc of data.analysis.load_cases ?? []) {
    const loads: AtPoint[] = [
      ...(lc.member_point_loads ?? []),
      ...(lc.member_point_moments ?? []),
    ];
    for (const { member, position } of loads)
      if (inside(position)) taken.get(member)?.push(position);
  }
  return (member: number, at: number): number => {
    if (!inside(at)) return at;
    const there = taken.get(member)!;
    const near = there.find((t) => Math.abs(t - at) < HAIR);
    if (near === undefined) there.push(at);
    return near ?? at;
  };
}

/** On a cut, the load goes on the piece before it: the same point either way. */
function pointOnPiece<
  T extends AtPoint & {
    axes?: string;
    direction: number[];
    offset?: number[] | null;
  },
>(load: T, pieces: Pieces, placeOn: ReturnType<typeof placesOn>): T {
  const parts = pieces.get(load.member);
  if (!parts) return load;
  const piece =
    parts.find((p) => load.position <= Math.max(p.from, p.to) + EPS) ??
    parts[parts.length - 1]!;
  return {
    ...load,
    member: piece.member.id,
    position: placeOn(piece.member.id, fraction(load.position, piece)),
    ...(piece.turn &&
      load.axes === "local" && { direction: piece.turn(load.direction) }),
    ...turnedOffset(load.offset, piece),
  };
}

/**
 * Each piece as warm as the member it is from. A member that another one lies
 * on keeps a temperature it has, and takes the other's if it has none: two in
 * one place are not twice as warm.
 */
function temperaturesOnPieces(
  data: FERS,
  loads: TemperatureLoad[],
  pieces: Pieces,
): TemperatureLoad[] {
  const sets = getMemberSets(data);
  const heats = ({ target }: TemperatureLoad, member: number) =>
    target.kind === "Member"
      ? target.member_id === member
      : target.kind === "MemberSet" &&
        !!sets
          .find((s) => s.id === target.member_set_id)
          ?.member_ids.includes(member);
  let nextId = Math.max(0, ...loads.map((l) => l.id)) + 1;
  let next = loads;
  for (const [old, parts] of pieces) {
    const own = ({ target }: TemperatureLoad) =>
      target.kind === "Member" && target.member_id === old;
    const lying = parts.length === 1 ? parts[0]!.member.id : null;
    const stays = lying !== null && next.some((l) => heats(l, lying));
    next = next.flatMap((load) => {
      const goes = !stays && (lying === null ? own(load) : heats(load, old));
      const moved = goes
        ? parts.map((piece, i) => {
            const [, y, z] =
              piece.turn?.([0, load.delta_t_y ?? 0, load.delta_t_z ?? 0]) ?? [];
            return {
              ...load,
              id: i === 0 && own(load) ? load.id : nextId++,
              target: { kind: "Member" as const, member_id: piece.member.id },
              ...(piece.turn && { delta_t_y: y, delta_t_z: z }),
            };
          })
        : [];
      return own(load) ? moved : [load, ...moved];
    });
  }
  return next;
}

// ── What names a member ──────────────────────────────────────────────────────

/** A joint stays at its node: on the piece that has that end of the old member. */
function jointsOnPieces(next: FERS, pieces: Pieces): FERS {
  const checks = getUnityChecks(next);
  if (!checks.some((c) => c.applies_to.type === "MemberEnds")) return next;
  const members = memberIndex(next);
  const nodeOf = ({ member_id, end }: MemberEndRef) => {
    const m = members.get(member_id);
    return end === "start" ? m?.start_node_id : m?.end_node_id;
  };
  const meets = (m: Member, node: number | undefined) =>
    m.start_node_id === node || m.end_node_id === node;
  const moved = (ref: MemberEndRef): MemberEndRef => {
    const old = ref.end === "start" ? 0 : 1;
    const piece = pieces
      .get(ref.member_id)
      ?.find((p) => p.from === old || p.to === old);
    const own: MemberEndRef = {
      ...ref,
      ...(piece && {
        member_id: piece.member.id,
        end: piece.from === old ? "start" : "end",
      }),
    };
    const carriedBy = pieces.get(ref.supporting_member ?? NaN);
    const carrier = carriedBy?.find((p) => meets(p.member, nodeOf(own)));
    return {
      ...own,
      ...(carriedBy && { supporting_member: carrier?.member.id ?? null }),
    };
  };
  return withAnalysis(next, {
    unity_checks: checks.map((c) =>
      c.applies_to.type === "MemberEnds"
        ? {
            ...c,
            applies_to: {
              ...c.applies_to,
              ends: (c.applies_to.ends as MemberEndRef[]).map(moved),
            },
          }
        : c,
    ),
  });
}

/**
 * The model with the loads on each old member moved to its pieces, and with
 * the pieces named wherever it was. The old members themselves, and the sets
 * they are in, are the caller's.
 */
export function handOver(
  data: FERS,
  pieces: Pieces,
  setsOf: IdsOf = (id) => [id],
): FERS {
  if (pieces.size === 0) return data;
  const next = renameMembers(
    data,
    (id) => pieces.get(id)?.map((p) => p.member.id) ?? [id],
    setsOf,
  );
  const placeOn = placesOn(data, pieces);
  return withAnalysis(
    withModel(jointsOnPieces(next, pieces), {
      members: getMembers(next).map((m) => {
        const orientedBy = pieces.get(m.reference_member ?? NaN)?.[0]?.member;
        if (!orientedBy) return m;
        return {
          ...m,
          reference_member: orientedBy.id === m.id ? null : orientedBy.id,
        };
      }),
    }),
    {
      ...(next.analysis.load_cases && {
        load_cases: next.analysis.load_cases.map((lc) => ({
          ...lc,
          ...(lc.distributed_loads && {
            distributed_loads: distributedOnPieces(
              lc.distributed_loads,
              pieces,
            ),
          }),
          ...(lc.member_point_loads && {
            member_point_loads: lc.member_point_loads.map((l) =>
              pointOnPiece(l, pieces, placeOn),
            ),
          }),
          ...(lc.member_point_moments && {
            member_point_moments: lc.member_point_moments.map((l) =>
              pointOnPiece(l, pieces, placeOn),
            ),
          }),
          ...(lc.temperature_loads && {
            temperature_loads: temperaturesOnPieces(
              data,
              lc.temperature_loads,
              pieces,
            ),
          }),
        })),
      }),
    },
  );
}

// ── Sets ─────────────────────────────────────────────────────────────────────

/**
 * What the code checks make of a factor K. The direct analysis method of AISC
 * 360 passes it over (C3) and measures along the set, but takes a length that is
 * given as it is; the others multiply each member's own length.
 */
export function readsOfK(data: FERS) {
  const specs = getUnityChecks(data).map(
    ({ spec }) => (spec ?? {}) as Record<string, object | undefined>,
  );
  const passesOver = ({ Aisc360Steel: aisc }: (typeof specs)[number]) =>
    aisc != null &&
    (aisc as Aisc360SteelSpec).stability_method !== "EffectiveLength";
  const direct = specs.some(passesOver);
  const byFactor = specs.some(
    (s) =>
      s.Ec3Steel != null ||
      s.Ec5Timber != null ||
      s.Ec2Concrete != null ||
      (s.Aisc360Steel != null && !passesOver(s)),
  );
  return { direct, writtenOut: byFactor || !direct };
}

/**
 * The model with each old member's pieces in its place, and in its sets.
 *
 * The solver takes the buckling lengths of a member from the first set that
 * lists it: along the whole set while that is one straight beam. Else it goes
 * along the straight run through the member, which the AISC 360 check takes for
 * a guess and any member that comes in halfway cuts short. So where the first
 * set holds more than that run, or there is none, the run gets a set of its own.
 *
 * Not so for those that `arrived`: an eaves beam drawn over four frames in one go
 * is cut at each, and is what it would be in three parts.
 */
export function replaceMembers(
  given: FERS,
  pieces: Pieces,
  arrived?: (id: number) => boolean,
): FERS {
  const { bare: data, holdOn } = underHolding(given, given);
  const members = new Map(
    [
      ...getMembers(data),
      ...[...pieces.values()].flat().map((p) => p.member),
    ].map((m) => [m.id, m]),
  );
  const { endsOf, isStraight, lengthOf: chord } = linesOf(data, members);
  /** And none beside another, between the same two nodes. */
  const isOneLine = (ids: number[]) =>
    new Set(endsOf(ids).flat()).size === ids.length + 1 && isStraight(ids);
  const { direct, writtenOut } = readsOfK(data);
  // The solver takes a factor K times the length of each piece: written out as
  // a length, it stays what it was.
  const withLengthOf = (set: MemberSet, ids: number[]): MemberSet => {
    if (!writtenOut) return set;
    const longest = Math.max(...ids.map((id) => chord([id])));
    const next = { ...set };
    for (const axis of ["y", "z"] as const) {
      const k = set[`effective_length_factor_${axis}`];
      if (k == null || set[`buckling_length_${axis}`] != null) continue;
      next[`buckling_length_${axis}`] = direct
        ? Math.max(k * longest, chord(ids))
        : k * longest;
      next[`effective_length_factor_${axis}`] = null;
    }
    return next;
  };
  const isByFactor = (set: MemberSet | undefined) =>
    writtenOut &&
    (["y", "z"] as const).some(
      (axis) =>
        set?.[`effective_length_factor_${axis}`] != null &&
        set[`buckling_length_${axis}`] == null,
    );

  // Named, a set in parts stays one beam: see beamsInParts.
  const nameFor = (set: MemberSet | undefined, ids: number[]) =>
    set?.classification ||
    (ids.length === 1 && members.get(ids[0]!)?.classification) ||
    nameOfMembers(ids);

  // Its nodes lean by their place in the set, and a hinge turns the set as one.
  const leaning = leaningSets(data);
  const actsAsOne = (set: MemberSet) =>
    set.scissor_hinge != null || leaning.has(set.id);

  const sets = getMemberSets(data);
  const listedIn = new Map<number, MemberSet[]>();
  for (const set of sets)
    for (const id of new Set(set.member_ids))
      listedIn.set(id, [...(listedIn.get(id) ?? []), set]);
  const firstOf = (id: number) => listedIn.get(id)?.[0];
  const isBeam = perSet((set) => isStraight(set.member_ids));
  const hasTwoEnds = perSet(
    (set) => looseEnds(endsOf(set.member_ids)).length === 2,
  );
  /** Undefined too where it says nothing: its members go by their straight runs. */
  const lengthsFrom = (id: number) => {
    const set = firstOf(id);
    return set && (saysHowItBuckles(set) || isBeam(set)) ? set : undefined;
  };
  const inOrder = new Map(sets.map((set, i) => [set, i]));
  let straight: StraightRuns | undefined;
  const lines = () => (straight ??= straightRunsOf(data));

  let nextSetId = maxMemberSetId(data) + 1;
  const kept = new Map<MemberSet, MemberSet>();
  /** Set → the lines with a set of their own before it, taken from it if they can be. */
  const parted = new Map<
    MemberSet,
    { line: number[]; own: MemberSet; stays: boolean }[]
  >();
  const added: MemberSet[] = [];
  const done = new Set<number>();
  for (const id of pieces.keys()) {
    if (done.has(id)) continue;
    const first = firstOf(id);
    if (first && isBeam(first)) {
      if (!kept.has(first))
        kept.set(first, {
          ...withLengthOf(first, first.member_ids),
          classification: nameFor(first, first.member_ids),
        });
      // Timber and concrete measure a sag along the first set that is a beam
      // without a gap. In line with others is not enough.
      const inOneBeam = listedIn
        .get(id)!
        .some((set) => hasTwoEnds(set) && isBeam(set));
      if (!inOneBeam)
        added.push({
          id: nextSetId++,
          classification: nameFor(undefined, [id]),
          member_ids: [id],
        });
      continue;
    }
    if (arrived?.(id) && !lengthsFrom(id)) continue;

    const run = lines().beams.get(id) ?? [id];
    // A factor is of each member's own length, and what another set gives its
    // members stays with them: then the length of the run is written out.
    const isWhole =
      !isByFactor(first) &&
      run.every((other) => lengthsFrom(other) === lengthsFrom(id)) &&
      isOneLine(run);
    const line = isWhole ? run : [id];
    const before = line
      .flatMap((one) => firstOf(one) ?? [])
      .sort((a, b) => inOrder.get(a)! - inOrder.get(b)!)[0];
    const stays = line.some((one) => firstOf(one) !== before);
    for (const one of line) done.add(one);
    const its = new Set(endsOf(line).flat());
    const own: MemberSet = {
      ...(first && withLengthOf(first, line)),
      id: nextSetId++,
      classification: nameFor(first, line),
      member_ids: line,
      buckling_restraints: (first?.buckling_restraints ?? []).filter((r) =>
        its.has(r.node_id),
      ),
      scissor_hinge: null,
      scissor_hinge_nodes: null,
    };
    if (run.length > 1 && (!isWhole || lines().isShorterAsSet(run))) {
      own.buckling_length_y ??= chord(run);
      own.buckling_length_z ??= chord(run);
      own.ltb_length ??= chord(run);
    }
    if (!before) added.push(own);
    else if (parted.has(before)) parted.get(before)!.push({ line, own, stays });
    else parted.set(before, [{ line, own, stays }]);
  }

  const inPlace = (set: MemberSet): MemberSet =>
    set.member_ids.some((id) => pieces.has(id))
      ? {
          ...set,
          member_ids: set.member_ids.flatMap(
            (id) => pieces.get(id)?.map((p) => p.member.id) ?? [id],
          ),
        }
      : set;
  const alsoIn = new Map<number, number[]>();
  const member_sets = sets.flatMap((set) => {
    const own = parted.get(set);
    if (!own) return inPlace(kept.get(set) ?? set);
    const taken = new Set(own.flatMap(({ line }) => line));
    const left = setWithout(set, taken, members);
    // Without the members that made the bend, the solver would take the others
    // for one straight beam, or one of them for a beam by itself.
    const [one = NaN, ...others] = left.member_ids;
    const straightens =
      others.length > 0
        ? isStraight(left.member_ids)
        : (lines().beams.get(one)?.length ?? 0) > 1;
    const isShared =
      own.some((part) => part.stays) ||
      [...taken].some((id) => listedIn.get(id)!.length > 1);
    if (isShared || actsAsOne(set) || straightens)
      return [...own.map((part) => inPlace(part.own)), inPlace(set)];
    // The last line keeps the set when nothing else is left in it.
    const last = left.member_ids.length === 0 ? own.pop()!.own : null;
    const parts = own.map((part) => part.own);
    alsoIn.set(
      set.id,
      parts.map((part) => part.id),
    );
    added.push(...parts);
    return inPlace(last ? { ...last, id: set.id } : left);
  });

  const next = handOver(
    withModel(data, {
      members: getMembers(data).flatMap(
        (m) => pieces.get(m.id)?.map((p) => p.member) ?? [m],
      ),
      member_sets: [
        ...member_sets,
        ...added.map(inPlace).sort((a, b) => a.id - b.id),
      ],
    }),
    pieces,
    (id) => [id, ...(alsoIn.get(id) ?? [])],
  );
  return holdOn(next, (id) => pieces.get(id)?.map((p) => p.member.id) ?? [id]);
}

// ── One member on another ────────────────────────────────────────────────────

/** `stays` as the one piece that takes over all of `old`, which lies on it. */
export function lyingOn(
  old: Member,
  stays: Member,
  reversed: boolean,
  nodes: Map<number, Node>,
): Piece {
  const [from, to] = reversed ? [1, 0] : [0, 1];
  if (!reversed && old.rotation_angle === stays.rotation_angle) {
    return { member: stays, from, to };
  }
  const was = axesOf(old, nodes);
  const is = axesOf(stays, nodes);
  return {
    member: stays,
    from,
    to,
    turn: (local) => {
      const global = [0, 1, 2].map((i) =>
        local.reduce((sum, v, axis) => sum + v * was[axis]![i]!, 0),
      );
      // Sines and cosines leave a 6e-17 where a 0 belongs.
      return is.map(
        (axis) =>
          Math.round(axis.reduce((s, v, i) => s + v * global[i]!, 0) * 1e12) /
            1e12 +
          0,
      );
    },
  };
}
