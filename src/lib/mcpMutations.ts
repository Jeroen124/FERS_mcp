// src/lib/mcpMutations.ts
// ─────────────────────────────────────────────────────────────────────────────
// Model-mutation helpers behind the MCP authoring tools.
//
// Every function here has the same shape as the existing `addUnityCheckToModel`:
//   (model, args) -> { ok: true, model } | { ok: false, error }
// so tools compose — the output of one is the input of the next — without
// inventing a second model format or holding server-side state.
//
// A lot of the code below exists to defend against engine behaviour that is
// silent rather than wrong-looking. All of these were established by solving
// real models against the 0.2.52 WASM engine, not read off the schema:
//
//   * Analysis structs have no `serde(deny_unknown_fields)`. `nonlinear_methd`
//     solves fine and quietly gives you the corotational default. So we
//     whitelist every key we write against the generated schema.
//   * Load `direction` vectors are NOT normalised by the engine: magnitude is
//     multiplied component-wise, so [0,-2,0] silently doubles the load. We
//     normalise and keep the size in `magnitude`.
//   * An all-zero direction applies nothing, with no warning. Rejected here.
//   * `limit_state` is the only combination field the solver reads, and a null
//     one makes every SLS check a silent no-op that reads as a pass.
//   * Several fields accept a MISSING key but reject an explicit `null`
//     (they are `serde(default)` on non-Option types). LLM clients pad unused
//     optional fields with null, so nulls are stripped rather than written.
//   * Externally-tagged enums must be REPLACED, never deep-merged: merging
//     {"LoadCombination":1} with {"LoadCase":2} yields an object with both keys,
//     which the engine rejects with an unhelpful "expected value".
// ─────────────────────────────────────────────────────────────────────────────

import { miss, missedOption, type Miss } from "~/lib/mcp-core/miss";
import {
  autoCombinationFactor,
  defaultCombinations,
} from "~/lib/mcp-modelBuilders";
import { schemaMisfits } from "~/lib/unityCheckAuthoring";
import {
  EC0_FACTORS,
  generateEc0Combinations,
  IMPOSED_TYPES,
  imposedPatterns,
  withTimberDefaults,
  type ActionType,
  type Ec0Annex,
  type GeneratorLoadCase,
} from "~/lib/combinationGenerator";
import {
  actionAfterEn1990,
  asceActionOf,
  EN_TO_ACTION,
  en1990KindOf,
  generateAsce7Combinations,
  guessAsceAction,
  isKindUnknown,
  type AsceAction,
} from "~/lib/asce7Combinations";
import {
  followCombinations,
  namesOneCombination,
  type MovedReference,
} from "~/lib/combinationReferences";
import { annexIn, ownCombinations } from "~/lib/generatedCombinations";
import {
  AXES,
  heldAxis,
  horizontalAxes,
  verticalAxis,
} from "~/lib/gravityDirection";
import { hangingNodes } from "~/lib/flatHolds";
import { idRanges } from "~/lib/idRanges";
import { solveAssumptions } from "~/lib/solveAssumptions";
import {
  degreeOf,
  heatedMembers,
  heatedPlates,
  heatedSolids,
  SOLID_GRADIENT,
  materialsReached,
  materialsWithoutExpansion,
  targetName,
  temperatureProblems,
  usualExpansion,
} from "~/lib/temperatureLoads";
import { getMemberSets, getPlateSurfaces } from "~/lib/modelTree";
import { isOfSolids } from "~/lib/solid/model";
import {
  carriedBy,
  carriersText,
  directionText,
  onCorners,
  REFUSED,
  runsBothWays,
  waysOf,
} from "~/lib/surfaceLoads";
import type {
  Analysis,
  BucklingAnalysisSettings,
  LoadCase,
  LoadCombination,
  SurfaceLoad,
  TemperatureLoad,
  TemperatureTarget,
} from "~/types";
import type FERS from "~/types/extendedFERS";

export type MutationResult =
  | { ok: true; model: Record<string, unknown>; info?: Record<string, unknown> }
  | { ok: false; error: string; misses?: Miss[] };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

export const fail = (error: string, misses?: Miss[]): MutationResult => ({
  ok: false,
  error,
  ...(misses?.length ? { misses } : {}),
});

export function parseModel(
  json: unknown,
): { ok: true; model: Doc } | { ok: false; error: string } {
  if (typeof json !== "string")
    return { ok: false, error: "model must be a JSON string." };
  let parsed: unknown;
  try {
    parsed = JSON.parse(json);
  } catch (e) {
    return {
      ok: false,
      error: `model is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "model must be a JSON object." };
  }
  return { ok: true, model: parsed as Doc };
}

export function parseJsonArg(
  json: unknown,
  what: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  if (json == null || json === "") return { ok: true, value: undefined };
  if (typeof json !== "string") return { ok: true, value: json };
  try {
    return { ok: true, value: JSON.parse(json) };
  } catch (e) {
    return {
      ok: false,
      error: `${what} is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
    };
  }
}

/** `analysis`, created if absent. */
export function analysisOf(model: Doc): Doc {
  if (!model.analysis || typeof model.analysis !== "object")
    model.analysis = {};
  return model.analysis as Doc;
}

export function listOf(parent: Doc, key: string): Doc[] {
  if (!Array.isArray(parent[key])) parent[key] = [];
  return parent[key] as Doc[];
}

/** Ids are allocated max+1: the engine rejects duplicates outright. */
export function nextId(list: Doc[]): number {
  return (
    list.reduce(
      (m, x) => (typeof x?.id === "number" && x.id > m ? x.id : m),
      0,
    ) + 1
  );
}

/** Collect member ids from both `model.members` and member_sets[].members. */
export function memberIdsOf(model: Doc): Set<number> {
  const out = new Set<number>();
  const push = (arr: unknown) => {
    if (Array.isArray(arr))
      for (const m of arr) if (typeof m?.id === "number") out.add(m.id);
  };
  push(model.model?.members);
  if (Array.isArray(model.model?.member_sets))
    for (const s of model.model.member_sets) push(s?.members);
  return out;
}

/**
 * The engine's own words (0.2.85) for refusing a load along a cable's span.
 * Before that it took such a load at the cable's two end nodes: the cable's
 * force and sag ignored it, and the share at a supported end was in no reaction.
 */
export const CABLE_SPAN_LOAD =
  "A cable takes no load along its span: its own weight is in the catenary, and any other load there would reach neither its force nor its sag. Apply the load to nodes instead";

function isCable(model: Doc, memberId: number): boolean {
  const sets: Doc[] = Array.isArray(model.model?.member_sets)
    ? model.model.member_sets
    : [];
  const members: Doc[] = [
    ...(Array.isArray(model.model?.members) ? model.model.members : []),
    ...sets.flatMap((s) => (Array.isArray(s?.members) ? s.members : [])),
  ];
  return members.some((m) => m?.id === memberId && m?.member_type === "Cable");
}

/** Loads already on these members' spans, as "kind id (case id)". */
export function spanLoadsOn(model: Doc, memberIds: number[]): string[] {
  const ids = new Set(memberIds);
  const cases: Doc[] = Array.isArray(model.analysis?.load_cases)
    ? model.analysis.load_cases
    : [];
  const interior = (l: Doc) => l?.position > 0 && l?.position < 1;
  const found: string[] = [];
  for (const lc of cases) {
    const scan = (key: string, label: string, keep: (l: Doc) => boolean) => {
      for (const l of Array.isArray(lc?.[key]) ? (lc[key] as Doc[]) : [])
        if (ids.has(l?.member) && keep(l))
          found.push(`${label} ${l.id} (case ${lc.id})`);
    };
    scan("distributed_loads", "distributed load", () => true);
    scan("member_point_loads", "member point load", interior);
    scan("member_point_moments", "member point moment", interior);
  }
  return found;
}

function nodeIdsOf(model: Doc): Set<number> {
  const out = new Set<number>();
  if (Array.isArray(model.model?.nodes))
    for (const n of model.model.nodes)
      if (typeof n?.id === "number") out.add(n.id);
  return out;
}

// ─── Shared numeric hygiene ──────────────────────────────────────────────────

/**
 * The engine does not coerce: `num_modes: "2"` is `invalid type: string`, and
 * `2.5` is `invalid type: floating point`. LLM clients send both.
 */
export function coerceNumber(v: unknown): number | undefined {
  if (v == null || v === "") return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : undefined;
}

const INT_FIELDS = new Set([
  "num_modes",
  "max_iterations",
  "load_case_id",
  "self_weight_load_case_id",
  "id",
  "seed",
]);

const isDoc = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && !Array.isArray(v);

/**
 * Normalise one settings patch, recursing into nested objects so a spectrum, an
 * eigen reference or a ground motion gets the same treatment:
 *   - drop nulls — several fields are `serde(default)` on a non-Option type, so
 *     they accept a MISSING key but hard-reject an explicit null, and LLM
 *     clients pad unused optional fields with null;
 *   - coerce numeric strings ("2" -> 2), because the engine will not;
 *   - round the fields typed as integers ("invalid type: floating point 2.5").
 * A name stays text: a ground motion called "1940" is one the engine refuses as 1940.
 */
function cleanPatch(patch: Doc): Doc {
  const out: Doc = {};
  for (const [k, v] of Object.entries(patch)) {
    if (v === null || v === undefined) continue; // LLM null padding
    if (k === "name" && typeof v !== "object") {
      out[k] = String(v);
    } else if (v === "true" || v === "false") {
      out[k] = v === "true";
    } else if (typeof v === "number") {
      out[k] = INT_FIELDS.has(k) ? Math.round(v) : v;
    } else if (
      typeof v === "string" &&
      v.trim() !== "" &&
      Number.isFinite(Number(v))
    ) {
      const n = Number(v);
      out[k] = INT_FIELDS.has(k) ? Math.round(n) : n;
    } else if (isDoc(v)) {
      out[k] = cleanPatch(v);
    } else if (Array.isArray(v)) {
      out[k] = v.map((x: unknown) => (isDoc(x) ? cleanPatch(x) : x));
    } else {
      out[k] = v;
    }
  }
  return out;
}

/**
 * Reject keys the schema does not define, however deep, because the engine would
 * ignore them.
 */
function rejectUnknownKeys(
  patch: Doc,
  schemaName: string,
  label: string,
): { error: string; misses: Miss[] } | null {
  const { unknown } = schemaMisfits(patch, schemaName);
  if (!unknown.length) return null;
  const first = unknown[0];
  const holder = parentPath(first.path);
  return {
    error: `${label}: unknown field(s) ${unknown.map((u) => u.path).join(", ")}. The solver would SILENTLY IGNORE these and use defaults, so they are rejected here. Valid fields${holder && ` in ${holder}`}: ${[...first.known].sort().join(", ")}. Call get_schema("${schemaName}") for types and meanings.`,
    misses: unknown.map((u) =>
      miss("unknown_field", `${label}.${u.path.split(".").pop()}`),
    ),
  };
}

