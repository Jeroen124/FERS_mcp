// src/lib/unityCheckAuthoring.ts
// ─────────────────────────────────────────────────────────────────────────────
// Authoring support for unity (code) checks — approaches A + C for the MCP tools.
// (The sibling `unityChecks.ts` handles the RESULTS side; this is the INPUT side.)
//
// The unity-check schema is owned by the Rust solver and generated into
// `src/types/openapi.json` (and the typed models in `src/types/models/`). This
// module does NOT redefine that shape; it (C) serves the canonical schema
// straight from openapi.json, and (A) validates a caller-authored check with the
// GENERATED `instanceOfUnityCheckDefinition` guard before adding it to a
// model. Zero hand-maintained duplication of the contract.
// ─────────────────────────────────────────────────────────────────────────────

import { JOINT_EXAMPLES } from "~/lib/joints/examples";
import { miss, type Miss } from "~/lib/mcp-core/miss";
import openapiRaw from "~/types/openapi.json";
import { instanceOfUnityCheckDefinition } from "~/types/models/UnityCheckDefinition";

type SchemaMap = Record<string, unknown>;
const ALL_SCHEMAS: SchemaMap =
  (openapiRaw as unknown as { components?: { schemas?: SchemaMap } }).components
    ?.schemas ?? {};

const ROOT = "UnityCheckDefinition";

function refName(ref: string): string | null {
  const m = /^#\/components\/schemas\/([A-Za-z0-9_]+)$/.exec(ref);
  return m ? m[1] : null;
}

function collectRefs(node: unknown, out: Set<string>): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    node.forEach((n) => collectRefs(n, out));
    return;
  }
  for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
    if (k === "$ref" && typeof v === "string") {
      const n = refName(v);
      if (n) out.add(n);
    } else {
      collectRefs(v, out);
    }
  }
}

/** The schemas of joints, 16 KB that only a check of a joint needs. */
const JOINT_ROOT = "JointDesign";

/** Transitive closure of every schema reachable from `root` via `$ref`, but for `without`. */
function schemaClosure(root: string, without?: string): SchemaMap {
  const seen = new Set<string>();
  const queue = [root];
  while (queue.length) {
    const name = queue.pop() as string;
    if (seen.has(name) || name === without || !(name in ALL_SCHEMAS)) continue;
    seen.add(name);
    const refs = new Set<string>();
    collectRefs(ALL_SCHEMAS[name], refs);
    refs.forEach((r) => {
      if (!seen.has(r)) queue.push(r);
    });
  }
  const out: SchemaMap = {};
  for (const n of [...seen].sort()) out[n] = ALL_SCHEMAS[n];
  return out;
}

/**
 * A solver-validated Generic check: EN 1993-1-1 elastic bending stress on
 * every member. Works on any model whose members carry a section (Iz, H) and
 * a material (Fy), e.g. create_beam output.
 *
 * Bending about the strong axis is local z in FERS: Mz with Iz. Until
 * 2026-12-13 this read My with Iy, which is zero on a beam under gravity, so
 * the example came back Green at utilization 0.
 */
export const UNITY_CHECK_EXAMPLE = {
  id: "ec3_bending_stress",
  name: "EN 1993-1-1 elastic bending stress",
  description: "sigma_Ed = M_Ed * (H/2) / I_z  vs  f_y",
  applies_to: { type: "AllMembers" },
  limit_state: null,
  thresholds: [0.7, 0.9, 1],
  spec: {
    Generic: {
      demand: "M_Ed * c / I_z",
      capacity: "f_y",
      variables: [
        {
          name: "M_Ed",
          source: { Quantity: { MemberForce: { component: "Mz" } } },
        },
        { name: "I_z", source: { Quantity: { Section: { property: "Iz" } } } },
        { name: "H", source: { Quantity: { Section: { property: "H" } } } },
        { name: "c", source: { Expression: "H / 2" } },
        { name: "f_y", source: { Quantity: { Material: { property: "Fy" } } } },
      ],
    },
  },
  report_template:
    "<h3>EN 1993-1-1 &sect;6.2.1(5) &mdash; elastic bending stress</h3><p>sigma_Ed = M_Ed*c/I_z = {{= M_Ed * c / I_z}}; utilisation = {{= M_Ed * c / I_z / f_y}}.</p>",
} as const;

