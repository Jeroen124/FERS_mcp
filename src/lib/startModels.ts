// src/lib/startModels.ts
// Ready-to-calculate starting models for Studio's start screen (owner,
// 2026-11-13: "the studio should work perfectly"). Each generator turns a few
// numbers into a complete model: geometry, library sections, supports, a
// permanent and a variable load case and EN 1990 combinations, so Calculate
// works the moment the model is in.
//
// SI throughout (m, N, Pa), Y up and gravity along −Y, like the bundled shed
// and the MCP builders. Loads are entered in kN and kN/m or kN/m² and stored
// in N.
//
// Each model carries an EN 1993-1-1 member check. A buckling check is only as
// good as what it is told holds the members sideways, and none of that is
// modelled here, so each generator states it (owner, 2026-11-14):
//   - shed: purlins and flange braces hold the rafters every PURLIN_SPACING or
//     closer, the columns are free over their height, and X-bracing takes tension
//     only (the steel hall example's own assumptions);
//   - truss: the top chord is held at every panel point, in and out of the
//     plane; the bottom chord in the plane there, sideways at its ends only;
//   - beam: held sideways and against twist at its supports, free in between.
// Without them the default truss reads 6.8 and the default beam 3.0: the
// lengths of whole chords, not anything about the structures. The start
// screen says the same in one line (StartChooser).
//
// The lug is a solid and has no members: its check is of its own stress.

import { stressCheck } from "~/lib/checkFormula";
import { startCombinations } from "~/lib/generatedCombinations";
import {
  ec3MemberCheck,
  loadCase,
  material,
  memberRecord,
  modelExtras,
  namedSection,
  support,
  XY_PLANE_COLUMN_ROTATION_DEG,
  type Dof,
} from "~/lib/mcp-modelBuilders";
import { START_MODEL_KEY } from "~/lib/recordKeys";
import { defaultSize, surfaceOf } from "~/lib/solid/model";
import type { ClosedSurface } from "~/lib/solid/outline";
import { drawingOf, standing } from "~/lib/solid/shapes";
import { getSteelSection, steelSectionName } from "~/lib/steelSections";
import { expansionPerCelsius } from "~/lib/thermalExpansion";
import { FERSFromJSON, type FERS, type NodalSupport } from "~/types";

export const START_KINDS = ["shed", "truss", "beam", "lug"] as const;
export type StartModelKind = (typeof START_KINDS)[number];
export type SteelGrade = "S235" | "S355";

export interface ShedParams {
  /** Column line to column line, m. */
  span: number;
  eavesHeight: number;
  pitchDeg: number;
  bays: number;
  baySpacing: number;
  base: "fixed" | "pinned";
  /** kN/m² of roof surface: sheeting, purlins, services. */
  deadLoad: number;
  /** kN/m² of roof plan. */
  snowLoad: number;
  grade: SteelGrade;
  column: string;
  rafter: string;
}

export interface TrussParams {
  span: number;
  height: number;
  panels: number;
  pattern: "pratt" | "warren";
  /** kN per metre of span, carried by the top chord. */
  deadLoad: number;
  imposedLoad: number;
  grade: SteelGrade;
  chord: string;
  web: string;
}

export interface BeamParams {
  spans: number;
  spanLength: number;
  /** kN/m on every span. */
  deadLoad: number;
  imposedLoad: number;
  grade: SteelGrade;
  section: string;
}

export interface LugParams {
  /** mm, as every length of a lug. */
  width: number;
  /** From its foot to the middle of the hole. */
  height: number;
  thickness: number;
  hole: number;
  /** kN, by a pin in the hole. */
  pull: number;
  /** Above the horizontal: 90 is straight up. */
  pullDeg: number;
  grade: SteelGrade;
}

export type StartParams = {
  shed: ShedParams;
  truss: TrussParams;
  beam: BeamParams;
  lug: LugParams;
};

export const START_DEFAULTS: StartParams = {
  shed: {
    span: 12,
    eavesHeight: 5,
    pitchDeg: 10,
    bays: 4,
    baySpacing: 6,
    base: "fixed",
    deadLoad: 0.4,
    snowLoad: 0.7,
    grade: "S235",
    column: "HEA240",
    rafter: "IPE300",
  },
  truss: {
    span: 18,
    height: 1.8,
    panels: 6,
    pattern: "pratt",
    deadLoad: 3,
    imposedLoad: 4,
    grade: "S355",
    chord: "HEA160",
    web: "SHS 80x80x5",
  },
  beam: {
    spans: 3,
    spanLength: 6,
    deadLoad: 5,
    imposedLoad: 10,
    grade: "S235",
    section: "IPE300",
  },
  lug: {
    width: 80,
    height: 90,
    thickness: 20,
    hole: 26,
    pull: 40,
    pullDeg: 60,
    grade: "S355",
  },
};

