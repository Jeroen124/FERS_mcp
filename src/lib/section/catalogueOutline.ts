/**
 * The real outline of a catalogue section, for the 3D viewer.
 *
 * A section picked from the library carries properties only, so the viewer
 * drew it as an h×b box. Its outline can be rebuilt from the dimension tables,
 * but it is drawn only while the section's stored area and second moments
 * still match the catalogue: someone who typed over an IPE300's numbers is no
 * longer solving an IPE300, and the picture must not say otherwise. The 2D
 * calculator keeps the same rule (`calculator2d/iso/sectionOutline.ts`).
 */

import { squareCornerTube } from "~/lib/sectionNames";
import { getSteelSection, steelSectionName } from "~/lib/steelSections";
import type { Section, ShapeCommand } from "~/types";

import { regionFromCommands } from "./computeSection";
import { computeGeometric } from "./geometricProperties";
import { buildFromCatalogueName } from "./templates";

export interface CatalogueOutline {
  /** SI metres, centred the way the generator centres it. */
  commands: ShapeCommand[];
  /**
   * Of this outline, in metres. Not read from the catalogue, whose
   * `centroid_y`/`centroid_z` are transposed for mono-symmetric sections.
   */
  centroid: { y: number; z: number };
}

const TOL = 0.01;

const agrees = (
  a: number | null | undefined,
  b: number | null | undefined,
  tolerance: number,
) =>
  a != null &&
  b != null &&
  b !== 0 &&
  Math.abs(a - b) / Math.abs(b) < tolerance;

/** Whether a section, in the model's units, still has a shape's numbers, in metres. */
export function sameNumbers(
  section: Pick<Section, "area" | "i_y" | "i_z">,
  shape: { area: number; i_y: number; i_z: number },
  metresPerUnit: number,
  tolerance = TOL,
): boolean {
  const s2 = metresPerUnit * metresPerUnit;
  const s4 = s2 * s2;
  return (
    agrees(section.area * s2, shape.area, tolerance) &&
    agrees(section.i_y * s4, shape.i_y, tolerance) &&
    agrees(section.i_z * s4, shape.i_z, tolerance)
  );
}

const cache = new Map<string, CatalogueOutline | null>();

function outlineFor(canonical: string): CatalogueOutline | null {
  if (cache.has(canonical)) return cache.get(canonical)!;
  let out: CatalogueOutline | null = null;
  const commands = buildFromCatalogueName(canonical);
  if (commands) {
    try {
      const g = computeGeometric(regionFromCommands(commands));
      out = { commands, centroid: { y: g.centroid_y, z: g.centroid_z } };
    } catch {
      out = null;
    }
  }
  cache.set(canonical, out);
  return out;
}

/**
 * @param metresPerUnit  the model's length unit in metres (`lengthScale` in
 *   the viewer); section properties are stored in model units.
 */
export function catalogueOutline(
  section: Pick<Section, "name" | "area" | "i_y" | "i_z">,
  metresPerUnit = 1,
): CatalogueOutline | null {
  if (!section.name) return null;
  const canonical = steelSectionName(section.name);
  const lib = canonical ? getSteelSection(canonical) : null;
  if (!canonical || !lib) return null;
  const matches = (g: { area: number; i_y: number; i_z: number }) =>
    sameNumbers(section, g, metresPerUnit);
  // A tube saved before its corners were rounded is still that tube.
  const square = squareCornerTube(canonical);
  if (!matches(lib) && !(square && matches(square))) return null;
  return outlineFor(canonical);
}
