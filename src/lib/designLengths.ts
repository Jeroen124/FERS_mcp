import type { MemberSet } from "~/types";

/** What a set can say about the lengths its members buckle over. */
export const DESIGN_LENGTHS = [
  "buckling_length_y",
  "buckling_length_z",
  "buckling_length_t",
  "ltb_length",
  "effective_length_factor_y",
  "effective_length_factor_z",
] as const;

export const saysHowItBuckles = (set: MemberSet) =>
  !!set.buckling_restraints?.length ||
  DESIGN_LENGTHS.some((key) => set[key] != null);