type Limits = readonly [number, number];

/** [min, max] of every number a form may send; anything else is clamped. */
const START_LIMITS = {
  shed: {
    span: [4, 40],
    eavesHeight: [2.5, 15],
    pitchDeg: [0, 30],
    bays: [1, 12],
    baySpacing: [3, 10],
    deadLoad: [0, 5],
    snowLoad: [0, 5],
  },
  truss: {
    span: [4, 50],
    height: [0.5, 6],
    panels: [2, 20],
    deadLoad: [0, 50],
    imposedLoad: [0, 50],
  },
  beam: {
    spans: [1, 8],
    spanLength: [1, 20],
    deadLoad: [0, 100],
    imposedLoad: [0, 100],
  },
  lug: { width: [20, 1000], pull: [0, 10_000], pullDeg: [-90, 90] },
} as const satisfies {
  [K in StartModelKind]: Partial<Record<keyof StartParams[K], Limits>>;
};

/** `value`, or the nearest that the limits allow. */
const within = ([low, high]: Limits, value: unknown): number => {
  const number = Number(value);
  return Number.isFinite(number) ? Math.min(high, Math.max(low, number)) : low;
};

/**
 * The limits as they are beside the other numbers: the sizes of a lug go with
 * its width and hole, so that its mesh stays within the Free limit.
 */
export function limitsOf<K extends StartModelKind>(
  kind: K,
  p: StartParams[K],
): Partial<Record<string, Limits>> {
  if (kind !== "lug") return START_LIMITS[kind];
  const lug = p as LugParams;
  const width = within(START_LIMITS.lug.width, lug.width);
  const times = (factor: number, size: number) =>
    Number((factor * size).toPrecision(3));
  const holes: Limits = [times(0.2, width), times(0.7, width)];
  return {
    ...START_LIMITS.lug,
    height: [times(0.6, width), times(2, width)],
    thickness: [
      times(0.1, width),
      Math.min(times(0.6, width), times(1.5, within(holes, lug.hole))),
    ],
    hole: holes,
  };
}

/** Fields that are whole numbers. */
const COUNTS = new Set(["bays", "panels", "spans"]);

/** The params with every number inside its limits and every count whole. */
export function clampParams<K extends StartModelKind>(
  kind: K,
  p: StartParams[K],
): StartParams[K] {
  const out: Record<string, unknown> = { ...p };
  for (const [key, limits] of Object.entries(limitsOf(kind, p))) {
    const number = within(limits!, out[key]);
    out[key] = COUNTS.has(key) ? Math.round(number) : number;
  }
  return out as unknown as StartParams[K];
}

/** The section names a model of this kind uses, for checking them up front. */
export function sectionNamesOf<K extends StartModelKind>(
  kind: K,
  p: StartParams[K],
): string[] {
  if (kind === "shed") {
    const s = p as ShedParams;
    return [s.column, s.rafter];
  }
  if (kind === "truss") {
    const t = p as TrussParams;
    return [t.chord, t.web];
  }
  return kind === "beam" ? [(p as BeamParams).section] : [];
}

/** The names a form holds that the library does not know. */
export function unknownSections<K extends StartModelKind>(
  kind: K,
  p: StartParams[K],
): string[] {
  return sectionNamesOf(kind, p).filter((n) => !getSteelSection(n));
}

/** The case of the shed's own snow, which the form asks for. */
export const START_SNOW = "S - Snow";

// Members that only tie the frames together; not a form field.
const TIE_SECTION = "IPE160";
const BRACE_SECTION = "CHS 60.3x3.2";

/** Purlins, not modelled, hold a rafter at most this far apart [m]. */
export const PURLIN_SPACING = 1.5;

interface Restraint {
  node_id: number;
  /** Local y is in the plane of a planar model, local z out of it. */
  restrains_local_y?: boolean;
  restrains_local_z?: boolean;
  restrains_torsion?: boolean;
}

