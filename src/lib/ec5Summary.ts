// check_beam's answer for a timber beam: the two EN 1995-1-1 checks that
// buildCheckTimberBeam adds, one over ULS (§6.1–6.3) and one over SLS
// (§7.2 deflections), read from the solved document's unity-check results.

import { NO_RULE } from "./checkTrace";

const r3 = (x: unknown): number | null =>
  typeof x === "number" ? Math.round(x * 1000) / 1000 : null;
/** Factors and values span Pa to m: four significant figures, not three decimals. */
const sig4 = (x: unknown): number | null =>
  typeof x === "number" ? Number(x.toPrecision(4)) : null;

interface TraceStep {
  label?: string;
  formula?: string;
  substituted?: string;
  value?: unknown;
  demand?: number | null;
  capacity?: number | null;
  unit?: string;
}
interface RequiredSteel {
  longitudinal?: { location?: string; area?: number }[];
  links_y?: number | null;
  links_z?: number | null;
}
interface CheckEntry {
  check_id?: string;
  status?: string;
  max_utilization?: number;
  governing?: {
    utilization?: number;
    trace?: TraceStep[];
    message?: string;
    required_reinforcement?: RequiredSteel | null;
  };
}

export interface Ec5RuleWorking {
  demand: number | null;
  capacity: number | null;
  unit?: string;
  working?: string;
}

export interface Ec5CheckContext {
  material: string;
  section: string;
  span_m: number;
  service_class: number;
  load_duration: string;
  psi_2: number;
  uls_factor: number;
  loads: GqLoads;
}

/** check_beam's permanent case G (id 1) and variable case Q (id 2), in kN/m and kN. */
export interface GqLoads {
  g?: number;
  q?: number;
  q_point?: { kN: number; at: number };
  gamma_g?: number;
  gamma_q?: number;
  /** The factor of the ULS combination of G alone, where there is one. */
  gamma_g_alone?: number;
  /** "D" and "L" in an ASCE 7 answer; "G" and "Q" when left out. */
  names?: { g: string; q: string };
}

/** What a rectangle check_beam (gqBeam in mcp-modelBuilders) loaded and factored. */
export function gqLoadsOf(doc: unknown): GqLoads {
  type Case = {
    id?: number;
    distributed_loads?: { magnitude?: number }[];
    member_point_loads?: { magnitude?: number; position?: number }[];
  };
  type Combo = {
    id?: number;
    load_case_factors?: { load_case_id?: number; factor?: number }[];
  };
  const d = doc as {
    analysis?: { load_cases?: Case[]; load_combinations?: Combo[] };
  };
  const kilo = (n: unknown) => (typeof n === "number" ? n / 1000 : undefined);
  const caseOf = (id: number) =>
    d.analysis?.load_cases?.find((c) => c.id === id);
  const factorsOf = (id: number) =>
    d.analysis?.load_combinations?.find((c) => c.id === id)
      ?.load_case_factors ?? [];
  const factor = (combo: number, lc: number) =>
    factorsOf(combo).find((f) => f.load_case_id === lc)?.factor;
  const point = caseOf(2)?.member_point_loads?.[0];
  const alone = factorsOf(2);
  return {
    g: kilo(caseOf(1)?.distributed_loads?.[0]?.magnitude),
    q: kilo(caseOf(2)?.distributed_loads?.[0]?.magnitude),
    ...(typeof point?.magnitude === "number"
      ? { q_point: { kN: point.magnitude / 1000, at: point.position ?? 0.5 } }
      : {}),
    gamma_g: factor(1, 1),
    gamma_q: factor(1, 2),
    ...(alone.length === 1 && alone[0]?.load_case_id === 1
      ? { gamma_g_alone: alone[0].factor }
      : {}),
  };
}

export const n4 = (x: number) => String(Number(x.toPrecision(4)));

export const hasQ = (loads: GqLoads) =>
  loads.q != null || loads.q_point != null;

interface Term {
  name: string;
  factor: number;
  /** Written instead of the factor on the left, e.g. "ψ2". */
  symbol?: string;
  value: number;
}

