/**
 * EN 1993-1-1 cross-section classification and EN 1993-1-5 effective areas.
 *
 * The solver reads `Section.ec3` (class, buckling curves, `a_eff`). It works
 * the class out itself from `Section.profile`, which I-shapes and hollow
 * sections of the library carry; a section without one brings its class along
 * here. Classification needs the flange/web decomposition, which a parametric
 * template knows and a drawn outline does not: this works from
 * `SectionDimensions` rather than from computed properties.
 *
 * Without this block the solver defaults every buckling curve to b — wrong for
 * a channel and for a cold-formed hollow section, both curve c — and without a
 * `profile` it assumes class 1. A cold-formed 80×50×3 channel in S390 is class 4
 * on its flanges, where the gross area overstates the resistance by 11%.
 *
 * Port of `fers_core/members/ec3_section.py`; the two are checked against the
 * same hand-worked values.
 *
 * Two deliberate omissions:
 *  - **CHS**: a tube has no plate elements, and a class 4 tube is EN 1993-1-6
 *    (shell buckling), not an effective width. Class only, never `a_eff`.
 *  - **Edge-stiffened cold-formed elements** (a lipped C, a hat): EN 1993-1-3
 *    §5.5.3, an iterative distortional calculation not implemented here. No
 *    template produces one.
 *
 * Lengths in metres, stresses in pascals, matching `Section`.
 */

import type { SectionDimensions, SectionKind } from "~/data/sectionDimensions";
import type { Section, SectionProfile } from "~/types";

export type Fabrication =
  | "hot_rolled"
  | "hot_finished"
  | "cold_formed"
  | "welded";
export type PlateKind = "internal" | "outstand";
export type BucklingCurve = "A0" | "A" | "B" | "C" | "D";

type Point = readonly [number, number];

/** EN 1993-1-1 Table 5.2, uniform compression (ψ = 1): class 1 / 2 / 3 limits. */
const LIMITS: Record<PlateKind, readonly [number, number, number]> = {
  internal: [33, 38, 42],
  outstand: [9, 10, 14],
};

/** EN 1993-1-5 Table 4.1 / 4.2 buckling factors at ψ = 1. */
const K_SIGMA: Record<PlateKind, number> = { internal: 4.0, outstand: 0.43 };

/** EN 1993-1-1 §5.5.2: ε = √(235 MPa / f_y), f_y in pascals. */
export function epsilon(fy: number): number {
  if (!(fy > 0)) throw new Error("f_y must be positive (Pa)");
  return Math.sqrt(235.0e6 / fy);
}

/** Class 1–4 of one compression element (EN 1993-1-1 Table 5.2, ψ = 1). */
export function plateClass(
  kind: PlateKind,
  cOverT: number,
  eps: number,
): number {
  const [c1, c2, c3] = LIMITS[kind];
  if (cOverT <= c1 * eps) return 1;
  if (cOverT <= c2 * eps) return 2;
  if (cOverT <= c3 * eps) return 3;
  return 4;
}

/**
 * EN 1993-1-5 §4.4 reduction factor for one element in uniform compression.
 * `rho` is 1 on the plateau, so this is safe to call for any class.
 */
export function plateRho(
  kind: PlateKind,
  cOverT: number,
  eps: number,
): { rho: number; lambdaP: number } {
  const lambdaP = cOverT / (28.4 * eps * Math.sqrt(K_SIGMA[kind]));
  if (kind === "internal") {
    // ψ = 1 → plateau at 0.5 + √(0.085 − 0.055) = 0.673
    if (lambdaP <= 0.5 + Math.sqrt(0.085 - 0.055)) return { rho: 1.0, lambdaP };
    return {
      rho: Math.min((lambdaP - 0.055 * 4.0) / (lambdaP * lambdaP), 1.0),
      lambdaP,
    };
  }
  if (lambdaP <= 0.748) return { rho: 1.0, lambdaP };
  return {
    rho: Math.min((lambdaP - 0.188) / (lambdaP * lambdaP), 1.0),
    lambdaP,
  };
}

export interface PlateElement {
  name: string;
  kind: PlateKind;
  /** Ends of the FLAT portion, on the section mid-line, in local (y, z). */
  p1: Point;
  p2: Point;
  t: number;
  /**
   * Outstands only: which end is attached to the rest of the section.
   * EN 1993-1-5 Table 4.2 measures `b_eff` from there, leaving the
   * non-effective strip at the free edge — which is what moves the centroid.
   */
  supportedEnd?: 1 | 2;
}

