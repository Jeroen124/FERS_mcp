// src/lib/mcpPlates.ts
// ─────────────────────────────────────────────────────────────────────────────
// The plate / shell subsystem behind the MCP authoring tools.
//
// Same contract as mcpMutations: every exported tool is `(args) => MutationResult`
// so the route registers them uniformly and they chain (model in, model out).
//
// The plate subsystem is the part of FERS where "it solved" proves the least, so
// most of the code below is defence against silent-but-wrong. Every one of these
// was established by solving real models on the 0.2.52 WASM engine:
//
//   * A PlateSurface with no `mesh` block meshes into TWO TRIANGLES spanning the
//     corners. It solves, and the reactions still sum to exactly q·A, so both of
//     the cheap sanity checks pass while the deflection is garbage. A surface
//     with neither divisions nor a target size is therefore REJECTED here.
//   * PlateSurface / PlateElement / PlateOpening have NO serde(deny_unknown_fields):
//     writing "Theory" instead of "theory" solves cleanly and silently falls back
//     to Auto (-21% deflection). PlateMeshSettings / PlateMeshDivisions /
//     PlateStiffnessModifiers DO deny unknown fields. Inconsistent, so every key
//     this module writes is spelled from the generated OpenAPI, and the tests
//     assert the emitted records against `schemaProperties(...)`.
//   * PlateTheory "Auto" is resolved UNCONDITIONALLY to Mindlin, which is stiff
//     on thin plates (-81% / -21% / -2.0% centre deflection at 4×4 / 8×8 / 16×16
//     on a span/thickness = 80 slab, engine 0.2.154; -87% / -58% / -8.9% before
//     it). Kirchhoff (DKT, rewritten in 0.2.44) gives
//     -5.5% / -1.4% / -0.3% on the same meshes. So `theory: "auto"` here means
//     "the tool picks", not "the engine picks" — and it picks off the smaller
//     in-plane DIMENSION of the boundary, never its shortest edge: the same
//     4 m x 4 m x 50 mm slab reads span/thickness 80 with 4 boundary points and
//     16 with 20 of them, which used to flip the element formulation silently.
//   * A CLOSED boundary ring (first point repeated at the end) dedups onto one
//     node, so boundary_node_ids came out [1,2,3,4,1]. The schema says
//     uniqueItems; serde does not enforce it. Measured: no error, no warning,
//     reactions exactly q·A, deflection 513% high. Rings are normalised here.
//   * The node ceiling is not a structured-mesh problem: the projected count is
//     checked for BOTH meshers, using the measured ~1.7 nodes per target_size^2
//     of area (see MAX_TOTAL_NODES).
//   * A NodalSupport DOF whose key is ABSENT or null is CONSTRAINED, not free —
//     the opposite of what the struct's own doc comment says. Every support this
//     module writes lists all six DOFs plus warping_condition explicitly.
//   * The mesher only ever creates nodes and elements. It never splits members
//     and never adds supports; a plate touches the rest of the structure ONLY
//     through nodes it shares by exact coordinate. Mesh nodes are matched to
//     existing nodes by their coordinates rounded to 9 decimals, so pre-created
//     edge nodes must sit on exact grid positions (1e-6 m off missed the dedup
//     and left the plate hanging on 4 corners: 6× too flexible, load still
//     balancing perfectly).
//   * The solved document does NOT echo the mesh: model.plate_elements comes back
//     [] and generated_plate_element_ids comes back [], because the mesh lives on
//     an internal working copy. Plate output is readable ONLY through
//     results.<case>.plate_results — hence summarizePlateResults.
// ─────────────────────────────────────────────────────────────────────────────

import {
  parseModel,
  parseJsonArg,
  coerceNumber,
  listOf,
  nextId,
  type MutationResult,
} from "~/lib/mcpMutations";
import { CHECK_CONCRETE_COVER_MM, parseLinks } from "~/lib/mcp-modelBuilders";
import { forceAndLength } from "~/lib/springUnits";
import {
  PLATE_LAYERS,
  layerProblem,
  reinforcementFromCover,
  type FaceBars,
} from "~/lib/plateReinforcement";
import {
  metresPerModelLength,
  plateReinforcementToModelUnits,
} from "~/lib/section/modelUnits";
import { plateMaterialProblem } from "~/lib/materialFamily";
import { plateThickness } from "~/lib/section/sectionSize";
import type { Material } from "~/types";
import { FREE_PLATE_LIMIT, PRO_MEMBER_LIMIT } from "~/lib/limits";
import { plateElementCount } from "~/lib/plateGeometry";
import { touchProblems } from "~/lib/touchProblems";
import type FERS from "~/types/extendedFERS";
import {
  getDensityScaleFactor,
  getForceScaleFactor,
  getPressureScaleFactor,
} from "~/utils/unit-conversion-functions";

// The FERS document is deeply dynamic JSON that no generated type covers end to
// end (the solver's own OpenAPI has readOnly/derived fields the authoring path
// must not carry), so the same escape hatch mcpMutations uses applies here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

const fail = (error: string): MutationResult => ({ ok: false, error });

type Vec3 = [number, number, number];

/**
 * Out of memory, the WASM engine aborts with a raw `RuntimeError: unreachable`
 * rather than an error, so a model is refused well before that. Until engine
 * 0.2.106 a plate model was assembled as a dense (7 × nodes)² block, which
 * aborted at ~2,300 nodes. Now it is sparse; measured on 0.2.106's nodejs
 * package, Kirchhoff shell grids: 10,000 nodes 5 s / 0.8 GB, 20,000 13 s /
 * 1.5 GB, 40,000 40 s / 3.1 GB, near wasm32's 4 GB.
 */
const MAX_TOTAL_NODES = 20000;

/** Span/thickness at or above which `theory: "auto"` selects the thin-plate element. */
const THIN_PLATE_RATIO = 20;

/**
 * Mesh nodes the Delaunay mesher produces per `target_size^2` of surface area.
 * Measured on 0.2.52 over a 4 m x 4 m square (target_size -> nodes):
 * 1.0 -> 25, 0.5 -> 95, 0.4 -> 169, 0.25 -> 420, 0.2 -> 650, 0.15 -> 1161,
 * 0.12 -> 1874, i.e. a steady ~1.6-1.7 x area/target^2. The naive area/target^2
 * count is the CELL count and under-predicts nodes by that factor, which is
 * exactly enough to walk a "safe-looking" mesh into the engine's node ceiling.
 */
const DELAUNAY_NODES_PER_CELL = 1.7;

function delaunayNodeEstimate(
  area: number,
  target: number,
  ringPoints: number,
): number {
  return (
    Math.ceil((DELAUNAY_NODES_PER_CELL * area) / (target * target)) + ringPoints
  );
}

/** The coarsest-but-safe target size: the smallest one that fits `nodeBudget`. */
function safeDelaunayTarget(area: number, nodeBudget: number): number {
  return Math.sqrt((DELAUNAY_NODES_PER_CELL * area) / Math.max(1, nodeBudget));
}

/** A note where the model has more plate elements than Free solves, else none. */
function freePlateNotes(model: Doc): string[] {
  modelBlock(model);
  const count = plateElementCount(model as unknown as FERS);
  if (count <= FREE_PLATE_LIMIT) return [];
  return [
    `The model now has about ${count} plate elements. A Free account solves up to ${FREE_PLATE_LIMIT} per model, over all plates together (Pro ${PRO_MEMBER_LIMIT}), and the solve stops with LimitExceeded above that. On Free, use a coarser mesh, at most 10x10 for one plate, and say what it costs: on 10x10 the largest moment of a simply supported square plate reads 4 % low with theory "kirchhoff" and 11 % low with "mindlin" in the plate results. The EN 1992-1-1 slab check reads it from the elements' nodes, 1 % high there.`,
  ];
}

/** What touches in the model without being joined, in words. */
const touchNotes = (model: Doc) =>
  touchProblems(model as unknown as FERS).map(({ message }) => message);

// ─── Geometry helpers ────────────────────────────────────────────────────────

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Vec3, b: Vec3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const len = (a: Vec3) => Math.hypot(a[0], a[1], a[2]);
function unit(a: Vec3): Vec3 | null {
  const n = len(a);
  if (!(n > 0)) return null;
  return [a[0] / n, a[1] / n, a[2] / n];
}

/**
 * Newell's method — the only normal that is well defined for a polygon whose
 * first three vertices happen to be collinear (which a hand-authored slab
 * boundary regularly is once someone inserts a mid-edge node).
 */
function polygonNormal(pts: Vec3[]): Vec3 {
  const n: Vec3 = [0, 0, 0];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    n[0] += (a[1] - b[1]) * (a[2] + b[2]);
    n[1] += (a[2] - b[2]) * (a[0] + b[0]);
    n[2] += (a[0] - b[0]) * (a[1] + b[1]);
  }
  return n;
}

/** Largest pairwise coordinate extent — the scale a planarity tolerance is relative to. */
function extentOf(pts: Vec3[]): number {
  let e = 0;
  for (let k = 0; k < 3; k++) {
    const vals = pts.map((p) => p[k]);
    e = Math.max(e, Math.max(...vals) - Math.min(...vals));
  }
  return e;
}

/** Shortest edge of the closed ring. */
function minEdgeLength(pts: Vec3[]): number {
  let m = Infinity;
  for (let i = 0; i < pts.length; i++) {
    m = Math.min(m, len(sub(pts[(i + 1) % pts.length]!, pts[i]!)));
  }
  return m;
}

function polygonArea(pts: Vec3[]): number {
  return len(polygonNormal(pts)) / 2;
}

/**
 * Bilinear (transfinite) blend of four corners — the exact positions the
 * Structured mesher uses. Any node we want the mesher to reuse instead of
 * duplicating must land on one of these to within its 9-decimal coordinate key.
 */
function blend4(c: Vec3[], u: number, v: number): Vec3 {
  const out: Vec3 = [0, 0, 0];
  for (let k = 0; k < 3; k++) {
    out[k] =
      (1 - u) * (1 - v) * c[0]![k]! +
      u * (1 - v) * c[1]![k]! +
      u * v * c[2]![k]! +
      (1 - u) * v * c[3]![k]!;
  }
  return out;
}

/** 2-D frame in the polygon's own plane, for point-in-polygon tests. */
function planeFrame(pts: Vec3[], normal: Vec3) {
  const e1 = unit(sub(pts[1]!, pts[0]!)) ?? ([1, 0, 0] as Vec3);
  const n = unit(normal) ?? ([0, 0, 1] as Vec3);
  const e2 = unit(cross(n, e1)) ?? ([0, 1, 0] as Vec3);
  const origin = pts[0]!;
  return (p: Vec3): [number, number] => {
    const d = sub(p, origin);
    return [dot(d, e1), dot(d, e2)];
  };
}

/**
 * The span that decides thin vs thick plate: the SMALLER IN-PLANE DIMENSION of
 * the boundary, not the shortest polygon edge.
 *
 * The two coincide for a 4-corner rectangle, which is why the shortest edge
 * looked like a reasonable proxy. It is not: the moment an edge carries
 * intermediate points — a slab edge shared with a discretised beam line, or a
 * ring an LLM closed by repeating the first point — the shortest edge collapses
 * while the plate spans exactly as far as it did before. Measured on the same
 * 4 m x 4 m, 50 mm slab: span/thickness read 80 with 4 boundary points and 16
 * with 20 of them, which flipped `theory: "auto"` from Kirchhoff to the
 * shear-locking Mindlin element with nothing in the output to show for it
 * (-5.4% -> -11.7% centre deflection on an identical mesh, and far worse on a
 * coarser one). A repeated closing point made the shortest edge 0, i.e. ratio 0,
 * i.e. Mindlin on every plate ever authored that way.
 */