let cachedSchema: {
  root: string;
  note: string;
  schemas: SchemaMap;
  example: typeof UNITY_CHECK_EXAMPLE;
} | null = null;

/**
 * (C) The canonical unity-check authoring schema — `UnityCheckDefinition` plus
 * every schema it transitively references — read straight from the generated
 * openapi.json, so it never drifts from the solver. Plus a worked example.
 */
export function getUnityCheckSchema() {
  if (!cachedSchema) {
    cachedSchema = {
      root: ROOT,
      note: 'Author a UnityCheckDefinition against schemas.UnityCheckDefinition (and its referenced schemas), then pass it to add_unity_check. spec is an externally-tagged union: {"Generic": {...}}, {"Ec3Steel": {...}} (EN 1993-1-1), {"Ec5Timber": {...}} (EN 1995-1-1, timber rectangles) or {"Ec2Concrete": {...}} (EN 1992-1-1: concrete rectangles, circles and other outlines with Section.reinforcement, and with applies_to {"type":"AllPlates"} slabs with the plate\'s reinforcement, punching at each column and point support included; one check per limit state, ULS and SLS), {"Aci318Concrete": {...}} (ACI 318-19: rectangles and the same slabs, f\'c from the material\'s concrete.fc_prime or its class, one check per limit state; give the permanent load cases action "Dead", for the deflection of live load; mesh a slab with two or more elements between walls and six or more from column to column, or it reads NotChecked or low) or {"Aisc360Steel": {...}} (AISC 360-22, design_method Lrfd or Asd; the section needs a profile with its plate thicknesses, which library sections and those made from dimensions carry; Lrfd reads ULS combinations, Asd those with design_basis AllowableStress, so leave limit_state out) or {"Ec3Joint": {"joint": {...}}} (EN 1993-1-8: bolts, plates and welds of an end plate, fin plate, angle cleats, gusset or base plate, with applies_to {"type":"MemberEnds"}; call get_schema with root "JointDesign" for its fields and one example of each). The stress in solid parts: a Generic check whose variable reads SolidStress, with applies_to {"type":"AllSolids"} or {"type":"SolidBodies","ids":[1]}; add_unity_check writes it from {"solid_stress":"VonMises"}, or "PrincipalMax", "PrincipalMin" (compression), with as you like limit_MPa (else f_y of the material), gamma (else 1), faces, solid_body_ids, exclude_singularities (else true), limit_state (else ULS), id and name. applies_to is internally tagged, e.g. {"type":"AllMembers"}.',
      schemas: schemaClosure(ROOT, JOINT_ROOT),
      example: UNITY_CHECK_EXAMPLE,
    };
  }
  return cachedSchema;
}

// ─── (C, generalized) Schema discovery for the WHOLE input contract ──────────
//
// `schemaClosure` above was always generic; only `ROOT` was pinned. Exposing it
// for any root turns the solver's 141-schema OpenAPI — the single source of
// truth for what the engine accepts — into something an agent can read, instead
// of guessing field names against a solver that silently ignores unknown keys.

/**
 * Curated entry points, because the full `FERS` closure is 141 schemas / ~118 KB
 * and nobody should page that into a context window to find `num_modes`. Each of
 * these is small and self-contained (Modal and Buckling are under 2 KB).
 */