const parentPath = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf(".")));

/** Fields the engine asks for inside what a patch brings: without them it reads no model. */
function missingWithin(
  settings: Doc,
  patch: Doc,
  schemaName: string,
  label: string,
): string | null {
  const missing = schemaMisfits(settings, schemaName).missing.filter(
    (path) => parentPath(path) && /^\w+/.exec(path)![0] in patch,
  );
  if (!missing.length) return null;
  return `${label}: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing, and the solver refuses the model without. Call get_schema("${schemaName}") for types and meanings.`;
}

// ─── set_analysis ────────────────────────────────────────────────────────────

/**
 * The five fields `AnalysisOptions` requires with no serde default. If the model
 * arrives without an options block we seed these, or the solve dies with
 * `missing field ...` rather than anything an agent could act on.
 */
export const REQUIRED_OPTION_DEFAULTS = {
  solve_loadcases: true,
  tolerance: 1e-6,
  max_iterations: 30,
  dimensionality: "3D",
  order: "LINEAR",
  rigid_strategy: "RigidMember",
} as const;

/**
 * Fields whose value is an externally-tagged enum or a whole array. Deep-merging
 * these corrupts them ({"LoadCombination":1} + {"LoadCase":2} = both keys, which
 * the engine rejects), so they are always replaced wholesale.
 */
const REPLACE_WHOLESALE = new Set([
  "reference",
  "references",
  "stiffness_reference",
  "static_load",
  "spectrum_x",
  "spectrum_y",
  "spectrum_z",
  "directions",
  "mass_sources",
  "pdelta_suppress_axes",
  "gravity_direction",
]);

function mergeSettings(target: Doc, patch: Doc): Doc {
  for (const [k, v] of Object.entries(patch)) {
    if (REPLACE_WHOLESALE.has(k) || Array.isArray(v) || v === null)
      target[k] = v;
    else if (
      v &&
      typeof v === "object" &&
      target[k] &&
      typeof target[k] === "object"
    )
      mergeSettings(target[k] as Doc, v as Doc);
    else target[k] = v;
  }
  return target;
}

const ANALYSIS_BLOCKS = {
  modal: "ModalAnalysisSettings",
  buckling: "BucklingAnalysisSettings",
  seismic: "SeismicAnalysisSettings",
  time_history: "TimeHistoryAnalysisSettings",
} as const;

type AnalysisBlock = keyof typeof ANALYSIS_BLOCKS;
const BLOCK_NAMES = Object.keys(ANALYSIS_BLOCKS) as AnalysisBlock[];

export interface SetAnalysisArgs {
  model: unknown;
  options?: unknown;
  modal?: unknown;
  buckling?: unknown;
  seismic?: unknown;
  time_history?: unknown;
  clear?: unknown;
}

/** What the engine would say only at the solve of the shape of the ground motions. */
function groundMotionProblem(motions: unknown): string | null {
  if (!Array.isArray(motions) || !motions.length)
    return 'time_history needs ground_motions, e.g. [{"x":{"Artificial":{"spectrum":{...}}}}]. EN 1998-1 asks for three or more.';
  for (const [i, motion] of motions.entries()) {
    const at = `time_history.ground_motions[${i}]`;
    if (!isDoc(motion)) return `${at} must be a JSON object.`;
    for (const axis of ["x", "y", "z"]) {
      const shake: unknown = motion[axis];
      if (shake == null) continue;
      const kind = isDoc(shake) ? Object.keys(shake).join() : "";
      if (kind !== "Record" && kind !== "Artificial")
        return `${at}.${axis} must be {"Record":{"time_step":0.01,"accelerations":[...]}} in m/s² (times "scale", 9.81 for a record in g) or {"Artificial":{"spectrum":{...}}}.`;
    }
  }
  return null;
}

/** The engine's spectrum asks for a q, which the elastic one a record follows does not have. */
function fillBehaviourFactors(motions: Doc[]) {
  for (const motion of motions) {
    for (const axis of ["x", "y", "z"]) {
      const spectrum = motion[axis]?.Artificial?.spectrum;
      const given = spectrum?.EurocodeParametric ?? spectrum?.DirectParameters;
      if (isDoc(given)) given.q ??= 1;
    }
  }
}

export function setAnalysis(args: SetAnalysisArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const model = parsed.model;
  const analysis = analysisOf(model);

  const sub: Record<string, unknown> = {};
  for (const key of ["options", ...BLOCK_NAMES, "clear"] as const) {
    const r = parseJsonArg(args[key], key);
    if (!r.ok) return fail(r.error);
    sub[key] = r.value;
  }

  // `clear` first, so clear + set in one call means "replace".
  if (sub.clear !== undefined) {
    const names = Array.isArray(sub.clear) ? sub.clear : [sub.clear];
    for (const n of names) {
      if (!(String(n) in ANALYSIS_BLOCKS)) {
        return fail(
          `clear: "${String(n)}" is not a clearable block. Use any of: ${BLOCK_NAMES.join(", ")}.`,
        );
      }
      delete analysis[String(n)];
    }
  }

  // ── options ──
  if (sub.options !== undefined) {
    if (
      !sub.options ||
      typeof sub.options !== "object" ||
      Array.isArray(sub.options)
    ) {
      return fail("options must be a JSON object.");
    }
    const patch = cleanPatch(sub.options as Doc);
    const bad = rejectUnknownKeys(patch, "AnalysisOptions", "options");
    if (bad) return fail(bad.error, bad.misses);
    if (!analysis.options || typeof analysis.options !== "object") {
      analysis.options = { ...REQUIRED_OPTION_DEFAULTS };
    }
    mergeSettings(analysis.options as Doc, patch);
  }

  // ── modal / buckling / seismic / time_history ──
  for (const block of BLOCK_NAMES) {
    const value = sub[block];
    if (value === undefined) continue;
    if (value === null || value === "null") {
      delete analysis[block];
      continue;
    }
    if (typeof value !== "object" || Array.isArray(value)) {
      return fail(`${block} must be a JSON object (or "null" to remove it).`);
    }
    const patch = cleanPatch(value as Doc);
    if (block === "time_history" && "ground_motions" in patch) {
      const problem = groundMotionProblem(patch.ground_motions);
      if (problem) return fail(problem);
      fillBehaviourFactors(patch.ground_motions);
    }
    const bad = rejectUnknownKeys(patch, ANALYSIS_BLOCKS[block], block);
    if (bad) return fail(bad.error, bad.misses);
    if (!analysis[block] || typeof analysis[block] !== "object")
      analysis[block] = {};
    mergeSettings(analysis[block] as Doc, patch);
    const without = missingWithin(
      analysis[block] as Doc,
      patch,
      ANALYSIS_BLOCKS[block],
      block,
    );
    if (without) return fail(without);
  }

  // ── cross-reference validation ──
  // The engine validates a bad LoadCombination id cleanly, but a bad LoadCase id
  // is NOT validated: the load vector comes back all zeros and you get the
  // baffling "the B matrix is zero on all free DOFs — nothing to vibrate".
  const caseIds = new Set(
    (analysis.load_cases ?? [])
      .map((c: Doc) => c?.id)
      .filter((x: unknown) => typeof x === "number"),
  );
  const comboIds = new Set(
    (analysis.load_combinations ?? [])
      .map((c: Doc) => c?.id)
      .filter((x: unknown) => typeof x === "number"),
  );
  const refError = (path: string, ref: unknown): string | null => {
    if (!ref || typeof ref !== "object") return null;
    const r = ref as Doc;
    if ("LoadCase" in r && !caseIds.has(Number(r.LoadCase)))
      return `${path} references load case ${r.LoadCase}, which this model does not define (${caseIds.size ? `defined: ${[...caseIds].join(", ")}` : "no load cases defined"}). The engine does NOT catch this — you would get an all-zero eigenproblem instead.`;
    if ("LoadCombination" in r && !comboIds.has(Number(r.LoadCombination)))
      return `${path} references load combination ${r.LoadCombination}, which this model does not define (${comboIds.size ? `defined: ${[...comboIds].join(", ")}` : "no load combinations defined"}).`;
    if (!("LoadCase" in r) && !("LoadCombination" in r))
      return `${path} must be {"LoadCase": <id>} or {"LoadCombination": <id>} — these enums are externally tagged.`;
    return null;
  };

  for (const [path, ref] of [
    ["buckling.reference", analysis.buckling?.reference],
    ["modal.stiffness_reference", analysis.modal?.stiffness_reference],
    ["seismic.stiffness_reference", analysis.seismic?.stiffness_reference],
    [
      "time_history.stiffness_reference",
      analysis.time_history?.stiffness_reference,
    ],
    ["time_history.static_load", analysis.time_history?.static_load],
  ] as const) {
    const err = ref == null ? null : refError(path, ref);
    if (err) return fail(err);
  }
  if (Array.isArray(analysis.buckling?.references)) {
    if (!analysis.buckling.references.length)
      return fail(
        "buckling.references is empty — give at least one reference, or use `reference` / `all_combinations`.",
      );
    for (let i = 0; i < analysis.buckling.references.length; i++) {
      const err = refError(
        `buckling.references[${i}]`,
        analysis.buckling.references[i],
      );
      if (err) return fail(err);
    }
  }
  for (const block of ["seismic", "time_history"] as const) {
    for (const [i, src] of (analysis[block]?.mass_sources ?? []).entries()) {
      if (isDoc(src) && !caseIds.has(Number(src.load_case_id))) {
        return fail(
          `${block}.mass_sources[${i}].load_case_id ${src.load_case_id} is not a load case in this model.`,
        );
      }
    }
  }
  const swId = (analysis.options as Doc)?.self_weight_load_case_id;
  if (swId != null && !caseIds.has(Number(swId))) {
    return fail(
      `options.self_weight_load_case_id ${swId} is not a load case in this model. Point it at the permanent-load case (G) your combinations factor, creating it with add_load_case first. Without the field the self-weight goes into a case of its own that no combination includes, and a model whose combinations all leave it out is refused at solve time.`,
    );
  }

  // Buckling needs exactly one reference form.
  const b = analysis.buckling as Doc | undefined;
  if (b && !b.all_combinations && !b.references && !b.reference) {
    return fail(
      'buckling needs a reference: one of reference ({"LoadCombination": id}), references ([...]) or all_combinations:true. Buckling linearises about a load state, so it cannot run without one.',
    );
  }
  if (b && b.include_geometric_stiffness && !b.stiffness_reference) {
    return fail(
      "buckling.include_geometric_stiffness requires stiffness_reference.",
    );
  }
  for (const block of ["modal", "seismic"] as const) {
    const s = analysis[block] as Doc | undefined;
    if (s?.include_geometric_stiffness && !s.stiffness_reference) {
      return fail(
        `${block}.include_geometric_stiffness requires ${block}.stiffness_reference — the geometric stiffness has to be built from some load state.`,
      );
    }
  }
  const history = analysis.time_history as Doc | undefined;
  if (history) {
    const problem = groundMotionProblem(history.ground_motions);
    if (problem) return fail(problem);
    if (
      history.include_geometric_stiffness &&
      !history.stiffness_reference &&
      !history.static_load
    ) {
      return fail(
        "time_history.include_geometric_stiffness requires time_history.static_load or stiffness_reference — the geometric stiffness has to be built from some load state.",
      );
    }
  }

  const note = [
    args.buckling == null ? "" : bucklingOfSomeNote(analysis),
    args.buckling == null && args.modal == null ? "" : sidewaysNote(model),
    args.seismic == null ? "" : shakenAcrossNote(model),
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    model,
    info: {
      ...(note ? { note } : {}),
      // Echoed so the caller sees the merge took: an agent that set P_DELTA and
      // switched shear deformation off could not tell from analysis_blocks alone.
      options: analysis.options ?? null,
      assumptions: solveAssumptions(model),
      analysis_blocks: BLOCK_NAMES.filter((k) => analysis[k]),
    },
  };
}