const HELD = {
  restrains_local_y: true,
  restrains_local_z: true,
  restrains_torsion: true,
};

/**
 * Member sets as the EN 1993-1-1 check reads them: a set is ONE physical
 * member, and the engine takes its buckling lengths from the set. Members
 * that stand alone (a column, a rafter, a tie, a web bar) are each a set of
 * one under their group's name, with buckling lengths of its own. A chord or
 * a continuous beam is a chain, held where its restraints say.
 */
class MemberSets {
  readonly rows: Doc[] = [];
  each(classification: string, ids: readonly number[], lengths: Doc = {}) {
    for (const id of ids)
      this.rows.push({
        id: this.rows.length + 1,
        classification,
        member_ids: [id],
        buckling_restraints: [],
        ...lengths,
      });
  }
  chain(
    classification: string,
    ids: readonly number[],
    restraints: Restraint[],
  ) {
    if (ids.length === 0) return;
    this.rows.push({
      id: this.rows.length + 1,
      classification,
      member_ids: [...ids],
      buckling_restraints: restraints,
    });
  }
}

const GRADE_PRESET = { S235: "steel_S235", S355: "steel_S355" } as const;

type Doc = Record<string, unknown>;

class SectionTable {
  readonly rows: Doc[] = [];
  private ids = new Map<string, number>();
  section(name: string): number {
    const canonical = steelSectionName(name) ?? name;
    const known = this.ids.get(canonical);
    if (known) return known;
    const geom = getSteelSection(canonical);
    if (!geom) throw new Error(`Unknown section "${name}"`);
    const id = this.rows.length + 1;
    this.rows.push(namedSection(id, 1, canonical, geom));
    this.ids.set(canonical, id);
    return id;
  }
}

const FIXED: [Dof, Dof, Dof] = ["Fixed", "Fixed", "Fixed"];
// A planar model in XY: held out of plane and against twist at its supports,
// where its ends turn freely, sideways too.
const PIN = support(1, FIXED, ["Fixed", "Free", "Free"]);
const ROLLER = support(
  2,
  ["Free", "Fixed", "Fixed"],
  ["Fixed", "Free", "Free"],
);

const kN = (v: number) => v * 1000;

function analysis(variable: string, cases: Doc[]): Doc {
  return {
    options: {
      solve_loadcases: true,
      tolerance: 1e-6,
      max_iterations: 100,
      dimensionality: "3D",
      order: "LINEAR",
      nonlinear_method: "COROTATIONAL",
      rigid_strategy: "LinearMpc",
      axial_slack: 0,
      // Self-weight goes into G by id: without the id the engine makes a case
      // of its own that no combination includes.
      enable_self_weight: true,
      self_weight_load_case_id: 1,
      include_shear_deformation: true,
      include_warping: false,
      include_shear_center_coupling: false,
    },
    load_cases: cases,
    load_combinations: startCombinations(variable),
    imperfection_cases: [],
    unity_checks: [ec3MemberCheck()],
  };
}

function document(projectName: string, model: Doc, analysisBlock: Doc): Doc {
  return {
    schema_version: 1,
    settings: {
      unit_settings: {
        system: "metric",
        lengthUnit: "m",
        forceUnit: "N",
        densityUnit: "kg/m3",
        weightUnit: "kg",
        pressureUnit: "Pa",
        temperatureUnit: "celsius",
      },
      general_info: { project_name: projectName, author: "", version: "1.0" },
    },
    model: { ...model, ...modelExtras() },
    analysis: analysisBlock,
  };
}

const round = (v: number) => Math.round(v * 1e6) / 1e6;

/**
 * A steel shed of portal frames in XY planes, one every bay along Z, tied at
 * the eaves and the ridge. Columns are turned 90° so their strong axis bends
 * in the frame (at 0° the frame would sway on the weak axis). Pinned bases
 * get wall and roof bracing in both end bays; fixed bases need none. The
 * bracing is crossed and takes tension only: the diagonal that would be
 * pushed goes slack, as a rod or a flat does.
 */