function characteristicSpan(pts: Vec3[], normal: Vec3): number {
  const to2D = planeFrame(pts, normal);
  const uv = pts.map(to2D);
  const du =
    Math.max(...uv.map((p) => p[0])) - Math.min(...uv.map((p) => p[0]));
  const dv =
    Math.max(...uv.map((p) => p[1])) - Math.min(...uv.map((p) => p[1]));
  return Math.min(du, dv);
}

/**
 * What is odd about a plate's material and thickness. One in mm or inches in a
 * model in metres gives a plate far too stiff, without a word. Not judged by the
 * plate's size: a patch of a raft may be thicker than it is long.
 */
function plateProblems(
  thickness: number,
  materialId: number,
  model: Doc,
): { error?: string; notes: string[] } {
  const materials: unknown = model.model?.materials;
  const material = Array.isArray(materials)
    ? (materials as Doc[]).find((m) => Number(m?.id) === materialId)
    : undefined;
  const refused = material && plateMaterialProblem(material as Material);
  const notes = refused ? [refused] : [];
  const [usual, most] = plateThickness(material, model.settings?.unit_settings);
  const perMetre = 1 / metresPerModelLength(model);
  if (thickness <= usual * perMetre) return { notes };
  const inModel = (metres: number) =>
    Number((metres * perMetre).toPrecision(3));
  const says = `thickness ${thickness} is read in the model's length unit (${forceAndLength(model).length}): a plate of 200 mm is ${inModel(0.2)} there, and one of this material is seldom over ${inModel(usual)}.`;
  return thickness > most * perMetre
    ? {
        error: `${says} None with this E and density is over ${inModel(most)}.`,
        notes,
      }
    : { notes: [...notes, `${says} Fine if meant.`] };
}

function pointInPolygon2D(pt: [number, number], poly: Array<[number, number]>) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i]!;
    const [xj, yj] = poly[j]!;
    if (yi > pt[1] !== yj > pt[1]) {
      const x = ((xj - xi) * (pt[1] - yi)) / (yj - yi) + xi;
      if (pt[0] < x) inside = !inside;
    }
  }
  return inside;
}

/** Perpendicular distance from `p` to the segment a–b. */
function distanceToSegment(p: Vec3, a: Vec3, b: Vec3): number {
  const ab = sub(b, a);
  const l2 = dot(ab, ab);
  if (l2 === 0) return len(sub(p, a));
  const t = Math.min(Math.max(dot(sub(p, a), ab) / l2, 0), 1);
  const proj: Vec3 = [a[0] + t * ab[0], a[1] + t * ab[1], a[2] + t * ab[2]];
  return len(sub(p, proj));
}

// ─── Node bookkeeping ────────────────────────────────────────────────────────

/**
 * A node's identity key. The engine dedups mesh nodes against model nodes on the
 * coordinates rounded to 9 decimals, so this module uses the same resolution: at
 * anything coarser we would create a duplicate node that the mesher then merges
 * (or worse, fail to merge one we meant to reuse). `|| 0` normalises -0 to 0,
 * which otherwise produces a different string.
 */
function coordKey(p: Vec3): string {
  return p.map((c) => (Math.round(c * 1e9) / 1e9 || 0).toFixed(9)).join("|");
}

/** `model.model`, created if absent — every plate entity lives under it. */
function modelBlock(model: Doc): Doc {
  if (!model.model || typeof model.model !== "object") model.model = {};
  return model.model as Doc;
}

function nodesOf(model: Doc): Doc[] {
  return listOf(modelBlock(model), "nodes");
}

function nodeXYZ(n: Doc): Vec3 {
  return [Number(n?.X) || 0, Number(n?.Y) || 0, Number(n?.Z) || 0];
}

interface NodePool {
  /** Reuse an existing node at this coordinate, or append a new one. */
  get(p: Vec3, supportId: number | null): { id: number; created: boolean };
  created: number;
  reused: number;
  supportSkipped: number;
}

function nodePool(model: Doc): NodePool {
  const nodes = nodesOf(model);
  const index = new Map<string, Doc>();
  for (const n of nodes) index.set(coordKey(nodeXYZ(n)), n);
  const pool: NodePool = {
    created: 0,
    reused: 0,
    supportSkipped: 0,
    get(p, supportId) {
      const key = coordKey(p);
      const hit = index.get(key);
      if (hit) {
        pool.reused++;
        // Never clobber a support somebody else authored — an existing frame node
        // may be a column base, and silently turning it into a plate edge pin
        // would change the structure without saying so.
        if (supportId != null) {
          if (hit.nodal_support == null) hit.nodal_support = supportId;
          else if (hit.nodal_support !== supportId) pool.supportSkipped++;
        }
        return { id: Number(hit.id), created: false };
      }
      const id = nextId(nodes);
      const rec: Doc = {
        id,
        classification: "",
        X: p[0],
        Y: p[1],
        Z: p[2],
        nodal_support: supportId,
      };
      nodes.push(rec);
      index.set(key, rec);
      pool.created++;
      return { id, created: true };
    },
  };
  return pool;
}

// ─── Supports ────────────────────────────────────────────────────────────────

const dofCond = (t: "Fixed" | "Free") => ({
  condition_type: t,
  stiffness: null,
});

/**
 * A plate edge support.
 *
 * `mcp-modelBuilders.nodalSupport` cannot be reused here: it hard-pins Z/RX/RY to
 * keep 2-D frames well-posed, which for a slab in the XY plane clamps the very
 * rotations a simple support must leave free (measured: max|dz| 2.05e-3 instead
 * of 4.26e-3 — the plate reads as half as flexible and nothing warns).
 *
 * Every DOF is written explicitly, including warping_condition, because an absent
 * or null condition is CONSTRAINED by `collect_constrained_dofs_full`, not free.
 */
function plateEdgeSupport(id: number, kind: "pinned" | "fixed"): Doc {
  const r = kind === "fixed" ? dofCond("Fixed") : dofCond("Free");
  return {
    id,
    classification:
      kind === "fixed" ? "Plate edge (clamped)" : "Plate edge (simple)",
    X: dofCond("Fixed"),
    Y: dofCond("Fixed"),
    Z: dofCond("Fixed"),
    RX: { ...r },
    RY: { ...r },
    RZ: { ...r },
    warping_condition: { ...r },
  };
}

// ─── Enum mapping ────────────────────────────────────────────────────────────
// Every plate enum is a plain, CASE-SENSITIVE string with no serde aliases:
// "kirchhoff" is rejected, only "Kirchhoff" works. We accept whatever casing the
// caller sends and always emit the canonical spelling.

function pickEnum<T extends string>(
  raw: unknown,
  table: Record<string, T>,
  field: string,
): { ok: true; value: T | undefined } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  const key = String(raw)
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  const hit = table[key];
  if (!hit) {
    return {
      ok: false,
      error: `${field}: "${String(raw)}" is not valid. Use one of: ${Object.keys(table).join(", ")}.`,
    };
  }
  return { ok: true, value: hit };
}

const BEHAVIOR = { shell: "Shell", membrane: "Membrane" } as const;
const PLANE_STATE = {
  plane_stress: "PlaneStress",
  plane_strain: "PlaneStrain",
  planestress: "PlaneStress",
  planestrain: "PlaneStrain",
} as const;
const ELEMENT_SHAPE = {
  auto: "Auto",
  triangle: "Triangle",
  quad: "Quad",
} as const;
const MESH_METHOD = {
  auto: "Auto",
  structured: "Structured",
  unstructured: "Unstructured",
  delaunay: "Unstructured",
} as const;
const EDGE_SUPPORT = {
  none: "none",
  pinned: "pinned",
  fixed: "fixed",
} as const;
/** "auto" is resolved by THIS tool; "engine_auto" writes the raw "Auto" the engine turns into Mindlin. */
const THEORY = {
  auto: "auto",
  kirchhoff: "Kirchhoff",
  mindlin: "Mindlin",
  engine_auto: "Auto",
  engineauto: "Auto",
} as const;

/**
 * Resolve `theory: "auto"`. Omitting theory altogether would write "Auto", which
 * the engine resolves unconditionally to the shear-locking Mindlin element — the
 * exact opposite of the OpenAPI text, which still claims Kirchhoff is the default
 * and that Auto chooses by span/thickness. So the choice is made here, from the
 * geometry, and reported.
 */
function resolveTheory(
  requested: string | undefined,
  minSpan: number,
  thickness: number,
  concrete: boolean,
): { theory: string; reason: string; ratio: number } {
  const ratio = thickness > 0 ? minSpan / thickness : Infinity;
  if (requested && requested !== "auto") {
    return {
      theory: requested,
      reason:
        requested === "Auto"
          ? `explicitly requested "engine_auto" — the engine resolves PlateTheory::Auto to Mindlin, which is stiff on a coarse mesh (span/thickness = ${ratio.toFixed(1)})`
          : `explicitly requested (span/thickness = ${ratio.toFixed(1)})`,
      ratio,
    };
  }
  if (concrete) {
    return {
      theory: "Mindlin",
      reason: `a concrete slab, whose EN 1992-1-1 check reads the shear force that only this element gives (span/thickness = ${ratio.toFixed(1)}) — use a fine mesh`,
      ratio,
    };
  }
  if (ratio >= THIN_PLATE_RATIO) {
    return {
      theory: "Kirchhoff",
      reason: `span/thickness = ${ratio.toFixed(1)} >= ${THIN_PLATE_RATIO}, so the thin-plate DKT element is the more accurate on the same mesh`,
      ratio,
    };
  }
  return {
    theory: "Mindlin",
    reason: `span/thickness = ${ratio.toFixed(1)} < ${THIN_PLATE_RATIO}, so transverse shear is significant and the thick-plate element is required — use a fine mesh, it is stiff on coarse ones`,
    ratio,
  };
}

// ─── Shared argument parsing ─────────────────────────────────────────────────

/**
 * Accept `[[x,y,z], ...]` (the documented form) and also `[{X,Y,Z}, ...]`, which
 * LLM clients produce roughly half the time because that IS the shape of
 * model.nodes and of a SurfaceLoad's vertices.
 */
function parsePoints(
  raw: unknown,
  what: string,
): { ok: true; points: Vec3[] } | { ok: false; error: string } {
  const parsed = parseJsonArg(raw, what);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  const value = parsed.value;
  if (!Array.isArray(value)) {
    return {
      ok: false,
      error: `${what} must be a JSON array of [x,y,z] points, e.g. [[0,0,0],[4,0,0],[4,4,0],[0,4,0]].`,
    };
  }
  const points: Vec3[] = [];
  for (const [i, v] of value.entries()) {
    let p: Vec3 | null = null;
    if (Array.isArray(v) && v.length >= 3) {
      p = [Number(v[0]), Number(v[1]), Number(v[2])];
    } else if (v && typeof v === "object") {
      const o = v as Doc;
      const x = o.X ?? o.x;
      const y = o.Y ?? o.y;
      const z = o.Z ?? o.z;
      if (x != null && y != null && z != null)
        p = [Number(x), Number(y), Number(z)];
    }
    if (!p || p.some((c) => !Number.isFinite(c))) {
      return {
        ok: false,
        error: `${what}[${i}] is not a 3-D point. Use [x,y,z] numbers (or {"X":..,"Y":..,"Z":..}).`,
      };
    }
    points.push(p);
  }
  return { ok: true, points };
}

