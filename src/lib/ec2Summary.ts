// check_beam's answer for a reinforced concrete beam: the two EN 1992-1-1
// checks that buildCheckConcreteBeam adds, one over ULS and one over SLS, read
// from the solved document's unity-check results, with the reinforcement the
// loads ask for.

import { readCheckPair, type Ec5RuleWorking } from "./ec5Summary";
import { reinforcementSummary } from "./section/reinforcement";
import type { RequiredReinforcement, SectionReinforcement } from "~/types";

export interface Ec2CheckContext {
  material: string;
  section: string;
  span_m: number;
  /** "4ø20 + 2ø12, ø8–200" in mm, or null for a section given without bars. */
  reinforcement: string | null;
  psi_2: number;
  uls_factor: number;
}

export interface Ec2Required {
  /** mm² per face; `bottom` and `top` are the beam's −y and +y faces. */
  bottom_mm2?: number;
  top_mm2?: number;
  side_mm2?: number;
  total_mm2?: number;
  /** A_sw/s for the vertical shear, mm²/m. */
  links_mm2_per_m?: number;
}

export interface Ec2Summary {
  code: "EN 1992-1-1";
  material: string;
  section: string;
  span_m: number;
  reinforcement: string | null;
  status: string | null;
  governing_utilization: number | null;
  governing_check?: string;
  /** null: no verdict (no bars given, a cantilever's deflection, an unsolved combination). Never a pass. */
  passes: boolean | null;
  /** Rule → utilization, the ULS rules and the SLS ones. */
  checks: Record<string, number>;
  check_details?: Record<string, Ec5RuleWorking>;
  /** The values each check used: f_cd, d, x, φ, … */
  values?: Record<string, { value: number; unit?: string }>;
  /** What the loads ask for, whatever bars were given: the larger of every checked combination. */
  required_reinforcement?: Ec2Required;
  assumptions: {
    psi_2: number;
    uls_factor: number;
    partial_factors: string;
    analysis: string;
    long_term: string;
    limits: string;
    self_weight: string;
  };
  notes?: string[];
}

const r3 = (x: number | undefined): number | null =>
  typeof x === "number" ? Math.round(x * 1000) / 1000 : null;

/** A model length in mm as text: "20", "12.5". */
const mmOf = (metresPerLength: number) => (v: number) =>
  String(Number((v * metresPerLength * 1000).toPrecision(4)));

const FACE: Record<string, keyof Ec2Required> = {
  YNegative: "bottom_mm2",
  YPositive: "top_mm2",
  ZNegative: "side_mm2",
  ZPositive: "side_mm2",
  Total: "total_mm2",
};

/** The larger per face over the results given, from SI (m², m²/m) to mm², mm²/m. */
function requiredOf(
  all: (RequiredReinforcement | null | undefined)[],
): Ec2Required | undefined {
  const out: Ec2Required = {};
  const keep = (key: keyof Ec2Required, v: number) => {
    const mm2 = Math.round(v * 1e6);
    if (mm2 > (out[key] ?? 0)) out[key] = mm2;
  };
  for (const r of all) {
    for (const s of r?.longitudinal ?? []) {
      const key = FACE[s.location];
      if (key) keep(key, s.area);
    }
    if (typeof r?.links_y === "number") keep("links_mm2_per_m", r.links_y);
  }
  return Object.keys(out).length ? out : undefined;
}

