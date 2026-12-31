/**
 * Cross-sections for the beam tool: catalogue picks, closed-form parametric
 * shapes and a custom I.
 *
 * Properties are named by ROLE ("strong"/"weak" bending axis), never by y/z:
 * FERS stores the strong axis in `*_z` (src/lib/section/conventions.ts) while
 * EN 1993 calls it y–y and AISC x–x, and a third naming scheme in this file
 * would be one too many. The mapping to `i_y`/`i_z` happens once, in
 * beamFeModel.ts.
 *
 * This module must not import ~/lib/steelSections: its module-level JSON import
 * drags the whole EN + UK catalogue into whatever chunk touches it. A catalogue
 * pick arrives with its geometry (SectionPicker hands it over), so the baked
 * defaults below are all the tool ever needs on first paint.
 */
import { angleByName, type Angle } from "~/lib/section/angle";
import type { CatalogId } from "~/lib/sectionNames";

import { unitSet, type Units } from "./beamUnits";

export type SectionAxis = "strong" | "weak";

interface AxisPair {
  strong: number;
  weak: number;
}

/** SI: m, m², m⁴, m³, m⁶. */
export interface SectionProps {
  A: number;
  I: AxisPair;
  Wel: AxisPair;
  Wpl?: AxisPair;
  J?: number;
  Iw?: number;
  /** Overall depth and width, for drawing and for the stress lever arm. */
  h?: number;
  b?: number;
  /**
   * An angle on supports that alone hold it sideways: a load in the plane of a
   * leg bends it sideways too, so it sags more and is stressed more than `I` and
   * `Wel` above, which are about the legs, would have it.
   */
  free?: { I: AxisPair; Wel: AxisPair; angle: Angle };
  /**
   * Angles: the catalogue's principal-axis data, as a FERS model section takes
   * it, for "Open in FERS". A share link does not carry it; the editor then takes
   * it from the library.
   */
  principal?: {
    i_yz: number;
    principal_axis_angle: number;
    wel_y?: number;
    wel_z?: number;
    wpl_y?: number;
    wpl_z?: number;
  };
}

/** Parametric dimensions and custom values are in DISPLAY units (mm/in, cm⁴/in⁴…). */
export type SectionSpec =
  | { kind: "catalog"; catalog: CatalogId; name: string; props: SectionProps }
  | { kind: "rect"; b: number; h: number }
  | { kind: "round"; d: number }
  | { kind: "chs"; D: number; t: number }
  | { kind: "rhs"; H: number; B: number; t: number }
  | { kind: "isec"; h: number; b: number; tw: number; tf: number }
  | { kind: "custom"; I: number; W?: number; A?: number };

export type SectionKind = SectionSpec["kind"];

const PI = Math.PI;
const sq = (x: number) => x * x;
const cube = (x: number) => x * x * x;
const quart = (x: number) => x * x * x * x;