function parseIdList(
  raw: unknown,
  what: string,
): { ok: true; ids: number[] } | { ok: false; error: string } {
  const parsed = parseJsonArg(raw, what);
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (!Array.isArray(parsed.value)) {
    return {
      ok: false,
      error: `${what} must be a JSON array of node ids, e.g. [1,3,8,6].`,
    };
  }
  const ids = parsed.value.map((x) => Math.round(Number(x)));
  if (ids.some((n) => !Number.isFinite(n))) {
    return { ok: false, error: `${what} must contain numeric node ids only.` };
  }
  return { ok: true, ids };
}

function parseVector3(
  raw: unknown,
  what: string,
): { ok: true; value: Vec3 | undefined } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: undefined };
  const parsed = parsePoints(
    `[${typeof raw === "string" ? raw : JSON.stringify(raw)}]`,
    what,
  );
  if (!parsed.ok || parsed.points.length !== 1) {
    return {
      ok: false,
      error: `${what} must be a JSON [x,y,z] vector, e.g. [1,0,0].`,
    };
  }
  return { ok: true, value: parsed.points[0]! };
}

/**
 * Make a boundary ring safe to turn into node ids.
 *
 * Two things arrive from real callers that the engine does NOT defend against:
 *
 *  1. A CLOSED ring — the first point repeated at the end. Every GeoJSON-shaped
 *     polygon is written that way and LLM clients produce it constantly. The two
 *     coincident points dedup onto the SAME node, so the emitted
 *     boundary_node_ids came out as [1,2,3,4,1]: a violation of the schema's
 *     `uniqueItems` that serde does not enforce. Measured on 0.2.52: it solved,
 *     reported no errors and no warnings, balanced the load to exactly q x A,
 *     and returned a centre deflection 513% high.
 *  2. Any OTHER pair of coincident points, which produces the same duplicated id
 *     plus a zero-length edge, from a copy-paste or a rounding collision.
 *
 * The trailing closing point is silently dropped (it carries no information);
 * anything else is rejected, because a duplicate in the middle of a ring means
 * the caller's geometry is not what they think it is.
 */
function normalizeRing(
  points: Vec3[],
  ids: number[] | null,
  what: string,
):
  | {
      ok: true;
      points: Vec3[];
      ids: number[] | null;
      closingPointDropped: boolean;
    }
  | { ok: false; error: string } {
  let pts = points;
  let outIds = ids;
  let closingPointDropped = false;
  if (pts.length > 3 && coordKey(pts[pts.length - 1]!) === coordKey(pts[0]!)) {
    pts = pts.slice(0, -1);
    if (outIds) outIds = outIds.slice(0, -1);
    closingPointDropped = true;
  }
  const seen = new Map<string, number>();
  for (const [i, p] of pts.entries()) {
    const key = coordKey(p);
    const first = seen.get(key);
    if (first !== undefined) {
      return {
        ok: false,
        error: `${what}[${i}] is the same point as ${what}[${first}] ([${p.join(", ")}]). Coincident boundary points collapse onto one node, so the plate's boundary_node_ids would contain a duplicate — which the schema forbids (uniqueItems) but the solver accepts silently: measured, it solved with no errors, balanced the load to exactly pressure x area, and was 513% wrong on deflection. Remove the repeat. (A ring closed by repeating the FIRST point at the end is handled automatically; this is a different point.)`,
      };
    }
    seen.set(key, i);
  }
  return { ok: true, points: pts, ids: outIds, closingPointDropped };
}

function checkPlanar(
  points: Vec3[],
  what: string,
): { ok: true; normal: Vec3 } | { ok: false; error: string } {
  const normal = polygonNormal(points);
  const n = unit(normal);
  if (!n) {
    return {
      ok: false,
      error: `${what} has zero area — the points are collinear or coincident, so no plate plane exists.`,
    };
  }
  const tol = Math.max(1e-9, extentOf(points) * 1e-6);
  for (const [i, p] of points.entries()) {
    const off = Math.abs(dot(sub(p, points[0]!), n));
    if (off > tol) {
      return {
        ok: false,
        error: `${what}[${i}] lies ${off.toExponential(3)} out of the plane of the first three points (tolerance ${tol.toExponential(3)}). The solver rejects this with "PlateSurface polygon must be planar."`,
      };
    }
  }
  return { ok: true, normal };
}

function materialsOf(model: Doc): number[] {
  const list = model.model?.materials;
  return Array.isArray(list)
    ? list.map((m: Doc) => Number(m?.id)).filter((n) => Number.isFinite(n))
    : [];
}

/**
 * A material given without a preset was stored as concrete until fers-mcp
 * 2.152.2: a metal's E or a timber's density says that it is none.
 */
function isConcrete(model: Doc, materialId: number): boolean {
  const list = model.model?.materials;
  const m: Doc | undefined = Array.isArray(list)
    ? list.find((m: Doc) => Number(m?.id) === materialId)
    : undefined;
  const units = model.settings?.unit_settings;
  const pa = Number(m?.e_mod) * getPressureScaleFactor(units?.pressureUnit);
  const density =
    Number(m?.density) * getDensityScaleFactor(units?.densityUnit);
  return m?.family === "Concrete" && !(pa >= 60e9) && !(density < 1300);
}

/** Coordinates of an existing node ring, or an error naming the missing ids. */
const PLATE_REINFORCEMENT_KEYS = new Set<string>([
  "cover_mm",
  ...PLATE_LAYERS,
  "outer",
  "f_yk_MPa",
  "one_way_span",
]);

const PLATE_REINFORCEMENT_EXAMPLE =
  '{"cover_mm":30,"z_negative_x":"ø12-150","z_negative_y":"ø10-200","z_positive_x":"ø10-200","z_positive_y":"ø10-200"}';

/**
 * `reinforcement` of a slab: per face and direction a bar diameter and
 * spacing in mm ("ø12-150"), laid from the cover, as the plate's
 * `reinforcement` in the model's units. `thickness` is in those too.
 */
function plateReinforcementBlock(
  raw: unknown,
  thickness: number,
  model: Doc,
): { ok: true; reinforcement?: Doc } | { ok: false; error: string } {
  const parsed = parseJsonArg(raw, "reinforcement");
  if (!parsed.ok) return { ok: false, error: parsed.error };
  if (parsed.value == null) return { ok: true };
  if (typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
    return {
      ok: false,
      error: `reinforcement must be a JSON object, e.g. ${PLATE_REINFORCEMENT_EXAMPLE}.`,
    };
  }
  const src = parsed.value as Doc;
  const bad = Object.keys(src).filter((k) => !PLATE_REINFORCEMENT_KEYS.has(k));
  if (bad.length) {
    return {
      ok: false,
      error: `reinforcement: unknown field(s) ${bad.join(", ")}. Valid keys: ${[...PLATE_REINFORCEMENT_KEYS].join(", ")}.`,
    };
  }
  const faces: Record<"z_negative" | "z_positive", FaceBars> = {
    z_negative: {},
    z_positive: {},
  };
  let layers = 0;
  for (const key of PLATE_LAYERS) {
    const v = src[key];
    if (v == null || v === "") continue;
    const read = parseLinks(String(v));
    if (!read) {
      return {
        ok: false,
        error: `reinforcement.${key} is a bar diameter and a spacing in mm, e.g. "ø12-150", or a US bar and inches "#5@12"; got ${JSON.stringify(v)}.`,
      };
    }
    const face = key.startsWith("z_negative") ? "z_negative" : "z_positive";
    faces[face][key.endsWith("_x") ? "x" : "y"] = {
      diameter: read.dia_mm / 1000,
      spacing: read.spacing_mm / 1000,
    };
    layers++;
  }
  const span =
    src.one_way_span == null || src.one_way_span === ""
      ? null
      : src.one_way_span;
  if (span !== null && span !== "x" && span !== "y") {
    return {
      ok: false,
      error:
        'reinforcement.one_way_span is "x" or "y": the local axis a one-way slab spans along. Leave it out for a slab that spans both ways.',
    };
  }
  // The span alone is kept: the steel a bare slab asks for is read with it.
  if (!layers && span === null) {
    return {
      ok: false,
      error: `reinforcement names no bars: give z_negative_x, z_negative_y, z_positive_x and/or z_positive_y, e.g. ${PLATE_REINFORCEMENT_EXAMPLE}.`,
    };
  }
  const cover = coerceNumber(src.cover_mm) ?? CHECK_CONCRETE_COVER_MM;
  if (!(cover >= 0))
    return { ok: false, error: "reinforcement.cover_mm is not negative." };
  const outer = src.outer == null || src.outer === "" ? "x" : src.outer;
  if (outer !== "x" && outer !== "y") {
    return {
      ok: false,
      error:
        'reinforcement.outer is "x" or "y": the direction of the bars that lie nearest each face.',
    };
  }
  const fyk = coerceNumber(src.f_yk_MPa);
  if (fyk !== undefined && !(fyk > 0))
    return { ok: false, error: "reinforcement.f_yk_MPa is above zero." };
  const built = reinforcementFromCover(
    cover / 1000,
    faces,
    outer,
    fyk !== undefined ? fyk * 1e6 : null,
  );
  if (span) built.one_way_span = span === "x" ? "AlongX" : "AlongY";
  const metres = thickness * metresPerModelLength(model);
  for (const key of PLATE_LAYERS) {
    const layer = built[key];
    if (layer && layerProblem(layer, metres)) {
      return {
        ok: false,
        error: `reinforcement.${key}: with ${cover} mm of cover its bars lie ${Math.round(layer.axis_distance * 1000)} mm into a plate ${Math.round(metres * 1000)} mm thick.`,
      };
    }
  }
  return {
    ok: true,
    reinforcement: plateReinforcementToModelUnits(built, model) as Doc,
  };
}

function ringFromNodeIds(
  model: Doc,
  ids: number[],
  what: string,
): { ok: true; points: Vec3[] } | { ok: false; error: string } {
  const byId = new Map<number, Doc>();
  for (const n of nodesOf(model)) byId.set(Number(n.id), n);
  const missing = ids.filter((id) => !byId.has(id));
  if (missing.length) {
    return {
      ok: false,
      error: `${what} references node id(s) ${missing.join(", ")} that this model does not define. The solver would fail with "PlateSurface N references missing boundary node id X."`,
    };
  }
  return { ok: true, points: ids.map((id) => nodeXYZ(byId.get(id)!)) };
}

// ═════════════════════════════════════════════════════════════════════════════
// add_plate_surface
// ═════════════════════════════════════════════════════════════════════════════

