// Outlines of IFC's parameterised profiles, as polygons in the profile's own
// axes (X = width, Y = depth, origin at the centre of the bounding box, as IFC
// defines them). Fillets and circles are drawn with short straight pieces.

import type { P2 } from "./types";

const FILLET_STEPS = 8;
const CIRCLE_STEPS = 64;

/**
 * Rounds the corners that have a radius. Works for a corner that sticks out
 * (the round takes material off) and one that points in (a root fillet adds
 * it): either way the arc touches both edges at `r / tan(half the angle)`.
 */
export function roundCorners(points: P2[], radii: number[]): P2[] {
  const n = points.length;
  const out: P2[] = [];
  for (let i = 0; i < n; i++) {
    const p = points[i]!;
    const r = radii[i] ?? 0;
    if (!(r > 0)) {
      out.push(p);
      continue;
    }
    const a = points[(i + n - 1) % n]!;
    const b = points[(i + 1) % n]!;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    const da: P2 = [(a[0] - p[0]) / la, (a[1] - p[1]) / la];
    const db: P2 = [(b[0] - p[0]) / lb, (b[1] - p[1]) / lb];
    const half =
      Math.acos(Math.max(-1, Math.min(1, da[0] * db[0] + da[1] * db[1]))) / 2;
    const tangent = r / Math.tan(half);
    // A radius that does not fit on the edges is a drawing error: keep the corner.
    if (!Number.isFinite(tangent) || tangent > la / 2 || tangent > lb / 2) {
      out.push(p);
      continue;
    }
    const bis = Math.hypot(da[0] + db[0], da[1] + db[1]);
    const dist = r / Math.sin(half);
    const c: P2 = [
      p[0] + ((da[0] + db[0]) / bis) * dist,
      p[1] + ((da[1] + db[1]) / bis) * dist,
    ];
    const start: P2 = [p[0] + da[0] * tangent, p[1] + da[1] * tangent];
    const end: P2 = [p[0] + db[0] * tangent, p[1] + db[1] * tangent];
    const a0 = Math.atan2(start[1] - c[1], start[0] - c[0]);
    let sweep = Math.atan2(end[1] - c[1], end[0] - c[0]) - a0;
    while (sweep > Math.PI) sweep -= 2 * Math.PI;
    while (sweep < -Math.PI) sweep += 2 * Math.PI;
    for (let k = 0; k <= FILLET_STEPS; k++) {
      const t = a0 + (sweep * k) / FILLET_STEPS;
      out.push([c[0] + r * Math.cos(t), c[1] + r * Math.sin(t)]);
    }
  }
  return out;
}

export function circle(radius: number, cx = 0, cy = 0): P2[] {
  const out: P2[] = [];
  for (let k = 0; k < CIRCLE_STEPS; k++) {
    const t = (2 * Math.PI * k) / CIRCLE_STEPS;
    out.push([cx + radius * Math.cos(t), cy + radius * Math.sin(t)]);
  }
  return out;
}

/** Points on the arc from `a` through `m` to `b`, ends included. */
export function arcThrough(a: P2, m: P2, b: P2): P2[] {
  const d =
    2 * (a[0] * (m[1] - b[1]) + m[0] * (b[1] - a[1]) + b[0] * (a[1] - m[1]));
  if (Math.abs(d) < 1e-18) return [a, b];
  const a2 = a[0] ** 2 + a[1] ** 2;
  const m2 = m[0] ** 2 + m[1] ** 2;
  const b2 = b[0] ** 2 + b[1] ** 2;
  const cx = (a2 * (m[1] - b[1]) + m2 * (b[1] - a[1]) + b2 * (a[1] - m[1])) / d;
  const cy = (a2 * (b[0] - m[0]) + m2 * (a[0] - b[0]) + b2 * (m[0] - a[0])) / d;
  const r = Math.hypot(a[0] - cx, a[1] - cy);
  const t0 = Math.atan2(a[1] - cy, a[0] - cx);
  const tm = Math.atan2(m[1] - cy, m[0] - cx);
  let sweep = Math.atan2(b[1] - cy, b[0] - cx) - t0;
  const turn = (x: number) =>
    ((x % (2 * Math.PI)) + 2 * Math.PI) % (2 * Math.PI);
  // Take the way round that passes the middle point.
  if (turn(tm - t0) > turn(sweep)) sweep = turn(sweep) - 2 * Math.PI;
  else sweep = turn(sweep);
  return arcPoints(cx, cy, r, t0, sweep);
}

