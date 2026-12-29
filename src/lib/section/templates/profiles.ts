/**
 * Parametric profile builders — TypeScript ports of the `ShapePath.create_*`
 * generators in `FERS_core/fers_core/members/shapepath.py`.
 *
 * Coordinates follow `../conventions.ts`: **y is the section depth (vertical),
 * z is the width (horizontal)**, arcs are `y = cy + r·cos θ`, `z = cz + r·sin θ`
 * with θ counter-clockwise in radians, and every profile is centred on the
 * origin (the angle on its centroid, the rest on their bounding box).
 *
 * Two deliberate divergences from the Python as it was before FERS 0.2.53, both
 * fixing defects that were measured rather than assumed — see `../normalizeRegion.ts` for why the
 * winding one is harmless downstream but still worth not emitting:
 *
 *  1. **RHS/SHS corner arcs sweep the correct way.** The Python negated all
 *     four sweeps (`0 → −π/2`, `−π/2 → −π`, …). Working the top-right corner
 *     through the arc convention: it must run from (z = b/2 − r, y = h/2) to
 *     (z = b/2, y = h/2 − r), and with the centre at (h/2 − r, b/2 − r) the end
 *     point needs `sin θ = +1`, i.e. `θ₁ = +π/2`. The negated sweep lands at
 *     `z = b/2 − 2r` instead and the outline jumps diagonally across the
 *     section. Every catalogue tube has rounded corners, so each one draws them.
 *  2. **The RHS hole is emitted clockwise.** The Python wound it the same way
 *     as the outer contour, which makes a naive signed sum give 3.546e-2 m²
 *     for RHS 200x100x8 against a true 4.544e-3.
 */

import type { ShapeCommand } from "~/types";

type Cmd = ShapeCommand;

function moveTo(y: number, z: number): Cmd {
  return { command: "moveTo", y, z } as unknown as Cmd;
}

function lineTo(y: number, z: number): Cmd {
  return { command: "lineTo", y, z } as unknown as Cmd;
}

/** Mirrors `ShapePath.arc_center_angles`: a degenerate arc emits nothing. */
function arc(cy: number, cz: number, r: number, t0: number, t1: number): Cmd[] {
  if (!(r > 0) || t0 === t1) return [];
  return [
    {
      command: "arcTo",
      r,
      center_y: cy,
      center_z: cz,
      theta0: t0,
      theta1: t1,
    } as unknown as Cmd,
  ];
}

const CLOSE = { command: "closePath" } as unknown as Cmd;
const HALF_PI = Math.PI / 2;

export interface IProfileParams {
  h: number;
  b: number;
  t_f: number;
  t_w: number;
  /** Root radius; 0 gives a welded (sharp-cornered) I. */
  r: number;
}

/** IPE / HEA / HEB / HEM / welded plate girder. `r = 0` is the welded case. */
export function createIProfile({ h, b, t_f, t_w, r }: IProfileParams): Cmd[] {
  const halfB = b / 2;
  const halfH = h / 2;
  const yTop = halfH - t_f;
  const yBot = -halfH + t_f;
  const zR = t_w / 2;
  const zL = -t_w / 2;

  const out: Cmd[] = [
    moveTo(+halfH, -halfB),
    lineTo(+halfH, +halfB),
    lineTo(yTop, +halfB),
  ];

  if (r > 0) {
    out.push(lineTo(yTop, zR + r));
    out.push(...arc(yTop - r, zR + r, r, 0, -HALF_PI));
    out.push(lineTo(yBot + r, zR));
    out.push(...arc(yBot + r, zR + r, r, -HALF_PI, -Math.PI));
    out.push(lineTo(yBot, +halfB));
  } else {
    out.push(lineTo(yTop, zR), lineTo(yBot, zR), lineTo(yBot, +halfB));
  }

  out.push(
    lineTo(-halfH, +halfB),
    lineTo(-halfH, -halfB),
    lineTo(yBot, -halfB),
  );

  if (r > 0) {
    out.push(lineTo(yBot, zL - r));
    out.push(...arc(yBot + r, zL - r, r, Math.PI, HALF_PI));
    out.push(lineTo(yTop - r, zL));
    out.push(...arc(yTop - r, zL - r, r, HALF_PI, 0));
    out.push(lineTo(yTop, -halfB));
  } else {
    out.push(lineTo(yBot, zL), lineTo(yTop, zL), lineTo(yTop, -halfB));
  }

  out.push(CLOSE);
  return out;
}

