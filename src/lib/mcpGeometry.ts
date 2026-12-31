// src/lib/mcpGeometry.ts
// ─────────────────────────────────────────────────────────────────────────────
// Arbitrary geometry authoring for the MCP agent surface: `build_model` (any
// node/member graph) and `create_section` (cross-sections).
//
// Same contract as mcpMutations.ts — every exported tool is
// `(args) => MutationResult`, so the route registers them uniformly and the
// output of one tool is the input of the next.
//
// The defensive code below is not paranoia; each guard corresponds to a
// behaviour that was reproduced against the 0.2.52 WASM engine and is SILENT:
//
//   * An UNDER-RESTRAINED model did not error on 0.2.52: a planar truss with no
//     out-of-plane restraint returned dz = 16138 m with converged:true and no
//     warning. Since 0.2.60/0.2.63 the engine flags it (`singular_model`,
//     converged:false) once a load excites the free direction, and an in-plane
//     load on it still gives the right in-plane answer (re-measured on 0.2.71).
//     plane:"XY" still pins Z/RX/RY at EVERY joint, and a global translation
//     direction with no restraint anywhere is still rejected here: refusing
//     early names the cause, where the flag only says the numbers are unusable.
//   * `analysis.options.dimensionality` "2D" holds every node out of the
//     model's plane since engine 0.2.140; before it, 2D and 3D gave
//     bit-identical deflections. plane:"XY" pins them itself either way.
//   * A VERTICAL member resists sway along global X with its WEAK axis (i_y),
//     because the member local frame is built off a global-Y reference vector
//     that flips to global Z within 0.81° of vertical. Measured on a 6 m
//     cantilever column: 1.1357 m at rotation_angle 0 vs 0.0820 m at 90 — a
//     13.8× difference the solver never warns about.
//   * `limit_state: null` on a combination makes every later unity check
//     evaluate NOTHING and report max_utilization 0, which reads as a pass. So
//     generated combinations carry "ULS" (the existing defaultCombination() in
//     mcp-modelBuilders.ts emits null and is deliberately not reused here).
//   * `Section`, `Member`, `NodalSupport` and `AnalysisOptions` have no
//     serde(deny_unknown_fields): a misspelled key is dropped and you get the
//     default. `Ec3SectionParams` is one of the few structs that DOES deny them.
//     So every key this module accepts is whitelisted before it is written.
//   * Load `direction` is NOT normalised by the engine — magnitude is multiplied
//     component-wise, so [0,-2,0] doubles the load. Directions are unit vectors
//     here and the size lives in `magnitude`.
// ─────────────────────────────────────────────────────────────────────────────

import {
  automaticCombinations,
  automaticSetNotes,
  coerceNumber,
  combinationRows,
  listOf,
  nextId,
  parseJsonArg,
  parseModel,
  type MutationResult,
} from "~/lib/mcpMutations";
import {
  analysisOptions,
  fcPsiOf,
  isMaterialPreset,
  material,
  memberRecord,
  modelExtras,
  namedSection,
  rectangleSection,
  settings,
  MATERIAL_PRESETS,
  XY_PLANE_COLUMN_ROTATION_DEG,
  CHECK_CONCRETE_COVER_MM,
  parseBars,
  parseLinks,
  psiConcreteChoice,
  materialRows,
  resolveMaterialArg,
  startOf,
  type MaterialChoice,
  type MaterialPreset,
} from "~/lib/mcp-modelBuilders";
import {
  DOF_NAMES,
  FIXED,
  FREE,
  holdFlat,
  type Cond,
  type Dof6,
  type DofName,
} from "~/lib/flatHolds";
import { idRanges } from "~/lib/idRanges";
import { getLibrarySection } from "~/lib/librarySections";
import { loadsAcross } from "~/lib/loadsAcross";
import { axesOf } from "~/lib/memberAxes";
import { renewedSection } from "~/lib/olderModels";
import { freeName } from "~/lib/resultNames";
import {
  commandsToModelUnits,
  materialToModelUnits,
  metresPerModelLength,
  sectionToModelUnits,
  yieldStressSI,
} from "~/lib/section/modelUnits";
import { sectionEc3, SOLID_BAR_CURVES } from "~/lib/section/ec3Classification";
import { dimensionsProfile } from "~/lib/section/profile";
import { roundBar, sectionSize } from "~/lib/section/sectionSize";
import { computeFull, MESH_PRESETS } from "~/lib/section/computeSection";
import {
  barsOfOutline,
  barsOfRing,
  concreteShape,
  rowInOutline,
  type ConcreteShape,
} from "~/lib/section/outlineReinforcement";
import {
  reinforcementOfBars,
  reinforcementOfLayout,
} from "~/lib/section/reinforcement";
import { buildFromDimensions } from "~/lib/section/templates";
import { toSectionPatch } from "~/lib/section/toSection";
import { resolveMaterialValue } from "~/lib/beamParamAliases";
import { miss, missedOption, type Miss } from "~/lib/mcp-core/miss";
import { FREE_MEMBER_LIMIT, PRO_MEMBER_LIMIT } from "~/lib/limits";
import { isSteelLike } from "~/lib/materialFamily";
import { solveAssumptions } from "~/lib/solveAssumptions";
import { springTexts } from "~/lib/springUnits";
import { isSteel, steelModulusProblem } from "~/lib/steelModulus";
import { touchProblems } from "~/lib/touchProblems";
import type { SectionDimensions } from "~/data/sectionDimensions";
import type { Material, Member, Node, Section, ShapeCommand } from "~/types";
import type FERS from "~/types/extendedFERS";

// The FERS document is an open JSON schema that grows with the engine; typing it
// structurally here would only duplicate src/types/generated.ts and go stale.
// mcpMutations.ts makes the same trade for the same reason.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

const NONLINEAR_METHOD_KEYS: Readonly<Record<string, string>> = {
  PDELTA: "P_DELTA",
  COROTATIONAL: "COROTATIONAL",
  COROT: "COROTATIONAL",
};

const fail = (error: string, misses?: Miss[]): MutationResult => ({
  ok: false,
  error,
  ...(misses?.length ? { misses } : {}),
});

type Failed = { ok: false; error: string; misses?: Miss[] };

/** kN, kN/m and kNm on the wire; the engine is strictly SI newtons. */
const KN = 1000;

/** Free tier hard-errors at 101 members ("LimitExceeded"), verified. */

// ─────────────────────────────────────────────────────────────────────────────
// Section construction — shared by create_section and build_model's `sections`
// ─────────────────────────────────────────────────────────────────────────────

const SECTION_SHAPES = [
  "library",
  "rect",
  "circle",
  "chs",
  "rhs",
  "shs",
  "box",
  "i",
  "t",
  "custom",
] as const;
type SectionShape = (typeof SECTION_SHAPES)[number];

/**
 * Keys a section spec may carry. `Section` itself has no deny_unknown_fields —
 * `moment_of_inertia_y` solves happily and is ignored — so unknown keys are
 * rejected here rather than silently producing a defaulted section.
 */
const SECTION_KEYS = new Set([
  "name",
  "shape",
  "library_name",
  "h_mm",
  "b_mm",
  "d_mm",
  "t_mm",
  "tf_mm",
  "tw_mm",
  "area",
  "i_y",
  "i_z",
  "j",
  "wel_y",
  "wel_z",
  "wpl_y",
  "wpl_z",
  "i_w",
  "a_sy",
  "a_sz",
  "ec3",
  "reinforcement",
  "material",
]);

const REINFORCEMENT_KEYS = new Set([
  "cover_mm",
  "bars",
  "bottom",
  "top",
  "sides",
  "links",
  "link_legs",
  "f_yk_MPa",
]);

const REINFORCEMENT_EXAMPLE =
  '{"cover_mm":30,"bottom":"4ø20","top":"2ø12","links":"ø8-200"}';
const RING_EXAMPLE = '{"cover_mm":30,"bars":"8ø16","links":"ø8-200"}';

/**
 * `reinforcement` of a section: bars per face ("4ø20") or in a ring, cover and
 * links in mm, placed as `Section.reinforcement` in metres. `bottom` is the −y
 * face, for a T the foot of its web.
 */
function reinforcementBlock(
  raw: unknown,
  shape: "rect" | "circle" | "t" | "box",
  on: ConcreteShape,
): { ok: true; reinforcement?: Doc } | { ok: false; error: string } {
  const ring = on.kind === "circle";
  const example = ring ? RING_EXAMPLE : REINFORCEMENT_EXAMPLE;
  const parsed = parseJsonArg(raw, "reinforcement");
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value == null) return { ok: true };
  if (typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return {
      ok: false,
      error: `reinforcement must be a JSON object, e.g. ${example}.`,
    };
  }
  const src = parsed.value as Doc;
  const bad = Object.keys(src).filter((k) => !REINFORCEMENT_KEYS.has(k));
  if (bad.length) {
    return {
      ok: false,
      error: `reinforcement: unknown field(s) ${bad.join(", ")}. Valid keys: ${[...REINFORCEMENT_KEYS].join(", ")}.`,
    };
  }
  const misplaced = (
    ring
      ? ["bottom", "top", "sides"]
      : shape === "t"
        ? ["bars", "sides"]
        : ["bars"]
  ).filter((k) => src[k] != null && src[k] !== "");
  if (misplaced.length) {
    return {
      ok: false,
      error: `reinforcement.${misplaced.join(", ")}: ${
        ring
          ? `the bars of shape "circle" are one ring, e.g. ${example}.`
          : shape === "t"
            ? `shape "t" takes bottom (the foot of the web) and top (the flange), e.g. ${example}.`
            : `"bars" is the ring of shape "circle". Shape "${shape}" takes bottom, top and sides, e.g. ${example}.`
      }`,
    };
  }
  const face = (key: "bottom" | "top" | "sides" | "bars") => {
    const v = src[key];
    if (v == null || v === "") return { ok: true as const, value: null };
    const read = parseBars(String(v));
    return read
      ? {
          ok: true as const,
          value: { count: read.count, diameter: read.dia_mm / 1000 },
        }
      : {
          ok: false as const,
          error: `reinforcement.${key} is a number of bars and a diameter in mm, e.g. "4ø20", or US bars "4 #8"; got ${JSON.stringify(v)}.`,
        };
  };
  const bottom = face("bottom");
  if (!bottom.ok) return bottom;
  const top = face("top");
  if (!top.ok) return top;
  const sides = face("sides");
  if (!sides.ok) return sides;
  const round = face("bars");
  if (!round.ok) return round;
  let links = null;
  if (src.links != null && src.links !== "") {
    const read = parseLinks(String(src.links));
    if (!read) {
      return {
        ok: false,
        error: `reinforcement.links is a diameter and a spacing in mm, e.g. "ø8-200", or a US bar and inches "#3@8"; got ${JSON.stringify(src.links)}.`,
      };
    }
    const legs = num(src.link_legs) ?? 2;
    if (!(Number.isInteger(legs) && legs >= 1)) {
      return {
        ok: false,
        error:
          "reinforcement.link_legs is a whole number of legs per link set, 2 for one closed link.",
      };
    }
    links = {
      diameter: read.dia_mm / 1000,
      spacing: read.spacing_mm / 1000,
      legsY: legs,
      legsZ: legs,
    };
  }
  const cover = num(src.cover_mm) ?? CHECK_CONCRETE_COVER_MM;
  if (!(cover >= 0))
    return { ok: false, error: "reinforcement.cover_mm is not negative." };
  const fyk = num(src.f_yk_MPa);
  if (fyk !== undefined && !(fyk > 0))
    return { ok: false, error: "reinforcement.f_yk_MPa is above zero." };
  if (!bottom.value && !top.value && !sides.value && !round.value) {
    return {
      ok: false,
      error: `reinforcement names no bars: give ${ring ? "bars" : shape === "t" ? "bottom and/or top" : "bottom, top and/or sides"}, e.g. ${example}.`,
    };
  }
  const noRoom = (what: string) => ({
    ok: false as const,
    error: `reinforcement: the cover, the links and the bars leave no ${what === "noWidth" ? "width" : "depth"} in this section.`,
  });
  const fYk = fyk !== undefined ? fyk * 1e6 : null;
  if (on.kind === "rectangle") {
    const built = reinforcementOfLayout(on.dy, on.dz, {
      cover: cover / 1000,
      bottom: bottom.value,
      top: top.value,
      sides: sides.value,
      links,
      fYk,
    });
    return "error" in built
      ? noRoom(built.error)
      : { ok: true, reinforcement: built as unknown as Doc };
  }
  let bars;
  if (on.kind === "circle") {
    bars = barsOfRing(on.d, { cover: cover / 1000, bars: round.value!, links });
  } else {
    // Bars beside the ones in the corners, as `sides` of a rectangle counts them.
    const others = [];
    for (const side of sides.value ? (["left", "right"] as const) : []) {
      const { count, diameter } = sides.value!;
      const row = rowInOutline(
        on.outline,
        side,
        { count: count + 2, diameter },
        cover / 1000 + (links?.diameter ?? 0),
      );
      if ("error" in row) return noRoom(row.error);
      others.push(...row.slice(1, -1));
    }
    bars = barsOfOutline(on.outline, {
      cover: cover / 1000,
      rows: {
        ...(bottom.value ? { bottom: bottom.value } : {}),
        ...(top.value ? { top: top.value } : {}),
      },
      others,
      links,
    });
  }
  if ("error" in bars) return noRoom(bars.error);
  return {
    ok: true,
    reinforcement: reinforcementOfBars(bars, {
      links: links && { ...links, legsZ: 2 },
      fYk,
    }) as unknown as Doc,
  };
}