export function summarizeEc2Result(
  result: unknown,
  ctx: Ec2CheckContext,
): Ec2Summary {
  const { parts, checks, details, values, notes, worst, passes } =
    readCheckPair(result, ["ec2", "ec2_sls"]);
  const required = requiredOf(
    parts.map(
      (e) => e.governing?.required_reinforcement as RequiredReinforcement,
    ),
  );

  return {
    code: "EN 1992-1-1",
    material: ctx.material,
    section: ctx.section,
    span_m: ctx.span_m,
    reinforcement: ctx.reinforcement,
    status: worst?.status ?? null,
    // Without bars no rule is worked out, and the engine's 0 is not a utilization.
    governing_utilization: Object.keys(checks).length ? r3(worst?.util) : null,
    ...(worst?.rule ? { governing_check: worst.rule } : {}),
    passes,
    checks,
    ...(Object.keys(details).length ? { check_details: details } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    ...(required ? { required_reinforcement: required } : {}),
    assumptions: {
      psi_2: ctx.psi_2,
      uls_factor: ctx.uls_factor,
      partial_factors:
        "γ_c 1.5, γ_s 1.15, α_cc 1.0: the recommended values of EN 1992-1-1; f_yk 500 MPa",
      analysis: "elastic with E_cm on the uncracked concrete section",
      long_term:
        "creep and shrinkage from EN 1992-1-1 §3.1.4 and Annex B: RH 50 %, loaded at 28 days, cement class N",
      limits: "crack width 0.3 mm, deflection span/250",
      self_weight: "not added: include it in dead_load",
    },
    ...(notes.length ? { notes } : {}),
  };
}

/** What a check_beam concrete model was built with, read back from the document. */
export function ec2ContextOf(doc: unknown, span_m: number): Ec2CheckContext {
  const d = doc as {
    model?: {
      materials?: { name?: string }[];
      sections?: {
        name?: string;
        reinforcement?: SectionReinforcement | null;
      }[];
    };
    analysis?: {
      load_cases?: { id?: number; psi_2?: number }[];
      load_combinations?: {
        id?: number;
        load_case_factors?: { load_case_id?: number; factor?: number }[];
      }[];
    };
  };
  const section = d.model?.sections?.[0];
  const uls = d.analysis?.load_combinations
    ?.find((c) => c.id === 1)
    ?.load_case_factors?.find((f) => f.load_case_id === 2)?.factor;
  return {
    material: d.model?.materials?.[0]?.name ?? "concrete",
    section: section?.name ?? "",
    span_m,
    // check_beam builds in metres.
    reinforcement:
      reinforcementSummary(section?.reinforcement, mmOf(1)) || null,
    psi_2: d.analysis?.load_cases?.find((c) => c.id === 2)?.psi_2 ?? 1,
    uls_factor: uls ?? 1.35,
  };
}

/**
 * "−y 861 mm², links 263 mm²/m": a result's required steel for a table cell.
 * `metresPerLength` is the model's length unit; `us` writes in² and in²/ft.
 */
export function requiredSteelText(
  r: RequiredReinforcement | null | undefined,
  metresPerLength: number,
  us = false,
): string {
  if (!r) return "";
  const toArea = us
    ? (metresPerLength / 0.0254) ** 2
    : (metresPerLength * 1000) ** 2;
  // A_sw/s is an area per length: per metre, or per foot.
  const toLinks = us
    ? (metresPerLength / 0.0254) ** 2 / (metresPerLength / 0.3048)
    : (metresPerLength * 1000) ** 2 / metresPerLength;
  const area = (v: number) =>
    us ? (v * toArea).toFixed(2) : String(Math.round(v * toArea));
  const links = (v: number) =>
    us ? (v * toLinks).toFixed(3) : String(Math.round(v * toLinks));
  const [a, l] = us ? ["in²", "in²/ft"] : ["mm²", "mm²/m"];
  const name: Record<string, string> = {
    YNegative: "−y",
    YPositive: "+y",
    ZNegative: "−z",
    ZPositive: "+z",
    Total: "Σ",
  };
  const parts = (r.longitudinal ?? []).map(
    (s) => `${name[s.location] ?? s.location} ${area(s.area)} ${a}`,
  );
  if (typeof r.links_y === "number")
    parts.push(`links y ${links(r.links_y)} ${l}`);
  if (typeof r.links_z === "number")
    parts.push(`links z ${links(r.links_z)} ${l}`);
  return parts.join(", ");
}
