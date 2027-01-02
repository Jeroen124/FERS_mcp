import { SupportConditionType } from "~/types";
import type { NodalSupport } from "~/types";

const TRANSLATIONS = ["X", "Y", "Z"] as const;
const ROTATIONS = ["RX", "RY", "RZ"] as const;
const DOFS = [...TRANSLATIONS, ...ROTATIONS] as const;
type Dof = (typeof DOFS)[number];

export type SupportClass =
  | "fixed"
  | "pinned"
  | "fork"
  | "spring"
  | "free"
  | "custom";

const conditionOf = (support: NodalSupport, dof: Dof): string =>
  (support[dof] as { condition_type?: string } | null | undefined)
    ?.condition_type ?? SupportConditionType.Fixed;

const all = (support: NodalSupport, dofs: readonly Dof[], type: string) =>
  dofs.every((d) => conditionOf(support, d) === type);

/**
 * What a support is, read off its restraints alone; one that is missing is held,
 * as the engine reads it. The stored
 * `classification` is never consulted: it is whatever label an earlier edit or
 * import wrote, and a stale one drew a fixed support in 3D while the tables
 * said "Pinned".
 */
export function supportClass(support: NodalSupport): SupportClass {
  const { Fixed, Free, Spring } = SupportConditionType;
  if (all(support, DOFS, Free)) return "free";
  if (DOFS.some((d) => conditionOf(support, d) === Spring)) return "spring";
  if (all(support, DOFS, Fixed)) return "fixed";
  if (all(support, TRANSLATIONS, Fixed)) {
    const free = ROTATIONS.filter((d) => conditionOf(support, d) === Free);
    if (free.length === 3) return "pinned";
    // Pinned, and held about one axis: it keeps a beam along that from twisting.
    if (free.length === 2) return "fork";
  }
  return "custom";
}

const ENGLISH: Record<SupportClass, string> = {
  fixed: "Fixed",
  pinned: "Pinned",
  fork: "Fork",
  spring: "Spring",
  free: "Free",
  custom: "Custom",
};

/** The English label: what `NodalSupport.classification` stores and the report prints. */
export const supportClassLabel = (support: NodalSupport): string =>
  ENGLISH[supportClass(support)];

/** The label on screen, in the visitor's language. */
export function supportClassText(
  cls: SupportClass,
  t: (key: string, fallback: string) => string,
): string {
  switch (cls) {
    case "fixed":
      return t("tablebar.supportClass.fixed", "Fixed");
    case "pinned":
      return t("tablebar.supportClass.pinned", "Pinned");
    case "fork":
      return t("tablebar.supportClass.fork", "Fork");
    case "spring":
      return t("tablebar.supportClass.spring", "Spring");
    case "free":
      return t("tablebar.supportClass.free", "Free");
    default:
      return t("tablebar.supportClass.custom", "Custom");
  }
}
