/**
 * Six-node quadratic triangle: shape functions, global derivatives and the
 * integration rule used by the warping solve.
 *
 * Elements are straight-sided, so the area coordinates are linear in (y, z)
 * and the Jacobian is constant over the element. That collapses the usual
 * isoparametric machinery to a handful of terms and makes the derivatives
 * exact rather than sampled — worth doing, because a subtle Jacobian bug here
 * is one of the hardest kinds to spot downstream.
 *
 * Node order matches sectionproperties (`analysis/fea.py`): corners 0, 1, 2
 * then mid(0,1), mid(1,2), mid(2,0). Keeping the same order means a
 * discrepancy against the fixture can only be physics, never bookkeeping.
 */

/**
 * Six-point, degree-4 rule. Degree 4 rather than the cheaper degree-3 rule
 * because the warping constant integrates ω², which is quartic once ω is
 * interpolated quadratically. The degree-3 alternative also carries a negative
 * weight, which this avoids.
 */
const A1 = 0.445948490915965;
const B1 = 0.10810301816807;
const A2 = 0.091576213509771;
const B2 = 0.816847572980459;
const W1 = 0.223381589678011;
const W2 = 0.109951743655322;

export const GAUSS: readonly {
  L: readonly [number, number, number];
  w: number;
}[] = [
  { L: [B1, A1, A1], w: W1 },
  { L: [A1, B1, A1], w: W1 },
  { L: [A1, A1, B1], w: W1 },
  { L: [B2, A2, A2], w: W2 },
  { L: [A2, B2, A2], w: W2 },
  { L: [A2, A2, B2], w: W2 },
];

export interface ElementGeometry {
  /** Twice the signed area; positive for counter-clockwise corners. */
  twiceArea: number;
  area: number;
  /** ∂L_i/∂y for the three area coordinates. */
  dLdy: [number, number, number];
  /** ∂L_i/∂z. */
  dLdz: [number, number, number];
}

/** Constant geometry terms for one straight-sided element. */
export function elementGeometry(
  y0: number,
  z0: number,
  y1: number,
  z1: number,
  y2: number,
  z2: number,
): ElementGeometry {
  const twiceArea = (y1 - y0) * (z2 - z0) - (y2 - y0) * (z1 - z0);
  const inv = 1 / twiceArea;
  return {
    twiceArea,
    area: Math.abs(twiceArea) / 2,
    dLdy: [(z1 - z2) * inv, (z2 - z0) * inv, (z0 - z1) * inv],
    dLdz: [(y2 - y1) * inv, (y0 - y2) * inv, (y1 - y0) * inv],
  };
}

/** The six shape-function values at an area-coordinate triple. */
export function shapeValues(L: readonly [number, number, number]): number[] {
  const [l0, l1, l2] = L;
  return [
    l0 * (2 * l0 - 1),
    l1 * (2 * l1 - 1),
    l2 * (2 * l2 - 1),
    4 * l0 * l1,
    4 * l1 * l2,
    4 * l2 * l0,
  ];
}

/**
 * Global derivatives at an area-coordinate triple: `[∂N/∂y (6), ∂N/∂z (6)]`.
 * Written into the supplied arrays to keep the assembly loop allocation-free.
 */
export function shapeDerivatives(
  L: readonly [number, number, number],
  g: ElementGeometry,
  outY: Float64Array,
  outZ: Float64Array,
): void {
  const [l0, l1, l2] = L;
  const [a0, a1, a2] = g.dLdy;
  const [b0, b1, b2] = g.dLdz;

  outY[0] = (4 * l0 - 1) * a0;
  outY[1] = (4 * l1 - 1) * a1;
  outY[2] = (4 * l2 - 1) * a2;
  outY[3] = 4 * (l1 * a0 + l0 * a1);
  outY[4] = 4 * (l2 * a1 + l1 * a2);
  outY[5] = 4 * (l0 * a2 + l2 * a0);

  outZ[0] = (4 * l0 - 1) * b0;
  outZ[1] = (4 * l1 - 1) * b1;
  outZ[2] = (4 * l2 - 1) * b2;
  outZ[3] = 4 * (l1 * b0 + l0 * b1);
  outZ[4] = 4 * (l2 * b1 + l1 * b2);
  outZ[5] = 4 * (l0 * b2 + l2 * b0);
}
