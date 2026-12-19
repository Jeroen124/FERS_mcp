// Rigid frames for IFC placements: an origin and three unit axes, each given in
// the parent's coordinates.

import type { V3 } from "./types";

export interface Frame {
  o: V3;
  x: V3;
  y: V3;
  z: V3;
}

export const IDENTITY: Frame = {
  o: [0, 0, 0],
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

export const add = (a: V3, b: V3): V3 => [
  a[0] + b[0],
  a[1] + b[1],
  a[2] + b[2],
];
export const sub = (a: V3, b: V3): V3 => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
export const scale = (a: V3, s: number): V3 => [a[0] * s, a[1] * s, a[2] * s];
export const dot = (a: V3, b: V3): number =>
  a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
export const length = (a: V3): number => Math.hypot(a[0], a[1], a[2]);
export function unit(a: V3): V3 {
  const l = length(a);
  return l === 0 ? [0, 0, 0] : [a[0] / l, a[1] / l, a[2] / l];
}

/**
 * IfcAxis2Placement3D: `axis` is local Z, `ref` is local X after projecting it
 * onto the plane normal to Z. Either may be absent (global Z, global X).
 */
export function axis2Placement(
  location: V3,
  axis: V3 | null,
  ref: V3 | null,
): Frame {
  const z = axis && length(axis) > 0 ? unit(axis) : IDENTITY.z;
  let x = ref && length(ref) > 0 ? ref : IDENTITY.x;
  x = sub(x, scale(z, dot(x, z)));
  if (length(x) < 1e-9) {
    // ref along the axis: any normal will do, as IFC leaves it undefined.
    const other: V3 = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    x = sub(other, scale(z, dot(other, z)));
  }
  x = unit(x);
  return { o: location, x, y: cross(z, x), z };
}

export function dirToParent(f: Frame, d: V3): V3 {
  return [
    f.x[0] * d[0] + f.y[0] * d[1] + f.z[0] * d[2],
    f.x[1] * d[0] + f.y[1] * d[1] + f.z[1] * d[2],
    f.x[2] * d[0] + f.y[2] * d[1] + f.z[2] * d[2],
  ];
}

export function pointToParent(f: Frame, p: V3): V3 {
  return add(f.o, dirToParent(f, p));
}

/** The child frame expressed in the parent's parent: parent ∘ child. */
export function compose(parent: Frame, child: Frame): Frame {
  return {
    o: pointToParent(parent, child.o),
    x: dirToParent(parent, child.x),
    y: dirToParent(parent, child.y),
    z: dirToParent(parent, child.z),
  };
}