export const ADD_PLATE_SURFACE_TOOL_DOC =
  'Add a meshed plate/shell surface (slab, wall, deck, panel) to a FERS model, or with `material` and no model start a plates-only one (no beam needed). You give the corner points; the tool creates the boundary nodes, optionally the full edge-node grid with a support, and appends the PlateSurface to model.plate_surfaces. The SOLVER meshes it at solve time — never author plate_elements for a surface yourself. Load it with add_load kind:"plate_pressure" (surface_id), not with distributed_loads.\n\nMESHING DECIDES WHETHER YOUR MODEL IS CORRECT. The mesher only ever creates NODES and PLATE ELEMENTS: it never splits members and never adds supports, so a plate connects to the rest of the structure ONLY through nodes it shares by exact coordinate. (1) Leave the mesh unset and the surface becomes TWO TRIANGLES spanning the corners — it still solves and reactions still equal q x A; this tool rejects that instead. (2) A supported or member-connected EDGE only exists where a node sits at an exact mesh-grid coordinate: structured meshing has predictable positions so edge_support can pre-create them, unstructured/Delaunay does not, so edge_support with unstructured meshing is rejected. (3) If a beam runs along a plate edge, split that beam into segments ending on the grid, or the plate hangs off its two end nodes only (4.2x too flexible): `notes` names it.\n\nTHEORY — THE ENGINE DEFAULT NEEDS A FINE MESH. PlateTheory "Auto" is resolved to Mindlin in every analysis but buckling. Mindlin (DSG3) is stiff: a simply-supported square slab at span/thickness 80 deflects 21% / 2% too little at 8x8 / 16x16, with Kirchhoff (DKT) 1.4% / 0.3%. So: span/thickness >= 20 -> "kirchhoff"; < 10 -> "mindlin" plus a fine mesh (it adds the ~10% shear deflection Kirchhoff misses); concrete -> "mindlin" (its check reads the shear). theory:"auto" (the default) makes that choice from the SMALLER IN-PLANE DIMENSION of your boundary (not its shortest edge) and says which it picked and why.\n\nBOUNDARY POINTS: give the ring OPEN. A closing point that repeats the first is dropped for you (and said so in the notes); any other repeated point is refused, because coincident points collapse onto one node and leave boundary_node_ids with a duplicate id — that solves with no error and is 513% wrong on deflection.\n\nALSO TRUE OF EVERY PLATE: enable_self_weight weighs plates too (density x thickness x g): do NOT add that as a pressure as well. Plates carry geometric stiffness, so alpha_cr includes plate buckling, and each buckling mode gives the plates\' share in participation_by_plate_surface. Mindlin reads a thin plate\'s alpha_cr high on a coarse mesh (+2.8% at 16x16, span/thickness 100), so buckling solves "auto" plate elements at least 1.5x as wide as thick as Kirchhoff and says so (buckling_plates_kirchhoff); a preloaded modal analysis keeps them Mindlin and warns (preload_plates_mindlin). behavior "membrane" does not remove bending stiffness, it scales it by 1e-6, so an out-of-plane load, its own weight included, gives absurd deflections (warning membrane_sag). Boundary point ORDER sets the element normal and therefore the sign of mx/my/mxy. Keep total model nodes under 20,000: past that the engine runs out of its 4 GB of wasm32 memory, so both meshers are refused once the projected count crosses it (Delaunay makes ~1.7 nodes per target_size^2: target_size 0.035 on a 4 m x 4 m slab crosses it).';

export interface AddPlateSurfaceArgs {
  model: unknown;
  corner_points?: unknown;
  boundary_node_ids?: unknown;
  thickness: unknown;
  material_id?: unknown;
  divisions_u?: unknown;
  divisions_v?: unknown;
  mesh_method?: unknown;
  target_size?: unknown;
  element_shape?: unknown;
  theory?: unknown;
  behavior?: unknown;
  plane_state?: unknown;
  local_x_direction?: unknown;
  offset?: unknown;
  stiffness_modifier_membrane?: unknown;
  stiffness_modifier_bending?: unknown;
  stiffness_modifier_shear?: unknown;
  edge_support?: unknown;
  edge_support_id?: unknown;
  surface_id?: unknown;
  name?: unknown;
  classification?: unknown;
  reinforcement?: unknown;
}