export function buildShed(input: ShedParams, projectName: string): Doc {
  const p = clampParams("shed", input);
  const L = p.span;
  const h = p.eavesHeight;
  const rise = (L / 2) * Math.tan((p.pitchDeg * Math.PI) / 180);
  const cosA = Math.cos((p.pitchDeg * Math.PI) / 180);
  const frames = p.bays + 1;
  const sections = new SectionTable();
  const colSec = sections.section(p.column);
  const rafSec = sections.section(p.rafter);
  const tieSec = sections.section(TIE_SECTION);
  const braceSec = p.base === "pinned" ? sections.section(BRACE_SECTION) : 0;

  // Per frame k: 1 base left, 2 base right, 3 eaves left, 4 eaves right, 5 ridge.
  const nid = (k: number, which: 1 | 2 | 3 | 4 | 5) => k * 5 + which;
  const nodes: Doc[] = [];
  for (let k = 0; k < frames; k++) {
    const z = round(k * p.baySpacing);
    const at = (which: 1 | 2 | 3 | 4 | 5, X: number, Y: number) =>
      nodes.push({
        id: nid(k, which),
        classification: "",
        X: round(X),
        Y: round(Y),
        Z: z,
        nodal_support: which <= 2 ? 1 : null,
      });
    at(1, 0, 0);
    at(2, L, 0);
    at(3, 0, h);
    at(4, L, h);
    at(5, L / 2, h + rise);
  }

  const members: Doc[] = [];
  const sets: Record<string, number[]> = {
    Columns: [],
    Rafters: [],
    "Eaves and ridge ties": [],
    Bracing: [],
  };
  const add = (set: string, a: number, b: number, sec: number, rot = 0) => {
    const id = members.length + 1;
    members.push({
      ...memberRecord(id, a, b, sec),
      rotation_angle: rot,
      ...(set === "Bracing" ? { member_type: "Tension" } : {}),
    });
    sets[set]!.push(id);
    return id;
  };

  const rafters: { id: number; width: number }[] = [];
  for (let k = 0; k < frames; k++) {
    add("Columns", nid(k, 1), nid(k, 3), colSec, XY_PLANE_COLUMN_ROTATION_DEG);
    add("Columns", nid(k, 2), nid(k, 4), colSec, XY_PLANE_COLUMN_ROTATION_DEG);
    // An end frame carries half a bay of roof.
    const width = k === 0 || k === frames - 1 ? p.baySpacing / 2 : p.baySpacing;
    rafters.push({ id: add("Rafters", nid(k, 3), nid(k, 5), rafSec), width });
    rafters.push({ id: add("Rafters", nid(k, 5), nid(k, 4), rafSec), width });
  }
  for (let k = 0; k < p.bays; k++) {
    for (const w of [3, 4, 5] as const) {
      add("Eaves and ridge ties", nid(k, w), nid(k + 1, w), tieSec);
    }
  }
  if (p.base === "pinned") {
    const endBays = p.bays === 1 ? [0] : [0, p.bays - 1];
    for (const k of endBays) {
      const cross = (a: 1 | 2 | 3 | 4 | 5, b: 1 | 2 | 3 | 4 | 5) => {
        add("Bracing", nid(k, a), nid(k + 1, b), braceSec);
        add("Bracing", nid(k, b), nid(k + 1, a), braceSec);
      };
      cross(1, 3); // left wall
      cross(2, 4); // right wall
      cross(3, 5); // left roof slope
      cross(4, 5); // right roof slope
    }
  }

  const rafterLoads = (perM2: number, plan: boolean, firstId: number) =>
    rafters.map((r, i) => {
      // Snow is per m² of plan: along the sloping rafter that is cos α less.
      const w = kN(perM2) * r.width * (plan ? cosA : 1);
      return {
        id: firstId + i,
        member: r.id,
        magnitude: round(w),
        end_magnitude: round(w),
        direction: [0, -1, 0],
        start_frac: 0,
        end_frac: 1,
      };
    });

  // A base plate holds its column against twisting, pinned or not.
  const nodal_supports = [
    support(1, FIXED, p.base === "fixed" ? FIXED : ["Free", "Fixed", "Free"]),
  ];

  // Purlins at equal spacing along the rafter, never further apart than
  // PURLIN_SPACING: they give its weak-axis and lateral-torsional lengths.
  const rafterLength = Math.hypot(L / 2, rise);
  const purlins = round(
    rafterLength / Math.ceil(rafterLength / PURLIN_SPACING - 1e-9),
  );
  const memberSets = new MemberSets();
  memberSets.each("Columns", sets.Columns!);
  memberSets.each("Rafters", sets.Rafters!, {
    buckling_length_y: purlins,
    ltb_length: purlins,
  });
  memberSets.each("Eaves and ridge ties", sets["Eaves and ridge ties"]!);
  memberSets.each("Bracing", sets.Bracing!);

  return document(
    projectName,
    {
      nodes,
      members,
      member_sets: memberSets.rows,
      materials: [material(1, GRADE_PRESET[p.grade])],
      sections: sections.rows,
      nodal_supports,
    },
    analysis("S", [
      loadCase(1, "G - Permanent", {
        distributed_loads: rafterLoads(p.deadLoad, false, 1),
      }),
      loadCase(2, START_SNOW, {
        distributed_loads: rafterLoads(p.snowLoad, true, rafters.length + 1),
      }),
    ]),
  );
}