/** alpha_cr is that of the combinations named, and the lowest may be another's. */
function bucklingOfSomeNote(analysis: Doc): string {
  const settings = analysis.buckling as BucklingAnalysisSettings | undefined;
  if (!settings || settings.all_combinations) return "";
  const named = (
    settings.references ?? (settings.reference ? [settings.reference] : [])
  ).flatMap((r) => ("LoadCombination" in r ? [r.LoadCombination] : []));
  const others = listOf(analysis, "load_combinations")
    .filter((c) => c.limit_state === "ULS")
    .map((c) => c.id as number)
    .filter((id) => !named.includes(id));
  if (!named.length || !others.length) return "";
  const list = listOf(analysis, "load_combinations")
    .filter((c) => named.includes(c.id as number))
    .map((c) => `${c.id} "${c.name}"`)
    .join(", ");
  return `alpha_cr will be that of combination ${list} alone. ULS combination ${idRanges(others)} may have a lower one: all_combinations runs them all.`;
}

/** The axis square to an upright flat model that may leave its plane, and those in it. */
function openAcross(model: Doc) {
  const structure = (model.model ?? {}) as Doc;
  const nodes = listOf(structure, "nodes");
  const across = heldAxis(nodes);
  const options = (analysisOf(model).options ?? {}) as Doc;
  if (
    !across ||
    across === verticalAxis(options.gravity_direction) ||
    /^2d$/i.test(options.dimensionality ?? "")
  )
    return null;
  const inPlane = AXES.filter((axis) => axis !== across);
  const supports = new Map(
    listOf(structure, "nodal_supports").map((s) => [s.id, s]),
  );
  const outOfPlane = [across, ...inPlane.map((axis) => `R${axis}`)];
  const isHeld = (n: Doc) => {
    const support = supports.get(n.nodal_support);
    return (
      support &&
      outOfPlane.every((dof) => support[dof]?.condition_type !== "Free")
    );
  };
  return nodes.every(isHeld)
    ? null
    : { across, inPlane, nodes, structure, supports };
}

/** A flat frame that may leave its plane has a member's sideways buckling for its lowest alpha_cr. */
function sidewaysNote(model: Doc): string {
  const analysis = analysisOf(model);
  const open = openAcross(model);
  if (!open) return "";
  const { inPlane, nodes, structure, supports } = open;
  const at = new Map(nodes.map((n) => [n.id, n]));
  const around = new Map(nodes.map((n) => [n.id, new Map<number, true>()]));
  for (const m of listOf(structure, "members")) {
    around.get(m.start_node_id)?.set(m.end_node_id, true);
    around.get(m.end_node_id)?.set(m.start_node_id, true);
  }
  // A bracket makes no frame of a column.
  const hanging = hangingNodes(
    around,
    (node) => at.get(node)?.nodal_support != null,
  );
  const along = listOf(structure, "members").flatMap((m) => {
    if (hanging.has(m.start_node_id) || hanging.has(m.end_node_id)) return [];
    const [a, b] = [at.get(m.start_node_id), at.get(m.end_node_id)];
    const [x = 0, y = 0] = inPlane.map((axis) => b?.[axis] - a?.[axis]);
    const length = Math.hypot(x, y);
    return { member: m, x: x / length, y: y / length };
  });
  const turnsAboutOne = nodes.filter((n) => {
    const support = supports.get(n.nodal_support);
    const [one, other] = inPlane.map(
      (axis) => support?.[`R${axis}`]?.condition_type === "Free",
    );
    return support && one !== other;
  });
  // Members that run one way are beams or struts, whose sideways modes are their own.
  if (
    along.every(({ x, y }) => Math.abs(x * along[0].y - y * along[0].x) < 0.05)
  )
    return turnsAboutOne.length > 0
      ? twistNote(structure, along, {
          isBuckling: !!analysis.buckling,
          isClamped: turnsAboutOne.length === 1,
        })
      : "";
  return `This frame is flat but not held sideways at every node, so its lowest mode may go out of its plane. For the frame in its plane${analysis.buckling ? " (alpha_cr in EN 1993-1-1 5.2.1)" : ""} solve a copy with options {"dimensionality":"2D"}. That holds every node sideways, so run no checks on it.`;
}

/**
 * Its supports hold global axes: at a slope an end turns sideways only with a twist
 * of the member, which a tube resists. By Rayleigh over half a sine wave, or over the
 * shape of a strut that is clamped at its other end.
 */
function twistNote(
  structure: Doc,
  along: { member: Doc; x: number; y: number }[],
  { isBuckling, isClamped }: { isBuckling: boolean; isClamped: boolean },
): string {
  const byId = (key: string) =>
    new Map(listOf(structure, key).map((one) => [one.id, one]));
  const [sections, materials] = [byId("sections"), byId("materials")];
  const stiffer = Math.max(
    1,
    ...along.map(({ member, x, y }) => {
      const section = sections.get(member.section);
      const material = materials.get(section?.material);
      if (!section || !material) return 1;
      const [weak, strong] = [section.i_y, section.i_z].sort((a, b) => a - b);
      const tan =
        Math.min(Math.abs(x), Math.abs(y)) / Math.max(Math.abs(x), Math.abs(y));
      const twist =
        (isClamped ? 0.154 : 8 / Math.PI ** 2) *
        ((material.g_mod * section.j) / (material.e_mod * weak)) *
        tan ** 2;
      return Math.min(1 + twist, strong / weak);
    }),
  );
  const over = Math.round(((isBuckling ? stiffer : stiffer ** 0.5) - 1) * 100);
  return over < 5
    ? ""
    : `At this slope an end turns sideways only with a twist of the member, so the lowest ${isBuckling ? "alpha_cr" : "frequency"} may read up to ${over} % too high. Drawn along x it reads right.`;
}

/** Without directions of its own the earthquake shakes what may leave its plane across it too. */
function shakenAcrossNote(model: Doc): string {
  const analysis = analysisOf(model);
  const open = openAcross(model);
  if (!open || (analysis.seismic as Doc)?.directions?.length) return "";
  const [own] = horizontalAxes(
    (analysis.options as Doc)?.gravity_direction,
  ).filter((axis) => axis !== open.across);
  return `This model is flat but not held sideways at every node, so the earthquake shakes it across its plane too, along ${open.across}. For its plane alone name directions ["${own}"].`;
}

// ─── Load authoring ──────────────────────────────────────────────────────────

const EMPTY_LOAD_ARRAYS = {
  nodal_loads: [],
  nodal_moments: [],
  distributed_loads: [],
  surface_loads: [],
  member_point_loads: [],
  member_point_moments: [],
  plate_pressures: [],
};

export function addLoadCase(modelJson: unknown, name: unknown): MutationResult {
  const parsed = parseModel(modelJson);
  if (!parsed.ok) return parsed;
  if (typeof name !== "string" || !name.trim()) {
    return fail(
      "name is required — results.loadcases is keyed by it, so make it descriptive and unique.",
    );
  }
  const analysis = analysisOf(parsed.model);
  const cases = listOf(analysis, "load_cases");
  if (cases.some((c) => c?.name === name)) {
    return fail(
      `A load case named "${name}" already exists. Results are keyed by name, so names must be unique.`,
    );
  }
  const { lc, automatic, note } = openLoadCase(analysis, name);
  return {
    ok: true,
    model: parsed.model,
    info: {
      load_case_id: lc.id as number,
      ...(automatic && {
        load_combinations: combinationRows(
          listOf(analysis, "load_combinations"),
        ),
      }),
      ...(note && { note }),
    },
  };
}

/** An empty case, in the combinations too as long as they are the automatic ones. */
export function openLoadCase(
  analysis: Doc,
  name: string,
): { lc: Doc; automatic: boolean; note: string } {
  const cases = listOf(analysis, "load_cases");
  const automatic = mayRemake(analysis);
  const lc: Doc = {
    id: nextId(cases),
    name,
    ...structuredClone(EMPTY_LOAD_ARRAYS),
  };
  cases.push(lc);
  const note = automatic
    ? makeAutomaticAgain(analysis)
    : listOf(analysis, "load_combinations").length
      ? `In no combination yet: a new case goes in by itself only while the combinations are the automatic ones. ${onceLoaded(analysis)}`
      : "";
  return { lc, automatic, note };
}

export function loadCaseOf(
  analysis: Doc,
  asked: unknown,
): { ok: true; lc: Doc } | { ok: false; error: string } {
  const id = coerceNumber(asked);
  const cases = listOf(analysis, "load_cases");
  const lc = cases.find((c) => c?.id === id);
  if (lc) return { ok: true, lc };
  const existing = cases.length
    ? cases.map((c) => `${c.id} ("${c.name}")`).join(", ")
    : "none — call add_load_case first";
  return {
    ok: false,
    error: `${id === undefined ? "load_case_id is required" : `No load case with id ${String(asked)}`}. Existing: ${existing}.`,
  };
}

export const codeOf = (annex: Ec0Annex): string =>
  annex === "recommended" ? "EN 1990" : `NEN-EN 1990 ${annex.slice(3)}`;

/** The call that makes the list again by the code it was made to, and what that costs. */
export function makeAgain(analysis: Doc, actions?: string): string {
  const cases = listOf(analysis, "load_cases") as LoadCase[];
  const list = listOf(analysis, "load_combinations") as LoadCombination[];
  const annex = annexIn(cases, list);
  const isAsce7 = list.some((c) => c.design_basis != null);
  const code = isAsce7 ? "ASCE 7-22" : annex && codeOf(annex);
  const own = isAsce7 ? 0 : ownCombinations(cases, list).length;
  const given = [actions && `actions ${actions}`, code && `code '${code}'`]
    .filter(Boolean)
    .join(", ");
  return `generate_load_combinations_ec0 with ${given && `${given} and `}replace_existing${own ? ` (which also takes out the ${own} FERS did not make, or that were changed since)` : ""}`;
}

