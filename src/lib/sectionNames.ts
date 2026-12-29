// src/lib/sectionNames.ts
// Section-name and geometry helpers that need no catalogue data. Kept apart from
// ~/lib/steelSections, whose module-level JSON import drags every catalogue into
// whatever chunk touches it — importing a name helper must not cost 300 KB.

import type { Ec3SectionParams } from "~/types/models/Ec3SectionParams";

/**
 * en: EN 10365 / EN 10210 / EN 10219 (computed by FERS_core from the dimensions)
 * uk: British Steel UB, UC, PFC (datasheet values)
 * us: British Steel ASTM W, HP (datasheet values; picker-only, lazy)
 */
export type CatalogId = "en" | "uk" | "us";

export interface SteelSectionGeometry {
  area: number;
  i_y: number;
  i_z: number;
  j: number;
  h?: number;
  b?: number;
  i_w?: number;
  a_sy?: number;
  a_sz?: number;
  // Elastic/plastic section moduli + shear-centre/warping terms — needed for the
  // EN 1993-1-1 (EC3) member check. Present for all exported named sections.
  wel_y?: number;
  wel_z?: number;
  wpl_y?: number;
  wpl_z?: number;
  y_s?: number;
  z_s?: number;
  wagner_coeff?: number;
  /**
   * Angles only: the centroidal product of inertia (m⁴) and the principal-axis
   * angle (degrees, local y toward z) the solver checks it against. They travel
   * together or not at all: without them the solver takes the centroidal i_y/i_z
   * as principal, and an L 100x100x10 buckles about 177 cm⁴ instead of 73 cm⁴.
   * With them, wel/wpl and a_sy/a_sz above are about the principal axes, which is
   * how the solver reads them for such a section.
   */
  i_yz?: number;
  principal_axis_angle?: number;
  /**
   * Angles only: wel/wpl and a_sy/a_sz about the leg axes, for a tool that bends
   * the section in one plane about a member axis (the beam calculator).
   */
  geometric?: Pick<
    SteelSectionGeometry,
    "wel_y" | "wel_z" | "wpl_y" | "wpl_z" | "a_sy" | "a_sz"
  >;
  /**
   * EN 1993-1-1 buckling curves (and the class, for a class 4 section), from
   * FERS_core. Without it the solver takes curve b for everything, which is
   * unconservative for a channel or a cold-formed hollow section (c).
   */
  ec3?: Ec3SectionParams;
  /** EN hollow sections: "EN 10210-2" (hot-finished) or "EN 10219-2" (cold-formed). */
  standard?: string;
  // UK and US catalogues only: the datasheet's mass (kg/m) and plate dimensions (m).
  mass?: number;
  t_w?: number;
  t_f?: number;
  r?: number;
  /** PFC: back of web to centroid (m). */
  c_y?: number;
}

/**
 * Key for searching and comparing names. Folds the ways the same section gets
 * written:
 *   - spacing        — I/H families are unspaced ("IPE400"), hollow, angle and
 *                      UK families are spaced ("CHS 114.3x3.6", "UB 457x191x67")
 *   - "×" and "*"    — the shipped presets literally use U+00D7 ("Rect 100×200")
 *   - decimal comma  — European keyboards produce "CHS 114,3x3.6"
 *   - a trailing "*" — the ASTM datasheet's non-ASTM-weight marker ("W8X8X76*"),
 *                      dropped before "*" is read as "x"
 * Keep in step with `_norm` in FERS_core's steel_sections_en.py.
 */
export function normalizeSectionName(s: string): string {
  return s
    .trim()
    .toUpperCase()
    .replace(/\*+$/, "")
    .replace(/[\s_]+/g, "")
    .replace(/[×*]/g, "X")
    .replace(/,/g, ".");
}

const SERIAL_FIRST = /^(\d+X\d+X[\d.]+)(UKB|UKC|UKPFC|UB|UC|PFC)$/;
// A bare trade name too, so a search for "ukb 457" finds the UB rows.
const UK_ALIAS = /^(UKB|UKC|UKPFC)(?=\d|$)/;
const UK_FAMILY: Record<string, string> = {
  UKB: "UB",
  UKC: "UC",
  UKPFC: "PFC",
};

