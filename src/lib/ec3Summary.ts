// src/lib/ec3Summary.ts
// Condense a solved model's EC3 (Ec3Steel) unity-check result into a compact
// summary for agents: governing utilization, pass/fail, the per-rule breakdown
// (bending, shear, N+M, LTB), the governing rule name, and a short piece of
// engineering advice. Reads result.results.unity_check_results, plus the
// deflection of check_beam's load case.

/**
 * The beam's peak deflection under check_beam's load case "Q", which carries
 * the load unfactored, so this is the characteristic deflection. Reported,
 * never checked: the limit depends on the project.
 */
export interface CharacteristicDeflection {
  max_mm: number;
  /** From node 1, which is the fixed end of a cantilever. */
  at_m: number;
  span_over_deflection: number | null;
  basis: string;
}

/** One rule as the engine worked it, in the engine's own unit. */
export interface Ec3RuleWorking {
  demand: number | null;
  capacity: number | null;
  unit?: string;
  /** The engine's substituted line; the LTB one carries χLT and Mcr. */
  working?: string;
}

/**
 * What the check assumed, read back from the solved document so it cannot
 * drift from what was solved. An agent that cannot see these redoes the check
 * by hand and reports its own number (eval 2026-12-07, B01).
 */
export interface Ec3Assumptions {
  uls_factor?: number;
  gamma_m0?: number;
  gamma_m1?: number;
  interaction?: string;
  /** The engine's words: the class, what sets it, or that it is only assumed. */
  section_class?: string;
  /** The engine's words: what a slender web counts on, or why it is not checked. */
  shear_buckling?: string;
  ltb?:
    | string
    | {
        method: string;
        buckling_curve?: string;
        c1: number | string;
        /** Where c1 came from when it was not given. */
        c1_from?: string;
        length_m: number;
        load_position: string;
        /** The engine's own values from its §6.3.2 row (moments in `unit`). */
        m_cr?: number;
        lambda_lt?: number;
        alpha_lt?: number;
        chi_lt?: number;
        mb_rd?: number;
        unit?: string;
      };
  shear_deformation?: string;
  /** The values the check used, to work M_cr and the resistances by hand. */
  material?: {
    name?: string;
    e_mod_GPa: number;
    g_mod_GPa: number;
    yield_stress_MPa: number;
  };
  /** get_section's keys and units, so the two can be held side by side. */
  section?: Record<string, string | number>;
  axes?: string;
}

/**
 * The check names come from the engine in FERS local axes ("Bending z"), and
 * EN 1993 calls the strong axis y-y: a reader took 1.171 for weak-axis bending
 * (agent eval 2026-12-16, B01).
 */
export const CHECK_AXES_NOTE =
  "FERS local axes: z is the strong axis (EN 1993 y-y), y the weak (EN 1993 z-z).";

/**
 * CHECK_AXES_NOTE, unless a section of the model is stronger about local y: a
 * rectangle wider than it is deep, or a custom section drawn turned.
 */
export function checkAxesNote(sections: unknown): string {
  const turned = (Array.isArray(sections) ? sections : [])
    .filter(
      (s): s is { name?: unknown; id?: unknown; i_y: number; i_z: number } =>
        s != null &&
        typeof s === "object" &&
        Number((s as { i_y?: unknown }).i_y) >
          Number((s as { i_z?: unknown }).i_z),
    )
    .map((s) => String(s.name ?? s.id));
  if (turned.length === 0) return CHECK_AXES_NOTE;
  const named =
    turned.length > 3
      ? `${turned.slice(0, 3).join(", ")} and ${turned.length - 3} more`
      : turned.join(", ");
  return `FERS local axes: z bends with i_z, y with i_y. EN 1993 y-y is the stronger: local z, except for ${named}, where i_y is the larger.`;
}

// /api/ask-fers refuses a tool result over 4 kB: the summary stays near 2 kB,
// with a load height too.
const SECTION_KEYS = [
  "area",
  "i_y",
  "i_z",
  "j",
  "i_w",
  "wpl_y",
  "wpl_z",
] as const;

