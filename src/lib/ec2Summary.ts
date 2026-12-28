// check_beam's answer for a reinforced concrete beam: the two EN 1992-1-1
// checks that buildCheckConcreteBeam adds, one over ULS and one over SLS, read
// from the solved document's unity-check results, with the reinforcement the
// loads ask for.

import {
  gqLoadsOf,
  hasQ,
  loadSum,
  readCheckPair,
  ulsLines,
  type Ec5RuleWorking,
  type GqLoads,
} from "./ec5Summary";
import { requiredLayers, type PlateLayerKey } from "./plateReinforcement";
import { reinforcementSummary } from "./section/reinforcement";
import type {
  EntityRef,
  RequiredReinforcement,
  SectionReinforcement,
} from "~/types";

export interface Ec2CheckContext {
  material: string;
  section: string;
  span_m: number;
  /** "4ø20 + 2ø12, ø8–200" in mm, or null for a section given without bars. */
  reinforcement: string | null;
  psi_2: number;
  uls_factor: number;
  loads: GqLoads;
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
    section: string;
    psi_2: number;
    uls_factor: number;
    uls: string;
    uls_permanent_only?: string;
    sls: string;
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

/** "300x500" or "12x20 in", said as width and depth: a wide beam is not a deep one. */
export function widthByDepth(section: string): string {
  const [size, unit] = section.split(" ");
  const [b, h] = (size ?? "").split("x");
  return `${b} wide x ${h} deep, ${unit ?? "mm"}`;
}

const FACE: Record<string, keyof Ec2Required> = {
  YNegative: "bottom_mm2",
  YPositive: "top_mm2",
  ZNegative: "side_mm2",
  ZPositive: "side_mm2",
  Total: "total_mm2",
};

/** The larger per face over the results given, from SI (m², m²/m) to mm², mm²/m. */
export function requiredOf(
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
      section: widthByDepth(ctx.section),
      psi_2: ctx.psi_2,
      uls_factor: ctx.uls_factor,
      ...ulsLines(ctx.loads),
      sls: `stresses under ${loadSum(ctx.loads, { g: 1, q: 1 })}; crack width and long-term deflection under the quasi-permanent ${loadSum(
        ctx.loads,
        { g: 1, q: ctx.psi_2, qSymbol: "ψ2" },
      )}${hasQ(ctx.loads) ? `, ψ2 = ${ctx.psi_2}` : ""}`,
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
    loads: gqLoadsOf(doc),
  };
}

export interface ConcreteNote {
  note: string;
  entities: EntityRef[];
}

/** A number, or a list of them as in "nodes 5, 6 and 7". */
const NUMBERS = /…|\d+(?:\.\d+)?(?:(?:, | and )\d+(?:\.\d+)?)*/g;

/**
 * Sentences of different results that differ in their numbers alone, as one with
 * "…" for those: a slab has one such per column. Two of one result are two facts.
 */
function mergeByNumbers(found: Map<string, EntityRef[]>): ConcreteNote[] {
  const merged = new Map<string, { note: string; at: Set<EntityRef> }[]>();
  const all: { note: string; at: Set<EntityRef> }[] = [];
  for (const [note, entities] of found) {
    const key = note.replace(NUMBERS, "#");
    const alike = merged.get(key) ?? [];
    const same = alike.find(({ at }) => !entities.some((e) => at.has(e)));
    if (same) {
      const others = note.match(NUMBERS) ?? [];
      let i = 0;
      same.note = same.note.replace(NUMBERS, (n) =>
        n === others[i++] ? n : "…",
      );
      entities.forEach((e) => same.at.add(e));
    } else {
      const one = { note, at: new Set(entities) };
      all.push(one);
      merged.set(key, [...alike, one]);
    }
  }
  return all.map(({ note, at }) => ({ note, entities: [...at] }));
}

/** How the engine begins the note on a buckling length it takes on trust. */
const LENGTH_ON_TRUST = "No buckling length is given about ";

/** And the one on a steel section it could not classify. */
const CLASS_ASSUMED = /^Class \d assumed, not checked: /;