const SCHEMA_GUIDE: Array<{ root: string; topic: string; what: string }> = [
  {
    root: "FERS",
    topic: "document",
    what: "The whole input document: settings + model + analysis. Large (141 schemas) — prefer a narrower root.",
  },
  {
    root: "Settings",
    topic: "document",
    what: "Units and project info. `unit_settings` selects the unit system for every number in the model.",
  },
  {
    root: "Model",
    topic: "geometry",
    what: "Nodes, members, member sets, materials, sections, supports, hinges, plates, or solid bodies in a model of their own.",
  },
  {
    root: "Node",
    topic: "geometry",
    what: "A point: id, X, Y, Z, optional nodal_support reference.",
  },
  {
    root: "Member",
    topic: "geometry",
    what: "A 1-D element: end nodes, section, member_type (Normal/Truss/Tension/Compression/Rigid/Cable), releases, offsets, rotation_angle (DEGREES).",
  },
  {
    root: "MemberSet",
    topic: "geometry",
    what: "A design group of members: buckling restraints, buckling/LTB lengths, effective-length factors, and an optional scissor_hinge (with scissor_hinge_nodes) that lets the set turn or slide on what it crosses.",
  },
  {
    root: "Section",
    topic: "geometry",
    what: "Cross-section properties. Named sections must carry wel/wpl/i_w or EC3 checks silently degrade — see list_library.",
  },
  {
    root: "Material",
    topic: "geometry",
    what: "Isotropic material: e_mod, g_mod, density, yield_stress, in the model's units, and the thermal_expansion a temperature load needs. Of a solid body g_mod lies between e_mod / 3 and e_mod / 2.",
  },
  {
    root: "NodalSupport",
    topic: "geometry",
    what: "Per-DOF support conditions: Fixed, Free, Spring (with stiffness), PositiveOnly / NegativeOnly (one-way / lift-off).",
  },
  {
    root: "MemberHinge",
    topic: "geometry",
    what: "End releases and rotational/translational springs. NOTE: null = rigid, 0.0 = fully released — they are NOT the same. rotation_axes takes the rotational releases about Global or User axes instead of the member's own.",
  },
  {
    root: "ScissorHinge",
    topic: "geometry",
    what: "A continuous beam that turns or slides on the members it crosses (engine 0.2.68): releases about global or User axes, put on a MemberSet. Same tristate: null = held, 0.0 = free, > 0 = spring. See set_scissor_hinge.",
  },
  {
    root: "PlateSurface",
    topic: "geometry",
    what: "A meshed plate/shell surface: boundary nodes, thickness, openings, mesh settings, theory and behavior.",
  },
  {
    root: "SolidBody",
    topic: "geometry",
    what: "A part solved in three dimensions (lug, bracket, base plate, casting), in model.solid_bodies: its outside in triangles, counterclockwise seen from outside, each with the number of its face; element sizes; supports on faces. Let add_plate_surface or import_step with `solid` write it, and set_support hold it.",
  },
  {
    root: "LoadCase",
    topic: "loads",
    what: "One load case and every load kind it can hold: nodal, moments, distributed (incl. partial and trapezoidal), member point loads, surface loads, plate pressures, temperatures, loads on faces of solids.",
  },
  {
    root: "SolidLoad",
    topic: "loads",
    what: "A load on faces of a solid body, in solid_loads of a load case: Pressure (above zero into the body), Force (acts at `at`, else at the middle of the faces), Moment, or Pin (a pin or bolt that presses in a hole). See add_load.",
  },
  {
    root: "LoadCombination",
    topic: "loads",
    what: "Factored combination of load cases, with situation and limit_state (ULS/SLS/...). Unity checks envelope over COMBINATIONS, not cases.",
  },
  {
    root: "ImperfectionCase",
    topic: "loads",
    what: "Geometric imperfections: sway and translation, bound to load combinations.",
  },
  {
    root: "AnalysisOptions",
    topic: "analysis",
    what: "Solver controls: order (Linear/Nonlinear), P-Delta, self-weight, dimensionality, tolerances, result_filter.",
  },
  {
    root: "ModalAnalysisSettings",
    topic: "analysis",
    what: "Natural-frequency analysis: num_modes, mass_formulation, stiffness_reference, include_geometric_stiffness. Put it at analysis.modal.",
  },
  {
    root: "BucklingAnalysisSettings",
    topic: "analysis",
    what: "Linear buckling (alpha_cr): num_modes, reference/references, all_combinations, member_effective_lengths. Put it at analysis.buckling.",
  },
  {
    root: "SeismicAnalysisSettings",
    topic: "analysis",
    what: "EN 1998-1 response spectrum / lateral force: method, spectra per direction, modal and directional combination, mass sources. Put it at analysis.seismic.",
  },
  {
    root: "TimeHistoryAnalysisSettings",
    topic: "analysis",
    what: "Linear response in time to ground motions, recorded or made to follow a spectrum: damping, mass sources, the load that rests on the structure. Put it at analysis.time_history.",
  },
  {
    root: "UnityCheckDefinition",
    topic: "checks",
    what: "Code checks (EC3 or AISC 360 steel, EC5 timber, EC2 or ACI 318 concrete, EN 1993-1-8 joints, or a Generic formula, also of the stress in a solid). Prefer get_check_schema, which adds a worked example.",
  },
  {
    root: JOINT_ROOT,
    topic: "checks",
    what: "Steel joints to EN 1993-1-8, the `joint` of an Ec3Joint check: bolted end plate, fin plate, angle cleats, gusset, column base plate. With an example of each.",
  },
  {
    root: "SolidResult",
    topic: "results",
    what: "What a solve gives for a solid body per load case and combination, in solid_results by its id: the greatest von Mises and principal stresses with place, faces and mesh_error, `singular` where the stress only grows with smaller elements, peaks_elsewhere and face_peaks, the displacement, and the reaction of each support on faces.",
  },
];

