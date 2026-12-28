/**
 * Computed properties → the solver's `Section` shape.
 *
 * The single point of contact with `src/types/models/Section.ts`, so the axis
 * and paired-axis naming rules in `conventions.ts` are applied exactly once.
 *
 * Two things this does that `libraryGeometryPatch`
 * (`src/components/fers/Tablebar/Sections.tsx`) does not, and which are the
 * reason the creator exists:
 *
 *  - It emits `centroid_y` / `centroid_z` computed from **this** outline, so
 *    they are self-consistent with the shape path by construction. The shipped
 *    catalogue has those two transposed for every mono-symmetric section
 *    (measured: the UPE180 outline carries its offset in z while
 *    `steel_sections.json` stores that magnitude in `centroid_y`), and they
 *    drive the viewer's extrusion offset at `ShapeUtils.ts:266-268`.
 *  - It emits `i_yz` and `principal_axis_angle` computed from this outline,
 *    which an asymmetric custom section genuinely needs, always as a pair: an
 *    angle alone would make the solver rotate the section.
 */

import type { Section, ShapeCommand } from "~/types";

import type { FullProps } from "./computeSection";
import type { ExactProps } from "./computeSection";
import { PRINCIPAL_ANGLE_TOL_REL } from "./conventions";
import { outlineProfile } from "./outlineProfile";

function orNull(v: number | undefined): number | null {
  return v == null || !Number.isFinite(v) ? null : v;
}

export type SectionPatch = Omit<
  Section,
  "id" | "material" | "name" | "shape_path"
>;

/**
 * Builds the geometric half of a `Section`. `id`, `material`, `name` and
 * `shape_path` stay with the caller, which owns model identity, and so does
 * dropping `profile` for a material that is not steel.
 *
 * @param commands  The outline `p` was computed from.
 */
export function toSectionPatch(
  p: ExactProps | FullProps,
  commands: readonly ShapeCommand[],
): SectionPatch {
  const w = p as Partial<FullProps>;
  // Relative, as the solver tests it: an absolute floor sits barely below the
  // product of inertia of the smallest catalogue angle.
  const turned =
    Math.abs(p.i_yz) >
    PRINCIPAL_ANGLE_TOL_REL * Math.max(Math.abs(p.i_y), Math.abs(p.i_z));
  // A turned section is bent about its principal axes, and the solver reads
  // its moduli and shear areas about them too. These are about the leg axes,
  // so they are left out rather than misread.
  const legAxis = <T>(v: T): T | null => (turned ? null : v);
  return {
    area: p.area,
    i_y: p.i_y,
    i_z: p.i_z,
    // The solver requires `j`. Until the warping solve has run there is no
    // honest value for it, so callers must supply warping results before
    // committing a section to a model.
    j: w.j ?? 0,
    h: p.h,
    b: p.b,
    i_yz: turned ? p.i_yz : null,
    principal_axis_angle: turned ? p.principal_axis_angle : null,
    centroid_y: p.centroid_y,
    centroid_z: p.centroid_z,
    wel_y: legAxis(p.wel_y),
    wel_z: legAxis(p.wel_z),
    wpl_y: legAxis(p.wpl_y),
    wpl_z: legAxis(p.wpl_z),
    i_w: orNull(w.i_w),
    y_s: orNull(w.y_s),
    z_s: orNull(w.z_s),
    a_sy: legAxis(orNull(w.a_sy)),
    a_sz: legAxis(orNull(w.a_sz)),
    wagner_coeff: orNull(w.wagner_coeff),
    profile: outlineProfile(commands),
  };
}

/** True when the patch carries everything the solver needs for a full analysis. */
export function isAnalysisReady(p: Partial<FullProps>): boolean {
  return (
    Number.isFinite(p.area) &&
    Number.isFinite(p.i_y) &&
    Number.isFinite(p.i_z) &&
    Number.isFinite(p.j) &&
    (p.j ?? 0) > 0
  );
}
