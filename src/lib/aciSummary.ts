// check_beam's answer for a reinforced concrete beam to ACI 318-19: the two
// checks that buildCheckConcreteBeam adds with `aci`, one over the strength
// combinations and one over the service one, with the reinforcement the loads
// ask for.

import { requiredOf, widthByDepth, type Ec2Required } from "./ec2Summary";
import {
  gqLoadsOf,
  loadSum,
  n4,
  hasQ,
  readCheckPair,
  ulsLines,
  type Ec5RuleWorking,
  type GqLoads,
} from "./ec5Summary";
import { reinforcementSummary } from "./section/reinforcement";
import { usBarName } from "./section/usBars";
import type { RequiredReinforcement, SectionReinforcement } from "~/types";

const INCH = 0.0254;

export interface AciCheckContext {
  material: string;
  section: string;
  span_m: number;
  /** "3 #8 + 2 #5, #3@8" for a section in inches, "3ø25 …" in mm; null without bars. */
  reinforcement: string | null;
  sustained_share: number;
  loads: GqLoads;
}

/** The steel asked for in the unit the section was given in. */
export interface AciRequired {
  bottom_in2?: number;
  top_in2?: number;
  side_in2?: number;
  total_in2?: number;
  stirrups_in2_per_ft?: number;
  bottom_mm2?: number;
  top_mm2?: number;
  side_mm2?: number;
  total_mm2?: number;
  stirrups_mm2_per_m?: number;
}

export interface AciSummary {
  code: "ACI 318-19";
  material: string;
  section: string;
  span_m: number;
  reinforcement: string | null;
  status: string | null;
  governing_utilization: number | null;
  governing_check?: string;
  /** null: no verdict (no bars given, an unsolved combination). Never a pass. */
  passes: boolean | null;
  checks: Record<string, number>;
  check_details?: Record<string, Ec5RuleWorking>;
  values?: Record<string, { value: number; unit?: string }>;
  required_reinforcement?: AciRequired;
  assumptions: {
    section: string;
    uls: string;
    uls_permanent_only?: string;
    sls: string;
    strength: string;
    analysis: string;
    self_weight: string;
  };
  notes?: string[];
}

const inInches = (section: string) => section.endsWith(" in");

function requiredIn(
  r: Ec2Required | undefined,
  inches: boolean,
): AciRequired | undefined {
  if (!r) return undefined;
  const out: AciRequired = {};
  for (const side of ["bottom", "top", "side", "total"] as const) {
    const mm2 = r[`${side}_mm2`];
    if (mm2 == null) continue;
    if (inches) out[`${side}_in2`] = Number((mm2 / 645.16).toFixed(2));
    else out[`${side}_mm2`] = mm2;
  }
  if (r.links_mm2_per_m != null) {
    if (inches)
      out.stirrups_in2_per_ft = Number(
        ((r.links_mm2_per_m / 645.16) * 0.3048).toFixed(3),
      );
    else out.stirrups_mm2_per_m = r.links_mm2_per_m;
  }
  return out;
}

export function summarizeAciResult(
  result: unknown,
  ctx: AciCheckContext,
): AciSummary {
  const { parts, checks, details, values, notes, worst, passes } =
    readCheckPair(result, ["aci318", "aci318_sls"]);
  const inches = inInches(ctx.section);
  const required = requiredIn(
    requiredOf(
      parts.map(
        (e) => e.governing?.required_reinforcement as RequiredReinforcement,
      ),
    ),
    inches,
  );
  const { loads } = ctx;
  return {
    code: "ACI 318-19",
    material: ctx.material,
    section: ctx.section,
    span_m: ctx.span_m,
    reinforcement: ctx.reinforcement,
    status: worst?.status ?? null,
    // Without bars no rule is worked out, and the engine's 0 is not a utilization.
    governing_utilization:
      Object.keys(checks).length && worst
        ? Math.round(worst.util * 1000) / 1000
        : null,
    ...(worst?.rule ? { governing_check: worst.rule } : {}),
    passes,
    checks,
    ...(Object.keys(details).length ? { check_details: details } : {}),
    ...(Object.keys(values).length ? { values } : {}),
    ...(required ? { required_reinforcement: required } : {}),
    assumptions: {
      section: widthByDepth(ctx.section),
      ...ulsLines(loads, "ASCE 7-22 §2.3.1"),
      sls: `Table 24.2.2 under ${loadSum(loads, { g: 1, q: 1 })}: the immediate deflection of L against span/360, the part after attachment against span/240${
        hasQ(loads) ? `; ${n4(ctx.sustained_share)} of L stays (psi_2)` : ""
      }, five years or more`,
      strength:
        "φ 0.90 for tension-controlled flexure, 0.75 for shear; bars and stirrups Grade 60, 60,000 psi",
      analysis:
        "elastic on the gross section, E_c = 57,000√f'c; the deflections on I_e of 24.2.3.5",
      self_weight: "not added: include it in dead_load",
    },
    ...(notes.length ? { notes } : {}),
  };
}

/** What a check_beam ACI model was built with, read back from the document. */
export function aciContextOf(doc: unknown, span_m: number): AciCheckContext {
  const d = doc as {
    model?: {
      materials?: { name?: string }[];
      sections?: {
        name?: string;
        reinforcement?: SectionReinforcement | null;
      }[];
    };
    analysis?: { load_cases?: { id?: number; psi_2?: number }[] };
  };
  const section = d.model?.sections?.[0];
  const name = section?.name ?? "";
  // check_beam builds in metres.
  const unit = inInches(name) ? INCH : 0.001;
  const text = (v: number) => String(Number((v / unit).toPrecision(4)));
  const bars = reinforcementSummary(
    section?.reinforcement,
    text,
    inInches(name) ? (v) => usBarName(v / INCH) : undefined,
  );
  return {
    material: d.model?.materials?.[0]?.name ?? "concrete",
    section: name,
    span_m,
    reinforcement: bars || null,
    sustained_share:
      d.analysis?.load_cases?.find((c) => c.id === 2)?.psi_2 ?? 1,
    loads: { ...gqLoadsOf(doc), names: { g: "D", q: "L" } },
  };
}