export interface ElementResult {
  name: string;
  kind: PlateKind;
  c: number;
  t: number;
  cOverT: number;
  sectionClass: number;
  lambdaP: number;
  rho: number;
  bEff: number;
}

export interface EffectiveSection {
  sectionClass: number;
  aGross: number;
  aEff: number;
  areaRatio: number;
  /**
   * Shift of the effective centroid from the gross one, local (y, z).
   * EN 1993-1-1 §6.2.9.3 asks for an added moment `N_Ed · e_N`; the solver does
   * not apply it automatically.
   */
  eNy: number;
  eNz: number;
  elements: ElementResult[];
}

const dist = (a: Point, b: Point) => Math.hypot(b[0] - a[0], b[1] - a[1]);
const mid = (a: Point, b: Point): Point => [
  (a[0] + b[0]) / 2,
  (a[1] + b[1]) / 2,
];

/** Flat width `c` of one element — derived, so it cannot drift from its ends. */
export function plateWidth(pl: PlateElement): number {
  return dist(pl.p1, pl.p2);
}

function along(a: Point, b: Point, d: number): Point {
  const len = dist(a, b);
  if (len === 0) return a;
  const f = d / len;
  return [a[0] + f * (b[0] - a[0]), a[1] + f * (b[1] - a[1])];
}

/** `[midpoint, length]` of each effective part of one element. */
function effectiveSegments(
  pl: PlateElement,
  rho: number,
): Array<[Point, number]> {
  const c = dist(pl.p1, pl.p2);
  if (c <= 0) return [];
  const eff = rho * c;
  if (eff >= c) return [[mid(pl.p1, pl.p2), c]];
  if (pl.kind === "outstand") {
    const a = (pl.supportedEnd ?? 1) === 1 ? pl.p1 : pl.p2;
    const b = (pl.supportedEnd ?? 1) === 1 ? pl.p2 : pl.p1;
    return [[mid(a, along(a, b, eff)), eff]];
  }
  // Internal at ψ = 1: half the effective width against each supported edge
  // (Table 4.1, b_e1 = b_e2 = 0.5 b_eff), so the loss is symmetric.
  const half = eff / 2;
  return [
    [mid(pl.p1, along(pl.p1, pl.p2, half)), half],
    [mid(pl.p2, along(pl.p2, pl.p1, half)), half],
  ];
}

/**
 * Classify `plates` and reduce them per EN 1993-1-5 §4.4, uniform compression.
 *
 * `aEff` is `aGross` minus the non-effective flats, so it inherits the true
 * gross area — corner radii and all — rather than a mid-line approximation.
 */
export function effectiveSection(
  plates: readonly PlateElement[],
  aGross: number,
  fy: number,
): EffectiveSection {
  const eps = epsilon(fy);
  const elements: ElementResult[] = [];
  let lost = 0;
  let worst = 1;

  for (const pl of plates) {
    const c = dist(pl.p1, pl.p2);
    const cOverT = c / pl.t;
    const sectionClass = plateClass(pl.kind, cOverT, eps);
    const { rho: rawRho, lambdaP } = plateRho(pl.kind, cOverT, eps);
    // Only a class 4 element is reduced: classes 1–3 reach f_y over their full
    // width by definition, and rho dips below 1 just inside the class 3 limit,
    // so applying it there would double-count the slenderness.
    const rho = sectionClass < 4 ? 1.0 : rawRho;
    elements.push({
      name: pl.name,
      kind: pl.kind,
      c,
      t: pl.t,
      cOverT,
      sectionClass,
      lambdaP,
      rho,
      bEff: rho * c,
    });
    lost += (1 - rho) * c * pl.t;
    worst = Math.max(worst, sectionClass);
  }

  const aEff = aGross - lost;
  const [eNy, eNz] = centroidShift(plates, elements);
  return {
    sectionClass: worst,
    aGross,
    aEff,
    areaRatio: aGross ? aEff / aGross : NaN,
    eNy,
    eNz,
    elements,
  };
}

/**
 * Effective-centroid offset from the gross centroid, on the mid-line model.
 * Both centroids come from the same description, so ignoring the corner arcs
 * cancels in the difference.
 */
