/**
 * Ten-point Gauss–Legendre quadrature on a segment parameter.
 *
 * Why one rule for both lines and arcs: the property integrands (see
 * `geometricProperties.ts`) are polynomials of degree ≤ 3 along a straight
 * segment, which GL10 integrates to machine precision, and analytic
 * trigonometric functions along an arc, where Gauss–Legendre converges
 * spectrally. Splitting arcs at `MAX_ARC_SPAN` puts the arc case comfortably
 * into that regime too.
 *
 * The alternative — deriving a closed form per segment type per moment — is
 * six times as much algebra and six times as many places to put a sign wrong,
 * for no accuracy gain.
 */

import type { Seg } from "./types";

/** Abscissae on [-1, 1]. */
const GL10_X = [
  -0.9739065285171717, -0.8650633666889845, -0.6794095682990244,
  -0.4333953941292472, -0.1488743389816312, 0.1488743389816312,
  0.4333953941292472, 0.6794095682990244, 0.8650633666889845,
  0.9739065285171717,
] as const;

const GL10_W = [
  0.0666713443086881, 0.1494513491505806, 0.219086362515982, 0.2692667193099963,
  0.2955242247147529, 0.2955242247147529, 0.2692667193099963, 0.219086362515982,
  0.1494513491505806, 0.0666713443086881,
] as const;

/**
 * Arcs are split so no sub-arc spans more than this. A quarter turn keeps the
 * GL10 error at the level of floating-point noise; a full circle in one go
 * would not.
 */
const MAX_ARC_SPAN = Math.PI / 4;

/** Position and the Jacobian factor `y·z' − z·y'` at parameter `t`. */
export interface SegSample {
  y: number;
  z: number;
  /** `y·z' − z·y'`, the integrand's area element. */
  jac: number;
  /** Quadrature weight, already scaled by the parameter span. */
  w: number;
}

function sampleLine(seg: Extract<Seg, { kind: "line" }>): SegSample[] {
  const dy = seg.y1 - seg.y0;
  const dz = seg.z1 - seg.z0;
  // y·z' − z·y' is constant along a straight segment: it is twice the signed
  // area of the triangle (origin, start, end).
  const jac = seg.y0 * dz - seg.z0 * dy;
  const out: SegSample[] = [];
  for (let i = 0; i < GL10_X.length; i++) {
    const t = 0.5 * (GL10_X[i]! + 1);
    out.push({
      y: seg.y0 + dy * t,
      z: seg.z0 + dz * t,
      jac,
      w: GL10_W[i]! * 0.5,
    });
  }
  return out;
}

function sampleArc(seg: Extract<Seg, { kind: "arc" }>): SegSample[] {
  const span = seg.t1 - seg.t0;
  const nSub = Math.max(1, Math.ceil(Math.abs(span) / MAX_ARC_SPAN));
  const dt = span / nSub;
  const out: SegSample[] = [];
  for (let s = 0; s < nSub; s++) {
    const a = seg.t0 + s * dt;
    for (let i = 0; i < GL10_X.length; i++) {
      const t = a + dt * 0.5 * (GL10_X[i]! + 1);
      const c = Math.cos(t);
      const sn = Math.sin(t);
      const y = seg.cy + seg.r * c;
      const z = seg.cz + seg.r * sn;
      // y' = -r·sin t, z' = r·cos t  ⇒  y·z' − z·y' = r² + r(cy·cos t + cz·sin t)
      const jac = seg.r * seg.r + seg.r * (seg.cy * c + seg.cz * sn);
      out.push({ y, z, jac, w: GL10_W[i]! * 0.5 * dt });
    }
  }
  return out;
}

/** Quadrature points for one segment, weights already including `dt`. */
export function sampleSeg(seg: Seg): SegSample[] {
  return seg.kind === "line" ? sampleLine(seg) : sampleArc(seg);
}
