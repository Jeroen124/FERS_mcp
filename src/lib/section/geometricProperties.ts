/**
 * Exact geometric properties of a cross-section, by Green's theorem on the
 * analytic boundary. No mesh, no polygonisation, no tolerance knob.
 *
 * Every property here is a boundary integral of the form
 *
 *     ∬ f dA = 1/(deg(f) + 2) · ∮ f(y,z) · (y·z' − z·y') dt
 *
 * so one quadrature loop (see `quadrature.ts`) produces all six moments at
 * once. The homogeneity factor is 1/2 for f = 1, 1/3 for degree 1, 1/4 for
 * degree 2 — verified against the unit square, where the three give 1, 1/2 and
 * 1/3 respectively.
 *
 * Measured against the shipped catalogue for IPE180: area −0.018%, i_z
 * −0.021%, i_y −0.002%. Refining the arc sampling drives those to a *floor*
 * rather than to zero, because the reference itself polygonises its fillets at
 * `n_r=16`. See `conventions.ts` for the axis rules.
 */

import { PRINCIPAL_ANGLE_TOL_REL } from "./conventions";
import { regionBBox } from "./geometry";
import { sampleSeg } from "./quadrature";
import type { AreaMoments, GeometricProps, Region } from "./types";

/**
 * Raw moments about the coordinate origin. Holes contribute negatively
 * because `normalizeRegion` has already given them clockwise winding, so no
 * role check is needed here.
 */
export function areaMoments(region: Region): AreaMoments {
  let area = 0;
  let qy = 0;
  let qz = 0;
  let iyy0 = 0;
  let izz0 = 0;
  let iyz0 = 0;

  for (const loop of region.loops) {
    for (const seg of loop.segs) {
      for (const s of sampleSeg(seg)) {
        const wj = s.w * s.jac;
        area += wj;
        qy += wj * s.y;
        qz += wj * s.z;
        izz0 += wj * s.y * s.y;
        iyy0 += wj * s.z * s.z;
        iyz0 += wj * s.y * s.z;
      }
    }
  }

  return {
    area: area / 2,
    qy: qy / 3,
    qz: qz / 3,
    iyy0: iyy0 / 4,
    izz0: izz0 / 4,
    iyz0: iyz0 / 4,
  };
}

/**
 * Full exact property set. Throws on a degenerate region rather than
 * returning a plausible-looking number — a zero or negative area means the
 * loops were mis-oriented or the outline is not a real section, and every
 * downstream quantity would be meaningless.
 */
export function computeGeometric(region: Region): GeometricProps {
  const m = areaMoments(region);

  if (!(m.area > 0) || !Number.isFinite(m.area)) {
    throw new Error(
      `Section outline encloses no positive area (got ${m.area}). ` +
        `Check that the loops are closed and that holes lie inside a solid.`,
    );
  }

  const centroid_y = m.qy / m.area;
  const centroid_z = m.qz / m.area;

  // Parallel-axis transfer to the centroid.
  const i_z = m.izz0 - m.area * centroid_y * centroid_y;
  const i_y = m.iyy0 - m.area * centroid_z * centroid_z;
  const i_yz = m.iyz0 - m.area * centroid_y * centroid_z;

  // Principal axes, mirroring sectionproperties/post/post.py:280-288 with
  // ixx→i_z, iyy→i_y, ixy→i_yz so fixture comparisons are direct.
  const avg = (i_z + i_y) / 2;
  const delta = Math.hypot((i_z - i_y) / 2, i_yz);
  const i_11 = avg + delta;
  const i_22 = avg - delta;

  // The angle as the solver and the catalogue read it: from local y toward z to
  // the major principal axis, θ = ½·atan2(−2·I_yz, I_y − I_z). sectionproperties'
  // φ (major axis from z toward y) is 90° − θ, which the solver refuses for an
  // unequal angle. Without a product of inertia the local axes are already the
  // principal ones and there is no angle: atan2 would only name the stronger of
  // y and z, or turn rounding noise into a direction.
  const turned =
    Math.abs(i_yz) >
    PRINCIPAL_ANGLE_TOL_REL * Math.max(Math.abs(i_y), Math.abs(i_z));
  const principal_axis_angle = turned
    ? (0.5 * Math.atan2(-2 * i_yz, i_y - i_z) * 180) / Math.PI
    : 0;

  // Elastic moduli from the true extreme fibres. `regionBBox` includes arc
  // extrema, not just segment endpoints.
  const box = regionBBox(region);
  const cy = Math.max(
    Math.abs(box.yMax - centroid_y),
    Math.abs(centroid_y - box.yMin),
  );
  const cz = Math.max(
    Math.abs(box.zMax - centroid_z),
    Math.abs(centroid_z - box.zMin),
  );

  return {
    area: m.area,
    centroid_y,
    centroid_z,
    i_y,
    i_z,
    i_yz,
    i_11,
    i_22,
    principal_axis_angle,
    wel_z: cy > 0 ? i_z / cy : 0,
    wel_y: cz > 0 ? i_y / cz : 0,
    h: box.yMax - box.yMin,
    b: box.zMax - box.zMin,
  };
}