/** UPE channel. The open side faces +z; the web is on the left. */
export function createChannelProfile({
  h,
  b,
  t_f,
  t_w,
  r,
}: IProfileParams): Cmd[] {
  const halfB = b / 2;
  const halfH = h / 2;
  const yTop = halfH - t_f;
  const yBot = -halfH + t_f;
  const zWeb = -halfB + t_w;

  const out: Cmd[] = [
    moveTo(+halfH, -halfB),
    lineTo(+halfH, +halfB),
    lineTo(yTop, +halfB),
  ];

  if (r > 0) {
    out.push(lineTo(yTop, zWeb + r));
    out.push(...arc(yTop - r, zWeb + r, r, 0, -HALF_PI));
    out.push(lineTo(yBot + r, zWeb));
    out.push(...arc(yBot + r, zWeb + r, r, -HALF_PI, -Math.PI));
    out.push(lineTo(yBot, +halfB));
  } else {
    out.push(lineTo(yTop, zWeb), lineTo(yBot, zWeb), lineTo(yBot, +halfB));
  }

  out.push(
    lineTo(-halfH, +halfB),
    lineTo(-halfH, -halfB),
    lineTo(+halfH, -halfB),
    CLOSE,
  );
  return out;
}

/** Circular hollow section: two concentric analytic circles, outer then hole. */
export function createChsProfile({ d, t }: { d: number; t: number }): Cmd[] {
  const rOuter = d / 2;
  const rInner = rOuter - t;
  if (!(rInner > 0)) {
    throw new Error(
      `CHS wall thickness ${t} is not less than the radius ${rOuter}.`,
    );
  }
  return [
    moveTo(rOuter, 0),
    ...arc(0, 0, rOuter, 0, 2 * Math.PI),
    moveTo(rInner, 0),
    ...arc(0, 0, rInner, 0, -2 * Math.PI),
  ];
}

/** A solid round bar. */
export function createRoundProfile({ d }: { d: number }): Cmd[] {
  return [moveTo(d / 2, 0), ...arc(0, 0, d / 2, 0, 2 * Math.PI)];
}

/** Sharp-cornered T, its flange at +y, centred on the centroid. */
export function createTeeProfile({
  h,
  b,
  t_f,
  t_w,
}: {
  h: number;
  b: number;
  t_f: number;
  t_w: number;
}): Cmd[] {
  if (!(t_f < h && t_w < b)) {
    throw new Error(`A T's flange ${t_f} or web ${t_w} fills its h × b.`);
  }
  const web = h - t_f;
  const area = b * t_f + t_w * web;
  const foot = -((t_w * web * web) / 2 + b * t_f * (h - t_f / 2)) / area;
  const top = foot + h;
  const under = foot + web;
  return [
    moveTo(top, -b / 2),
    lineTo(top, b / 2),
    lineTo(under, b / 2),
    lineTo(under, t_w / 2),
    lineTo(foot, t_w / 2),
    lineTo(foot, -t_w / 2),
    lineTo(under, -t_w / 2),
    lineTo(under, -b / 2),
    CLOSE,
  ];
}

/** One rounded rectangle traced with increasing θ (see the header note). */
function roundedRect(halfH: number, halfB: number, rad: number): Cmd[] {
  if (!(rad > 0)) {
    return [
      moveTo(+halfH, -halfB),
      lineTo(+halfH, +halfB),
      lineTo(-halfH, +halfB),
      lineTo(-halfH, -halfB),
      CLOSE,
    ];
  }
  return [
    moveTo(+halfH, -halfB + rad),
    lineTo(+halfH, +halfB - rad),
    ...arc(halfH - rad, halfB - rad, rad, 0, HALF_PI),
    lineTo(-halfH + rad, +halfB),
    ...arc(-halfH + rad, halfB - rad, rad, HALF_PI, Math.PI),
    lineTo(-halfH, -halfB + rad),
    ...arc(-halfH + rad, -halfB + rad, rad, Math.PI, 3 * HALF_PI),
    lineTo(+halfH - rad, -halfB),
    ...arc(halfH - rad, -halfB + rad, rad, 3 * HALF_PI, 2 * Math.PI),
    CLOSE,
  ];
}

export interface RhsParams {
  h: number;
  b: number;
  t: number;
  /** Outer corner radius; 0 gives sharp corners. */
  r_out?: number;
  /**
   * Inner corner radius; left out, r_out − t: the concentric corner of a
   * cold-formed tube. A hot-finished one (EN 10210-2) is 1.5t outside, 1.0t inside.
   */
  r_in?: number;
}