/**
 * A normalised key rewritten to the UK catalogue's own spelling: UKB/UKC/UKPFC
 * (the trade names) become UB/UC/PFC, and serial-first "457X191X67UB" becomes
 * "UB457X191X67". Any other key comes back unchanged.
 */
export function aliasSectionKey(key: string): string {
  const serial = SERIAL_FIRST.exec(key);
  const k = serial ? serial[2]! + serial[1]! : key;
  const alias = UK_ALIAS.exec(k);
  return alias ? UK_FAMILY[alias[1]!]! + k.slice(alias[1]!.length) : k;
}

const SQUARE_SHORT = /^SHS([\d.]+)X([\d.]+)$/;

/**
 * A square tube by one side, "SHS40X3", as its full key "SHS40X40X3". For a lookup,
 * not for a search: there "SHS40X40" is a size without its wall.
 */
export function squareTubeKey(key: string): string {
  return key.replace(SQUARE_SHORT, "SHS$1X$1X$2");
}

/** Leading alpha run of a name: "IPE400" → "IPE", "CHS 114.3x3.6" → "CHS". */
export function sectionFamily(name: string): string {
  return (/^[A-Za-z]+/.exec(name)?.[0] ?? name).toUpperCase();
}

/**
 * Does this geometry carry what an EN 1993-1-1 member check needs?
 *
 * True for every exported catalogue section — it guards hand-made and imported
 * sections, not the catalogue. Do not read it as the reason any curated UI list
 * is short.
 */
export function isEc3Capable(
  g: SteelSectionGeometry | null | undefined,
): boolean {
  return g != null && g.wpl_z != null && g.i_w != null;
}

/**
 * In-plane second moment for a model that carries only one.
 *
 * Take max/min rather than naming an axis. It is tempting to write "i_z is the
 * strong axis" — true for every I, H, U and RHS — but measured over the whole
 * EN catalogue **123 sections have i_z < i_y**. They are the nominally symmetric
 * ones (CHS, SHS, square L), where `sectionproperties` integrates the two axes
 * numerically and lands a few ULP apart. Hard-coding the axis would silently
 * pick the weak one for those; max/min cannot.
 */
export function strongAxisInertia(
  g: Pick<SteelSectionGeometry, "i_y" | "i_z">,
): number {
  return Math.max(g.i_y, g.i_z);
}

export function weakAxisInertia(
  g: Pick<SteelSectionGeometry, "i_y" | "i_z">,
): number {
  return Math.min(g.i_y, g.i_z);
}

/**
 * An EN SHS or RHS (catalogue spelling) as the library held it until FERS 0.2.77,
 * with square corners: a model saved before then, or an IFC file that draws no
 * corner radii, carries these numbers for the same tube. Null for other names.
 */
export function squareCornerTube(
  name: string,
): Pick<SteelSectionGeometry, "area" | "i_y" | "i_z"> | null {
  const m = /^[RS]HS (\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)x(\d+(?:\.\d+)?)$/.exec(
    name,
  );
  if (!m) return null;
  const [h, b, t] = m.slice(1).map((v) => Number(v) / 1000) as [
    number,
    number,
    number,
  ];
  const hi = h - 2 * t;
  const bi = b - 2 * t;
  return {
    area: h * b - hi * bi,
    i_y: (h * b ** 3 - hi * bi ** 3) / 12,
    i_z: (b * h ** 3 - bi * hi ** 3) / 12,
  };
}

/**
 * Are the two principal second moments the same section property, so that
 * offering a strong/weak choice would be meaningless?
 *
 * Relative tolerance, not equality: only 13 of the EN 536 are bit-identical,
 * while 266 (all CHS, all SHS, 47 of 68 L) agree to well within 1e-9 and are
 * symmetric in every sense that matters to a user.
 */
export function isSymmetricSection(g: SteelSectionGeometry): boolean {
  const hi = Math.max(g.i_y, g.i_z);
  if (hi === 0) return true;
  return Math.abs(g.i_z - g.i_y) / hi < 1e-9;
}