/** Ec3SectionParams DOES carry serde(deny_unknown_fields) — a typo is a hard error. */
const EC3_KEYS = new Set([
  "section_class",
  "buckling_curve_y",
  "buckling_curve_z",
  "buckling_curve_lt",
  "a_eff",
  "wel_y_eff",
  "wel_z_eff",
  "z_j",
  "a_v_y",
  "a_v_z",
]);
const EC3_CURVES = new Set(["A0", "A", "B", "C", "D"]);

interface SectionBuild {
  section: Doc;
  /** In metres, for a section whose check reads it. */
  outline?: ShapeCommand[];
  shape: SectionShape;
  notes: string[];
}

const norm = (s: string) => s.trim().toUpperCase().replace(/\s+/g, "");

function num(v: unknown): number | undefined {
  return coerceNumber(v);
}

function positive(v: unknown): number | undefined {
  const n = coerceNumber(v);
  return n !== undefined && n > 0 ? n : undefined;
}

function ec3Block(
  raw: unknown,
): { ok: true; ec3?: Doc } | { ok: false; error: string } {
  const parsed = parseJsonArg(raw, "ec3");
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value === undefined) return { ok: true };
  if (
    !parsed.value ||
    typeof parsed.value !== "object" ||
    Array.isArray(parsed.value)
  ) {
    return {
      ok: false,
      error:
        'ec3 must be a JSON object, e.g. {"buckling_curve_y":"B","buckling_curve_z":"C"}.',
    };
  }
  const src = parsed.value as Doc;
  const out: Doc = {};
  for (const [k, v] of Object.entries(src)) {
    if (v == null) continue; // LLM null padding — an explicit null would be written through
    if (!EC3_KEYS.has(k)) {
      return {
        ok: false,
        error: `ec3: unknown field "${k}". Ec3SectionParams is one of the FEW structs with deny_unknown_fields, so the solver would reject the whole document. Valid keys: ${[...EC3_KEYS].join(", ")}.`,
      };
    }
    if (k === "section_class") {
      const c = num(v);
      if (c === undefined || ![1, 2, 3, 4].includes(Math.round(c))) {
        return {
          ok: false,
          error: `ec3.section_class must be 1, 2, 3 or 4 (got ${JSON.stringify(v)}).`,
        };
      }
      out[k] = Math.round(c);
    } else if (k.startsWith("buckling_curve_")) {
      const curve = String(v).trim().toUpperCase();
      if (!EC3_CURVES.has(curve)) {
        return {
          ok: false,
          error: `ec3.${k} must be one of A0, A, B, C, D (alpha 0.13/0.21/0.34/0.49/0.76). Got "${String(v)}".`,
        };
      }
      out[k] = curve;
    } else {
      const n = num(v);
      if (n === undefined)
        return { ok: false, error: `ec3.${k} must be a number.` };
      out[k] = n;
    }
  }
  return { ok: true, ec3: Object.keys(out).length ? out : undefined };
}

/**
 * Turn one section spec into a solver-ready `Section` record.
 *
 * Axis convention (canonical across FERS): local z is the STRONG axis, so for a
 * section of depth h and width b, i_z = b·h³/12 and i_y = h·b³/12. Swapping them
 * is the single most common authoring error and nothing downstream can detect it.
 */
function buildSection(
  spec: Doc,
  id: number,
  mat: Doc,
  doc?: Doc,
): { ok: true; build: SectionBuild } | Failed {
  const materialId = mat.id as number;
  const bad = Object.keys(spec).filter((k) => !SECTION_KEYS.has(k));
  if (bad.length) {
    return {
      ok: false,
      error: `section "${String(spec.name ?? "?")}": unknown field(s) ${bad.join(", ")}. Section has no deny_unknown_fields, so the solver would SILENTLY ignore these and use a default. Valid: ${[...SECTION_KEYS].sort().join(", ")}.`,
      misses: bad.map((k) => miss("unknown_field", `section.${k}`)),
    };
  }

  const name =
    typeof spec.name === "string" && spec.name.trim() ? spec.name.trim() : null;
  const libName =
    typeof spec.library_name === "string" && spec.library_name.trim()
      ? spec.library_name.trim()
      : null;
  if (!name && !libName)
    return { ok: false, error: "every section needs a `name`." };

  // Default: a library profile if the name looks up, otherwise custom numbers.
  let shape: SectionShape;
  if (spec.shape != null && String(spec.shape).trim() !== "") {
    const said = String(spec.shape).trim().toLowerCase();
    const s = said === "tee" ? "t" : said;
    if (!(SECTION_SHAPES as readonly string[]).includes(s)) {
      return {
        ok: false,
        error: `shape "${String(spec.shape)}" is not supported. Use one of: ${SECTION_SHAPES.join(", ")}.`,
        misses: [missedOption("shape", spec.shape)],
      };
    }
    shape = s as SectionShape;
  } else {
    shape = getLibrarySection(libName ?? name ?? "") ? "library" : "custom";
  }

  const ec3 = ec3Block(spec.ec3);
  if (!ec3.ok) return { ok: false, error: ec3.error };

  const notes: string[] = [];
  const label = name ?? libName ?? `Section ${id}`;
  const mm = (v: unknown) => {
    const n = positive(v);
    return n === undefined ? undefined : n / 1000;
  };

  let section: Doc;
  let outline: ShapeCommand[] | undefined;
  const steel = isSteelLike(mat as Material);
  const lookup = libName ?? name ?? "";
  const notInLibrary = (): Failed => ({
    ok: false,
    error: `"${lookup}" is not in the section library. For a library profile, call list_sections for the exact spellings (IPE300, HEB240, "CHS 114.3x5", "RHS 100x50x5", "UB 457x191x67", …). For your own section, give shape "rect"/"chs"/… with its dimensions, or shape "custom" with area, i_y, i_z and j.`,
    misses: [miss("section", lookup)],
  });
  const shapeGiven = spec.shape != null && String(spec.shape).trim() !== "";
  // Nothing but a name: null and "" are how an LLM client pads a field it
  // leaves out.
  const nameOnly = Object.entries(spec).every(
    ([k, v]) => k === "name" || k === "library_name" || v == null || v === "",
  );

  if (shape === "library") {
    const geom = getLibrarySection(lookup);
    if (!geom) return notInLibrary();
    section = namedSection(id, materialId, label, geom) as Doc;
  } else if (shape === "custom") {
    // A name alone, or a library_name, that is no library profile was meant as
    // one; "custom requires area…" would send the caller the wrong way.
    if (!shapeGiven && (libName || nameOnly)) return notInLibrary();
    const area = positive(spec.area);
    const i_y = positive(spec.i_y);
    const i_z = positive(spec.i_z);
    const j = positive(spec.j);
    const missing = [
      area === undefined ? "area (m²)" : null,
      i_y === undefined ? "i_y (m⁴, weak)" : null,
      i_z === undefined ? "i_z (m⁴, strong)" : null,
      j === undefined ? "j (m⁴)" : null,
    ].filter(Boolean);
    if (missing.length) {
      return {
        ok: false,
        error: `section "${label}": shape "custom" requires ${missing.join(", ")}, all strictly positive and in SI. i_y/i_z/j/area have no serde default: a missing one is a hard "missing field" parse error, and a MISTYPED one is silently ignored and defaulted.`,
      };
    }
    section = {
      id,
      name: label,
      material: materialId,
      h: mm(spec.h_mm) ?? null,
      b: mm(spec.b_mm) ?? null,
      i_y,
      i_z,
      j,
      area,
      shape_path: null,
    };
  } else {
    const fy = yieldStressSI(mat, doc);
    const built = parametricSection(shape, spec, id, materialId, label, mm, fy);
    if (!built.ok) return built;
    section = built.section;
    // The concrete check reads the outline; steel is checked by its plates.
    if (shape === "t" || !steel) outline = built.outline;
    if (!steel) {
      delete section.profile;
      delete section.ec3;
    }
    notes.push(...built.notes);
  }

  // Caller-supplied EC3 / shear data always wins over the generated numbers.
  for (const k of [
    "wel_y",
    "wel_z",
    "wpl_y",
    "wpl_z",
    "i_w",
    "a_sy",
    "a_sz",
  ] as const) {
    const v = positive(spec[k]);
    if (v !== undefined) section[k] = v;
  }
  // A caller's ec3 refines the catalogue's (a library section already carries
  // its buckling curves); it does not wipe the curves it leaves out.
  const given: Doc = ec3.ec3 ?? {};
  if (ec3.ec3)
    section.ec3 = { ...((section.ec3 as Doc | undefined) ?? {}), ...given };
  const make = MAKE_NOTE[shape];
  if (steel && make && !(given.buckling_curve_y && given.buckling_curve_z))
    notes.push(`Section "${label}": ${make}`);
  const solved = doc && renewedSection(section as Section, doc as FERS);
  if (given.buckling_curve_lt && solved && solved !== section)
    notes.push(
      `Section "${label}": solved with curve ${String(solved.ec3?.buckling_curve_lt).toLowerCase()} for lateral-torsional buckling, not ${String(given.buckling_curve_lt).toLowerCase()} (EN 1993-1-1 Table 6.4).`,
    );

  const si = numbersNotSi(section, mat, doc);
  if (si.error) return { ok: false, error: si.error };
  if (si.note) notes.push(si.note);

  const withBars = spec.reinforcement != null && spec.reinforcement !== "";
  if (withBars) {
    const on = concreteShape(
      { ...section, shape_path: outline ? 0 : null } as unknown as Section,
      outline ? [{ id: 0, name: label, shape_commands: outline }] : [],
    );
    if (
      !on ||
      !(
        shape === "rect" ||
        shape === "circle" ||
        shape === "t" ||
        shape === "box"
      )
    ) {
      return {
        ok: false,
        error: `section "${label}": reinforcement goes on shape "rect" (h_mm, b_mm), "t" (h_mm, b_mm, tf_mm, tw_mm), "box" (h_mm, b_mm, t_mm) or "circle" (d_mm)${steel ? ", in concrete" : ""}.`,
      };
    }
    const bars = reinforcementBlock(spec.reinforcement, shape, on);
    if (!bars.ok)
      return { ok: false, error: `section "${label}": ${bars.error}` };
    if (bars.reinforcement) section.reinforcement = bars.reinforcement;
    if (on.kind !== "rectangle")
      notes.push(
        `Section "${label}": Ec2Concrete checks this shape; Aci318Concrete covers solid rectangles only.${shape === "t" ? " All of b_mm counts as flange: give the effective width (EN 1992-1-1 5.3.2.1), which depends on the span." : ""}`,
      );
  }

  // The steel moduli say nothing about a reinforced section.
  if (!withBars && (section.wel_y == null || section.wpl_y == null)) {
    notes.push(
      `Section "${label}" has no ${[
        section.wel_y == null ? "wel_y" : null,
        section.wpl_y == null ? "wpl_y" : null,
        section.i_w == null ? "i_w" : null,
      ]
        .filter(Boolean)
        .join(
          "/",
        )}. An EC3 check on it does NOT fail — it reports utilization 0.0, status Green and an explanatory message, which reads as a clean pass. Use shape "library" for a rolled profile, or supply the moduli.`,
    );
  } else if (!withBars && section.i_w == null) {
    notes.push(
      `Section "${label}" has no i_w: an EC3 check on it leaves out lateral-torsional buckling, and says so in its message.`,
    );
  }

  return { ok: true, build: { section, outline, shape, notes } };
}

/**
 * Adds a section's outline to the model, in the place of that of the section it
 * replaces unless another section is drawn with it too.
 */
function storeOutline(
  modelBlock: Doc,
  section: Doc,
  outline: ShapeCommand[],
  replaced?: Doc,
) {
  const paths = listOf(modelBlock, "shape_paths");
  const own =
    replaced?.shape_path != null &&
    !listOf(modelBlock, "sections").some(
      (s) => s !== replaced && s.shape_path === replaced.shape_path,
    );
  const at = own ? paths.findIndex((p) => p.id === replaced.shape_path) : -1;
  const path = {
    id: at >= 0 ? paths[at]!.id : nextId(paths),
    name: section.name,
    shape_commands: outline,
  };
  if (at >= 0) paths[at] = path;
  else paths.push(path);
  section.shape_path = path.id;
}

/**
 * What the steel checks read beside the moduli: the plates, the shear areas and
 * the buckling curves.
 */
function steelCheckFields(
  dims: SectionDimensions,
  area: number,
  fy: number,
  box = false,
): Doc {
  const profile = dimensionsProfile(dims);
  if (profile && box) profile.welded = true;
  const fabrication = profile?.welded ? "welded" : "hot_rolled";
  return { profile, ec3: sectionEc3(dims, fy, area, { fabrication }).ec3 };
}

const HOT_FINISHED =
  'buckling curve a (a0 in S460), that of a hot-finished tube (EN 10210). A cold-formed one (EN 10219) takes c: give ec3 {"buckling_curve_y":"C","buckling_curve_z":"C"}.';

/** Its sizes do not say how a hollow section was made, and its curve hangs on it. */
const MAKE_NOTE: Partial<Record<SectionShape, string>> = {
  chs: HOT_FINISHED,
  rhs: HOT_FINISHED,
  shs: HOT_FINISHED,
  box: 'buckling curve b, that of a box welded from plates. A tube is shape "rhs".',
};