const onceLoaded = (analysis: Doc) =>
  `Once its loads are in, call ${makeAgain(analysis)}.`;

const listText = (combinations: Doc[]): string =>
  JSON.stringify(
    combinations.map((c) => [
      c.id,
      c.name,
      ...["limit_state", "situation", "check", "design_basis"].map(
        (key) => (c[key] as unknown) ?? null,
      ),
      listOf(c, "load_case_factors").map((f) => [f.load_case_id, f.factor]),
    ]),
  );

/** Still the combinations a builder made, now or up to 2.173.0 (the two of every case). */
function areAutomatic(analysis: Doc): boolean {
  const cases = listOf(analysis, "load_cases");
  const saved = listOf(analysis, "load_combinations");
  return (
    saved.length > 0 &&
    [
      automaticCombinations(cases),
      defaultCombinations(cases.map((c) => c.id as number)),
    ].some((made) => listText(made) === listText(saved))
  );
}

/** They may be made again unasked: nothing hangs on one of them, all that names them follows. */
const mayRemake = (analysis: Doc): boolean =>
  areAutomatic(analysis) && !namesOneCombination(analysis as Analysis);

/** The automatic combinations for the cases as they are now, and what to say of them. */
function makeAutomaticAgain(analysis: Doc): string {
  const cases = listOf(analysis, "load_cases");
  const made = automaticCombinations(cases);
  const moved = replaceCombinations(analysis, made);
  return [...automaticSetNotes(cases, made), moved].filter(Boolean).join(" ");
}

/**
 * "Summer" is an imposed load until all it holds is temperatures. Taken before a load
 * goes in and called after it: makes the automatic combinations again if the kind changed.
 */
export function kindFollower(analysis: Doc, lc: Doc): () => string {
  const automatic = areAutomatic(analysis);
  const before = en1990KindOf(lc);
  return () =>
    !automatic || en1990KindOf(lc) === before
      ? ""
      : namesOneCombination(analysis as Analysis)
        ? `The combinations still hold load case ${lc.id} "${lc.name}" as ${before}: buckling, modal, seismic or time history settings name one of them. ${makeAgain(analysis)} makes them again.`
        : makeAutomaticAgain(analysis);
}

/** Puts a new list in place of the old one; what named the old ones follows, and is told. */
function replaceCombinations(analysis: Doc, made: Doc[]): string {
  const { analysis: next, moved } = followCombinations(
    analysis as Analysis,
    listOf(analysis, "load_combinations") as LoadCombination[],
    made as LoadCombination[],
  );
  Object.assign(analysis, next, { load_combinations: made });
  return movedNote(moved);
}

export function movedNote(moved: MovedReference[]): string {
  const ids = (list: number[]) =>
    idRanges([...list].sort((a, b) => a - b)) || "none";
  return moved.length
    ? `What named combinations by id now names the same ones in the new list: ${moved
        .map(
          ({ what, was, now, same, single }) =>
            `${what}: ${ids(now)} (was ${ids(was)}${same ? "" : single ? "; not in the new list, this is the one most like it" : "; not all in the new list, so every one of that limit state"})`,
        )
        .join("; ")}.`
    : "";
}

/** Heat relieves one member and loads the next, so no set may exist only with it. */
const temperatureLeftOutNote = (
  analysis: Doc,
  cases: { id: number; name: string }[],
) =>
  `Temperature case ${quoted(cases)} is in no combination yet: heat relieves one member where it loads the next, so each set must also exist without it. ${onceLoaded(analysis)}`;

/**
 * Takes the temperature cases out of a builder's combination of every case, where
 * another stands beside them. "Summer" went in like any other until it got its load.
 */
function takeTemperaturesOut(analysis: Doc): { id: number; name: string }[] {
  const heat = temperatureCasesOf(listOf(analysis, "load_cases"));
  const isHeat = (f: Doc) => heat.some((c) => c.id === f.load_case_id);
  const out = new Set<unknown>();
  for (const c of listOf(analysis, "load_combinations")) {
    const factors = listOf(c, "load_case_factors");
    const listed = factors.map((f) => Number(f.load_case_id));
    if (autoCombinationFactor(c, listed) === null) continue;
    if (!factors.some(isHeat) || factors.every(isHeat)) continue;
    for (const f of factors.filter(isHeat)) out.add(f.load_case_id);
    c.load_case_factors = factors.filter((f) => !isHeat(f));
  }
  return heat.filter((c) => out.has(c.id));
}

export type LoadKind =
  | "nodal_force"
  | "nodal_moment"
  | "distributed"
  | "member_point_force"
  | "member_point_moment"
  | "surface"
  | "plate_pressure"
  | "temperature";

/** Which load array each kind appends to — this is what decides the physics. */
const LOAD_ARRAY: Record<LoadKind, string> = {
  nodal_force: "nodal_loads",
  nodal_moment: "nodal_moments",
  distributed: "distributed_loads",
  member_point_force: "member_point_loads",
  member_point_moment: "member_point_moments",
  surface: "surface_loads",
  plate_pressure: "plate_pressures",
  temperature: "temperature_loads",
};

export interface AddLoadArgs {
  model: unknown;
  load_case_id: unknown;
  kind: unknown;
  magnitude: unknown;
  direction_x?: unknown;
  direction_y?: unknown;
  direction_z?: unknown;
  node?: unknown;
  member?: unknown;
  position?: unknown;
  start_frac?: unknown;
  end_frac?: unknown;
  end_magnitude?: unknown;
  axes?: unknown;
  polygon?: unknown;
  continuous?: unknown;
  distribution_dx?: unknown;
  distribution_dy?: unknown;
  distribution_dz?: unknown;
  surface_id?: unknown;
  plate_element_id?: unknown;
  projected?: unknown;
  member_set_id?: unknown;
  delta_t_y?: unknown;
  delta_t_z?: unknown;
  delta_t_formula?: unknown;
  solid_body_id?: unknown;
}

export function addLoad(args: AddLoadArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const model = parsed.model;
  const analysis = analysisOf(model);

  const kind = String(args.kind ?? "") as LoadKind;
  if (!(kind in LOAD_ARRAY)) {
    return fail(
      `kind must be one of: ${Object.keys(LOAD_ARRAY).join(", ")}. Got "${String(args.kind)}".`,
      [missedOption("kind", args.kind)],
    );
  }

  if (kind !== "temperature" && isOfSolids(model as unknown as FERS))
    return fail(
      `kind "${kind}" reaches no solid body: load it on its faces, with kind face_force, face_pressure, face_moment or face_pin and \`faces\`. validate_model lists them.`,
    );

  const found = loadCaseOf(analysis, args.load_case_id);
  if (!found.ok) return found;
  const { lc } = found;

  if (kind === "temperature") return addTemperature(model, lc, args);

  const magnitude = coerceNumber(args.magnitude);
  if (magnitude === undefined)
    return fail("magnitude is required and must be a number.");

  // Direction: normalised here because the engine multiplies component-wise, so
  // an un-normalised [0,-2,0] silently doubles the load.
  const dir = [
    coerceNumber(args.direction_x) ?? 0,
    coerceNumber(args.direction_y) ?? 0,
    coerceNumber(args.direction_z) ?? 0,
  ];
  const norm = Math.hypot(...dir);
  if (norm === 0) {
    return fail(
      "direction is zero (direction_x/y/z all 0 or omitted). The engine would apply nothing at all and never warn. Gravity is direction_y = -1.",
    );
  }
  const unit = dir.map((c) => c / norm) as [number, number, number];

  const record: Doc = { magnitude };
  let told: Doc = {};
  /** The members of a set that each get this load. */
  let each: number[] = [];

  switch (kind) {
    case "nodal_force":
    case "nodal_moment": {
      const node = coerceNumber(args.node);
      if (node === undefined)
        return fail(`kind "${kind}" requires \`node\` (a node id).`);
      const nodes = nodeIdsOf(model);
      if (nodes.size && !nodes.has(node)) {
        return fail(`node ${node} does not exist in this model.`);
      }
      record.node = node;
      record.direction = unit;
      // Required on the wire, lowercase only. Since engine 0.2.139/0.2.140 it
      // decides force vs moment in either list, so it must match the array.
      record.load_type = kind === "nodal_force" ? "force" : "moment";
      break;
    }
    case "distributed": {
      const setId = coerceNumber(args.member_set_id) || undefined;
      const member = coerceNumber(args.member);
      if ((member === undefined) === (setId === undefined))
        return fail(
          'kind "distributed" requires `member`, or `member_set_id` for the same load on every member of that set.',
        );
      const members = memberIdsOf(model);
      if (setId === undefined) {
        if (members.size && !members.has(member!))
          return fail(`member ${member} does not exist in this model.`);
        each = [member!];
      } else {
        const sets = members.size
          ? getMemberSets(model as unknown as FERS)
          : [];
        each = [
          ...new Set(sets.find(({ id }) => id === setId)?.member_ids),
        ].filter((id) => members.has(id));
        if (each.length === 0)
          return fail(`No member set ${setId} with members in this model.`);
      }
      const cable = each.find((id) => isCable(model, id));
      if (cable !== undefined) {
        return fail(
          `member ${cable} is a Cable, and the solve rejects a distributed load on one. ${CABLE_SPAN_LOAD}.`,
        );
      }
      const startFrac = coerceNumber(args.start_frac) ?? 0;
      const endFrac = coerceNumber(args.end_frac) ?? 1;
      if (!(startFrac >= 0 && endFrac <= 1 && startFrac < endFrac)) {
        return fail(
          `start_frac (${startFrac}) must be >= 0, less than end_frac (${endFrac}), and end_frac <= 1.`,
        );
      }
      // All three are required with no serde default; omitting one is a hard
      // InvalidJson. A uniform load simply repeats the magnitude.
      const endMagnitude = coerceNumber(args.end_magnitude) ?? magnitude;
      if (
        setId !== undefined &&
        (startFrac !== 0 || endFrac !== 1 || endMagnitude !== magnitude)
      )
        return fail(
          "On a member set a distributed load is the same over the whole length: start_frac, end_frac and end_magnitude count per member, so give those with `member`, one call each.",
        );
      record.member = each[0];
      record.direction = unit;
      record.start_frac = startFrac;
      record.end_frac = endFrac;
      record.end_magnitude = endMagnitude;
      if (setId !== undefined)
        told = {
          note: `The same load on each of the ${each.length} member(s) of set ${setId}: ${idRanges(each, 20)}.`,
        };
      break;
    }
    case "member_point_force":
    case "member_point_moment": {
      const member = coerceNumber(args.member);
      if (member === undefined)
        return fail(`kind "${kind}" requires \`member\`.`);
      const members = memberIdsOf(model);
      if (members.size && !members.has(member)) {
        return fail(`member ${member} does not exist in this model.`);
      }
      const rawPos = coerceNumber(args.position);
      if (rawPos === undefined) {
        return fail(
          `kind "${kind}" requires \`position\` (0 = start node, 1 = end node).`,
        );
      }
      // The engine does NOT range-check this; 1.3 silently dumps the load on the
      // far support.
      const position = Math.min(Math.max(rawPos, 0), 1);
      // At an end it is a load on that node, which a cable carries.
      if (isCable(model, member) && position > 0 && position < 1) {
        return fail(
          `member ${member} is a Cable, and the solve rejects a point load or moment inside its span (position ${position}). ${CABLE_SPAN_LOAD}.`,
        );
      }
      record.member = member;
      record.position = position;
      record.direction = unit;
      const axes =
        args.axes == null ? "global" : String(args.axes).toLowerCase();
      if (axes !== "global" && axes !== "local") {
        return fail(
          `axes must be "global" or "local" (got "${String(args.axes)}").`,
        );
      }
      record.axes = axes; // never null — the engine rejects an explicit null here
      break;
    }
    case "surface": {
      const poly = parseJsonArg(args.polygon, "polygon");
      if (!poly.ok) return fail(poly.error);
      if (!Array.isArray(poly.value) || poly.value.length < 3) {
        return fail(
          'kind "surface" requires `polygon`: at least 3 vertices, planar and convex, e.g. [[0,0,0],[6,0,0],[6,0,4],[0,0,4]].',
        );
      }
      record.direction = unit;
      // The field is `polygon` (SurfaceLoad requires id/polygon/magnitude/
      // direction) and its vertices are the one place FERS wants OBJECTS rather
      // than [x,y,z] arrays.
      record.polygon = poly.value.map((v: unknown) =>
        Array.isArray(v)
          ? { X: Number(v[0]) || 0, Y: Number(v[1]) || 0, Z: Number(v[2]) || 0 }
          : v,
      );
      const dd = [
        coerceNumber(args.distribution_dx),
        coerceNumber(args.distribution_dy),
        coerceNumber(args.distribution_dz),
      ];
      if (dd.some((c) => c !== undefined)) {
        record.distribution_direction = dd.map((c) => c ?? 0);
      }
      if (args.continuous === true) record.continuous = true;
      if (!model.model) break;
      const carriers = whoCarriesIt(model as unknown as FERS, record);
      if (!carriers.ok) return fail(carriers.error);
      Object.assign(record, carriers.load);
      told = carriers.told;
      break;
    }
    case "plate_pressure": {
      const surfaceId = coerceNumber(args.surface_id);
      const elementId = coerceNumber(args.plate_element_id);
      if (surfaceId === undefined && elementId === undefined) {
        return fail(
          'kind "plate_pressure" requires `surface_id` (preferred) or `plate_element_id`. Element ids are generated by the mesher and change whenever the mesh changes.',
        );
      }
      record.direction = unit;
      // PlatePressureTarget is INTERNALLY tagged — the usual external tagging
      // fails with "missing field kind".
      record.target =
        surfaceId !== undefined
          ? { kind: "Surface", surface_id: surfaceId }
          : { kind: "Element", plate_element_id: elementId };
      // `projected` rejects an explicit null, so only write a real boolean.
      const projected =
        args.projected == null
          ? undefined
          : args.projected === "false"
            ? false
            : Boolean(args.projected);
      if (projected !== undefined) record.projected = projected;
      break;
    }
  }

  const arrayKey = LOAD_ARRAY[kind];
  const arr = listOf(lc, arrayKey);
  record.id = nextId(arr);
  const followKind = kindFollower(analysis, lc);
  arr.push(record);
  each
    .slice(1)
    .forEach((member, i) =>
      arr.push({ ...record, id: Number(record.id) + 1 + i, member }),
    );
  const note = [told.note, followKind()].filter(Boolean).join(" ");

  return {
    ok: true,
    model,
    info: {
      load_id: record.id,
      ...(each.length > 1 && {
        load_ids: `${record.id}–${Number(record.id) + each.length - 1}`,
      }),
      added_to: `analysis.load_cases[id=${lc.id}].${arrayKey}`,
      ...told,
      ...(note && { note }),
      ...(kind === "plate_pressure"
        ? {
            units_note:
              "plate_pressure magnitude is force per area in the model's own units, like every other load (N and m give N/m², kN and m give kN/m²).",
          }
        : {}),
    },
  };
}