/** Rectangular / square hollow section. */
/** A solid rectangle: a timber joist, a glulam beam, a steel flat bar. */
export function createRectProfile({ h, b }: { h: number; b: number }): Cmd[] {
  return roundedRect(h / 2, b / 2, 0);
}

export function createRhsProfile({
  h,
  b,
  t,
  r_out = 0,
  r_in = Math.max(0, r_out - t),
}: RhsParams): Cmd[] {
  if (r_in < 0 || r_out - r_in >= (2 + Math.SQRT2) * t) {
    throw new Error(
      `RHS inner corner radius ${r_in} cuts through the outer corner (r_out ${r_out}, wall ${t}).`,
    );
  }
  const outer = roundedRect(h / 2, b / 2, r_out);
  // Reverse the hole so it arrives wound opposite to the outer contour.
  // `normalizeRegion` would fix it either way, but emitting a correct path
  // means the same commands also render correctly in the 3D viewer.
  const inner = roundedRect(h / 2 - t, b / 2 - t, r_in);
  return [...outer, ...reverseCommands(inner)];
}

/**
 * Reverses a closed sub-path's direction of travel. Only used for hole
 * contours, which are always a single closed loop.
 */
function reverseCommands(cmds: Cmd[]): Cmd[] {
  const pts: { y: number; z: number }[] = [];
  const arcs: Cmd[] = [];
  for (const c of cmds) {
    const cc = c as unknown as Record<string, number | string>;
    if (cc.command === "moveTo" || cc.command === "lineTo") {
      pts.push({ y: cc.y as number, z: cc.z as number });
    } else if (cc.command === "arcTo") {
      arcs.push(c);
    }
  }
  // A rounded rectangle alternates line, arc, line, arc…; reversing it exactly
  // means walking the original backwards and flipping each arc's sweep.
  const seq: Cmd[] = cmds.filter(
    (c) => (c as unknown as { command: string }).command !== "closePath",
  );
  const rev: Cmd[] = [];
  for (let i = seq.length - 1; i >= 0; i--) {
    const c = seq[i]! as unknown as Record<string, number | string>;
    if (c.command === "arcTo") {
      rev.push({
        command: "arcTo",
        r: c.r,
        center_y: c.center_y,
        center_z: c.center_z,
        theta0: c.theta1,
        theta1: c.theta0,
      } as unknown as Cmd);
    } else {
      rev.push(lineTo(c.y as number, c.z as number));
    }
  }
  // The first emitted command must be a moveTo to open the sub-path.
  const first = rev[0]! as unknown as Record<string, number | string>;
  if (first.command === "lineTo") {
    rev[0] = moveTo(first.y as number, first.z as number);
  } else {
    // Started on an arc: open the sub-path at that arc's start point.
    const cy = first.center_y as number;
    const cz = first.center_z as number;
    const r = first.r as number;
    const t0 = first.theta0 as number;
    rev.unshift(moveTo(cy + r * Math.cos(t0), cz + r * Math.sin(t0)));
  }
  rev.push(CLOSE);
  return rev;
}

export interface AngleParams {
  h: number;
  b: number;
  t: number;
  r_root?: number;
  r_toe?: number;
}

/** Equal or unequal angle, centred on the gross-section centroid. */
export function createAngleProfile({
  h,
  b,
  t,
  r_root = 0,
}: AngleParams): Cmd[] {
  const area = (h + b - t) * t;
  const zC = (b * t * (b / 2) + (h - t) * t * (t / 2)) / area;
  const yC = (t * h * (h / 2) + (b - t) * t * (t / 2)) / area;
  const P = (z: number, y: number): [number, number] => [y - yC, z - zC];

  const out: Cmd[] = [
    moveTo(...P(0, 0)),
    lineTo(...P(b, 0)),
    lineTo(...P(b, t)),
  ];

  if (r_root > 0) {
    out.push(lineTo(...P(t + r_root, t)));
    out.push(
      ...arc(t + r_root - yC, t + r_root - zC, r_root, -Math.PI, -HALF_PI),
    );
    out.push(lineTo(...P(t, t + r_root)));
  } else {
    out.push(lineTo(...P(t, t)));
  }

  out.push(lineTo(...P(t, h)), lineTo(...P(0, h)), CLOSE);
  return out;
}
