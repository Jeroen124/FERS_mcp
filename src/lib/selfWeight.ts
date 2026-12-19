import type { AnalysisOptions, LoadCase } from "~/types";

export const PERMANENT_CASE_NAME = "G - Permanent";

/** The case self-weight belongs in: one named G or permanent, else the first. */
export function permanentLoadCaseId(
  loadCases: Pick<LoadCase, "id" | "name">[],
): number | null {
  const named = loadCases.find(
    (lc) => /^\s*G\b/i.test(lc.name ?? "") || /perman/i.test(lc.name ?? ""),
  );
  return named?.id ?? loadCases[0]?.id ?? null;
}

/**
 * Self-weight that the solver will put in a real load case.
 *
 * Without `self_weight_load_case_id`, or with one that names no case, the
 * engine makes a "Self-weight" case of its own that no combination includes,
 * so every combination is solved without the weight, with no warning.
 */
export function withSelfWeightCase<T extends Partial<AnalysisOptions>>(
  options: T,
  loadCases: Pick<LoadCase, "id" | "name">[],
): T {
  if (!options.enable_self_weight) return options;
  const id = options.self_weight_load_case_id;
  if (id != null && loadCases.some((lc) => lc.id === id)) return options;
  return {
    ...options,
    self_weight_load_case_id: permanentLoadCaseId(loadCases),
  };
}

/**
 * Self-weight names one of the model's own load cases, so it comes from the
 * model being opened and never carries over from the previous one.
 */
export function withSelfWeightOf<T extends Partial<AnalysisOptions>>(
  options: T,
  model: Partial<AnalysisOptions> | null | undefined,
): T {
  return {
    ...options,
    enable_self_weight: model?.enable_self_weight ?? undefined,
    self_weight_load_case_id: model?.self_weight_load_case_id ?? undefined,
  };
}