function centroidShift(
  plates: readonly PlateElement[],
  results: readonly ElementResult[],
): [number, number] {
  let gy = 0,
    gz = 0,
    ga = 0,
    ey = 0,
    ez = 0,
    ea = 0;
  plates.forEach((pl, i) => {
    const c = dist(pl.p1, pl.p2);
    if (c <= 0) return;
    const a = c * pl.t;
    const m = mid(pl.p1, pl.p2);
    gy += m[0] * a;
    gz += m[1] * a;
    ga += a;
    for (const [pt, len] of effectiveSegments(pl, results[i]!.rho)) {
      const aa = len * pl.t;
      ey += pt[0] * aa;
      ez += pt[1] * aa;
      ea += aa;
    }
  });
  if (ga <= 0 || ea <= 0) return [0, 0];
  return [ey / ea - gy / ga, ez / ea - gz / ga];
}

// ── plate decompositions ────────────────────────────────────────────────────
//
// Local axes follow the section engine: depth runs along local y, width along
// local z. Flat widths are the notional flats between corner midpoints — the
// same `c` as EN 1993-1-1 Table 5.2, and EN 1993-1-3 §5.1 for cold-formed.

export function channelPlates(
  h: number,
  b: number,
  tF: number,
  tW: number,
  r = 0,
): PlateElement[] {
  const hm = h - tF;
  const cWeb = h - 2 * tF - 2 * r;
  const cFl = b - tW - r;
  return [
    {
      name: "web",
      kind: "internal",
      p1: [-cWeb / 2, 0],
      p2: [cWeb / 2, 0],
      t: tW,
    },
    {
      name: "flange (top)",
      kind: "outstand",
      p1: [hm / 2, 0],
      p2: [hm / 2, cFl],
      t: tF,
      supportedEnd: 1,
    },
    {
      name: "flange (bottom)",
      kind: "outstand",
      p1: [-hm / 2, 0],
      p2: [-hm / 2, cFl],
      t: tF,
      supportedEnd: 1,
    },
  ];
}

export function iPlates(
  h: number,
  b: number,
  tF: number,
  tW: number,
  r = 0,
): PlateElement[] {
  const hm = h - tF;
  const cWeb = h - 2 * tF - 2 * r;
  const cFl = (b - tW - 2 * r) / 2;
  const out: PlateElement[] = [
    {
      name: "web",
      kind: "internal",
      p1: [-cWeb / 2, 0],
      p2: [cWeb / 2, 0],
      t: tW,
    },
  ];
  for (const [sy, ly] of [
    ["top", hm / 2],
    ["bottom", -hm / 2],
  ] as const) {
    for (const [sz, sign] of [
      ["+z", 1],
      ["-z", -1],
    ] as const) {
      out.push({
        name: `flange (${sy} ${sz})`,
        kind: "outstand",
        p1: [ly, 0],
        p2: [ly, sign * cFl],
        t: tF,
        supportedEnd: 1,
      });
    }
  }
  return out;
}

export function rhsPlates(
  h: number,
  b: number,
  t: number,
  rOut = 0,
): PlateElement[] {
  // c is at least h − 3t, the width EN 10210-2 and EN 10219-2 tables (and AISC
  // B4.1b) take: a hot-finished or cold-formed tube's real flat is narrower.
  const rIn = Math.min(Math.max(rOut - t, 0), 0.5 * t);
  const cH = h - 2 * t - 2 * rIn;
  const cB = b - 2 * t - 2 * rIn;
  const zz = (b - t) / 2;
  const yy = (h - t) / 2;
  return [
    {
      name: "web (+z)",
      kind: "internal",
      p1: [-cH / 2, zz],
      p2: [cH / 2, zz],
      t,
    },
    {
      name: "web (-z)",
      kind: "internal",
      p1: [-cH / 2, -zz],
      p2: [cH / 2, -zz],
      t,
    },
    {
      name: "flange (+y)",
      kind: "internal",
      p1: [yy, -cB / 2],
      p2: [yy, cB / 2],
      t,
    },
    {
      name: "flange (-y)",
      kind: "internal",
      p1: [-yy, -cB / 2],
      p2: [-yy, cB / 2],
      t,
    },
  ];
}

export function anglePlates(
  h: number,
  b: number,
  t: number,
  r = 0,
): PlateElement[] {
  return [
    {
      name: "leg (y)",
      kind: "outstand",
      p1: [0, 0],
      p2: [h - t - r, 0],
      t,
      supportedEnd: 1,
    },
    {
      name: "leg (z)",
      kind: "outstand",
      p1: [0, 0],
      p2: [0, b - t - r],
      t,
      supportedEnd: 1,
    },
  ];
}

