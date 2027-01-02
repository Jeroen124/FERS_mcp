// src/lib/mcpMembers.ts
// ─────────────────────────────────────────────────────────────────────────────
// Supports, member behaviour and design data behind the MCP authoring tools:
// `set_support`, `set_member`, `set_scissor_hinge` and `set_member_design`.
//
// Same contract as mcpMutations.ts — `(args) => MutationResult` — so the route
// can register all of them uniformly and tools compose (the model out of one is
// the model into the next).
//
// Nearly every guard below exists because the engine fails SILENTLY rather than
// loudly. All of these were established by solving on the 0.2.52 WASM engine:
//
//   * Member, NodalSupport, SupportCondition, MemberHinge and MemberSet have NO
//     `serde(deny_unknown_fields)`. `member_typ`, `start_hingee`, `RZZ` and
//     `buckling_length_YY` all solve fine and give you the default. So every key
//     this module writes is whitelisted, and every key it is HANDED is rejected
//     if unrecognised — "it solved" proves nothing about a field name.
//   * THERE IS NO FREE-BY-OMISSION ON A SUPPORT. Once a node references a
//     NodalSupport, any of X/Y/Z/RX/RY/RZ that is absent or null is FIXED, not
//     free (the OpenAPI text says the opposite; the solver's dense path does
//     `.unwrap_or(true)` on is_fixed). Verified: a support of literally
//     {"id":1} gives an encastre beam. So all six are always written out.
//     `warping_condition` is the sole exception — absent there really is free.
//   * MemberHinge is a TRISTATE: null = RIGID, 0.0 = FULLY RELEASED, positive =
//     a spring. Conflating null and 0.0 turns a moment connection into a pin.
//   * A one-way (PositiveOnly/NegativeOnly) support has two hard prerequisites
//     the engine rejects at validation time, plus one that is SILENT: the
//     release tolerance is 0.5·axial_slack in N, so a coarse
//     axial_slack leaves the DOF engaged AND still reports its reaction as 0 —
//     the printed reactions then do not sum to the applied load.
//     (The Tension/Compression prerequisite was removed in engine 0.2.65.)
//   * Tension/Compression drop-out is governed by the same axial_slack.
// ─────────────────────────────────────────────────────────────────────────────

import {
  parseModel,
  parseJsonArg,
  coerceNumber,
  listOf,
  nextId,
  spanLoadsOn,
  CABLE_SPAN_LOAD,
  type MutationResult,
} from "~/lib/mcpMutations";
import { looseEnds } from "~/lib/geometry";
import { idRanges } from "~/lib/idRanges";
import { freeEndsIn, linesOf } from "~/lib/memberLines";
import { getMemberSets } from "~/lib/modelTree";
import { withEndsOfToday } from "~/lib/olderModels";
import { parseReleaseAxes, withSchemaVersionAtLeast } from "~/lib/releaseAxes";
import { assignScissorHinge, clearScissorHinge } from "~/lib/scissorHingeOps";
import { springTexts, springUnit } from "~/lib/springUnits";
import { supportsIn } from "~/lib/straightRuns";
import { restraintsTurned, turnRestraints } from "~/lib/turnedRestraints";
import type FERS from "~/types/extendedFERS";

// The FERS document is a deep, partly-open JSON tree whose shape varies with the
// engine version; mcpMutations.ts uses the same escape hatch for the same reason.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

const fail = (error: string): MutationResult => ({ ok: false, error });

/** `model.model`, created if absent. */
function modelOf(doc: Doc): Doc {
  if (!doc.model || typeof doc.model !== "object") doc.model = {};
  return doc.model as Doc;
}

/** `analysis`, created if absent. */
function analysisOf(doc: Doc): Doc {
  if (!doc.analysis || typeof doc.analysis !== "object") doc.analysis = {};
  return doc.analysis as Doc;
}

/**
 * `analysis.options`, seeded when absent with the five fields AnalysisOptions
 * requires and has no serde default for — writing a lone `axial_slack` into a
 * fresh object would otherwise turn a solvable model into `missing field
 * solve_loadcases`. Mirrors REQUIRED_OPTION_DEFAULTS in mcpMutations.ts.
 */
function optionsOf(doc: Doc): Doc {
  const analysis = analysisOf(doc);
  if (!analysis.options || typeof analysis.options !== "object") {
    analysis.options = {
      solve_loadcases: true,
      tolerance: 1e-6,
      max_iterations: 30,
      dimensionality: "3D",
      order: "LINEAR",
      rigid_strategy: "RigidMember",
    };
  }
  return analysis.options as Doc;
}

function nodesOf(doc: Doc): Doc[] {
  const arr = modelOf(doc).nodes;
  return Array.isArray(arr) ? (arr as Doc[]) : [];
}

function membersOf(doc: Doc): Doc[] {
  const arr = modelOf(doc).members;
  return Array.isArray(arr) ? (arr as Doc[]) : [];
}

/** "true"/"false" strings included, because MCP clients send both. */
function truthy(v: unknown, dflt: boolean): boolean {
  if (v == null || v === "") return dflt;
  if (v === "false" || v === "0") return false;
  return Boolean(v);
}

/**
 * The word "all" as agents send it: bare, JSON-quoted (`"\"all\""`, because the
 * field is declared as JSON) or as `["all"]`. The quoted form was read as a
 * non-numeric id until 2026-12 (eval 2026-12-13, set_member).
 */
function isAll(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const word = (v: unknown) =>
    typeof v === "string" && v.trim().toLowerCase() === "all";
  if (word(raw)) return true;
  try {
    const v: unknown = JSON.parse(raw);
    return word(v) || (Array.isArray(v) && v.length === 1 && word(v[0]));
  } catch {
    return false;
  }
}

/**
 * Parse a JSON-array-or-"all" id selector. `"all"` has to be caught before
 * JSON.parse, which would choke on the bare word.
 */
function idSelector(
  raw: unknown,
  label: string,
  everything: number[],
): { ok: true; ids: number[] } | { ok: false; error: string } {
  if (isAll(raw)) {
    return { ok: true, ids: everything };
  }
  const parsed = parseJsonArg(raw, label);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const v = parsed.value;
  if (v === undefined) return { ok: false, error: `${label} is required.` };
  const list = Array.isArray(v) ? v : [v];
  const ids: number[] = [];
  for (const x of list) {
    const n = coerceNumber(x);
    if (n === undefined || !Number.isFinite(n)) {
      return {
        ok: false,
        error: `${label} contains a non-numeric id: ${JSON.stringify(x)}.`,
      };
    }
    ids.push(Math.round(n));
  }
  if (!ids.length)
    return { ok: false, error: `${label} is empty — nothing to change.` };
  return { ok: true, ids: [...new Set(ids)] };
}

// ─── Stiffness curves ────────────────────────────────────────────────────────

const CURVE_UNDER_LINEAR_NOTE =
  "analysis.options.order is LINEAR: each load case and each combination is solved at its own load with the curve iterated to its secant, so the results do not superpose (a combination is not the sum of its load cases; results.<set>.solver_diagnostics.curve_secant_iterations marks them). Set order NONLINEAR for second-order effects as well.";

/**
 * Both curve structs DO carry `serde(deny_unknown_fields)` (unlike almost
 * everything else in the model), and the solver enforces >= 2 points, ascending
 * order and strictly positive stiffness with real errors. Validating here just
 * turns a solve-time failure into an authoring-time one with better wording.
 */
function parseCurve(
  raw: unknown,
  label: string,
  drivers: readonly string[],
): { ok: true; curve: Doc } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return {
      ok: false,
      error: `${label} must be an object like {"depends_on":"${drivers[0]}","points":[[0,1e5],[10000,1e6]],"signed":false}.`,
    };
  }
  const src = raw as Doc;
  const unknown = Object.keys(src).filter(
    (k) => !["depends_on", "points", "signed"].includes(k),
  );
  if (unknown.length) {
    return {
      ok: false,
      error: `${label}: unknown key(s) ${unknown.join(", ")}. A stiffness curve accepts exactly depends_on, points and signed (this struct is one of the few with deny_unknown_fields — the engine would hard-fail on it).`,
    };
  }
  const driver = drivers.find(
    (d) => d.toLowerCase() === String(src.depends_on ?? "").toLowerCase(),
  );
  if (!driver) {
    return {
      ok: false,
      error: `${label}.depends_on must be one of ${drivers.join(", ")} (got ${JSON.stringify(src.depends_on)}). Support curves use the GLOBAL reaction names Fx/Fy/Fz/Mx/My/Mz; member-hinge curves use the member-LOCAL names N/Vy/Vz/Mx/My/Mz. They are not interchangeable.`,
    };
  }
  if (!Array.isArray(src.points) || src.points.length < 2) {
    return {
      ok: false,
      error: `${label}.points needs at least 2 [force, stiffness] pairs.`,
    };
  }
  const points: Array<[number, number]> = [];
  for (const [i, p] of (src.points as unknown[]).entries()) {
    if (!Array.isArray(p) || p.length !== 2) {
      return {
        ok: false,
        error: `${label}.points[${i}] must be a [force, stiffness] pair.`,
      };
    }
    const f = coerceNumber(p[0]);
    const k = coerceNumber(p[1]);
    if (f === undefined || k === undefined) {
      return {
        ok: false,
        error: `${label}.points[${i}] must hold two numbers.`,
      };
    }
    if (!(k > 0)) {
      return {
        ok: false,
        error: `${label}.points[${i}] stiffness must be > 0 (got ${k}). Use the condition type, not a zero-stiffness point, to release a DOF.`,
      };
    }
    if (points.length && f <= points[points.length - 1][0]) {
      return {
        ok: false,
        error: `${label}.points must be sorted strictly ascending on the force column; points[${i}] (${f}) is not greater than the previous one.`,
      };
    }
    points.push([f, k]);
  }
  const curve: Doc = { depends_on: driver, points };
  if (src.signed !== undefined && src.signed !== null)
    curve.signed = truthy(src.signed, false);
  return { ok: true, curve };
}

