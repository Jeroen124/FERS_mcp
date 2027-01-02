import {
  getMemberSets,
  getMembers,
  getUnityChecks,
  readsMember,
} from "~/lib/modelTree";
import { requiredLayers } from "~/lib/plateReinforcement";
import {
  PLATE_CHECK_CONTOURS,
  PLATE_CHECK_LAYER,
  type PlateCheckContour,
} from "~/lib/plateStress";
import { isEndless, QUICK_CHECKS_CARRIER_ID } from "~/lib/resultVerdict";
import type {
  EntityRef,
  EntityUnityResult,
  LoadCombination,
  MemberEndRef,
  RequiredReinforcement,
  UnityCheckResult,
  UnityStatus,
} from "~/types";
import type FERS from "~/types/extendedFERS";

// Shared helpers for consuming `ResultsBundle.unity_check_results` (the array
// of code-check results produced by the solver). Used by the Code Check Results
// table, the ResultsPanel summary, and the 3D viewport colour overlay so all
// three stay consistent with the solver's 4-colour status model.

/** The reserved definition that carries the quick-check limits (DesignChecks.tsx). */
export { QUICK_CHECKS_CARRIER_ID };

/**
 * Status → CSS hex. Indeterminate = one or more combos failed to solve or are flagged by the solver.
 * NotChecked (a steel check on a timber member) is the grey of a member no
 * check covers, so the legend's "Not checked" names both.
 */
export const UNITY_STATUS_COLORS: Record<UnityStatus, string> = {
  Green: "#22c55e",
  Yellow: "#eab308",
  Orange: "#f97316",
  Red: "#ef4444",
  Indeterminate: "#a855f7",
  NotChecked: "#808080",
};

/** Status → Tailwind text class, for table cells. */
export const UNITY_STATUS_TEXT: Record<UnityStatus, string> = {
  Green: "text-green-500",
  Yellow: "text-yellow-500",
  Orange: "text-orange-500",
  Red: "text-red-500",
  Indeterminate: "text-purple-500",
  NotChecked: "text-muted-foreground",
};

/** Matches the `t` returned by useSafeTranslation. */
type T = (
  key: string,
  defaultText: string,
  values?: Record<string, unknown>,
) => string;

/**
 * The status in words. Yellow and Orange both pass with little to spare, so
 * both read "Close"; the colour still tells them apart.
 */
export function unityStatusLabel(status: UnityStatus, t: T): string {
  switch (status) {
    case "Green":
      return t("unityStatus.ok", "OK");
    case "Yellow":
    case "Orange":
      return t("unityStatus.close", "Close");
    case "Red":
      return t("unityStatus.fails", "Fails");
    case "NotChecked":
      return t("unityStatus.notChecked", "Not checked");
    default:
      return t("unityStatus.notSolved", "Not solved");
  }
}

/**
 * The rule that gives the utilization, e.g. "Buckling interaction (6.3.3)".
 * The EN 1993 trace names it in its "Governing" step; otherwise it is the
 * step with the highest ratio.
 */
export function governingClause(e: EntityUnityResult): string | null {
  const steps = e.trace ?? [];
  const named = steps.find((s) => s.label === "Governing")?.formula;
  if (named) return named;
  let best: { label: string; value: number } | null = null;
  for (const s of steps) {
    if (typeof s.value !== "number" || !s.label) continue;
    if (!best || s.value > best.value)
      best = { label: s.label, value: s.value };
  }
  return best?.label ?? null;
}

/** Human-readable label for any entity kind in the tagged `EntityRef` union. */
export function entityLabel(entity: EntityRef): string {
  if (entity.type === "MemberEnd")
    return `Member ${entity.member_id}, ${entity.end}`;
  if ("member_id" in entity) return `Member ${entity.member_id}`;
  if ("memberset_id" in entity) return `Set ${entity.memberset_id}`;
  if ("plate_element_id" in entity) return `Plate ${entity.plate_element_id}`;
  if ("plate_surface_id" in entity) return `Surface ${entity.plate_surface_id}`;
  if ("solid_body_id" in entity) return `Solid ${entity.solid_body_id}`;
  if ("node_id" in entity) return `Node ${entity.node_id}`;
  return "—";
}

/** Member id when the entity is a member, else `null` (for the 3D overlay). */
export function entityMemberId(entity: EntityRef): number | null {
  return "member_id" in entity && entity.type !== "MemberEnd"
    ? entity.member_id
    : null;
}

