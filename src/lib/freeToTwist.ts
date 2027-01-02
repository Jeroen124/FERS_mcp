import type FERS from "~/types/extendedFERS";
import {
  MemberType,
  type NodalSupport,
  SupportConditionType,
  type UnityCheckResult,
} from "~/types";
import { dot, unitOf } from "./geometry";
import { AXES } from "./gravityDirection";
import { idRanges } from "./idRanges";
import { inEnglish } from "./inEnglish";
import { axesOf } from "./memberAxes";
import { linesOf } from "./memberLines";
import {
  firstSets,
  getMemberHinges,
  getMembers,
  getMemberSets,
  getNodalSupports,
  getNodes,
  memberIndex,
  plateNodeIds,
  withModel,
} from "./modelTree";
import { straightRunsOf, supportsIn } from "./straightRuns";
import { supportClassLabel } from "./supportClassification";
import { sameSupport } from "./supportUnion";
import { entityMemberId } from "./unityChecks";

type Axis = (typeof AXES)[number];

export interface TwistFree {
  members: number[];
  nodes: number[];
  /** Where to hold the twist for it: about the global axis the beam runs along there. */
  hold: { id: number; axis: Axis }[];
}

/** The check counts the beam as held there, or takes it in one piece. */
export const KINDS = ["asHeld", "asOne"] as const;
type TwistKind = (typeof KINDS)[number];

/** A line this near a global axis twists about it alone. */
const ALONG = 0.999;

/** The rows that add axial force to it: EN 1993-1-1 and AISC 360. */
const WITH_AXIAL = /\b6\.3\.3\b|\bH1-1/;

/** The members whose check could turn on lateral-torsional buckling. */
export function membersThatTip(
  checks: UnityCheckResult[] | null | undefined,
): Set<number> {
  const found = new Set<number>();
  const results = (checks ?? []).flatMap((c) => c.per_entity ?? []);
  for (const { entity, trace, utilization } of results) {
    const id = entityMemberId(entity);
    const rows = (trace ?? []).filter(({ label, substituted, ltb }) =>
      // EN 1993-1-1 leaves it out up to a slenderness of 0.2, AISC 360 up to L_p.
      ltb
        ? ltb.lambda_lt > 0.2
        : /lateral.torsional|\bLTB\b/i.test(label) &&
          !substituted?.includes("L_b ≤ L_p"),
    );
    if (id === null || rows.length === 0) continue;
    const withAxial = (trace ?? []).filter((r) => WITH_AXIAL.test(r.label));
    const most = (of: typeof rows) =>
      Math.max(...of.map(({ value }) => value ?? Infinity));
    // An end that is free to twist makes such a row up to three times as high.
    const free = most([...rows, ...withAxial]) + 2 * most(rows);
    if (free > 1.01 * (utilization ?? 0)) found.add(id);
  }
  return found;
}

const nothing = () => ({
  members: new Set<number>(),
  nodes: new Set<number>(),
  hold: new Map<number, Axis>(),
});

const sorted = (ids: Set<number>) => [...ids].sort((a, b) => a - b);

const listed = ({ members, nodes, hold }: ReturnType<typeof nothing>) =>
  nodes.size === 0
    ? null
    : {
        members: sorted(members),
        nodes: sorted(nodes),
        hold: [...hold]
          .map(([id, axis]) => ({ id, axis }))
          .sort((a, b) => a.id - b.id),
      };

/**
 * Whether a member keeps one that it meets from twisting. It has to bend with that twist,
 * so a brace does not, nor a hinged beam, nor what ends free or goes on in line.
 */
function twistHolders(
  data: FERS,
  { way, supportAt }: ReturnType<typeof supportsIn>,
  hangs: (node: number, at: number) => boolean,
) {
  const members = memberIndex(data);
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const hinges = new Map(getMemberHinges(data).map((h) => [h.id, h]));
  return (id: number, at: number, from: number) => {
    const m = members.get(id)!;
    const isStart = m.start_node_id === at;
    const other = isStart ? m.end_node_id : m.start_node_id;
    const along = unitOf(way(at, from));
    if (
      (m.member_type !== MemberType.Normal &&
        m.member_type !== MemberType.Rigid) ||
      (hangs(other, at) && !supportAt(other)) ||
      !along
    )
      return false;
    const hinge = hinges.get((isStart ? m.start_hinge : m.end_hinge) ?? NaN);
    const [, y, z] = axesOf(m, nodes) as [number[], number[], number[]];
    const share = ([X, Y, Z]: number[]) =>
      dot(along, { X: X!, Y: Y!, Z: Z! }) ** 2;
    return (
      (hinge?.rotational_release_my === 0 ? 0 : share(y)) +
        (hinge?.rotational_release_mz === 0 ? 0 : share(z)) >=
      0.1
    );
  };
}

/**
 * Where a support leaves a beam free to twist. The check takes a beam that goes on
 * there for a whole if a member set is that beam. It ends any other at the support as
 * if that held it, which can read too low, and so it does at the ends of a beam,
 * whatever the support there: a roller counts as held too.
 */