/** "1.35·G + 1.5·Q = 1.35·0.9 + 1.5·1.5 = 3.465 kN/m" */
function termSum(terms: Term[], unit: string): string {
  const named = (t: Term) =>
    t.symbol ? `${t.symbol}·` : t.factor === 1 ? "" : `${n4(t.factor)}·`;
  const valued = (t: Term) => (t.factor === 1 ? "" : `${n4(t.factor)}·`);
  const total = n4(terms.reduce((s, t) => s + t.factor * t.value, 0));
  const left = terms.map((t) => `${named(t)}${t.name}`).join(" + ");
  if (terms.length === 1 && terms[0]!.factor === 1)
    return `${left} = ${total} ${unit}`;
  const middle = terms.map((t) => `${valued(t)}${n4(t.value)}`).join(" + ");
  return `${left} = ${middle} = ${total} ${unit}`;
}

/** The loads of `loads` under one set of factors, written out with the result. */
export function loadSum(
  loads: GqLoads,
  f: { g?: number; q?: number; qSymbol?: string },
): string {
  const line: Term[] = [];
  const name = loads.names ?? { g: "G", q: "Q" };
  if (loads.g != null && f.g != null)
    line.push({ name: name.g, factor: f.g, value: loads.g });
  if (loads.q != null && f.q != null)
    line.push({ name: name.q, factor: f.q, symbol: f.qSymbol, value: loads.q });
  const parts = line.length ? [termSum(line, "kN/m")] : [];
  if (loads.q_point && f.q != null) {
    const p = loads.q_point;
    parts.push(
      termSum(
        [{ name: name.q, factor: f.q, symbol: f.qSymbol, value: p.kN }],
        `kN at x/L ${n4(p.at)}`,
      ),
    );
  }
  return parts.join(", and ");
}

/** How check_beam formed its ULS design load, as the answer states it. */
export function ulsLines(
  loads: GqLoads,
  rule = "EN 1990 6.10",
): {
  uls: string;
  uls_permanent_only?: string;
} {
  const g = loads.g != null ? (loads.gamma_g ?? 1.35) : undefined;
  return {
    uls: `${loadSum(loads, { g, q: loads.gamma_q })} (${rule})`,
    ...(loads.gamma_g_alone != null && loads.g != null
      ? {
          uls_permanent_only: loadSum(
            { g: loads.g, names: loads.names },
            { g: loads.gamma_g_alone },
          ),
        }
      : {}),
  };
}

export interface Ec5Summary {
  code: "EN 1995-1-1";
  material: string;
  section: string;
  span_m: number;
  status: string | null;
  governing_utilization: number | null;
  governing_check?: string;
  /** null: a check gave no verdict (a cantilever's deflection, an unsolved combination). Never a pass. */
  passes: boolean | null;
  /** Rule → utilization, the ULS rules and the SLS deflections. */
  checks: Record<string, number>;
  check_details?: Record<string, Ec5RuleWorking>;
  /** The factors and design values each check used: k_mod, k_def, γ_M, f_m,d, … */
  values?: Record<string, { value: number; unit?: string }>;
  assumptions: Omit<
    Ec5CheckContext,
    "material" | "section" | "span_m" | "loads"
  > & {
    uls: string;
    uls_permanent_only?: string;
    sls: string;
    gamma_m: string;
    self_weight: string;
  };
  notes?: string[];
}

const DECIDED = (status: string | undefined) =>
  status !== "Indeterminate" && status !== "NotChecked";

/**
 * The ULS and SLS checks of a check_beam rectangle (timber, concrete), read
 * rule by rule from the solved document's unity-check results.
 */