/** And the one on a torque in a steel section that is no tube. */
const TORSION_LEFT_OUT = /^Torsion \(.*\) is not checked: /;

/**
 * A slab's sentence without the nodes of its support: each element along a wall
 * names its own, which made a line of every one of them. Its row keeps them.
 */
const withoutNodes = (text: string) =>
  text
    .replace(/ to the one at nodes \d+ and \d+/, " to the next")
    .replace(/ at nodes \d+ and \d+/g, "");

/**
 * What results with a verdict leave open or take on trust, each sentence once
 * with the results it holds for: a column can read OK on a buckling length its
 * reader has to confirm. A result without a verdict says why in its own row.
 * The message of a steel or timber result holds the factors of its rows too: of
 * that only the buckling length, an assumed section class and a torque that is
 * not checked are such.
 */
export function concreteNotes(checks: unknown): ConcreteNote[] {
  const found = new Map<string, EntityRef[]>();
  for (const check of Array.isArray(checks) ? checks : []) {
    const results = (check as { per_entity?: unknown } | null)?.per_entity;
    for (const e of (Array.isArray(results) ? results : []) as {
      entity: EntityRef;
      status?: string;
      message?: string | null;
      required_reinforcement?: unknown;
    }[]) {
      if (!e.message || e.status === "NotChecked") continue;
      // The engine joins its sentences with "; ".
      const said = e.required_reinforcement
        ? e.message
            .split(".; ")
            .map((text, i, all) => (i < all.length - 1 ? `${text}.` : text))
        : e.message
            .split("; ")
            .filter(
              (text) =>
                text.startsWith(LENGTH_ON_TRUST) ||
                CLASS_ASSUMED.test(text) ||
                TORSION_LEFT_OUT.test(text),
            );
      for (const note of said.map(withoutNodes)) {
        const at = found.get(note);
        if (at) at.push(e.entity);
        else found.set(note, [e.entity]);
      }
    }
  }
  return mergeByNumbers(found);
}

export interface ConcreteDigest {
  /**
   * The most steel any one result of the check asks for. mm² at a face of a
   * member's section (y_negative is the −y face) or over the whole section;
   * mm²/m for links and for a slab's layers (face, then bar direction). in² and
   * in²/ft for a model in feet or inches.
   */
  required_reinforcement?: Record<string, number>;
  /** EN 1992-1-1 §6.4 or ACI 318-19 §22.6 at each column or point support under a slab, worst first. */
  punching?: {
    node_id: number;
    status: string | null;
    utilization: number | null;
    reason?: string;
  }[];
  punching_nodes_left_out?: number;
  /** What results with a verdict leave open or take on trust. `results` counts them; `member_ids` names the first members. */
  notes?: { note: string; results: number; member_ids?: number[] }[];
}

const PUNCHING_MAX_NODES = 30;
const NOTES_MAX = 12;
const NOTE_MAX_MEMBERS = 20;

const SECTION_KEY: Record<string, string> = {
  YNegative: "y_negative",
  YPositive: "y_positive",
  ZNegative: "z_negative",
  ZPositive: "z_positive",
  Total: "total",
};

const METRES: Record<string, number> = {
  m: 1,
  cm: 0.01,
  mm: 0.001,
  ft: 0.3048,
  in: 0.0254,
};

/**
 * What an agent reads of a concrete check beside its verdict; of a check of
 * another code only the buckling lengths and section classes it took on trust
 * and a torque it left out, or {}. `lengthUnit` is the model's
 * (`unit_settings.lengthUnit`).
 */