// ═════════════════════════════════════════════════════════════════════════════
// set_support
// ═════════════════════════════════════════════════════════════════════════════

const DOFS = ["X", "Y", "Z", "RX", "RY", "RZ"] as const;
type Dof = (typeof DOFS)[number];

const CONDITION_ALIASES: Record<string, string> = {
  fixed: "Fixed",
  free: "Free",
  spring: "Spring",
  positiveonly: "PositiveOnly",
  negativeonly: "NegativeOnly",
  // The engine also accepts "StiffnessCurve" as a condition type, but a curve
  // only ever behaves as a spring, so it is normalised to the canonical name.
  stiffnesscurve: "Spring",
};

/** Canonicalise a condition name. The engine rejects "fixed" and "positive_only". */
function condType(v: unknown): string | undefined {
  if (v == null || v === "") return undefined;
  const key = String(v)
    .toLowerCase()
    .replace(/[\s_-]/g, "");
  return CONDITION_ALIASES[key];
}

const holding = (...fixed: Dof[]) =>
  Object.fromEntries(
    DOFS.map((d) => [d, fixed.includes(d) ? "Fixed" : "Free"]),
  ) as Record<Dof, string>;

const SUPPORT_PRESETS: Record<string, Record<Dof, string>> = {
  fixed: {
    X: "Fixed",
    Y: "Fixed",
    Z: "Fixed",
    RX: "Fixed",
    RY: "Fixed",
    RZ: "Fixed",
  },
  pinned: {
    X: "Fixed",
    Y: "Fixed",
    Z: "Fixed",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  },
  free: { X: "Free", Y: "Free", Z: "Free", RX: "Free", RY: "Free", RZ: "Free" },
  roller_y: {
    X: "Free",
    Y: "Fixed",
    Z: "Free",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  },
  roller_x: {
    X: "Fixed",
    Y: "Free",
    Z: "Free",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  },
  roller_z: {
    X: "Free",
    Y: "Free",
    Z: "Fixed",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  },
  // The names build_model shares. roller_* above keeps its meaning here
  // (holds_*); build_model's roller_* is slides_*.
  holds_x: holding("X"),
  holds_y: holding("Y"),
  holds_z: holding("Z"),
  slides_x: holding("Y", "Z"),
  slides_y: holding("X", "Z"),
  slides_z: holding("X", "Y"),
  ground_contact_y: {
    X: "Fixed",
    Y: "PositiveOnly",
    Z: "Fixed",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  },
};

const ONE_WAY = new Set(["PositiveOnly", "NegativeOnly"]);

/**
 * The one-way release tolerance is max(0.5·axial_slack, 1e-9) in N, also in a
 * model in kN or kip (measured on engine 0.2.152).
 * SDK-built models carried axial_slack = 500 N until FERS 0.2.39, which is already
 * coarse enough to matter; at 1e6 a 12.5 kN prop reaction never releases at all.
 */
const ONE_WAY_AXIAL_SLACK = 1e-3;

export interface SetSupportArgs {
  model: unknown;
  node_ids: unknown;
  support_id?: unknown;
  preset?: unknown;
  X?: unknown;
  Y?: unknown;
  Z?: unknown;
  RX?: unknown;
  RY?: unknown;
  RZ?: unknown;
  warping?: unknown;
  X_stiffness?: unknown;
  Y_stiffness?: unknown;
  Z_stiffness?: unknown;
  RX_stiffness?: unknown;
  RY_stiffness?: unknown;
  RZ_stiffness?: unknown;
  warping_stiffness?: unknown;
  stiffness_curves?: unknown;
  classification?: unknown;
  keep_axial_slack?: unknown;
}

export const SET_SUPPORT_TOOL_DOC = `Write a nodal support (boundary condition) and point one or more nodes at it: creates or overwrites an entry in model.nodal_supports and sets node.nodal_support on every node you name.

All 7 DOFs are set independently, in the GLOBAL frame: X/Y/Z (translations), RX/RY/RZ (rotations about the global axes) and warping (the 7th DOF, only live when analysis.options.include_warping is true and the section has i_w). Condition types are case-sensitive: Fixed (rigid), Free (no restraint), Spring (needs the matching <DOF>_stiffness > 0, in the model's own units: force/length for translations, force*length/rad for rotations, force*length^2/rad for warping), PositiveOnly (one-way: may only push in the +global direction, i.e. lift-off) and NegativeOnly (the mirror image). A one-way condition may also carry a <DOF>_stiffness, the bedding stiffness it acts through while in contact. Released, it is free regardless.

THERE IS NO "FREE BY OMISSION". Once a node references a support, any DOF you leave out is treated by the solver as FULLY FIXED: a support of literally {"id":1} is an encastre. This tool therefore always writes all six translation/rotation conditions explicitly, and anything you do not name is written as Free. Use \`preset\` to fill them in one go: fixed (encastre), pinned (X/Y/Z fixed, rotations free), free, holds_x/holds_y/holds_z (ONLY that translation fixed, everything else free), slides_x/slides_y/slides_z (free along that axis, the other two translations fixed; roller_x|y|z means holds_* here but slides_* in build_model, so use the new names), ground_contact_y (X/Z fixed, Y PositiveOnly, rotations free — a base plate that can lift off). Per-DOF fields are applied on top of the preset. Warping is the one exception: leaving it out really does mean free.

ONE-WAY SUPPORTS have a prerequisite this tool checks for you: analysis.options.rigid_strategy must be RigidMember (LinearMpc is a hard validation error). Tension/Compression members are fine alongside them. There is also a SILENT one: the release tolerance is 0.5*axial_slack in N in every model, so a coarse axial_slack leaves the DOF engaged while still reporting its reaction as 0, and the printed reactions stop summing to the applied load. This tool lowers axial_slack to 1e-3 when it writes a one-way condition (set keep_axial_slack to skip that). Beware that a support which lifts off can leave the structure unrestrained, and that a one-way support can break an eigen solve if the model also has a modal or buckling block.

Reactions use ONE SIGN CONVENTION for every support type: each row is the force the support applies to the structure, so they sum against the applied load. A stiffness curve (stiffness_curves) makes the spring load-dependent and forces the DOF to Spring. Under a LINEAR order each load case and combination is solved at its own load with the curve iterated to its secant, so results do not superpose: a combination is not the sum of its load cases. NONLINEAR adds second-order effects on top. Its driver (depends_on) is a reaction component of this support, by its size unless signed is true.`;

/** Of a set that ends free, the checks count a support on its way only where the set names it. */
function holdsToName(data: FERS, nodes: number[]): string[] {
  const { endsOf, isStraight } = linesOf(data);
  const { endsBeam } = supportsIn(data);
  const endsFree = freeEndsIn(data);
  return getMemberSets(data).flatMap((set) => {
    const ids = set.member_ids ?? [];
    if (ids.length < 2 || set.ltb_length != null) return [];
    if (!isStraight(ids) || !endsFree(ids)) return [];
    const ends = endsOf(ids);
    const tips = looseEnds(ends);
    const named = set.buckling_restraints ?? [];
    const missing = [...new Set(ends.flat())].filter(
      (node) =>
        !tips.includes(node) &&
        ends.some(
          ([a, b]) =>
            (a === node && endsBeam(a, b)) || (b === node && endsBeam(b, a)),
        ) &&
        !named.some((r) => r.node_id === node && r.restrains_torsion),
    );
    if (!missing.some((node) => nodes.includes(node))) return [];
    const buckling_restraints = [
      ...named.map((r) =>
        missing.includes(r.node_id) ? { ...r, restrains_torsion: true } : r,
      ),
      ...missing
        .filter((node) => !named.some((r) => r.node_id === node))
        .map((node_id) => ({ node_id, restrains_torsion: true })),
    ];
    return [
      `Member set ${set.id} ends free. Along such a set the lateral-torsional buckling check counts a support only where the set names it: set_member_design ${JSON.stringify({ member_set_ids: [set.id], buckling_restraints })}.`,
    ];
  });
}