/** Conventions the JSON Schema cannot express but that an author will trip on. */
const WIRE_NOTES = [
  'Rust enums are EXTERNALLY TAGGED on the wire: a variant with data is {"VariantName": {...}}. e.g. EigenLoadRef is {"LoadCase": 1} or {"LoadCombination": 1}; CheckSpec is {"Generic": {...}}, {"Ec3Steel": {...}}, {"Ec5Timber": {...}}, {"Ec2Concrete": {...}}, {"Aci318Concrete": {...}}, {"Aisc360Steel": {...}} or {"Ec3Joint": {...}}.',
  'Some unions are INTERNALLY tagged with a `type` field instead, e.g. applies_to: {"type":"AllMembers"}.',
  "The engine does NOT reject unknown fields on analysis.* — a mistyped key is skipped and you get a default, with only a warning (ignored_input_fields) after the solve. Validate with validate_model before spending a solve.",
  "Numbers are in the model's units (settings.unit_settings), SI base by default: metres, newtons, pascals, kg/m3.",
];

const closureCache = new Map<string, SchemaMap>();

/** Every schema name the solver contract defines. */
export function listSchemaNames(): string[] {
  return Object.keys(ALL_SCHEMAS).sort();
}

/**
 * The legal property names of one schema, or null if it declares none.
 *
 * This is the whitelist the analysis-authoring tools validate against. It
 * matters more than it looks: the engine does NOT set
 * `serde(deny_unknown_fields)` on the analysis structs, so it accepts a
 * misspelled field, ignores it, and silently uses the default — an
 * `options.nonlinear_methd` typo solves happily and quietly gives you
 * corotational results. Refusing unknown keys here is the only place that
 * mistake can be caught.
 */
export function schemaProperties(schemaName: string): Set<string> | null {
  const schema = ALL_SCHEMAS[schemaName] as
    | { properties?: Record<string, unknown> }
    | undefined;
  return schema?.properties ? new Set(Object.keys(schema.properties)) : null;
}

interface SchemaNode {
  $ref?: string;
  properties?: Record<string, SchemaNode>;
  required?: string[];
  items?: SchemaNode;
  oneOf?: SchemaNode[];
  anyOf?: SchemaNode[];
  allOf?: SchemaNode[];
}

