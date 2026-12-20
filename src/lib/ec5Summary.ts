// check_beam's answer for a timber beam: the two EN 1995-1-1 checks that
// buildCheckTimberBeam adds, one over ULS (§6.1–6.3) and one over SLS
// (§7.2 deflections), read from the solved document's unity-check results.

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
  assumptions: Omit<Ec5CheckContext, "material" | "section" | "span_m"> & {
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
    for (const s of gov?.trace ?? []) {
      if (!s.label || s.label === "Governing" || typeof s.value !== "number")
        continue;
      // A rule row is a ratio of its demand; the rest are factors and values.
      if (typeof s.demand === "number") {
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
      const named = gov?.trace?.find((s) => s.label === "Governing")?.formula;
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
  };
}
