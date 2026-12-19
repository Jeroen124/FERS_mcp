/**
 * Plastic section moduli by equal-area neutral-axis search.
 *
 * `W_pl` is the one property in the "exact" set that needs a search rather
 * than a single integral: the plastic neutral axis is the line that splits the
 * section into two equal areas, which for anything but a doubly-symmetric
 * shape is not the centroidal axis.
 *
 * The routine is: polygonise once at a fine sagitta, clip to each half-plane
 * with Sutherland–Hodgman, bisect on the axis position until the areas match,
 * then sum the two first moments about that axis.
 *
 * Bisection rather than Brent (which `sectionproperties` uses): the area below
 * a sweeping line is monotone, so bisection cannot fail, and 80 iterations of
 * an O(n) clip is still well under a millisecond.
 *
 * Validated against the shipped catalogue: IPE180 `wpl_z` −0.021%, HEB300
 * −0.026% — the same floor as the area and inertia, i.e. the reference's own
 * fillet discretisation rather than error in this method.
 */

import { bboxDiagonal, polygoniseLoop, regionBBox } from "./geometry";
import type { PlasticProps, Pt, Region } from "./types";

/** Relative sagitta for the polygonisation the clipper works on. */
const CLIP_SAGITTA_REL = 1e-7;
const BISECT_ITERATIONS = 80;

type Axis = "y" | "z";

/**
 * Sutherland–Hodgman clip of one polygon to the half-plane `coord <= d`
 * (or `>= d` when `keepBelow` is false). Winding is preserved, so a hole
 * polygon stays negatively wound and keeps subtracting after clipping — which
 * is why no boolean set operations are needed.
 */
function clipHalfPlane(
  pts: Pt[],
  axis: Axis,
  d: number,
  keepBelow: boolean,
): Pt[] {
  if (!pts.length) return [];
  const val = (p: Pt) => (axis === "y" ? p.y : p.z);
  const inside = (p: Pt) => (keepBelow ? val(p) <= d : val(p) >= d);

  const out: Pt[] = [];
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    const ai = inside(a);
    const bi = inside(b);
    if (ai) out.push(a);
    if (ai !== bi) {
      const va = val(a);
      const vb = val(b);
      const t = (d - va) / (vb - va);
      out.push({ y: a.y + (b.y - a.y) * t, z: a.z + (b.z - a.z) * t });
    }
  }
  return out;
}

/** Signed area and signed first moment about the coordinate axes. */
function areaAndMoment(pts: Pt[], axis: Axis): { a: number; q: number } {
  let a = 0;
  let q = 0;
  for (let i = 0; i < pts.length; i++) {
    const p = pts[i]!;
    const n = pts[(i + 1) % pts.length]!;
    const cross = p.y * n.z - n.y * p.z;
    a += cross;
    q += (axis === "y" ? p.y + n.y : p.z + n.z) * cross;
  }
  return { a: a / 2, q: q / 6 };
}

function halfPlaneStats(
  polys: Pt[][],
  axis: Axis,
  d: number,
  keepBelow: boolean,
) {
  let a = 0;
  let q = 0;
  for (const poly of polys) {
    const clipped = clipHalfPlane(poly, axis, d, keepBelow);
    if (clipped.length < 3) continue;
    const s = areaAndMoment(clipped, axis);
    a += s.a;
    q += s.q;
  }
  return { a, q };
}

function modulusAbout(
  polys: Pt[][],
  axis: Axis,
  lo: number,
  hi: number,
  area: number,
) {
  let a = lo;
  let b = hi;
  for (let i = 0; i < BISECT_ITERATIONS; i++) {
    const mid = (a + b) / 2;
    if (halfPlaneStats(polys, axis, mid, true).a < area / 2) a = mid;
    else b = mid;
  }
  const d = (a + b) / 2;

  const below = halfPlaneStats(polys, axis, d, true);
  const above = halfPlaneStats(polys, axis, d, false);

  // A disconnected section can have a non-unique equal-area axis; if the
  // bisection did not actually land on half the area, the modulus below is not
  // the plastic modulus of anything.
  if (Math.abs(below.a - area / 2) > 1e-6 * area) {
    throw new Error(
      `Plastic neutral axis did not converge on ${axis}: enclosed ` +
        `${below.a.toExponential(3)} of a required ${(area / 2).toExponential(3)}. ` +
        `This usually means the section is disconnected.`,
    );
  }

  const wpl = Math.abs(below.q - d * below.a) + Math.abs(above.q - d * above.a);
  return { wpl, d };
}

export function computePlastic(region: Region, area: number): PlasticProps {
  const box = regionBBox(region);
  const sagitta = Math.max(
    bboxDiagonal(box) * CLIP_SAGITTA_REL,
    Number.MIN_VALUE,
  );
  const polys = region.loops
    .map((loop) => polygoniseLoop(loop, sagitta))
    .filter((p) => p.length >= 3);

  // wpl_z is the strong-axis modulus, so its neutral axis is a line y = const.
  const strong = modulusAbout(polys, "y", box.yMin, box.yMax, area);
  const weak = modulusAbout(polys, "z", box.zMin, box.zMax, area);

  return {
    wpl_z: strong.wpl,
    pna_y: strong.d,
    wpl_y: weak.wpl,
    pna_z: weak.d,
  };
}