/** Follow refs and unions down to the schemas that `pick` takes. */
function schemasWithin(
  node: SchemaNode | undefined,
  pick: (s: SchemaNode) => unknown,
): SchemaNode[] {
  if (!node) return [];
  if (node.$ref) {
    const name = refName(node.$ref);
    return schemasWithin(
      name ? (ALL_SCHEMAS[name] as SchemaNode) : undefined,
      pick,
    );
  }
  if (pick(node)) return [node];
  return (node.oneOf ?? node.anyOf ?? node.allOf ?? []).flatMap((s) =>
    schemasWithin(s, pick),
  );
}

export interface Misfits {
  /** Fields the schema does not define, each with the ones it does there. */
  unknown: { path: string; known: string[] }[];
  /** Fields the schema asks for that are not there. */
  missing: string[];
}

/**
 * Where a value and its schema disagree about field names, at any depth, as
 * dotted paths. Of an enum with data, or any other union, the variant that fits
 * the value best counts.
 */
export function schemaMisfits(value: unknown, schemaName: string): Misfits {
  return misfitsOf(value, ALL_SCHEMAS[schemaName] as SchemaNode, "");
}

function misfitsOf(
  value: unknown,
  node: SchemaNode | undefined,
  at: string,
): Misfits {
  const all: Misfits = { unknown: [], missing: [] };
  const add = (more: Misfits) => {
    all.unknown.push(...more.unknown);
    all.missing.push(...more.missing);
    return all;
  };
  if (Array.isArray(value)) {
    const items = schemasWithin(node, (s) => s.items)[0]?.items;
    // A record can hold 50,000 plain numbers.
    if (!schemasWithin(items, (s) => s.properties ?? s.items).length)
      return all;
    value.forEach((v, i) => add(misfitsOf(v, items, `${at}[${i}]`)));
    return all;
  }
  if (typeof value !== "object" || value === null) return all;

  const fits = schemasWithin(node, (s) => s.properties).map((schema) => {
    const fields = schema.properties!;
    const fit: Misfits = { unknown: [], missing: [] };
    const path = (field: string) => (at ? `${at}.${field}` : field);
    for (const field of Object.keys(value)) {
      if (!(field in fields))
        fit.unknown.push({ path: path(field), known: Object.keys(fields) });
    }
    for (const field of schema.required ?? []) {
      if ((value as Record<string, unknown>)[field] == null)
        fit.missing.push(path(field));
    }
    return { fields, fit, off: fit.unknown.length + fit.missing.length };
  });
  const best = fits.sort((a, b) => a.off - b.off)[0];
  if (!best) return all;
  if (fits.length > 1 && best.fit.unknown.length) {
    const known = [...new Set(fits.flatMap((f) => Object.keys(f.fields)))];
    best.fit.unknown.forEach((u) => (u.known = known));
  }
  add(best.fit);
  for (const [field, v] of Object.entries(value)) {
    if (field in best.fields)
      add(misfitsOf(v, best.fields[field], at ? `${at}.${field}` : field));
  }
  return all;
}

/** The curated index: what to ask for, and how big each answer is. */
export function getSchemaIndex() {
  return {
    note: "Pick a root and call get_schema(root) for its full JSON Schema plus everything it references. Roots not listed here are also valid — see `all_roots`.",
    conventions: WIRE_NOTES,
    roots: SCHEMA_GUIDE.map((g) => ({
      ...g,
      schemas: Object.keys(schemaClosureCached(g.root)).length,
    })),
    all_roots: listSchemaNames(),
  };
}

function schemaClosureCached(root: string): SchemaMap {
  let c = closureCache.get(root);
  if (!c) {
    c = schemaClosure(root);
    closureCache.set(root, c);
  }
  return c;
}

