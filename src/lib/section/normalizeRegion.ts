/**
 * Resolves each loop's role from **nesting depth** and rewrites its winding to
 * match, so everything downstream can sum signed contributions with no
 * special-casing for holes.
 *
 * Orientation is assigned, never trusted. That is not defensive programming,
 * it is a measured requirement:
 *
 *  - `create_rhs_profile` emits its hole with the same counter-clockwise
 *    winding as the outer contour. Measured signed areas for RHS 200x100x8 are
 *    +2.0000e-2 and +1.5456e-2, so summing them gives 3.546e-2 m² against the
 *    true 4.544e-3 m² — a 7.8× error.
 *  - `create_angle_profile` and the cold-formed generators emit their outer
 *    loop clockwise.
 *  - DXF imports and hand-drawn outlines have arbitrary winding by nature.
 *
 * Even-odd depth is also the rule the 3D renderer already implies, where each
 * `moveTo` after the first pushes a `THREE.Path` onto `shape.holes`.
 */

import {
  bboxDiagonal,
  loopSignedArea,
  pointInPolygon,
  polygoniseSegs,
  regionBBox,
  reverseSegs,
} from "./geometry";
import type { Loop, Pt, Region, Seg } from "./types";

/** Sagitta used only for containment tests — never for property integrals. */
const CONTAINMENT_SAGITTA_REL = 1e-4;

/**
 * A point that lies essentially ON the loop. Loops in a valid section do not
 * intersect, so any point of loop B is inside loop A exactly when B is nested
 * in A.
 *
 * It must be the midpoint of two **adjacent** vertices, not of two distant
 * ones. Averaging opposite points of a circular loop yields its centre, and
 * for a CHS annulus that centre lies inside the hole — so the outer loop would
 * be classified as nested and the whole region inverted. Midway along one
 * chord also avoids landing exactly on another loop's vertex, which a bare
 * vertex sometimes does when two loops share a construction coordinate.
 */
function representativePoint(pts: Pt[]): Pt {
  if (pts.length < 2) return pts[0] ?? { y: 0, z: 0 };
  const a = pts[0]!;
  const b = pts[1]!;
  return { y: (a.y + b.y) / 2, z: (a.z + b.z) / 2 };
}

/**
 * Builds a normalised region from raw loops.
 *
 * Loops enclosing no meaningful area are dropped: a duplicated point or a
 * doubled-back spur would otherwise contribute a zero-area loop whose winding
 * sign is pure noise.
 */
export function normalizeRegion(rawLoops: Seg[][]): Region {
  // One segment is enough: a full circle is a single `arcTo` sweeping 2π, and
  // that is exactly how `create_chs_profile` writes both of its contours.
  // Loops that genuinely enclose nothing are removed by the area floor below,
  // which is the correct test — segment count is not.
  const candidates = rawLoops.filter((segs) => segs.length >= 1);
  if (!candidates.length) return { loops: [] };

  // A provisional region, only so we can size the containment tolerance.
  const provisional: Region = {
    loops: candidates.map((segs) => ({ segs, role: "solid" as const })),
  };
  const diag = bboxDiagonal(regionBBox(provisional));
  const sagitta = Math.max(diag * CONTAINMENT_SAGITTA_REL, Number.MIN_VALUE);
  const areaFloor = diag * diag * 1e-12;

  const polys = candidates.map((segs) => polygoniseSegs(segs, sagitta));
  const kept: number[] = [];
  for (let i = 0; i < candidates.length; i++) {
    if (Math.abs(loopSignedArea(candidates[i]!)) > areaFloor) kept.push(i);
  }

  const loops: Loop[] = kept.map((i) => {
    const probe = representativePoint(polys[i]!);
    let depth = 0;
    for (const j of kept) {
      if (j === i) continue;
      if (pointInPolygon(probe, polys[j]!)) depth++;
    }
    const role = depth % 2 === 0 ? "solid" : "hole";

    // Rewrite the winding to match the role: solids counter-clockwise
    // (positive signed area), holes clockwise (negative).
    const signed = loopSignedArea(candidates[i]!);
    const wantPositive = role === "solid";
    const segs =
      signed >= 0 === wantPositive
        ? candidates[i]!
        : reverseSegs(candidates[i]!);
    return { segs, role };
  });

  return { loops };
}
