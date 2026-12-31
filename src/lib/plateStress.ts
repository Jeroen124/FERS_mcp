import {
  axesAgree,
  turnedForces,
  turnedPlateResult,
  type PlateAxes,
  type PlateFrames,
} from "~/lib/plateAxes";
import type { PlateLayerKey } from "~/lib/plateReinforcement";
import type {
  PlateElement,
  PlateResult,
  PlateResultants,
  Results,
} from "~/types";

/** A stress at one depth of a plate. */
export type PlateStress =
  | "sx"
  | "sy"
  | "txy"
  | "von_mises"
  | "sigma_1"
  | "sigma_2";

/** Each face in the colour of its own stress. */
export type PlateBothFacesContour = `${PlateStress}_faces`;

/**
 * What a plate contour can show. Von Mises and the principal stresses read the
 * same in any axes. The others are components: they are read in the axes of
 * `plateFrames`, never straight from the result (see plateAxes.ts).
 */
export type PlateContour =
  | "von_mises"
  | "sigma_1"
  | "sigma_2"
  | "sx_top"
  | "sy_top"
  | "txy_top"
  | "sx_bottom"
  | "sy_bottom"
  | "txy_bottom"
  | PlateBothFacesContour
  | "nx"
  | "ny"
  | "nxy"
  | "mx"
  | "my"
  | "mxy";

/**
 * What a unity check gives per plate element: its utilization, and for the
 * concrete check the steel each layer needs. Not of one result set: a check
 * reads all its combinations.
 */
export type PlateCheckContour =
  | "utilization"
  | "as_z_negative_x"
  | "as_z_negative_y"
  | "as_z_positive_x"
  | "as_z_positive_y";

export const PLATE_CHECK_CONTOURS: readonly PlateCheckContour[] = [
  "utilization",
  "as_z_negative_x",
  "as_z_negative_y",
  "as_z_positive_x",
  "as_z_positive_y",
];

export const PLATE_CHECK_LAYER: Record<
  Exclude<PlateCheckContour, "utilization">,
  PlateLayerKey
> = {
  as_z_negative_x: "z_negative_x",
  as_z_negative_y: "z_negative_y",
  as_z_positive_x: "z_positive_x",
  as_z_positive_y: "z_positive_y",
};

export const isPlateCheckContour = (
  c: PlateColouring | null | undefined,
): c is PlateCheckContour =>
  c != null && (PLATE_CHECK_CONTOURS as readonly string[]).includes(c);

/** An element value the plates can be painted with. */
export type PlateElementContour = PlateContour | PlateCheckContour;

/**
 * What the plates are coloured by: |u| at their nodes, on the scale and key
 * the members' |u| uses, or one of the element values above.
 */
export type PlateColouring = "displacement" | PlateElementContour;

export const PLATE_STRESS_CONTOURS: readonly PlateContour[] = [
  "von_mises",
  "sigma_1",
  "sigma_2",
];

export const PLATE_FACE_CONTOURS = {
  top: ["sx_top", "sy_top", "txy_top"],
  bottom: ["sx_bottom", "sy_bottom", "txy_bottom"],
} as const satisfies Record<string, readonly PlateContour[]>;

export type PlateFace = keyof typeof PLATE_FACE_CONTOURS;
export type PlateFaceContour = (typeof PLATE_FACE_CONTOURS)[PlateFace][number];

export const PLATE_RESULTANT_CONTOURS = [
  "nx",
  "ny",
  "nxy",
  "mx",
  "my",
  "mxy",
] as const satisfies readonly PlateContour[];

export const PLATE_BOTH_FACES_CONTOURS: readonly PlateBothFacesContour[] = [
  "sx_faces",
  "sy_faces",
  "txy_faces",
  "von_mises_faces",
  "sigma_1_faces",
  "sigma_2_faces",
];

export const isBothFacesContour = (
  c: PlateColouring,
): c is PlateBothFacesContour => c.endsWith("_faces");

/** The face a contour is of, for one that is of a single face. */
export const plateContourFace = (c: PlateElementContour): PlateFace | null =>
  c.endsWith("_top") ? "top" : c.endsWith("_bottom") ? "bottom" : null;

const isResultant = (c: string): c is (typeof FORCES)[number] =>
  (PLATE_RESULTANT_CONTOURS as readonly string[]).includes(c);

const isStressComponent = (s: PlateStress): boolean =>
  s === "sx" || s === "sy" || s === "txy";