/** EN 1993-1-1 Table 5.2 sheet 3, circular hollow sections. */
export function tubeClass(d: number, t: number, fy: number): number {
  const eps2 = epsilon(fy) ** 2;
  const dt = d / t;
  if (dt <= 50 * eps2) return 1;
  if (dt <= 70 * eps2) return 2;
  if (dt <= 90 * eps2) return 3;
  return 4;
}

/**
 * EN 1993-1-1 Table 5.2 sheet 3, angles in uniform compression. Both conditions
 * must hold; the sheet has no class 1 or 2 row for an angle, so anything that
 * satisfies them is class 3.
 */
export function angleClass(
  h: number,
  b: number,
  t: number,
  fy: number,
): number {
  const eps = epsilon(fy);
  return h / t <= 15 * eps && (b + h) / (2 * t) <= 11.5 * eps ? 3 : 4;
}

// ── buckling curves (EN 1993-1-1 Table 6.2) ─────────────────────────────────

/**
 * `[curveY, curveZ, curveLT]` per EN 1993-1-1 Tables 6.2 and 6.4. `curveLT`
 * is Table 6.4, the §6.3.2.2 general case the solver evaluates: rolled I is
 * a / b either side of h/b = 2. It was d, which cost a rolled beam 20-30 % of
 * χ_LT; FERS_core fixed the same rule in 0.1.97.
 *
 * `curveY` is about local y and `curveZ` about local z. The section engine puts
 * the depth along y, so for an I-section or a channel local **z** is the strong
 * axis: the table's "y-y" row maps onto `curveZ` here.
 *
 * Cold-formed members are EN 1993-1-3 §6.2.2, whose Table 6.3 sends anything
 * that is not a lipped channel or a hollow section to curve c; that agrees with
 * Table 6.2 for the shapes covered here.
 */
export function bucklingCurves(
  kind: string,
  fabrication: Fabrication,
  fy: number,
  dims: { h?: number; b?: number; t_f?: number } = {},
): [BucklingCurve, BucklingCurve, BucklingCurve] {
  // S460's column. S420 is in the other; S450 (440 MPa) is in neither, and thick
  // S460 (430 MPa) looks the same: both take the other one, the safe side.
  const highGrade = fy > 450e6;
  const { h, b, t_f: tF } = dims;

  if (kind === "chs" || kind === "rhs") {
    let c: BucklingCurve = highGrade ? "A0" : "A";
    // A box of plates is b, and thick welds on stocky plates make it c.
    if (fabrication === "welded" && kind === "rhs") c = "B";
    else if (fabrication === "cold_formed" || fabrication === "welded") c = "C";
    // A round or square one does not buckle sideways (6.3.2.1(2)). The solver
    // checks it all the same, so it keeps the milder curve.
    const even = kind === "chs" || (!!h && !!b && Math.abs(h - b) < 0.01 * h);
    return [c, c, even ? c : "D"];
  }
  // "U, T and solid sections"
  if (["channel", "rect", "round", "tee"].includes(kind))
    return ["C", "C", "D"];
  if (kind === "angle") return ["B", "B", "D"];

  if (kind === "i") {
    const deep = !!(h && b && h / b > 2);
    if (fabrication === "welded") {
      const lt: BucklingCurve = deep ? "D" : "C";
      return tF != null && tF > 0.04 ? ["D", "C", lt] : ["C", "B", lt];
    }
    if (h && b && tF != null) {
      const slim = h / b > 1.2;
      let strong: BucklingCurve, weak: BucklingCurve;
      if (slim && tF <= 0.04)
        [strong, weak] = highGrade
          ? (["A0", "A0"] as const)
          : (["A", "B"] as const);
      else if (slim)
        [strong, weak] = highGrade
          ? (["A", "A"] as const)
          : (["B", "C"] as const);
      else if (tF <= 0.1)
        [strong, weak] = highGrade
          ? (["A", "A"] as const)
          : (["B", "C"] as const);
      else
        [strong, weak] = highGrade
          ? (["C", "C"] as const)
          : (["D", "D"] as const);
      return [weak, strong, deep ? "B" : "A"];
    }
    return ["B", "B", deep ? "B" : "A"];
  }
  return ["C", "C", "D"]; // the table's catch-all for a plain section
}