/**
 * A surface load on the members that carry it, and who they are. Without a direction
 * the solver takes the one with the most members in it, often the rafters: it goes to
 * the ones closest together, as in the Studio.
 */
function whoCarriesIt(
  data: FERS,
  record: Doc,
): { ok: true; load: Doc; told: Doc } | { ok: false; error: string } {
  const given = record as unknown as SurfaceLoad;
  const load = onCorners(data, given, given.polygon);
  const { trouble, area, offPlates, bearing } = carriedBy(data, load);
  if (trouble === "nobody")
    return {
      ok: true,
      load: load as unknown as Doc,
      told: {
        carried_by: "nobody",
        note: `Nothing carries this load yet: ${REFUSED.nobody}. The solver refuses the model until one does.`,
      },
    };
  if (trouble)
    return {
      ok: false,
      error: `The solver refuses this polygon: ${REFUSED[trouble]}.`,
    };

  const lost = offPlates ?? bearing?.lost ?? 0;
  const { own, ways } = waysOf(data, load);
  const others = ways.filter((way) => way !== own);
  const isMoved =
    given.distribution_direction &&
    load.distribution_direction !== given.distribution_direction;
  const notes = [
    isMoved && "No members run along the distribution direction given.",
    !given.distribution_direction &&
      own &&
      others[0] &&
      runsBothWays(ways) &&
      `Members run both ways here, and the closest together carry it. To put it on the ${carriersText(data, others[0])}, add it to the model from before this call with distribution_dx/dy/dz ${directionText(others[0])}.`,
    lost > 1e-3 &&
      `${Number((100 * lost).toPrecision(2))} % of it lies past every member or plate and is lost.`,
  ].filter(Boolean);
  return {
    ok: true,
    load: load as unknown as Doc,
    told: {
      carried_by: own ? carriersText(data, own) : "the plate",
      area: Number(area.toPrecision(6)),
      total_load: Number((given.magnitude * area * (1 - lost)).toPrecision(6)),
      ...(notes.length && { note: notes.join(" ") }),
    },
  };
}

/** What a temperature is put on, by the argument that names it. */
const TEMPERATURE_TARGETS = [
  ["member", (member_id) => ({ kind: "Member", member_id })],
  ["member_set_id", (member_set_id) => ({ kind: "MemberSet", member_set_id })],
  ["surface_id", (surface_id) => ({ kind: "Surface", surface_id })],
  [
    "plate_element_id",
    (plate_element_id) => ({ kind: "Element", plate_element_id }),
  ],
  ["solid_body_id", (solid_body_id) => ({ kind: "SolidBody", solid_body_id })],
] as const satisfies [keyof AddLoadArgs, (id: number) => TemperatureTarget][];

function addTemperature(
  model: Doc,
  lc: Doc,
  args: AddLoadArgs,
): MutationResult {
  const number = (key: keyof AddLoadArgs) => coerceNumber(args[key]);
  const change = number("magnitude") ?? 0;
  const delta_t_y = number("delta_t_y") ?? 0;
  const delta_t_z = number("delta_t_z") ?? 0;
  const differs = delta_t_y !== 0 || delta_t_z !== 0;
  const formula =
    args.delta_t_formula == null ? "" : String(args.delta_t_formula).trim();
  if (!change && !differs && !formula)
    return fail(
      'kind "temperature" requires `magnitude`: how much warmer, below zero how much cooler. Or delta_t_y / delta_t_z, where one face is warmer than the other.',
    );

  // Left unsaid, these would heat a whole member, or the whole model.
  const astray = [
    number("node") !== undefined && "node",
    args.polygon != null && args.polygon !== "" && "polygon",
    !!number("position") && "position",
    !!number("start_frac") && "start_frac",
    (number("end_frac") ?? 1) !== 1 && "end_frac",
    (number("end_magnitude") ?? change) !== change && "end_magnitude",
    (number("direction_x") || number("direction_y") || number("direction_z")) &&
      "direction_x/y/z",
  ].filter(Boolean);
  if (astray.length)
    return fail(
      `A temperature takes no ${astray.join(", ")}: it heats a whole member, member_set_id or surface_id, or without one the whole model. Where one face is warmer than the other, use delta_t_y and delta_t_z.`,
    );
  const data = model as unknown as FERS;
  // No tool numbers a body 0: it is what a client fills in.
  const isFiller = (key: string) =>
    key === "solid_body_id" &&
    number(key) === 0 &&
    !(model.model?.solid_bodies as { id: number }[] | undefined)?.some(
      ({ id }) => id === 0,
    );
  const named = TEMPERATURE_TARGETS.filter(
    ([key]) => number(key) !== undefined && !isFiller(key),
  );
  if (named.length > 1)
    return fail(
      `Give one of ${named.map(([key]) => key).join(", ")}: a temperature load heats one thing. Loads on the same member add up.`,
    );

  const target: TemperatureTarget = named.length
    ? named[0][1](number(named[0][0])!)
    : { kind: "Model" };
  const members = model.model ? heatedMembers(data, target) : [];
  const plates = model.model ? heatedPlates(data, target) : [];
  const solids = model.model ? heatedSolids(data, target) : [];
  // The mesher numbers a surface's elements, so this one may be on any of them.
  const meshed =
    target.kind === "Element" && !plates.length ? getPlateSurfaces(data) : [];
  const stretch = members.filter((m) => m.member_type !== "Rigid");
  if (!stretch.length && !plates.length && !meshed.length && !solids.length)
    return fail(
      `Nothing to heat in ${targetName(target)}: it is not in this model, or holds only Rigid links, which have no material.`,
    );
  if (differs && solids.length)
    return fail(
      `${SOLID_GRADIENT}, in ${data.settings?.unit_settings?.lengthUnit ?? "m"}.`,
    );
  if (formula && !solids.length)
    return fail(
      "delta_t_formula is for a solid body. On a member or a plate one face is warmer than the other by delta_t_y and delta_t_z.",
    );
  if (
    differs &&
    members.every((m) => m.member_type !== "Normal") &&
    [...plates, ...meshed].every((p) => p.behavior === "Membrane")
  )
    return fail(
      `${targetName(target)} does not bend (${members[0]?.member_type ?? "Membrane"}), so a difference between its faces does nothing: leave out delta_t_y and delta_t_z.`,
    );

  const before = new Set(temperatureProblems(data).map((p) => p.message));
  const analysis = model.analysis as Doc;
  const followKind = kindFollower(analysis, lc);
  const loads = listOf(lc, LOAD_ARRAY.temperature);
  const load: TemperatureLoad = {
    id: nextId(loads),
    target,
    ...(change ? { delta_t: change } : {}),
    ...(delta_t_y ? { delta_t_y } : {}),
    ...(delta_t_z ? { delta_t_z } : {}),
    ...(formula ? { delta_t_formula: formula } : {}),
  };
  loads.push(load);

  const onSurfaces = meshed.map(({ id }) => ({
    ...load,
    target: { kind: "Surface" as const, surface_id: id },
  }));
  const filledIn: string[] = [];
  for (const m of [
    ...materialsWithoutExpansion(data),
    ...materialsReached(data, onSurfaces),
  ]) {
    if (m.thermal_expansion != null) continue;
    const usual = usualExpansion(m, data);
    if (usual === null) continue;
    m.thermal_expansion = usual;
    filledIn.push(m.name);
  }
  const problem = temperatureProblems(data).find((p) => !before.has(p.message));
  if (problem) {
    const how = problem.path.startsWith("model.")
      ? ' To do so: create_section with apply_to, its material as {"preset":…,"thermal_expansion":…} and, for a section of your own, h_mm and b_mm; or change the model\'s JSON.'
      : "";
    return fail(`${problem.message}.${how}`);
  }

  const degree = degreeOf(data);
  const warmer = (by: number) =>
    `${Math.abs(by)} ${degree} ${by < 0 ? "cooler" : "warmer"}`;
  const count = (n: number, what: string) =>
    n ? [`${n} ${n > 1 ? `${what.replace(/y$/, "ie")}s` : what}`] : [];
  const what =
    targetName(target) +
    (target.kind === "Model" || target.kind === "MemberSet"
      ? ` (${[...count(stretch.length, "member"), ...count(plates.length, "plate"), ...count(solids.length, "solid body")].join(", ")})`
      : "");
  const isApart = en1990KindOf({ ...lc, action: undefined }) === "T";
  const again = followKind();
  const out = takeTemperaturesOut(analysis);
  const note = [
    out.length
      ? temperatureLeftOutNote(analysis, out)
      : again ||
        (!isApart &&
          `It comes with the other loads of load case ${lc.id} "${lc.name}" in every combination, also where it relieves. A case of its own (add_load_case "T - Heating") keeps them apart.`),
    filledIn.length &&
      `${filledIn.join(", ")} had no thermal_expansion: the usual value is filled in.`,
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    model,
    info: {
      load_id: load.id,
      added_to: `analysis.load_cases[id=${lc.id}].${LOAD_ARRAY.temperature}`,
      applied: [
        change && `${what} ${warmer(change)}`,
        formula &&
          `${what} ${change ? "and then" : "warmer by"} ${formula} ${degree}, with X, Y and Z in ${data.settings?.unit_settings?.lengthUnit ?? "m"}`,
        delta_t_y &&
          `${what}: the local +y face ${warmer(delta_t_y)} than the -y face`,
        delta_t_z &&
          `${what}: the local +z face ${warmer(delta_t_z)} than the -z face`,
      ]
        .filter(Boolean)
        .join("; "),
      thermal_expansion: Object.fromEntries(
        materialsReached(data, [load, ...onSurfaces]).map((m) => [
          m.name,
          `${m.thermal_expansion} per ${degree}`,
        ]),
      ),
      ...(note ? { note } : {}),
    },
  };
}