/** The stress a contour is of, whichever face; null for one of no stress. */
export const plateContourStress = (
  c: PlateElementContour,
): PlateStress | null =>
  isResultant(c) || isPlateCheckContour(c)
    ? null
    : (c.replace(/_(top|bottom|faces)$/, "") as PlateStress);

/** Whether a contour is of a component, which has a direction. */
export const isPlateComponent = (c: PlateElementContour): c is PlateContour => {
  const stress = plateContourStress(c);
  return stress ? isStressComponent(stress) : isResultant(c);
};

export type PlateContourQuantity =
  | "pressure"
  | "distForce"
  | "momentPerLength"
  | "areaPerLength"
  | "ratio";

export function plateContourQuantity(
  c: PlateElementContour,
): PlateContourQuantity {
  if (c === "utilization") return "ratio";
  if (isPlateCheckContour(c)) return "areaPerLength";
  if (plateContourStress(c)) return "pressure";
  return c.startsWith("n") ? "distForce" : "momentPerLength";
}

/**
 * Von Mises, a utilization and a steel area are never negative; everything
 * else has a sign worth colouring.
 */
export const plateContourSigned = (c: PlateElementContour): boolean =>
  plateContourStress(c) !== "von_mises" && !isPlateCheckContour(c);

const FORCES = ["nx", "ny", "nxy", "mx", "my", "mxy"] as const;

/** The forces per width at one point of a plate: its middle or a corner. */
export type PlateForces = Pick<PlateResultants, (typeof FORCES)[number]>;

/** The forces at an element's corners, by node. None before engine 0.2.185. */
export const cornerForces = (pr: PlateResult): [number, PlateForces][] =>
  Object.entries(pr.nodal_resultants ?? {}).map(([id, r]) => [Number(id), r]);

const larger = (a: number, b: number): number =>
  Math.abs(b) > Math.abs(a) ? b : a;

/**
 * Per component the signed value of largest magnitude, of an element's middle
 * and its corners. The components need not come from one point.
 */
export function largestForces(pr: PlateResult): PlateForces {
  const out: PlateForces = { ...pr.resultants };
  for (const [, r] of cornerForces(pr))
    for (const k of FORCES) out[k] = larger(out[k], r[k]);
  return out;
}

/** An element's results in several result sets, per component the largest. */
export function envelopePlateResult(prs: readonly PlateResult[]): PlateResult {
  const resultants = { ...prs[0]!.resultants };
  const corners: Record<string, PlateForces> = {};
  for (const pr of prs) {
    for (const k of [...FORCES, "qx", "qy"] as const)
      resultants[k] = larger(resultants[k], pr.resultants[k]);
    for (const [id, r] of cornerForces(pr)) {
      const most = (corners[id] ??= { ...r });
      for (const k of FORCES) most[k] = larger(most[k], r[k]);
    }
  }
  return { ...prs[0]!, resultants, nodal_resultants: corners };
}

interface Plane {
  sx: number;
  sy: number;
  txy: number;
}

/** Where in the thickness: a face, or halfway between them. */
export type PlateLevel = PlateFace | "middle";

/**
 * A positive moment is one that sags a plate whose normal points up: tension at
 * the bottom, the −z side, so the top is N/t − 6M/t².
 */
const BENDING: Record<PlateLevel, number> = { top: -6, middle: 0, bottom: 6 };

function stressesAt(r: PlateForces, t: number, level: PlateLevel): Plane {
  const of = (n: number, m: number) => n / t + (BENDING[level] * m) / (t * t);
  return {
    sx: of(r.nx, r.mx),
    sy: of(r.ny, r.my),
    txy: of(r.nxy, r.mxy),
  };
}

/** Stress on the faces. */
export const faceStresses = (
  r: PlateForces,
  t: number,
): Record<PlateFace, Plane> => ({
  top: stressesAt(r, t, "top"),
  bottom: stressesAt(r, t, "bottom"),
});

const vonMises = ({ sx, sy, txy }: Plane) =>
  Math.sqrt(Math.max(0, sx * sx + sy * sy - sx * sy + 3 * txy * txy));
const radius = ({ sx, sy, txy }: Plane) => Math.hypot((sx - sy) / 2, txy);
const principal1 = (p: Plane) => (p.sx + p.sy) / 2 + radius(p);
const principal2 = (p: Plane) => (p.sx + p.sy) / 2 - radius(p);

const STRESS: Record<PlateStress, (p: Plane) => number> = {
  sx: (p) => p.sx,
  sy: (p) => p.sy,
  txy: (p) => p.txy,
  von_mises: vonMises,
  sigma_1: principal1,
  sigma_2: principal2,
};

