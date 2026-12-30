/**
 * Small geometric helpers shared by the region normaliser, the plastic-modulus
 * search and (later) the mesher. Polygonisation lives here rather than in the
 * property code on purpose: `geometricProperties.ts` never polygonises, so
 * area and second moments carry no discretisation error at all.
 */

import type { BoundingBox, Loop, Pt, Region, Seg } from "./types";

export function segStart(seg: Seg): Pt {
  return seg.kind === "line"
    ? { y: seg.y0, z: seg.z0 }
    : {
        y: seg.cy + seg.r * Math.cos(seg.t0),
        z: seg.cz + seg.r * Math.sin(seg.t0),
      };
}

export function segEnd(seg: Seg): Pt {
  return seg.kind === "line"
    ? { y: seg.y1, z: seg.z1 }
    : {
        y: seg.cy + seg.r * Math.cos(seg.t1),
        z: seg.cz + seg.r * Math.sin(seg.t1),
      };
}

/** Reverses a segment's direction of travel, preserving its geometry. */
export function reverseSeg(seg: Seg): Seg {
  return seg.kind === "line"
    ? { kind: "line", y0: seg.y1, z0: seg.z1, y1: seg.y0, z1: seg.z0 }
    : { kind: "arc", cy: seg.cy, cz: seg.cz, r: seg.r, t0: seg.t1, t1: seg.t0 };
}

/** Reverses a whole loop: order flipped and every segment turned around. */
export function reverseSegs(segs: Seg[]): Seg[] {
  return segs.slice().reverse().map(reverseSeg);
}

/**
 * Polygonises a loop so the chord-to-arc sagitta never exceeds `maxSagitta`.
 * Straight segments contribute their start point only; the loop is implicitly
 * closed, so the final point is not repeated.
 */
export function polygoniseSegs(segs: Seg[], maxSagitta: number): Pt[] {
  const out: Pt[] = [];
  for (const seg of segs) {
    if (seg.kind === "line") {
      out.push({ y: seg.y0, z: seg.z0 });
      continue;
    }
    const span = seg.t1 - seg.t0;
    // Sagitta of a sub-arc subtending δ is r(1 − cos(δ/2)); invert for δ.
    // Clamp the ratio because a maxSagitta larger than the radius would push
    // acos out of domain.
    const ratio = Math.min(1, Math.max(0, 1 - maxSagitta / seg.r));
    const dMax = 2 * Math.acos(ratio);
    const n = Math.max(1, Math.ceil(Math.abs(span) / Math.max(dMax, 1e-6)));
    for (let i = 0; i < n; i++) {
      const t = seg.t0 + (span * i) / n;
      out.push({
        y: seg.cy + seg.r * Math.cos(t),
        z: seg.cz + seg.r * Math.sin(t),
      });
    }
  }
  return out;
}

export function polygoniseLoop(loop: Loop, maxSagitta: number): Pt[] {
  return polygoniseSegs(loop.segs, maxSagitta);
}

/** Shoelace area of a closed polygon; positive when wound counter-clockwise. */
export function polygonSignedArea(pts: Pt[]): number {
  let s = 0;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]!;
    const b = pts[(i + 1) % pts.length]!;
    s += a.y * b.z - b.y * a.z;
  }
  return s / 2;
}

/**
 * Signed area of a loop, computed exactly from the analytic boundary rather
 * than from a polygonisation — so a full circle gives πr² to machine
 * precision. Positive when counter-clockwise.
 */
export function loopSignedArea(segs: Seg[]): number {
  let a = 0;
  for (const seg of segs) {
    if (seg.kind === "line") {
      a += seg.y0 * seg.z1 - seg.y1 * seg.z0;
    } else {
      // ∫(r² + r(cy·cos t + cz·sin t)) dt over [t0, t1]
      const { cy, cz, r, t0, t1 } = seg;
      a +=
        r * r * (t1 - t0) +
        r *
          (cy * (Math.sin(t1) - Math.sin(t0)) -
            cz * (Math.cos(t1) - Math.cos(t0)));
    }
  }
  return a / 2;
}

/** Even-odd ray cast. `pts` is treated as a closed polygon. */
export function pointInPolygon(pt: Pt, pts: Pt[]): boolean {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const a = pts[i]!;
    const b = pts[j]!;
    if (a.z > pt.z !== b.z > pt.z) {
      const yCross = ((b.y - a.y) * (pt.z - a.z)) / (b.z - a.z) + a.y;
      if (pt.y < yCross) inside = !inside;
    }
  }
  return inside;
}

export function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const vy = b.y - a.y;
  const vz = b.z - a.z;
  const len2 = vy * vy + vz * vz;
  if (len2 === 0) return Math.hypot(p.y - a.y, p.z - a.z);
  let t = ((p.y - a.y) * vy + (p.z - a.z) * vz) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.y - (a.y + vy * t), p.z - (a.z + vz * t));
}

/** The corners of the smallest convex polygon around the points. */
export function convexHull(pts: Pt[]): Pt[] {
  const sorted = [...pts].sort((a, b) => a.y - b.y || a.z - b.z);
  const half = (from: Pt[]) => {
    const out: Pt[] = [];
    for (const p of from) {
      while (out.length > 1) {
        const a = out[out.length - 2]!;
        const b = out[out.length - 1]!;
        if ((b.y - a.y) * (p.z - a.z) - (b.z - a.z) * (p.y - a.y) > 0) break;
        out.pop();
      }
      out.push(p);
    }
    return out.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

export function bboxOfPoints(pts: Pt[]): BoundingBox {
  let yMin = Infinity;
  let yMax = -Infinity;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (const p of pts) {
    if (p.y < yMin) yMin = p.y;
    if (p.y > yMax) yMax = p.y;
    if (p.z < zMin) zMin = p.z;
    if (p.z > zMax) zMax = p.z;
  }
  return { yMin, yMax, zMin, zMax };
}

/**
 * Exact bounding box of a region. Arcs contribute their extreme points, not
 * just their endpoints — an arc sweeping through θ = 0 reaches `cy + r` even
 * when neither end does. Getting this wrong would shrink `h`/`b` and inflate
 * every elastic modulus.
 */
export function regionBBox(region: Region): BoundingBox {
  const pts: Pt[] = [];
  for (const loop of region.loops) {
    for (const seg of loop.segs) {
      pts.push(segStart(seg), segEnd(seg));
      if (seg.kind !== "arc") continue;
      const lo = Math.min(seg.t0, seg.t1);
      const hi = Math.max(seg.t0, seg.t1);
      // Walk the four axis-aligned extremes at θ = 0, π/2, π, 3π/2 (mod 2π)
      // and include any the sweep actually passes through.
      for (let k = -4; k <= 8; k++) {
        const t = (k * Math.PI) / 2;
        if (t < lo || t > hi) continue;
        pts.push({
          y: seg.cy + seg.r * Math.cos(t),
          z: seg.cz + seg.r * Math.sin(t),
        });
      }
    }
  }
  return bboxOfPoints(pts);
}

export function bboxDiagonal(box: BoundingBox): number {
  return Math.hypot(box.yMax - box.yMin, box.zMax - box.zMin);
}
