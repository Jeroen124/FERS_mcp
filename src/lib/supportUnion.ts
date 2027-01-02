/**
 * The support of nodes that became one node: each of them was held where it
 * stood, so the one that is left is held in every direction any of them was.
 */
import type FERS from "~/types/extendedFERS";
import { SupportConditionType } from "~/types";
import type { NodalSupport, SupportCondition } from "~/types";
import { getNodalSupports, withModel } from "./modelTree";
import { supportClassLabel } from "./supportClassification";

const { Fixed, Free, Spring } = SupportConditionType;
export const SUPPORT_DIRECTIONS = [
  "X",
  "Y",
  "Z",
  "RX",
  "RY",
  "RZ",
  "warping_condition",
] as const;
type Direction = (typeof SUPPORT_DIRECTIONS)[number];

// The solver reads an absent translation or rotation as fixed, and an absent
// warping condition as free.
const conditionOf = (
  support: NodalSupport,
  direction: Direction,
): SupportCondition =>
  support[direction] ?? {
    condition_type: direction === "warping_condition" ? Free : Fixed,
  };

const sameCondition = (a: SupportCondition, b: SupportCondition): boolean =>
  a.condition_type === b.condition_type &&
  (a.condition_type === Fixed ||
    a.condition_type === Free ||
    ((a.stiffness ?? null) === (b.stiffness ?? null) &&
      JSON.stringify(a.stiffness_curve ?? null) ===
        JSON.stringify(b.stiffness_curve ?? null)));

export const sameSupport = (a: NodalSupport, b: NodalSupport): boolean =>
  SUPPORT_DIRECTIONS.every((d) =>
    sameCondition(conditionOf(a, d), conditionOf(b, d)),
  );

/** The one of two conditions that holds all the other does; null for neither. */
function stronger(
  a: SupportCondition,
  b: SupportCondition,
): SupportCondition | null {
  if (sameCondition(a, b)) return a;
  if (a.condition_type === Fixed || b.condition_type === Free) return a;
  if (b.condition_type === Fixed || a.condition_type === Free) return b;
  const plainSprings = [a, b].every(
    (c) => c.condition_type === Spring && !c.stiffness_curve,
  );
  if (!plainSprings) return null;
  return (a.stiffness ?? 0) >= (b.stiffness ?? 0) ? a : b;
}

const onSprings = (support: NodalSupport): boolean =>
  SUPPORT_DIRECTIONS.some(
    (d) => conditionOf(support, d).condition_type === Spring,
  );

/**
 * One support for all of `supportIds` together: one of the model's own where
 * it holds enough, else a new one. When no support can stand for them all (a
 * spring against a one-way support), the first stays. `toCheck` says that the
 * supports differed or that springs met, which were stiffer together, so the
 * user can be told.
 */
export function jointSupport(
  data: FERS,
  supportIds: (number | null | undefined)[],
): { data: FERS; supportId: number | null; toCheck: boolean } {
  const supports = getNodalSupports(data);
  const [first, ...rest] = supportIds.flatMap(
    (id) => supports.find((s) => s.id === id) ?? [],
  );
  if (!first) return { data, supportId: null, toCheck: false };
  if (rest.every((s) => sameSupport(first, s))) {
    return {
      data,
      supportId: first.id,
      toCheck: rest.length > 0 && onSprings(first),
    };
  }

  const joint: NodalSupport = { id: 0 };
  for (const d of SUPPORT_DIRECTIONS) {
    let held: SupportCondition | null = conditionOf(first, d);
    for (const s of rest) held = held && stronger(held, conditionOf(s, d));
    if (!held) return { data, supportId: first.id, toCheck: true };
    joint[d] = held;
  }
  const own = [first, ...rest, ...supports].find((s) => sameSupport(s, joint));
  if (own) return { data, supportId: own.id, toCheck: true };

  joint.id = Math.max(...supports.map((s) => s.id)) + 1;
  joint.classification = supportClassLabel(joint);
  return {
    data: withModel(data, { nodal_supports: [...supports, joint] }),
    supportId: joint.id,
    toCheck: true,
  };
}
