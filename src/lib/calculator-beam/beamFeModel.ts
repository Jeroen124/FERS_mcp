/**
 * FERS solver models for the cantilever tool — two of them, on purpose.
 *
 * `buildVerificationModel` is what the live check solves. It is a planar model
 * (every node pins Z, RX and RY, as engine 0.2.140 also does under
 * dimensionality "2D") with i_y = i_z = the bending I, so the in-plane answer cannot depend
 * on which local axis the engine bends about. Its mesh has a node at every load
 * position and roughly even members in between, so the solver reports stations
 * along the whole length. An angle goes in with its own i_y, i_z and i_yz, held
 * sideways at its supports only, so that the solver finds its sideways bending by
 * itself.
 *
 * Why nodes at the loads rather than an even mesh: the engine splits a member
 * at a point load, and a load a few millimetres from an existing node becomes a
 * sliver element. Measured on engine 0.2.66, a 3.6 mm sliver beside 1.4 m
 * members costs ~1e-5 of relative accuracy (and a phantom 0.02 N reaction under
 * a pure couple) — harmless for design, fatal for a check that prints "< 0.0001 %".
 *
 * `buildEditorModel` is what "Open in FERS" posts: ONE member carrying the real
 * section and material, so the editor shows an IPE 240 rather than "Section 1"
 * and its own checks have the moduli they need. Weak-axis bending is a 90°
 * roll — `rotation_angle` is in DEGREES in the JSON contract. It is a 3D model
 * whose supports let the beam turn sideways unless they clamp it, as an angle
 * does under a vertical load and any beam that buckles.
 *
 * Both switch off what the closed form does not have. Shear deformation is ON
 * by default in the engine, and catalogue sections carry shear areas, so
 * without `include_shear_deformation: false` the "check" would quietly become a
 * Timoshenko beam measured against an Euler–Bernoulli formula. The report
 * flags are set false because the main-thread fallback turns them ON unless
 * told otherwise (wasmSolver.withReportRequested).
 *
 * Load signs: the solver's load vector is magnitude × direction, so a downward
 * P is magnitude −P along +Y, and a clockwise M is −M about +Z.
 */
import type FERS from "~/types/extendedFERS";
import type { NodalSupport } from "~/types";

import type { EndSupport } from "./beamSolver";
import { BEAM_GRAVITY } from "./beamUnits";
import { engineMaterial } from "./materials";
import type { ToolProblem } from "./toolState";

const cond = (type: "Fixed" | "Free" | "Spring", k?: number) => ({
  condition_type: type,
  stiffness: type === "Spring" ? (k ?? 0) : null,
  stiffness_curve: null,
});

const OPTIONS = {
  dimensionality: "2D",
  order: "LINEAR",
  rigid_strategy: "LinearMpc",
  solve_loadcases: true,
  tolerance: 1e-6,
  max_iterations: 30,
  include_member_deflected_shape: true,
  include_shear_deformation: false,
  include_warping: false,
  include_shear_center_coupling: false,
  include_report_html: false,
  render_unity_reports: false,
};

/** Self-weight from density × area, exactly as calculator2d feeds the engine. */
const selfWeightOptions = (on: boolean) =>
  on
    ? {
        enable_self_weight: true,
        self_weight_load_case_id: 1,
        gravity_direction: [0, -1, 0],
        gravity_factor: -BEAM_GRAVITY,
      }
    : {};

interface MemberGrid {
  /** Member start coordinates, plus L at the end. */
  xs: number[];
}

/** The member holding x and x's fractional position on it. */
function locate(grid: MemberGrid, x: number): { member: number; pos: number } {
  const n = grid.xs.length - 1;
  let j = 0;
  while (j < n - 1 && x >= grid.xs[j + 1]) j++;
  const len = grid.xs[j + 1] - grid.xs[j];
  const pos = Math.min(Math.max((x - grid.xs[j]) / len, 0), 1);
  return { member: j + 1, pos };
}

interface CaseMeta {
  id: number;
  name: string;
  /** First load id − 1: ids stay unique across load cases. */
  idBase: number;
  /**
   * Self-weight as an explicit line load, for models with several load cases:
   * the engine's own self-weight option applies to every case, so with G and Q
   * it would be counted twice.
   */
  selfWeightAsLoad: boolean;
}

