// Vectors of three numbers.

import type { V3 } from "~/lib/ifc/types";

export const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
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
export const scale = (a: V3, f: number): V3 => [a[0] * f, a[1] * f, a[2] * f];
export const norm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
export const distance = (a: V3, b: V3) =>
  Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
/** [0, 0, 0] where `a` has no length. */
export const unit = (a: V3): V3 => {
  const l = norm(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};
/** Radians between two directions, also where they are nearly the same. */
export const angle = (a: V3, b: V3) => Math.atan2(norm(cross(a, b)), dot(a, b));
/** A direction square to the unit vector `n`. */
export const across = (n: V3): V3 =>
  unit(cross(Math.abs(n[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0], n));