/**
 * How values of several points, faces or result sets combine: the largest von
 * Mises and σ1, the most compressive σ2, and for a component the signed value
 * of largest magnitude (as the member envelope does).
 */
function worseOf(c: PlateContour): (a: number, b: number) => number {
  const stress = plateContourStress(c);
  if (stress === "von_mises" || stress === "sigma_1") return Math.max;
  return stress === "sigma_2" ? Math.min : larger;
}

type ReadForces = (r: PlateForces, thickness: number) => number;

function reader(c: PlateContour): ReadForces {
  if (isResultant(c)) return (r) => r[c];
  const of = STRESS[plateContourStress(c)!];
  const face = plateContourFace(c);
  if (face) return (r, t) => of(stressesAt(r, t, face));
  const worse = worseOf(c);
  return (r, t) =>
    worse(of(stressesAt(r, t, "top")), of(stressesAt(r, t, "bottom")));
}

/**
 * The value at one point, in the model's own units (F/L², F/L or F·L/L). For a
 * stress of no single face, on the worse of the two.
 */
export const plateValue = (
  r: PlateForces,
  thickness: number,
  c: PlateContour,
): number => reader(c)(r, thickness);

/** One contour over the plates. */
export interface PlateFieldValues {
  /** Per element: the worst of its middle and its corners. */
  elements: Map<number, number>;
  /** Per element, per node: the element's own value at that corner. */
  corners: Map<number, Map<number, number>>;
}

/**
 * The values over one or more result sets (more than one = envelope). The
 * envelope is taken of the value itself, not of the resultants: a von Mises of
 * componentwise-enveloped resultants mixes load cases into a stress state none
 * of them produces.
 *
 * A component needs `frames`, or it is in each element's own axes, which in a
 * mesh without a `local_x_direction` differ from one to the next. An element
 * whose axes are not known has no value then.
 */
export function plateValues(
  sets: readonly Results[],
  elements: readonly PlateElement[],
  c: PlateContour,
  frames?: Pick<PlateFrames, "turns">,
): PlateFieldValues {
  return gathered(sets, elements, c, frames, reader(c));
}

/**
 * The same for each face by itself, and halfway between them: there the edge of
 * a plate has a von Mises stress of its own, zero in pure bending.
 */
export function plateFaceValues(
  sets: readonly Results[],
  elements: readonly PlateElement[],
  c: PlateBothFacesContour,
  frames?: Pick<PlateFrames, "turns">,
): Record<PlateLevel, PlateFieldValues> {
  const of = STRESS[plateContourStress(c)!];
  const at = (level: PlateLevel) =>
    gathered(sets, elements, c, frames, (r, t) => of(stressesAt(r, t, level)));
  return { top: at("top"), middle: at("middle"), bottom: at("bottom") };
}

/** Per element the worse of its two faces. */
export function worseFace(
  c: PlateBothFacesContour,
  { top, bottom }: Record<PlateFace, PlateFieldValues>,
): Map<number, number> {
  const worse = worseOf(c);
  const out = new Map(top.elements);
  bottom.elements.forEach((v, id) => {
    const other = out.get(id);
    out.set(id, other == null ? v : worse(other, v));
  });
  return out;
}

function gathered(
  sets: readonly Results[],
  elements: readonly PlateElement[],
  c: PlateContour,
  frames: Pick<PlateFrames, "turns"> | undefined,
  value: ReadForces,
): PlateFieldValues {
  const out: PlateFieldValues = { elements: new Map(), corners: new Map() };
  const worse = worseOf(c);
  const put = (values: Map<number, number>, id: number, v: number) => {
    const before = values.get(id);
    values.set(id, before == null ? v : worse(before, v));
  };
  const turns = isPlateComponent(c) ? frames?.turns : undefined;
  for (const el of elements) {
    const turn = turns?.get(el.id);
    if (turns && !turn) continue;
    const read = (r: PlateForces) =>
      value(turn ? turnedForces(r, turn) : r, el.thickness);
    const corners = new Map<number, number>();
    for (const set of sets) {
      const pr = set.plate_results?.[String(el.id)];
      if (!pr) continue;
      const middle = read(pr.resultants);
      if (Number.isFinite(middle)) put(out.elements, el.id, middle);
      for (const [node, r] of cornerForces(pr)) {
        const v = read(r);
        if (!Number.isFinite(v)) continue;
        put(out.elements, el.id, v);
        put(corners, node, v);
      }
    }
    if (corners.size > 0) out.corners.set(el.id, corners);
  }
  return out;
}