/** The end of a member that a joint check looks at, else `null`. */
export function entityMemberEnd(entity: EntityRef): MemberEndRef | null {
  return entity.type === "MemberEnd"
    ? { member_id: entity.member_id, end: entity.end }
    : null;
}

/** Member set id when the check looked at a whole set, else `null`. */
export function entityMemberSetId(entity: EntityRef): number | null {
  return "memberset_id" in entity ? entity.memberset_id : null;
}

/** Node id when the entity is a node: punching, where a slab is carried. */
export function entityNodeId(entity: EntityRef): number | null {
  return "node_id" in entity ? entity.node_id : null;
}

export const entitySolidId = (entity: EntityRef): number | null =>
  "solid_body_id" in entity ? entity.solid_body_id : null;

/** What a check says of one thing, the same in every view. */
export interface Verdict {
  status: UnityStatus;
  /** null: the check read nothing, so there is no number. */
  utilization: number | null;
  /** Combinations it has no usable result for. The utilization is that of the others. */
  leftOut: number[];
}

/**
 * The engine gives an entity the status of the combinations it could read, and
 * only the check says that it left some out. A pass of the others is no pass; a
 * failure stays one.
 */
export function verdictOf(
  check: UnityCheckResult,
  { status, utilization }: EntityUnityResult,
): Verdict {
  const leftOut = check.unsolved_combination_ids ?? [];
  const passes = status !== "Red" && status !== "NotChecked";
  return {
    status: leftOut.length > 0 && passes ? "Indeterminate" : status,
    utilization,
    leftOut,
  };
}

/** The verdict of a check that names no entity: it read nothing, and is no pass. */
export function verdictOnNothing(check: UnityCheckResult): Verdict | null {
  const { status } = check;
  if (entitiesOf(check).length > 0) return null;
  if (status !== "NotChecked" && status !== "Indeterminate") return null;
  return {
    status,
    utilization: null,
    leftOut: check.unsolved_combination_ids ?? [],
  };
}

/** Highest first, after the checks that gave no number at all. */
export const worstFirst = (a: Verdict, b: Verdict): number =>
  Number(b.utilization === null) - Number(a.utilization === null) ||
  (b.utilization ?? 0) - (a.utilization ?? 0);

/**
 * "0.42", "≥ 0.42" where combinations were left out, "—" where nothing was read, "∞" against no
 * capacity. 0.996 passes and 1.004 fails: what rounds to 1.00 gets a third decimal.
 */
export function utilizationText(
  { status, utilization, leftOut }: Verdict,
  digits: number,
): string {
  if (utilization === null || (status === "NotChecked" && !utilization))
    return "—";
  if (isEndless(utilization)) return "∞";
  const rounded = utilization.toFixed(digits);
  const text =
    Number(rounded) === 1 ? utilization.toFixed(Math.max(digits, 3)) : rounded;
  return `${leftOut.length > 0 ? "≥ " : ""}${text}`;
}

/** For a label in the model, which has no status in words: "?" where the number alone would read as a pass. */
export function utilizationLabel(verdict: Verdict): string {
  const { status, utilization, leftOut } = verdict;
  const isOpen =
    utilization === null ||
    status === "NotChecked" ||
    (status === "Indeterminate" && leftOut.length === 0);
  return isOpen ? "?" : utilizationText(verdict, 2);
}

export const combinationName = (
  id: number,
  combinations: LoadCombination[],
  t: T,
): string =>
  combinations.find((c) => c.id === id)?.name ??
  t("tablebar.unityChecks.combinationId", "Combination {{id}}", { id });

const NAMED_COMBINATIONS = 6;

/** Names the combinations behind a "≥" or a "—"; null when all were read. */
export function leftOutText(
  { utilization, leftOut }: Pick<Verdict, "utilization" | "leftOut">,
  combinations: LoadCombination[],
  t: T,
): string | null {
  if (leftOut.length === 0) return null;
  const more = leftOut.length - NAMED_COMBINATIONS;
  const names = [
    ...leftOut
      .slice(0, NAMED_COMBINATIONS)
      .map((id) => combinationName(id, combinations, t)),
    ...(more > 0 ? [`+${more}`] : []),
  ].join(", ");
  return utilization === null
    ? t(
        "unityStatus.nothingRead",
        "Load combinations without a usable result: {{names}}. Nothing was checked.",
        { names },
      )
    : t(
        "unityStatus.leftOut",
        "Load combinations without a usable result: {{names}}. The value is a lower bound.",
        { names },
      );
}

