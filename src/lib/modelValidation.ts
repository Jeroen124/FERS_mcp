// src/lib/modelValidation.ts
// ─────────────────────────────────────────────────────────────────────────────
// Deep validation of a FERS model document, for agents authoring JSON by hand.
//
// The old `validateModel` checked that five key NAMES existed. That let through
// every mistake an author actually makes — a member pointing at a node that was
// never defined, two sections sharing an id, a load on a deleted member — and,
// worst of all, said "valid: true" while doing it.
//
// Three layers, in increasing order of how much they matter here:
//   1. SHAPE — ajv against the solver's own generated OpenAPI (`FERS`), so the
//      required fields, types and enum domains can never drift from the engine.
//   2. REFERENCES — every id cross-reference, plus duplicate ids. JSON Schema
//      cannot express these at all, and they are the most common real failure.
//   3. UNKNOWN KEYS under `analysis.*` — the engine does NOT set
//      `serde(deny_unknown_fields)` on the analysis structs, so a mistyped
//      `mass_formulaton` is SILENTLY IGNORED and you get a default instead of an
//      error. That is a wrong answer with no warning, so we flag it ourselves.
// ─────────────────────────────────────────────────────────────────────────────

import Ajv2020, {
  type ErrorObject,
  type ValidateFunction,
} from "ajv/dist/2020";
import openapiRaw from "~/types/openapi.json";
import { schemaMisfits } from "~/lib/unityCheckAuthoring";
import { frameProblem } from "~/lib/releaseAxes";
import { aliasesForAllowedValues } from "~/lib/engineEnumAliases";
import { isSteelLike, plateMaterialProblem } from "~/lib/materialFamily";
import { lacksBucklingCurves } from "~/lib/section/ec3Classification";
import { steelModulusProblem } from "~/lib/steelModulus";
import { metresPerModelLength, sectionToSI } from "~/lib/section/modelUnits";
import {
  plateThickness,
  roundBar,
  sectionSize,
} from "~/lib/section/sectionSize";
import { renewed } from "~/lib/olderModels";
import { withOwnNames } from "~/lib/resultNames";
import { combinationsLeftOut, loadCasesNotCombined } from "~/lib/resultVerdict";
import { solidProblems } from "~/lib/solidProblems";
import { surfaceLoadProblems } from "~/lib/surfaceLoads";
import { temperatureProblems } from "~/lib/temperatureLoads";
import { loadsAcross } from "~/lib/loadsAcross";
import { touchProblems } from "~/lib/touchProblems";
import type { Material } from "~/types";
import type FERS from "~/types/extendedFERS";

export type Severity = "error" | "warning";

export interface ValidationProblem {
  /** Dotted path into the document, e.g. `model.members[3].section`. */
  path: string;
  message: string;
  severity: Severity;
}

export interface ValidationReport {
  valid: boolean;
  errors: ValidationProblem[];
  warnings: ValidationProblem[];
}

const ALL_SCHEMAS = (
  openapiRaw as unknown as {
    components?: { schemas?: Record<string, unknown> };
  }
).components?.schemas;

/** Cap the report so a badly-broken document cannot itself blow the context. */
const MAX_PROBLEMS = 40;

let validator: ValidateFunction | null | undefined;

/**
 * ajv compiled against the whole component-schema document, so the internal
 * `#/components/schemas/...` refs resolve as-is. `strict: false` because an
 * OpenAPI document carries annotation keywords (`example`, `discriminator`, …)
 * that ajv would otherwise reject.
 */
function getValidator(): ValidateFunction | null {
  if (validator !== undefined) return validator;
  if (!ALL_SCHEMAS) return (validator = null);
  try {
    const ajv = new Ajv2020({
      strict: false,
      allErrors: true,
      allowUnionTypes: true,
      validateFormats: false,
      // parentSchema on each error: a missing property can name its values.
      verbose: true,
    });
    validator = ajv.compile({
      $ref: "#/components/schemas/FERS",
      components: { schemas: ALL_SCHEMAS },
    });
  } catch {
    validator = null; // never let a schema problem block validation entirely
  }
  return validator;
}

/** ajv instance paths are JSON pointers (`/model/members/3/section`). */
function pointerToPath(pointer: string): string {
  if (!pointer) return "(root)";
  return pointer
    .slice(1)
    .split("/")
    .reduce(
      (acc, seg) =>
        /^\d+$/.test(seg) ? `${acc}[${seg}]` : acc ? `${acc}.${seg}` : seg,
      "",
    );
}

/**
 * The values a missing property may take, when its schema lists them: "missing
 * load_type" alone left an agent to guess "force".
 */