/**
 * The JSON Schema for `root` plus every schema it transitively references, read
 * straight from the generated openapi.json so it can never drift from the engine.
 */
export function getSchema(
  root: string,
):
  | { ok: true; schema: unknown }
  | { ok: false; error: string; misses: Miss[] } {
  if (!(root in ALL_SCHEMAS)) {
    const names = listSchemaNames();
    let near = names.filter((n) =>
      n.toLowerCase().includes(root.toLowerCase()),
    );
    // "NodalForce" contains no name; its first word finds NodalLoad.
    const head = /^[A-Za-z][a-z]+/.exec(root)?.[0]?.toLowerCase();
    if (!near.length && head && head.length > 2) {
      near = names.filter((n) => n.toLowerCase().startsWith(head));
    }
    return {
      ok: false,
      error:
        `Unknown schema "${root}".` +
        (near.length
          ? ` Did you mean: ${near.slice(0, 8).join(", ")}?`
          : " Call get_schema with no arguments for the index of common roots."),
      misses: [miss("schema", root)],
    };
  }
  const schemas = schemaClosureCached(root);
  return {
    ok: true,
    schema: {
      root,
      conventions: WIRE_NOTES,
      where: SCHEMA_GUIDE.find((g) => g.root === root)?.what ?? null,
      ...(root === JOINT_ROOT || root === "Ec3JointSpec"
        ? { examples: JOINT_EXAMPLES }
        : {}),
      schemas,
    },
  };
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * (A) Validate a caller-authored check with the GENERATED guard and add it to
 * the model's `analysis.unity_checks`, in place of a check with the same id.
 * Deeper validation (variable sources, expressions) is delegated to the solver
 * on run_unity_checks — the ultimate single source of truth.
 */
export function addUnityCheckToModel(
  modelJson: string,
  checkJson: string,
):
  | { ok: true; model: Record<string, unknown>; replaced?: string }
  | { ok: false; error: string } {
  let model: unknown;
  let check: unknown;
  try {
    model = JSON.parse(modelJson);
  } catch (e) {
    return { ok: false, error: `model is not valid JSON: ${msg(e)}` };
  }
  try {
    check = JSON.parse(checkJson);
  } catch (e) {
    return { ok: false, error: `check is not valid JSON: ${msg(e)}` };
  }

  if (
    typeof check !== "object" ||
    check === null ||
    Array.isArray(check) ||
    !instanceOfUnityCheckDefinition(check)
  ) {
    return {
      ok: false,
      error:
        "check is not a valid UnityCheckDefinition (requires id, name, applies_to, spec). Call get_check_schema for the schema and a worked example.",
    };
  }
  if (typeof model !== "object" || model === null || Array.isArray(model)) {
    return { ok: false, error: "model must be a JSON object." };
  }

  const m = model as Record<string, unknown>;
  const analysis =
    typeof m.analysis === "object" && m.analysis !== null
      ? (m.analysis as Record<string, unknown>)
      : (m.analysis = {} as Record<string, unknown>);
  const checks = Array.isArray(analysis.unity_checks)
    ? (analysis.unity_checks as unknown[])
    : (analysis.unity_checks = [] as unknown[]);
  // Appended, a check resent to narrow it left two checks under one id, and a
  // verdict reason naming that id could mean either.
  const id = check.id;
  if (typeof id !== "string" || id === "") {
    return {
      ok: false,
      error:
        "check.id must be a non-empty string: results and verdict reasons name the check by it.",
    };
  }
  const same = (c: unknown) =>
    typeof c === "object" && c !== null && (c as { id?: unknown }).id === id;
  const at = checks.findIndex(same);
  if (at < 0) {
    checks.push(check);
    return { ok: true, model: m };
  }
  // A model that already held the id twice keeps one check under it.
  analysis.unity_checks = checks.flatMap((c, i) =>
    i === at ? [check] : same(c) ? [] : [c],
  );
  return { ok: true, model: m, replaced: id };
}
