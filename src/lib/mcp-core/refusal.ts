// Why a call got no usable answer, as a label the hosted server may count
// (AgentUsageDaily, channel "refusal"). The label is built from FERS's own words
// only: an error text can quote what the user typed, so no part of it is kept.

import { MISS_KINDS, type Miss } from "./miss";
import type { VerdictCode } from "../resultVerdict";

/** The result card reported that it could not solve the model. */
export const CARD_FAILED = "card_failed";

// The numbers come from the user's browser, so a code is checked, not trusted.
const VERDICT_CODES: Record<VerdictCode, true> = {
  mechanism: true,
  solver_errors: true,
  not_converged: true,
  solve_failed: true,
  input_not_used: true,
  load_case_alone: true,
  load_case_not_combined: true,
  check_fails: true,
  no_limit_state: true,
  no_design_basis: true,
  check_undecided: true,
};

/** The label for results that say themselves that no number may be used; null when they may be. */
export function unusableReason(results: unknown): string | null {
  const verdict = (results as { verdict?: unknown } | null)?.verdict as
    | { usable?: unknown; reasons?: Array<{ code?: unknown }> }
    | undefined;
  if (verdict?.usable !== false) return null;
  const code = Array.isArray(verdict.reasons)
    ? verdict.reasons[0]?.code
    : undefined;
  return typeof code === "string" && Object.hasOwn(VERDICT_CODES, code)
    ? `verdict.${code}`
    : "verdict";
}

// The SDK's words when an argument is missing or of the wrong type: it answers
// those itself, before the tool runs.
const SDK_REFUSAL = /^MCP error -32602: Input validation error/;

/**
 * The label for an error answer: "miss.section", "arg.span_m", "threw" or
 * "other". An argument counts as named when the text opens with it ("cover is
 * in mm", "Invalid detail"), or names one with an underscore anywhere: "model"
 * and "code" are also plain words.
 */
export function refusalReason(
  text: string,
  args: Iterable<string>,
  { misses, threw }: { misses?: Miss[]; threw?: boolean } = {},
): string {
  const kind = misses?.[0]?.kind;
  if (kind && MISS_KINDS.includes(kind)) return `miss.${kind}`;
  const own = new Set(args);
  if (SDK_REFUSAL.test(text)) {
    const path = /"path":\s*\[\s*"([^"]+)"/.exec(text)?.[1];
    return path && own.has(path) ? `arg.${path}` : "arg";
  }
  const words = text.match(/[A-Za-z_]\w*/g) ?? [];
  const opens = /^(?:invalid|unknown|pass)$/i.test(words[0] ?? "") ? 1 : 0;
  const named = words.find(
    (w, i) => own.has(w) && (i === opens || w.includes("_")),
  );
  if (named) return `arg.${named}`;
  return threw ? "threw" : "other";
}