export function setSupport(args: SetSupportArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  // First what an older version held; a hold asked for here is meant.
  const doc = withEndsOfToday(parsed.model);
  const nodes = nodesOf(doc);
  if (!nodes.length)
    return fail("This model has no nodes, so there is nothing to support.");

  const nodeIds = idSelector(
    args.node_ids,
    "node_ids",
    nodes.map((n) => Number(n.id)),
  );
  if (!nodeIds.ok) return fail(nodeIds.error);
  const known = new Set(nodes.map((n) => Number(n.id)));
  const missing = nodeIds.ids.filter((id) => !known.has(id));
  if (missing.length) {
    return fail(
      `node_ids ${missing.join(", ")} do not exist in this model (defined: ${[...known].sort((a, b) => a - b).join(", ")}).`,
    );
  }

  // ── conditions: preset first, per-DOF fields on top ──
  const conditions: Record<Dof, string> = {
    X: "Free",
    Y: "Free",
    Z: "Free",
    RX: "Free",
    RY: "Free",
    RZ: "Free",
  };
  if (args.preset != null && args.preset !== "") {
    const key = String(args.preset).toLowerCase().replace(/[\s-]/g, "_");
    const preset = SUPPORT_PRESETS[key];
    if (!preset) {
      return fail(
        `preset "${String(args.preset)}" is not known. Use one of: ${Object.keys(SUPPORT_PRESETS).join(", ")}.`,
      );
    }
    Object.assign(conditions, preset);
  }
  const named: Dof[] = [];
  for (const dof of DOFS) {
    const raw = args[dof];
    if (raw == null || raw === "") continue;
    const t = condType(raw);
    if (!t) {
      return fail(
        `${dof} must be one of Fixed, Free, Spring, PositiveOnly, NegativeOnly (got ${JSON.stringify(raw)}).`,
      );
    }
    conditions[dof] = t;
    named.push(dof);
  }

  let warpingType =
    args.warping == null || args.warping === ""
      ? undefined
      : condType(args.warping);
  if (args.warping != null && args.warping !== "" && !warpingType) {
    return fail(
      `warping must be one of Fixed, Free, Spring, PositiveOnly, NegativeOnly (got ${JSON.stringify(args.warping)}).`,
    );
  }

  const notes: string[] = [];
  if (doc.model !== parsed.model.model)
    notes.push(
      "An older version of FERS kept the ends of this beam or truss from turning sideways. RY is Free now on its supports that do not clamp it, before what this call sets.",
    );

  // ── stiffness curves ──
  const curves: Partial<Record<Dof | "warping", Doc>> = {};
  const curveArg = parseJsonArg(args.stiffness_curves, "stiffness_curves");
  if (!curveArg.ok) return fail(curveArg.error);
  if (curveArg.value != null) {
    if (typeof curveArg.value !== "object" || Array.isArray(curveArg.value)) {
      return fail(
        'stiffness_curves must be a JSON object keyed by DOF, e.g. {"Y":{"depends_on":"Fy","points":[[0,1e5],[10000,1e6]]}}.',
      );
    }
    for (const [rawDof, rawCurve] of Object.entries(curveArg.value as Doc)) {
      const dof = ([...DOFS] as string[]).includes(rawDof.toUpperCase())
        ? (rawDof.toUpperCase() as Dof)
        : rawDof.toLowerCase() === "warping"
          ? ("warping" as const)
          : undefined;
      if (!dof) {
        return fail(
          `stiffness_curves key "${rawDof}" is not a DOF. Use X, Y, Z, RX, RY, RZ or warping.`,
        );
      }
      const c = parseCurve(rawCurve, `stiffness_curves.${rawDof}`, [
        "Fx",
        "Fy",
        "Fz",
        "Mx",
        "My",
        "Mz",
      ]);
      if (!c.ok) return fail(c.error);
      curves[dof] = c.curve;
      // A curve works on a Spring condition only. Engines up to 0.2.101 read
      // one on Fixed as dead weight (dy = -3.6e-16 instead of the spring
      // displacement) and on a one-way type as a support that never lifts off;
      // 0.2.102 refuses it. The warping DOF is no exception.
      const asked =
        dof === "warping"
          ? warpingType
          : named.includes(dof)
            ? conditions[dof]
            : undefined;
      if (asked && asked !== "Spring") {
        notes.push(
          `${dof} was "${asked}"; its stiffness curve makes it a Spring, the only condition type a curve works on.`,
        );
      }
      if (dof === "warping") warpingType = "Spring";
      else conditions[dof] = "Spring";
    }
  }

  // ── spring stiffnesses ──
  const stiffness: Partial<Record<Dof | "warping", number>> = {};
  const stiffnessArg = (dof: Dof | "warping"): unknown =>
    ({
      X: args.X_stiffness,
      Y: args.Y_stiffness,
      Z: args.Z_stiffness,
      RX: args.RX_stiffness,
      RY: args.RY_stiffness,
      RZ: args.RZ_stiffness,
      warping: args.warping_stiffness,
    })[dof];
  for (const dof of [...DOFS, "warping"] as Array<Dof | "warping">) {
    const type = dof === "warping" ? warpingType : conditions[dof];
    const k = coerceNumber(stiffnessArg(dof));
    if (type === "Spring" && curves[dof] === undefined) {
      if (k === undefined || !(k > 0)) {
        return fail(
          `${dof} is "Spring" but ${dof}_stiffness is missing or not > 0. The solver fails with "Support <id> displacement ${dof} is Spring but stiffness is missing." Units: force/length for X/Y/Z, force*length/rad for RX/RY/RZ; ${springUnit(dof, doc)} in this model.`,
        );
      }
      stiffness[dof] = k;
    } else if (k !== undefined && type !== "Spring") {
      notes.push(
        `${dof}_stiffness was given but ${dof} is "${type ?? "Free"}" — the stiffness is ignored unless the condition type is Spring.`,
      );
    }
  }

  // ── build the record ──
  const condition = (dof: Dof | "warping", type: string): Doc => {
    const rec: Doc = {
      condition_type: type,
      stiffness: stiffness[dof] ?? null,
    };
    if (curves[dof]) rec.stiffness_curve = curves[dof];
    return rec;
  };
  const support: Doc = {
    classification:
      args.classification == null ? null : String(args.classification),
  };
  // All six ALWAYS written: an absent DOF is read as FIXED, not free.
  for (const dof of DOFS) support[dof] = condition(dof, conditions[dof]);
  support.warping_condition = warpingType
    ? condition("warping", warpingType)
    : null;

  const supports = listOf(modelOf(doc), "nodal_supports");
  const wanted = coerceNumber(args.support_id);
  let id: number;
  let overwrote = false;
  if (wanted !== undefined) {
    id = Math.round(wanted);
    const at = supports.findIndex((s) => Number(s?.id) === id);
    if (at >= 0) {
      supports[at] = { id, ...support };
      overwrote = true;
    } else {
      supports.push({ id, ...support });
    }
  } else {
    id = nextId(supports);
    supports.push({ id, ...support });
  }
  for (const n of nodes)
    if (nodeIds.ids.includes(Number(n.id))) n.nodal_support = id;

  const heldInChecks = nodeIds.ids.filter((node) =>
    listOf(modelOf(doc), "member_sets").some((set) =>
      listOf(set, "buckling_restraints").some(
        (r) => Number(r.node_id) === node,
      ),
    ),
  );
  if (heldInChecks.length && DOFS.some((d) => conditions[d] === "Free"))
    notes.push(
      `The buckling checks still count node${heldInChecks.length > 1 ? "s" : ""} ${idRanges(heldInChecks)} as held (buckling_restraints of the member set), whatever this support leaves free. set_member_design changes that.`,
    );

  notes.push(...holdsToName(doc as FERS, nodeIds.ids));

  // ── one-way prerequisites ──
  const oneWayDofs = DOFS.filter((d) => ONE_WAY.has(conditions[d]));
  const options = optionsOf(doc);
  let loweredFrom: number | undefined;
  if (oneWayDofs.length) {
    const strategy = String(options.rigid_strategy ?? "")
      .toLowerCase()
      .replace(/[\s_-]/g, "");
    if (strategy && strategy !== "rigidmember") {
      return fail(
        `This model has analysis.options.rigid_strategy = "${String(options.rigid_strategy)}", and one-way supports (${oneWayDofs.join(", ")} = PositiveOnly/NegativeOnly) are ONLY supported with RigidMember: the solve is rejected with "one-way supports (PositiveOnly/NegativeOnly) are only supported with the RigidMember rigid strategy, not LinearMpc". Call set_analysis with options {"rigid_strategy":"RigidMember"} first (note the SCREAMING_SNAKE spelling RIGID_MEMBER is rejected by the engine), then retry.`,
      );
    }
    if (!strategy) options.rigid_strategy = "RigidMember";
    // A one-way support alongside a Tension/Compression member used to be
    // refused here, because the engine refused it at validation: its contact
    // release check composed the deciding reaction as though every member were
    // active, so a slack tie contributed a wrench the solve had not produced.
    // Engine 0.2.65 stashes the converged member active map and reads it, so
    // the two active sets coexist and the validation arm is gone. This check
    // went with it -- it was a mirror of the engine's, not a rule of its own.
    const slack = coerceNumber(options.axial_slack);
    if (
      !truthy(args.keep_axial_slack, false) &&
      slack !== undefined &&
      slack > ONE_WAY_AXIAL_SLACK
    ) {
      loweredFrom = slack;
      options.axial_slack = ONE_WAY_AXIAL_SLACK;
      notes.push(
        `analysis.options.axial_slack lowered from ${slack} to ${ONE_WAY_AXIAL_SLACK}: the one-way release tolerance is 0.5*axial_slack in N, whatever the model's force unit, so at ${slack} the DOF would silently never release while its reaction was still reported as 0 — reactions would stop summing to the applied load. Pass keep_axial_slack to override.`,
      );
    }
    const analysis = analysisOf(doc);
    if (analysis.modal || analysis.buckling) {
      notes.push(
        'This model also has a modal/buckling block. A one-way support can kill the eigen solve ("reduced K* lost positive-definiteness") — clear that block with set_analysis if the solve fails.',
      );
    }
    notes.push(
      "Sanity-check the solved reactions: if a one-way support lifts off and nothing else restrains that direction the structure becomes a mechanism, which surfaces as a hard solver panic rather than a clean error.",
    );
  }

  if (
    curveArg.value != null &&
    String(options.order ?? "").toLowerCase() !== "nonlinear"
  )
    notes.push(CURVE_UNDER_LINEAR_NOTE);

  const unnamed = DOFS.filter(
    (d) => !named.includes(d) && conditions[d] === "Free",
  );
  const springs = springTexts({ ...stiffness, ...curves }, doc);
  return {
    ok: true,
    model: doc,
    info: {
      support_id: id,
      overwrote_existing: overwrote,
      nodes: nodeIds.ids,
      holds:
        DOFS.filter((d) => conditions[d] !== "Free").join(" ") || "nothing",
      conditions: DOFS.reduce<Record<string, string>>((acc, d) => {
        acc[d] =
          conditions[d] +
          (stiffness[d] !== undefined ? ` (k=${stiffness[d]})` : "");
        return acc;
      }, {}),
      warping:
        warpingType ??
        "Free (absent — the only DOF where absent really is free)",
      ...(springs ? { springs } : {}),
      ...(unnamed.length
        ? {
            written_free: `${unnamed.join(", ")} were not named, so they were written explicitly as Free. Had they been left absent the solver would have treated them as FIXED.`,
          }
        : {}),
      ...(loweredFrom !== undefined
        ? { axial_slack_lowered_from: loweredFrom }
        : {}),
      ...(notes.length ? { warnings: notes } : {}),
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// set_member
// ═════════════════════════════════════════════════════════════════════════════

const MEMBER_TYPES = [
  "Normal",
  "Truss",
  "Tension",
  "Compression",
  "Rigid",
  "Cable",
] as const;

/** Release DOF -> MemberHinge field. Keys are member-LOCAL. */
const RELEASE_FIELDS: Record<string, string> = {
  vx: "translational_release_vx",
  vy: "translational_release_vy",
  vz: "translational_release_vz",
  mx: "rotational_release_mx",
  my: "rotational_release_my",
  mz: "rotational_release_mz",
  warp: "rotational_release_warp",
};

/** Only these six have a curve slot — `warp` has no member-end force to drive one. */
const CURVE_FIELDS: Record<string, string> = {
  vx: "stiffness_curve_vx",
  vy: "stiffness_curve_vy",
  vz: "stiffness_curve_vz",
  mx: "stiffness_curve_mx",
  my: "stiffness_curve_my",
  mz: "stiffness_curve_mz",
};

const CAPACITY_FIELDS = [
  "max_tension_vx",
  "max_tension_vy",
  "max_tension_vz",
  "max_moment_mx",
  "max_moment_my",
  "max_moment_mz",
  "max_bimoment_warp",
];

const ROTATIONAL_DOFS = ["mx", "my", "mz", "warp"];

const CLEAR_WORDS = new Set(["null", "none", "clear", "remove", "rigid"]);

/** A parsed release: the hinge record plus which DOFs it fully releases. */
interface Release {
  hinge: Doc;
  released: string[];
}

function parseRelease(
  raw: unknown,
  label: string,
):
  | { ok: true; value: Release | null | undefined }
  | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  if (typeof raw === "string" && CLEAR_WORDS.has(raw.trim().toLowerCase())) {
    return { ok: true, value: null }; // explicit "make this end rigid again"
  }
  const parsed = parseJsonArg(raw, label);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value === null) return { ok: true, value: null };
  if (
    !parsed.value ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return {
      ok: false,
      error: `${label} must be a JSON object like {"mz":0.0} (0.0 = fully released, a positive number = a rotational spring), or "rigid" to clear the release.`,
    };
  }
  const src = parsed.value as Doc;

  // Every one of the six primary release fields must be PRESENT on the wire
  // (they are Option but not serde(default)), and null means RIGID — so the
  // record is always built from a complete null template.
  const hinge: Doc = { hinge_type: "" };
  for (const field of Object.values(RELEASE_FIELDS)) hinge[field] = null;
  for (const field of CAPACITY_FIELDS) hinge[field] = null;

  const released: string[] = [];
  for (const [key, value] of Object.entries(src)) {
    const dof = key
      .toLowerCase()
      .replace(/^(translational|rotational)_release_/, "");
    if (key === "hinge_type") {
      hinge.hinge_type = String(value ?? "");
      continue;
    }
    if (key === "rotation_axes") {
      const axes = parseReleaseAxes(value, `${label}.rotation_axes`);
      if (!axes.ok) return { ok: false, error: axes.error };
      // Local is the default and is not written.
      if (axes.value !== "Local") hinge.rotation_axes = axes.value;
      continue;
    }
    if (key === "curves") {
      if (!value || typeof value !== "object" || Array.isArray(value)) {
        return {
          ok: false,
          error: `${label}.curves must be an object keyed by release DOF.`,
        };
      }
      for (const [curveDof, curve] of Object.entries(value as Doc)) {
        const d = curveDof.toLowerCase();
        if (!CURVE_FIELDS[d]) {
          return {
            ok: false,
            error: `${label}.curves."${curveDof}" is not curve-capable. Valid: ${Object.keys(CURVE_FIELDS).join(", ")} (warp has no member-end force slot, so it cannot drive a curve).`,
          };
        }
        const c = parseCurve(curve, `${label}.curves.${curveDof}`, [
          "N",
          "Vy",
          "Vz",
          "Mx",
          "My",
          "Mz",
        ]);
        if (!c.ok) return { ok: false, error: c.error };
        hinge[CURVE_FIELDS[d]] = c.curve;
      }
      continue;
    }
    if (!RELEASE_FIELDS[dof]) {
      return {
        ok: false,
        error: `${label}: "${key}" is not a release DOF. Valid: ${Object.keys(RELEASE_FIELDS).join(", ")} (plus hinge_type, curves and rotation_axes). MemberHinge has no deny_unknown_fields, so a typo here would be SILENTLY DROPPED by the solver and the end would stay rigid — hence the hard error.`,
      };
    }
    if (value === null) {
      hinge[RELEASE_FIELDS[dof]] = null; // rigid
      continue;
    }
    if (typeof value === "string") {
      const word = value.trim().toLowerCase();
      if (["rigid", "fixed"].includes(word)) {
        hinge[RELEASE_FIELDS[dof]] = null;
        continue;
      }
      if (["free", "release", "released", "pinned"].includes(word)) {
        hinge[RELEASE_FIELDS[dof]] = 0.0;
        released.push(dof);
        continue;
      }
    }
    const n = coerceNumber(value);
    if (n === undefined) {
      return {
        ok: false,
        error: `${label}.${key} must be null (RIGID), 0.0 (FULLY RELEASED) or a positive spring stiffness — got ${JSON.stringify(value)}.`,
      };
    }
    // <= 0 is a full release; normalise to exactly 0.0 so the model round-trips.
    hinge[RELEASE_FIELDS[dof]] = n > 0 ? n : 0.0;
    if (!(n > 0)) released.push(dof);
  }
  return { ok: true, value: { hinge, released } };
}

function parseOffset(
  raw: unknown,
  label: string,
): { ok: true; value: Doc | null | undefined } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  if (typeof raw === "string" && CLEAR_WORDS.has(raw.trim().toLowerCase())) {
    return { ok: true, value: null };
  }
  const parsed = parseJsonArg(raw, label);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value === null) return { ok: true, value: null };
  if (
    !parsed.value ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return {
      ok: false,
      error: `${label} must be an object like {"X":0,"Y":0.2,"Z":0} (GLOBAL frame, model length units), or null to remove the offset.`,
    };
  }
  const out: Doc = { X: 0, Y: 0, Z: 0 };
  for (const [key, value] of Object.entries(parsed.value as Doc)) {
    const axis = key.toUpperCase();
    if (!["X", "Y", "Z"].includes(axis)) {
      return {
        ok: false,
        error: `${label}: "${key}" is not an offset component. MemberEndOffset is one of the few deny_unknown_fields structs — only X, Y and Z are accepted, and anything else is a hard JSON error at solve time.`,
      };
    }
    const n = coerceNumber(value);
    if (n === undefined)
      return { ok: false, error: `${label}.${key} must be a number.` };
    out[axis] = n;
  }
  return { ok: true, value: out };
}