export interface Ec3Design {
  /** Largest moment and shear along the beam under the ULS combination. */
  m_ed_kNm: number | null;
  v_ed_kN: number | null;
  basis: string;
  reactions: { at_m: number; vertical_kN: number; moment_kNm?: number }[];
  reactions_basis: string;
}

export interface Ec3Summary {
  section: string;
  span_m: number;
  status: string | null;
  governing_utilization: number | null;
  governing_check?: string;
  passes: boolean | null;
  checks: Record<string, number>;
  check_details?: Record<string, Ec3RuleWorking>;
  assumptions?: Ec3Assumptions;
  design?: Ec3Design;
  advice?: string;
  note?: string;
  /**
   * Which advice template `advice` was built from, so the browser can render a
   * translated version of the same sentence. `advice` itself stays English —
   * it is part of the MCP/REST contract (see askFersAgent) — and the widget
   * simply prefers this code when it has a translation for it.
   */
  advice_code?: Ec3AdviceCode;
  deflection?: CharacteristicDeflection;
}

export type Ec3AdviceCode =
  | "failLtbUnrestrained"
  | "failBending"
  | "failShear"
  | "failShearBuckling"
  | "failShearAndBending"
  | "failFlexuralBuckling"
  | "failTorsionalFlexural"
  | "failBucklingInteraction"
  | "failCombinedNM"
  | "failAxial"
  | "failGeneric"
  | "passLtbUnrestrained"
  | "passAmpleReserveGoverning"
  | "passAmpleReserve"
  | "passGoverning"
  | "pass";

/** Inputs the check ran with — used to tailor the advice text. */
export interface Ec3CheckContext {
  section: string;
  span_m: number;
  restrained?: boolean; // compression flange continuously restrained (LTB skipped)
}

const r3 = (x: unknown): number | null =>
  typeof x === "number" ? Math.round(x * 1000) / 1000 : null;

/** Trace rows that are no rule: the engine writes "No verdict", with 0, where it gives none. */
const NO_RULE = new Set(["Governing", "No verdict"]);

/** The parts of a result's message on the class, with the effective values of class 4. */
const CLASS_NOTE =
  /^(Class \d|No part of the section is in compression|[AW]_eff)/;
const WEB_NOTE = /^Shear buckling of the web/;
const partsOf = (message: string | undefined, note: RegExp) =>
  (message ?? "")
    .split("; ")
    .filter((part) => note.test(part))
    .join("; ");

interface TraceStep {
  label?: string;
  formula?: string;
  substituted?: string;
  value?: unknown;
  demand?: number | null;
  capacity?: number | null;
  unit?: string;
  /** On the "LTB (6.3.2)" row since engine 0.2.144: what it was worked with. */
  ltb?: LtbValues | null;
}
interface LtbValues {
  m_cr: number;
  c1: number;
  lambda_lt: number;
  curve: string;
  alpha_lt: number;
  chi_lt: number;
  mb_rd: number;
}
interface Ec3Entry {
  check_id?: string;
  status?: string;
  max_utilization?: number;
  governing?: { utilization?: number; trace?: TraceStep[]; message?: string };
}