/**
 * A planar truss in XY on a pin (left) and a roller (right), loaded at its
 * top-chord panel points. Pratt: verticals at every panel point and diagonals
 * falling towards midspan, so they hang in tension. Warren: no verticals, the
 * top chord's nodes over the middle of each bottom panel.
 */
export function buildTruss(input: TrussParams, projectName: string): Doc {
  const p = clampParams("truss", input);
  const n = p.panels;
  const a = p.span / n;
  const sections = new SectionTable();
  const chordSec = sections.section(p.chord);
  const webSec = sections.section(p.web);

  const nodes: Doc[] = [];
  const node = (X: number, Y: number, nodal_support: number | null = null) => {
    const id = nodes.length + 1;
    nodes.push({
      id,
      classification: "",
      X: round(X),
      Y: round(Y),
      Z: 0,
      nodal_support,
    });
    return id;
  };
  const bottom = Array.from({ length: n + 1 }, (_, i) =>
    node(i * a, 0, i === 0 ? 1 : i === n ? 2 : null),
  );
  const top =
    p.pattern === "pratt"
      ? Array.from({ length: n + 1 }, (_, i) => node(i * a, p.height))
      : Array.from({ length: n }, (_, j) => node((j + 0.5) * a, p.height));

  const members: Doc[] = [];
  const sets: Record<string, number[]> = {
    "Top chord": [],
    "Bottom chord": [],
    Verticals: [],
    Diagonals: [],
  };
  const add = (set: string, s: number, e: number, sec: number, rot = 0) => {
    const id = members.length + 1;
    members.push({ ...memberRecord(id, s, e, sec), rotation_angle: rot });
    sets[set]!.push(id);
  };
  for (let i = 0; i < n; i++)
    add("Bottom chord", bottom[i]!, bottom[i + 1]!, chordSec);
  for (let i = 0; i + 1 < top.length; i++)
    add("Top chord", top[i]!, top[i + 1]!, chordSec);

  if (p.pattern === "pratt") {
    for (let i = 0; i <= n; i++) {
      add(
        "Verticals",
        bottom[i]!,
        top[i]!,
        webSec,
        XY_PLANE_COLUMN_ROTATION_DEG,
      );
    }
    for (let i = 0; i < n; i++) {
      if (i < n / 2) add("Diagonals", top[i]!, bottom[i + 1]!, webSec);
      else add("Diagonals", top[i + 1]!, bottom[i]!, webSec);
    }
  } else {
    for (let j = 0; j < n; j++) {
      add("Diagonals", bottom[j]!, top[j]!, webSec);
      add("Diagonals", top[j]!, bottom[j + 1]!, webSec);
    }
  }

  // Panel-point loads: each top node carries the span it stands for, so the
  // total is load × span for either pattern.
  const share = top.map((_, i) =>
    p.pattern === "pratt" && (i === 0 || i === top.length - 1) ? a / 2 : a,
  );
  const nodalLoads = (perM: number, firstId: number) =>
    top.map((nodeId, i) => ({
      id: firstId + i,
      node: nodeId,
      direction: [0, -1, 0],
      magnitude: round(kN(perM) * share[i]!),
      load_type: "force",
    }));

  // The top chord is held at every panel point, in and out of the plane:
  // the web meets it there and a purlin sits on it. The bottom chord is held
  // in the plane by the web, but sideways only at its two ends.
  const memberSets = new MemberSets();
  memberSets.chain(
    "Top chord",
    sets["Top chord"]!,
    top.map((node_id) => ({ node_id, ...HELD })),
  );
  memberSets.chain(
    "Bottom chord",
    sets["Bottom chord"]!,
    bottom.map((node_id, i) =>
      i === 0 || i === n
        ? { node_id, ...HELD }
        : { node_id, restrains_local_y: true },
    ),
  );
  memberSets.each("Verticals", sets.Verticals!);
  memberSets.each("Diagonals", sets.Diagonals!);

  return document(
    projectName,
    {
      nodes,
      members,
      member_sets: memberSets.rows,
      materials: [material(1, GRADE_PRESET[p.grade])],
      sections: sections.rows,
      nodal_supports: [PIN, ROLLER],
    },
    analysis("Q", [
      loadCase(1, "G - Permanent", { nodal_loads: nodalLoads(p.deadLoad, 1) }),
      loadCase(2, "Q - Imposed", {
        nodal_loads: nodalLoads(p.imposedLoad, top.length + 1),
      }),
    ]),
  );
}