/** Closed-form properties of a sharp-cornered shape, all SI. Null if the dimensions are impossible. */
function parametric(
  spec: Exclude<SectionSpec, { kind: "catalog" | "custom" }>,
  m: number,
): SectionProps | null {
  switch (spec.kind) {
    case "rect": {
      const b = spec.b * m;
      const h = spec.h * m;
      if (!(b > 0 && h > 0)) return null;
      return {
        A: b * h,
        I: { strong: (b * cube(h)) / 12, weak: (h * cube(b)) / 12 },
        Wel: { strong: (b * sq(h)) / 6, weak: (h * sq(b)) / 6 },
        Wpl: { strong: (b * sq(h)) / 4, weak: (h * sq(b)) / 4 },
        J: torsionRect(b, h),
        h,
        b,
      };
    }
    case "round": {
      const d = spec.d * m;
      if (!(d > 0)) return null;
      const I = (PI * quart(d)) / 64;
      const Wel = (PI * cube(d)) / 32;
      const Wpl = cube(d) / 6;
      return {
        A: (PI * sq(d)) / 4,
        I: { strong: I, weak: I },
        Wel: { strong: Wel, weak: Wel },
        Wpl: { strong: Wpl, weak: Wpl },
        J: 2 * I,
        h: d,
        b: d,
      };
    }
    case "chs": {
      const D = spec.D * m;
      const t = spec.t * m;
      if (!(D > 0 && t > 0 && 2 * t < D)) return null;
      const Di = D - 2 * t;
      const I = (PI * (quart(D) - quart(Di))) / 64;
      const Wel = I / (D / 2);
      const Wpl = (cube(D) - cube(Di)) / 6;
      return {
        A: (PI * (sq(D) - sq(Di))) / 4,
        I: { strong: I, weak: I },
        Wel: { strong: Wel, weak: Wel },
        Wpl: { strong: Wpl, weak: Wpl },
        J: 2 * I,
        h: D,
        b: D,
      };
    }
    case "rhs": {
      const H = spec.H * m;
      const B = spec.B * m;
      const t = spec.t * m;
      if (!(H > 0 && B > 0 && t > 0 && 2 * t < Math.min(H, B))) return null;
      const hi = H - 2 * t;
      const bi = B - 2 * t;
      return {
        A: B * H - bi * hi,
        I: {
          strong: (B * cube(H) - bi * cube(hi)) / 12,
          weak: (H * cube(B) - hi * cube(bi)) / 12,
        },
        Wel: {
          strong: (B * cube(H) - bi * cube(hi)) / (6 * H),
          weak: (H * cube(B) - hi * cube(bi)) / (6 * B),
        },
        Wpl: {
          strong: (B * sq(H) - bi * sq(hi)) / 4,
          weak: (H * sq(B) - hi * sq(bi)) / 4,
        },
        // Thin-walled closed section (Bredt): 4·Am²·t / perimeter at mid-wall.
        J: (4 * sq((B - t) * (H - t)) * t) / (2 * (B - t + H - t)),
        h: H,
        b: B,
      };
    }
    case "isec": {
      const h = spec.h * m;
      const b = spec.b * m;
      const tw = spec.tw * m;
      const tf = spec.tf * m;
      if (!(h > 0 && b > 0 && tw > 0 && tf > 0 && 2 * tf < h && tw <= b))
        return null;
      const hw = h - 2 * tf;
      const Is = (b * cube(h) - (b - tw) * cube(hw)) / 12;
      const Iw = (2 * tf * cube(b) + hw * cube(tw)) / 12;
      return {
        A: 2 * b * tf + hw * tw,
        I: { strong: Is, weak: Iw },
        Wel: { strong: Is / (h / 2), weak: Iw / (b / 2) },
        Wpl: {
          strong: b * tf * (h - tf) + (tw * sq(hw)) / 4,
          weak: (tf * sq(b)) / 2 + (hw * sq(tw)) / 4,
        },
        J: (2 * b * cube(tf) + (h - tf) * cube(tw)) / 3,
        h,
        b,
      };
    }
  }
}

/** Saint-Venant torsion constant of a solid rectangle (series approximation, < 0.5 %). */
function torsionRect(b: number, h: number): number {
  const a = Math.max(b, h);
  const c = Math.min(b, h);
  const r = c / a;
  return a * cube(c) * (1 / 3 - 0.21 * r * (1 - quart(r) / 12));
}

/** What `free` holds: from the name, as a share link has no product of inertia. */
function freeAngle(name: string, area: number): SectionProps["free"] {
  const angle = angleByName(name, area);
  if (!angle) return undefined;
  const { h, b, t, centroid, product } = angle;
  const { strong, weak } = angle.I;
  const bent = (I: number, other: number, up: 0 | 1) => {
    const lean = product / other;
    const far = [
      [0, 0],
      [b, 0],
      [b, t],
      [t, h],
      [0, h],
    ].map((at) => {
      const [x, y] = [at[1 - up] - centroid[1 - up], at[up] - centroid[up]];
      return Math.abs(y - lean * x);
    });
    return {
      I: I - product * lean,
      W: (I - product * lean) / Math.max(...far),
    };
  };
  const s = bent(strong, weak, 1);
  const w = bent(weak, strong, 0);
  return {
    I: { strong: s.I, weak: w.I },
    Wel: { strong: s.W, weak: w.W },
    angle,
  };
}