/** An element's value at a node: its own there, else its one value. */
export const valueAt = (
  { elements, corners }: PlateFieldValues,
  element: number,
  node: number,
): number | undefined =>
  corners.get(element)?.get(node) ?? elements.get(element);

/** Everything a field holds, for the ends of its scale. */
export function allValues({ elements, corners }: PlateFieldValues): number[] {
  const out = Array.from(elements.values());
  corners.forEach((values) => values.forEach((v) => out.push(v)));
  return out;
}

/** Node id lists arrive as a Set (generated types) or an array (imported JSON). */
const idsOf = (el: PlateElement): number[] => Array.from(el.node_ids ?? []);

/**
 * Area-weighted average, at each node, of what the elements there have at it,
 * for a smooth contour. It lowers peaks that sit in one element, so the
 * legend's "highest" always comes from the element values.
 */
export function nodalAverage(
  values: PlateFieldValues,
  elements: readonly PlateElement[],
  areaOf: (el: PlateElement) => number,
): Map<number, number> {
  const sum = new Map<number, number>();
  const weight = new Map<number, number>();
  for (const el of elements) {
    if (!values.elements.has(el.id)) continue;
    const w = Math.max(areaOf(el), 1e-30);
    for (const id of idsOf(el)) {
      const v = valueAt(values, el.id, id)!;
      sum.set(id, (sum.get(id) ?? 0) + v * w);
      weight.set(id, (weight.get(id) ?? 0) + w);
    }
  }
  const out = new Map<number, number>();
  sum.forEach((s, id) => out.set(id, s / weight.get(id)!));
  return out;
}

/**
 * The same mean for a value of one face or with a direction, taken only over
 * the elements at a node that `agree` on both: per element, per node. A stress
 * is not averaged over a step in thickness either, where it jumps.
 */
export function componentAverage(
  values: PlateFieldValues,
  elements: readonly PlateElement[],
  areaOf: (el: PlateElement) => number,
  { axes }: Pick<PlateFrames, "axes">,
  isStress: boolean,
  agree: (a: PlateAxes, b: PlateAxes) => boolean = axesAgree,
): PlateFieldValues["corners"] {
  const atNode = new Map<number, PlateElement[]>();
  const out: PlateFieldValues["corners"] = new Map();
  for (const el of elements) {
    if (!values.elements.has(el.id) || !axes.has(el.id)) continue;
    out.set(el.id, new Map());
    for (const id of idsOf(el)) {
      const there = atNode.get(id);
      if (there) there.push(el);
      else atNode.set(id, [el]);
    }
  }
  const together = (a: PlateElement, b: PlateElement) =>
    (!isStress || a.thickness === b.thickness) &&
    agree(axes.get(a.id)!, axes.get(b.id)!);
  atNode.forEach((there, node) => {
    let left = there;
    while (left.length > 0) {
      // On a curved sheet the first and the last may differ and still be
      // joined by those between them.
      const group = [left[0]!];
      let rest = left.slice(1);
      for (let i = 0; i < group.length; i++) {
        group.push(...rest.filter((el) => together(group[i]!, el)));
        rest = rest.filter((el) => !group.includes(el));
      }
      let sum = 0;
      let weight = 0;
      for (const el of group) {
        const w = Math.max(areaOf(el), 1e-30);
        sum += w * valueAt(values, el.id, node)!;
        weight += w;
      }
      for (const el of group) out.get(el.id)!.set(node, sum / weight);
      left = rest;
    }
  });
  return out;
}

/**
 * Per plate the forces the tables show, in the axes of `frames`; of several
 * result sets the largest of each. `null` frames: as the engine gave them.
 */
export function shownPlateResults(
  sets: readonly Results[],
  frames: Pick<PlateFrames, "turns"> | null,
): Record<string, PlateResult> {
  const all: Record<string, PlateResult[]> = {};
  for (const set of sets)
    for (const [id, pr] of Object.entries(set.plate_results ?? {})) {
      const turn = frames?.turns.get(Number(id));
      (all[id] ??= []).push(turn ? turnedPlateResult(pr, turn) : pr);
    }
  return Object.fromEntries(
    Object.entries(all).map(([id, prs]) => [
      id,
      prs.length === 1 ? prs[0]! : envelopePlateResult(prs),
    ]),
  );
}

export interface ContourRange {
  min: number;
  max: number;
}

/**
 * The colour scale's ends, always including zero: 0..max for von Mises, and
 * min..max for a signed value. Not symmetric: σ2 of a structure in compression
 * would then spend half its colours on tension nobody has.
 */