export function freeToTwist(
  data: FERS,
  tips: Set<number>,
): Record<TwistKind, TwistFree | null> {
  const [asOne, asHeld] = [nothing(), nothing()];
  const supports = supportsIn(data);
  const { flat, way, supportAt, holdsAcross, letsTwist } = supports;
  const { endsOf, isStraight } = linesOf(data);
  const { runs, beamsPast, hangs } = straightRunsOf(data);
  const holds = twistHolders(data, supports, hangs);
  const setOf = firstSets(getMemberSets(data));
  const lines = new Set(
    [...new Set(setOf.values())].filter((set) => isStraight(set.member_ids)),
  );
  /** The members whose length the check takes with this one. */
  const measuredWith = (id: number) => {
    const set = setOf.get(id);
    return set && lines.has(set) ? set.member_ids : (runs.get(id) ?? [id]);
  };
  const onPlates = plateNodeIds(data);
  const meeting = new Map<number, number[]>();
  for (const { id, start_node_id, end_node_id } of getMembers(data))
    for (const node of [start_node_id, end_node_id])
      meeting.set(node, [...(meeting.get(node) ?? []), id]);
  // The supports of a plane calculation say nothing about twist.
  for (const beam of flat ? [] : new Set(beamsPast(holds).values())) {
    const pieces = new Set(beam);
    const at = new Map<number, { id: number; far: number }[]>();
    for (const id of beam) {
      for (const [a, b] of endsOf([id])) {
        at.set(a, [...(at.get(a) ?? []), { id, far: b }]);
        at.set(b, [...(at.get(b) ?? []), { id, far: a }]);
      }
    }
    const free = [...at].flatMap(([node, there]) => {
      const along = there.map(({ far }) => unitOf(way(node, far)));
      const goesOn = along.some((u) => u && dot(u, along[0] ?? u) < 0);
      const isFree = there.every(
        ({ id, far }) =>
          (goesOn ? holdsAcross(node, far) : supportAt(node)) &&
          letsTwist(node, far) &&
          !setOf
            .get(id)
            ?.buckling_restraints?.some(
              (r) => r.node_id === node && r.restrains_torsion,
            ),
      );
      const ids = there.map(({ id }) => id);
      const isHeld = () =>
        onPlates.has(node) ||
        meeting
          .get(node)!
          .some((id) => !ids.includes(id) && holds(id, node, there[0]!.far));
      if (!isFree || (!goesOn && isHeld())) return [];
      const members = ids
        .flatMap(measuredWith)
        .filter(
          (id) =>
            tips.has(id) && pieces.has(id) && setOf.get(id)?.ltb_length == null,
        );
      const isOne =
        goesOn && ids.every((id) => measuredWith(id).includes(ids[0]!));
      const axis = AXES.find((a) =>
        along.every((u) => u && Math.abs(u[a]) > ALONG),
      );
      return members.length > 0 ? [{ node, members, isOne, axis }] : [];
    });
    const isInOne = free.some(({ isOne }) => isOne);
    for (const { node, members, isOne, axis } of free) {
      const kind = isOne ? asOne : asHeld;
      kind.nodes.add(node);
      members.forEach((id) => kind.members.add(id));
      if (!axis) continue;
      kind.hold.set(node, axis);
      // Held in the middle alone, it would count as held at its ends as well.
      if (isInOne) asOne.hold.set(node, axis);
    }
  }
  return { asOne: listed(asOne), asHeld: listed(asHeld) };
}

/** Matches the `t` returned by useSafeTranslation. */
type T = (
  key: string,
  defaultText: string,
  values?: Record<string, unknown>,
) => string;

/** How many nodes a line names. */
export const NODES_NAMED = 20;

export function twistText(kind: TwistKind, ids: number[], t: T): string {
  const nodes = idRanges(ids, NODES_NAMED);
  return kind === "asOne"
    ? t(
        "tablebar.unityChecks.twist.asOne",
        "The support at node(s) {{nodes}} leaves the beam free to twist: lateral-torsional buckling is checked over the whole beam.",
        { nodes },
      )
    : t(
        "tablebar.unityChecks.twist.asHeld",
        "The support at node(s) {{nodes}} leaves the member there free to twist. Lateral-torsional buckling is checked as if it were held there: that can read too low.",
        { nodes },
      );
}

/** What a model's checks make of such supports, in English. */
export function twistNotes(
  data: FERS,
  checks: UnityCheckResult[] | null | undefined,
): { code: `twist.${TwistKind}`; message: string }[] {
  const tips = membersThatTip(checks);
  if (tips.size === 0) return [];
  try {
    const found = freeToTwist(data, tips);
    return KINDS.flatMap((kind) =>
      found[kind]
        ? {
            code: `twist.${kind}` as const,
            message: twistText(kind, found[kind].nodes, inEnglish),
          }
        : [],
    );
  } catch {
    // An AI's document can lack a list that Studio's always has: its results stand.
    return [];
  }
}

/** The supports at `nodes` hold the beams on them against twisting as well. */
export function holdTwist(data: FERS, nodes: TwistFree["hold"]): FERS {
  let supports = getNodalSupports(data);
  const now = new Map(getNodes(data).map((n) => [n.id, n.nodal_support]));
  const own = new Map<number, number>();
  for (const { id, axis } of nodes) {
    const support = supports.find((s) => s.id === now.get(id));
    if (!support) continue;
    const held: NodalSupport = {
      ...support,
      [`R${axis}`]: { condition_type: SupportConditionType.Fixed },
    };
    let same = supports.find((s) => sameSupport(s, held));
    if (!same) {
      same = {
        ...held,
        id: Math.max(...supports.map((s) => s.id)) + 1,
        classification: supportClassLabel(held),
      };
      supports = [...supports, same];
    }
    own.set(id, same.id);
  }
  if (own.size === 0) return data;
  return withModel(data, {
    nodal_supports: supports,
    nodes: getNodes(data).map((n) =>
      own.has(n.id) ? { ...n, nodal_support: own.get(n.id) } : n,
    ),
  });
}