/**
 * A beam over equal spans in XY: a pin at the left, rollers at every other
 * support.
 */
export function buildContinuousBeam(
  input: BeamParams,
  projectName: string,
): Doc {
  const p = clampParams("beam", input);
  const sections = new SectionTable();
  const sec = sections.section(p.section);
  const nodes = Array.from({ length: p.spans + 1 }, (_, i) => ({
    id: i + 1,
    classification: "",
    X: round(i * p.spanLength),
    Y: 0,
    Z: 0,
    nodal_support: i === 0 ? 1 : 2,
  }));
  const members = Array.from({ length: p.spans }, (_, i) =>
    memberRecord(i + 1, i + 1, i + 2, sec),
  );
  const lineLoads = (perM: number, firstId: number) =>
    members.map((m, i) => ({
      id: firstId + i,
      member: m.id,
      magnitude: kN(perM),
      end_magnitude: kN(perM),
      direction: [0, -1, 0],
      start_frac: 0,
      end_frac: 1,
    }));
  // Held sideways and against twist where it is supported, and nowhere else:
  // each span is its own lateral-torsional length.
  const memberSets = new MemberSets();
  memberSets.chain(
    "Beam",
    members.map((m) => m.id),
    nodes.map((node) => ({ node_id: node.id, ...HELD })),
  );
  return document(
    projectName,
    {
      nodes,
      members,
      member_sets: memberSets.rows,
      materials: [material(1, GRADE_PRESET[p.grade])],
      sections: sections.rows,
      nodal_supports: [PIN, ROLLER],
    },
    analysis("Q", [
      loadCase(1, "G - Permanent", {
        distributed_loads: lineLoads(p.deadLoad, 1),
      }),
      loadCase(2, "Q - Imposed", {
        distributed_loads: lineLoads(p.imposedLoad, p.spans + 1),
      }),
    ]),
  );
}

/** The faces of a lug, as `drawingOf` draws its sides. */
export const LUG_FACES = { foot: 3, hole: 8 } as const;

const metres = (mm: number) => mm / 1000;

export const surfaceOfLug = (p: LugParams): ClosedSurface =>
  standing(
    drawingOf("lug", {
      width: metres(p.width),
      height: metres(p.height),
      thickness: metres(p.thickness),
      hole: metres(p.hole),
    }),
    true,
    null,
  );

/** In mm, with the solver's default for this lug. */
function sizeInHole(p: LugParams, plain: number): number {
  const edge =
    (0.32 - (0.16 * p.hole) / p.width) * Math.sqrt(p.hole * p.thickness);
  // One element follows 22.5° of a hole, also at a size below the default. For fewer of them
  // around it the size has to be so many times the default, whatever it is in millimetres.
  const turn = (edge / (0.5 * p.hole)) * (180 / Math.PI);
  return turn > 22.5 ? Math.max(edge, (plain * turn) / 22.5) : edge;
}

/**
 * A lifting lug in XY, held at its foot and pulled by a pin in its hole.
 *
 * Its elements are small in the hole, where the stress is greatest, and as
 * large as they can be elsewhere. That gives any lug of the form 430 to 950 of
 * them, and mostly a peak within 5 % of that of a fine mesh. In a lug twice as
 * high as it is wide the foot can govern, with a stress up to 15 % too low: the
 * solver says so.
 */