/** Closed-form parametric shapes. rect/circle/chs are exact; see the notes. */
function parametricSection(
  shape: Exclude<SectionShape, "library" | "custom">,
  spec: Doc,
  id: number,
  materialId: number,
  label: string,
  mm: (v: unknown) => number | undefined,
  fy: number,
):
  | { ok: true; section: Doc; outline?: ShapeCommand[]; notes: string[] }
  | { ok: false; error: string } {
  const need = (v: number | undefined, what: string) =>
    v === undefined ? `${what} (mm, > 0)` : null;
  const notes: string[] = [];
  const base = (props: Doc): Doc => ({
    id,
    name: label,
    material: materialId,
    shape_path: null,
    ...props,
  });

  if (shape === "rect") {
    const h = mm(spec.h_mm);
    const b = mm(spec.b_mm);
    const missing = [need(h, "h_mm"), need(b, "b_mm")].filter(Boolean);
    if (missing.length)
      return {
        ok: false,
        error: `section "${label}": shape "rect" needs ${missing.join(" and ")}.`,
      };
    // Reuse the builders' rectangle so the Roark torsion constant cannot drift
    // between create_beam and this tool; only the name differs.
    const r = rectangleSection(id, materialId, h as number, b as number, true);
    return { ok: true, notes, section: { ...r, name: label } };
  }

  if (shape === "circle") {
    const d = mm(spec.d_mm);
    if (d === undefined)
      return {
        ok: false,
        error: `section "${label}": shape "circle" needs d_mm (outside diameter, mm).`,
      };
    const i = (Math.PI * d ** 4) / 64;
    return {
      ok: true,
      notes,
      section: base({
        h: d,
        b: d,
        area: (Math.PI * d ** 2) / 4,
        i_y: i,
        i_z: i,
        j: 2 * i,
        wel_y: i / (d / 2),
        wel_z: i / (d / 2),
        wpl_y: d ** 3 / 6,
        wpl_z: d ** 3 / 6,
        profile: { kind: "SolidRound" },
        ec3: { ...SOLID_BAR_CURVES },
      }),
    };
  }

  if (shape === "chs") {
    const d = mm(spec.d_mm);
    const t = mm(spec.t_mm);
    const missing = [need(d, "d_mm"), need(t, "t_mm")].filter(Boolean);
    if (missing.length)
      return {
        ok: false,
        error: `section "${label}": shape "chs" needs ${missing.join(" and ")}.`,
      };
    const di = (d as number) - 2 * (t as number);
    if (di <= 0)
      return {
        ok: false,
        error: `section "${label}": chs wall t_mm is too thick for d_mm (inner diameter would be ${(di * 1000).toFixed(1)} mm).`,
      };
    const area = (Math.PI * ((d as number) ** 2 - di ** 2)) / 4;
    const i = (Math.PI * ((d as number) ** 4 - di ** 4)) / 64;
    return {
      ok: true,
      notes,
      section: base({
        h: d,
        b: d,
        area,
        i_y: i,
        i_z: i,
        j: 2 * i,
        wel_y: i / ((d as number) / 2),
        wel_z: i / ((d as number) / 2),
        wpl_y: ((d as number) ** 3 - di ** 3) / 6,
        wpl_z: ((d as number) ** 3 - di ** 3) / 6,
        ...steelCheckFields({ kind: "chs", d, t }, area, fy),
      }),
    };
  }

  if (shape === "rhs" || shape === "shs" || shape === "box") {
    const h = mm(spec.h_mm) ?? mm(spec.b_mm);
    const b = mm(spec.b_mm) ?? mm(spec.h_mm);
    const t = mm(spec.t_mm);
    const missing = [need(h, "h_mm"), need(t, "t_mm")].filter(Boolean);
    if (missing.length)
      return {
        ok: false,
        error: `section "${label}": shape "${shape}" needs ${missing.join(" and ")} (b_mm defaults to h_mm for a square).`,
      };
    const hi = (h as number) - 2 * (t as number);
    const bi = (b as number) - 2 * (t as number);
    if (hi <= 0 || bi <= 0)
      return {
        ok: false,
        error: `section "${label}": wall t_mm is too thick for h_mm × b_mm.`,
      };
    const area = (h as number) * (b as number) - hi * bi;
    const i_z = ((b as number) * (h as number) ** 3 - bi * hi ** 3) / 12;
    const i_y = ((h as number) * (b as number) ** 3 - hi * bi ** 3) / 12;
    // Bredt thin-wall torsion — about 2.3% low against a rolled RHS.
    const am =
      ((h as number) - (t as number)) * ((b as number) - (t as number));
    const per =
      2 * ((h as number) - (t as number) + ((b as number) - (t as number)));
    notes.push(
      `Section "${label}": the Bredt thin-wall torsion constant for a hollow section is ~2.3% below a rolled RHS/SHS; area and inertias are exact.`,
    );
    return {
      ok: true,
      notes,
      outline:
        shape === "box"
          ? buildFromDimensions({ kind: "rhs", h, b, t })
          : undefined,
      section: base({
        h,
        b,
        area,
        i_y,
        i_z,
        j: (4 * am ** 2 * (t as number)) / per,
        wel_y: i_y / ((b as number) / 2),
        wel_z: i_z / ((h as number) / 2),
        wpl_y: ((h as number) * (b as number) ** 2 - hi * bi ** 2) / 4,
        wpl_z: ((b as number) * (h as number) ** 2 - bi * hi ** 2) / 4,
        ...steelCheckFields(
          { kind: "rhs", h, b, t },
          area,
          fy,
          shape === "box",
        ),
      }),
    };
  }

  // shape === "i" or "t"
  const h = mm(spec.h_mm);
  const b = mm(spec.b_mm);
  const tf = mm(spec.tf_mm);
  const tw = mm(spec.tw_mm);
  const missing = [
    need(h, "h_mm"),
    need(b, "b_mm"),
    need(tf, "tf_mm"),
    need(tw, "tw_mm"),
  ].filter(Boolean);
  if (missing.length)
    return {
      ok: false,
      error: `section "${label}": shape "${shape}" needs ${missing.join(", ")}.`,
    };
  const hw = (h as number) - (shape === "t" ? 1 : 2) * (tf as number);
  if (hw <= 0)
    return {
      ok: false,
      error: `section "${label}": flange thickness tf_mm is too large for h_mm.`,
    };
  if ((tw as number) >= (b as number))
    return {
      ok: false,
      error: `section "${label}": web thickness tw_mm must be less than the flange width b_mm.`,
    };
  if (shape === "t") {
    const dims = { kind: "tee" as const, h, b, t_f: tf, t_w: tw };
    const outline = buildFromDimensions(dims);
    const { props } = computeFull(outline, { elements: MESH_PRESETS.coarse });
    return {
      ok: true,
      notes,
      outline,
      section: base({
        ...toSectionPatch(props, outline),
        ...steelCheckFields(dims, props.area, fy),
      }),
    };
  }
  const area = 2 * (b as number) * (tf as number) + hw * (tw as number);
  const i_z =
    ((b as number) * (h as number) ** 3 -
      ((b as number) - (tw as number)) * hw ** 3) /
    12;
  const i_y =
    (2 * (tf as number) * (b as number) ** 3 + hw * (tw as number) ** 3) / 12;
  notes.push(
    `Section "${label}": the parametric "i" generator assumes SHARP fillets. Against the rolled IPE300 it is 3.6% low on area, 4.3% low on i_z and 22% low on J — use it for WELDED plate girders, whose buckling curves it has, and shape:"library" for a rolled profile.`,
  );
  return {
    ok: true,
    notes,
    section: base({
      h,
      b,
      area,
      i_y,
      i_z,
      j:
        (2 * (b as number) * (tf as number) ** 3 + hw * (tw as number) ** 3) /
        3,
      // Doubly-symmetric I: Iw = I_weak · (h − tf)² / 4.
      i_w: (i_y * ((h as number) - (tf as number)) ** 2) / 4,
      wel_y: i_y / ((b as number) / 2),
      wel_z: i_z / ((h as number) / 2),
      wpl_y:
        ((tf as number) * (b as number) ** 2) / 2 +
        (hw * (tw as number) ** 2) / 4,
      wpl_z:
        (b as number) * (tf as number) * ((h as number) - (tf as number)) +
        ((tw as number) * hw ** 2) / 4,
      ...steelCheckFields({ kind: "i", h, b, t_f: tf, t_w: tw }, area, fy),
    }),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// create_section
// ─────────────────────────────────────────────────────────────────────────────

export const CREATE_SECTION_TOOL_DOC = `Add or replace a cross-section on an existing FERS model and optionally assign it to members. Give the numbers below in mm and SI: the section, and a new material, are stored in the model's own units.

THREE WAYS TO DEFINE IT:
1) LIBRARY — shape:"library" with library_name (or just \`name\`) set to a library profile — European IPE/HEA/HEB/HEM/UPE/RHS/SHS/CHS/L or UK UB/UC/PFC, e.g. "IPE300", "HEB240", "CHS 114.3x5", "RHS 100x50x5", "UB 457x191x67". This is the ONLY way to get exact rolled-profile properties (root fillets included) and it carries every EC3 modulus. Prefer it whenever a standard profile fits.
2) PARAMETRIC — shape:"rect" (h_mm, b_mm), "circle" (d_mm), "chs" (d_mm, t_mm), "rhs"/"shs"/"box" (h_mm, b_mm, t_mm) or "i"/"t" (h_mm, b_mm, tf_mm, tw_mm; a t has its flange at +y), dimensions in MILLIMETRES. All are exact but for the torsion J of rhs (Bredt, ~2% low) and the SHARP fillets of "i": against a rolled IPE300 3.6% low on area, 4.3% on i_z and 22% on J. Use "i" for WELDED plate girders, not for rolled profiles.
3) CUSTOM — shape:"custom" with your own SI numbers. area, i_y, i_z and j are MANDATORY and strictly positive, h_mm and b_mm too in a model not in metres; a MISTYPED one is silently ignored, giving a wrong answer that still solves.

AXIS CONVENTION: local z is the STRONG axis. For depth h and width b, i_z = b·h³/12 (strong, resists gravity on a horizontal member) and i_y = h·b³/12 (weak). Getting these the wrong way round is the most common authoring error and the solver cannot detect it.

EC3 CHECKS NEED MORE THAN STIFFNESS. An Ec3Steel check on a section lacking wel_y/wpl_y does not fail — it returns utilization 0.0, status Green and an explanatory message, which reads as a clean pass. So also give wel_y, wel_z, wpl_y, wpl_z and i_w (warping constant, m⁶); the parametric shapes compute these for you, i_w for "i" only: without it LTB is left out. In steel they also carry their EN 1993-1-1 buckling curves ("i" and "box" as welded, tubes as hot-finished) and are classed from their plates. "custom" carries neither: without ec3 {"buckling_curve_y":"C","buckling_curve_z":"B","buckling_curve_lt":"C","section_class":2} curve b and class 1 are assumed. Curves A0/A/B/C/D (alpha 0.13/0.21/0.34/0.49/0.76). ec3 overrides these, e.g. C for a cold-formed tube.

ASSIGNMENT: apply_to "all" reassigns every member, a JSON array of member ids reassigns those, a classification string reassigns every member in that group. A section whose name already exists is overwritten IN PLACE, keeping its id and all existing member references.`;

export interface CreateSectionArgs {
  model: unknown;
  name: unknown;
  shape?: unknown;
  library_name?: unknown;
  h_mm?: unknown;
  b_mm?: unknown;
  d_mm?: unknown;
  t_mm?: unknown;
  tf_mm?: unknown;
  tw_mm?: unknown;
  area?: unknown;
  i_y?: unknown;
  i_z?: unknown;
  j?: unknown;
  wel_y?: unknown;
  wel_z?: unknown;
  wpl_y?: unknown;
  wpl_z?: unknown;
  i_w?: unknown;
  a_sy?: unknown;
  a_sz?: unknown;
  ec3?: unknown;
  reinforcement?: unknown;
  material?: unknown;
  apply_to?: unknown;
}

/** The id of a material, and the material itself (in SI) if it is new. */
interface MaterialId {
  id: number;
  added?: ReturnType<typeof material>;
}

/** Append a material. `doc` gives the units to store it in; without one: SI. */
function addMaterial(materials: Doc[], choice: MaterialChoice, doc?: Doc) {
  const added = material(nextId(materials), choice);
  materials.push(materialToModelUnits(added, doc));
  return { id: added.id, added };
}

/** That of a material with these properties, appended when the model has none. */
function materialIdOf(
  materials: Doc[],
  choice: MaterialChoice,
  doc?: Doc,
): MaterialId {
  const props = ({ id: _id, name: _name, ...rest }: Doc) =>
    JSON.stringify(rest);
  const want = props(materialToModelUnits(material(0, choice), doc));
  const same = materials.find((m) => props(m) === want);
  return same ? { id: same.id as number } : addMaterial(materials, choice, doc);
}

/**
 * Resolve `material` to an id, appending a preset or own material to the model
 * if it is new. With none given: `kept`, that of the section being replaced, or
 * the model's first.
 */
function resolveMaterial(
  doc: Doc,
  wanted: unknown,
  kept?: unknown,
): ({ ok: true } & MaterialId) | Failed {
  const materials = listOf(doc.model as Doc, "materials");
  const append = (key: MaterialPreset) => ({
    ok: true as const,
    ...addMaterial(materials, key, doc),
  });
  if (
    (wanted !== null && typeof wanted === "object") ||
    (typeof wanted === "string" && wanted.trim().startsWith("{"))
  ) {
    const own = resolveMaterialArg(wanted, "steel_S355");
    if (!own.ok) return own;
    const choice = own.value ?? "steel_S355";
    return { ok: true, ...materialIdOf(materials, choice, doc) };
  }
  const want = wanted == null ? "" : String(wanted).trim();

  if (!want) {
    const present = materials.find((m) => m.id === kept) ?? materials[0];
    if (present) return { ok: true, id: present.id as number };
    return append("steel_S355");
  }

  const asId = coerceNumber(want);
  if (asId !== undefined && materials.some((m) => m.id === asId)) {
    return { ok: true, id: asId };
  }
  const byName = materials.find(
    (m) => typeof m.name === "string" && norm(m.name) === norm(want),
  );
  if (byName) return { ok: true, id: byName.id as number };

  const psi = fcPsiOf(want);
  if (psi != null)
    return {
      ok: true,
      ...materialIdOf(materials, psiConcreteChoice(psi), doc),
    };

  // "C24", "S355": the shorthand the builders read.
  const alias = resolveMaterialValue(want, Object.keys(MATERIAL_PRESETS));
  const key = isMaterialPreset(want)
    ? want
    : alias.ok
      ? alias.value
      : undefined;
  if (key) {
    const preset = MATERIAL_PRESETS[key as MaterialPreset];
    const existing = materials.find(
      (m) => typeof m.name === "string" && norm(m.name) === norm(preset.name),
    );
    if (existing) return { ok: true, id: existing.id as number };
    return append(key as MaterialPreset);
  }

  return {
    ok: false,
    error: `material "${want}" is neither a preset (${Object.keys(MATERIAL_PRESETS).join(", ")}) nor a material already in this model (${materials.map((m) => `${m.id} "${String(m.name)}"`).join(", ") || "none"}).`,
    misses: [miss("material", want)],
  };
}

const digits = (v: number) => Number(v.toPrecision(3));

/**
 * How large a section is that gives no box, for the unit no limit can tell. No
 * radius of gyration is over half the side. "Together": a composite beam may
 * give the steel's area beside the whole I.
 */
function readAs({ area, i_y, i_z, h, b }: Doc): { read_as?: string } {
  if (h && b) return {};
  const side = (i: number) => digits(2 * Math.sqrt(i / area));
  return {
    read_as: `area ${digits(area)} m², i_y ${digits(i_y)} and i_z ${digits(i_z)} m⁴, together those of a section at least ${side(i_z)} m deep and ${side(i_y)} m wide`,
  };
}

/** What is wrong with numbers that are not SI (`error`) or may not be (`note`). */
function numbersNotSi(
  section: Doc,
  mat: Doc,
  doc?: Doc,
): { error?: string; note?: string } {
  const units = doc?.settings?.unit_settings;
  const label = `section "${section.name}"`;
  const give = `Give every number in m², m³, m⁴ and m⁶, area and j too, whatever the model's unit (${units?.lengthUnit ?? "m"}): they are converted for you.`;
  const size = sectionSize(section, mat, units);
  if (!size.boxed && metresPerModelLength(doc) !== 1)
    return {
      error: `${label}: give h_mm and b_mm too, the box it fits in, which shows whether its numbers are SI. ${give}`,
    };
  if (size.over.length) {
    const over = size.over
      .map((n) => `${n.field} ${digits(n.value)} (at most ${digits(n.most)})`)
      .join(", ");
    const axes = "i_z goes with h_mm, i_y with b_mm.";
    const stiff = size.over.some((n) => /^(area|i_[yz])$/.test(n.field))
      ? " A stiff dummy passes with 1 for area, i_y, i_z and j."
      : "";
    if (!size.boxed)
      return {
        error: `${label}: too large: ${over}. ${give} If it really is over ${size.unboxed}, give the box it fits in too: h_mm and b_mm. ${axes}${stiff}`,
      };
    const box = `${digits(section.h * 1000)} × ${digits(section.b * 1000)} mm`;
    return {
      error: `${label}: too large for ${box}: ${over}. ${size.swapped ? "The other way round they fit:" : give} ${axes}`,
    };
  }
  if (size.underRoundBar)
    return {
      note: `Section "${section.name}": i_y + i_z is ${digits(section.i_y + section.i_z)} m⁴, less than a solid round bar of ${digits(section.area)} m² has (${digits(roundBar(section.area))} m⁴), and no shape has less. Fine if one of the three is a stand-in or reduced, as in a truss bar or a plane frame; if not, the area is in another unit than i_y and i_z. ${give}`,
    };
  if (!size.boxed && size.largeOver)
    return {
      note: `Section "${section.name}": area ${digits(section.area)} m² is over ${size.largeOver}, which a section of its material seldom is. Fine if meant, but it may be a number in cm² or in². ${give} With h_mm and b_mm, the box it fits in, the numbers are checked.`,
    };
  return {};
}

/** Which units a model that is not in SI got its numbers in. */
function unitsNote(doc: Doc): string | null {
  const units = [
    ["lengthUnit", "m"],
    ["pressureUnit", "Pa"],
    ["densityUnit", "kg/m3"],
  ].map(([key, si]) => [doc.settings?.unit_settings?.[key!] ?? si, si]);
  if (units.every(([unit, si]) => unit === si)) return null;
  return `Units of this model: ${units.map(([unit]) => unit).join(", ")}. The section, a new material and \`properties\` are in those; what you give stays mm and SI.`;
}

export function createSection(args: CreateSectionArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const doc = parsed.model;
  const modelBlock = doc.model as Doc | undefined;
  if (!modelBlock || typeof modelBlock !== "object") {
    return fail(
      "This document has no `model` block — pass a full FERS document (from build_model, create_beam, create_frame or a loaded project).",
    );
  }

  if (typeof args.name !== "string" || !args.name.trim()) {
    return fail(
      'name is required — e.g. "IPE300" for a library profile, or "Main column" for your own section.',
    );
  }
  const name = args.name.trim();

  const sections = listOf(modelBlock, "sections");
  const existingIdx = sections.findIndex(
    (s) => typeof s?.name === "string" && norm(s.name) === norm(name),
  );
  const mat = resolveMaterial(
    doc,
    args.material,
    sections[existingIdx]?.material,
  );
  if (!mat.ok) return fail(mat.error, mat.misses);
  const id =
    existingIdx >= 0 ? (sections[existingIdx].id as number) : nextId(sections);

  const spec: Doc = { name };
  for (const k of SECTION_KEYS) {
    if (k === "name") continue;
    const v = (args as Doc)[k];
    if (v !== undefined && v !== null && v !== "") spec[k] = v;
  }
  delete spec.material; // already resolved to an id

  const materials = listOf(modelBlock, "materials");
  const used = materials.find((m) => m.id === mat.id) as Doc;
  const built = buildSection(spec, id, used, doc);
  if (!built.ok) return fail(built.error, built.misses);
  const { shape, notes } = built.build;
  const pressureUnit = doc.settings?.unit_settings?.pressureUnit;
  const oddSteel = steelModulusProblem(used, pressureUnit);
  if (oddSteel) notes.push(oddSteel);
  const noMaterial = !String(args.material ?? "").trim();
  if (noMaterial && shape === "library" && used && !isSteel(used, pressureUnit))
    notes.push(
      `No \`material\` was given, so this steel profile is in "${used.name}". Name a steel if it should be one.`,
    );
  const section = sectionToModelUnits(built.build.section, doc);
  const units = unitsNote(doc);

  if (built.build.outline)
    storeOutline(
      modelBlock,
      section,
      commandsToModelUnits(built.build.outline, doc),
      sections[existingIdx],
    );
  if (existingIdx >= 0) sections[existingIdx] = section;
  else sections.push(section);

  // ── assignment ──
  const applied: number[] = [];
  const target = looseJsonArg(args.apply_to);
  if (target !== undefined) {
    const members = listOf(modelBlock, "members");
    if (!members.length)
      return fail("apply_to was given but this model has no members.");
    let chosen: Doc[];
    if (Array.isArray(target)) {
      const ids = target.map((x) => Math.round(Number(x)));
      const missing = ids.filter((x) => !members.some((m) => m.id === x));
      if (missing.length) {
        return fail(
          `apply_to references member(s) ${missing.join(", ")}, which this model does not define (members: ${members.map((m) => m.id).join(", ")}).`,
        );
      }
      chosen = members.filter((m) => ids.includes(m.id as number));
    } else if (String(target).toLowerCase() === "all") {
      chosen = members;
    } else {
      const cls = String(target);
      chosen = members.filter(
        (m) =>
          typeof m.classification === "string" &&
          norm(m.classification) === norm(cls),
      );
      if (!chosen.length) {
        const groups = [
          ...new Set(
            members.map((m) => String(m.classification ?? "")).filter(Boolean),
          ),
        ];
        return fail(
          `apply_to "${cls}" matched no members. Use "all", a JSON array of member ids, or one of the classifications in this model: ${groups.join(", ") || "(none — no member carries a classification)"}.`,
        );
      }
    }
    if (noMaterial) {
      const had = chosen.map(
        (m) => sections.find((s) => s.id === m.section)?.material,
      );
      const left = materials.filter((m) => m !== used && had.includes(m.id));
      if (left.length)
        notes.push(
          `No \`material\` was given, so members in ${left.map((m) => `"${m.name}" (id ${m.id})`).join(" and ")} are now in "${used?.name}" (id ${mat.id}). Give the material they should have.`,
        );
    }
    for (const m of chosen) {
      m.section = id;
      applied.push(m.id as number);
    }
  }

  return {
    ok: true,
    model: doc,
    info: {
      section_id: id,
      name,
      shape,
      replaced_existing: existingIdx >= 0,
      material_id: mat.id,
      material: used?.name,
      ...(mat.added
        ? {
            material_added: mat.added.name,
            materials: materialRows([mat.added]),
          }
        : {}),
      properties: {
        area: section.area,
        i_y: section.i_y,
        i_z: section.i_z,
        j: section.j,
        ...(section.wel_z != null ? { wel_z: section.wel_z } : {}),
        ...(section.wpl_z != null ? { wpl_z: section.wpl_z } : {}),
        ...(section.i_w != null ? { i_w: section.i_w } : {}),
      },
      ...readAs(section),
      ...(units ? { units_note: units } : {}),
      applied_to_members: applied.length ? applied : null,
      ...(notes.length ? { notes } : {}),
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// build_model
// ─────────────────────────────────────────────────────────────────────────────

export const BUILD_MODEL_TOOL_DOC = `Build a complete, solver-ready FERS model from an arbitrary node/member graph: 3-D frames, trusses, pitched roofs, bracing, towers — anything create_beam/create_frame cannot express. Returns a model_ref handle for solve_model and the authoring tools, with the ids it built.

GEOMETRY (1-BASED). \`nodes\` is a JSON array of [X, Y, Z] triples in METRES, Y up (gravity is −Y). nodes[0] is node 1, and results come back under the numbers you wrote. \`members\` is a JSON array of [startNode, endNode] / [startNode, endNode, "SectionName"] / [startNode, endNode, "SectionName", {options}]; member ids are 1..N in the order given. Member options: rotation_angle (DEGREES, rolls the section about the member axis), type ("Truss" for a pin-jointed axial-only bar; also Tension/Compression/Cable/Rigid), hinge ("start"|"end"|"both" — releases both bending moments there; at a joint release only ONE member, or the node has no rotational stiffness left and the solve fails), classification (free-text group name; one member_set per distinct value, and unity checks can target it).

COLUMN ORIENTATION — READ THIS. FERS's strong bending axis is the LOCAL z axis (i_z > i_y for an I-section). A HORIZONTAL member bends strong-axis under gravity, but a VERTICAL member gets local z = global X, so it resists sway along global X with its WEAK axis i_y (13.8× too flexible on a cantilever column, and the solver does not warn). In plane "XY" this tool turns vertical bending members 90° for you (info.auto_rotation); in "3D" it only warns: set rotation_angle yourself.

SUPPORTS. \`supports\` maps a 1-based node number to a preset or an explicit DOF object: "fixed" (all 6 DOFs), "pinned" (X,Y,Z fixed, rotations free), "slides_x"/"slides_y"/"slides_z" (free along that global axis, the other two translations held), "holds_x"/"holds_y"/"holds_z" (only that translation held), "free". "roller_x|y|z" means slides_* here but holds_* in set_support: use the new names. info.supports states what each one holds. For anything else pass {"X":"fixed","Y":"fixed","RZ":2.5e6} — a NUMBER is a spring stiffness (N/m for X/Y/Z, N·m/rad for RX/RY/RZ). Every reaction, spring or rigid, is the force the support applies to the structure. Any DOF you leave out of an explicit object is written as Free (in raw JSON an absent DOF means FIXED).

PLANE. \`plane\` is "3D" (default) or "XY". "XY" requires every node to have Z = 0 and pins Z, RX and RY at EVERY joint, which is what makes a planar model well-posed (essential for a planar truss). A free end and a node halfway a straight member stay free ("holds_z" where bracing holds one), and a simple support lets an angle turn sideways. An under-restrained model comes back with singular_model in \`errors\`: read \`errors\` before using any number.

SECTIONS. Give a library name ("IPE300", "HEA200", "CHS 114.3x5", "RHS 100x50x5", "UB 457x191x67", …) in the member row and it is looked up and inserted with all EC3 moduli. For a rectangle or your own numbers, declare it in \`sections\` (same object shape as create_section) and reference it by name. A member naming no section gets the first declared section, else \`default_section\` (IPE300).

LOADS are in kN, kN/m and kNm. \`loads\` is a list of load cases: {"name":"G","udl":[[member, w]],"nodal_loads":[[node, Fx, Fy, Fz]],"nodal_moments":[[node, Mx, My, Mz]],"point_loads":[[member, position0to1, Fx, Fy, Fz]]}. A 2-entry udl row [member, w] is w kN/m acting DOWN (−Y); a 4-entry row [member, wx, wy, wz] is a full vector. Combine them with \`load_combinations\`: [{"name":"ULS","factors":{"G":1.35,"W":1.5}}], referencing load cases BY NAME; omit it for the EN 1990 set, by what the case names say. A combination you name gets limit_state "ULS" unless you give one. The answer's info.load_cases says where each case's loads landed (members by level, total in kN): check it against your brief.

LIMITS: ${FREE_MEMBER_LIMIT} members on the Free tier (hard "LimitExceeded" above that), so keep element counts modest.`;

export interface BuildModelArgs {
  nodes: unknown;
  members: unknown;
  supports: unknown;
  plane?: unknown;
  sections?: unknown;
  material?: unknown;
  default_section?: unknown;
  loads?: unknown;
  load_combinations?: unknown;
  self_weight?: unknown;
  order?: unknown;
  nonlinear_method?: unknown;
  include_shear_deformation?: unknown;
  project_name?: unknown;
}

const SPRING = (k: number): Cond => ({
  condition_type: "Spring",
  stiffness: k,
});

/** Preset → the DOFs it FIXES; everything else is written Free. */
const SUPPORT_PRESETS: Record<string, DofName[]> = {
  fixed: ["X", "Y", "Z", "RX", "RY", "RZ"],
  encastre: ["X", "Y", "Z", "RX", "RY", "RZ"],
  pinned: ["X", "Y", "Z"],
  pin: ["X", "Y", "Z"],
  hinged: ["X", "Y", "Z"],
  // roller_* keeps its meaning here; set_support's roller_* is holds_*.
  roller_x: ["Y", "Z"],
  roller_y: ["X", "Z"],
  roller_z: ["X", "Y"],
  slides_x: ["Y", "Z"],
  slides_y: ["X", "Z"],
  slides_z: ["X", "Y"],
  holds_x: ["X"],
  holds_y: ["Y"],
  holds_z: ["Z"],
  free: [],
  none: [],
};

/** member_type has NO aliases in the engine: "truss" is a hard JSON error. */
const MEMBER_TYPES = [
  "Normal",
  "Truss",
  "Tension",
  "Compression",
  "Rigid",
  "Cable",
] as const;
const AXIAL_ONLY = new Set(["Truss", "Tension", "Compression", "Cable"]);

const MEMBER_OPTION_KEYS = new Set([
  "rotation_angle",
  "rotation",
  "type",
  "member_type",
  "hinge",
  "classification",
  "section",
]);

const LOAD_CASE_KEYS = new Set([
  "name",
  "udl",
  "distributed_loads",
  "nodal_loads",
  "nodal_moments",
  "point_loads",
  "member_point_loads",
]);

interface ParsedMember {
  start: number;
  end: number;
  sectionName: string | null;
  rotation: number | null;
  type: string;
  hinge: "start" | "end" | "both" | null;
  classification: string;
}

function parseNodes(
  raw: unknown,
): { ok: true; nodes: number[][] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return {
      ok: false,
      error:
        'nodes must be a JSON array of [X, Y, Z] triples in metres, e.g. "[[0,0,0],[0,6,0],[10,6,0]]".',
    };
  }
  if (raw.length < 2)
    return { ok: false, error: "nodes needs at least 2 entries." };
  const out: number[][] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = raw[i] as Doc;
    let xyz: (number | undefined)[];
    if (Array.isArray(r)) {
      xyz = [
        coerceNumber(r[0]),
        coerceNumber(r[1]),
        r.length > 2 ? coerceNumber(r[2]) : 0,
      ];
    } else if (r && typeof r === "object") {
      xyz = [
        coerceNumber(r.X ?? r.x),
        coerceNumber(r.Y ?? r.y),
        coerceNumber(r.Z ?? r.z) ?? 0,
      ];
    } else {
      return {
        ok: false,
        error: `nodes[${i}] must be [X, Y, Z] (metres); got ${JSON.stringify(r)}.`,
      };
    }
    if (xyz.some((c) => c === undefined || !Number.isFinite(c))) {
      return {
        ok: false,
        error: `nodes[${i}] = ${JSON.stringify(r)} is not three finite numbers. Node ${i + 1} would be undefined.`,
      };
    }
    out.push(xyz as number[]);
  }
  return { ok: true, nodes: out };
}

function parseMembers(
  raw: unknown,
  nodeCount: number,
): { ok: true; members: ParsedMember[] } | Failed {
  if (!Array.isArray(raw) || !raw.length) {
    return {
      ok: false,
      error:
        'members must be a non-empty JSON array, e.g. "[[1,2,\\"HEA200\\",{\\"rotation_angle\\":90}],[2,3,\\"IPE300\\"]]".',
    };
  }
  const out: ParsedMember[] = [];
  for (let i = 0; i < raw.length; i++) {
    const row = raw[i] as Doc;
    let start: number | undefined;
    let end: number | undefined;
    let sectionName: string | null = null;
    let opts: Doc = {};

    if (Array.isArray(row)) {
      start = coerceNumber(row[0]);
      end = coerceNumber(row[1]);
      if (typeof row[2] === "string") sectionName = row[2].trim() || null;
      else if (row[2] && typeof row[2] === "object") opts = row[2] as Doc;
      if (row[3] && typeof row[3] === "object") opts = row[3] as Doc;
    } else if (row && typeof row === "object") {
      start = coerceNumber(row.start ?? row.start_node ?? row.from);
      end = coerceNumber(row.end ?? row.end_node ?? row.to);
      if (typeof row.section === "string")
        sectionName = row.section.trim() || null;
      opts = row;
    } else {
      return {
        ok: false,
        error: `members[${i}] must be [startNode, endNode, ...]; got ${JSON.stringify(row)}.`,
      };
    }

    if (start === undefined || end === undefined) {
      return {
        ok: false,
        error: `members[${i}] = ${JSON.stringify(row)} needs a start and an end node number.`,
      };
    }
    for (const [what, n] of [
      ["start", start],
      ["end", end],
    ] as const) {
      if (!Number.isInteger(n) || n < 1 || n > nodeCount) {
        return {
          ok: false,
          error: `members[${i}] ${what} node index ${n} out of range — indices are 1-BASED, valid 1..${nodeCount}. (Index 0 is the classic 0-based slip: nodes[0] is node 1.)`,
        };
      }
    }
    if (start === end)
      return {
        ok: false,
        error: `members[${i}] starts and ends at node ${start} — a zero-length member is singular.`,
      };

    const badOpts = Object.keys(opts).filter(
      (k) =>
        !MEMBER_OPTION_KEYS.has(k) &&
        !["start", "end", "start_node", "end_node", "from", "to"].includes(k),
    );
    if (badOpts.length) {
      return {
        ok: false,
        error: `members[${i}]: unknown option(s) ${badOpts.join(", ")}. Member has no deny_unknown_fields, so the solver would silently drop these. Valid options: rotation_angle, type, hinge, classification, section.`,
      };
    }

    const rotRaw = opts.rotation_angle ?? opts.rotation;
    const rotation = rotRaw == null ? null : coerceNumber(rotRaw);
    if (rotRaw != null && rotation === undefined) {
      return {
        ok: false,
        error: `members[${i}]: rotation_angle must be a number in DEGREES.`,
      };
    }

    const typeRaw = opts.type ?? opts.member_type;
    let type = "Normal";
    if (typeRaw != null && String(typeRaw).trim() !== "") {
      const found = MEMBER_TYPES.find(
        (t) => t.toLowerCase() === String(typeRaw).trim().toLowerCase(),
      );
      if (!found) {
        return {
          ok: false,
          error: `members[${i}]: type "${String(typeRaw)}" is not a member type. Exactly one of: ${MEMBER_TYPES.join(", ")} (the engine has NO case aliases here).`,
          misses: [missedOption("member_type", typeRaw)],
        };
      }
      type = found;
    }

    let hinge: ParsedMember["hinge"] = null;
    if (opts.hinge != null && String(opts.hinge).trim() !== "") {
      const h = String(opts.hinge).trim().toLowerCase();
      if (!["start", "end", "both"].includes(h)) {
        return {
          ok: false,
          error: `members[${i}]: hinge must be "start", "end" or "both".`,
        };
      }
      if (AXIAL_ONLY.has(type)) {
        return {
          ok: false,
          error: `members[${i}]: a hinge on a "${type}" member does nothing — rotational releases on axial-only members are ignored outright by the solver (verified: identical bar force with and without). Drop the hinge; a Truss member is already pin-jointed.`,
        };
      }
      hinge = h as ParsedMember["hinge"];
    }

    out.push({
      start,
      end,
      sectionName,
      rotation: rotation ?? null,
      type,
      hinge,
      classification:
        typeof opts.classification === "string" && opts.classification.trim()
          ? opts.classification.trim()
          : "",
    });
  }
  return { ok: true, members: out };
}

/** One node's six global conditions, from a preset name or an explicit object. */
function parseSupport(
  spec: unknown,
  where: string,
): { ok: true; dofs: Dof6 } | Failed {
  const dofs = {
    X: FREE(),
    Y: FREE(),
    Z: FREE(),
    RX: FREE(),
    RY: FREE(),
    RZ: FREE(),
  } as Dof6;

  if (typeof spec === "string") {
    const key = spec.trim().toLowerCase();
    const preset = SUPPORT_PRESETS[key];
    if (!preset) {
      return {
        ok: false,
        error: `${where}: "${spec}" is not a support preset. Use fixed, pinned, slides_x|y|z (free along that axis), holds_x|y|z (only that translation held), free — or an explicit DOF object {"X":"fixed","Y":"fixed","Z":"free","RX":"free","RY":"free","RZ":1.0e7}.`,
        misses: [missedOption("support", spec)],
      };
    }
    for (const d of preset) dofs[d] = FIXED();
    return { ok: true, dofs };
  }

  if (spec && typeof spec === "object" && !Array.isArray(spec)) {
    for (const [rawKey, value] of Object.entries(spec as Doc)) {
      const key = DOF_NAMES.find((d) => d === rawKey.trim().toUpperCase());
      if (!key) {
        return {
          ok: false,
          error: `${where}: unknown DOF "${rawKey}". NodalSupport has no deny_unknown_fields, so a typo like RZZ is silently dropped and that DOF ends up FIXED. Use X, Y, Z, RX, RY, RZ.`,
        };
      }
      if (value == null) continue; // treated as Free, which is what we already wrote
      if (
        typeof value === "number" ||
        (typeof value === "string" &&
          value.trim() !== "" &&
          Number.isFinite(Number(value)))
      ) {
        const k = Number(value);
        if (!(k > 0)) {
          return {
            ok: false,
            error: `${where}.${key}: a numeric DOF value is a SPRING STIFFNESS and must be > 0 (N/m for X/Y/Z, N·m/rad for RX/RY/RZ). Use "free" for no restraint.`,
          };
        }
        dofs[key] = SPRING(k);
        continue;
      }
      const v = String(value).trim().toLowerCase();
      if (v === "fixed" || v === "true" || v === "rigid") dofs[key] = FIXED();
      else if (v === "free" || v === "false" || v === "released")
        dofs[key] = FREE();
      else {
        return {
          ok: false,
          error: `${where}.${key}: "${String(value)}" must be "fixed", "free" or a positive spring stiffness.`,
        };
      }
    }
    return { ok: true, dofs };
  }

  return {
    ok: false,
    error: `${where}: a support must be a preset name ("fixed", "pinned", "holds_y", …) or a DOF object, not ${JSON.stringify(spec)}.`,
  };
}

/**
 * What each support the caller named ends up holding, nodes that share a
 * condition on one row. A preset name alone does not say it: `roller_y` slides
 * along Y here and holds only Y in set_support, and an agent that meant the
 * other one found out from a mechanism (agent eval, 2026-12-07).
 */
function supportRows(
  presetOf: Map<number, string | null>,
  perNode: Map<number, Dof6>,
) {
  const rows = new Map<
    string,
    {
      nodes: number[];
      preset?: string;
      holds: string;
      free: string;
      springs?: Record<string, string>;
    }
  >();
  const list = (dofs: string[]) => dofs.join(" ") || "nothing";
  for (const [node, preset] of [...presetOf.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    const dofs = perNode.get(node);
    if (!dofs) continue;
    const holds = list(
      DOF_NAMES.filter((d) => dofs[d].condition_type !== "Free").map((d) =>
        dofs[d].condition_type === "Spring" ? `${d}(spring)` : d,
      ),
    );
    const springs = springTexts(
      Object.fromEntries(DOF_NAMES.map((d) => [d, dofs[d].stiffness])),
    );
    const key = JSON.stringify([preset, holds, springs]);
    const row = rows.get(key);
    if (row) row.nodes.push(node);
    else {
      rows.set(key, {
        nodes: [node],
        ...(preset ? { preset } : {}),
        holds,
        free: list(DOF_NAMES.filter((d) => dofs[d].condition_type === "Free")),
        ...(springs ? { springs } : {}),
      });
    }
  }
  return [...rows.values()];
}

/**
 * Where each load case puts its loads, in kN. A member id typed one off lands
 * on a real member and is accepted: agent eval 2026-12-16 (M02 r1, M03 r1)
 * found a floor beam at the roof load only by counting again.
 */
function loadCaseRows(
  cases: Doc[],
  members: ParsedMember[],
  coords: number[][],
  selfWeightCaseId: number | null,
) {
  const sig = (v: number) => Number(v.toPrecision(4));
  // A load straight down reads as "w down"; anything else as its vector.
  const amount = (dir: number[], mag: number, unit: string) =>
    dir[0] === 0 && dir[2] === 0 && dir[1] < 0
      ? `${sig(mag / KN)} ${unit} down`
      : `(${dir.map((c) => sig((c * mag) / KN)).join(", ")}) ${unit}`;
  const levelOf = (m: ParsedMember) => {
    const [ya, yb] = [coords[m.start - 1][1], coords[m.end - 1][1]];
    return Math.abs(ya - yb) < 1e-9
      ? `y ${sig(ya)}`
      : `y ${sig(Math.min(ya, yb))}–${sig(Math.max(ya, yb))}`;
  };
  const lengthOf = (m: ParsedMember) =>
    Math.hypot(
      ...[0, 1, 2].map((k) => coords[m.end - 1][k] - coords[m.start - 1][k]),
    );

  return cases.map((c) => {
    if (c.id === selfWeightCaseId) {
      return {
        id: c.id,
        name: c.name,
        self_weight: "the members' own weight, applied by the solver",
      };
    }
    const total = [0, 0, 0];
    const add = (dir: number[], force: number) =>
      dir.forEach((d, k) => (total[k] += d * force));

    // amount → level → member ids, in the order first given
    const udl = new Map<string, Map<string, number[]>>();
    for (const d of c.distributed_loads as Doc[]) {
      const m = members[(d.member as number) - 1];
      add(d.direction as number[], (d.magnitude as number) * lengthOf(m));
      const key = amount(
        d.direction as number[],
        d.magnitude as number,
        "kN/m",
      );
      const byLevel = udl.get(key) ?? new Map<string, number[]>();
      udl.set(key, byLevel);
      const level = levelOf(m);
      byLevel.set(level, [...(byLevel.get(level) ?? []), d.member as number]);
    }
    const nodal = (list: Doc[], unit: string, counts: boolean) => {
      const byAmount = new Map<string, number[]>();
      for (const p of list) {
        if (counts) add(p.direction as number[], p.magnitude as number);
        const key = amount(
          p.direction as number[],
          p.magnitude as number,
          unit,
        );
        byAmount.set(key, [...(byAmount.get(key) ?? []), p.node as number]);
      }
      return [...byAmount.entries()]
        .map(([key, nodes]) => {
          const sorted = [...nodes].sort((a, b) => a - b);
          return `${key}: node${sorted.length > 1 ? "s" : ""} ${idRanges(sorted)}`;
        })
        .join("; ");
    };
    const points = new Map<string, string[]>();
    for (const p of c.member_point_loads as Doc[]) {
      add(p.direction as number[], p.magnitude as number);
      const key = amount(p.direction as number[], p.magnitude as number, "kN");
      points.set(key, [
        ...(points.get(key) ?? []),
        `member ${p.member} at ${sig(p.position as number)}`,
      ]);
    }

    const udlText = [...udl.entries()]
      .map(
        ([key, byLevel]) =>
          `${key}: ${[...byLevel.entries()]
            .map(
              ([level, ids]) =>
                `${idRanges([...ids].sort((a, b) => a - b))} (${level})`,
            )
            .join(", ")}`,
      )
      .join("; ");
    const forces = nodal(c.nodal_loads as Doc[], "kN", true);
    const moments = nodal(c.nodal_moments as Doc[], "kNm", false);
    const pointText = [...points.entries()]
      .map(([key, at]) => `${key}: ${at.join(", ")}`)
      .join("; ");
    const totalKn = Object.fromEntries(
      (["x", "y", "z"] as const)
        .map((axis, k) => [axis, sig(total[k] / KN)] as const)
        .filter(([, v]) => Math.abs(v) > 1e-9),
    );
    return {
      id: c.id,
      name: c.name,
      total_kN: totalKn,
      ...(udlText ? { udl: udlText } : {}),
      ...(forces ? { nodal_loads: forces } : {}),
      ...(moments ? { nodal_moments: moments } : {}),
      ...(pointText ? { point_loads: pointText } : {}),
    };
  });
}

/**
 * Like parseJsonArg, but a string that is not JSON is kept as a plain string.
 * `apply_to` is declared as a JSON field yet its two most common values are the
 * bare words "all" and a classification name, which JSON.parse rejects.
 */
function looseJsonArg(v: unknown): unknown {
  if (v == null || v === "") return undefined;
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function unitVector(v: number[]): { unit: number[]; norm: number } {
  const norm = Math.hypot(v[0], v[1], v[2]);
  return norm === 0
    ? { unit: [0, 0, 0], norm: 0 }
    : { unit: v.map((c) => c / norm), norm };
}

const setOf = ({ classification }: ParsedMember) => classification || "Members";

/** Whether a load in the plane bends the member out of it too. */
const bendsSideways = (section: Doc, rotation: number) =>
  Math.abs(section.i_yz ?? 0) > 1e-6 * Math.sqrt(section.i_y * section.i_z) ||
  !!section.principal_axis_angle ||
  (rotation % 90 !== 0 && section.i_y !== section.i_z);

export function buildModel(args: BuildModelArgs): MutationResult {
  // ── plane ──
  const planeRaw =
    args.plane == null ? "3D" : String(args.plane).trim().toUpperCase();
  const plane = planeRaw === "XY" || planeRaw === "2D" ? "XY" : "3D";
  if (!["XY", "2D", "3D"].includes(planeRaw)) {
    return fail(`plane must be "3D" or "XY" (got "${String(args.plane)}").`);
  }

  // ── nodes ──
  const nodesArg = parseJsonArg(args.nodes, "nodes");
  if (!nodesArg.ok) return fail(nodesArg.error);
  const nodesParsed = parseNodes(nodesArg.value);
  if (!nodesParsed.ok) return fail(nodesParsed.error);
  const coords = nodesParsed.nodes;

  if (plane === "XY") {
    const offPlane = coords
      .map((c, i) => (Math.abs(c[2]) > 1e-9 ? i + 1 : 0))
      .filter(Boolean);
    if (offPlane.length) {
      return fail(
        `plane "XY" requires every node to have Z = 0, but node(s) ${offPlane.join(", ")} do not. Either move them onto the XY plane or use plane "3D" (and then restrain the model yourself — an under-restrained 3-D model comes back as singular_model with no usable numbers).`,
      );
    }
  }

  // ── members ──
  const membersArg = parseJsonArg(args.members, "members");
  if (!membersArg.ok) return fail(membersArg.error);
  const membersParsed = parseMembers(membersArg.value, coords.length);
  if (!membersParsed.ok) return fail(membersParsed.error, membersParsed.misses);
  const rows = membersParsed.members;
  if (rows.length > PRO_MEMBER_LIMIT) {
    return fail(
      `members: ${rows.length} members exceeds the ${PRO_MEMBER_LIMIT}-member Premium ceiling.`,
    );
  }

  // ── material ──
  const matRes = resolveMaterialArg(args.material, "steel_S355");
  if (!matRes.ok) return fail(matRes.error, matRes.misses);
  const modelMaterial: MaterialChoice = matRes.value ?? "steel_S355";
  const materials: Doc[] = [material(1, modelMaterial)];

  // ── sections ──
  const sectionsArg = parseJsonArg(args.sections, "sections");
  if (!sectionsArg.ok) return fail(sectionsArg.error);
  const sections: Doc[] = [];
  const drawn: Doc = { sections, shape_paths: [] };
  const byName = new Map<string, number>();
  const notes: string[] = [];

  if (sectionsArg.value !== undefined) {
    if (!Array.isArray(sectionsArg.value)) {
      return fail(
        'sections must be a JSON ARRAY of section definitions, e.g. "[{\\"name\\":\\"col\\",\\"shape\\":\\"rect\\",\\"h_mm\\":300,\\"b_mm\\":200}]".',
      );
    }
    for (const raw of sectionsArg.value) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fail(
          `sections: every entry must be an object with a name; got ${JSON.stringify(raw)}.`,
        );
      }
      const spec = { ...(raw as Doc) };
      let materialOf = materials[0]!;
      if (spec.material != null && spec.material !== "") {
        const own = resolveMaterialArg(spec.material, startOf(modelMaterial));
        if (!own.ok) {
          return fail(
            `sections["${String(spec.name ?? "?")}"]: ${own.error}`,
            own.misses,
          );
        }
        if (own.value) {
          const { id } = materialIdOf(materials, own.value);
          materialOf = materials.find((m) => m.id === id)!;
        }
      }
      delete spec.material;
      const built = buildSection(spec, sections.length + 1, materialOf);
      if (!built.ok) return fail(built.error, built.misses);
      const key = norm(String(built.build.section.name));
      if (byName.has(key))
        return fail(
          `sections: duplicate section name "${String(built.build.section.name)}".`,
        );
      byName.set(key, built.build.section.id as number);
      sections.push(built.build.section);
      if (built.build.outline)
        storeOutline(drawn, built.build.section, built.build.outline);
      notes.push(...built.build.notes);
    }
  }

  /** Resolve a member's section name to an id, inserting library profiles lazily. */
  const resolveSection = (
    name: string | null,
    memberIndex: number,
  ): { ok: true; id: number } | Failed => {
    if (!name) {
      if (sections.length) return { ok: true, id: sections[0].id as number };
      const dflt =
        typeof args.default_section === "string" && args.default_section.trim()
          ? args.default_section.trim()
          : "IPE300";
      return resolveSection(dflt, memberIndex);
    }
    const key = norm(name);
    const known = byName.get(key);
    if (known !== undefined) return { ok: true, id: known };
    const geom = getLibrarySection(name);
    if (!geom) {
      return {
        ok: false,
        error: `members[${memberIndex}]: section "${name}" is neither declared in \`sections\` nor a library profile. Call list_sections for the exact spellings (IPE300, HEB240, "CHS 114.3x5", "RHS 100x50x5"), or declare it in \`sections\`.`,
        misses: [miss("section", name)],
      };
    }
    const id = sections.length + 1;
    sections.push(namedSection(id, 1, name, geom) as Doc);
    byName.set(key, id);
    return { ok: true, id };
  };

  // ── members → records (with the vertical-column orientation trap handled) ──
  const members: Doc[] = [];
  const autoRotated: number[] = [];
  const weakAxisWarnings: number[] = [];
  const incidence = new Map<number, number>();

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    const sec = resolveSection(row.sectionName, i);
    if (!sec.ok) return fail(sec.error, sec.misses);

    const rec = memberRecord(i + 1, row.start, row.end, sec.id) as Doc;
    rec.member_type = row.type;
    rec.classification = row.classification;

    const a = coords[row.start - 1];
    const b = coords[row.end - 1];
    const { unit, norm: len } = unitVector([
      b[0] - a[0],
      b[1] - a[1],
      b[2] - a[2],
    ]);
    if (len === 0)
      return fail(
        `members[${i}]: nodes ${row.start} and ${row.end} are at the same coordinates.`,
      );
    // FERS flips the local-frame reference vector from global Y to global Z
    // within 0.81° of vertical, which is where the weak-axis trap lives.
    const vertical = Math.abs(Math.abs(unit[1]) - 1) < 1e-4;

    if (row.rotation !== null) {
      rec.rotation_angle = row.rotation;
    } else if (vertical && !AXIAL_ONLY.has(row.type)) {
      if (plane === "XY") {
        // In an XY-plane model sway is along global X, so 90° is unambiguous.
        rec.rotation_angle = XY_PLANE_COLUMN_ROTATION_DEG;
        autoRotated.push(i + 1);
      } else {
        weakAxisWarnings.push(i + 1);
      }
    }

    members.push(rec);
    incidence.set(row.start, (incidence.get(row.start) ?? 0) + 1);
    incidence.set(row.end, (incidence.get(row.end) ?? 0) + 1);
  }

  // ── supports ──
  const supportsArg = parseJsonArg(args.supports, "supports");
  if (!supportsArg.ok) return fail(supportsArg.error);
  if (supportsArg.value === undefined) {
    return fail(
      'supports is required, e.g. "{\\"1\\":\\"pinned\\",\\"5\\":\\"pinned\\"}". A model with no restraint is a rigid-body mechanism: the solver can only report it as singular_model, with no usable numbers.',
    );
  }
  const supportEntries: Array<[unknown, unknown]> = Array.isArray(
    supportsArg.value,
  )
    ? (supportsArg.value as unknown[]).map((r) => {
        const arr = r as unknown[];
        return [arr?.[0], arr?.[1]] as [unknown, unknown];
      })
    : Object.entries(supportsArg.value as Doc);
  if (!supportEntries.length) {
    return fail(
      "supports is empty — a model needs at least one restrained node.",
    );
  }

  const perNode = new Map<number, Dof6>();
  const presetOf = new Map<number, string | null>();
  for (const [rawIdx, spec] of supportEntries) {
    const idx = coerceNumber(rawIdx);
    if (
      idx === undefined ||
      !Number.isInteger(idx) ||
      idx < 1 ||
      idx > coords.length
    ) {
      return fail(
        `supports: node index ${String(rawIdx)} out of range — indices are 1-BASED, valid 1..${coords.length}.`,
      );
    }
    const parsedSup = parseSupport(spec, `supports["${idx}"]`);
    if (!parsedSup.ok) return fail(parsedSup.error, parsedSup.misses);
    perNode.set(idx, parsedSup.dofs);
    presetOf.set(
      idx,
      typeof spec === "string" ? spec.trim().toLowerCase() : null,
    );
  }

  const places = new Map(
    coords.map(([X, Y, Z], i) => [i + 1, { id: i + 1, X, Y, Z } as Node]),
  );
  const held =
    plane === "XY"
      ? holdFlat(
          coords,
          rows.map((row, i) => ({
            ...row,
            section: members[i].section,
            set: setOf(row),
            axes: axesOf(members[i] as Member, places),
            bendsSideways: bendsSideways(
              sections[members[i].section - 1],
              members[i].rotation_angle,
            ),
          })),
          perNode,
        )
      : null;
  if (held?.splits.length)
    notes.push(
      `One straight beam goes on from one classification into another, with nothing that holds it there: node${held.splits.length > 1 ? "s" : ""} ${idRanges(held.splits)}. The checks take each part for a beam by itself, so they pass too much. Give both parts the same classification.`,
    );
  if (held?.unused.length)
    notes.push(
      `Spring not used: ${held.unused.join(", ")}. A model in the XY plane is held in Z, RX and RY at every joint.`,
    );
  if (held?.joints.length)
    notes.push(
      `The structure is flat, so every joint is taken as held sideways (z) and against turning out of the plane: node${held.joints.length > 1 ? "s" : ""} ${idRanges(held.joints)}. If the real one has no bracing there, a check passes too much: model that part in 3D.`,
    );

  // Global under-restraint check: a translation direction restrained NOWHERE is
  // a rigid-body mode. The engine would flag the solve as singular_model; saying
  // which direction is free, before solving, is the more useful answer.
  for (const axis of ["X", "Y", "Z"] as const) {
    const restrained = [...perNode.values()].some(
      (d) => d[axis].condition_type !== "Free",
    );
    if (!restrained) {
      return fail(
        `Nothing restrains global ${axis} anywhere in this model, so it is free to fly off as a rigid body, and any load along it makes the solve come back as singular_model with no usable numbers. Add a support that fixes ${axis}${plane === "3D" ? ', or use plane "XY" if this is a planar model in the XY plane' : ""}.`,
      );
    }
  }

  // Moment releases can leave a node with NO rotational stiffness at all. The
  // engine solves that where the structure stands (beyond first order since
  // 0.2.183), but members in one line that are hinged at their far ends too are
  // a mechanism. With one end continuous it is the same hinge.
  //
  // The test is a RANK test, not a member count. The shared hinge record keeps
  // rotational_release_mx rigid, so a released end still restrains rotation
  // about its OWN member axis (torsion) — which is why three released members
  // meeting off-plane are fine and two are not.
  const releasedEnds = new Map<
    number,
    Array<{ member: number; axis: number[] }>
  >();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (!row.hinge) continue;
    const a = coords[row.start - 1];
    const b = coords[row.end - 1];
    const { unit: axis } = unitVector([b[0] - a[0], b[1] - a[1], b[2] - a[2]]);
    const ends: number[] =
      row.hinge === "both"
        ? [row.start, row.end]
        : [row.hinge === "start" ? row.start : row.end];
    for (const n of ends) {
      const list = releasedEnds.get(n) ?? [];
      list.push({ member: i + 1, axis });
      releasedEnds.set(n, list);
    }
  }

  /** Do these directions span all three rotations? (Gram-Schmidt rank test.) */
  const spansAllRotations = (vectors: number[][]): boolean => {
    const basis: number[][] = [];
    for (const v of vectors) {
      let r = [...v];
      for (const e of basis) {
        const dot = r[0] * e[0] + r[1] * e[1] + r[2] * e[2];
        r = [r[0] - dot * e[0], r[1] - dot * e[1], r[2] - dot * e[2]];
      }
      const n = Math.hypot(r[0], r[1], r[2]);
      if (n > 1e-6) basis.push([r[0] / n, r[1] / n, r[2] / n]);
      if (basis.length === 3) return true;
    }
    return false;
  };

  for (const [node, released] of [...releasedEnds.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    // Any member end at this node that is NOT released carries the rotation.
    if (released.length < (incidence.get(node) ?? 0)) continue;
    const sup = perNode.get(node);
    const held = (
      [
        ["RX", [1, 0, 0]],
        ["RY", [0, 1, 0]],
        ["RZ", [0, 0, 1]],
      ] as const
    )
      .filter(([d]) => sup && sup[d].condition_type !== "Free")
      .map(([, axis]) => [...axis]);
    if (spansAllRotations([...held, ...released.map((r) => r.axis)])) continue;
    const ids = released.map((r) => r.member);
    const alone = (incidence.get(node) ?? 0) < 2;
    return fail(
      `member${ids.length > 1 ? "s" : ""} ${ids.join(", ")} release${ids.length > 1 ? "" : "s"} the bending moments at node ${node}, and nothing else there restrains that node's rotation — ${
        alone
          ? `no other member frames into node ${node}`
          : `EVERY member meeting at node ${node} is released, and their axes are collinear/coplanar so their torsional stiffness cannot make up for it`
      }, and its support leaves the rotation free. ${
        alone
          ? `That end turns freely already, so the hinge changes nothing: drop it, or fix the rotations at node ${node} in \`supports\` if they are held there.`
          : `Then nothing holds the joint itself, and members in one line that are hinged at their far ends too are a mechanism. Leave ONE member end at node ${node} continuous: a joint only needs the hinge on one side, and the forces are the same. Or fix the rotations at node ${node} in \`supports\`.`
      } A pin-jointed bar should use type "Truss" instead.`,
    );
  }

  // Deduplicate identical support records — nodes sharing a boundary condition
  // share one NodalSupport, exactly as the shipped fixtures do.
  const nodal_supports: Doc[] = [];
  const sigToId = new Map<string, number>();
  const supportIdOf = new Map<number, number>();
  for (const [nodeIdx, dofs] of [...perNode.entries()].sort(
    (a, b) => a[0] - b[0],
  )) {
    if (DOF_NAMES.every((d) => dofs[d].condition_type === "Free")) continue; // "free" preset
    const sig = JSON.stringify(
      DOF_NAMES.map((d) => [dofs[d].condition_type, dofs[d].stiffness]),
    );
    let id = sigToId.get(sig);
    if (id === undefined) {
      id = nodal_supports.length + 1;
      sigToId.set(sig, id);
      // All six are written explicitly and always: in the raw JSON an ABSENT DOF
      // means FIXED, not free — a support of literally {"id":1} is an encastre.
      nodal_supports.push({
        id,
        classification: null,
        X: dofs.X,
        Y: dofs.Y,
        Z: dofs.Z,
        RX: dofs.RX,
        RY: dofs.RY,
        RZ: dofs.RZ,
        warping_condition: null,
      });
    }
    supportIdOf.set(nodeIdx, id);
  }

  const nodes = coords.map((c, i) => ({
    id: i + 1,
    classification: "",
    X: c[0],
    Y: c[1],
    Z: c[2],
    nodal_support: supportIdOf.get(i + 1) ?? null,
  }));

  // ── hinges ──
  // One shared "Pinned" record: My + Mz released (0.0 = FULLY RELEASED, null =
  // RIGID), every other DOF explicitly rigid so no release field is missing.
  const member_hinges: Doc[] = [];
  if (rows.some((r) => r.hinge)) {
    member_hinges.push({
      id: 1,
      hinge_type: "Pinned (My + Mz released)",
      translational_release_vx: null,
      translational_release_vy: null,
      translational_release_vz: null,
      rotational_release_mx: null,
      rotational_release_my: 0.0,
      rotational_release_mz: 0.0,
      rotational_release_warp: null,
    });
    for (let i = 0; i < rows.length; i++) {
      const h = rows[i].hinge;
      if (h === "start" || h === "both") members[i].start_hinge = 1;
      if (h === "end" || h === "both") members[i].end_hinge = 1;
    }
  }

  // ── member sets, one per distinct classification ──
  const groups = new Map<string, number[]>();
  for (let i = 0; i < rows.length; i++) {
    const key = setOf(rows[i]);
    if (!groups.has(key)) groups.set(key, []);
    (groups.get(key) as number[]).push(i + 1);
  }
  const member_sets = [...groups.entries()].map(
    ([classification, member_ids], i) => ({
      id: i + 1,
      classification,
      member_ids,
      buckling_restraints: held?.restraints.get(classification) ?? [],
    }),
  );

  // ── loads ──
  const loadsArg = parseJsonArg(args.loads, "loads");
  if (!loadsArg.ok) return fail(loadsArg.error);
  const load_cases: Doc[] = [];
  // As the factors find a case: "wind x" is "Wind X".
  const isCase = (name: string) =>
    load_cases.some((c) => norm(String(c.name)) === norm(name));
  const warnings: string[] = [];
  const memberCount = rows.length;

  const checkMember = (v: unknown, ctx: string): number | string => {
    const n = coerceNumber(v);
    if (n === undefined || !Number.isInteger(n) || n < 1 || n > memberCount) {
      return `${ctx}: member ${String(v)} out of range — member ids are 1-BASED in the order you listed them, valid 1..${memberCount}.`;
    }
    return n;
  };
  const checkNode = (v: unknown, ctx: string): number | string => {
    const n = coerceNumber(v);
    if (n === undefined || !Number.isInteger(n) || n < 1 || n > coords.length) {
      return `${ctx}: node ${String(v)} out of range — node ids are 1-BASED, valid 1..${coords.length}.`;
    }
    return n;
  };

  if (loadsArg.value !== undefined) {
    if (!Array.isArray(loadsArg.value)) {
      return fail(
        'loads must be a JSON ARRAY of load cases, e.g. "[{\\"name\\":\\"G\\",\\"udl\\":[[5,4]]}]".',
      );
    }
    for (let ci = 0; ci < loadsArg.value.length; ci++) {
      const raw = loadsArg.value[ci] as Doc;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fail(
          `loads[${ci}] must be an object with a name and at least one load list.`,
        );
      }
      const badKeys = Object.keys(raw).filter((k) => !LOAD_CASE_KEYS.has(k));
      if (badKeys.length) {
        const heat = badKeys.some((k) => /temp|therm|delta_?t|heat/i.test(k));
        return fail(
          `loads[${ci}]: unknown key(s) ${badKeys.join(", ")}. Valid: name, udl, nodal_loads, nodal_moments, point_loads.${heat ? ' A temperature goes on afterwards, with add_load (kind "temperature") on the model_ref.' : ""}`,
        );
      }
      const name =
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim()
          : `LC${ci + 1}`;
      if (isCase(name)) {
        return fail(
          `loads[${ci}]: duplicate load-case name "${name}". results.loadcases is keyed by NAME, so they must be unique.`,
        );
      }

      const distributed_loads: Doc[] = [];
      const nodal_loads: Doc[] = [];
      const nodal_moments: Doc[] = [];
      const member_point_loads: Doc[] = [];

      const udlRows = (raw.udl ?? raw.distributed_loads) as unknown;
      if (udlRows !== undefined) {
        if (!Array.isArray(udlRows))
          return fail(
            `loads[${ci}].udl must be an array of [member, w] or [member, wx, wy, wz] rows.`,
          );
        for (let k = 0; k < udlRows.length; k++) {
          const r = udlRows[k] as unknown[];
          if (!Array.isArray(r) || r.length < 2)
            return fail(
              `loads[${ci}].udl[${k}] must be [member, w] (kN/m down) or [member, wx, wy, wz].`,
            );
          const m = checkMember(r[0], `loads[${ci}].udl[${k}]`);
          if (typeof m === "string") return fail(m);
          let magnitude: number;
          let direction: number[];
          if (r.length === 2) {
            magnitude = (coerceNumber(r[1]) ?? 0) * KN;
            direction = [0, -1, 0]; // a 2-entry row is w kN/m acting DOWN
          } else {
            const v = [
              coerceNumber(r[1]) ?? 0,
              coerceNumber(r[2]) ?? 0,
              coerceNumber(r[3]) ?? 0,
            ].map((c) => c * KN);
            const { unit, norm: n } = unitVector(v);
            if (n === 0) {
              warnings.push(
                `loads[${ci}].udl[${k}] is a zero vector and was skipped (the engine would apply nothing and never say so).`,
              );
              continue;
            }
            magnitude = n;
            direction = unit;
          }
          if (magnitude === 0) {
            warnings.push(
              `loads[${ci}].udl[${k}] has magnitude 0 and was skipped.`,
            );
            continue;
          }
          distributed_loads.push({
            id: distributed_loads.length + 1,
            member: m,
            magnitude,
            direction,
            start_frac: 0,
            end_frac: 1,
            end_magnitude: magnitude, // required, no serde default
          });
        }
      }

      for (const [key, target] of [
        ["nodal_loads", nodal_loads],
        ["nodal_moments", nodal_moments],
      ] as const) {
        const list = raw[key] as unknown;
        if (list === undefined) continue;
        if (!Array.isArray(list))
          return fail(
            `loads[${ci}].${key} must be an array of [node, ${key === "nodal_loads" ? "Fx, Fy, Fz" : "Mx, My, Mz"}] rows.`,
          );
        for (let k = 0; k < list.length; k++) {
          const r = list[k] as unknown[];
          if (!Array.isArray(r) || r.length < 4)
            return fail(
              `loads[${ci}].${key}[${k}] must be [node, ${key === "nodal_loads" ? "Fx, Fy, Fz" : "Mx, My, Mz"}].`,
            );
          const n = checkNode(r[0], `loads[${ci}].${key}[${k}]`);
          if (typeof n === "string") return fail(n);
          const v = [
            coerceNumber(r[1]) ?? 0,
            coerceNumber(r[2]) ?? 0,
            coerceNumber(r[3]) ?? 0,
          ].map((c) => c * KN);
          const { unit, norm: mag } = unitVector(v);
          if (mag === 0) {
            warnings.push(
              `loads[${ci}].${key}[${k}] is a zero vector and was skipped.`,
            );
            continue;
          }
          target.push({
            id: target.length + 1,
            node: n,
            magnitude: mag,
            direction: unit, // the engine does NOT normalise this
            load_type: key === "nodal_loads" ? "force" : "moment",
          });
        }
      }

      const pointRows = (raw.point_loads ?? raw.member_point_loads) as unknown;
      if (pointRows !== undefined) {
        if (!Array.isArray(pointRows))
          return fail(
            `loads[${ci}].point_loads must be an array of [member, position0to1, Fx, Fy, Fz] rows.`,
          );
        for (let k = 0; k < pointRows.length; k++) {
          const r = pointRows[k] as unknown[];
          if (!Array.isArray(r) || r.length < 5)
            return fail(
              `loads[${ci}].point_loads[${k}] must be [member, position0to1, Fx, Fy, Fz].`,
            );
          const m = checkMember(r[0], `loads[${ci}].point_loads[${k}]`);
          if (typeof m === "string") return fail(m);
          const posRaw = coerceNumber(r[1]) ?? 0;
          if (posRaw < 0 || posRaw > 1) {
            return fail(
              `loads[${ci}].point_loads[${k}]: position ${posRaw} must be 0..1 along the member (the engine does NOT range-check it — 1.3 silently dumps the load past the far end).`,
            );
          }
          const v = [
            coerceNumber(r[2]) ?? 0,
            coerceNumber(r[3]) ?? 0,
            coerceNumber(r[4]) ?? 0,
          ].map((c) => c * KN);
          const { unit, norm: mag } = unitVector(v);
          if (mag === 0) {
            warnings.push(
              `loads[${ci}].point_loads[${k}] is a zero vector and was skipped.`,
            );
            continue;
          }
          member_point_loads.push({
            id: member_point_loads.length + 1,
            member: m,
            magnitude: mag,
            direction: unit,
            position: posRaw,
            axes: "global", // never null — the engine rejects an explicit null
          });
        }
      }

      load_cases.push({
        id: load_cases.length + 1,
        name,
        nodal_loads,
        nodal_moments,
        distributed_loads,
        surface_loads: [],
        member_point_loads,
        member_point_moments: [],
        plate_pressures: [],
      });
    }
  }

  // ── self-weight ──
  // enable_self_weight WITHOUT self_weight_load_case_id makes the engine append
  // its own "Self-weight" case AFTER the document is written, which no
  // combination then factors — the self-weight silently never reaches a result.
  const selfWeight =
    args.self_weight === true ||
    String(args.self_weight ?? "").toLowerCase() === "true";
  let swCaseId: number | null = null;
  const swName = freeName("SW", { has: isCase });
  if (selfWeight) {
    swCaseId = load_cases.length + 1;
    load_cases.push({
      id: swCaseId,
      name: swName,
      nodal_loads: [],
      nodal_moments: [],
      distributed_loads: [],
      surface_loads: [],
      member_point_loads: [],
      member_point_moments: [],
      plate_pressures: [],
    });
  }

  if (!load_cases.length) {
    load_cases.push({
      id: 1,
      name: "LC1",
      nodal_loads: [],
      nodal_moments: [],
      distributed_loads: [],
      surface_loads: [],
      member_point_loads: [],
      member_point_moments: [],
      plate_pressures: [],
    });
    warnings.push(
      'No loads were given, so an empty load case "LC1" was created; every result will be zero until you add loads.',
    );
  }

  // ── combinations ──
  const combosArg = parseJsonArg(args.load_combinations, "load_combinations");
  if (!combosArg.ok) return fail(combosArg.error);
  const caseIdByName = new Map(
    load_cases.map((c) => [norm(String(c.name)), c.id as number]),
  );
  const load_combinations: Doc[] = [];
  const swAddedTo: string[] = [];

  if (combosArg.value !== undefined) {
    if (!Array.isArray(combosArg.value) || !combosArg.value.length) {
      return fail(
        'load_combinations must be a non-empty JSON array, e.g. "[{\\"name\\":\\"ULS\\",\\"factors\\":{\\"G\\":1.35,\\"W\\":1.5}}]".',
      );
    }
    for (let i = 0; i < combosArg.value.length; i++) {
      const raw = combosArg.value[i] as Doc;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        return fail(
          `load_combinations[${i}] must be an object with a name and factors.`,
        );
      }
      const asked =
        typeof raw.name === "string" && raw.name.trim()
          ? raw.name.trim()
          : `Combination ${i + 1}`;
      const name = freeName(asked, {
        has: (n) => load_combinations.some((c) => c.name === n),
      });
      if (name !== asked) {
        warnings.push(
          `load_combinations[${i}] is named "${name}": results are kept by name, and "${asked}" is taken.`,
        );
      }
      const factorsRaw = raw.factors;
      if (!factorsRaw || typeof factorsRaw !== "object") {
        return fail(
          `load_combinations[${i}].factors is required: {"G":1.35,"W":1.5} keyed by LOAD CASE NAME.`,
        );
      }
      const load_case_factors: Doc[] = [];
      const entries = Array.isArray(factorsRaw)
        ? (factorsRaw as Doc[]).map(
            (f) =>
              [String(f?.name ?? f?.load_case ?? ""), f?.factor] as [
                string,
                unknown,
              ],
          )
        : Object.entries(factorsRaw as Doc);
      for (const [caseName, factor] of entries) {
        const id = caseIdByName.get(norm(caseName));
        if (id === undefined) {
          return fail(
            `load_combinations[${i}]: no load case named "${caseName}". Defined: ${load_cases.map((c) => `"${String(c.name)}"`).join(", ")}.`,
          );
        }
        const f = coerceNumber(factor);
        if (f === undefined)
          return fail(
            `load_combinations[${i}].factors["${caseName}"] must be a number.`,
          );
        load_case_factors.push({ load_case_id: id, factor: f });
      }
      if (!load_case_factors.length) {
        return fail(
          `load_combinations[${i}]: factors is empty. The engine accepts it and silently produces an all-zero combination.`,
        );
      }
      if (
        swCaseId !== null &&
        !load_case_factors.some((f) => f.load_case_id === swCaseId)
      ) {
        load_case_factors.push({ load_case_id: swCaseId, factor: 1.0 });
        swAddedTo.push(name);
      }
      const limitState =
        raw.limit_state == null
          ? "ULS"
          : String(raw.limit_state).trim().toUpperCase();
      if (!["ULS", "SLS", "FLS", "ALS"].includes(limitState)) {
        return fail(
          `load_combinations[${i}].limit_state must be ULS, SLS, FLS or ALS.`,
        );
      }
      load_combinations.push({
        id: i + 1,
        name,
        load_case_factors,
        situation: limitState,
        check: "ALL", // required with no serde default — omitting it is a hard error
        limit_state: limitState, // null here silently disables every unity check
      });
    }
  } else {
    load_combinations.push(...automaticCombinations(load_cases));
    notes.push(...automaticSetNotes(load_cases, load_combinations));
  }

  // ── analysis options ──
  const given = (v: unknown) => v != null && String(v).trim() !== "";
  const methodKey = given(args.nonlinear_method)
    ? String(args.nonlinear_method)
        .toUpperCase()
        .replace(/[^A-Z]/g, "")
    : null;
  const method =
    methodKey === null ? null : (NONLINEAR_METHOD_KEYS[methodKey] ?? null);
  if (methodKey !== null && method === null) {
    return fail(
      `nonlinear_method must be "P_DELTA" or "COROTATIONAL" (got "${String(args.nonlinear_method)}").`,
    );
  }
  // A method asked for without an order can only mean second order.
  const orderRaw = given(args.order)
    ? String(args.order).trim().toUpperCase()
    : method
      ? "NONLINEAR"
      : "LINEAR";
  if (!["LINEAR", "NONLINEAR"].includes(orderRaw)) {
    return fail(
      `order must be "LINEAR" or "NONLINEAR" (got "${String(args.order)}").`,
    );
  }
  if (method && orderRaw === "LINEAR") {
    notes.push(
      `nonlinear_method ${method} is read only in a second-order solve, and order is "LINEAR": this model solves first order.`,
    );
  }
  const shear = args.include_shear_deformation;
  const options = analysisOptions(
    orderRaw as "LINEAR" | "NONLINEAR",
    !(
      shear === false ||
      String(shear ?? "")
        .trim()
        .toLowerCase() === "false"
    ),
  ) as Doc;
  if (method) options.nonlinear_method = method;
  // Read by the engine since 0.2.140: "2D" holds every node out of plane, also
  // the ones that plane:"XY" lets go above.
  options.dimensionality = held && !held.letGo ? "2D" : "3D";
  if (swCaseId !== null) {
    options.enable_self_weight = true;
    options.self_weight_load_case_id = swCaseId;
  }

  // ── warnings the caller must see ──
  if (rows.length > FREE_MEMBER_LIMIT) {
    warnings.push(
      `${rows.length} members exceeds the Free-tier limit of ${FREE_MEMBER_LIMIT}: solve_model will return {"code":"LimitExceeded"} unless the account is on a paid tier. Mesh fewer elements per span.`,
    );
  } else if (rows.length >= FREE_MEMBER_LIMIT * 0.9) {
    warnings.push(
      `${rows.length} members — the Free tier hard-stops at ${FREE_MEMBER_LIMIT}.`,
    );
  }
  if (weakAxisWarnings.length) {
    warnings.push(
      `Member(s) ${weakAxisWarnings.join(", ")} are VERTICAL with rotation_angle 0, so they resist sway along global X with their WEAK axis (i_y) and along global Z with their strong axis — a 13.8× stiffness difference on an I-section. If these are columns of a frame that sways along X, pass {"rotation_angle": 90}. (Not applied automatically in plane "3D" because which axis you want depends on the structure.)`,
    );
  }
  if (autoRotated.length) {
    warnings.push(
      `rotation_angle 90 was applied automatically to vertical member(s) ${autoRotated.join(", ")} so they resist in-plane (global X) sway with their STRONG axis i_z. Pass an explicit rotation_angle on those rows to override.`,
    );
  }
  if (swAddedTo.length) {
    warnings.push(
      `The "${swName}" self-weight case was added at factor 1.0 to combination(s) ${swAddedTo.map((n) => `"${n}"`).join(", ")}; a self-weight case that no combination factors contributes nothing.`,
    );
  }

  const projectName =
    typeof args.project_name === "string" && args.project_name.trim()
      ? args.project_name.trim()
      : "FERS model";

  const doc: Doc = {
    schema_version: 1, // a u32 in Rust: "1.0" as a string is a hard parse error
    settings: settings(projectName),
    model: {
      nodes,
      members,
      member_sets,
      materials,
      sections,
      nodal_supports,
      ...modelExtras(),
      shape_paths: drawn.shape_paths,
      member_hinges,
    },
    analysis: {
      options,
      load_cases,
      load_combinations,
      imperfection_cases: [],
      unity_checks: [],
    },
  };
  warnings.push(
    ...[...touchProblems(doc as FERS), ...loadsAcross(doc as FERS)].map(
      (p) => p.message,
    ),
  );

  return {
    ok: true,
    model: doc,
    info: {
      plane,
      node_count: nodes.length,
      member_count: members.length,
      sections: sections.map((s) => ({
        id: s.id,
        name: s.name,
        ...(materials.length > 1 ? { material: s.material } : {}),
        ...readAs(s),
      })),
      member_sets: member_sets.map((s) => ({
        id: s.id,
        classification: s.classification,
        members: s.member_ids.length,
        ...(s.buckling_restraints.length && {
          held_sideways_at: s.buckling_restraints.map((r) => r.node_id),
        }),
      })),
      restrained_nodes: supportIdOf.size,
      supports: supportRows(presetOf, perNode),
      load_cases: loadCaseRows(load_cases, rows, coords, swCaseId),
      load_combinations: combinationRows(load_combinations),
      materials: materialRows(materials),
      assumptions: solveAssumptions(doc),
      ...(autoRotated.length
        ? { auto_rotation: { members: autoRotated, rotation_angle: 90 } }
        : {}),
      ...(warnings.length || notes.length
        ? { warnings: [...warnings, ...notes] }
        : {}),
    },
  };
}