export interface SetMemberArgs {
  model: unknown;
  member_ids: unknown;
  member_type?: unknown;
  start_release?: unknown;
  end_release?: unknown;
  start_offset?: unknown;
  end_offset?: unknown;
  rotation_angle_deg?: unknown;
  mirror?: unknown;
  pretension?: unknown;
  unstretched_length?: unknown;
  keep_axial_slack?: unknown;
}

export const SET_MEMBER_TOOL_DOC = `Set structural behaviour on one or more existing members: element type, end releases (hinges), rigid end offsets, cross-section rotation/mirroring and cable parameters. Mutates model.members (and model.member_hinges when a release is authored) and returns the model.

member_type: Normal (full 6-DOF beam), Truss (hinged at both ends: no moment there), Tension (tie that drops out in compression), Compression (strut that drops out in tension), Rigid (near-rigid link; produces NO entry in results.member_results at all) or Cable (analytic elastic catenary; forces the whole solve onto the nonlinear path and only sags when analysis.options.enable_self_weight is true). Tension/Compression drop-out is governed by analysis.options.axial_slack, in N in every model — a member switches off when its axial force passes 0.5*axial_slack on the wrong side — so this tool lowers it to 1e-3 when it writes one (set keep_axial_slack to skip). With a coarse axial_slack the member never drops out and quietly behaves like a plain Truss. To build a truss use member_type Truss: two double-hinged Normal members meeting at a free node are refused.

END RELEASES ARE A TRISTATE and that is the whole point: for each release DOF, null (or simply not naming it) = RIGID, 0.0 = FULLY RELEASED, and a positive number = a spring of that stiffness in the model's own units (force/length for vx/vy/vz, force*length/rad for mx/my/mz, force*length^2/rad for warp). Release DOFs are in the MEMBER LOCAL frame. On an encastre beam, mz 0.0 at both ends gives exactly the simply supported wL^2/8. Each release object fully defines that end's hinge — DOFs you do not name are written as rigid — and passing "rigid" clears the release. A rotational release is rejected when it would leave a node with NO rotational stiffness at all: a dead-end node (no other member frames in and the support does not restrain it, so it turns freely already) or a node where every member meeting there releases the same DOF (leave one end rigid). A plain pinned support does NOT hold a warp release: an absent warping_condition is free, unlike an absent RX/RY/RZ. Releasing the same vx, vy, vz or mx at BOTH ends of one member is refused outright: that one is singular at the element level, while my/mz/warp at both ends is an ordinary pin-pin beam.

A release object may also carry rotation_axes: "Global" or {"User":{"x":[...],"y":[...]}} takes mx/my/mz, their curves and their moment-rotation diagrams about those axes instead of the member's own — a beam at an angle in plan, pinned about the axis of the girder it hangs from, needs {"mx":0.0,"rotation_axes":"Global"}. A user frame's first axis runs along x and its second along y made square to it. Translations stay member-local, member results stay in member axes, and the axes stay fixed in space on the corotational path.

MemberHinge's capacity fields (max_tension_*, max_moment_*, max_bimoment_warp) are NOT enforced by the solver, so they make no yielding hinge; this tool does not write them.

Offsets (start_offset/end_offset) are rigid arms between the node and the member work point in the GLOBAL frame, in model length units. rotation_angle_deg rolls the cross-section about the member axis in DEGREES, not radians: on a vertical column FERS builds the local frame from global Z, so sway along global X is resisted by the WEAK axis i_y unless you rotate 90 degrees (13.8x too flexible on a cantilever column, with no warning). pretension is valid ONLY on Cable/Tension/Compression (a hard validation error elsewhere); a tie with one still goes slack; unstretched_length only does anything on a Cable and is silently ignored everywhere else. Sign convention for reading results back: local_start_forces.fx is COMPRESSION-POSITIVE.`;