function allowedValuesOf(
  parentSchema: unknown,
  prop: string,
): unknown[] | null {
  if (!ALL_SCHEMAS) return null;
  const parent = parentSchema as
    | { properties?: Record<string, unknown> }
    | undefined;
  let p = parent?.properties?.[prop] as Record<string, unknown> | undefined;
  for (let hops = 0; hops < 3 && typeof p?.$ref === "string"; hops++) {
    const name = /^#\/components\/schemas\/(.+)$/.exec(p.$ref as string)?.[1];
    p = name
      ? (valueAtPointer(ALL_SCHEMAS, `/${name}`) as Record<string, unknown>)
      : undefined;
  }
  if (Array.isArray(p?.enum)) return p.enum as unknown[];
  if (p && "const" in p) return [p.const];
  return null;
}

function ajvMessage(e: ErrorObject): string {
  if (e.keyword === "enum") {
    const allowed = (e.params as { allowedValues?: unknown[] }).allowedValues;
    return `must be one of: ${(allowed ?? []).map((v) => JSON.stringify(v)).join(", ")}`;
  }
  if (e.keyword === "required") {
    const prop = (e.params as { missingProperty: string }).missingProperty;
    const allowed = allowedValuesOf(e.parentSchema, prop);
    return `missing required property "${prop}"${allowed ? ` (one of: ${allowed.map((v) => JSON.stringify(v)).join(", ")})` : ""}`;
  }
  return e.message ?? "is invalid";
}