export function arcPoints(
  cx: number,
  cy: number,
  r: number,
  t0: number,
  sweep: number,
): P2[] {
  const steps = Math.max(
    2,
    Math.ceil((Math.abs(sweep) / (2 * Math.PI)) * CIRCLE_STEPS),
  );
  const out: P2[] = [];
  for (let k = 0; k <= steps; k++) {
    const t = t0 + (sweep * k) / steps;
    out.push([cx + r * Math.cos(t), cy + r * Math.sin(t)]);
  }
  return out;
}

export function rectangle(b: number, h: number, r = 0): P2[] {
  const pts: P2[] = [
    [-b / 2, -h / 2],
    [b / 2, -h / 2],
    [b / 2, h / 2],
    [-b / 2, h / 2],
  ];
  return r > 0 ? roundCorners(pts, [r, r, r, r]) : pts;
}

export function iShape(
  b: number,
  h: number,
  tw: number,
  tf: number,
  r: number,
): P2[] {
  const x = b / 2;
  const y = h / 2;
  const w = tw / 2;
  const f = y - tf;
  return roundCorners(
    [
      [-x, -y],
      [x, -y],
      [x, -f],
      [w, -f],
      [w, f],
      [x, f],
      [x, y],
      [-x, y],
      [-x, f],
      [-w, f],
      [-w, -f],
      [-x, -f],
    ],
    [0, 0, 0, r, r, 0, 0, 0, 0, r, r, 0],
  );
}

/** Web on the −X side, flanges towards +X. */
export function uShape(
  b: number,
  h: number,
  tw: number,
  tf: number,
  r: number,
  toe: number,
): P2[] {
  const x = b / 2;
  const y = h / 2;
  const f = y - tf;
  const w = -x + tw;
  return roundCorners(
    [
      [-x, -y],
      [x, -y],
      [x, -f],
      [w, -f],
      [w, f],
      [x, f],
      [x, y],
      [-x, y],
    ],
    [0, 0, toe, r, r, toe, 0, 0],
  );
}

/** Heel at −X, −Y: one leg along +X, the other along +Y. */
export function lShape(
  b: number,
  h: number,
  t: number,
  r: number,
  toe: number,
): P2[] {
  const x = b / 2;
  const y = h / 2;
  return roundCorners(
    [
      [-x, -y],
      [x, -y],
      [x, -y + t],
      [-x + t, -y + t],
      [-x + t, y],
      [-x, y],
    ],
    [0, 0, toe, r, toe, 0],
  );
}

/** Flange on the +Y side. */
export function tShape(
  b: number,
  h: number,
  tw: number,
  tf: number,
  r: number,
): P2[] {
  const x = b / 2;
  const y = h / 2;
  const w = tw / 2;
  const f = y - tf;
  return roundCorners(
    [
      [-w, -y],
      [w, -y],
      [w, f],
      [x, f],
      [x, y],
      [-x, y],
      [-x, f],
      [-w, f],
    ],
    [0, 0, r, 0, 0, 0, 0, r],
  );
}

/** Upper flange towards −X, lower flange towards +X; `bf` is one flange with the web. */
export function zShape(bf: number, h: number, tw: number, tf: number): P2[] {
  const y = h / 2;
  const w = tw / 2;
  const x = bf - w;
  return [
    [-w, -y],
    [x, -y],
    [x, -y + tf],
    [w, -y + tf],
    [w, y],
    [-x, y],
    [-x, y - tf],
    [-w, y - tf],
  ];
}

