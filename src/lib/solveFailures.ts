/**
 * Why a calculation the visitor started gave no result (solveFailureReason in
 * src/lib/solverErrors.ts). "engine" is the engine's own wording, shown as is.
 */
export const SOLVE_FAILURES = [
  "no-supports",
  "unstable",
  "mechanism",
  "modal-unstable",
  "input",
  "limit",
  "trap",
  "timeout",
  "stale-deploy",
  "engine",
] as const;
export type SolveFailure = (typeof SOLVE_FAILURES)[number];