// ── the block the solver reads ──────────────────────────────────────────────

export interface Ec3Block {
  section_class?: number;
  buckling_curve_y?: BucklingCurve;
  buckling_curve_z?: BucklingCurve;
  buckling_curve_lt?: BucklingCurve;
  a_eff?: number;
  /** §6.2.6(3) shear area for V_y, along the depth h (m²). */
  a_v_y?: number;
  /** §6.2.6(3) shear area for V_z (m²). */
  a_v_z?: number;
}

type Curves = Required<
  Pick<Ec3Block, "buckling_curve_y" | "buckling_curve_z" | "buckling_curve_lt">
>;

/** `bucklingCurves` as the fields the solver reads. */
export function curveFields(
  ...section: Parameters<typeof bucklingCurves>
): Curves {
  const [y, z, lt] = bucklingCurves(...section);
  return { buckling_curve_y: y, buckling_curve_z: z, buckling_curve_lt: lt };
}

/** For one it lacks the solver takes b, which is too favourable for many shapes. */
export const lacksBucklingCurves = ({ ec3 }: Pick<Section, "ec3">): boolean =>
  !ec3?.buckling_curve_y || !ec3.buckling_curve_z || !ec3.buckling_curve_lt;

/** Those of a solid bar, rectangular or round, in any steel. */
export const SOLID_BAR_CURVES = curveFields("rect", "hot_rolled", 235e6);

/**
 * How a steel section known by its outline alone is taken to be made. The
 * corners of a tube tell: EN 10219-2 rounds a cold-formed one to 2·t or more,
 * EN 10210-2 a hot-finished one to 1.5·t, and a box of plates has sharp ones. A
 * round tube shows nothing, and is taken as hot-finished.
 */
export function outlineMake(profile: SectionProfile): Fabrication {
  const { kind, t_w, r, welded } = profile;
  if (kind === "RoundHollow") return "hot_finished";
  if (kind === "RectHollow" && t_w) {
    if (!r) return "welded";
    return r < 1.75 * t_w ? "hot_finished" : "cold_formed";
  }
  return welded ? "welded" : "hot_rolled";
}

export const PROFILE_KIND: Record<SectionProfile["kind"], SectionKind> = {
  IShape: "i",
  RectHollow: "rhs",
  RoundHollow: "chs",
  SolidRect: "rect",
  SolidRound: "round",
};

/**
 * The curves of a steel section known by its outline alone. One without a
 * `profile` is a channel, a tee or a shape of its own: c, and d for LTB.
 */
export function outlineCurves(
  profile: SectionProfile | null,
  { h, b }: { h?: number | null; b?: number | null },
  fy: number,
): Curves {
  if (!profile) return curveFields("other", "hot_rolled", fy);
  return curveFields(PROFILE_KIND[profile.kind], outlineMake(profile), fy, {
    h: h ?? undefined,
    b: b ?? undefined,
    t_f: profile.t_f ?? undefined,
  });
}

// EN 1993-1-1 §6.2.6(3) leaves η to EN 1993-1-5 and allows 1.0 as the
// conservative value; 1.2 would hang on the steel grade and the National Annex.
const ETA = 1.0;

/**
 * EN 1993-1-1 §6.2.6(3) shear areas, the cases fers_core's `code_shear_areas`
 * covers: (a) rolled I/H and (b) rolled channel along the web, (d)/(e) welded
 * I and box both ways and a welded channel across, (f) RHS, (g) CHS. Anything
 * else gets none, and the solver falls back to the stiffness areas a_sz/a_sy.
 */