/** Lipped channel: web on the −X side, lips of length `lip` turned in at +X. */
export function cShape(b: number, h: number, t: number, lip: number): P2[] {
  const x = b / 2;
  const y = h / 2;
  return [
    [-x, -y],
    [x, -y],
    [x, -y + lip],
    [x - t, -y + lip],
    [x - t, -y + t],
    [-x + t, -y + t],
    [-x + t, y - t],
    [x - t, y - t],
    [x - t, y - lip],
    [x, y - lip],
    [x, y],
    [-x, y],
  ];
}

function signedArea(loop: P2[]): number {
  let s = 0;
  for (let i = 0; i < loop.length; i++) {
    const p = loop[i]!;
    const q = loop[(i + 1) % loop.length]!;
    s += p[0] * q[1] - q[0] * p[1];
  }
  return s / 2;
}

/** Area and centroid of an outer loop with holes, whatever their winding. */
export function areaAndCentroid(loops: P2[][]): { area: number; centroid: P2 } {
  let area = 0;
  let mx = 0;
  let my = 0;
  loops.forEach((loop, index) => {
    const a = signedArea(loop);
    if (a === 0) return;
    let cx = 0;
    let cy = 0;
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i]!;
      const q = loop[(i + 1) % loop.length]!;
      const w = p[0] * q[1] - q[0] * p[1];
      cx += (p[0] + q[0]) * w;
      cy += (p[1] + q[1]) * w;
    }
    cx /= 6 * a;
    cy /= 6 * a;
    const sign = index === 0 ? 1 : -1;
    area += sign * Math.abs(a);
    mx += sign * Math.abs(a) * cx;
    my += sign * Math.abs(a) * cy;
  });
  return area > 0
    ? { area, centroid: [mx / area, my / area] }
    : { area: 0, centroid: [0, 0] };
}

/** ∫y² dA and ∫x² dA about the origin, holes taken off, whatever the winding. */
export function secondMoments(loops: P2[][]): { ixx: number; iyy: number } {
  let ixx = 0;
  let iyy = 0;
  loops.forEach((loop, index) => {
    let a = 0;
    let sx = 0;
    let sy = 0;
    for (let i = 0; i < loop.length; i++) {
      const p = loop[i]!;
      const q = loop[(i + 1) % loop.length]!;
      const w = p[0] * q[1] - q[0] * p[1];
      a += w;
      sx += (p[1] ** 2 + p[1] * q[1] + q[1] ** 2) * w;
      sy += (p[0] ** 2 + p[0] * q[0] + q[0] ** 2) * w;
    }
    const sign = (index === 0 ? 1 : -1) * Math.sign(a);
    ixx += (sign * sx) / 12;
    iyy += (sign * sy) / 12;
  });
  return { ixx, iyy };
}

export function extent(loops: P2[][]): { b: number; h: number } {
  let x0 = Infinity;
  let x1 = -Infinity;
  let y0 = Infinity;
  let y1 = -Infinity;
  for (const p of loops[0] ?? []) {
    x0 = Math.min(x0, p[0]);
    x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]);
    y1 = Math.max(y1, p[1]);
  }
  return { b: x1 - x0, h: y1 - y0 };
}

/** Drops a closing point that repeats the first, and repeated neighbours. */
export function cleanLoop(loop: P2[], tol: number): P2[] {
  const out: P2[] = [];
  for (const p of loop) {
    const last = out[out.length - 1];
    if (last && Math.hypot(p[0] - last[0], p[1] - last[1]) <= tol) continue;
    out.push(p);
  }
  const first = out[0];
  const last = out[out.length - 1];
  if (
    out.length > 1 &&
    first &&
    last &&
    Math.hypot(first[0] - last[0], first[1] - last[1]) <= tol
  )
    out.pop();
  return out;
}