export interface AddCombinationArgs {
  model: unknown;
  name: unknown;
  factors: unknown;
  limit_state?: unknown;
  situation?: unknown;
  check?: unknown;
}

export function addLoadCombination(args: AddCombinationArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const analysis = analysisOf(parsed.model);
  if (typeof args.name !== "string" || !args.name.trim()) {
    return fail("name is required.");
  }
  const f = parseJsonArg(args.factors, "factors");
  if (!f.ok) return fail(f.error);

  const caseIds = new Set(
    (analysis.load_cases ?? [])
      .map((c: Doc) => c?.id)
      .filter((x: unknown) => typeof x === "number"),
  );
  let factors: Array<{ load_case_id: number; factor: number }> = [];
  if (Array.isArray(f.value)) {
    factors = f.value.map((x: Doc) => ({
      load_case_id: Math.round(Number(x?.load_case_id)),
      factor: Number(x?.factor),
    }));
  } else if (f.value && typeof f.value === "object") {
    factors = Object.entries(f.value as Record<string, unknown>).map(
      ([k, v]) => ({
        load_case_id: Math.round(Number(k)),
        factor: Number(v),
      }),
    );
  } else {
    return fail(
      'factors is required: either {"1": 1.35, "2": 1.5} or [{"load_case_id":1,"factor":1.35}].',
    );
  }
  if (!factors.length) {
    return fail(
      "factors is empty. The engine accepts this and silently produces an all-zero combination, so it is rejected here.",
    );
  }
  for (const x of factors) {
    if (!Number.isFinite(x.load_case_id) || !Number.isFinite(x.factor)) {
      return fail(
        "Every factor needs a numeric load_case_id and a numeric factor.",
      );
    }
    if (caseIds.size && !caseIds.has(x.load_case_id)) {
      return fail(
        `factors references load case ${x.load_case_id}, which does not exist (defined: ${[...caseIds].join(", ") || "none"}).`,
      );
    }
  }
  const seen = new Set<number>();
  for (const x of factors) {
    if (seen.has(x.load_case_id))
      return fail(
        `load case ${x.load_case_id} appears more than once in factors.`,
      );
    seen.add(x.load_case_id);
  }

  const combos = listOf(analysis, "load_combinations");
  if (combos.some((c) => c?.name === args.name)) {
    return fail(
      `A combination named "${args.name}" already exists. Results are keyed by name (duplicates get auto-suffixed "(2)"), so keep them unique.`,
    );
  }

  const limitState = args.limit_state == null ? null : String(args.limit_state);
  if (
    limitState !== null &&
    !["ULS", "SLS", "FLS", "ALS"].includes(limitState)
  ) {
    return fail(
      `limit_state must be one of ULS, SLS, FLS, ALS (case-sensitive). Got "${limitState}".`,
    );
  }

  const id = nextId(combos);
  combos.push({
    id,
    name: args.name,
    load_case_factors: factors,
    situation: args.situation == null ? null : String(args.situation),
    check: args.check == null ? "ALL" : String(args.check), // required on the wire
    limit_state: limitState,
  });

  return {
    ok: true,
    model: parsed.model,
    info: {
      load_combination_id: id,
      ...(limitState === null
        ? {
            warning:
              "limit_state is null. This is the ONLY combination field the solver reads: every limit-state-scoped unity check (all SLS deflection checks) will silently return an empty result against this combination, which reads as a pass.",
          }
        : {}),
    },
  };
}

// ─── EN 1990 combination generator ───────────────────────────────────────────

/**
 * The `actions` argument, {"1":"G"} or [{"load_case_id":1,"action":"G"}], by load case
 * id. An entry that cannot be used is refused: dropped, its case would go in by its
 * name without a word.
 */
function declaredActions<A>(
  json: unknown,
  cases: Doc[],
  symbols: Record<string, A>,
  known: string,
): { ok: true; declared: Map<number, A> } | { ok: false; error: string } {
  const a = parseJsonArg(json, "actions");
  if (!a.ok) return a;
  const given = a.value ?? [];
  const entries: unknown[] = Array.isArray(given)
    ? given
    : typeof given === "object"
      ? Object.entries(given).map(([load_case_id, action]) => ({
          load_case_id,
          action: action as unknown,
        }))
      : [given];
  const declared = new Map<number, A>();
  const unusable: string[] = [];
  for (const entry of entries) {
    const id = coerceNumber((entry as Doc)?.load_case_id);
    const symbol = String((entry as Doc)?.action)
      .replace(/[\s_]/g, "")
      .toUpperCase();
    if (
      id !== undefined &&
      cases.some((c) => c?.id === id) &&
      symbol in symbols
    )
      declared.set(id, symbols[symbol]);
    else unusable.push(JSON.stringify(entry));
  }
  if (!unusable.length) return { ok: true, declared };
  return {
    ok: false,
    error: `actions: cannot use ${unusable.join(", ")}. Give load case ids (${cases.map((c) => `${c.id} "${c.name}"`).join(", ")}), each with ${known}: {"${cases[0].id}":"…"} or [{"load_case_id":${cases[0].id},"action":"…"}].`,
  };
}

const EN_SYMBOLS = Object.fromEntries(
  (["G", "S", "W", "T", ...IMPOSED_TYPES] as ActionType[]).map((s) => [s, s]),
);

const generatorCaseOf = (
  c: Doc,
  actionType: ActionType = en1990KindOf(c),
): GeneratorLoadCase => ({
  id: c.id as number,
  name: String(c.name ?? `LC ${c.id}`),
  actionType,
});

/**
 * Beside another load a variable one can help as well: wind lifts a roof, a load on an
 * overhang takes 38 % off the span behind it. One set of every case hides that.
 */
const canRelieve = (cases: Doc[]): boolean =>
  cases.length > 1 && cases.some((c) => en1990KindOf(c) !== "G");

/** The combinations of a model whose caller names none. */
export const automaticCombinations = (cases: Doc[]): Doc[] =>
  canRelieve(cases)
    ? generateEc0Combinations(cases.map((c) => generatorCaseOf(c)))
    : defaultCombinations(cases.map((c) => c.id as number));

/** None where the automatic combinations are the two of every case. */
export const automaticSetNotes = (
  cases: Doc[],
  combinations: Doc[],
): string[] =>
  canRelieve(cases)
    ? [
        `The automatic combinations are the EN 1990 set (${combinations.length}), by what the names say: ${cases.map((c) => `${c.id} "${c.name}" ${en1990KindOf(c)}`).join(", ")}. Where a case is taken for the wrong load, or for the Dutch annex or ASCE 7-22, call generate_load_combinations_ec0 with replace_existing.`,
        ...caseNotes(
          cases.map((c) => generatorCaseOf(c)),
          "recommended",
        ),
        longListNote(combinations.length),
      ].filter(Boolean)
    : [];

const LONG_LIST = 300;
export const longListNote = (count: number): string =>
  count > LONG_LIST
    ? `All ${count} combinations are solved and checked: on a large model that takes long and gives a large result.`
    : "";

/** Without spaces and signs, and apart from it the consequence class it names, in words or as CC3. */
export function codeAndClass(given: unknown): { code: string; cc?: string } {
  const code = String(given)
    .replace(/[\s/+:_.,()-]/g, "")
    .toUpperCase();
  const found =
    /(?:CC|(?:CONSEQUENCE|GEVOLG)?(?:CLASS|KLASSE))(\d*)[AB]?$/.exec(code);
  return found ? { code: code.slice(0, found.index), cc: found[1] } : { code };
}