export function codeShearAreas(
  dim: SectionDimensions,
  fabrication: Fabrication,
  aGross: number,
  r = 0,
): Pick<Ec3Block, "a_v_y" | "a_v_z"> {
  const welded = fabrication === "welded";
  if (dim.kind === "chs") {
    const av = (2 * aGross) / Math.PI;
    return { a_v_y: av, a_v_z: av };
  }
  const tF = dim.t_f ?? dim.t;
  const tW = dim.t_w ?? dim.t;
  if (dim.h == null || dim.b == null || tF == null || tW == null) return {};
  const { h, b } = dim;
  const hW = h - 2 * tF;
  switch (dim.kind) {
    case "rhs":
      return welded
        ? { a_v_y: ETA * 2 * hW * tW, a_v_z: aGross - 2 * hW * tW }
        : { a_v_y: (aGross * h) / (b + h), a_v_z: (aGross * b) / (b + h) };
    case "i":
      if (welded) return { a_v_y: ETA * hW * tW, a_v_z: aGross - hW * tW };
      if (fabrication !== "hot_rolled") return {};
      return {
        a_v_y: Math.max(aGross - 2 * b * tF + (tW + 2 * r) * tF, ETA * hW * tW),
      };
    case "channel":
      if (welded) return { a_v_z: aGross - hW * tW };
      if (fabrication !== "hot_rolled") return {};
      return { a_v_y: aGross - 2 * b * tF + (tW + r) * tF };
    default:
      return {};
  }
}

export interface SectionEc3Options {
  fabrication?: Fabrication;
  /**
   * Whether to emit a class and an effective area at all. Off by default, and
   * deliberately: classification is a property of the stress distribution, not
   * of the section. An IPE600 web is class 4 under uniform compression (33·ε)
   * and class 1 in bending (72·ε), while `Section.ec3.section_class` is a
   * single field the solver uses for both — so stamping the compression class
   * onto a section that will be used as a beam makes the solver demand
   * effective moduli for a check that never needed them.
   *
   * The buckling curves do not depend on the stress state and are always
   * emitted.
   */
  classifyFor?: "compression";
}

/**
 * `{ ec3, effective }` for one parametric profile.
 *
 * `a_eff` is emitted only for a class 4 section: for classes 1–3 it equals the
 * gross area, and sending it anyway would have the solver substitute a rounded
 * copy of a number it already has.
 */
export function sectionEc3(
  dim: SectionDimensions,
  fy: number,
  aGross: number,
  opts: SectionEc3Options = {},
): { ec3: Ec3Block; effective: EffectiveSection | null } {
  const { fabrication = "hot_rolled", classifyFor } = opts;
  const classify = classifyFor === "compression";
  const kind: SectionKind = dim.kind;
  const base: Ec3Block = curveFields(kind, fabrication, fy, dim);
  /** Curves only, unless the caller said how the member is loaded. */
  const classed = (block: Ec3Block, cls: number) =>
    classify ? { ...block, section_class: cls } : block;

  const tF = dim.t_f ?? dim.t;
  const tW = dim.t_w ?? dim.t;
  const r = dim.r ?? dim.r_root ?? dim.r_out ?? 0;
  const shear = codeShearAreas(dim, fabrication, aGross, r);
  const done = (ec3: Ec3Block, effective: EffectiveSection | null) => ({
    ec3: { ...ec3, ...shear },
    effective,
  });

  if (kind === "chs") {
    if (dim.d == null || dim.t == null) return done(base, null);
    return done(classed(base, tubeClass(dim.d, dim.t, fy)), null);
  }

  // No plates to class a solid bar or a T from here.
  if (kind === "round" || kind === "tee") return done(base, null);

  if (kind === "angle") {
    if (dim.h == null || dim.b == null || dim.t == null)
      return done(base, null);
    // Table 5.2 sheet 3 is the classification authority for an angle; the
    // leg-by-leg reduction only supplies the effective area behind it.
    const cls = angleClass(dim.h, dim.b, dim.t, fy);
    const eff = effectiveSection(
      anglePlates(dim.h, dim.b, dim.t, r),
      aGross,
      fy,
    );
    eff.sectionClass = cls;
    if (cls < 4) {
      eff.aEff = aGross;
      eff.areaRatio = 1;
    }
    return done(withAEff(classed(base, cls), eff, classify), eff);
  }

  if (dim.h == null || dim.b == null || tF == null || tW == null) {
    return done(base, null);
  }

  const plates =
    kind === "channel"
      ? channelPlates(dim.h, dim.b, tF, tW, r)
      : kind === "rhs"
        ? rhsPlates(dim.h, dim.b, dim.t ?? tF, r)
        : iPlates(dim.h, dim.b, tF, tW, r);

  const eff = effectiveSection(plates, aGross, fy);
  return done(withAEff(classed(base, eff.sectionClass), eff, classify), eff);
}

function withAEff(
  block: Ec3Block,
  eff: EffectiveSection,
  classify: boolean,
): Ec3Block {
  return classify && eff.sectionClass >= 4
    ? { ...block, a_eff: eff.aEff }
    : block;
}