export function concreteDigest(
  check: unknown,
  lengthUnit: string | undefined,
): ConcreteDigest {
  const metresPerLength = METRES[lengthUnit ?? "m"] ?? 1;
  const entities = ((check as { per_entity?: unknown })?.per_entity ?? []) as {
    entity?: { node_id?: number };
    status?: string;
    utilization?: number;
    trace?: unknown[];
    message?: string | null;
    required_reinforcement?: RequiredReinforcement | null;
  }[];
  if (!Array.isArray(entities)) return {};
  const us = lengthUnit === "ft" || lengthUnit === "in";
  const [areaName, linksName] = us
    ? ["in2", "in2_per_ft"]
    : ["mm2", "mm2_per_m"];
  const area = (metresPerLength / (us ? 0.0254 : 0.001)) ** 2;
  const perLength = (area / metresPerLength) * (us ? 0.3048 : 1);
  const steel: Record<string, number> = {};
  const keep = (key: string, v: unknown, factor: number) => {
    if (typeof v !== "number" || !Number.isFinite(v)) return;
    const shown = us
      ? Math.round(v * factor * 1000) / 1000
      : Math.round(v * factor);
    if (shown > (steel[key] ?? -1)) steel[key] = shown;
  };
  const nodes: NonNullable<ConcreteDigest["punching"]> = [];
  for (const e of entities) {
    const r = e.required_reinforcement;
    for (const s of r?.longitudinal ?? []) {
      const key = SECTION_KEY[s.location];
      if (key) keep(`${key}_${areaName}`, s.area, area);
    }
    keep(`links_y_${linksName}`, r?.links_y, perLength);
    keep(`links_z_${linksName}`, r?.links_z, perLength);
    for (const [key, v] of Object.entries(requiredLayers(r)))
      keep(`${key}_${linksName}`, v, perLength);
    const nodeId = e.entity?.node_id;
    if (typeof nodeId !== "number") continue;
    const decided = e.status !== "NotChecked";
    nodes.push({
      node_id: nodeId,
      status: e.status ?? null,
      utilization: decided ? r3(e.utilization) : null,
      ...(!decided && e.message ? { reason: e.message } : {}),
    });
  }
  nodes.sort((a, b) => (b.utilization ?? -1) - (a.utilization ?? -1));
  const notes = concreteNotes([check])
    .slice(0, NOTES_MAX)
    .map(({ note, entities }) => {
      const members = entities.flatMap((e) =>
        "member_id" in e ? [e.member_id] : [],
      );
      return {
        note,
        results: entities.length,
        ...(members.length
          ? { member_ids: members.slice(0, NOTE_MAX_MEMBERS) }
          : {}),
      };
    });
  return {
    ...(Object.keys(steel).length ? { required_reinforcement: steel } : {}),
    ...(nodes.length ? { punching: nodes.slice(0, PUNCHING_MAX_NODES) } : {}),
    ...(nodes.length > PUNCHING_MAX_NODES
      ? { punching_nodes_left_out: nodes.length - PUNCHING_MAX_NODES }
      : {}),
    ...(notes.length ? { notes } : {}),
  };
}

/**
 * "−y 861 mm², links 263 mm²/m": a result's required steel for a table cell.
 * A plate reads "−z 646 / 585 · +z 323 / — mm²/m": per face the layer along
 * x, then the one along y. `metresPerLength` is the model's length unit; `us`
 * writes in² and in²/ft. `links`: the word for them, "stirrups" to ACI 318.
 */
export function requiredSteelText(
  r: RequiredReinforcement | null | undefined,
  metresPerLength: number,
  us = false,
  links = "links",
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
  const perLength = (v: number) =>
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
    parts.push(`${links} y ${perLength(r.links_y)} ${l}`);
  if (typeof r.links_z === "number")
    parts.push(`${links} z ${perLength(r.links_z)} ${l}`);
  const layers = requiredLayers(r);
  const layer = (key: PlateLayerKey) =>
    layers[key] == null ? "—" : perLength(layers[key]);
  const faces = (
    [
      ["−z", "z_negative_x", "z_negative_y"],
      ["+z", "z_positive_x", "z_positive_y"],
    ] as const
  )
    .filter(([, x, y]) => layers[x] != null || layers[y] != null)
    .map(([face, x, y]) => `${face} ${layer(x)} / ${layer(y)}`);
  if (faces.length > 0) parts.push(`${faces.join(" · ")} ${l}`);
  return parts.join(", ");
}