export interface UnityRow extends Verdict {
  key: string;
  checkId: string;
  checkName: string;
  entity: string;
  memberId: number | null;
  memberSetId: number | null;
  /** A joint: the member whose end it is at. The member itself is not checked. */
  jointAt: MemberEndRef | null;
  nodeId: number | null;
  solidId: number | null;
  demand: number;
  capacity: number | null;
  governingCombo: number | null;
  location: number | null;
  /** The governing rule from the trace, null when the check has no trace. */
  clause: string | null;
  message: string;
  /** The concrete checks only: the steel the loads ask for, in the model's units. */
  requiredReinforcement?: RequiredReinforcement | null;
}

/** The entities to report for a check: every checked entity, else the governing one. */
function entitiesOf(check: UnityCheckResult): EntityUnityResult[] {
  if (check.per_entity && check.per_entity.length > 0) return check.per_entity;
  return check.governing ? [check.governing] : [];
}

/** One row per checked entity, and one for a check that read nothing. */
export function unityRows(
  results: UnityCheckResult[] | null | undefined,
): UnityRow[] {
  if (!results?.length) return [];
  const rows: UnityRow[] = [];
  for (const check of results) {
    if (check.check_id === QUICK_CHECKS_CARRIER_ID) continue;
    const nothing = verdictOnNothing(check);
    if (nothing) {
      rows.push({
        ...nothing,
        key: `${check.check_id}-none`,
        checkId: check.check_id,
        checkName: check.name,
        entity: "—",
        memberId: null,
        memberSetId: null,
        jointAt: null,
        nodeId: null,
        solidId: null,
        demand: 0,
        capacity: null,
        governingCombo: null,
        location: null,
        clause: null,
        message: check.message ?? "",
      });
    }
    entitiesOf(check).forEach((e, i) =>
      rows.push({
        ...verdictOf(check, e),
        key: `${check.check_id}-${i}`,
        checkId: check.check_id,
        checkName: check.name,
        entity: entityLabel(e.entity),
        memberId: entityMemberId(e.entity),
        memberSetId: entityMemberSetId(e.entity),
        jointAt: entityMemberEnd(e.entity),
        nodeId: entityNodeId(e.entity),
        solidId: entitySolidId(e.entity),
        demand: e.demand,
        capacity: e.capacity ?? null,
        governingCombo: e.governing_combination_id ?? null,
        location: e.location_x_frac ?? null,
        clause: governingClause(e),
        requiredReinforcement: e.required_reinforcement ?? null,
        message: e.message ?? "",
      }),
    );
  }
  return rows.sort(worstFirst);
}

/** The members a row is about: its own, the one with the joint, or those of its set. */
export function rowMembers(row: UnityRow, data: FERS): number[] {
  const member = row.memberId ?? row.jointAt?.member_id;
  if (member != null) return [member];
  return (
    getMemberSets(data).find((s) => s.id === row.memberSetId)?.member_ids ?? []
  );
}

/** What the model puts under a check, for one whose result names nothing. */
function coveredBy(check: UnityCheckResult, data: FERS): EntityRef[] {
  const to = getUnityChecks(data).find(
    (d) => d.id === check.check_id,
  )?.applies_to;
  if (!to) return [];
  if (to.type === "MemberEnds")
    return to.ends.map(({ member_id, end }) => ({
      type: "MemberEnd",
      member_id,
      end,
    }));
  const reads = readsMember(data, to);
  return getMembers(data)
    .filter((m) => m.member_type !== "Rigid" && reads(m.id))
    .map((m) => ({ type: "Member", member_id: m.id }));
}

/**
 * A failure comes before a check that is not complete, and that before any pass.
 * NotChecked at 0 is a check on something else: steel, on a timber member.
 */
const rank = ({ status, utilization }: Verdict): number => {
  if (status === "Red") return 2;
  return status === "Indeterminate" || (status === "NotChecked" && utilization)
    ? 1
    : 0;
};

/** A failure first, then what is not complete, then the highest. */
export const mostUrgentFirst = (a: Verdict, b: Verdict): number =>
  rank(b) - rank(a) || (b.utilization ?? 0) - (a.utilization ?? 0);

/**
 * Two checks on one thing: the worse status, with the highest utilization known.
 * Each check has limits of its own, so one can fail at 0.8 where another passes
 * at 0.9: a failure keeps the number that failed.
 */