export function buildLug(input: LugParams, projectName: string): Doc {
  const p = clampParams("lug", input);
  const size = (mm: number) => metres(Number(mm.toPrecision(2)));
  const pull = (p.pullDeg * Math.PI) / 180;
  const surface = surfaceOf(surfaceOfLug(p));
  return document(
    projectName,
    {
      nodes: [],
      members: [],
      member_sets: [],
      materials: [material(1, GRADE_PRESET[p.grade])],
      sections: [],
      nodal_supports: [],
      solid_bodies: [
        {
          id: 1,
          name: "",
          material: 1,
          ...surface,
          mesh: {
            size: size(0.5 * p.width),
            face_sizes: [
              {
                faces: [LUG_FACES.hole],
                size: size(sizeInHole(p, 1000 * defaultSize(surface))),
              },
            ],
          },
          supports: [
            { id: 1, faces: [LUG_FACES.foot], hold: { kind: "Fixed" } },
          ],
        },
      ],
    },
    {
      ...analysis("Q", [
        loadCase(1, "G - Permanent"),
        loadCase(2, "Q - Pull", {
          solid_loads: [
            {
              id: 1,
              solid_body_id: 1,
              faces: [LUG_FACES.hole],
              load: {
                kind: "Pin",
                magnitude: kN(p.pull),
                direction: [round(Math.cos(pull)), round(Math.sin(pull)), 0],
              },
            },
          ],
        }),
      ]),
      unity_checks: [stressCheck("stress-1")],
    },
  );
}

const BUILD: {
  [K in StartModelKind]: (params: StartParams[K], name: string) => Doc;
} = {
  shed: buildShed,
  truss: buildTruss,
  beam: buildContinuousBeam,
  lug: buildLug,
};

export function buildStartModel<K extends StartModelKind>(
  kind: K,
  params: StartParams[K],
  projectName: string,
): Doc {
  return {
    ...BUILD[kind](params, projectName),
    [START_MODEL_KEY]: {
      kind,
      params: clampParams(kind, params),
      ...((kind === "truss" || kind === "beam") && { free_ends: true }),
    },
  };
}

/**
 * The numbers a start model was built from travel in its own JSON, so "Edit
 * shed…" still works after a reload of the draft or a save and open. The
 * engine and FERS_core solve a model with an unknown key at the root as if it
 * were not there (pinned in startModels.integration.test.ts), but the engine
 * warns about it, so a solve goes out `withoutRecords` (recordKeys.ts). The
 * generated FERSFromJSON drops the key, so every load path puts it back with
 * `withRecords`.
 */
export type StartModelRecord = {
  [K in StartModelKind]: {
    kind: K;
    params: StartParams[K];
    /** On a beam or truss whose ends can turn sideways as built: `withFreeEnds`. */
    free_ends?: true;
  };
}[StartModelKind];

export function startModelOf(doc: unknown): StartModelRecord | null {
  if (!doc || typeof doc !== "object") return null;
  const raw = (doc as Doc)[START_MODEL_KEY] as Doc | null | undefined;
  if (!raw || typeof raw !== "object") return null;
  const kind = START_KINDS.find((known) => known === raw.kind);
  if (!kind) return null;
  if (!raw.params || typeof raw.params !== "object") return null;
  // A field added after the model was made takes its default.
  const params = clampParams(kind, {
    ...START_DEFAULTS[kind],
    ...(raw.params as object),
  } as StartParams[typeof kind]);
  return {
    kind,
    params,
    ...(raw.free_ends === true && { free_ends: true }),
  } as StartModelRecord;
}

/** `target` with the record `source` carries, if it carries one. */
export function withStartModel<T extends object>(
  target: T,
  source: unknown,
): T {
  const record = startModelOf(source);
  return record ? ({ ...target, [START_MODEL_KEY]: record } as T) : target;
}

/**
 * A beam or truss of the form as it is built now: until 30 December 2026 its
 * supports kept its ends from turning sideways. Once: the record says it is
 * done, so that a support someone holds afterwards stays held. Not where it was
 * stood up as a column, whose twist those supports hold.
 */
