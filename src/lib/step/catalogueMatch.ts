// A CAD body carries no section name the importer can trust, so the outline
// is matched to the catalogue by its numbers. Its exact section is known, so a
// near miss (60x40x3.2 against the library's 60x40x3: 5.6 % less area) keeps
// the outline and its exact numbers instead of a wrong catalogue name. The
// library's own areas come from a polygon, 1e-4 to 3e-4 off the exact ones.

import { areaAndCentroid, secondMoments } from "~/lib/ifc/profileGeometry";
import type { IfcProfile } from "~/lib/ifc/types";
import { steelSectionEntries } from "~/lib/steelSections";

/** Largest relative miss in area and in either I. */
export const MATCH_TOL = 0.01;

const rel = (a: number, b: number) =>
  Math.abs(a - b) / Math.max(Math.abs(a), Math.abs(b), 1e-30);

function closest(
  profile: IfcProfile,
  areaTol: number,
  iTol: number,
): string | null {
  const { area } = areaAndCentroid(profile.loops);
  const { ixx, iyy } = secondMoments(profile.loops);
  const tol = (v: number) => Math.max(0.002, 0.01 * v);
  let best: { name: string; score: number } | null = null;
  for (const e of steelSectionEntries()) {
    const g = e.geometry;
    if (g.h == null || g.b == null) continue;
    if (Math.abs(g.h - profile.h) > tol(profile.h)) continue;
    if (Math.abs(g.b - profile.b) > tol(profile.b)) continue;
    const da = rel(area, g.area);
    const di = Math.max(rel(ixx, g.i_z), rel(iyy, g.i_y));
    if (da > areaTol || di > iTol) continue;
    const score = da + di;
    if (!best || score < best.score) best = { name: e.name, score };
  }
  return best?.name ?? null;
}

export const nearestCatalogueName = (profile: IfcProfile) =>
  closest(profile, MATCH_TOL, MATCH_TOL);

/**
 * The catalogue section an outline is nearest to, by the IFC converter's
 * looser rule (area 6 %, I 8 %: a section drawn without its root radii): a
 * name to read the outline by, not numbers to use.
 */
export const nearbyCatalogueName = (profile: IfcProfile) =>
  closest(profile, 0.06, 0.08);