// The solver's trace labels the governing rule with one of (ec3.rs):
// "Axial (6.2.3/4)", "Bending y/z (6.2.5)", "Shear z/y (6.2.6)",
// "Combined N+M (6.2.1)", "Shear buckling y/z (EN 1993-1-5 5.2)", "Combined
// N+M+Vy/Vz (EN 1993-1-5 7.1)", "Flexural buckling (6.3.1)", "Torsional-flexural
// buckling (6.3.1.4)", "LTB (6.3.2)", "Buckling interaction (6.3.3)". Match
// by substring so a wording tweak degrades to generic advice instead of
// breaking.
//
// The advice stays factual and general: the governing mechanism, its
// utilization, and the generic levers (load, span, restraint, resistance).
// It never prescribes a specific grade or section family — that choice
// depends on constraints the tool can't see. The only tool-specific hint is
// restrained=true, which is a modeling assumption of the check itself.
function buildAdvice(
  gov: string | undefined,
  util: number | null,
  passes: boolean | null,
  ctx: Ec3CheckContext,
): { text: string; code: Ec3AdviceCode } | undefined {
  if (util == null || passes == null) return undefined;
  const g = gov ?? "";
  const restrained = ctx.restrained ?? false;

  if (!passes) {
    if (g.includes("LTB") && !restrained) {
      return {
        code: "failLtbUnrestrained",
        text: `Lateral-torsional buckling governs (UC ${util}). The check assumes the compression flange is unrestrained over the full span — if it is continuously restrained laterally (e.g. by decking or a slab), rerun with restrained=true; otherwise reduce the unrestrained length with intermediate lateral restraints.`,
      };
    }
    if (g.includes("Bending")) {
      return {
        code: "failBending",
        text: `Bending governs (UC ${util}). The design moment exceeds the section's bending resistance — increase the bending resistance or reduce the load or span.`,
      };
    }
    if (g.includes("Shear buckling")) {
      return {
        code: "failShearBuckling",
        text: `Shear buckling of the web governs (UC ${util}). The web is slender and buckles in shear before it yields; the check counts no stiffeners between the supports — make the web less slender or reduce the load.`,
      };
    }
    if (g.includes("Shear")) {
      return {
        code: "failShear",
        text: `Shear governs (UC ${util}). The design shear exceeds the section's shear resistance — increase the shear area or reduce the load.`,
      };
    }
    if (g.includes("Torsional-flexural")) {
      return {
        code: "failTorsionalFlexural",
        text: `Torsional-flexural buckling governs (UC ${util}). The member twists about its shear centre as it buckles — restrain it against twist to shorten the torsional buckling length, or increase the member's buckling resistance.`,
      };
    }
    if (g.includes("Flexural buckling")) {
      return {
        code: "failFlexuralBuckling",
        text: `Flexural buckling governs (UC ${util}). Reduce the buckling length with intermediate supports or increase the member's buckling resistance.`,
      };
    }
    if (g.includes("Buckling interaction")) {
      return {
        code: "failBucklingInteraction",
        text: `Combined axial + bending buckling governs (UC ${util}). Reduce the axial load or moment, shorten the buckling length, or increase the section.`,
      };
    }
    if (g.includes("Combined N+M+V")) {
      return {
        code: "failShearAndBending",
        text: `Bending beside the shear in a slender web governs (UC ${util}). The shear takes so much of the web that little is left for the moment — reduce the loads or increase the section.`,
      };
    }
    if (g.includes("Combined N+M")) {
      return {
        code: "failCombinedNM",
        text: `Combined axial force and bending governs the cross-section (UC ${util}). Reduce the loads or increase the cross-section.`,
      };
    }
    if (g.includes("Axial")) {
      return {
        code: "failAxial",
        text: `Axial resistance governs (UC ${util}). Reduce the axial load or increase the cross-sectional area.`,
      };
    }
    return {
      code: "failGeneric",
      text: `Fails with UC ${util}. Reduce the load or increase the section.`,
    };
  }

  if (g.includes("LTB") && !restrained) {
    return {
      code: "passLtbUnrestrained",
      text: `Passes (UC ${util}) with lateral-torsional buckling governing. If the compression flange is continuously restrained laterally, rerun with restrained=true for extra margin.`,
    };
  }
  if (util <= 0.5) {
    return {
      code: gov ? "passAmpleReserveGoverning" : "passAmpleReserve",
      text: `Passes with UC ${util}${
        gov ? ` (${gov} governing)` : ""
      } — substantial reserve at ULS. Note this check covers ULS resistance only, not deflection (SLS).`,
    };
  }
  return gov
    ? { code: "passGoverning", text: `Passes with UC ${util}; ${gov} governs.` }
    : { code: "pass", text: `Passes with UC ${util}.` };
}

interface PeakSample {
  x_frac?: number;
  displacement?: number[];
}