/** What to say of a class where a code cannot have it, or that does not exist. */
export function classMisfit(isDutch: boolean, cc?: string): string | null {
  if (cc === undefined) return null;
  if (!/^[123]$/.test(cc))
    return "The consequence classes are CC1, CC2 and CC3.";
  return isDutch
    ? null
    : `A consequence class goes with the Dutch annex only: 'NEN-EN 1990 CC${cc}'. The recommended values are here without one.`;
}

export interface GenerateEc0Args {
  model: unknown;
  /** Default the recommended values. */
  annex?: Ec0Annex;
  actions?: unknown;
  include_uls?: unknown;
  include_sls?: unknown;
  include_favorable?: unknown;
  replace_existing?: unknown;
}

/**
 * Build the whole EN 1990 combination set in one call.
 *
 * Reuses `generateEc0Combinations` — the same generator the web app's dialog
 * uses — so the agent surface and the UI can never disagree about what 6.10
 * means. It already stamps `limit_state`, which is the field deciding whether
 * limit-state-scoped checks evaluate at all.
 */
export function generateLoadCombinationsEc0(
  args: GenerateEc0Args,
): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const analysis = analysisOf(parsed.model);
  const cases = listOf(analysis, "load_cases");
  if (!cases.length) {
    return fail(
      "This model has no load cases — add some with add_load_case first.",
    );
  }

  const given = declaredActions(
    args.actions,
    cases,
    EN_SYMBOLS,
    "G, S, W, T, Q or by imposed category QA to QH",
  );
  if (!given.ok) return given;
  const { declared } = given;

  // What is not declared is as saved, or by its name, as the web dialog opens it.
  const generatorCases = cases.map((c) =>
    generatorCaseOf(c, declared.get(c.id as number)),
  );
  const annex = args.annex ?? "recommended";

  const truthy = (v: unknown, dflt: boolean) =>
    v == null ? dflt : v === "false" ? false : Boolean(v);
  const automatic = areAutomatic(analysis);
  const replace = truthy(args.replace_existing, automatic);
  const existing = listOf(analysis, "load_combinations");

  const generated = generateEc0Combinations(generatorCases, {
    annex,
    includeUls: truthy(args.include_uls, true),
    includeSls: truthy(args.include_sls, true),
    includeFavorable: truthy(args.include_favorable, true),
    startId: replace ? 1 : nextId(existing),
    takenNames: replace ? [] : existing.map((c) => String(c.name)),
  });

  const moved = replace ? replaceCombinations(analysis, generated) : "";
  if (!replace) analysis.load_combinations = [...existing, ...generated];
  const kindOf = (id: unknown): ActionType =>
    generatorCases.find((c) => c.id === id)?.actionType ?? "Q";
  const list = (which: Doc[]): string =>
    which.map((c) => `${c.id} "${c.name}"`).join(", ");
  const nameOf = (c: Doc): string => String(c.name ?? "");
  const assumed = cases.filter((c) => !declared.has(c.id as number));
  const unknown = assumed.filter((c) => isKindUnknown(c));
  const renamed = assumed.filter(
    (c) =>
      c.action &&
      guessAsceAction(nameOf(c)) &&
      en1990KindOf({ name: nameOf(c) })[0] !== kindOf(c.id)[0],
  );
  const seismic = cases.filter(
    (c) => (c.action ?? guessAsceAction(nameOf(c))) === "Seismic",
  );
  const warnings = [
    unknown.length &&
      `Taken as imposed (Q), since the name does not tell: load case ${list(unknown)}. Give it in actions if it is another.`,
    renamed.length &&
      `Taken as saved, not as named: load case ${renamed.map((c) => `${c.id} "${c.name}" (${kindOf(c.id)})`).join(", ")}. Give it in actions if the name is right.`,
    seismic.length &&
      `Load case ${list(seismic)} is an earthquake load: the seismic situation of EN 1990 (6.12) is not made here, and it went in as ${kindOf(seismic[0].id)}.`,
  ].filter(Boolean);
  const note = [
    automatic && replace && "These replace the automatic combinations.",
    moved,
    ...caseNotes(generatorCases, annex),
    longListNote(generated.length),
  ]
    .filter(Boolean)
    .join(" ");
  // The timber check's k_mod and creep read these; a value given stays.
  const saidOf = (c: Doc) => {
    const action = actionAfterEn1990(c, kindOf(c.id));
    return action === undefined ? EN_TO_ACTION[kindOf(c.id)] : action;
  };
  analysis.load_cases = withTimberDefaults(
    cases.map((c) =>
      declared.has(c.id as number) ? { ...c, action: saidOf(c) } : c,
    ) as { id: number }[],
    kindOf,
    (id) => en1990KindOf(cases.find((c) => c.id === id)!),
  );

  return {
    ok: true,
    model: parsed.model,
    info: {
      generated: generated.length,
      factors: factorsNote(annex),
      classified: generatorCases.map((c) => {
        const lc = listOf(analysis, "load_cases").find((x) => x?.id === c.id);
        return {
          load_case_id: c.id,
          name: c.name,
          action: c.actionType,
          source: declared.has(c.id) ? "declared" : sourceOf(lc),
          // For the EN 1995 timber check: from the action, unless the model set them.
          load_duration: lc?.load_duration ?? null,
          psi_2: lc?.psi_2 ?? null,
        };
      }),
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
      ...(note ? { note } : {}),
      combinations: combinationRows(generated),
    },
  };
}

const ROWS_SHOWN = 40;
/** Combinations for an answer: of a long list the first, and the ids of the others. */
export function combinationRows(combinations: Doc[]) {
  const row = ({ id, name, limit_state }: Doc) => ({ id, name, limit_state });
  const more = combinations.slice(ROWS_SHOWN);
  return [
    ...combinations.slice(0, ROWS_SHOWN).map(row),
    ...[...new Set(more.map((c) => c.limit_state))].map((limit_state) => {
      const ids = more
        .filter((c) => c.limit_state === limit_state)
        .map((c) => c.id as number);
      return { ids: idRanges(ids), more: ids.length, limit_state };
    }),
  ];
}

const sourceOf = (loadCase: Doc | undefined): string =>
  loadCase?.action
    ? "saved on the case"
    : loadCase &&
        en1990KindOf(loadCase) !== en1990KindOf({ name: String(loadCase.name) })
      ? "its loads: only temperatures"
      : "guessed from the name";

/** By their saved action, their name or what they hold. */
const temperatureCasesOf = (cases: Doc[]): { id: number; name: string }[] =>
  cases
    .filter((c) => en1990KindOf(c) === "T")
    .map((c) => ({ id: c.id as number, name: String(c.name) }));

const quoted = (cases: { id: number; name: string }[]): string =>
  cases.map((c) => `${c.id} "${c.name}"`).join(", ");

/** One case at a time is right for wind +X and -X, not for the wind on roof and walls. */
export const oneCaseNote = (
  load: "wind" | "snow",
  cases: { id: number; name: string }[],
): string =>
  cases.length > 1
    ? `Each combination holds one ${load} case of ${quoted(cases)}. ${load === "wind" ? "Wind" : "Snow"} loads that act at the same time belong in one load case.`
    : "";

const temperatureNote = (
  heat: { id: number; name: string }[],
  annex: Ec0Annex,
): string =>
  !heat.length
    ? ""
    : EC0_FACTORS[annex].psi0.T > 0
      ? `Each set is there without a temperature, and again with ${heat.length > 1 ? "one of " : ""}${quoted(heat)}: heat relieves one member where it loads the next.`
      : `Temperature case ${quoted(heat)} leads sets of its own and stands beside no other load: psi_0 is 0 in this annex.`;

const TOO_MANY =
  "every pattern of them would make too many combinations, so put loads that always act together in one load case";

/** How the EN 1990 set takes several cases of one action. */
function caseNotes(cases: GeneratorLoadCase[], annex: Ec0Annex): string[] {
  const of = (kind: ActionType) => cases.filter((c) => c.actionType === kind);
  const { patterns, cases: few } = imposedPatterns(cases, annex);
  const HOW = {
    every: "in every pattern, each at full value",
    alone: `each alone and all together, at full value; ${TOO_MANY}`,
    together: `each alone and all together, at full value, but beside another leading load only all together or none; ${TOO_MANY}`,
  };
  return [
    ...IMPOSED_TYPES.map((kind) =>
      of(kind).length > 1
        ? `Imposed cases ${quoted(of(kind))} are one action on several places (EN 1991-1-1 §6.2.1): ${HOW[of(kind).some((c) => few.includes(c)) ? patterns : "every"]}. Where their use differs, give each its category in actions (QA to QH).`
        : "",
    ),
    oneCaseNote("snow", of("S")),
    oneCaseNote("wind", of("W")),
    temperatureNote(of("T"), annex),
  ].filter(Boolean);
}

/** The factors behind the names, which an answer lists without them. */
export function factorsNote(annex: Ec0Annex): string {
  const f = EC0_FACTORS[annex];
  const favorable = `G favorable ${f.gammaGFavorable}`;
  return f.gammaGa
    ? `NEN-EN 1990/NB:2019, ${annex.slice(3)}: 6.10a ${f.gammaGa} G + ${f.gammaQ} psi_0 Q, 6.10b ${f.gammaG} G + ${f.gammaQ} Q, ${favorable}; psi_0 of snow, wind and temperature 0`
    : `EN 1990 recommended values: 6.10 ${f.gammaG} G + ${f.gammaQ} Q, ${favorable}; psi_0 imposed A-D ${f.psi0.Q}, snow ${f.psi0.S} (0.7 above 1000 m and in Finland, Iceland, Norway and Sweden: not made here), wind ${f.psi0.W}, temperature ${f.psi0.T}`;
}

// ─── ASCE 7-22 combination generator ─────────────────────────────────────────

export interface GenerateAsce7Args {
  model: unknown;
  actions?: unknown;
  strength?: unknown;
  allowable?: unknown;
  live_half?: unknown;
  sds?: unknown;
  rho?: unknown;
  replace_existing?: unknown;
}

const ASCE_SYMBOLS: Record<string, AsceAction | null> = {
  D: "Dead",
  DEAD: "Dead",
  L: "Live",
  LIVE: "Live",
  LR: "RoofLive",
  ROOFLIVE: "RoofLive",
  S: "Snow",
  SNOW: "Snow",
  R: "Rain",
  RAIN: "Rain",
  W: "Wind",
  WIND: "Wind",
  E: "Seismic",
  SEISMIC: "Seismic",
  T: "Temperature",
  TEMPERATURE: "Temperature",
  NONE: null,
};

/**
 * Build the ASCE 7-22 §2.3 (LRFD) and §2.4 (ASD) combination set in one call,
 * with the generator the web app's dialog uses. The ASD combinations carry
 * design_basis AllowableStress, which only an AISC 360 check in ASD reads.
 * Each case's action is saved on it. A case whose name does not state an action
 * is asked for; "none" leaves one out.
 */