export function setMember(args: SetMemberArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const doc = parsed.model;
  const members = membersOf(doc);
  if (!members.length) return fail("This model has no members.");

  const selection = idSelector(
    args.member_ids,
    "member_ids",
    members.map((m) => Number(m.id)),
  );
  if (!selection.ok) return fail(selection.error);
  const byId = new Map(members.map((m) => [Number(m.id), m]));
  const missing = selection.ids.filter((id) => !byId.has(id));
  if (missing.length) {
    return fail(
      `member_ids ${missing.join(", ")} do not exist in this model (defined: ${[...byId.keys()].sort((a, b) => a - b).join(", ")}).`,
    );
  }
  const targets = selection.ids.map((id) => byId.get(id)!);

  // ── member_type ──
  let memberType: string | undefined;
  if (args.member_type != null && args.member_type !== "") {
    const wanted = String(args.member_type).trim().toLowerCase();
    memberType = MEMBER_TYPES.find((t) => t.toLowerCase() === wanted);
    if (!memberType) {
      return fail(
        `member_type must be one of ${MEMBER_TYPES.join(", ")} (got "${String(args.member_type)}"). The engine defines NO aliases — "truss" and "TRUSS" are hard JSON errors — so this tool normalises the case for you but the name itself must match.`,
      );
    }
  }

  const start = parseRelease(args.start_release, "start_release");
  if (!start.ok) return fail(start.error);
  const end = parseRelease(args.end_release, "end_release");
  if (!end.ok) return fail(end.error);
  const startOffset = parseOffset(args.start_offset, "start_offset");
  if (!startOffset.ok) return fail(startOffset.error);
  const endOffset = parseOffset(args.end_offset, "end_offset");
  if (!endOffset.ok) return fail(endOffset.error);

  const notes: string[] = [];

  // ── releases are meaningless (and misleading) on axial-only elements ──
  if (start.value || end.value) {
    for (const m of targets) {
      const effective = memberType ?? String(m.member_type ?? "Normal");
      if (effective !== "Normal") {
        return fail(
          `Member ${m.id} would be a "${effective}" element, and end releases only mean anything on a Normal beam element. On a Truss the rotational releases are ignored outright and a translational "spring" adds a node-to-GROUND stiffness rather than a series release (verified: no hinge, mz=0.0, vx=0.0 and vx=1e6 all give byte-identical forces). Use member_type Normal for a hinged beam, or drop the release.`,
        );
      }
    }
  }

  const rotation = coerceNumber(args.rotation_angle_deg);

  // ── releases that leave a node with no rotational stiffness at all ──
  // Every member end meeting at the node releases the same DOF and nothing else
  // restrains it. The engine solves that where the structure stands (since
  // 0.2.60), but one end left rigid is the same hinge, and says it better.
  const endsByNode = new Map<
    number,
    Array<{ m: Doc; which: "start" | "end" }>
  >();
  for (const m of members) {
    for (const which of ["start", "end"] as const) {
      const n = Number(which === "start" ? m.start_node_id : m.end_node_id);
      const list = endsByNode.get(n) ?? [];
      list.push({ m, which });
      endsByNode.set(n, list);
    }
  }
  const supportById = new Map(
    (Array.isArray(modelOf(doc).nodal_supports)
      ? (modelOf(doc).nodal_supports as Doc[])
      : []
    ).map((s) => [Number(s?.id), s]),
  );
  const nodeById = new Map(nodesOf(doc).map((n) => [Number(n.id), n]));

  /**
   * Does the node's SUPPORT hold this DOF? The two halves of the support
   * omission trap pull in opposite directions here and both are load-bearing:
   *   * X/Y/Z/RX/RY/RZ — an absent or null condition on a referenced support is
   *     read by the solver as FIXED, and Spring / PositiveOnly / NegativeOnly all
   *     assemble stiffness. Only an explicit "Free" leaves the DOF loose.
   *   * warping_condition — absent really IS free (verified: byte-identical
   *     results to an explicit Free), so `warp` needs its own lookup. A pinned
   *     support fixes RX/RY and still leaves warping free.
   */
  const restrainsDof = (nodeId: number, dof: string): boolean => {
    const node = nodeById.get(nodeId);
    const support =
      node?.nodal_support == null
        ? undefined
        : supportById.get(Number(node.nodal_support));
    if (!support) return false;
    const held = (c: unknown, absentIsFixed: boolean): boolean =>
      c == null
        ? absentIsFixed
        : String((c as Doc).condition_type ?? "") !== "Free";
    if (dof === "warp") return held(support.warping_condition, false);
    return ["RX", "RY", "RZ"].some((d) => held(support[d], true));
  };

  const hingeById = new Map(
    (Array.isArray(modelOf(doc).member_hinges)
      ? (modelOf(doc).member_hinges as Doc[])
      : []
    ).map((h) => [Number(h?.id), h]),
  );
  const targetIds = new Set(selection.ids);
  /** Is this member end fully released in `dof` once this call has been applied? */
  const releasesDof = (
    m: Doc,
    which: "start" | "end",
    dof: string,
  ): boolean => {
    const pending = which === "start" ? start.value : end.value;
    if (targetIds.has(Number(m.id)) && pending !== undefined) {
      return pending !== null && pending.released.includes(dof);
    }
    const hingeId = which === "start" ? m.start_hinge : m.end_hinge;
    if (hingeId == null) return false;
    const v = hingeById.get(Number(hingeId))?.[RELEASE_FIELDS[dof]];
    return v != null && Number(v) === 0;
  };

  /** Unit vector along a member, for the collinearity test below. */
  const axisOf = (m: Doc): [number, number, number] | undefined => {
    const a = nodeById.get(Number(m.start_node_id));
    const b = nodeById.get(Number(m.end_node_id));
    if (!a || !b) return undefined;
    const v: [number, number, number] = [
      Number(b.X) - Number(a.X),
      Number(b.Y) - Number(a.Y),
      Number(b.Z) - Number(a.Z),
    ];
    const len = Math.hypot(v[0], v[1], v[2]);
    if (!(len > 0) || !Number.isFinite(len)) return undefined;
    return [v[0] / len, v[1] / len, v[2] / len];
  };
  const rollOf = (m: Doc): number =>
    targetIds.has(Number(m.id)) && rotation !== undefined
      ? rotation
      : Number(m.rotation_angle ?? 0);

  // A plate framing into the node contributes its own rotational stiffness, so
  // no claim can be made about that node from the member graph alone.
  const plateNodes = new Set<number>();
  for (const key of ["plate_elements", "plate_surfaces"] as const) {
    const arr = modelOf(doc)[key];
    if (!Array.isArray(arr)) continue;
    for (const p of arr as Doc[]) {
      for (const list of [p?.node_ids, p?.boundary_node_ids]) {
        if (Array.isArray(list))
          for (const n of list) plateNodes.add(Number(n));
      }
    }
  }

  for (const [which, release] of [
    ["start", start.value],
    ["end", end.value],
  ] as const) {
    if (!release) continue;
    const rotations = release.released.filter((d) =>
      ROTATIONAL_DOFS.includes(d),
    );
    if (!rotations.length) continue;
    for (const m of targets) {
      const nodeId = Number(
        which === "start" ? m.start_node_id : m.end_node_id,
      );
      if (plateNodes.has(nodeId)) continue;
      const ends = endsByNode.get(nodeId) ?? [];
      // mx/my/mz live in the member LOCAL frame, so "they all released the same
      // DOF" only proves the node is unstiffened when the members share a frame:
      // collinear and with the same roll. warp is a single scalar node DOF, so
      // orientation cannot rescue it.
      const axes = ends.map((e) => axisOf(e.m));
      const rolls = ends.map((e) => rollOf(e.m));
      const sameFrame =
        ends.length === 1 ||
        (axes.every(
          (a) =>
            a &&
            axes[0] &&
            Math.abs(
              a[0] * axes[0][0] + a[1] * axes[0][1] + a[2] * axes[0][2],
            ) >
              1 - 1e-9,
        ) &&
          rolls.every((r) => r === rolls[0]));
      for (const dof of rotations) {
        if (restrainsDof(nodeId, dof)) continue;
        if (!ends.every((e) => releasesDof(e.m, e.which, dof))) continue;
        if (dof !== "warp" && !sameFrame) continue;
        const holder =
          dof === "warp"
            ? "no support fixes warping there (an ABSENT warping_condition really is free, unlike the six translation/rotation conditions)"
            : "its support does not restrain any rotation";
        if (ends.length === 1) {
          return fail(
            `Releasing ${dof} at the ${which} of member ${m.id} releases it at node ${nodeId}, which is a DEAD END: no other member frames into it and ${holder}. That end is free in ${dof} already, so the release changes nothing: leave it out. Release the other end if that is where the hinge is, add a support that restrains the node, or use member_type Truss for a pin-jointed bar.`,
          );
        }
        return fail(
          `EVERY member meeting at node ${nodeId} (member${ends.length > 1 ? "s" : ""} ${ends
            .map((e) => e.m.id)
            .join(
              ", ",
            )}) would release ${dof} there, and ${holder}. Then nothing holds ${dof === "warp" ? "the warping of the node itself" : "the rotation of the node itself, and members in one line that are hinged at their far ends too are a mechanism"}. Leave one of the ends rigid, which is the same ${dof === "warp" ? "release" : "hinge"} and gives the same forces, restrain the node with set_support, or use member_type Truss for a pin-jointed bar.`,
        );
      }
    }
  }
  // Fully releasing the SAME vx/vy/vz/mx at both ends of ONE member is fatal at
  // the ELEMENT level, however the rest of the model is restrained: the static
  // condensation of the release block has nothing left to invert. Verified to be
  // unconditional for exactly those four — my/mz/warp at both ends are ordinary
  // (that is just a pin-pin beam) and a spring at the second end is fine.
  if (start.value !== undefined || end.value !== undefined) {
    for (const m of targets) {
      const fatal = ["vx", "vy", "vz", "mx"].filter(
        (d) => releasesDof(m, "start", d) && releasesDof(m, "end", d),
      );
      if (fatal.length) {
        return fail(
          `Member ${m.id} would have ${fatal.join("/")} fully released (0.0) at BOTH ends. That leaves the element's own release block with nothing to condense, and the solve fails with "apply_end_releases_to_local_beam_k: interface block is singular" no matter how the rest of the model is supported. Release it at one end only, or give the second end a positive spring stiffness instead of 0.0. (my, mz and warp are exempt — a beam pinned in bending at both ends is perfectly normal.)`,
        );
      }
    }
  }
  if (
    start.value &&
    end.value &&
    start.value.released.includes("warp") &&
    end.value.released.includes("warp")
  ) {
    notes.push(
      "warp is fully released at both ends of the same member, which removes its warping stiffness entirely.",
    );
  }

  // ── author the hinges (one shared record per end, per call) ──
  const hinges = listOf(modelOf(doc), "member_hinges");
  let startHingeId: number | null | undefined;
  let endHingeId: number | null | undefined;
  if (start.value !== undefined) {
    startHingeId = start.value === null ? null : nextId(hinges);
    if (start.value) hinges.push({ id: startHingeId, ...start.value.hinge });
  }
  if (end.value !== undefined) {
    endHingeId = end.value === null ? null : nextId(hinges);
    if (end.value) hinges.push({ id: endHingeId, ...end.value.hinge });
  }

  if (
    rotation !== undefined &&
    rotation !== 0 &&
    Math.abs(rotation) <= 2 * Math.PI &&
    !Number.isInteger(rotation)
  ) {
    notes.push(
      `rotation_angle_deg = ${rotation} is in DEGREES, not radians — that is a rotation of well under a tenth of a right angle. If you meant a quarter turn, pass 90.`,
    );
  }
  const pretension = coerceNumber(args.pretension);
  const unstretched = coerceNumber(args.unstretched_length);

  // ── apply ──
  if (rotation !== undefined) {
    const turnedBy = new Map(
      targets.map((m) => [
        Number(m.id),
        rotation - Number(m.rotation_angle ?? 0),
      ]),
    );
    const was = getMemberSets(doc as FERS);
    const sets = turnRestraints(doc as FERS, turnedBy);
    if (sets !== was) modelOf(doc).member_sets = sets;
    const changed = sets.map((set, i) => ({
      name: set.classification ? `"${set.classification}"` : String(set.id),
      ...restraintsTurned(was[i], set),
    }));
    const swapped = changed.filter((set) => set.swapped.length > 0);
    if (swapped.length)
      notes.push(
        `The buckling restraints of member set ${swapped.map(({ name }) => name).join(", ")} hold the direction in space that they held: restrains_local_y and _z changed along with the members.`,
      );
    for (const { name, lost } of changed)
      if (lost.length)
        notes.push(
          `Member set ${name} no longer holds local y or local z alone at node ${idRanges(lost)}: only a part of the beam there was turned, or not by a quarter. Give what holds it there with set_member_design.`,
        );
  }
  const clearedPretension: number[] = [];
  for (const m of targets) {
    if (memberType !== undefined) m.member_type = memberType;
    if (startHingeId !== undefined) m.start_hinge = startHingeId;
    if (endHingeId !== undefined) m.end_hinge = endHingeId;
    if (startOffset.value !== undefined) m.start_offset = startOffset.value;
    if (endOffset.value !== undefined) m.end_offset = endOffset.value;
    if (rotation !== undefined) m.rotation_angle = rotation;
    if (args.mirror != null && args.mirror !== "")
      m.mirror = truthy(args.mirror, false);
    if (pretension !== undefined) m.pretension = pretension;
    if (unstretched !== undefined) m.unstretched_length = unstretched;

    const effective = String(m.member_type ?? "Normal");
    if (
      m.pretension != null &&
      !["Cable", "Tension", "Compression"].includes(effective)
    ) {
      if (pretension !== undefined) {
        return fail(
          `pretension is only valid on Cable, Tension and Compression members; member ${m.id} is "${effective}". The solve is rejected with "member ${m.id} has pretension but is ${effective}".`,
        );
      }
      // The type changed out from under an existing pretension: leaving it would
      // make the model unsolvable, so drop it and say so.
      m.pretension = null;
      clearedPretension.push(Number(m.id));
    }
    if (
      m.unstretched_length != null &&
      effective !== "Cable" &&
      unstretched !== undefined
    ) {
      notes.push(
        `unstretched_length on member ${m.id} ("${effective}") is silently ignored by the solver — it only does anything on a Cable, and there is no validation error to tell you.`,
      );
    }
  }
  if (clearedPretension.length) {
    notes.push(
      `pretension cleared on member(s) ${clearedPretension.join(", ")}: it is a hard validation error on Normal/Truss/Rigid, so the model would no longer solve.`,
    );
  }

  // ── analysis order ──
  const options = optionsOf(doc);
  const hasHingeCurve = [start.value, end.value].some(
    (r) =>
      r &&
      Object.keys(CURVE_FIELDS).some((d) => r.hinge[CURVE_FIELDS[d]] != null),
  );
  if (
    hasHingeCurve &&
    String(options.order ?? "").toLowerCase() !== "nonlinear"
  ) {
    notes.push(CURVE_UNDER_LINEAR_NOTE);
  }

  // ── axial_slack ──
  let loweredFrom: number | undefined;
  const hasAxialType = targets.some((m) =>
    ["Tension", "Compression"].includes(String(m.member_type)),
  );
  if (hasAxialType) {
    const slack = coerceNumber(options.axial_slack);
    if (
      !truthy(args.keep_axial_slack, false) &&
      slack !== undefined &&
      slack > ONE_WAY_AXIAL_SLACK
    ) {
      loweredFrom = slack;
      options.axial_slack = ONE_WAY_AXIAL_SLACK;
      notes.push(
        `analysis.options.axial_slack lowered from ${slack} to ${ONE_WAY_AXIAL_SLACK}: drop-out needs the axial force to pass 0.5*axial_slack in N, whatever the model's force unit, so at ${slack} the member would keep carrying force on its wrong side and behave like a plain Truss. Pass keep_axial_slack to override.`,
      );
    }
    notes.push(
      "A Tension/Compression member that has dropped out keeps 1e-10 of its axial stiffness, so its reported force is 0.000 rather than absent. A pretension is part of that force: the member drops out once the load has used it up.",
    );
  }
  if (targets.some((m) => String(m.member_type) === "Cable")) {
    if (!truthy(options.enable_self_weight, false)) {
      notes.push(
        "A Cable only sags when analysis.options.enable_self_weight is true — with self-weight off the catenary degenerates to a straight elastic bar and the sag is exactly 0.",
      );
    }
    notes.push(
      "Cables force the whole solve onto the nonlinear Newton path even when order is LINEAR, and are excluded from the generated self-weight load case (their weight is intrinsic to the catenary). With self-weight on, a cable therefore weighs in EVERY load case solved on its own: the reactions of a wind case include the cables' weight. A combination applies its factor on the self-weight case to it.",
    );
    const onSpan = spanLoadsOn(
      doc,
      targets
        .filter((m) => String(m.member_type) === "Cable")
        .map((m) => Number(m.id)),
    );
    if (onSpan.length) {
      notes.push(
        `This model will NOT solve as it stands: ${onSpan.join(", ")} sit${onSpan.length === 1 ? "s" : ""} on a Cable's span. ${CABLE_SPAN_LOAD}.`,
      );
    }
  }
  if (targets.some((m) => String(m.member_type) === "Rigid")) {
    notes.push(
      "Rigid members produce NO entry in results.member_results — reading member_results[id] for one returns undefined, not zeros.",
    );
  }
  if (args.mirror != null && args.mirror !== "" && truthy(args.mirror, false)) {
    notes.push(
      "mirror only changes an answer when the section actually has y_s/z_s != 0 AND analysis.options.include_shear_center_coupling is true; on a doubly-symmetric section it is a no-op.",
    );
  }

  const turned = [start.value, end.value].some(
    (r) => r?.hinge.rotation_axes != null,
  );
  const springsAt = (release: Release | null | undefined) =>
    release
      ? springTexts(
          Object.fromEntries(
            Object.entries(RELEASE_FIELDS).map(([dof, field]) => [
              dof,
              release.hinge[CURVE_FIELDS[dof]] ?? release.hinge[field],
            ]),
          ),
          doc,
        )
      : undefined;
  const startSprings = springsAt(start.value);
  const endSprings = springsAt(end.value);
  return {
    ok: true,
    model: turned ? withSchemaVersionAtLeast(doc, 3) : doc,
    info: {
      members: selection.ids,
      ...(memberType ? { member_type: memberType } : {}),
      ...(startHingeId !== undefined ? { start_hinge: startHingeId } : {}),
      ...(endHingeId !== undefined ? { end_hinge: endHingeId } : {}),
      ...(start.value ? { start_released: start.value.released } : {}),
      ...(end.value ? { end_released: end.value.released } : {}),
      ...(startSprings ? { start_springs: startSprings } : {}),
      ...(endSprings ? { end_springs: endSprings } : {}),
      ...(rotation !== undefined ? { rotation_angle_deg: rotation } : {}),
      ...(loweredFrom !== undefined
        ? { axial_slack_lowered_from: loweredFrom }
        : {}),
      ...(notes.length ? { warnings: notes } : {}),
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// set_scissor_hinge
// ═════════════════════════════════════════════════════════════════════════════

const SCISSOR_FIELDS: Record<string, string> = {
  tx: "translational_release_x",
  ty: "translational_release_y",
  tz: "translational_release_z",
  rx: "rotational_release_x",
  ry: "rotational_release_y",
  rz: "rotational_release_z",
};

export interface SetScissorHingeArgs {
  model: unknown;
  member_ids?: unknown;
  member_set_id?: unknown;
  releases?: unknown;
  axes?: unknown;
  at_nodes?: unknown;
  scissor_hinge_id?: unknown;
  clear?: unknown;
}

export const SET_SCISSOR_HINGE_TOOL_DOC = `Let a continuous beam turn or slide on the members it crosses (a scissor hinge), with no link member or extra node: a rail resting on beams, a bracing pair crossing at a bolt. Name the beam by member_ids (or an existing member_set_id) and give the releases. Returns the model.

releases is an object over tx, ty, tz (translations) and rx, ry, rz (rotations): 0.0 FREES that axis, a positive number is a spring between the beam and the node (in the model's units: force/length for t*, force*length/rad for r*), and an axis you do not name is HELD — the same tristate as a member hinge. {"rz":0.0} lets a beam in the XY plane turn on what it crosses; {"tx":0.0} lets it slide along X.

The hinge goes on a MEMBER SET and applies wherever one of the set's members meets a member OUTSIDE the set (or a plate). Inside the set the members stay joined to each other, so the beam stays continuous. A set holding every member meets nothing and the solver refuses it, so when no set holds exactly these members they leave their sets for a new one; info lists the sets they were taken from. at_nodes limits the hinge to those nodes of the beam (a rail that slides over its first post only); omit it for every crossing.

axes: "Global" (the default) or {"User":{"x":[...],"y":[...]}} for a frame turned in plan — the first axis runs along x, the second along y made square to it. "Local" is refused: the set's members need not share one.

Supports and nodal loads at a released node act on the members outside the set, and a node's reported displacement is theirs; the beam's own motion there is in its members' local end displacements. The solver refuses a member point load or moment exactly at a released end of the beam. In second order, a model with scissor hinges takes the corotational correction only when analysis.options.nonlinear_method is COROTATIONAL. scissor_hinge_id reuses (and with releases or axes, rewrites) one definition for several beams; clear:true takes the hinge off the beam's set.`;

/** Releases as an MCP client sends them, onto `hinge`. */
function readScissorReleases(
  raw: unknown,
  hinge: Doc,
): { ok: true } | { ok: false; error: string } {
  const parsed = parseJsonArg(raw, "releases");
  if (!parsed.ok) return parsed;
  const src = parsed.value;
  if (!src || typeof src !== "object" || Array.isArray(src)) {
    return {
      ok: false,
      error:
        'releases must be a JSON object like {"rz":0.0} (0.0 frees an axis, a positive number is a spring, an axis not named is held).',
    };
  }
  for (const [key, value] of Object.entries(src as Doc)) {
    const short = key
      .toLowerCase()
      .replace(/^translational_release_/, "t")
      .replace(/^rotational_release_/, "r");
    const field = SCISSOR_FIELDS[short];
    if (!field) {
      return {
        ok: false,
        error: `releases: "${key}" is not a scissor-hinge axis. Valid: ${Object.keys(SCISSOR_FIELDS).join(", ")}. The solver would ignore an unknown field and hold the axis, hence the hard error.`,
      };
    }
    if (value === null) {
      hinge[field] = null;
      continue;
    }
    if (typeof value === "string") {
      const word = value.trim().toLowerCase();
      if (["held", "hold", "fixed", "rigid"].includes(word)) {
        hinge[field] = null;
        continue;
      }
      if (["free", "released", "release"].includes(word)) {
        hinge[field] = 0.0;
        continue;
      }
    }
    const n = coerceNumber(value);
    if (n === undefined || n < 0) {
      return {
        ok: false,
        error: `releases.${key} must be null (HELD), 0.0 (FREE) or a positive spring stiffness — got ${JSON.stringify(value)}.`,
      };
    }
    hinge[field] = n;
  }
  return { ok: true };
}

export function setScissorHinge(args: SetScissorHingeArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const doc = parsed.model;
  const model = modelOf(doc);
  const sets = Array.isArray(model.member_sets)
    ? (model.member_sets as Doc[])
    : [];

  // ── the beam ──
  let memberIds: number[];
  let setId: number | undefined;
  if (args.member_set_id != null && args.member_set_id !== "") {
    setId = coerceNumber(args.member_set_id);
    const set = sets.find((s) => Number(s.id) === setId);
    if (!set) return fail(`No member set ${args.member_set_id} in this model.`);
    memberIds = (set.member_ids ?? []).map(Number);
  } else {
    if (isAll(args.member_ids)) {
      return fail(
        'member_ids cannot be "all": a set holding every member meets nothing outside it, so the hinge would release nothing and the solver refuses it. Name the continuous beam\'s members.',
      );
    }
    const selection = idSelector(args.member_ids, "member_ids", []);
    if (!selection.ok)
      return fail(
        `${selection.error} Name the beam by member_ids or member_set_id.`,
      );
    memberIds = selection.ids;
  }

  if (truthy(args.clear, false)) {
    const wanted = new Set(memberIds);
    const set =
      setId !== undefined
        ? sets.find((s) => Number(s.id) === setId)
        : sets.find(
            (s) =>
              (s.member_ids ?? []).length === wanted.size &&
              (s.member_ids ?? []).every((id: number) =>
                wanted.has(Number(id)),
              ),
          );
    if (!set)
      return fail(
        "No member set holds exactly these members, so there is no scissor hinge to clear.",
      );
    return {
      ok: true,
      model: clearScissorHinge(doc as FERS, Number(set.id)) as unknown as Doc,
      info: { member_set_id: Number(set.id), cleared: true },
    };
  }

  // ── the hinge definition ──
  const hinges = listOf(model, "scissor_hinges");
  let hinge: Doc;
  let rewrote = false;
  if (args.scissor_hinge_id != null && args.scissor_hinge_id !== "") {
    const id = coerceNumber(args.scissor_hinge_id);
    const found = hinges.find((h) => Number(h.id) === id);
    if (!found) {
      return fail(
        `No scissor hinge ${args.scissor_hinge_id} in this model; omit scissor_hinge_id to create one.`,
      );
    }
    hinge = found;
    rewrote = args.releases != null || args.axes != null;
  } else {
    if (args.releases == null || args.releases === "") {
      return fail(
        'releases is required for a new scissor hinge, e.g. {"rz":0.0}.',
      );
    }
    hinge = { id: nextId(hinges) };
    hinges.push(hinge);
  }
  if (args.releases != null && args.releases !== "") {
    for (const field of Object.values(SCISSOR_FIELDS)) delete hinge[field];
    const read = readScissorReleases(args.releases, hinge);
    if (!read.ok) return fail(read.error);
  }
  if (args.axes != null && args.axes !== "") {
    const raw = parseJsonArg(args.axes, "axes");
    const axes = parseReleaseAxes(
      raw.ok && raw.value !== undefined ? raw.value : args.axes,
      "axes",
    );
    if (!axes.ok) return fail(axes.error);
    if (axes.value === "Local") {
      return fail(
        'axes "Local" names no frame for a scissor hinge, since the set\'s members need not share one. Use "Global" or {"User":{"x":[...],"y":[...]}}.',
      );
    }
    if (axes.value === "Global") delete hinge.axes;
    else hinge.axes = axes.value;
  }
  if (Object.values(SCISSOR_FIELDS).every((field) => hinge[field] == null)) {
    return fail(
      "This scissor hinge holds every axis, which is a rigid joint. Free an axis with 0.0 or give it a positive spring stiffness.",
    );
  }

  // ── where it applies ──
  let nodes: number[] | null = null;
  // "all" means what leaving at_nodes out means: every joint of the beam.
  if (args.at_nodes != null && args.at_nodes !== "" && !isAll(args.at_nodes)) {
    const at = idSelector(args.at_nodes, "at_nodes", []);
    if (!at.ok) return fail(at.error);
    nodes = at.ids;
  }

  const assigned = assignScissorHinge(
    doc as FERS,
    memberIds,
    Number(hinge.id),
    nodes,
  );
  if (!assigned.ok)
    return fail(`Cannot hinge these members: ${assigned.error}.`);
  const notes: string[] = [];
  if (rewrote) {
    const sharing = ((assigned.data.model.member_sets ?? []) as Doc[])
      .filter((s) => Number(s.scissor_hinge) === Number(hinge.id))
      .map((s) => Number(s.id));
    if (sharing.length > 1) {
      notes.push(
        `Scissor hinge ${hinge.id} was rewritten, and member sets ${sharing.join(", ")} all use it.`,
      );
    }
  }
  if (assigned.takenFrom.length) {
    notes.push(
      `The members left member set(s) ${assigned.takenFrom.join(", ")} for set ${assigned.setId}; buckling lengths and design data on those sets no longer cover them.`,
    );
  }
  const springs = springTexts(
    Object.fromEntries(
      Object.entries(SCISSOR_FIELDS).map(([dof, field]) => [dof, hinge[field]]),
    ),
    doc,
  );
  return {
    ok: true,
    model: assigned.data as unknown as Doc,
    info: {
      member_set_id: assigned.setId,
      scissor_hinge_id: Number(hinge.id),
      members: memberIds,
      ...(springs ? { springs } : {}),
      ...(nodes ? { at_nodes: nodes } : {}),
      ...(assigned.takenFrom.length
        ? { taken_from_sets: assigned.takenFrom }
        : {}),
      ...(assigned.dropped.length
        ? { dropped_empty_sets: assigned.dropped }
        : {}),
      ...(notes.length ? { warnings: notes } : {}),
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// set_member_design
// ═════════════════════════════════════════════════════════════════════════════

const DESIGN_LENGTHS = [
  "buckling_length_y",
  "buckling_length_z",
  "buckling_length_t",
  "ltb_length",
] as const;

const DESIGN_FACTORS = [
  "effective_length_factor_y",
  "effective_length_factor_z",
] as const;

export interface SetMemberDesignArgs {
  model: unknown;
  member_set_ids?: unknown;
  classification?: unknown;
  buckling_length_y?: unknown;
  buckling_length_z?: unknown;
  buckling_length_t?: unknown;
  ltb_length?: unknown;
  effective_length_factor_y?: unknown;
  effective_length_factor_z?: unknown;
  buckling_restraints?: unknown;
  chi?: unknown;
  set_classification?: unknown;
}

export const SET_MEMBER_DESIGN_TOOL_DOC = `Set the design (code-check) data that lives on a MemberSet — buckling restraints, buckling lengths, LTB length, effective-length factors — plus the per-member chi override.

THESE FIELDS CHANGE NOTHING IN THE STATICS. Displacements, reactions and member forces come back bit-identical; the values only feed the EN 1993-1-1 unity-check evaluator. If the model has no Ec3Steel unity check and a matching load combination you will see no effect at all anywhere in the results, so add one with add_unity_check first.

A MemberSet is one physical beam: the ordered chain of collinear FE members that make it up. Design lengths resolve per axis with this precedence: explicit buckling_length_* > effective_length_factor_* > buckling_restraints spacing > the chain's length. In a set that is not one line, each member's chain is the straight run through it. WATCH THE TWO BASELINES — an explicit length and a restraint spacing are measured along the WHOLE chain, but effective_length_factor_y/z multiplies the length of the INDIVIDUAL FE member. On a 6 m column split into 4 x 1.5 m members buckling_length 12.0 gives L_cr = 12 m, effective_length_factor 2.0 gives 3.0 m (2 x 1.5 m).

buckling_restraints are named by the member LOCAL axis they hold (restrains_local_y / restrains_local_z / restrains_torsion), not strong/weak — which one is strong depends on the section orientation and rotation_angle. A restraint's node_id must actually lie on one of the set's own members or the whole model fails validation.

chi is a per-MEMBER override of the EN 1993-1-1 flexural-buckling reduction factor. It replaces the section-curve chi for BOTH flexural axes (the slenderness stays physical) and is written onto every member of the targeted sets; pass "clear" to remove it.`;

export function setMemberDesign(args: SetMemberDesignArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const doc = parsed.model;
  const sets = listOf(modelOf(doc), "member_sets");
  if (!sets.length) {
    return fail(
      "This model has no member_sets. Design data lives on a member set (one physical beam = the chain of collinear FE members), so create one before setting buckling lengths.",
    );
  }

  // ── selection ──
  let targets: Doc[];
  const hasIds = args.member_set_ids != null && args.member_set_ids !== "";
  const wantClass =
    args.classification == null ? null : String(args.classification);
  if (hasIds) {
    const selection = idSelector(
      args.member_set_ids,
      "member_set_ids",
      sets.map((s) => Number(s.id)),
    );
    if (!selection.ok) return fail(selection.error);
    const byId = new Map(sets.map((s) => [Number(s.id), s]));
    const missing = selection.ids.filter((id) => !byId.has(id));
    if (missing.length) {
      return fail(
        `member_set_ids ${missing.join(", ")} do not exist (defined: ${sets.map((s) => `${s.id} ("${s.classification ?? ""}")`).join(", ")}).`,
      );
    }
    targets = selection.ids.map((id) => byId.get(id)!);
  } else if (wantClass !== null) {
    targets = sets.filter((s) => String(s.classification ?? "") === wantClass);
    if (!targets.length) {
      return fail(
        `No member set has classification "${wantClass}". Defined: ${sets.map((s) => `${s.id} ("${s.classification ?? ""}")`).join(", ")}. The match is exact and case-sensitive.`,
      );
    }
  } else {
    return fail(
      `Say which member sets to change: member_set_ids (e.g. "[2]" or "all") or classification (e.g. "main beam"). Defined: ${sets.map((s) => `${s.id} ("${s.classification ?? ""}")`).join(", ")}.`,
    );
  }

  // ── values ──
  const patch: Doc = {};
  for (const key of [...DESIGN_LENGTHS, ...DESIGN_FACTORS]) {
    const raw = (args as Doc)[key];
    if (raw == null || raw === "") continue;
    if (typeof raw === "string" && CLEAR_WORDS.has(raw.trim().toLowerCase())) {
      patch[key] = null;
      continue;
    }
    const n = coerceNumber(raw);
    if (n === undefined || !(n > 0)) {
      return fail(
        `${key} must be a positive number (got ${JSON.stringify(raw)}). ${key.startsWith("effective") ? "It is a factor on the member's length, not a length" : `It is a length in the model's unit (${doc.settings?.unit_settings?.lengthUnit ?? "m"}), not a factor`}.`,
      );
    }
    patch[key] = n;
  }

  const notes: string[] = [];

  // Restraints must sit on the set's own members, or model validation fails with
  // "member set N buckling restraint references node X which is not on any of
  // the set's members" — catch it here where the message can be actionable.
  const restraintArg = parseJsonArg(
    args.buckling_restraints,
    "buckling_restraints",
  );
  if (!restraintArg.ok) return fail(restraintArg.error);
  let restraints: Doc[] | undefined;
  if (restraintArg.value != null) {
    if (!Array.isArray(restraintArg.value)) {
      return fail(
        'buckling_restraints must be a JSON array, e.g. [{"node_id":3,"restrains_local_y":true,"restrains_local_z":true,"restrains_torsion":true}]. Pass [] to clear.',
      );
    }
    restraints = [];
    for (const [i, raw] of restraintArg.value.entries()) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fail(
          `buckling_restraints[${i}] must be an object with node_id.`,
        );
      }
      const src = raw as Doc;
      const unknown = Object.keys(src).filter(
        (k) =>
          ![
            "node_id",
            "restrains_local_y",
            "restrains_local_z",
            "restrains_torsion",
          ].includes(k),
      );
      if (unknown.length) {
        return fail(
          `buckling_restraints[${i}]: unknown key(s) ${unknown.join(", ")}. Valid: node_id, restrains_local_y, restrains_local_z, restrains_torsion.`,
        );
      }
      const nodeId = coerceNumber(src.node_id);
      if (nodeId === undefined) {
        return fail(
          `buckling_restraints[${i}].node_id is required and must be a number.`,
        );
      }
      const rec = {
        node_id: Math.round(nodeId),
        restrains_local_y: truthy(src.restrains_local_y, false),
        restrains_local_z: truthy(src.restrains_local_z, false),
        restrains_torsion: truthy(src.restrains_torsion, false),
      };
      if (
        !rec.restrains_local_y &&
        !rec.restrains_local_z &&
        !rec.restrains_torsion
      ) {
        notes.push(
          `buckling_restraints[${i}] (node ${rec.node_id}) restrains nothing — every flag defaults to false, so it will not shorten any buckling length.`,
        );
      }
      restraints.push(rec);
    }
  }

  let chi: number | null | undefined;
  if (args.chi != null && args.chi !== "") {
    if (
      typeof args.chi === "string" &&
      CLEAR_WORDS.has(args.chi.trim().toLowerCase())
    ) {
      chi = null;
    } else {
      const n = coerceNumber(args.chi);
      if (n === undefined || !(n > 0) || n > 1) {
        return fail(
          `chi must be a reduction factor in (0, 1] (got ${JSON.stringify(args.chi)}), or "clear" to remove the override.`,
        );
      }
      chi = n;
    }
  }

  if (
    !Object.keys(patch).length &&
    restraints === undefined &&
    chi === undefined &&
    args.set_classification == null
  ) {
    return fail(
      "Nothing to set. Give at least one of buckling_length_y/z/t, ltb_length, effective_length_factor_y/z, buckling_restraints, chi or set_classification.",
    );
  }

  // ── apply ──
  const memberById = new Map(membersOf(doc).map((m) => [Number(m.id), m]));
  const touchedMembers: number[] = [];
  for (const set of targets) {
    const memberIds = Array.isArray(set.member_ids)
      ? (set.member_ids as unknown[]).map(Number)
      : [];
    if (restraints !== undefined) {
      const onSet = new Set<number>();
      for (const id of memberIds) {
        const m = memberById.get(id);
        if (!m) continue;
        onSet.add(Number(m.start_node_id));
        onSet.add(Number(m.end_node_id));
      }
      const stray = restraints
        .map((r) => r.node_id)
        .filter((n) => onSet.size && !onSet.has(n));
      if (stray.length) {
        return fail(
          `buckling_restraints node(s) ${stray.join(", ")} are not on any member of member set ${set.id} (its nodes are ${[...onSet].sort((a, b) => a - b).join(", ")}). The model would fail validation with "member set ${set.id} buckling restraint references node X which is not on any of the set's members".`,
        );
      }
      set.buckling_restraints = structuredClone(restraints);
    }
    for (const [key, value] of Object.entries(patch)) set[key] = value;
    if (args.set_classification != null)
      set.classification = String(args.set_classification);
    if (chi !== undefined) {
      for (const id of memberIds) {
        const m = memberById.get(id);
        if (m) {
          m.chi = chi;
          touchedMembers.push(id);
        }
      }
    }
  }

  // Design data with nothing to evaluate it is the single easiest way for an
  // agent to believe a tool worked when nothing at all will change.
  const checks = analysisOf(doc).unity_checks;
  const hasEc3 =
    Array.isArray(checks) &&
    checks.some((c: Doc) => c?.spec && "Ec3Steel" in (c.spec as Doc));
  if (!hasEc3) {
    notes.push(
      "This model has no Ec3Steel unity check, so none of this design data is read by anything: the solved results will be identical in every respect. Add an EN 1993-1-1 check (and make sure a load combination carries a matching limit_state) to see it take effect.",
    );
  }
  if (
    patch.effective_length_factor_y !== undefined ||
    patch.effective_length_factor_z !== undefined
  ) {
    notes.push(
      "effective_length_factor_* multiplies the INDIVIDUAL FE member's length, not the whole member-set chain. On a split beam prefer an explicit buckling_length_* or restraints.",
    );
  }

  return {
    ok: true,
    model: doc,
    info: {
      member_sets: targets.map((s) => Number(s.id)),
      ...(Object.keys(patch).length ? { design: patch } : {}),
      ...(restraints !== undefined
        ? { buckling_restraints: restraints.length }
        : {}),
      ...(chi !== undefined
        ? { chi, chi_applied_to_members: touchedMembers }
        : {}),
      statics:
        "unchanged — these fields only feed the EN 1993-1-1 unity-check evaluator",
      ...(notes.length ? { warnings: notes } : {}),
    },
  };
}