function loadCase(
  tp: ToolProblem,
  grid: MemberGrid,
  meta: CaseMeta = { id: 1, name: "Loads", idBase: 0, selfWeightAsLoad: false },
) {
  let id = meta.idBase;
  const member_point_loads: unknown[] = [];
  const member_point_moments: unknown[] = [];
  const distributed_loads: unknown[] = [];
  const n = grid.xs.length - 1;

  for (const ld of tp.loadsSI) {
    if (ld.kind === "point" || ld.kind === "moment") {
      // Placed inside the member that contains it, never snapped to a node:
      // snapping once moved a load at 0.3 L to 0.25 L (see mcp-modelBuilders).
      const { member, pos } = locate(grid, ld.a);
      if (ld.kind === "point") {
        member_point_loads.push({
          id: ++id,
          member,
          position: pos,
          direction: [0, 1, 0],
          magnitude: -ld.P,
          axes: "global",
        });
      } else {
        member_point_moments.push({
          id: ++id,
          member,
          position: pos,
          direction: [0, 0, 1],
          magnitude: -ld.M,
          axes: "global",
        });
      }
      continue;
    }
    const at = (x: number) =>
      ld.w1 + ((ld.w2 - ld.w1) * (x - ld.a)) / (ld.b - ld.a);
    for (let j = 0; j < n; j++) {
      const xs = grid.xs[j];
      const xe = grid.xs[j + 1];
      const s = Math.max(ld.a, xs);
      const e = Math.min(ld.b, xe);
      if (!(e - s > 1e-12 * (xe - xs))) continue;
      distributed_loads.push({
        id: ++id,
        member: j + 1,
        magnitude: -at(s),
        end_magnitude: -at(e),
        direction: [0, 1, 0],
        start_frac: (s - xs) / (xe - xs),
        end_frac: (e - xs) / (xe - xs),
      });
    }
  }

  if (meta.selfWeightAsLoad && tp.selfWeight > 0) {
    for (let j = 0; j < n; j++) {
      distributed_loads.push({
        id: ++id,
        member: j + 1,
        magnitude: -tp.selfWeight,
        end_magnitude: -tp.selfWeight,
        direction: [0, 1, 0],
        start_frac: 0,
        end_frac: 1,
      });
    }
  }

  // Axial loads at the centroid, also inside their member.
  for (const ld of tp.axialSI) {
    const { member, pos } = locate(grid, ld.a);
    member_point_loads.push({
      id: ++id,
      member,
      position: pos,
      direction: [1, 0, 0],
      magnitude: ld.N,
      axes: "global",
    });
  }

  return {
    id: meta.id,
    name: meta.name,
    nodal_loads: [],
    nodal_moments: [],
    distributed_loads,
    surface_loads: [],
    member_point_loads,
    member_point_moments,
    plate_pressures: [],
  };
}

/**
 * The in-plane conditions of an end. `axial` holds it along the beam: a pin
 * or a fixed end does, the roller at the far end of a simply supported or
 * propped beam does not — otherwise a thermal or axial load would be carried
 * by a restraint the real beam does not have.
 */
function endConds(end: EndSupport, axial: boolean) {
  const X = cond(end.kind !== "free" && axial ? "Fixed" : "Free");
  switch (end.kind) {
    case "free":
      return { X, Y: cond("Free"), RZ: cond("Free") };
    case "pinned":
      return { X, Y: cond("Fixed"), RZ: cond("Free") };
    case "fixed":
      return { X, Y: cond("Fixed"), RZ: cond("Fixed") };
    case "spring":
      return { X, Y: cond("Fixed"), RZ: cond("Spring", end.k) };
  }
}

const builtInB = (tp: ToolProblem) =>
  tp.problem.B.kind === "fixed" || tp.problem.B.kind === "spring";

/** End A takes the axial reaction unless it is free; end B only when it is built in. */
const conditionsA = (tp: ToolProblem) => endConds(tp.problem.A, true);
const conditionsB = (tp: ToolProblem) => endConds(tp.problem.B, builtInB(tp));

const workspace = () => ({ work_axes: [], work_planes: [], entity_groups: [] });

/** Is x an interior support of this beam? Mesh nodes are cut on them exactly. */
const onSupport = (tp: ToolProblem, x: number): boolean =>
  (tp.problem.supports ?? []).some(
    (s) => Math.abs(s - x) <= 1e-9 * tp.problem.L,
  );

