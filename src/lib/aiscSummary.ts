/**
 * The answer `check_beam` gives for an AISC 360-22 check: the verdict, every
 * limit state the engine evaluated with its demand and available strength, and
 * the code and design method by name. What governs is stated, not what to do
 * about it.
 */

import { NO_RULE } from "./checkTrace";

interface TraceStep {
  label?: string;
  formula?: string;
  substituted?: string;
  value?: number;
  unit?: string;
  demand?: number | null;
  capacity?: number | null;
}

interface CheckEntry {
  check_id?: string;
  status?: string;
  max_utilization?: number;
  message?: string | null;
  governing?: {
    utilization?: number;
    message?: string | null;
    trace?: TraceStep[];
  } | null;
}

export interface AiscCheckContext {
  section: string;
  span_m: number;
  method: "LRFD" | "ASD";
}

export interface AiscSummary {
  code: string;
  section: string;
  span_m: number;
  status: string | null;
  governing_utilization: number | null;
  governing_check?: string;
  passes: boolean | null;
  checks: Record<string, number>;
  check_details?: Record<
    string,
    { demand?: number; capacity?: number; unit?: string; working?: string }
  >;
  notes?: string;
  note?: string;
}

const r3 = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v)
    ? Math.round(v * 1000) / 1000
    : undefined;

export function summarizeAiscResult(
  result: unknown,
  ctx: AiscCheckContext,
): AiscSummary {
  const res = result as { results?: { unity_check_results?: CheckEntry[] } };
  const ucr = res?.results?.unity_check_results ?? [];
  const e = ucr.find((u) => u.check_id === "aisc360") ?? ucr[0];
  const gov = e?.governing;
  const checks: Record<string, number> = {};
  const details: NonNullable<AiscSummary["check_details"]> = {};
  for (const s of gov?.trace ?? []) {
    if (typeof s.value !== "number" || !s.label || NO_RULE.has(s.label))
      continue;
    checks[s.label] = r3(s.value) as number;
    details[s.label] = {
      ...(r3(s.demand) != null ? { demand: r3(s.demand) } : {}),
      ...(r3(s.capacity) != null ? { capacity: r3(s.capacity) } : {}),
      ...(s.unit ? { unit: s.unit } : {}),
      ...(s.substituted ? { working: s.substituted } : {}),
    };
  }
  const govStep = gov?.trace?.find((s) => s.label === "Governing");
  // Raw, not rounded: 1.0004 is a fail.
  const raw = e?.max_utilization ?? gov?.utilization;
  const evaluated = Object.keys(checks).length > 0;
  const decided = e?.status !== "NotChecked" && e?.status !== "Indeterminate";
  const summary: AiscSummary = {
    code: `AISC 360-22 (${ctx.method})`,
    section: ctx.section,
    span_m: ctx.span_m,
    status: e?.status ?? null,
    governing_utilization: r3(raw) ?? null,
    passes: typeof raw === "number" && evaluated && decided ? raw <= 1.0 : null,
    checks,
  };
  if (typeof govStep?.formula === "string" && govStep.formula)
    summary.governing_check = govStep.formula;
  if (Object.keys(details).length) summary.check_details = details;
  const notes = gov?.message ?? undefined;
  if (notes) summary.notes = notes;
  if (!evaluated || !decided) {
    summary.note =
      e?.message ??
      gov?.message ??
      "The AISC 360 check gave no verdict for this beam. This is not a pass.";
  }
  return summary;
}