// buildCheckBeam's beam is member 1, lying along X with +Y up. The peak is the
// extremum of the engine's reconstructed deflected shape, not of its 11
// samples, and it exists only when the model asks for the deflected shape.
function characteristicDeflection(
  result: unknown,
  span: number,
): CharacteristicDeflection | undefined {
  const res = result as {
    results?: {
      loadcases?: Record<
        string,
        {
          member_results?: Record<
            string,
            { member_displacement_peak?: PeakSample | null }
          >;
        }
      >;
    };
  };
  const peak =
    res?.results?.loadcases?.Q?.member_results?.["1"]?.member_displacement_peak;
  const dy = peak?.displacement?.[1];
  if (typeof dy !== "number" || typeof peak?.x_frac !== "number") {
    return undefined;
  }
  const delta = Math.abs(dy);
  return {
    max_mm: r3(delta * 1000) as number,
    at_m: r3(peak.x_frac * span) as number,
    span_over_deflection: delta > 0 ? Math.round(span / delta) : null,
    basis: "load case Q, unfactored (characteristic)",
  };
}

interface SolvedDocument {
  model?: {
    materials?: Record<string, unknown>[];
    sections?: Record<string, unknown>[];
  };
  analysis?: {
    unity_checks?: {
      id?: string;
      spec?: {
        Ec3Steel?: {
          gamma_m0?: number;
          gamma_m1?: number;
          include_ltb?: boolean;
          interaction_method?: string;
          c1?: number | null;
          c2?: number;
          z_g?: number;
        };
      };
    }[];
    load_combinations?: { load_case_factors?: { factor?: number }[] }[];
    options?: { include_shear_deformation?: boolean };
  };
}

function assumptionsOf(
  result: unknown,
  ctx: Ec3CheckContext,
  message: string | undefined,
  ltbRow?: TraceStep,
): Ec3Assumptions | undefined {
  const doc = result as SolvedDocument;
  const checks = doc?.analysis?.unity_checks ?? [];
  const spec = (checks.find((c) => c.id === "ec3") ?? checks[0])?.spec
    ?.Ec3Steel;
  if (!spec) return undefined;
  const sectionClass = partsOf(message, CLASS_NOTE);
  const web = partsOf(message, WEB_NOTE);
  const factor =
    doc.analysis?.load_combinations?.[0]?.load_case_factors?.[0]?.factor;
  // The engine's own §6.3.2 values (0.2.144): nothing here works the curve
  // or C1 out beside it.
  const worked = ltbRow?.ltb ?? undefined;
  const curve = worked?.curve;
  // The engine's z_g: height of the load above the shear centre, positive
  // destabilising; it only acts through C2, whose default is 0.
  const zg = spec.z_g ?? 0;
  return {
    ...(typeof factor === "number" ? { uls_factor: factor } : {}),
    gamma_m0: spec.gamma_m0,
    gamma_m1: spec.gamma_m1,
    interaction: spec.interaction_method,
    ...(sectionClass ? { section_class: sectionClass } : {}),
    ...(web ? { shear_buckling: web } : {}),
    ltb:
      spec.include_ltb === false
        ? "not checked: compression flange taken as restrained"
        : {
            method: "EN 1993-1-1 6.3.2.2 (general case)",
            ...(curve ? { buckling_curve: curve.toLowerCase() } : {}),
            c1:
              typeof spec.c1 === "number"
                ? spec.c1
                : worked
                  ? Number(worked.c1.toPrecision(4))
                  : "not given: the solver takes the critical moment from this beam's own moment diagram",
            ...(typeof spec.c1 !== "number" && worked
              ? {
                  c1_from:
                    "the solver's, from this beam's own moment diagram: its eigenvalue M_cr over the uniform-moment M_cr",
                }
              : {}),
            length_m: ctx.span_m,
            load_position:
              zg === 0
                ? 'at the shear centre (z_g = 0); a downward load on the top flange would lower M_cr: give load_height "top_flange"'
                : // z_g > 0 wherever the load pulls toward the shear centre: down
                  // from the top flange, or up from the bottom one.
                  `z_g = ${sig6(zg)} m, C2 = ${spec.c2 ?? 0}: applied ${sig6(Math.abs(zg))} m from the shear centre, the load pulls ${zg > 0 ? "toward it, which lowers" : "away from it, which raises"} M_cr`,
            ...(worked
              ? {
                  m_cr: r3(worked.m_cr) as number,
                  lambda_lt: r3(worked.lambda_lt) as number,
                  alpha_lt: worked.alpha_lt,
                  chi_lt: Number(worked.chi_lt.toPrecision(4)),
                  mb_rd: r3(worked.mb_rd) as number,
                  ...(ltbRow?.unit ? { unit: ltbRow.unit } : {}),
                }
              : {}),
          },
    shear_deformation:
      doc.analysis?.options?.include_shear_deformation === false
        ? "not included: the deflection is bending only"
        : "included: the deflection is a little above a bending-only hand formula such as 5wL⁴/384EI",
    ...materialOf(doc),
    ...sectionOf(doc),
    axes: checkAxesNote(doc.model?.sections),
  };
}