/** Read the value an ajv error points at, so we can re-check it ourselves. */
function valueAtPointer(doc: unknown, pointer: string): unknown {
  if (!pointer) return doc;
  let cur: unknown = doc;
  for (const rawSeg of pointer.slice(1).split("/")) {
    const seg = rawSeg.replace(/~1/g, "/").replace(/~0/g, "~");
    if (cur == null || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

function setAtPointer(doc: unknown, pointer: string, value: unknown): void {
  const segs = pointer
    .slice(1)
    .split("/")
    .map((s) => s.replace(/~1/g, "/").replace(/~0/g, "~"));
  const last = segs.pop();
  const parent = valueAtPointer(
    doc,
    segs.length ? `/${segs.join("/")}` : "",
  ) as Record<string, unknown> | null;
  if (last !== undefined && parent && typeof parent === "object") {
    parent[last] = value;
  }
}

/**
 * The Rust enums carry `#[serde(alias = …)]` spellings that utoipa does NOT put
 * in the generated OpenAPI, so the schema's `enum` list is a strict subset of
 * what the engine accepts: the shipped templates long said `order: "Linear"`.
 * Rejecting those would make this validator worse than useless, but so would
 * passing what the engine refuses, so the match is exact (see
 * `engineEnumAliases.ts`).
 */
const aliasesFor = aliasesForAllowedValues(ALL_SCHEMAS);

interface OlderSpelling {
  pointer: string;
  found: string;
  schemaValue: string;
}

function olderSpelling(e: ErrorObject, doc: unknown): OlderSpelling | null {
  if (e.keyword !== "enum") return null;
  const allowed = (e.params as { allowedValues?: unknown[] }).allowedValues;
  if (!Array.isArray(allowed)) return null;
  const found = valueAtPointer(doc, e.instancePath);
  if (typeof found !== "string") return null;
  const schemaValue = aliasesFor(allowed)?.[found];
  return schemaValue ? { pointer: e.instancePath, found, schemaValue } : null;
}

// ─── Reference integrity ─────────────────────────────────────────────────────

/**
 * A node in the untrusted input document. Every read is guarded, so an index
 * signature of `unknown` would only add casts at each of the ~40 access sites
 * below without catching anything — the whole point is that we do not know what
 * is in here.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

function idsOf(list: unknown): Set<number> {
  const out = new Set<number>();
  if (Array.isArray(list)) {
    for (const item of list) {
      const id = (item as Doc)?.id;
      if (typeof id === "number") out.add(id);
    }
  }
  return out;
}

function findDuplicateIds(
  list: unknown,
  path: string,
  problems: ValidationProblem[],
) {
  if (!Array.isArray(list)) return;
  const seen = new Set<number>();
  list.forEach((item, i) => {
    const id = (item as Doc)?.id;
    if (typeof id !== "number") return;
    if (seen.has(id)) {
      problems.push({
        path: `${path}[${i}].id`,
        message: `duplicate id ${id} — ids must be unique within ${path}`,
        severity: "error",
      });
    }
    seen.add(id);
  });
}

/** Members can live in `model.members` and/or nested in `member_sets[].members`. */
function collectMembers(model: Doc): { list: Doc[]; ids: Set<number> } {
  const list: Doc[] = Array.isArray(model?.members) ? [...model.members] : [];
  if (Array.isArray(model?.member_sets)) {
    for (const set of model.member_sets) {
      if (Array.isArray(set?.members)) list.push(...set.members);
    }
  }
  return { list, ids: idsOf(list) };
}

function checkRef(
  value: unknown,
  valid: Set<number>,
  path: string,
  what: string,
  problems: ValidationProblem[],
) {
  if (value == null) return;
  if (typeof value !== "number") return; // shape errors are ajv's job
  if (!valid.has(value)) {
    const known = [...valid].slice(0, 10).join(", ");
    problems.push({
      path,
      message: `references ${what} ${value}, which does not exist${known ? ` (defined ${what} ids: ${known}${valid.size > 10 ? ", …" : ""})` : ` — no ${what} is defined`}`,
      severity: "error",
    });
  }
}

function validateReferences(doc: Doc, problems: ValidationProblem[]) {
  const model = (doc?.model ?? {}) as Doc;
  const analysis = (doc?.analysis ?? {}) as Doc;

  const nodeIds = idsOf(model.nodes);
  const sectionIds = idsOf(model.sections);
  const materialIds = idsOf(model.materials);
  const supportIds = idsOf(model.nodal_supports);
  const hingeIds = idsOf(model.member_hinges);
  const { list: members, ids: memberIds } = collectMembers(model);

  for (const [name, list] of Object.entries({
    "model.nodes": model.nodes,
    "model.sections": model.sections,
    "model.materials": model.materials,
    "model.nodal_supports": model.nodal_supports,
    "model.member_hinges": model.member_hinges,
    "model.scissor_hinges": model.scissor_hinges,
    "model.members": model.members,
    "analysis.load_cases": analysis.load_cases,
    "analysis.load_combinations": analysis.load_combinations,
  })) {
    findDuplicateIds(list, name, problems);
  }

  (model.nodes ?? []).forEach?.((n: Doc, i: number) =>
    checkRef(
      n?.nodal_support,
      supportIds,
      `model.nodes[${i}].nodal_support`,
      "nodal support",
      problems,
    ),
  );

  members.forEach((m: Doc, i: number) => {
    const at = `model.members[${i}]`;
    checkRef(
      m?.start_node_id,
      nodeIds,
      `${at}.start_node_id`,
      "node",
      problems,
    );
    checkRef(m?.end_node_id, nodeIds, `${at}.end_node_id`, "node", problems);
    checkRef(m?.section, sectionIds, `${at}.section`, "section", problems);
    checkRef(m?.start_hinge, hingeIds, `${at}.start_hinge`, "hinge", problems);
    checkRef(m?.end_hinge, hingeIds, `${at}.end_hinge`, "hinge", problems);
    checkRef(
      m?.reference_node,
      nodeIds,
      `${at}.reference_node`,
      "node",
      problems,
    );
    checkRef(
      m?.reference_member,
      memberIds,
      `${at}.reference_member`,
      "member",
      problems,
    );
    if (
      typeof m?.start_node_id === "number" &&
      m.start_node_id === m.end_node_id
    ) {
      problems.push({
        path: `${at}.end_node_id`,
        message: `member starts and ends at the same node (${m.start_node_id}) — zero length`,
        severity: "error",
      });
    }
  });

  (model.sections ?? []).forEach?.((sec: Doc, i: number) =>
    checkRef(
      sec?.material,
      materialIds,
      `model.sections[${i}].material`,
      "material",
      problems,
    ),
  );

  (model.member_sets ?? []).forEach?.((set: Doc, i: number) => {
    if (Array.isArray(set?.member_ids)) {
      set.member_ids.forEach((id: unknown, j: number) =>
        checkRef(
          id,
          memberIds,
          `model.member_sets[${i}].member_ids[${j}]`,
          "member",
          problems,
        ),
      );
    }
  });

  const loadCaseIds = idsOf(analysis.load_cases);
  (analysis.load_cases ?? []).forEach?.((lc: Doc, i: number) => {
    const at = `analysis.load_cases[${i}]`;
    for (const [key, target, what] of [
      ["nodal_loads", nodeIds, "node"],
      ["nodal_moments", nodeIds, "node"],
    ] as const) {
      (lc?.[key] ?? []).forEach?.((l: Doc, j: number) =>
        checkRef(l?.node, target, `${at}.${key}[${j}].node`, what, problems),
      );
    }
    for (const key of [
      "distributed_loads",
      "member_point_loads",
      "member_point_moments",
    ] as const) {
      (lc?.[key] ?? []).forEach?.((l: Doc, j: number) =>
        checkRef(
          l?.member,
          memberIds,
          `${at}.${key}[${j}].member`,
          "member",
          problems,
        ),
      );
    }
    (lc?.temperature_loads ?? []).forEach?.((l: Doc, j: number) => {
      const target = l?.target;
      const path = `${at}.temperature_loads[${j}].target`;
      if (target?.kind === "Member")
        checkRef(
          target.member_id,
          memberIds,
          `${path}.member_id`,
          "member",
          problems,
        );
      if (target?.kind === "MemberSet")
        checkRef(
          target.member_set_id,
          idsOf(model.member_sets),
          `${path}.member_set_id`,
          "member set",
          problems,
        );
    });
  });

  (analysis.load_combinations ?? []).forEach?.((c: Doc, i: number) =>
    (c?.load_case_factors ?? []).forEach?.((f: Doc, j: number) =>
      checkRef(
        f?.load_case_id,
        loadCaseIds,
        `analysis.load_combinations[${i}].load_case_factors[${j}].load_case_id`,
        "load case",
        problems,
      ),
    ),
  );

  // Eigen references are externally tagged: {"LoadCase": n} | {"LoadCombination": n}
  const comboIds = idsOf(analysis.load_combinations);
  const checkEigenRef = (ref: unknown, path: string) => {
    if (!ref || typeof ref !== "object") return;
    const r = ref as Doc;
    if ("LoadCase" in r)
      checkRef(r.LoadCase, loadCaseIds, path, "load case", problems);
    else if ("LoadCombination" in r)
      checkRef(r.LoadCombination, comboIds, path, "load combination", problems);
    else
      problems.push({
        path,
        message:
          'must be {"LoadCase": <id>} or {"LoadCombination": <id>} (externally tagged)',
        severity: "error",
      });
  };
  checkEigenRef(analysis.buckling?.reference, "analysis.buckling.reference");
  (analysis.buckling?.references ?? []).forEach?.((r: unknown, i: number) =>
    checkEigenRef(r, `analysis.buckling.references[${i}]`),
  );
  checkEigenRef(
    analysis.modal?.stiffness_reference,
    "analysis.modal.stiffness_reference",
  );
  checkEigenRef(
    analysis.seismic?.stiffness_reference,
    "analysis.seismic.stiffness_reference",
  );
  for (const key of ["stiffness_reference", "static_load"] as const) {
    checkEigenRef(analysis.time_history?.[key], `analysis.time_history.${key}`);
  }

  (analysis.imperfection_cases ?? []).forEach?.((ic: Doc, i: number) =>
    (ic?.load_combinations ?? []).forEach?.((id: unknown, j: number) =>
      checkRef(
        id,
        comboIds,
        `analysis.imperfection_cases[${i}].load_combinations[${j}]`,
        "load combination",
        problems,
      ),
    ),
  );
}

// ─── Unknown keys under analysis.* ───────────────────────────────────────────

/**
 * The engine accepts and ignores unknown fields here, so a typo is a silent
 * wrong answer. Warn (not error): forward compatibility means a newer engine
 * may legitimately accept a key this mirrored schema has not seen yet.
 */
function warnUnknownAnalysisKeys(doc: Doc, problems: ValidationProblem[]) {
  const analysis = doc?.analysis as Doc | undefined;
  if (!analysis || typeof analysis !== "object") return;
  for (const [key, schemaName] of [
    ["options", "AnalysisOptions"],
    ["modal", "ModalAnalysisSettings"],
    ["buckling", "BucklingAnalysisSettings"],
    ["seismic", "SeismicAnalysisSettings"],
    ["time_history", "TimeHistoryAnalysisSettings"],
  ] as const) {
    for (const { path } of schemaMisfits(analysis[key], schemaName).unknown) {
      problems.push({
        path: `analysis.${key}.${path}`,
        message: `not a field ${path.includes(".") ? "there" : `of ${schemaName}`} — the solver will SILENTLY IGNORE it and use the default. Call get_schema("${schemaName}") for the valid fields.`,
        severity: "warning",
      });
    }
  }
}

// ─── Scissor hinges and release axes (engine 0.2.68) ─────────────────────────

function validateScissorHinges(doc: Doc, problems: ValidationProblem[]) {
  const model = (doc?.model ?? {}) as Doc;
  const hingeIds = idsOf(model.scissor_hinges);
  const { list: members } = collectMembers(model);
  const memberById = new Map(
    members
      .filter((m) => typeof m?.id === "number")
      .map((m) => [m.id as number, m]),
  );
  let usesNewFeatures = false;

  (model.scissor_hinges ?? []).forEach?.((hinge: Doc, i: number) => {
    usesNewFeatures = true;
    const at = `model.scissor_hinges[${i}]`;
    for (const kind of ["translational", "rotational"]) {
      for (const axis of ["x", "y", "z"]) {
        const value = hinge?.[`${kind}_release_${axis}`];
        if (
          typeof value === "number" &&
          (!Number.isFinite(value) || value < 0)
        ) {
          problems.push({
            path: `${at}.${kind}_release_${axis}`,
            message: `${value}: use 0.0 to free it, a positive stiffness for a spring, or leave it out to hold it`,
            severity: "error",
          });
        }
      }
    }
    if (hinge?.axes === "Local") {
      problems.push({
        path: `${at}.axes`,
        message:
          "Local names no frame for a scissor hinge, since a set's members need not share one; use Global or a User frame",
        severity: "error",
      });
    }
    const frame = frameProblem(hinge?.axes);
    if (frame)
      problems.push({ path: `${at}.axes`, message: frame, severity: "error" });
  });

  const hingedSetOf = new Map<number, number>();
  (model.member_sets ?? []).forEach?.((set: Doc, i: number) => {
    const at = `model.member_sets[${i}]`;
    checkRef(
      set?.scissor_hinge,
      hingeIds,
      `${at}.scissor_hinge`,
      "scissor hinge",
      problems,
    );
    const listed = set?.scissor_hinge_nodes as unknown;
    if (listed != null) {
      if (set?.scissor_hinge == null) {
        problems.push({
          path: `${at}.scissor_hinge_nodes`,
          message:
            "lists scissor_hinge_nodes but the set carries no scissor_hinge",
          severity: "error",
        });
      } else if (Array.isArray(listed) && listed.length === 0) {
        problems.push({
          path: `${at}.scissor_hinge_nodes`,
          message:
            "lists no node; omit it to hinge the set wherever it meets another member",
          severity: "error",
        });
      }
      const own = new Set<number>();
      for (const id of set?.member_ids ?? []) {
        const m = memberById.get(id);
        if (m) {
          own.add(m.start_node_id);
          own.add(m.end_node_id);
        }
      }
      (Array.isArray(listed) ? listed : []).forEach(
        (id: unknown, j: number) => {
          if (typeof id === "number" && !own.has(id)) {
            problems.push({
              path: `${at}.scissor_hinge_nodes[${j}]`,
              message: `node ${id} is not a node of the set's members`,
              severity: "error",
            });
          }
        },
      );
    }
    if (set?.scissor_hinge != null) {
      for (const id of set?.member_ids ?? []) {
        const other = hingedSetOf.get(id);
        if (other != null && other !== set.id) {
          problems.push({
            path: `${at}.member_ids`,
            message: `member ${id} is also in member set ${other}, which carries a scissor hinge too; a member takes its release from one set only`,
            severity: "error",
          });
        }
        hingedSetOf.set(id, set.id);
      }
    }
  });

  (model.member_hinges ?? []).forEach?.((hinge: Doc, i: number) => {
    if (hinge?.rotation_axes == null || hinge.rotation_axes === "Local") return;
    usesNewFeatures = true;
    const frame = frameProblem(hinge.rotation_axes);
    if (frame) {
      problems.push({
        path: `model.member_hinges[${i}].rotation_axes`,
        message: frame,
        severity: "error",
      });
    }
  });

  const declared = doc?.schema_version;
  if (usesNewFeatures && typeof declared === "number" && declared < 3) {
    problems.push({
      path: "schema_version",
      message: `${declared}, but the model uses scissor hinges or member-hinge rotation axes (engine 0.2.68): declare 3, so an older engine refuses the model instead of ignoring them`,
      severity: "warning",
    });
  }
}

// ─── Self-weight that reaches no combination (engine 0.2.74) ─────────────────

/**
 * Without `self_weight_load_case_id` the engine puts the self-weight in a
 * "Self-weight" case it creates (the highest load-case id + 1), which a
 * combination includes only by listing that id. When the model has
 * combinations and none includes the case the self-weight goes into, every
 * combination is solved without it, and only a warning in the results says so.
 * Refused here, as the Python SDK refuses it. One combination that includes the
 * case is enough, and a factor of 0 counts: leaving it out of the others is
 * then a choice.
 */
function validateSelfWeight(doc: Doc, problems: ValidationProblem[]) {
  const analysis = (doc?.analysis ?? {}) as Doc;
  const options = (analysis.options ?? {}) as Doc;
  const combinations: Doc[] = Array.isArray(analysis.load_combinations)
    ? analysis.load_combinations
    : [];
  if (options.enable_self_weight !== true || combinations.length === 0) return;
  const named = options.self_weight_load_case_id;
  const cases: Doc[] = Array.isArray(analysis.load_cases)
    ? analysis.load_cases
    : [];
  const target =
    typeof named === "number"
      ? named
      : Math.max(0, ...cases.map((c) => Number(c?.id) || 0)) + 1;
  const included = combinations.some(
    (c) =>
      Array.isArray(c?.load_case_factors) &&
      c.load_case_factors.some((f: Doc) => Number(f?.load_case_id) === target),
  );
  if (included) return;
  // A combination may not list the generated id here (validateReferences
  // refuses a missing load case), so only a named case can be added instead.
  problems.push(
    typeof named === "number"
      ? {
          path: "analysis.options.self_weight_load_case_id",
          message: `self-weight goes into load case ${target}, but no load combination includes it, so every combination would be solved without self-weight. Add load case ${target} to the combinations, or point self_weight_load_case_id at the permanent-load case they factor (for example G).`,
          severity: "error",
        }
      : {
          path: "analysis.options.enable_self_weight",
          message: `self-weight is on without self_weight_load_case_id, so the solver puts it in a load case of its own (id ${target}) that no load combination includes, and every combination would be solved without self-weight. Set self_weight_load_case_id to the permanent-load case your combinations factor (for example G).`,
          severity: "error",
        },
  );
}

/** A warning, not an error: a case may be there to be read by itself. */
function warnLoadCasesNotCombined(doc: Doc, problems: ValidationProblem[]) {
  for (const { index, id, name } of loadCasesNotCombined(doc)) {
    problems.push({
      path: `analysis.load_cases[${index}]`,
      message: `load case ${String(id)} ("${name}") has loads, but no load combination includes it, so every combination and every check leaves them out. Add it to the combinations, or list it with factor 0 to leave it out on purpose.`,
      severity: "warning",
    });
  }
}

function warnCombinationsLeftOut(doc: Doc, problems: ValidationProblem[]) {
  const why = {
    limit_state:
      "and a unity check reads only the combinations of its own limit state, so the checks leave it out. Set ULS for strength or SLS for deflection.",
    design_basis:
      "and AISC 360 in ASD reads only combinations with AllowableStress, so the check leaves it out. Set it on this one.",
  };
  for (const { index, id, name, lacks } of combinationsLeftOut(doc)) {
    problems.push({
      path: `analysis.load_combinations[${index}].${lacks}`,
      message: `load combination ${String(id)} ("${name}") has no ${lacks}, ${why[lacks]}`,
      severity: "warning",
    });
  }
}

/** A warning: a solve gives each a name of its own (resultNames.ts). */
function warnSharedNames(doc: Doc, problems: ValidationProblem[]) {
  // The names of what the schema refuses may be anything.
  if (problems.some((p) => p.severity === "error")) return;
  const named = withOwnNames(doc);
  for (const [key, what] of [
    ["load_cases", "load cases"],
    ["load_combinations", "load combinations"],
  ]) {
    const own = (named.analysis?.[key] ?? []) as Doc[];
    const changed = own.flatMap(({ id, name }, i) => {
      const was = doc.analysis[key][i].name as string;
      return name === was ? [] : [{ i, text: `${id} "${was}" as "${name}"` }];
    });
    if (!changed.length) continue;
    const more = changed.length > 3 ? ` and ${changed.length - 3} more` : "";
    problems.push({
      path: `analysis.${key}[${changed[0]!.i}].name`,
      message: `Results are kept by name, so two ${what} with one name, or none, cannot be told apart in them. Give each its own. solve_model and run_unity_checks solve ${changed
        .slice(0, 3)
        .map((c) => c.text)
        .join(", ")}${more}.`,
      severity: "warning",
    });
  }
}

/** A warning: a solve corrects them (olderModels.ts). The model it solves. */
function warnOlderValues(doc: Doc, problems: ValidationProblem[]): Doc {
  if (problems.some((p) => p.severity === "error")) return doc;
  const { model, sections, ends } = renewed(doc);
  if (sections.length) {
    const more = sections.length > 3 ? ` and ${sections.length - 3} more` : "";
    problems.push({
      path: "model.sections",
      message: `Section(s) ${sections
        .slice(0, 3)
        .map((name) => `"${name}"`)
        .join(
          ", ",
        )}${more} have values that are too favourable, such as older versions of FERS saved: buckling curves, or the numbers of a library tube or angle. solve_model and run_unity_checks take the right ones instead, so a utilization can be higher than these give.`,
      severity: "warning",
    });
  }
  if (ends)
    problems.push({
      path: "model.nodal_supports",
      message:
        "An older version of FERS saved this beam or truss with ends that cannot turn sideways. solve_model and run_unity_checks solve it with ends that can (RY Free at its supports that do not clamp it): an angle and a buckling factor give another result than before.",
      severity: "warning",
    });
  return model;
}

function warnSteelModulus(doc: Doc, problems: ValidationProblem[]) {
  const materials = doc?.model?.materials;
  if (!Array.isArray(materials)) return;
  const unit = doc.settings?.unit_settings?.pressureUnit;
  materials.forEach((m: Doc, i) => {
    const message = steelModulusProblem(m, unit);
    if (message)
      problems.push({
        path: `model.materials[${i}].e_mod`,
        message,
        severity: "warning",
      });
  });
}

/**
 * One warning for all of them: a model written in the wrong unit has many. Not
 * of a strong axis in i_y: models of other programs have it there, and turn
 * their members to suit.
 */
function warnSectionSize(doc: Doc, problems: ValidationProblem[]) {
  const { sections, materials } = doc?.model ?? {};
  if (!Array.isArray(sections) || !Array.isArray(materials)) return;
  const units = doc.settings?.unit_settings;
  const metres = metresPerModelLength(doc);
  const found = sections.flatMap((s: Doc, i) => {
    if (!s || typeof s !== "object") return [];
    const mat = materials.find((m: Doc) => m?.id === s.material);
    const size = sectionSize(sectionToSI(s, doc), mat, units);
    const digits = (v: number) => Number(v.toPrecision(4));
    const numbers = (size.swapped ? [] : size.over)
      .map(({ field, value, most }) => {
        const own = s[field] ?? s.ec3?.[field];
        return `${field} ${digits(own)} (at most ${digits((most * own) / value)})`;
      })
      .join(", ");
    if (!numbers && !size.largeOver && !size.underRoundBar) return [];
    const odd = numbers
      ? size.boxed
        ? `too large for h ${s.h} and b ${s.b}, i_z with h and i_y with b: ${numbers}`
        : `too large for a section without both h and b (over ${size.unboxed}): ${numbers}`
      : size.underRoundBar
        ? `i_y + i_z ${digits(s.i_y + s.i_z)} is less than a solid round bar of area ${digits(s.area)} has (${digits(roundBar(s.area))})`
        : `area ${digits(s.area)}, seldom over ${digits(size.largeOver! / metres ** 2)} for its material`;
    return [{ i, text: `"${s.name}": ${odd}` }];
  });
  if (!found.length) return;
  const more = found.length > 3 ? `; and ${found.length - 3} more` : "";
  problems.push({
    path: `model.sections[${found[0]!.i}]`,
    message: `Section ${found
      .slice(0, 3)
      .map((f) => f.text)
      .join(
        "; ",
      )}${more}. A section's numbers, h and b too, are read in this model's lengthUnit (${units?.lengthUnit ?? "m"}). If only they are in another unit, the members are far too stiff: correct them. If the whole model is, correct settings.unit_settings. Leave it if the section is that large, a stiff dummy, or has a stand-in or reduced value.`,
    severity: "warning",
  });
}

const lacksProfile = (s: Doc) => !s.profile;

/** What a steel check does without a part of a section, and the way out. */
const SECTION_PARTS = [
  {
    check: "Aisc360Steel",
    key: "profile",
    lacks: lacksProfile,
    what: "no plate thicknesses (profile): the AISC 360 check cannot classify them and reports their members as not checked. It covers I shapes, hollow sections and solid bars: take one from the library, or make it from its dimensions.",
  },
  {
    check: "Ec3Steel",
    key: "profile",
    lacks: (s: Doc) => lacksProfile(s) && !s.ec3?.section_class,
    what: "no plate thicknesses (profile): the EN 1993-1-1 check assumes class 1 and leaves out shear buckling of the web. Take an I shape or a hollow section from the library, or make it from its dimensions; for another shape give ec3.section_class, and ec3.a_eff with class 4.",
  },
  {
    check: "Ec3Steel",
    key: "ec3",
    lacks: lacksBucklingCurves,
    what: "no buckling curves, or not all three (ec3.buckling_curve_y, _z and _lt): for one that is missing the EN 1993-1-1 check takes curve b, which is too favourable for a welded I shape, a channel, a solid bar and a cold-formed tube. Make them again from their dimensions, or give the curves of Tables 6.2 and 6.4.",
  },
  {
    check: "Ec3Joint",
    key: "profile",
    lacks: lacksProfile,
    what: "no plate thicknesses (profile): the EN 1993-1-8 joint check cannot find the web and the flanges that the bolts, plates and welds hold, and gives no verdict. Take an I shape from the library, or make it from its dimensions.",
  },
];

function warnIncompleteSections(doc: Doc, problems: ValidationProblem[]) {
  const list = (v: unknown) =>
    (Array.isArray(v) ? v : []).filter(
      (d) => d && typeof d === "object",
    ) as Doc[];
  const model: Doc = doc?.model ?? {};
  const materials = list(model.materials);
  const checks = list(doc?.analysis?.unity_checks);
  const has = (ids: unknown, id: unknown) =>
    Array.isArray(ids) && ids.includes(id);
  const covers = ({ type, ids, value, ends }: Doc, m: Doc) =>
    type === "AllMembers" ||
    (type === "MemberEnds" && list(ends).some((e) => e.member_id === m.id)) ||
    (type === "Members" && has(ids, m.id)) ||
    (type === "MemberClassification" && m.classification === value) ||
    (type === "MemberSets" &&
      list(model.member_sets).some(
        (s) => has(ids, s.id) && has(s.member_ids, m.id),
      ));

  for (const { check, key, lacks, what } of SECTION_PARTS) {
    const scopes = checks
      // A gusset's brace needs no profile: the joint gives what is bolted.
      .filter((c) => c.spec?.[check] && !c.spec[check].joint?.Gusset)
      .map((c) => (c.applies_to ?? {}) as Doc);
    const used = new Set(
      list(model.members)
        .filter((m) => m.member_type !== "Rigid")
        .filter((m) => scopes.some((scope) => covers(scope, m)))
        .map((m) => m.section),
    );
    const without = list(model.sections).filter((s) => {
      const steel = materials.find((m) => m.id === s.material);
      return (
        used.has(s.id) && lacks(s) && steel && isSteelLike(steel as Material)
      );
    });
    if (!without.length) continue;
    const names = without.slice(0, 3).map((s) => `"${s.name ?? s.id}"`);
    const more = without.length > 3 ? ` and ${without.length - 3} more` : "";
    problems.push({
      path: `model.sections[${model.sections.indexOf(without[0])}].${key}`,
      message: `Section(s) ${names.join(", ")}${more} have ${what}`,
      severity: "warning",
    });
  }
}

function validatePlateMaterials(doc: Doc, problems: ValidationProblem[]) {
  const { materials, plate_surfaces, plate_elements } = doc?.model ?? {};
  if (!Array.isArray(materials)) return;
  const plates = [plate_surfaces, plate_elements].flatMap((v) =>
    Array.isArray(v) ? (v as Doc[]) : [],
  );
  const used = new Set(plates.map((p) => p?.material));
  materials.forEach((m: Doc | null, i) => {
    const message = m && used.has(m.id) && plateMaterialProblem(m as Material);
    if (message)
      problems.push({
        path: `model.materials[${i}]`,
        message,
        severity: "error",
      });
  });
}

function warnPlateThickness(doc: Doc, problems: ValidationProblem[]) {
  const model: Doc = doc?.model ?? {};
  const units = doc.settings?.unit_settings;
  const list = (v: unknown) => (Array.isArray(v) ? (v as Doc[]) : []);
  const found = ["plate_surfaces", "plate_elements"].flatMap((key) =>
    list(model[key]).flatMap((p, i) => {
      const mat = list(model.materials).find((m) => m?.id === p?.material);
      const usual = plateThickness(mat, units)[0] / metresPerModelLength(doc);
      return p?.thickness > usual
        ? [{ path: `model.${key}[${i}].thickness`, at: p.thickness, usual }]
        : [];
    }),
  );
  const [first, ...more] = found;
  if (!first) return;
  problems.push({
    path: first.path,
    message: `thickness ${first.at} is over ${Number(first.usual.toPrecision(3))}, which a plate of its material seldom is${more.length ? `, and so in ${more.length} more` : ""}. It is read in this model's lengthUnit (${units?.lengthUnit ?? "m"}). If only the thickness is in another unit, the plate is far too stiff: correct it. If the whole model is, correct settings.unit_settings. Leave it if the plate is that thick.`,
    severity: "warning",
  });
}

// ─── Entry point ─────────────────────────────────────────────────────────────

export function validateModelDeep(jsonData: string): ValidationReport {
  let doc: unknown;
  try {
    doc = JSON.parse(jsonData);
  } catch (e) {
    return {
      valid: false,
      errors: [
        {
          path: "(root)",
          message: `not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
          severity: "error",
        },
      ],
      warnings: [],
    };
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    return {
      valid: false,
      errors: [
        { path: "(root)", message: "must be a JSON object", severity: "error" },
      ],
      warnings: [],
    };
  }

  const problems: ValidationProblem[] = [];

  const validate = getValidator();
  if (validate && !validate(doc)) {
    let schemaErrors = [...(validate.errors ?? [])];
    // Rewrite older spellings in a copy and validate again: one inside a union
    // (the seismic spectrum) fails every branch, and only the second pass can
    // tell that the rest of the union is fine.
    const older = new Map<string, OlderSpelling>();
    for (const e of schemaErrors) {
      const o = olderSpelling(e, doc);
      if (o) older.set(o.pointer, o);
    }
    if (older.size > 0) {
      const copy = structuredClone(doc);
      for (const o of older.values())
        setAtPointer(copy, o.pointer, o.schemaValue);
      schemaErrors = validate(copy) ? [] : [...(validate.errors ?? [])];
      for (const o of older.values()) {
        problems.push({
          path: pointerToPath(o.pointer),
          message: `"${o.found}" is an older spelling the engine still reads; the schema writes "${o.schemaValue}"`,
          severity: "warning",
        });
      }
    }
    for (const e of schemaErrors) {
      // `anyOf`/`oneOf` umbrellas restate what the branch errors already said.
      if (e.keyword === "anyOf" || e.keyword === "oneOf") continue;
      problems.push({
        path: pointerToPath(e.instancePath),
        message: ajvMessage(e),
        severity: "error",
      });
    }
  }

  validateReferences(doc as Doc, problems);
  validateScissorHinges(doc as Doc, problems);
  validateSelfWeight(doc as Doc, problems);
  warnSharedNames(doc as Doc, problems);
  const today = warnOlderValues(doc as Doc, problems);
  warnLoadCasesNotCombined(doc as Doc, problems);
  warnCombinationsLeftOut(doc as Doc, problems);
  warnUnknownAnalysisKeys(doc as Doc, problems);
  validatePlateMaterials(doc as Doc, problems);
  warnSteelModulus(doc as Doc, problems);
  warnSectionSize(doc as Doc, problems);
  warnIncompleteSections(today, problems);
  warnPlateThickness(doc as Doc, problems);
  // These read the model as typed, so only once it is.
  if (!problems.some((p) => p.severity === "error")) {
    for (const p of temperatureProblems(doc as FERS))
      problems.push({ ...p, severity: "error" });
    if ((doc as FERS).model) {
      for (const p of solidProblems(doc as FERS))
        problems.push({ ...p, severity: "error" });
      problems.push(...surfaceLoadProblems(doc as FERS));
      for (const p of [
        ...touchProblems(doc as FERS),
        ...loadsAcross(doc as FERS),
      ])
        problems.push({ ...p, severity: "warning" });
    }
  }

  const errors = problems.filter((p) => p.severity === "error");
  const warnings = problems.filter((p) => p.severity === "warning");
  return {
    valid: errors.length === 0,
    errors: errors.slice(0, MAX_PROBLEMS),
    warnings: warnings.slice(0, MAX_PROBLEMS),
  };
}