/**
 * An interior support: held vertically, free to slide and turn. The first one
 * also holds the beam along its length when neither end does.
 */
const interior = (tp: ToolProblem, x: number) => ({
  X: cond(
    tp.problem.A.kind === "free" &&
      !builtInB(tp) &&
      x === tp.problem.supports?.[0]
      ? "Fixed"
      : "Free",
  ),
  Y: cond("Fixed"),
  RZ: cond("Free"),
});

/**
 * Node coordinates: 0, L, every interior support and every load position,
 * with each gap between them cut into members of about L/target. Positions
 * closer than a part in 1e9 of the span are one node.
 */
export function verificationMesh(tp: ToolProblem, target = 10): number[] {
  const L = tp.problem.L;
  const tol = 1e-9 * L;
  // Supports first: where a load sits within the tolerance of one, the node
  // keeps the support's coordinate.
  const cuts = [0, L, ...(tp.problem.supports ?? [])];
  for (const ld of tp.axialSI) cuts.push(ld.a);
  for (const ld of tp.loadsSI) {
    if (ld.kind === "line") cuts.push(ld.a, ld.b);
    else cuts.push(ld.a);
  }
  const sorted = cuts
    .map((x) => Math.min(Math.max(x, 0), L))
    .map(
      (x) =>
        (tp.problem.supports ?? []).find((s) => Math.abs(s - x) <= tol) ?? x,
    )
    .sort((p, q) => p - q)
    .filter((x, i, arr) => i === 0 || x - arr[i - 1] > tol);
  if (L - sorted[sorted.length - 1] > tol) sorted.push(L);
  sorted[sorted.length - 1] = L;

  const xs = [0];
  const h = L / target;
  for (let i = 0; i + 1 < sorted.length; i++) {
    const s = sorted[i];
    const e = sorted[i + 1];
    const n = Math.max(1, Math.round((e - s) / h));
    for (let k = 1; k <= n; k++) xs.push(k === n ? e : s + ((e - s) * k) / n);
  }
  return xs;
}

/** The model the live comparison solves, and the node coordinates it was meshed with. */
export function buildVerificationModel(tp: ToolProblem, target = 10) {
  const xs = verificationMesh(tp, target);
  return { model: verificationModelOn(tp, xs), xs };
}

function verificationModelOn(tp: ToolProblem, xs: number[]) {
  const { I, angle } = tp.section;
  // Axial stiffness only has to be non-zero; a custom section may have no area,
  // and then self-weight is off (toProblem refuses it).
  const area = tp.sectionProps.A > 0 ? tp.sectionProps.A : 0.01;
  const supports = supportsOf(tp);
  const sideways = (inPlane: ReturnType<typeof endConds>) => {
    const held = !angle || inPlane.Y.condition_type === "Fixed";
    const turns = !held || (angle && turnsSideways(inPlane, supports));
    return {
      Z: cond(held ? "Fixed" : "Free"),
      RX: cond(held ? "Fixed" : "Free"),
      RY: cond(turns ? "Free" : "Fixed"),
    };
  };

  return {
    schema_version: 1,
    settings: {
      general_info: {
        author: "",
        project_name: "Cantilever check",
        version: "1.0",
      },
      unit_settings: {},
    },
    model: {
      nodes: xs.map((x, i) => ({
        id: i + 1,
        X: x,
        Y: 0,
        Z: 0,
        nodal_support: i + 1,
      })),
      members: xs.slice(0, -1).map((_, j) => ({
        id: j + 1,
        start_node_id: j + 1,
        end_node_id: j + 2,
        section: 1,
        rotation_angle: 0,
        start_hinge: null,
        end_hinge: null,
        member_type: "Normal",
        weight: 0,
      })),
      member_sets: xs.slice(0, -1).map((_, j) => ({
        id: j + 1,
        member_ids: [j + 1],
        buckling_restraints: [],
        classification: null,
      })),
      materials: [
        {
          id: 1,
          ...engineMaterial(tp.material),
        },
      ],
      sections: [
        {
          id: 1,
          name: "Section",
          material: 1,
          i_y: angle?.across ?? I,
          i_z: angle?.about ?? I,
          ...(angle && { i_yz: angle.product }),
          j: tp.sectionProps.J ?? I / 100,
          area,
        },
      ],
      nodal_supports: xs.map((x, i) => {
        const inPlane =
          i === 0
            ? conditionsA(tp)
            : i === xs.length - 1
              ? conditionsB(tp)
              : onSupport(tp, x)
                ? interior(tp, x)
                : { X: cond("Free"), Y: cond("Free"), RZ: cond("Free") };
        return {
          id: i + 1,
          classification: null,
          ...inPlane,
          ...sideways(inPlane),
        };
      }),
      member_hinges: [],
      shape_paths: [],
      plate_surfaces: [],
      plate_elements: [],
      workspace: workspace(),
    },
    analysis: {
      options: {
        ...OPTIONS,
        ...(angle && { dimensionality: "3D" }),
        ...selfWeightOptions(tp.selfWeight > 0),
      },
      load_cases: [loadCase(tp, { xs })],
      load_combinations: [],
      imperfection_cases: [],
    },
    results: null,
  };
}