const sig6 = (v: unknown) => Number(Number(v).toPrecision(6));

function materialOf(doc: SolvedDocument) {
  const section = doc.model?.sections?.[0];
  const materials = doc.model?.materials ?? [];
  const m = materials.find((x) => x.id === section?.material) ?? materials[0];
  if (!m || typeof m.e_mod !== "number") return {};
  return {
    material: {
      ...(typeof m.name === "string" ? { name: m.name } : {}),
      e_mod_GPa: sig6((m.e_mod as number) / 1e9),
      g_mod_GPa: sig6(Number(m.g_mod) / 1e9),
      yield_stress_MPa: sig6(Number(m.yield_stress) / 1e6),
    },
  };
}

function sectionOf(doc: SolvedDocument) {
  const s = doc.model?.sections?.[0];
  if (!s) return {};
  const values: Record<string, string | number> = {
    units: "SI, as get_section",
  };
  for (const key of SECTION_KEYS) {
    if (typeof s[key] === "number")
      values[key] = Number((s[key] as number).toPrecision(4));
  }
  return { section: values };
}

type ForceRecord = Partial<Record<"fy" | "mz", number>> | null | undefined;

// buildCheckBeam's layout: member 1 from node 1 (x = 0) to node 2 (x = span),
// in N and m, bending about local z.
function designValues(result: unknown, span: number): Ec3Design | undefined {
  const res = result as {
    results?: {
      loadcombinations?: Record<
        string,
        {
          member_results?: Record<
            string,
            { local_maximums?: ForceRecord; local_minimums?: ForceRecord }
          >;
        }
      >;
      loadcases?: Record<
        string,
        { reaction_nodes?: Record<string, { nodal_forces?: ForceRecord }> }
      >;
    };
  };
  const beam = res?.results?.loadcombinations?.ULS?.member_results?.["1"];
  const reactionNodes = res?.results?.loadcases?.Q?.reaction_nodes;
  if (!beam && !reactionNodes) return undefined;
  const peak = (key: "fy" | "mz") => {
    const values = [beam?.local_maximums?.[key], beam?.local_minimums?.[key]]
      .filter((v): v is number => typeof v === "number")
      .map(Math.abs);
    return values.length ? r3(Math.max(...values) / 1000) : null;
  };
  const reactions: Ec3Design["reactions"] = [];
  for (const [id, x] of [
    ["1", 0],
    ["2", span],
  ] as const) {
    const f = reactionNodes?.[id]?.nodal_forces;
    if (typeof f?.fy !== "number") continue;
    const moment = r3((f.mz ?? 0) / 1000) as number;
    reactions.push({
      at_m: x,
      vertical_kN: r3(f.fy / 1000) as number,
      ...(moment !== 0 ? { moment_kNm: moment } : {}),
    });
  }
  return {
    m_ed_kNm: peak("mz"),
    v_ed_kN: peak("fy"),
    basis: "combination ULS (the load times uls_factor)",
    reactions,
    reactions_basis: "load case Q, unfactored (characteristic)",
  };
}