/** SI properties for any spec, or null when its inputs describe no section. */
export function sectionProps(
  spec: SectionSpec,
  units: Units,
): SectionProps | null {
  if (spec.kind === "catalog") {
    const free = freeAngle(spec.name, spec.props.A);
    return free ? { ...spec.props, free } : spec.props;
  }
  const us = unitSet(units);
  if (spec.kind === "custom") {
    const I = spec.I * us.inertia.factor;
    if (!(I > 0) || !Number.isFinite(I)) return null;
    const W =
      spec.W != null && spec.W > 0 ? spec.W * us.modulusW.factor : undefined;
    const A = spec.A != null && spec.A > 0 ? spec.A * us.area.factor : 0;
    return {
      A,
      I: { strong: I, weak: I },
      Wel: { strong: W ?? 0, weak: W ?? 0 },
    };
  }
  return parametric(spec, us.dim.factor);
}

export interface BendingSection {
  /** Second moment about the bending axis [m⁴]. */
  I: number;
  /** Elastic section modulus about it [m³]; 0 when unknown (custom without W). */
  Wel: number;
  Wpl?: number;
  /** Area [m²]; 0 when unknown, which disables self-weight. */
  A: number;
  /**
   * An angle's own second moments about the bending axis and across it, and
   * their product: `I` has its sideways bending in it.
   */
  angle?: { about: number; across: number; product: number };
}

/** The properties that bend, for the chosen axis. Custom sections have one I. */
export function bendingSection(
  props: SectionProps,
  axis: SectionAxis,
): BendingSection {
  const { free } = props;
  const { I, Wel } = free ?? props;
  return {
    I: I[axis],
    Wel: Wel[axis],
    Wpl: free ? undefined : props.Wpl?.[axis],
    A: props.A,
    ...(free && {
      angle: {
        about: free.angle.I[axis],
        across: free.angle.I[axis === "strong" ? "weak" : "strong"],
        product: free.angle.product,
      },
    }),
  };
}

/** The one a strut buckles about. A custom section may have one I only. */
export const smallestI = ({ I, free }: SectionProps): number =>
  free?.angle.Imin ?? Math.min(I.strong, I.weak || I.strong);

/** Do the two axes differ enough that offering a choice means anything? */
export const hasDistinctAxes = (props: SectionProps): boolean =>
  Math.abs(props.I.strong - props.I.weak) >
  1e-9 * Math.max(props.I.strong, props.I.weak);

/**
 * Catalogue geometry (FERS naming) → role naming. The strong axis is whichever
 * second moment is larger; for the nominally symmetric CHS/SHS the two agree to
 * the last few ulp and the choice is immaterial.
 */
export function fromCatalogGeometry(g: {
  area: number;
  i_y: number;
  i_z: number;
  j?: number;
  i_w?: number;
  wel_y?: number;
  wel_z?: number;
  wpl_y?: number;
  wpl_z?: number;
  h?: number;
  b?: number;
  i_yz?: number;
  principal_axis_angle?: number;
  geometric?: {
    wel_y?: number;
    wel_z?: number;
    wpl_y?: number;
    wpl_z?: number;
  };
}): SectionProps {
  const zStrong = g.i_z >= g.i_y;
  const pick = (y?: number, z?: number): AxisPair => ({
    strong: (zStrong ? z : y) ?? 0,
    weak: (zStrong ? y : z) ?? 0,
  });
  // An angle's top-level moduli are about its principal axes; those about its
  // legs sit under `geometric`.
  const legs = g.geometric ?? g;
  const Wpl =
    legs.wpl_y != null && legs.wpl_z != null
      ? pick(legs.wpl_y, legs.wpl_z)
      : undefined;
  // Exported as the catalogue has them, so only when the strong/weak naming
  // below leaves y and z where the catalogue put them.
  const principal =
    g.i_yz != null && g.principal_axis_angle != null && zStrong
      ? {
          i_yz: g.i_yz,
          principal_axis_angle: g.principal_axis_angle,
          wel_y: g.wel_y,
          wel_z: g.wel_z,
          wpl_y: g.wpl_y,
          wpl_z: g.wpl_z,
        }
      : undefined;
  return {
    A: g.area,
    I: pick(g.i_y, g.i_z),
    Wel: pick(legs.wel_y, legs.wel_z),
    Wpl,
    J: g.j,
    Iw: g.i_w,
    h: g.h,
    b: g.b,
    ...(principal ? { principal } : {}),
  };
}