export function contourRange(
  values: Iterable<number>,
  signed: boolean,
): ContourRange | null {
  let lo = 0;
  let hi = 0;
  for (const v of values) {
    if (v < lo) lo = v;
    if (v > hi) hi = v;
  }
  if (!signed) lo = 0;
  if (!(hi - lo > 0)) return null;
  return { min: lo, max: hi };
}

/** The element with the largest |value|: what the legend names. */
export function peakElement(
  values: ReadonlyMap<number, number>,
): { id: number; value: number } | null {
  let best: { id: number; value: number } | null = null;
  values.forEach((value, id) => {
    if (!best || Math.abs(value) > Math.abs(best.value)) best = { id, value };
  });
  return best;
}

/**
 * Quads without a local x whose values are shown. Engines before 0.2.111 split
 * a quad into two triangles, took each one's x from its own first edge, and
 * averaged the two in different frames: under pure tension of 1000 N/m they
 * reported nx 750, ny 250, nxy -250, so even von Mises was 21 % low.
 */
export function quadsWithoutLocalX(
  elements: readonly PlateElement[],
  values: ReadonlyMap<number, number>,
): number {
  return elements.filter(
    (el) =>
      values.has(el.id) &&
      Array.from(el.node_ids ?? []).length === 4 &&
      (el.local_x_direction?.length ?? 0) !== 3,
  ).length;
}

/** Whether results from engine `version` ("0.2.110") mix a quad's frames. */
export function engineMixesQuadFrames(
  version: string | null | undefined,
): boolean {
  if (!version) return true;
  const [a = 0, b = 0, c = 0] = version.split(".").map((p) => parseInt(p, 10));
  return a * 1e6 + b * 1e3 + c < 2111;
}

/** Whether the components can be read: not from two frames mixed into one. */
export const hasPlateComponents = (
  elements: readonly PlateElement[],
  engine: string | null | undefined,
): boolean =>
  !engineMixesQuadFrames(engine) ||
  elements.every(
    (el) =>
      Array.from(el.node_ids ?? []).length !== 4 ||
      el.local_x_direction?.length === 3,
  );

// ── Colour bands ─────────────────────────────────────────────────────────────
// Banded on purpose: a value is read off the legend by its band, as in every
// FE post-processor, and the GPU interpolates the band index across a triangle
// so the band edges are the contour lines.

type Rgb = [number, number, number];

const SEQUENTIAL: Rgb[] = [
  [43, 79, 216],
  [34, 184, 230],
  [60, 180, 75],
  [242, 216, 28],
  [242, 139, 28],
  [215, 38, 30],
];

// White at zero, out to full blue (compression) and full red (tension).
const NEGATIVE: Rgb[] = [
  [244, 244, 244],
  [125, 165, 238],
  [43, 79, 216],
];
const POSITIVE: Rgb[] = [
  [244, 244, 244],
  [242, 139, 98],
  [215, 38, 30],
];

export const BAND_COUNT = 10;

function sample(stops: Rgb[], t: number): Rgb {
  const x = Math.min(1, Math.max(0, t)) * (stops.length - 1);
  const i = Math.min(stops.length - 2, Math.floor(x));
  const f = x - i;
  const a = stops[i]!;
  const b = stops[i + 1]!;
  return [0, 1, 2].map((k) => Math.round(a[k]! + f * (b[k]! - a[k]!))) as Rgb;
}

/**
 * The band colours, lowest first, as 0–255 RGB. A signed band takes its sign
 * from its middle and its depth from its edge away from zero, measured against
 * the larger side: the extreme band is full colour, and a small tension patch
 * beside a large compression is pale red, not as loud as the compression.
 */
export function bandColors(signed: boolean, range: ContourRange): Rgb[] {
  const n = BAND_COUNT;
  if (!signed)
    return Array.from({ length: n }, (_, i) => sample(SEQUENTIAL, i / (n - 1)));
  const w = (range.max - range.min) / n;
  const reach = Math.max(-range.min, range.max);
  return Array.from({ length: n }, (_, i) => {
    const lower = range.min + i * w;
    const upper = lower + w;
    return lower + upper < 0
      ? sample(NEGATIVE, -lower / reach)
      : sample(POSITIVE, upper / reach);
  });
}

/** Position of a value on the scale, 0 at `min` and 1 at `max`. */
export const contourT = (v: number, range: ContourRange): number =>
  Math.min(1, Math.max(0, (v - range.min) / (range.max - range.min)));