export function summarizeEc3Result(
  result: unknown,
  ctx: Ec3CheckContext,
): Ec3Summary {
  const res = result as { results?: { unity_check_results?: Ec3Entry[] } };
  const ucr = res?.results?.unity_check_results ?? [];
  const e = ucr.find((u) => u.check_id === "ec3") ?? ucr[0];
  const gov = e?.governing;

  const checks: Record<string, number> = {};
  const checkDetails: Record<string, Ec3RuleWorking> = {};
  for (const s of gov?.trace ?? []) {
    if (typeof s.value === "number" && s.label && !NO_RULE.has(s.label)) {
      checks[s.label] = r3(s.value) as number;
      if (typeof s.demand === "number" || typeof s.capacity === "number") {
        checkDetails[s.label] = {
          demand: r3(s.demand),
          capacity: r3(s.capacity),
          ...(s.unit ? { unit: s.unit } : {}),
          ...(s.substituted ? { working: s.substituted } : {}),
        };
      }
    }
  }

  // The governing rule name rides in the "Governing" step's formula field;
  // fall back to the largest per-rule utilization if it's absent.
  const govStep = gov?.trace?.find((s) => s.label === "Governing");
  let governingCheck =
    typeof govStep?.formula === "string" && govStep.formula
      ? govStep.formula
      : undefined;
  if (!governingCheck) {
    let bestV = -Infinity;
    for (const [k, v] of Object.entries(checks)) {
      if (v > bestV) {
        bestV = v;
        governingCheck = k;
      }
    }
  }

  // passes must use the RAW utilization: r3 rounds 1.0004 down to 1.0, which
  // would report a failing member as passing.
  const rawUtil = e?.max_utilization ?? gov?.utilization;
  const util = r3(rawUtil);
  // A check that evaluated no rule has not passed: utilization 0 with an empty
  // trace is exactly what a check selecting no combination looks like.
  const evaluated = Object.keys(checks).length > 0;
  const notChecked = e?.status === "NotChecked";
  const decided = e?.status !== "Indeterminate" && !notChecked;
  const passes =
    typeof rawUtil === "number" && evaluated && decided ? rawUtil <= 1.0 : null;
  const hasLtb = Object.keys(checks).some((k) => k.includes("LTB"));
  const summary: Ec3Summary = {
    section: ctx.section,
    span_m: ctx.span_m,
    status: e?.status ?? null,
    governing_utilization: util,
    passes,
    checks,
  };
  if (governingCheck) summary.governing_check = governingCheck;
  if (Object.keys(checkDetails).length) summary.check_details = checkDetails;
  const assumptions = assumptionsOf(
    result,
    ctx,
    gov?.message,
    gov?.trace?.find((s) => s.label === "LTB (6.3.2)"),
  );
  if (assumptions) summary.assumptions = assumptions;
  const design = designValues(result, ctx.span_m);
  if (design) summary.design = design;
  const advice = buildAdvice(governingCheck, util, passes, ctx);
  if (advice) {
    summary.advice = advice.text;
    summary.advice_code = advice.code;
  }
  const deflection = characteristicDeflection(result, ctx.span_m);
  if (deflection) summary.deflection = deflection;
  if (!evaluated || !decided) {
    summary.note = notChecked
      ? (gov?.message ??
        "Not checked: EN 1993-1-1 applies to steel, and this member is not steel. This is not a pass.")
      : !decided
        ? "The check could not be decided (Indeterminate): a load combination it needs did not solve, or the solver marks it not to be used. This is not a pass."
        : "No EC3 rule was evaluated: the check selected no load combination or member (its combinations need limit_state ULS). This is not a pass.";
  } else if (
    !hasLtb &&
    Object.keys(checks).some((k) => k.includes("Bending"))
  ) {
    // A strut carries no moment, so LTB has nothing to check and no note.
    // The solver also omits the LTB step when there is no major-axis bending
    // or the section lacks LTB data, so don't present the version cause as fact.
    summary.note = ctx.restrained
      ? "LTB (§6.3.2) not evaluated — compression flange taken as continuously laterally restrained (restrained=true)."
      : "LTB (§6.3.2) does not appear in the check trace — possible causes: no major-axis bending, the section lacks the LTB data (warping constant/moduli), or the solver predates the LTB fix (< 0.2.42).";
  }
  return summary;
}