export function addPlateSurface(args: AddPlateSurfaceArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const model = parsed.model;
  modelBlock(model);
  const told = touchNotes(model);

  // ── thickness / material ──
  const thickness = coerceNumber(args.thickness);
  if (thickness === undefined || !(thickness > 0)) {
    return fail(
      'thickness is required and must be > 0. The schema\'s exclusiveMinimum is NOT enforced by the solver: thickness 0 reaches the assembler and dies as "Stiffness matrix is singular or near-singular".',
    );
  }
  const materials = materialsOf(model);
  const materialId = coerceNumber(args.material_id) ?? materials[0] ?? 1;
  if (materials.length && !materials.includes(materialId)) {
    return fail(
      `material_id ${materialId} is not in model.materials (defined: ${materials.join(", ")}). The solver fails with "Plate N references unknown material X".`,
    );
  }
  const rebar = plateReinforcementBlock(args.reinforcement, thickness, model);
  if (!rebar.ok) return fail(rebar.error);

  // ── boundary ──
  const hasCorners = args.corner_points != null && args.corner_points !== "";
  const hasIds =
    args.boundary_node_ids != null && args.boundary_node_ids !== "";
  if (hasCorners && hasIds) {
    return fail(
      "Give corner_points OR boundary_node_ids, not both — they are two ways of describing the same ring and the tool cannot tell which one you meant.",
    );
  }
  if (!hasCorners && !hasIds) {
    return fail(
      'A boundary is required: corner_points (e.g. "[[0,0,0],[4,0,0],[4,4,0],[0,4,0]]") or boundary_node_ids of existing nodes (e.g. "[1,3,8,6]").',
    );
  }

  let ring: Vec3[];
  let presetIds: number[] | null = null;
  if (hasIds) {
    const ids = parseIdList(args.boundary_node_ids, "boundary_node_ids");
    if (!ids.ok) return fail(ids.error);
    if (new Set(ids.ids).size !== ids.ids.length) {
      return fail(
        "boundary_node_ids must be unique — the schema declares uniqueItems.",
      );
    }
    const r = ringFromNodeIds(model, ids.ids, "boundary_node_ids");
    if (!r.ok) return fail(r.error);
    ring = r.points;
    presetIds = ids.ids;
  } else {
    const pts = parsePoints(args.corner_points, "corner_points");
    if (!pts.ok) return fail(pts.error);
    ring = pts.points;
  }
  const boundaryLabel = hasIds ? "boundary_node_ids" : "corner_points";
  const ringNorm = normalizeRing(ring, presetIds, boundaryLabel);
  if (!ringNorm.ok) return fail(ringNorm.error);
  ring = ringNorm.points;
  presetIds = ringNorm.ids;
  const ringNotes: string[] = ringNorm.closingPointDropped
    ? [
        `${boundaryLabel} was a CLOSED ring (last point repeats the first); the repeat was dropped. Left in, it dedups onto the same node and the plate's boundary_node_ids come out with a duplicate id — which solves silently and was measured 513% wrong on deflection.`,
      ]
    : [];
  if (ring.length < 3) {
    return fail(
      `A plate boundary needs at least 3 points (got ${ring.length}); structured meshing needs exactly 4.`,
    );
  }
  const planar = checkPlanar(ring, boundaryLabel);
  if (!planar.ok) return fail(planar.error);
  const odd = plateProblems(thickness, materialId, model);
  if (odd.error) return fail(odd.error);

  // ── mesh method ──
  const mm = pickEnum(args.mesh_method, MESH_METHOD, "mesh_method");
  if (!mm.ok) return fail(mm.error);
  const du = coerceNumber(args.divisions_u);
  const dv = coerceNumber(args.divisions_v);
  const targetSize = coerceNumber(args.target_size);
  const hasDivisions = du !== undefined || dv !== undefined;

  let method: "Auto" | "Structured" | "Unstructured";
  if (mm.value) method = mm.value;
  else if (hasDivisions) method = "Structured";
  else if (targetSize !== undefined) method = "Unstructured";
  else {
    // THE trap: a surface with no mesh block meshes into two triangles spanning
    // the corners. It solves, and sum(reactions) is still exactly q·A, so the two
    // checks anyone would run both pass while the deflection is meaningless.
    return fail(
      "No mesh refinement given. A PlateSurface with no mesh settings is meshed into TWO TRIANGLES spanning the corners: it solves, and the reactions still sum to exactly pressure x area, so nothing looks wrong — but the deflections and moments are meaningless. Pass divisions_u/divisions_v (structured, >= 8 for Kirchhoff, >= 16-32 for Mindlin) or target_size (unstructured).",
    );
  }

  const es = pickEnum(args.edge_support, EDGE_SUPPORT, "edge_support");
  if (!es.ok) return fail(es.error);
  const edgeSupport = es.value ?? "none";

  const shape = pickEnum(args.element_shape, ELEMENT_SHAPE, "element_shape");
  if (!shape.ok) return fail(shape.error);

  const mesh: Doc = { method };
  let gridNodesAdded = 0;
  let estimatedMeshNodes: number;
  const notes: string[] = [...ringNotes, ...odd.notes];

  if (method === "Structured") {
    if (ring.length !== 4) {
      return fail(
        `Structured meshing requires exactly 4 boundary points (got ${ring.length}); the solver's own message is "requires exactly 4 boundary nodes (got ${ring.length})". Use mesh_method "unstructured" with a target_size for any other polygon — but note that unstructured edges cannot carry supports or member connections.`,
      );
    }
    // Infer the missing division count from the edge-length ratio so elements
    // stay roughly square, rather than silently meshing 16×1.
    const lu = len(sub(ring[1]!, ring[0]!));
    const lv = len(sub(ring[3]!, ring[0]!));
    let u = du === undefined ? undefined : Math.round(du);
    let v = dv === undefined ? undefined : Math.round(dv);
    if (u === undefined && v !== undefined) {
      u = Math.max(1, Math.round((v * lu) / (lv || lu)));
      notes.push(
        `divisions_u was not given; inferred ${u} from the edge-length ratio.`,
      );
    }
    if (v === undefined && u !== undefined) {
      v = Math.max(1, Math.round((u * lv) / (lu || lv)));
      notes.push(
        `divisions_v was not given; inferred ${v} from the edge-length ratio.`,
      );
    }
    if (u === undefined || v === undefined) {
      return fail(
        'mesh_method "structured" needs divisions_u (and divisions_v). Without them the solver errors with "uses Structured meshing but has no mesh.divisions".',
      );
    }
    if (!(u >= 1) || !(v >= 1)) {
      return fail(
        `divisions_u and divisions_v must be integers >= 1 (got ${u}, ${v}).`,
      );
    }
    mesh.divisions = { u, v };
    // element_shape is IGNORED by the structured mesher (it always emits quads);
    // emitting Quad keeps the round-tripped document honest about what you get.
    mesh.element_shape = shape.value ?? "Quad";
    if (shape.value && shape.value !== "Quad") {
      notes.push(
        `element_shape "${shape.value}" is ignored by the structured mesher — it always emits quads.`,
      );
    }
    estimatedMeshNodes = (u + 1) * (v + 1);
  } else {
    if (targetSize === undefined || !(targetSize > 0)) {
      return fail(
        `mesh_method "${method}" is the Delaunay mesher and needs target_size (element edge length in model length units) > 0. Without it there is NO interior refinement: a 4-corner surface becomes two triangles that solve and balance load while being structurally meaningless.`,
      );
    }
    mesh.target_size = targetSize;
    mesh.element_shape = shape.value ?? "Auto";
    if (method === "Auto") {
      notes.push(
        'mesh_method "auto" is the Delaunay mesher in 0.2.52 — identical to "unstructured", NOT a choice between the two.',
      );
    }
    if (edgeSupport !== "none") {
      return fail(
        `edge_support "${edgeSupport}" requires mesh_method "structured". The Delaunay mesher inserts boundary vertices at unpredictable positions, so pre-created edge nodes would not line up and the plate would hang on its ${ring.length} corner nodes alone — measured 6x too flexible (2.64e-2 m vs 4.26e-3 m) with the reaction total still exactly right.`,
      );
    }
    estimatedMeshNodes = delaunayNodeEstimate(
      polygonArea(ring),
      targetSize,
      ring.length,
    );
  }

  // ── node budget ──
  // This has to cover BOTH meshers. Guarding only the structured one once left
  // the Delaunay path wide open: under the old dense ceiling, target_size 0.10
  // on a 4 m x 4 m slab (2727 mesh nodes) was accepted and then killed the
  // engine, while the equivalent 100x100 structured grid was rejected properly.
  const existingNodes = nodesOf(model).length;
  const projected = existingNodes + estimatedMeshNodes;
  if (projected > MAX_TOTAL_NODES) {
    const how =
      method === "Structured"
        ? `a ${mesh.divisions.u}x${mesh.divisions.v} grid`
        : `Delaunay meshing at target_size ${targetSize} (about ${DELAUNAY_NODES_PER_CELL} nodes per target_size^2 of area, measured)`;
    return fail(
      `This mesh would put the model at about ${projected} nodes (${existingNodes} existing + ${estimatedMeshNodes} from ${how}). Much larger models run the engine out of wasm32's 4 GB (40,000 shell nodes take 3.1 GB), and it then aborts with a raw "unreachable" wasm trap rather than an error you can act on. Keep it under ${MAX_TOTAL_NODES}: ${
        method === "Structured"
          ? "coarsen the mesh"
          : `raise target_size to at least ${safeDelaunayTarget(polygonArea(ring), MAX_TOTAL_NODES - existingNodes - ring.length).toFixed(3)}`
      }, or use Kirchhoff, which is already within 0.3% at 16x16 where Mindlin needs 32x32.`,
    );
  }

  // ── theory / behavior / plane state ──
  const th = pickEnum(args.theory, THEORY, "theory");
  if (!th.ok) return fail(th.error);
  const chosen = resolveTheory(
    th.value,
    characteristicSpan(ring, planar.normal),
    thickness,
    isConcrete(model, materialId),
  );

  const bh = pickEnum(args.behavior, BEHAVIOR, "behavior");
  if (!bh.ok) return fail(bh.error);
  const behavior = bh.value ?? "Shell";
  if (behavior === "Membrane") {
    notes.push(
      'behavior "membrane" does NOT remove bending stiffness — it scales bending and transverse shear by 1e-6. An out-of-plane load on this plate, its own weight included, returns absurd deflections (measured 4.26e+3 m where the shell gave 4.26e-3 m), with the warning membrane_sag or the error singular_model.',
    );
  }

  const ps = pickEnum(args.plane_state, PLANE_STATE, "plane_state");
  if (!ps.ok) return fail(ps.error);

  const lx = parseVector3(args.local_x_direction, "local_x_direction");
  if (!lx.ok) return fail(lx.error);
  // Default to the first boundary edge. Left unset, EVERY element derives its own
  // local x from its own first edge and the two averaged sub-triangles of a quad
  // end up in different frames: measured mx=2049/my=3789 where the correct frame
  // gives mx=1831/my=4007 (the trace survives, the split does not).
  const localX =
    lx.value ?? unit(sub(ring[1]!, ring[0]!)) ?? ([1, 0, 0] as Vec3);

  const offset = coerceNumber(args.offset) ?? 0;
  if (offset !== 0) {
    notes.push(
      `offset ${offset} moves the mid-surface along the plate normal and couples membrane to bending through a rigid link — it stiffens the plate substantially (0.1 m on a 4 m slab cut the centre deflection from 4.26e-3 to 1.45e-3 m).`,
    );
  }

  const modMembrane = coerceNumber(args.stiffness_modifier_membrane);
  const modBending = coerceNumber(args.stiffness_modifier_bending);
  const modShear = coerceNumber(args.stiffness_modifier_shear);
  let stiffnessModifiers: Doc | undefined;
  for (const [k, v] of [
    ["membrane", modMembrane],
    ["bending", modBending],
    ["shear", modShear],
  ] as const) {
    if (v === undefined) continue;
    if (!(v >= 0))
      return fail(`stiffness_modifier_${k} must be >= 0 (got ${v}).`);
    stiffnessModifiers = { ...(stiffnessModifiers ?? {}), [k]: v };
  }
  if (modShear !== undefined && chosen.theory === "Kirchhoff") {
    notes.push(
      "stiffness_modifier_shear is ignored by the Kirchhoff/DKT element — it has no transverse shear stiffness to scale.",
    );
  }

  // ── nodes: boundary ring (+ the full structured edge grid when supported) ──
  const pool = nodePool(model);
  const supports = listOf(modelBlock(model), "nodal_supports");
  let supportId: number | null = null;
  if (edgeSupport !== "none") {
    const explicit = coerceNumber(args.edge_support_id);
    if (explicit !== undefined) {
      if (!supports.some((s) => Number(s?.id) === explicit)) {
        return fail(
          `edge_support_id ${explicit} is not in model.nodal_supports (defined: ${supports.map((s) => s.id).join(", ") || "none"}).`,
        );
      }
      supportId = explicit;
      notes.push(
        `Using existing nodal support ${explicit}. Check it: any per-DOF key that is absent or null on a NodalSupport is treated as FIXED, not free, so a "simple support" missing RX/RY silently becomes a partial clamp (measured max|dz| 2.05e-3 instead of 4.26e-3).`,
      );
    } else {
      supportId = nextId(supports);
      supports.push(plateEdgeSupport(supportId, edgeSupport));
    }
  }

  let boundaryIds: number[];
  if (presetIds) {
    boundaryIds = presetIds;
    if (supportId != null) {
      const byId = new Map(nodesOf(model).map((n) => [Number(n.id), n]));
      for (const id of presetIds) {
        const n = byId.get(id);
        if (n && n.nodal_support == null) n.nodal_support = supportId;
      }
    }
  } else {
    boundaryIds = ring.map((p) => pool.get(p, supportId).id);
  }

  if (edgeSupport !== "none" && method === "Structured") {
    // Pre-create EVERY node the structured mesher will place on the four edges,
    // at the exact bilinear positions, so the support actually reaches the mesh.
    // The mesher dedups against model nodes on coordinates rounded to 9 decimals;
    // 1e-6 m off misses the dedup entirely and the plate then hangs on its four
    // corners with the load still balancing perfectly.
    const before = pool.created;
    const { u, v } = mesh.divisions as { u: number; v: number };
    for (let i = 0; i <= u; i++) {
      pool.get(blend4(ring, i / u, 0), supportId);
      pool.get(blend4(ring, i / u, 1), supportId);
    }
    for (let j = 0; j <= v; j++) {
      pool.get(blend4(ring, 0, j / v), supportId);
      pool.get(blend4(ring, 1, j / v), supportId);
    }
    gridNodesAdded = pool.created - before;
  }

  // ── the PlateSurface record ──
  // Every key below is spelled from the generated OpenAPI. PlateSurface has no
  // deny_unknown_fields, so a typo here would be silently dropped and replaced by
  // a default — "Theory" instead of "theory" solved cleanly at -21% deflection.
  const surfaces = listOf(modelBlock(model), "plate_surfaces");
  const explicitId = coerceNumber(args.surface_id);
  const id =
    explicitId !== undefined ? Math.round(explicitId) : nextId(surfaces);
  if (surfaces.some((s) => Number(s?.id) === id)) {
    return fail(
      `A plate surface with id ${id} already exists — ids must be unique.`,
    );
  }

  const surface: Doc = {
    id,
    name: args.name == null ? null : String(args.name),
    classification:
      args.classification == null ? null : String(args.classification),
    boundary_node_ids: boundaryIds,
    openings: [],
    material: materialId,
    thickness,
    behavior,
    theory: chosen.theory,
    plane_state: ps.value ?? "PlaneStress",
    local_x_direction: localX,
    offset,
    mesh,
  };
  if (stiffnessModifiers) surface.stiffness_modifiers = stiffnessModifiers;
  if (rebar.reinforcement) surface.reinforcement = rebar.reinforcement;
  surfaces.push(surface);
  notes.push(...freePlateNotes(model));
  notes.push(...touchNotes(model).filter((note) => !told.includes(note)));

  return {
    ok: true,
    model,
    info: {
      surface_id: id,
      theory: chosen.theory,
      theory_reason: chosen.reason,
      span_to_thickness: Number(chosen.ratio.toFixed(2)),
      mesh_method: method,
      mesh: mesh,
      boundary_node_ids: boundaryIds,
      nodes_created: pool.created,
      nodes_reused: pool.reused,
      edge_grid_nodes_created: gridNodesAdded,
      nodal_support_id: supportId,
      estimated_mesh_nodes: estimatedMeshNodes,
      estimated_total_nodes: projected,
      local_x_direction: localX,
      load_it_with: `add_load with kind:"plate_pressure" and surface_id:${id} — distributed_loads and nodal_loads do not touch plates. With enable_self_weight on, the plate's own weight (density x thickness x g) is already in the self-weight case: leave it out of this pressure. Where the thickness is a stand-in (joists smeared into a slab), set the material density so that density x thickness is the real weight.`,
      notes: notes.length ? notes : undefined,
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// add_plate_opening
// ═════════════════════════════════════════════════════════════════════════════

export const ADD_PLATE_OPENING_TOOL_DOC =
  "Cut a hole (stairwell, duct, riser) in an existing PlateSurface: creates the hole's boundary nodes and appends a PlateOpening to that surface's `openings`. The hole ring must be coplanar with, and lie strictly inside, the outer boundary; elements whose centroid falls in the hole are dropped, so the applied load drops with the removed area.\n\nHARD CONSTRAINT: openings only work with the Delaunay mesher. The structured mesher rejects them, so this tool switches the surface to mesh method \"Unstructured\" with a target_size and tells you it did. That makes the surface's edge-node positions unpredictable, which is why the tool REFUSES to convert a surface whose structured edge grid is carrying a support: those pre-created edge nodes would be stranded off the new mesh and the plate would silently fall back to hanging on its corners (measured 6x too flexible, with the load still balancing exactly). If you need both an opening and a supported edge, author the surface as unstructured from the start and support it by other means.\n\nTARGET SIZE IS A WHOLE-SURFACE SETTING, so a SMALL hole is the expensive case, not the cheap one: left to default (half the shortest hole edge) a 200 mm duct in a 6 m x 6 m slab asks for ~6100 mesh nodes and the engine aborts on that with a raw wasm trap. The default is therefore clamped to what the node budget allows — which means the hole is resolved coarsely and its stress concentration is NOT converged; model the region around the opening as its own smaller surface if you need it sharp. An explicit target_size that busts the budget is refused rather than clamped.";

export interface AddPlateOpeningArgs {
  model: unknown;
  surface_id: unknown;
  corner_points?: unknown;
  boundary_node_ids?: unknown;
  target_size?: unknown;
  opening_id?: unknown;
}

export function addPlateOpening(args: AddPlateOpeningArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const model = parsed.model;

  const surfaces = listOf(modelBlock(model), "plate_surfaces");
  const surfaceId = coerceNumber(args.surface_id);
  if (surfaceId === undefined) {
    return fail(
      "surface_id is required — openings live on a specific PlateSurface.",
    );
  }
  const surface = surfaces.find((s) => Number(s?.id) === surfaceId);
  if (!surface) {
    return fail(
      `No plate surface with id ${surfaceId}. Defined: ${surfaces.map((s) => s.id).join(", ") || "none — call add_plate_surface first"}.`,
    );
  }

  const outerIds = Array.isArray(surface.boundary_node_ids)
    ? (surface.boundary_node_ids as number[]).map((n) => Number(n))
    : [];
  const outer = ringFromNodeIds(
    model,
    outerIds,
    `plate surface ${surfaceId} boundary`,
  );
  if (!outer.ok) return fail(outer.error);
  const outerNormal = polygonNormal(outer.points);

  // ── hole ring ──
  const hasCorners = args.corner_points != null && args.corner_points !== "";
  const hasIds =
    args.boundary_node_ids != null && args.boundary_node_ids !== "";
  if (hasCorners === hasIds) {
    return fail(
      'Give exactly one of corner_points (e.g. "[[1.5,1.5,0],[2.5,1.5,0],[2.5,2.5,0],[1.5,2.5,0]]") or boundary_node_ids of existing nodes.',
    );
  }
  let hole: Vec3[];
  let holeIds: number[] | null = null;
  if (hasIds) {
    const ids = parseIdList(args.boundary_node_ids, "boundary_node_ids");
    if (!ids.ok) return fail(ids.error);
    if (new Set(ids.ids).size !== ids.ids.length) {
      return fail(
        "boundary_node_ids must be unique — the schema declares uniqueItems.",
      );
    }
    const r = ringFromNodeIds(model, ids.ids, "boundary_node_ids");
    if (!r.ok) return fail(r.error);
    hole = r.points;
    holeIds = ids.ids;
  } else {
    const pts = parsePoints(args.corner_points, "corner_points");
    if (!pts.ok) return fail(pts.error);
    hole = pts.points;
  }
  const holeNorm = normalizeRing(hole, holeIds, "the opening ring");
  if (!holeNorm.ok) return fail(holeNorm.error);
  hole = holeNorm.points;
  holeIds = holeNorm.ids;
  if (hole.length < 3) {
    return fail(
      `An opening needs at least 3 boundary points (got ${hole.length}).`,
    );
  }
  const holePlanar = checkPlanar(hole, "the opening ring");
  if (!holePlanar.ok) return fail(holePlanar.error);

  // ── coplanar with, and inside, the outer boundary ──
  // Neither is validated by the engine; a hole outside the boundary simply removes
  // nothing and a slightly out-of-plane hole yields "polygon must be planar" from
  // a completely different code path.
  const n = unit(outerNormal)!;
  const tol = Math.max(1e-9, extentOf(outer.points) * 1e-6);
  for (const [i, p] of hole.entries()) {
    const off = Math.abs(dot(sub(p, outer.points[0]!), n));
    if (off > tol) {
      return fail(
        `Opening point ${i} lies ${off.toExponential(3)} out of plate surface ${surfaceId}'s plane (tolerance ${tol.toExponential(3)}). The opening ring must be coplanar with the surface.`,
      );
    }
  }
  const to2D = planeFrame(outer.points, outerNormal);
  const outer2D = outer.points.map(to2D);
  for (const [i, p] of hole.entries()) {
    if (!pointInPolygon2D(to2D(p), outer2D)) {
      return fail(
        `Opening point ${i} ([${p.join(", ")}]) lies outside plate surface ${surfaceId}'s boundary. A hole that is not strictly inside removes no elements and is a silent no-op.`,
      );
    }
  }

  // ── refuse to strand a structured edge support ──
  // add_plate_surface's edge_support pre-creates a node at every structured grid
  // position on the four edges. Switching the surface to Delaunay moves the mesh
  // vertices somewhere else, so those nodes stop being part of the plate: the
  // plate silently falls back to corner support (6x too flexible) and the stranded
  // nodes become supported islands. That is not something to warn about.
  const strayEdgeSupported: number[] = [];
  for (const node of nodesOf(model)) {
    const id = Number(node.id);
    if (outerIds.includes(id)) continue;
    if (node.nodal_support == null) continue;
    const p = nodeXYZ(node);
    for (let i = 0; i < outer.points.length; i++) {
      const a = outer.points[i]!;
      const b = outer.points[(i + 1) % outer.points.length]!;
      if (distanceToSegment(p, a, b) <= tol) {
        strayEdgeSupported.push(id);
        break;
      }
    }
  }
  const currentMethod = String(
    (surface.mesh as Doc | undefined)?.method ?? "Auto",
  );
  if (strayEdgeSupported.length && currentMethod === "Structured") {
    return fail(
      `Plate surface ${surfaceId} is structured-meshed AND carries ${strayEdgeSupported.length} supported edge node(s) (${strayEdgeSupported.slice(0, 8).join(", ")}${strayEdgeSupported.length > 8 ? ", …" : ""}) pre-created on its mesh grid. Openings force the Delaunay mesher, which places its boundary vertices somewhere else entirely, so those supports would stop touching the plate: it would hang on its ${outerIds.length} corner nodes alone — 6x too flexible, with the reaction total still exactly pressure x area, so nothing would look wrong. Re-author this surface with mesh_method "unstructured" (and support it through nodes that are part of the Delaunay boundary), or drop the opening.`,
    );
  }

  // ── create the ring nodes ──
  const pool = nodePool(model);
  if (!holeIds) holeIds = hole.map((p) => pool.get(p, null).id);

  // ── force Delaunay meshing ──
  // The target size is set from the HOLE but applied to the WHOLE SURFACE, so a
  // small penetration in a large slab is the dangerous case, not the harmless
  // one: a 200 mm duct in a 6 m x 6 m slab defaults to target_size 0.1, i.e.
  // ~6100 mesh nodes, and the engine dies on that with a raw wasm trap rather
  // than an error (measured: target_size 0.10 on a 4 m x 4 m slab already does
  // it). So the default is CLAMPED to what the node budget allows and said out
  // loud, while an explicit oversized request is refused.
  const requestedTarget = coerceNumber(args.target_size);
  const defaultTarget = minEdgeLength(hole) / 2;
  let target = requestedTarget !== undefined ? requestedTarget : defaultTarget;
  if (!(target > 0)) {
    return fail(`target_size must be > 0 (got ${String(args.target_size)}).`);
  }
  const surfaceArea = polygonArea(outer.points);
  const nodeBudget = MAX_TOTAL_NODES - nodesOf(model).length;
  const minSafeTarget = safeDelaunayTarget(
    surfaceArea,
    nodeBudget - outerIds.length,
  );
  let targetClamped = false;
  if (target < minSafeTarget) {
    if (requestedTarget !== undefined) {
      return fail(
        `target_size ${requestedTarget} would mesh plate surface ${surfaceId} (${surfaceArea.toFixed(3)} area units) into about ${delaunayNodeEstimate(surfaceArea, requestedTarget, outerIds.length)} nodes, taking the model past ${MAX_TOTAL_NODES} nodes; further on the engine runs out of memory and aborts with a raw "unreachable" wasm trap, not an error. Use target_size >= ${minSafeTarget.toFixed(3)}, or model the perforated region as its own smaller surface.`,
      );
    }
    // Round UP, never to nearest: a target rounded a hair below the safe one puts
    // the estimate back over the budget the clamp exists to respect.
    target = Math.ceil(minSafeTarget * 1e6) / 1e6;
    targetClamped = true;
  }
  const mesh: Doc = { ...((surface.mesh as Doc | undefined) ?? {}) };
  delete mesh.divisions; // meaningless outside Structured, and rejected alongside it
  mesh.method = "Unstructured";
  mesh.target_size = target;
  mesh.element_shape = mesh.element_shape ?? "Auto";
  surface.mesh = mesh;

  const openings = listOf(surface, "openings");
  const explicitId = coerceNumber(args.opening_id);
  const openingId =
    explicitId !== undefined ? Math.round(explicitId) : nextId(openings);
  if (openings.some((o) => Number(o?.id) === openingId)) {
    return fail(
      `Plate surface ${surfaceId} already has an opening with id ${openingId}.`,
    );
  }
  openings.push({ id: openingId, boundary_node_ids: holeIds });

  const notes: string[] = [];
  if (currentMethod !== "Unstructured") {
    notes.push(
      `Mesh method switched from "${currentMethod}" to "Unstructured" (target_size ${target}). The structured mesher rejects openings outright with "PlateSurface ${surfaceId} Structured meshing does not support openings." Node positions on this surface are now unpredictable, so nothing can be connected or supported at a specific edge point.`,
    );
  }
  if (holeNorm.closingPointDropped) {
    notes.push(
      "The opening ring was CLOSED (last point repeats the first); the repeat was dropped. Left in, the two points collapse onto one node and the opening's boundary_node_ids come back with a duplicate id, which the schema forbids and the solver accepts silently.",
    );
  }
  if (targetClamped) {
    notes.push(
      `target_size was CLAMPED to ${target} — half the shortest hole edge would have been ${defaultTarget}, which applied to the whole ${surfaceArea.toFixed(3)}-unit surface is roughly ${delaunayNodeEstimate(surfaceArea, defaultTarget, outerIds.length)} mesh nodes, past the ${MAX_TOTAL_NODES}-node ceiling (further on, the engine runs out of memory and aborts with a raw "unreachable" wasm trap). The hole is therefore resolved COARSELY: its stress concentration is not converged. If you need it sharp, model the region around the opening as its own smaller surface.`,
    );
  } else if (requestedTarget === undefined) {
    notes.push(
      `target_size defaulted to ${target} (half the shortest hole edge). Without interior refinement the Delaunay mesher resolves the hole with a handful of huge triangles.`,
    );
  }
  notes.push(...freePlateNotes(model));
  notes.push(
    `Load drops with the removed area: elements whose centroid falls in the hole are discarded, so a pressure that produced q x A_gross now produces q x (A_gross - A_hole).`,
  );

  return {
    ok: true,
    model,
    info: {
      surface_id: surfaceId,
      opening_id: openingId,
      opening_boundary_node_ids: holeIds,
      nodes_created: pool.created,
      nodes_reused: pool.reused,
      mesh_method_before: currentMethod,
      mesh_method_after: "Unstructured",
      target_size: target,
      target_size_clamped: targetClamped,
      estimated_mesh_nodes: delaunayNodeEstimate(
        surfaceArea,
        target,
        outerIds.length,
      ),
      opening_area: Number(polygonArea(hole).toFixed(9)),
      surface_area_gross: Number(polygonArea(outer.points).toFixed(9)),
      notes,
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// add_plate_grid_elements
// ═════════════════════════════════════════════════════════════════════════════

export const ADD_PLATE_GRID_ELEMENTS_TOOL_DOC =
  'Author plate elements EXPLICITLY (model.plate_elements) as a regular quad grid over four corners, instead of letting the solver mesh a PlateSurface. Creates the nodes, optionally supports the perimeter, and writes one 4-node PlateElement per cell. It gives the same results as the equivalent structured surface mesh.\n\nUSE IT when you need stable, known plate element ids: mesh-generated ids start at max(explicit id)+1 and are known only after a solve (results.plate_mesh), so an element-targeted pressure on a generated id is a silent no-op. Unity checks read these and a meshed PlateSurface alike.\n\nCOST: verbosity. An N x N grid emits (N+1)^2 nodes and N^2 elements inline, so keep total model nodes under 20,000 (much larger models run the engine out of memory). Load the grid with ONE add_load kind:"surface" whose polygon covers it, rather than N^2 individual pressures. Same theory guidance as add_plate_surface: PlateTheory "Auto" resolves to Mindlin, stiff on coarse meshes (-21% at 8x8, span/thickness 80), so prefer "kirchhoff" at >= 20, not for concrete.';

export interface AddPlateGridElementsArgs {
  model: unknown;
  corner_points: unknown;
  divisions_u: unknown;
  divisions_v: unknown;
  thickness: unknown;
  material_id?: unknown;
  theory?: unknown;
  behavior?: unknown;
  plane_state?: unknown;
  local_x_direction?: unknown;
  edge_support?: unknown;
  first_element_id?: unknown;
  reinforcement?: unknown;
}

export function addPlateGridElements(
  args: AddPlateGridElementsArgs,
): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const model = parsed.model;
  modelBlock(model);
  const told = touchNotes(model);

  const pts = parsePoints(args.corner_points, "corner_points");
  if (!pts.ok) return fail(pts.error);
  // A closed ring ([p0,p1,p2,p3,p0]) is the commonest hand-written polygon shape;
  // here it would just look like "5 points" and be rejected as unusable.
  const ringNorm = normalizeRing(pts.points, null, "corner_points");
  if (!ringNorm.ok) return fail(ringNorm.error);
  const ring = ringNorm.points;
  if (ring.length !== 4) {
    return fail(
      `corner_points must be exactly 4 planar points in ring order (got ${ring.length}). Ring order sets the element normal and therefore the sign of mx/my/mxy.`,
    );
  }
  const planar = checkPlanar(ring, "corner_points");
  if (!planar.ok) return fail(planar.error);

  const u = Math.round(coerceNumber(args.divisions_u) ?? 0);
  const v = Math.round(coerceNumber(args.divisions_v) ?? 0);
  if (!(u >= 1) || !(v >= 1)) {
    return fail(
      `divisions_u and divisions_v are required and must be >= 1 (got ${u}, ${v}).`,
    );
  }

  const thickness = coerceNumber(args.thickness);
  if (thickness === undefined || !(thickness > 0)) {
    return fail(
      'thickness is required and must be > 0. thickness 0 is not validated and surfaces later as "Stiffness matrix is singular or near-singular".',
    );
  }

  const materials = materialsOf(model);
  const materialId = coerceNumber(args.material_id) ?? materials[0] ?? 1;
  if (materials.length && !materials.includes(materialId)) {
    return fail(
      `material_id ${materialId} is not in model.materials (defined: ${materials.join(", ")}). The solver fails with "Plate N references unknown material X".`,
    );
  }
  const odd = plateProblems(thickness, materialId, model);
  if (odd.error) return fail(odd.error);
  const rebar = plateReinforcementBlock(args.reinforcement, thickness, model);
  if (!rebar.ok) return fail(rebar.error);

  const nodeCount = (u + 1) * (v + 1);
  const existingNodes = nodesOf(model).length;
  if (existingNodes + nodeCount > MAX_TOTAL_NODES) {
    return fail(
      `A ${u}x${v} grid adds ${nodeCount} nodes, taking the model to about ${existingNodes + nodeCount}. Much larger models run the engine out of wasm32's 4 GB, and it then aborts with a raw "unreachable" wasm trap. Keep it under ${MAX_TOTAL_NODES}.`,
    );
  }

  const th = pickEnum(args.theory, THEORY, "theory");
  if (!th.ok) return fail(th.error);
  const chosen = resolveTheory(
    th.value,
    characteristicSpan(ring, planar.normal),
    thickness,
    isConcrete(model, materialId),
  );

  const bh = pickEnum(args.behavior, BEHAVIOR, "behavior");
  if (!bh.ok) return fail(bh.error);
  const ps = pickEnum(args.plane_state, PLANE_STATE, "plane_state");
  if (!ps.ok) return fail(ps.error);
  const es = pickEnum(args.edge_support, EDGE_SUPPORT, "edge_support");
  if (!es.ok) return fail(es.error);
  const edgeSupport = es.value ?? "none";

  const lx = parseVector3(args.local_x_direction, "local_x_direction");
  if (!lx.ok) return fail(lx.error);
  const localX =
    lx.value ?? unit(sub(ring[1]!, ring[0]!)) ?? ([1, 0, 0] as Vec3);

  // ── support ──
  const supports = listOf(modelBlock(model), "nodal_supports");
  let supportId: number | null = null;
  if (edgeSupport !== "none") {
    supportId = nextId(supports);
    supports.push(plateEdgeSupport(supportId, edgeSupport));
  }

  // ── nodes: full (u+1) x (v+1) lattice ──
  const pool = nodePool(model);
  const grid: number[][] = [];
  for (let i = 0; i <= u; i++) {
    const col: number[] = [];
    for (let j = 0; j <= v; j++) {
      const onEdge = i === 0 || i === u || j === 0 || j === v;
      col.push(
        pool.get(blend4(ring, i / u, j / v), onEdge ? supportId : null).id,
      );
    }
    grid.push(col);
  }

  // ── elements ──
  // Node order runs round the cell (i,j) -> (i+1,j) -> (i+1,j+1) -> (i,j+1) so
  // every element's normal follows the corner_points ring order. A mixed winding
  // would flip the sign of mx/my/mxy on half the grid, with identical
  // displacements and reactions — invisible unless you read raw moment signs.
  const elements = listOf(modelBlock(model), "plate_elements");
  const explicitFirst = coerceNumber(args.first_element_id);
  const firstId =
    explicitFirst !== undefined ? Math.round(explicitFirst) : nextId(elements);
  const existingElementIds = new Set(elements.map((e) => Number(e?.id)));

  let id = firstId;
  for (let i = 0; i < u; i++) {
    for (let j = 0; j < v; j++) {
      if (existingElementIds.has(id)) {
        return fail(
          `plate element id ${id} already exists — pick a first_element_id above ${Math.max(...existingElementIds)}.`,
        );
      }
      elements.push({
        id,
        node_ids: [
          grid[i]![j]!,
          grid[i + 1]![j]!,
          grid[i + 1]![j + 1]!,
          grid[i]![j + 1]!,
        ],
        material: materialId,
        thickness,
        behavior: bh.value ?? "Shell",
        theory: chosen.theory,
        plane_state: ps.value ?? "PlaneStress",
        local_x_direction: localX,
        offset: 0,
        ...(rebar.reinforcement ? { reinforcement: rebar.reinforcement } : {}),
      });
      id++;
    }
  }

  const gridNotes = [
    ...odd.notes,
    ...freePlateNotes(model),
    ...touchNotes(model).filter((note) => !told.includes(note)),
  ];
  return {
    ok: true,
    model,
    info: {
      element_ids: { first: firstId, last: id - 1, count: u * v },
      theory: chosen.theory,
      theory_reason: chosen.reason,
      span_to_thickness: Number(chosen.ratio.toFixed(2)),
      nodes_created: pool.created,
      nodes_reused: pool.reused,
      nodal_support_id: supportId,
      local_x_direction: localX,
      corner_node_ids: [grid[0]![0]!, grid[u]![0]!, grid[u]![v]!, grid[0]![v]!],
      load_it_with:
        'one add_load kind:"surface" whose polygon covers the grid (every plate element whose centroid is coplanar with and inside the polygon is loaded — verified bit-identical to per-element pressures), or add_load kind:"plate_pressure" with plate_element_id for a single cell.',
      note: "These elements live in model.plate_elements, so unlike those of a meshed PlateSurface their ids are known before the solve.",
      ...(gridNotes.length ? { notes: gridNotes } : {}),
    },
  };
}

// ═════════════════════════════════════════════════════════════════════════════
// summarize_plate_results
// ═════════════════════════════════════════════════════════════════════════════

export const SUMMARIZE_PLATE_RESULTS_TOOL_DOC =
  'Reduce a solved FERS document to the plate numbers an engineer actually reads, and derive extreme-fibre stresses. READ-ONLY: it returns a summary, not a model.\n\nPlate results cannot be read back through the model: the mesh is made during the solve (results.plate_mesh has it), so model.plate_elements stays [] and the mesh node ids in displacement_nodes are not in model.nodes. This reads results.<case|combination>.plate_results, keyed by element id, carrying centroid {X,Y,Z}, centroid_displacement_global/local and the stress resultants.\n\nUNITS AND CONVENTION: nx, ny, nxy, qx, qy are membrane forces and transverse shears per unit width, in force/length (N/m); mx, my, mxy are moments per unit width, in force (N.m/m, numerically N). mx is the moment PRODUCING sigma_x (conjugate to curvature about local y), not "the moment about x" — on a rectangular slab spanning the short way with local_x along the long side, the large resultant is my. The sign of mx/my/mxy follows the element normal, which follows the boundary/connectivity ordering, so reversing it flips all three; von Mises and |principal| are immune. qx and qy are identically ZERO for Kirchhoff/DKT plates by construction, so non-zero transverse shear is itself proof the Mindlin element was used. results.<case>.summary.total_plate_forces is a COUNT of plate results, not a force.\n\nGive `thickness` and the tool derives the extreme-fibre stresses exactly as the engine\'s own plate unity check does: sigma_x = nx/t +/- 6mx/t^2, sigma_y = ny/t +/- 6my/t^2, tau_xy = nxy/t +/- 6mxy/t^2, evaluated at both fibres with the governing (larger von Mises) one reported, then vonMises = sqrt(sx^2 - sx.sy + sy^2 + 3txy^2) and the in-plane principals. Add `yield_stress` for a utilisation.';

export interface SummarizePlateResultsArgs {
  results: unknown;
  thickness?: unknown;
  case_or_combination?: unknown;
  top_n?: unknown;
  quantities?: unknown;
  yield_stress?: unknown;
}

const RESULTANT_KEYS = [
  "nx",
  "ny",
  "nxy",
  "mx",
  "my",
  "mxy",
  "qx",
  "qy",
] as const;
type ResultantKey = (typeof RESULTANT_KEYS)[number];

const STRESS_KEYS = [
  "von_mises",
  "sigma_x",
  "sigma_y",
  "tau_xy",
  "principal_max",
  "principal_min",
] as const;
type StressKey = (typeof STRESS_KEYS)[number];

type Quantity = "deflection" | ResultantKey | StressKey;

interface FibreStress {
  sigma_x: number;
  sigma_y: number;
  tau_xy: number;
  von_mises: number;
  principal_max: number;
  principal_min: number;
  fibre: "top" | "bottom";
}

/**
 * Extreme-fibre stress from the plate resultants, matching
 * `functions/unity_checks.rs::plate_stress_si`: each component is N/t ± 6M/t²,
 * evaluated at BOTH fibres, and the fibre with the larger von Mises governs.
 * With no membrane force the two fibres are mirror images, so `>=` keeps the
 * top (+6M/t²) fibre — which is what the engine reports.
 */
function fibreStresses(
  r: Record<ResultantKey, number>,
  t: number,
  toStressUnit: number,
): FibreStress {
  const at = (sign: 1 | -1, fibre: "top" | "bottom"): FibreStress => {
    const stress = (n: number, m: number) =>
      toStressUnit * (n / t + (sign * 6 * m) / (t * t));
    const sx = stress(r.nx, r.mx);
    const sy = stress(r.ny, r.my);
    const txy = stress(r.nxy, r.mxy);
    const mid = (sx + sy) / 2;
    const rad = Math.hypot((sx - sy) / 2, txy);
    return {
      sigma_x: sx,
      sigma_y: sy,
      tau_xy: txy,
      von_mises: Math.sqrt(sx * sx - sx * sy + sy * sy + 3 * txy * txy),
      principal_max: mid + rad,
      principal_min: mid - rad,
      fibre,
    };
  };
  const top = at(1, "top");
  const bottom = at(-1, "bottom");
  return top.von_mises >= bottom.von_mises ? top : bottom;
}

/** Both the array and the id-keyed-object forms the engine has used. */
function plateResultList(raw: unknown): Doc[] {
  if (Array.isArray(raw)) return raw as Doc[];
  if (raw && typeof raw === "object") return Object.values(raw as Doc);
  return [];
}

function round(v: number, digits = 6): number {
  if (!Number.isFinite(v)) return v;
  const f = Math.pow(10, digits);
  return Math.round(v * f) / f;
}

export function summarizePlateResults(
  args: SummarizePlateResultsArgs,
): MutationResult {
  const parsed = parseModel(args.results);
  if (!parsed.ok) {
    return fail(
      `results must be the solved JSON document returned by solve_model (or its \`results\` block). ${parsed.error}`,
    );
  }
  const doc = parsed.model;
  const results: Doc =
    doc.results && typeof doc.results === "object" ? (doc.results as Doc) : doc;

  const buckets: Array<{
    kind: "loadcase" | "loadcombination";
    name: string;
    data: Doc;
  }> = [];
  for (const [key, kind] of [
    ["loadcases", "loadcase"],
    ["loadcombinations", "loadcombination"],
  ] as const) {
    const group = results[key];
    if (!group || typeof group !== "object") continue;
    for (const [name, data] of Object.entries(group as Doc)) {
      if (data && typeof data === "object")
        buckets.push({ kind, name, data: data as Doc });
    }
  }
  if (!buckets.length) {
    return fail(
      "No results found. Pass the document solve_model returned — plate output lives under results.loadcases[<name>].plate_results and results.loadcombinations[<name>].plate_results, keyed by NAME, not id.",
    );
  }

  const selected =
    args.case_or_combination == null ? null : String(args.case_or_combination);
  const chosen = selected
    ? buckets.filter((b) => b.name === selected)
    : buckets;
  if (!chosen.length) {
    return fail(
      `No load case or load combination named "${selected}". Available: ${buckets.map((b) => `"${b.name}" (${b.kind})`).join(", ")}. Results are keyed by name, not id.`,
    );
  }

  const thickness = coerceNumber(args.thickness);
  if (thickness !== undefined && !(thickness > 0)) {
    return fail(`thickness must be > 0 (got ${thickness}).`);
  }
  const own = [doc.model?.plate_surfaces, doc.model?.plate_elements]
    .flatMap((plates) => (Array.isArray(plates) ? (plates as Doc[]) : []))
    .map((p) => Number(p?.thickness))
    .filter((t) => t > 0);
  const others = [
    ...new Set(
      own.filter(
        (t) => thickness !== undefined && Math.abs(thickness / t - 1) > 0.01,
      ),
    ),
  ];
  const yieldStress = coerceNumber(args.yield_stress);
  const topN = Math.min(
    Math.max(Math.round(coerceNumber(args.top_n) ?? 5), 1),
    25,
  );

  const requested = parseJsonArg(args.quantities, "quantities");
  if (!requested.ok) return fail(requested.error);
  const allQuantities: Quantity[] = [
    "deflection",
    ...RESULTANT_KEYS,
    ...STRESS_KEYS,
  ];
  let quantities: Quantity[];
  if (Array.isArray(requested.value)) {
    const asked = requested.value.map((q) => String(q).trim().toLowerCase());
    const bad = asked.filter((q) => !(allQuantities as string[]).includes(q));
    if (bad.length) {
      return fail(
        `quantities: unknown value(s) ${bad.join(", ")}. Valid: ${allQuantities.join(", ")}.`,
      );
    }
    quantities = asked as Quantity[];
  } else {
    // Default: deflection + the six membrane/bending resultants, plus von Mises
    // once a thickness makes stresses derivable. qx/qy are omitted because they
    // are identically zero on a Kirchhoff plate.
    quantities = ["deflection", "mx", "my", "mxy", "nx", "ny", "nxy"];
    if (thickness !== undefined) quantities.push("von_mises");
  }
  const stressAsked = quantities.some((q) =>
    (STRESS_KEYS as readonly string[]).includes(q),
  );
  if (stressAsked && thickness === undefined) {
    return fail(
      "Stress quantities need `thickness` — the result document does not carry it (nothing in results ties an element back to its plate). Pass the plate thickness in model length units, or ask only for resultants.",
    );
  }

  // The resultants are in the model's force and length; a stress goes out in the
  // pressure unit, as the yield stress of the model's materials is.
  const { force, length } = forceAndLength(doc);
  const pressure: string = doc.settings?.unit_settings?.pressureUnit ?? "Pa";
  const inPa = pressure === "Pa";
  const toStressUnit =
    getForceScaleFactor(force) /
    metresPerModelLength(doc) ** 2 /
    getPressureScaleFactor(pressure);
  const sixDigits = (v: number) => Number(v.toPrecision(6));
  const stresses = (values: Record<string, number>): Doc =>
    Object.fromEntries(
      Object.entries(values).map(([key, v]) =>
        inPa ? [`${key}_Pa`, round(v, 1)] : [key, sixDigits(v)],
      ),
    );

  const cases: Doc[] = [];
  for (const bucket of chosen) {
    const plates = plateResultList(bucket.data.plate_results);
    if (!plates.length) continue;

    // Every entry is scored once, then each quantity picks its own top-N view.
    const scored = plates.map((p) => {
      const raw = (p.resultants ?? {}) as Doc;
      const res = Object.fromEntries(
        RESULTANT_KEYS.map((k) => [k, Number(raw[k]) || 0]),
      ) as Record<ResultantKey, number>;
      const d = (p.centroid_displacement_global ?? {}) as Doc;
      const disp: Vec3 = [
        Number(d.dx) || 0,
        Number(d.dy) || 0,
        Number(d.dz) || 0,
      ];
      const stress =
        thickness !== undefined
          ? fibreStresses(res, thickness, toStressUnit)
          : undefined;
      return {
        plate_id: p.plate_id,
        centroid: p.centroid,
        centroid_displacement_global: p.centroid_displacement_global,
        resultants: res,
        deflection: len(disp),
        stress,
      };
    });

    const valueOf = (e: (typeof scored)[number], q: Quantity): number => {
      if (q === "deflection") return e.deflection;
      if ((RESULTANT_KEYS as readonly string[]).includes(q)) {
        return e.resultants[q as ResultantKey];
      }
      return e.stress ? e.stress[q as StressKey] : 0;
    };

    const governing: Doc = {};
    for (const q of quantities) {
      const ranked = [...scored]
        .sort((a, b) => Math.abs(valueOf(b, q)) - Math.abs(valueOf(a, q)))
        .slice(0, topN)
        .map((e) => {
          const entry: Doc = {
            plate_id: e.plate_id,
            centroid: e.centroid,
            value:
              !inPa && (STRESS_KEYS as readonly string[]).includes(q)
                ? sixDigits(valueOf(e, q))
                : round(valueOf(e, q), 6),
            resultants: Object.fromEntries(
              RESULTANT_KEYS.map((k) => [k, round(e.resultants[k])]),
            ),
            centroid_displacement_global: e.centroid_displacement_global,
          };
          if (e.stress) {
            const { fibre, ...components } = e.stress;
            Object.assign(entry, { fibre }, stresses(components));
          }
          return entry;
        });
      governing[q] = ranked;
    }

    // Node displacements cover the whole model, including the mesh nodes that do
    // not exist in model.nodes — that is the only place the true peak deflection
    // of a plate shows up (a centroid value is an element average and reads low).
    const nodeDisp = (bucket.data.displacement_nodes ?? {}) as Doc;
    let maxNodeDz = 0;
    let maxNodeTranslation = 0;
    for (const n of Object.values(nodeDisp)) {
      const rec = n as Doc;
      const dz = Number(rec?.dz) || 0;
      if (Math.abs(dz) > Math.abs(maxNodeDz)) maxNodeDz = dz;
      const mag = Math.hypot(
        Number(rec?.dx) || 0,
        Number(rec?.dy) || 0,
        Number(rec?.dz) || 0,
      );
      if (mag > maxNodeTranslation) maxNodeTranslation = mag;
    }

    const maxVonMises = scored.reduce(
      (m, e) => Math.max(m, e.stress?.von_mises ?? 0),
      0,
    );
    const shearPresent = scored.some(
      (e) => e.resultants.qx !== 0 || e.resultants.qy !== 0,
    );

    cases.push({
      case: bucket.name,
      result_type: bucket.kind,
      element_count: scored.length,
      max_abs_node_dz: maxNodeDz,
      max_abs_node_translation: maxNodeTranslation,
      max_abs_plate_centroid_translation: scored.reduce(
        (m, e) => Math.max(m, e.deflection),
        0,
      ),
      ...(thickness !== undefined
        ? stresses({ max_von_mises: maxVonMises })
        : {}),
      ...(thickness !== undefined &&
      yieldStress !== undefined &&
      yieldStress > 0
        ? {
            von_mises_utilization: round(maxVonMises / yieldStress, 6),
            [inPa ? "yield_stress_Pa" : "yield_stress"]: yieldStress,
          }
        : {}),
      transverse_shear_present: shearPresent,
      element_formulation_hint: shearPresent
        ? "qx/qy are non-zero, so these elements are Mindlin (thick-plate). On a thin plate check the mesh is fine enough: Mindlin is stiff on a coarse one."
        : "qx/qy are identically zero, which is how a Kirchhoff/DKT plate always reports; it is not a sign that the shear is small.",
      governing,
    });
  }

  if (!cases.length) {
    return fail(
      `No plate_results in ${selected ? `"${selected}"` : "any load case or combination"}. Either the model has no plates, or the pressure never reached them: plates are loaded by plate_pressures, surface_loads, temperature_loads and enable_self_weight (distributed_loads do not touch plates). Cases present: ${buckets.map((b) => b.name).join(", ")}.`,
    );
  }

  return {
    ok: true,
    // Read-only tool: there is no mutated model to hand on. Keep using the model
    // you solved; everything this tool produced is in the fields above.
    model: {},
    info: {
      read_only: true,
      thickness: thickness ?? null,
      ...(others.length
        ? {
            thickness_note: `This model has plates ${others.slice(0, 5).join(", ")}${others.length > 5 ? ", …" : ""} ${length} thick: their stresses here are those of a plate of ${thickness}, not their own.`,
          }
        : {}),
      ...(inPa ? {} : { stress_unit: pressure }),
      ...(doc.settings
        ? {}
        : {
            units_note:
              "`results` came without the document's `settings`, so N, m and Pa are assumed. For a model in other units, give the whole solved document.",
          }),
      top_n: topN,
      quantities,
      cases,
      note: `mx, my, mxy are moments per unit width in [force] (${force}.${length}/${length}); nx, ny, nxy, qx, qy are per unit width in [force/length] (${force}/${length}). mx is the moment producing sigma_x, not the moment about x. Resultant SIGNS follow the element normal, which follows boundary ordering — von Mises and |principal| are immune. qx = qy = 0 for Kirchhoff plates by construction. \`model\` is empty because this tool reads results and mutates nothing.`,
    },
  };
}