export function readCheckPair(result: unknown, ids: [string, string]) {
  const res = result as { results?: { unity_check_results?: CheckEntry[] } };
  const ucr = res?.results?.unity_check_results ?? [];
  const parts = ids
    .map((id) => ucr.find((u) => u.check_id === id))
    .filter((e): e is CheckEntry => e != null);

  const checks: Record<string, number> = {};
  const details: Record<string, Ec5RuleWorking> = {};
  const values: Record<string, { value: number; unit?: string }> = {};
  const notes: string[] = [];
  let worst: { util: number; rule?: string; status?: string } | null = null;
  let decided = parts.length === 2;

  for (const e of parts) {
    const gov = e.governing;
    if (!DECIDED(e.status)) decided = false;
    if (gov?.message) notes.push(gov.message);
    const named = gov?.trace?.find((s) => s.label === "Governing")?.formula;
    for (const s of gov?.trace ?? []) {
      if (!s.label || NO_RULE.has(s.label) || typeof s.value !== "number")
        continue;
      // A rule row is a ratio of its demand, or governs with none (a strain
      // limit); the rest are factors and values.
      if (typeof s.demand === "number" || s.label === named) {
        checks[s.label] = r3(s.value) as number;
        details[s.label] = {
          demand: sig4(s.demand),
          capacity: sig4(s.capacity),
          ...(s.unit ? { unit: s.unit } : {}),
          ...(s.substituted ? { working: s.substituted } : {}),
        };
      } else {
        values[s.label] = {
          value: sig4(s.value) as number,
          ...(s.unit ? { unit: s.unit } : {}),
        };
      }
    }
    const util = e.max_utilization ?? gov?.utilization;
    if (typeof util === "number" && (!worst || util > worst.util)) {
      worst = { util, rule: named || undefined, status: e.status };
    }
  }

  // A rule over 1.0 fails whatever the other check left open; a pass needs both decided.
  const ruled = worst != null && Object.keys(checks).length > 0;
  const passes =
    ruled && worst!.util > 1.0 ? false : ruled && decided ? true : null;
  return { parts, checks, details, values, notes, worst, passes };
}

export function summarizeEc5Result(
  result: unknown,
  ctx: Ec5CheckContext,
): Ec5Summary {
  const { checks, details, values, notes, worst, passes } = readCheckPair(
    result,
    ["ec5", "ec5_sls"],
  );

  return {
    code: "EN 1995-1-1",
    material: ctx.material,
    section: ctx.section,
    span_m: ctx.span_m,
    status: worst?.status ?? null,
    governing_utilization: r3(worst?.util),
    ...(worst?.rule ? { governing_check: worst.rule } : {}),
    passes,
    checks,
    ...(Object.keys(details).length ? { check_details: details } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    assumptions: {
      service_class: ctx.service_class,
      load_duration: ctx.load_duration,
      psi_2: ctx.psi_2,
      uls_factor: ctx.uls_factor,
      // Agents saw only uls_factor and could not tell that 1.35 was on G (eval 2026-12-21).
      ...ulsLines(ctx.loads),
      sls: `w_inst under ${loadSum(ctx.loads, { g: 1, q: 1 })}; w_fin = w_inst + k_def·Σψ2·w, ψ2 ${[
        ...(ctx.loads.g != null ? ["1 for G"] : []),
        ...(hasQ(ctx.loads) ? [`${n4(ctx.psi_2)} for Q`] : []),
      ].join(" and ")}`,
      gamma_m: "1.3 solid timber, 1.25 glulam (EN 1995-1-1 Table 2.3)",
      self_weight: "not added: include it in dead_load",
    },
    ...(notes.length ? { notes } : {}),
  };
}

/** What a check_beam timber model was built with, read back from the document. */
export function ec5ContextOf(doc: unknown, span_m: number): Ec5CheckContext {
  const d = doc as {
    model?: { materials?: { name?: string }[]; sections?: { name?: string }[] };
    analysis?: {
      unity_checks?: {
        id?: string;
        spec?: { Ec5Timber?: { service_class?: number } };
      }[];
      load_cases?: { id?: number; load_duration?: string; psi_2?: number }[];
      load_combinations?: {
        id?: number;
        load_case_factors?: { load_case_id?: number; factor?: number }[];
      }[];
    };
  };
  const q = d.analysis?.load_cases?.find((c) => c.id === 2);
  const uls = d.analysis?.load_combinations
    ?.find((c) => c.id === 1)
    ?.load_case_factors?.find((f) => f.load_case_id === 2)?.factor;
  return {
    material: d.model?.materials?.[0]?.name ?? "timber",
    section: d.model?.sections?.[0]?.name ?? "",
    span_m,
    service_class:
      d.analysis?.unity_checks?.find((c) => c.id === "ec5")?.spec?.Ec5Timber
        ?.service_class ?? 1,
    load_duration: q?.load_duration ?? "Permanent",
    psi_2: q?.psi_2 ?? 1,
    uls_factor: uls ?? 1.35,
    loads: gqLoadsOf(doc),
  };
}
