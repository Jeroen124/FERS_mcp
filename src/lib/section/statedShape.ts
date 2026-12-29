/**
 * The shape of a section that has no outline and no name the library knows: one
 * made in a chat, an American shape in the browser, or one written by hand. It
 * is rebuilt from the depth, the width and the plates the section states
 * (`profile`); a solid bar states none and is told by its area.
 *
 * As with a library section it counts only while it has the section's own area
 * and second moments (`catalogueOutline.ts`); otherwise this gives null.
 */

import type { Section, ShapeCommand } from "~/types";

import {
  catalogueOutline,
  sameNumbers,
  type CatalogueOutline,
} from "./catalogueOutline";
import { regionFromCommands } from "./computeSection";
import { computeGeometric } from "./geometricProperties";
import { buildFromDimensions, type SectionDimensions } from "./templates";

type Stated = Pick<
  Section,
  "name" | "h" | "b" | "area" | "i_y" | "i_z" | "profile"
>;

export interface StatedShape {
  dims: SectionDimensions;
  /** SI metres, centred on the centroid. */
  commands: ShapeCommand[];
}

// The American tables round: a pipe's area is up to 3.4 % off its own plates.
const TOLERANCE = 0.04;

/**
 * The outer radius of a tube that states none, from what its corners lack:
 * (4 − π)(r² − (r − t)²). The American tables leave it out.
 */
function tubeRadius(h: number, b: number, t: number, area: number): number {
  const lack = (2 * t * (h + b - 2 * t) - area) / (4 - Math.PI);
  if (lack < 1e-6 * area) return 0;
  return lack < t * t ? Math.sqrt(lack) : (lack + t * t) / (2 * t);
}

function shapeOf(section: Stated, metresPerUnit: number): StatedShape | null {
  const m = (v: number | null | undefined) => (v ?? 0) * metresPerUnit;
  const { profile } = section;
  const h = m(section.h);
  const b = m(section.b);
  const t_f = m(profile?.t_f);
  const t_w = m(profile?.t_w);
  const area = section.area * metresPerUnit ** 2;
  const of = (dims: SectionDimensions): StatedShape => ({
    dims,
    commands: buildFromDimensions(dims),
  });
  switch (profile?.kind) {
    case "IShape":
      return of({ kind: "i", h, b, t_w, t_f, r: m(profile.r) });
    case "RectHollow": {
      if (t_f && t_f !== t_w) return null;
      const r_out = m(profile.r) || tubeRadius(h, b, t_w, area);
      return of({ kind: "rhs", h, b, t: t_w, r_out });
    }
    case "RoundHollow":
      return of({ kind: "chs", d: h, t: t_w });
    default:
      // A round bar fills 79 % of h × b.
      return area < 0.9 * h * b
        ? of({ kind: "round", d: h })
        : of({ kind: "rect", h, b });
  }
}

/** @param metresPerUnit  the model's length unit in metres. */
export function statedShape(
  section: Stated,
  metresPerUnit = 1,
): StatedShape | null {
  if (!section.h || !section.b) return null;
  try {
    const shape = shapeOf(section, metresPerUnit);
    if (!shape) return null;
    const made = computeGeometric(regionFromCommands(shape.commands));
    return sameNumbers(section, made, metresPerUnit, TOLERANCE) ? shape : null;
  } catch {
    // Plates that do not fit in the depth or the width.
    return null;
  }
}

/** The outline of a section that has no `shape_path`, while its numbers fit it. */
export function impliedOutline(
  section: Stated,
  metresPerUnit = 1,
): CatalogueOutline | null {
  const library = catalogueOutline(section, metresPerUnit);
  if (library) return library;
  const stated = statedShape(section, metresPerUnit);
  return stated && { commands: stated.commands, centroid: { y: 0, z: 0 } };
}