function together(a: Verdict, b: Verdict): Verdict {
  const [worse, other] = mostUrgentFirst(a, b) > 0 ? [b, a] : [a, b];
  const fails = worse.status === "Red" && other.status !== "Red";
  return {
    status: worse.status,
    utilization:
      worse.utilization === null || other.utilization === null || fails
        ? (worse.utilization ?? other.utilization)
        : Math.max(worse.utilization, other.utilization),
    leftOut: [...new Set([...a.leftOut, ...b.leftOut])],
  };
}

function governingBy(
  results: UnityCheckResult[] | null | undefined,
  data: FERS,
  idsOf: (entity: EntityRef) => (number | null | undefined)[],
): Map<number, Verdict> {
  const map = new Map<number, Verdict>();
  const add = (entity: EntityRef, verdict: Verdict) => {
    for (const id of idsOf(entity)) {
      if (id == null) continue;
      const other = map.get(id);
      map.set(id, other ? together(other, verdict) : verdict);
    }
  };
  for (const check of results ?? []) {
    for (const e of entitiesOf(check)) add(e.entity, verdictOf(check, e));
    const nothing = verdictOnNothing(check);
    if (nothing?.status === "Indeterminate")
      for (const entity of coveredBy(check, data)) add(entity, nothing);
  }
  return map;
}

/** The worst verdict per member id, for colouring the 3D view. A set's is that of each member. */
export function governingByMember(
  results: UnityCheckResult[] | null | undefined,
  data: FERS,
): Map<number, Verdict> {
  const sets = new Map(getMemberSets(data).map((s) => [s.id, s.member_ids]));
  return governingBy(results, data, (entity) => {
    const set = entityMemberSetId(entity);
    return set === null ? [entityMemberId(entity)] : (sets.get(set) ?? []);
  });
}

/** The same per node: punching where a slab is carried, and the joints that meet there. */
export function governingByNode(
  results: UnityCheckResult[] | null | undefined,
  data: FERS,
): Map<number, Verdict> {
  const byId = new Map(getMembers(data).map((m) => [m.id, m]));
  return governingBy(results, data, (entity) => {
    const joint = entityMemberEnd(entity);
    if (!joint) return [entityNodeId(entity)];
    const member = byId.get(joint.member_id);
    return [
      joint.end === "start" ? member?.start_node_id : member?.end_node_id,
    ];
  });
}

/** The plate contours a check feeds, in the order the viewport offers them. */
export function plateCheckContours(
  results: UnityCheckResult[] | null | undefined,
): PlateCheckContour[] {
  return PLATE_CHECK_CONTOURS.filter(
    (c) => plateCheckValues(results, c).size > 0,
  );
}

/**
 * Per plate element what the checks say. `utilization`: the worst verdict on
 * the element, leaving out a check that did not read it (its 0 would colour
 * the element as fine). A layer: the most steel any check asks for there.
 */
export function plateCheckValues(
  results: UnityCheckResult[] | null | undefined,
  contour: PlateCheckContour,
): Map<number, number> {
  const out = new Map<number, number>();
  const layer = contour === "utilization" ? null : PLATE_CHECK_LAYER[contour];
  for (const check of results ?? []) {
    for (const e of entitiesOf(check)) {
      if (!("plate_element_id" in e.entity)) continue;
      const id = e.entity.plate_element_id;
      let value: number | undefined;
      if (layer == null) {
        if (e.status !== "NotChecked") value = e.utilization;
      } else {
        value = requiredLayers(e.required_reinforcement)[layer];
      }
      if (value == null || !Number.isFinite(value)) continue;
      const prev = out.get(id);
      if (prev == null || value > prev) out.set(id, value);
    }
  }
  return out;
}

/** The combinations left out by the checks that a plate contour shows. */
export function plateCheckLeftOut(
  results: UnityCheckResult[] | null | undefined,
  contour: PlateCheckContour,
  data: FERS,
): number[] {
  const onPlates = (check: UnityCheckResult) =>
    getUnityChecks(data)
      .find((d) => d.id === check.check_id)
      ?.applies_to.type.includes("Plate");
  const shows = (check: UnityCheckResult) =>
    verdictOnNothing(check)
      ? contour === "utilization" && onPlates(check)
      : plateCheckValues([check], contour).size > 0;
  return [
    ...new Set(
      (results ?? [])
        .filter(shows)
        .flatMap((check) => check.unsolved_combination_ids ?? []),
    ),
  ];
}