const supportsOf = ({ problem: { A, B, supports } }: ToolProblem): number =>
  [A, B].filter((end) => end.kind !== "free").length + (supports?.length ?? 0);

/** On a beam whose ends can turn sideways: `freedCalculatorBeam`. */
const AUTHOR = "FERS beam calculator";
const AUTHOR_BEFORE = "FERS cantilever beam calculator";

/** One support alone holds the beam sideways too, on a spring as well. */
const turnsSideways = (
  { RZ }: Pick<NodalSupport, "RZ">,
  supports: number,
): boolean => RZ?.condition_type !== "Fixed" && supports > 1;

/**
 * A beam sent to Studio until 30 December 2026, as it is sent now: it was a flat
 * model, in which an angle did not bend sideways. Once: the author's name says
 * it is done, so that a support someone holds afterwards stays held. Not where
 * someone made more of it than a straight beam.
 */
export function freedCalculatorBeam<T extends object>(model: T): T {
  const { settings, model: doc, analysis } = model as Partial<FERS>;
  if (settings?.general_info?.author !== AUTHOR_BEFORE) return model;
  if (!doc?.nodes?.length || !analysis?.options) return model;
  const [first] = doc.nodes;
  if (
    doc.nodes.some((n) => n.Y !== first!.Y || n.Z !== first!.Z) ||
    doc.members.some((m) => m.start_hinge ?? m.end_hinge)
  )
    return model;
  const fixed = (s: NodalSupport, ...dofs: ("Y" | "Z" | "RX" | "RY")[]) =>
    dofs.every((dof) => s[dof]?.condition_type === "Fixed");
  const hold = new Set(
    doc.nodal_supports.filter((s) => fixed(s, "Z")).map((s) => s.id),
  );
  const supports = doc.nodes.filter((n) => hold.has(n.nodal_support!)).length;
  return {
    ...model,
    settings: {
      ...settings,
      general_info: { ...settings.general_info, author: AUTHOR },
    },
    model: {
      ...doc,
      nodal_supports: doc.nodal_supports.map((s) =>
        fixed(s, "Y", "Z", "RX", "RY") && turnsSideways(s, supports)
          ? { ...s, RY: { ...s.RY, condition_type: "Free" } }
          : s,
      ),
    },
    analysis: {
      ...analysis,
      options: { ...analysis.options, dimensionality: "3D" },
    },
  };
}

export interface EditorModelNames {
  project: string;
  section: string;
  axis: "strong" | "weak";
}

/** The model "Open in FERS" posts: one member, the real section and material. */
/**
 * Load cases for the editor when the visitor used them: G and Q separately,
 * characteristic values, and the design factors that combine them.
 */
export interface EditorCases {
  G: ToolProblem;
  Q: ToolProblem;
  gG: number;
  gQ: number;
}