export function withFreeEnds<T extends object>(model: T): T {
  const record = startModelOf(model);
  if (!record || record.free_ends) return model;
  if (record.kind !== "truss" && record.kind !== "beam") return model;
  const doc = (model as { model?: FERS["model"] }).model;
  const ofForm = (id: unknown) => id === PIN.id || id === ROLLER.id;
  const ends = (doc?.nodes ?? []).filter((n) => ofForm(n.nodal_support));
  if (ends.some((n) => n.Y !== ends[0]!.Y || n.Z !== ends[0]!.Z)) return model;
  const held = (s: NodalSupport) =>
    ofForm(s.id) &&
    [s.Y, s.Z, s.RX, s.RY].every((c) => c?.condition_type === "Fixed") &&
    s.RZ?.condition_type === "Free";
  return {
    ...model,
    [START_MODEL_KEY]: { ...record, free_ends: true },
    ...(doc?.nodal_supports?.some(held) && {
      model: {
        ...doc,
        nodal_supports: doc.nodal_supports.map((s) =>
          held(s) ? { ...s, RY: { ...s.RY, condition_type: "Free" } } : s,
        ),
      },
    }),
  };
}

/**
 * Whether the model differs from what its numbers build: a value typed in a
 * table, a load added, a calculation setting. Results do not count, nor does
 * the name, which the form derives in the reader's language, nor what `finish`
 * puts on the model again.
 */
export function changedByHand(
  current: object,
  record: StartModelRecord,
  finish: (built: Doc) => object = (built) => built,
): boolean {
  const name =
    ((current as Doc).settings as { general_info?: { project_name?: string } })
      ?.general_info?.project_name ?? "";
  const rebuilt = finish(buildStartModel(record.kind, record.params, name));
  return !sameContent(comparable(current), comparable(rebuilt));
}

// Both sides through JSON and the load mapper, as the editor holds a model, and
// without a usual expansion: a model saved before materials had one is the same.
function comparable(doc: object): unknown {
  const loaded = FERSFromJSON(JSON.parse(JSON.stringify(doc)));
  const materials = loaded.model.materials.map((m) =>
    m.thermal_expansion === expansionPerCelsius(m)
      ? { ...m, thermal_expansion: undefined }
      : m,
  );
  return {
    ...loaded,
    model: { ...loaded.model, materials },
    results: undefined,
  };
}

/**
 * Deep equality where a missing key, null and an empty list are the same, and
 * numbers may differ by unit round-off (the tables convert through 12 digits).
 */
function sameContent(a: unknown, b: unknown): boolean {
  const absent = (v: unknown) =>
    v == null || (Array.isArray(v) && v.length === 0);
  if (absent(a) || absent(b)) return absent(a) && absent(b);
  if (typeof a === "number" && typeof b === "number") {
    return Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
  }
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  if (Array.isArray(a)) {
    const list = b as unknown[];
    return (
      a.length === list.length && a.every((v, i) => sameContent(v, list[i]))
    );
  }
  const x = a as Doc;
  const y = b as Doc;
  for (const key of new Set([...Object.keys(x), ...Object.keys(y)])) {
    if (!sameContent(x[key], y[key])) return false;
  }
  return true;
}

export interface PreviewDrawing {
  /** Projected member lines, model metres, y up. */
  lines: [number, number, number, number][];
  /** Projected supported nodes. */
  supports: [number, number][];
  bounds: { minX: number; maxX: number; minY: number; maxY: number };
}

/**
 * The model drawn flat for the form's preview: X right, Y up, and Z drawn
 * receding up and to the right (a cabinet view), so a planar model in XY is
 * its own elevation.
 */
export function previewDrawing(doc: Doc): PreviewDrawing {
  const model = doc.model as {
    nodes: {
      id: number;
      X: number;
      Y: number;
      Z: number;
      nodal_support: number | null;
    }[];
    members: { start_node_id: number; end_node_id: number }[];
  };
  const cx = 0.5 * Math.cos(Math.PI / 6);
  const cy = 0.5 * Math.sin(Math.PI / 6);
  const at = new Map(
    model.nodes.map((nd) => [
      nd.id,
      [nd.X + nd.Z * cx, nd.Y + nd.Z * cy] as const,
    ]),
  );
  const lines = model.members.map((m) => {
    const [x1, y1] = at.get(m.start_node_id)!;
    const [x2, y2] = at.get(m.end_node_id)!;
    return [x1, y1, x2, y2] as [number, number, number, number];
  });
  const supports = model.nodes
    .filter((nd) => nd.nodal_support != null)
    .map((nd) => [...at.get(nd.id)!] as [number, number]);
  const xs = [...at.values()].map(([x]) => x);
  const ys = [...at.values()].map(([, y]) => y);
  return {
    lines,
    supports,
    bounds: {
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
    },
  };
}