export function generateLoadCombinationsAsce7(
  args: GenerateAsce7Args,
): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const analysis = analysisOf(parsed.model);
  const cases = listOf(analysis, "load_cases");
  if (!cases.length) {
    return fail(
      "This model has no load cases — add some with add_load_case first.",
    );
  }
  const given = declaredActions(
    args.actions,
    cases,
    ASCE_SYMBOLS,
    "D, L, Lr, S, R, W, E or T (or Dead, Live, RoofLive, Snow, Rain, Wind, Seismic, Temperature), or none to leave the case out",
  );
  if (!given.ok) return given;
  const { declared } = given;
  const classified = cases.map((c) => {
    const id = c.id as number;
    const said = declared.get(id);
    return {
      id,
      name: String(c.name ?? `LC ${id}`),
      action: said === undefined ? asceActionOf(c) : said,
      source: said === undefined ? sourceOf(c) : "declared",
    };
  });
  const open = classified.filter((c) => !c.action && c.source !== "declared");
  if (open.length) {
    const why = (id: number): string => {
      const saved = cases.find((c) => c.id === id)?.action as unknown;
      if (saved === undefined) return "";
      return saved === null
        ? " (left out before)"
        : ` (saved as ${String(saved)})`;
    };
    return fail(
      `Load case ${open.map((c) => `${c.id} "${c.name}"${why(c.id)}`).join(", ")}: say which ASCE 7 action each is. Its name does not tell, or says something else than what was saved; ask the user where you do not know. In actions, as {"${open[0].id}":"…"}: D, L, Lr, S, R, W, E or T, or none to leave it out of every combination.`,
    );
  }
  if (!classified.some((c) => c.action === "Dead")) {
    return fail("No load case is Dead (D): give one the action D in actions.");
  }
  const truthy = (v: unknown, dflt: boolean) =>
    v == null ? dflt : v === "false" ? false : Boolean(v);
  const sds = coerceNumber(args.sds) ?? 0;
  const rho = coerceNumber(args.rho) ?? 1;
  if (sds < 0 || rho <= 0)
    return fail("sds must be zero or more and rho greater than zero.");
  const automatic = areAutomatic(analysis);
  const replace = truthy(args.replace_existing, false);
  const existing = listOf(analysis, "load_combinations");
  const generated = generateAsce7Combinations(
    classified.map((c) => ({ id: c.id, action: c.action })),
    {
      strength: truthy(args.strength, true),
      allowable: truthy(args.allowable, true),
      liveHalf: truthy(args.live_half, false),
      sds,
      rho,
      startId: replace ? 1 : nextId(existing),
      takenNames: replace ? [] : existing.map((c) => String(c.name)),
    },
  );
  const moved = replace ? replaceCombinations(analysis, generated) : "";
  if (!replace) analysis.load_combinations = [...existing, ...generated];
  analysis.load_cases = cases.map((c) => ({
    ...c,
    action: classified.find((x) => x.id === c.id)?.action ?? null,
  }));
  const warnings: string[] = [];
  const leftOut = classified.filter((c) => !c.action);
  if (leftOut.length)
    warnings.push(
      `In no combination: load case ${leftOut.map((c) => `${c.id} "${c.name}"`).join(", ")}.`,
    );
  const heat = classified.filter((c) => c.action === "Temperature");
  if (heat.length)
    warnings.push(
      `Temperature case ${heat.map((c) => `${c.id} "${c.name}"`).join(", ")} is in no combination: ASCE 7 leaves its factor to the engineer, at least 1.0 in strength design (§2.3.4) and 0.75 beside other variable loads in allowable stress design (§2.4.4). Add those with add_load_combination, one temperature in each.`,
    );
  if (automatic && !replace)
    warnings.push(
      "The automatic combinations, which are not of ASCE 7, are still in the model beside these: replace_existing takes them out.",
    );
  if (args.sds == null && classified.some((c) => c.action === "Seismic"))
    warnings.push("sds was not given: E_v = 0.2·S_DS·D is 0 in every row.");
  return {
    ok: true,
    model: parsed.model,
    info: {
      generated: generated.length,
      classified: classified.map((c) => ({
        load_case_id: c.id,
        name: c.name,
        action: c.action,
        source: c.source,
      })),
      ...(warnings.length ? { warning: warnings.join(" ") } : {}),
      combinations: generated.map((c) => ({
        id: c.id,
        name: c.name,
        limit_state: c.limit_state,
        design_basis: c.design_basis,
      })),
      note: [
        moved,
        "ASCE 7-22 factors; snow is a strength-level load (1.0S leading, 0.3S beside another load). ASD combinations have design_basis AllowableStress: only an Aisc360Steel check with design_method Asd reads them.",
        oneCaseNote(
          "wind",
          classified.filter((c) => c.action === "Wind"),
        ),
      ]
        .filter(Boolean)
        .join(" "),
    },
  };
}

// ─── Imperfections ───────────────────────────────────────────────────────────

export interface AddImperfectionArgs {
  model: unknown;
  load_combination_ids?: unknown;
  sway_ratio_denominator?: unknown;
  sway_magnitude_rad?: unknown;
  sway_axis_x?: unknown;
  sway_axis_y?: unknown;
  sway_axis_z?: unknown;
  height_direction_x?: unknown;
  height_direction_y?: unknown;
  height_direction_z?: unknown;
  translation_memberset_ids?: unknown;
  translation_magnitude?: unknown;
  translation_axis_x?: unknown;
  translation_axis_y?: unknown;
  translation_axis_z?: unknown;
}

export function addImperfectionCase(args: AddImperfectionArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const analysis = analysisOf(parsed.model);

  const ids = parseJsonArg(args.load_combination_ids, "load_combination_ids");
  if (!ids.ok) return fail(ids.error);
  const ultimate = listOf(analysis, "load_combinations")
    .filter((c) => c.limit_state === "ULS")
    .map((c) => c.id as number);
  const comboIds = Array.isArray(ids.value)
    ? ids.value
        .map((x) => Math.round(Number(x)))
        .filter((n) => Number.isFinite(n))
    : ultimate;
  if (!comboIds.length) {
    return fail(
      "No combination for this imperfection: an imperfection acts only on the combinations it names. Give load_combination_ids, or make ULS combinations first.",
    );
  }
  // An unknown combination id is DELIBERATELY silent in the engine (production
  // models get trimmed to a subset of combinations), so a typo would apply no
  // imperfection at all and never say so. Catch it here.
  const defined = new Set(
    (analysis.load_combinations ?? [])
      .map((c: Doc) => c?.id)
      .filter((x: unknown) => typeof x === "number"),
  );
  const missing = comboIds.filter((id) => !defined.has(id));
  if (missing.length) {
    return fail(
      `load_combination_ids ${missing.join(", ")} do not exist (defined: ${
        [...defined].join(", ") || "none"
      }). The engine ignores unknown ids SILENTLY, so this would have applied no imperfection at all.`,
    );
  }

  const sway: Doc[] = [];
  const ratio = coerceNumber(args.sway_ratio_denominator);
  const explicit = coerceNumber(args.sway_magnitude_rad);
  if (ratio !== undefined || explicit !== undefined) {
    if (ratio !== undefined && !(ratio > 0)) {
      return fail(
        "sway_ratio_denominator must be > 0 (e.g. 200 for a 1/200 lean).",
      );
    }
    // SwayImperfection.magnitude is in RADIANS: a 1/200 lean is 0.005.
    const magnitude = explicit !== undefined ? explicit : 1 / (ratio as number);
    const axis = [
      coerceNumber(args.sway_axis_x) ?? 0,
      coerceNumber(args.sway_axis_y) ?? 0,
      coerceNumber(args.sway_axis_z) ?? 1,
    ];
    if (Math.hypot(...axis) === 0) {
      return fail("sway axis cannot be the zero vector.");
    }
    const height = [
      coerceNumber(args.height_direction_x) ?? 0,
      coerceNumber(args.height_direction_y) ?? 1,
      coerceNumber(args.height_direction_z) ?? 0,
    ];
    sway.push({ magnitude, axis, height_direction: height });
  }

  const translations: Doc[] = [];
  const tIds = parseJsonArg(
    args.translation_memberset_ids,
    "translation_memberset_ids",
  );
  if (!tIds.ok) return fail(tIds.error);
  const tMagnitude = coerceNumber(args.translation_magnitude);
  if (Array.isArray(tIds.value) && tIds.value.length) {
    if (tMagnitude === undefined) {
      return fail(
        "translation_magnitude is required when translation_memberset_ids is given.",
      );
    }
    const setIds = new Set(
      (parsed.model.model?.member_sets ?? [])
        .map((s: Doc) => s?.id)
        .filter((x: unknown) => typeof x === "number"),
    );
    const badSets = tIds.value
      .map((x) => Math.round(Number(x)))
      .filter((id) => !setIds.has(id));
    if (badSets.length) {
      return fail(
        `translation_memberset_ids ${badSets.join(", ")} are not member sets in this model.`,
      );
    }
    const axis = [
      coerceNumber(args.translation_axis_x) ?? 1,
      coerceNumber(args.translation_axis_y) ?? 0,
      coerceNumber(args.translation_axis_z) ?? 0,
    ];
    if (Math.hypot(...axis) === 0) {
      return fail("translation axis cannot be the zero vector.");
    }
    translations.push({
      memberset_ids: tIds.value.map((x) => Math.round(Number(x))),
      magnitude: tMagnitude,
      axis,
    });
  }

  if (!sway.length && !translations.length) {
    return fail(
      "Nothing to apply. Give a sway (sway_ratio_denominator, e.g. 200 for a 1/200 lean) and/or a translation (translation_memberset_ids + translation_magnitude).",
    );
  }

  const cases = listOf(analysis, "imperfection_cases");
  const id =
    cases.reduce(
      (m, x) =>
        typeof x?.imperfection_case_id === "number" &&
        x.imperfection_case_id > m
          ? x.imperfection_case_id
          : m,
      0,
    ) + 1;
  // All four keys are required: unlike LoadCase, these arrays have no serde
  // default, so an omitted one is a hard "missing field" error.
  cases.push({
    imperfection_case_id: id,
    load_combinations: comboIds,
    sway_imperfections: sway,
    translation_imperfections: translations,
  });

  const without = ultimate.filter((x) => !comboIds.includes(x));
  return {
    ok: true,
    model: parsed.model,
    info: {
      imperfection_case_id: id,
      applied_to_combinations:
        comboIds.length > ROWS_SHOWN ? idRanges(comboIds) : comboIds,
      sway_magnitude_rad: sway[0]?.magnitude ?? null,
      ...(without.length
        ? {
            note: `ULS combination ${idRanges(without)} is solved without it. Leave load_combination_ids out for every ULS combination.`,
          }
        : {}),
    },
  };
}