export function buildEditorModel(
  tp: ToolProblem,
  names: EditorModelNames,
  cases?: EditorCases,
) {
  const L = tp.problem.L;
  const p = tp.sectionProps;
  // One member a span: a continuous beam is a node on every support.
  const at = [0, ...(tp.problem.supports ?? []), L];
  const last = at.length - 1;
  const isFree = (i: number) =>
    (i === 0 && tp.problem.A.kind === "free") ||
    (i === last && tp.problem.B.kind === "free");
  const grid = { xs: at };
  const supports = supportsOf(tp);
  return {
    schema_version: 1,
    settings: {
      unit_settings: {
        system: "metric",
        lengthUnit: "m",
        forceUnit: "N",
        densityUnit: "kg/m3",
        pressureUnit: "Pa",
      },
      general_info: {
        project_name: names.project,
        author: AUTHOR,
        version: "1.0",
      },
    },
    model: {
      nodes: at.map((x, i) => ({
        id: i + 1,
        classification: "",
        X: x,
        Y: 0,
        Z: 0,
        nodal_support: isFree(i) ? null : i + 1,
      })),
      members: at.slice(0, -1).map((_, j) => ({
        id: j + 1,
        start_node_id: j + 1,
        end_node_id: j + 2,
        section: 1,
        // Degrees: a 90° roll puts the weak axis in the bending plane.
        rotation_angle: names.axis === "weak" ? 90 : 0,
        start_hinge: null,
        end_hinge: null,
        classification: "",
        weight: 0,
        member_type: "Normal",
      })),
      member_sets: [
        {
          id: 1,
          classification: "Beam",
          member_ids: at.slice(0, -1).map((_, j) => j + 1),
          buckling_restraints: [],
        },
      ],
      materials: [
        {
          id: 1,
          ...engineMaterial(tp.material),
        },
      ],
      sections: [
        {
          id: 1,
          name: names.section,
          material: 1,
          // FERS keeps the strong axis in *_z (src/lib/section/conventions.ts).
          i_z: p.I.strong,
          i_y: p.I.weak,
          j: p.J ?? p.I.weak / 100,
          area: p.A > 0 ? p.A : 0.01,
          h: p.h ?? null,
          b: p.b ?? null,
          i_w: p.Iw ?? null,
          wel_z: p.Wel.strong || null,
          wel_y: p.Wel.weak || null,
          wpl_z: p.Wpl?.strong ?? null,
          wpl_y: p.Wpl?.weak ?? null,
          shape_path: null,
          // An angle goes to the editor as the section it is, bent about its
          // principal axes, with the moduli that belong to them.
          ...(p.principal ?? {}),
        },
      ],
      nodal_supports: at
        .map((x, i) => {
          const inPlane =
            i === 0
              ? conditionsA(tp)
              : i === last
                ? conditionsB(tp)
                : interior(tp, x);
          return {
            id: i + 1,
            classification: null,
            ...inPlane,
            Z: cond("Fixed"),
            RX: cond("Fixed"),
            RY: cond(turnsSideways(inPlane, supports) ? "Free" : "Fixed"),
          };
        })
        .filter((_, i) => !isFree(i)),
      member_hinges: [],
      shape_paths: [],
      plate_surfaces: [],
      plate_elements: [],
      workspace: workspace(),
    },
    analysis: {
      options: {
        ...OPTIONS,
        dimensionality: "3D",
        ...selfWeightOptions(!cases && tp.selfWeight > 0),
      },
      load_cases: cases
        ? [
            loadCase(cases.G, grid, {
              id: 1,
              name: "G (permanent)",
              idBase: 0,
              selfWeightAsLoad: true,
            }),
            loadCase(cases.Q, grid, {
              id: 2,
              name: "Q (variable)",
              idBase: 1000,
              selfWeightAsLoad: false,
            }),
          ]
        : [loadCase(tp, grid)],
      load_combinations: cases
        ? [
            {
              id: 1,
              name: `ULS ${cases.gG} G + ${cases.gQ} Q`,
              load_case_factors: [
                { load_case_id: 1, factor: cases.gG },
                { load_case_id: 2, factor: cases.gQ },
              ],
              situation: "ULS",
              check: "ALL",
              limit_state: null,
            },
            {
              id: 2,
              name: "SLS characteristic G + Q",
              load_case_factors: [
                { load_case_id: 1, factor: 1.0 },
                { load_case_id: 2, factor: 1.0 },
              ],
              situation: "SLS",
              check: "ALL",
              limit_state: null,
            },
          ]
        : [
            {
              id: 1,
              name: "Characteristic (auto)",
              load_case_factors: [{ load_case_id: 1, factor: 1.0 }],
              // Same shape as mcp-modelBuilders' default: unity checks envelope
              // over combinations, so the editor needs one to check anything.
              situation: "ULS",
              check: "ALL",
              limit_state: null,
            },
          ],
      imperfection_cases: [],
    },
    results: null,
  };
}
