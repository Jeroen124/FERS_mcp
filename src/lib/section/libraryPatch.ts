import {
  getSteelSection,
  type SteelSectionGeometry,
} from "~/lib/steelSections";
import type { Section } from "~/types";
import type FERS from "~/types/extendedFERS";

import { sameNumbers } from "./catalogueOutline";
import { sectionToModelUnits } from "./modelUnits";
import { libraryProfile } from "./profile";

/**
 * Catalog geometry → Section fields, in the units `data` stores (null: SI).
 * Only the properties the library actually carries are written; the
 * id/name/material of the target section are preserved by the caller.
 */
export function libraryGeometryPatch(
  name: string,
  data: FERS | null,
  picked?: SteelSectionGeometry,
): Partial<Section> | null {
  // The US catalogue is not in the EN + UK index: a pick from it brings its own.
  const geom = getSteelSection(name) ?? picked;
  if (!geom) return null;
  return sectionToModelUnits(
    {
      area: geom.area,
      i_y: geom.i_y,
      i_z: geom.i_z,
      j: geom.j,
      h: geom.h ?? null,
      b: geom.b ?? null,
      i_w: geom.i_w ?? null,
      a_sy: geom.a_sy ?? null,
      a_sz: geom.a_sz ?? null,
      wel_y: geom.wel_y ?? null,
      wel_z: geom.wel_z ?? null,
      wpl_y: geom.wpl_y ?? null,
      wpl_z: geom.wpl_z ?? null,
      y_s: geom.y_s ?? null,
      z_s: geom.z_s ?? null,
      wagner_coeff: geom.wagner_coeff ?? null,
      // An angle's principal axes. Written as null for every other section, so
      // re-picking a row that was an angle does not keep its old pair.
      i_yz: geom.i_yz ?? null,
      principal_axis_angle: geom.principal_axis_angle ?? null,
      // Buckling curves: without them the solver takes b for every axis.
      ec3: geom.ec3 ?? null,
      // Plate thicknesses, which the EN 1993-1-1 and AISC 360 checks classify from.
      profile: libraryProfile(
        name,
        geom as Parameters<typeof libraryProfile>[1],
      ),
    },
    data,
  );
}

/** A section in metres with a library section's name and numbers, as a pick of it. */
export function asPicked(
  section: Section,
  picked?: SteelSectionGeometry,
): Section {
  const patch = libraryGeometryPatch(section.name, null, picked);
  return patch && sameNumbers(section, patch as Section, 1, 1e-3)
    ? { ...section, ...patch }
    : section;
}