/**
 * IPE 240, copied from src/data/steel_sections.json (a test keeps it equal), so
 * the SI default renders on the server without the catalogue.
 */
export const IPE240: SectionProps = fromCatalogGeometry({
  area: 0.00391291287293465,
  i_y: 0.0000028364635738780286,
  i_z: 0.00003893045666564367,
  j: 1.2767662657032997e-7,
  i_w: 3.6677443771999934e-8,
  wel_y: 0.00004727439289796714,
  wel_z: 0.00032442047221369725,
  wpl_y: 0.0000739349532650728,
  wpl_z: 0.00036678058323962997,
  h: 0.24,
  b: 0.12,
});

const IN = 0.0254;
const IN2 = IN * IN;
const IN3 = IN2 * IN;
const IN4 = IN3 * IN;

/**
 * W10×22, copied from src/data/steel_sections_us.json (a test keeps it equal),
 * so the US default renders without the catalogue. These are British Steel's
 * metric values (A 42.1 cm², Ix 4953 cm⁴), which the US catalogue uses wherever
 * British Steel rolls the shape.
 */
export const W10X22: SectionProps = fromCatalogGeometry({
  area: 0.00421,
  i_y: 4.74e-6,
  i_z: 4.953e-5,
  j: 1.05e-7,
  i_w: 7.35e-8,
  wel_y: 6.5e-5,
  wel_z: 0.000383,
  wpl_y: 0.0001,
  wpl_z: 0.000429,
  h: 0.258,
  b: 0.146,
});

/** IPE 300, exact catalogue values: the propped-cantilever page's default. */
export const IPE300: SectionProps = fromCatalogGeometry({
  area: 0.00538249287293962,
  i_y: 0.000006037916374311326,
  i_z: 0.00008358425112102754,
  j: 1.9920391680626774e-7,
  i_w: 1.2424924816685492e-7,
  wel_y: 0.00008050555165748433,
  wel_z: 0.0005572283408068503,
  wpl_y: 0.00012523046055763613,
  wpl_z: 0.0006285287108417889,
  h: 0.3,
  b: 0.15,
});

/**
 * W12×26, AISC tabulated (A 7.65 in², Ix 204 in⁴, Sx 33.4 in³, Zx 37.2 in³,
 * Iy 17.3 in⁴, Sy 5.34 in³, Zy 8.17 in³, J 0.300 in⁴, Cw 607 in⁶): the US
 * default of the span pages. British Steel does not roll it, so the US
 * catalogue carries these same AISC values (a test keeps them equal).
 */
export const W12X26: SectionProps = {
  A: 7.65 * IN2,
  I: { strong: 204 * IN4, weak: 17.3 * IN4 },
  Wel: { strong: 33.4 * IN3, weak: 5.34 * IN3 },
  Wpl: { strong: 37.2 * IN3, weak: 8.17 * IN3 },
  J: 0.3 * IN4,
  Iw: 607 * IN3 * IN3,
  h: 12.2 * IN,
  b: 6.49 * IN,
};

/** Shapes the tool can build from dimensions, in menu order. */
export const PARAMETRIC_KINDS: readonly SectionKind[] = [
  "rect",
  "round",
  "chs",
  "rhs",
  "isec",
];
