// The roll that makes a member's depth point where the BIM model has it.

import { memberLocalFrame } from "~/lib/calculator2d/memberFrame";

import type { V3 } from "./types";

/**
 * `rotation_angle` in degrees for a member along `dir` whose section depth
 * (local y) should point along `depthDir`, both in the model's axes (Y up).
 * The solver turns local y towards local z by the angle, from the frame
 * `memberLocalFrame` gives (the same one, with the same near-vertical rule).
 */
export function rollFor(dir: V3, depthDir: V3): number {
  const { localX, localY, localZ } = memberLocalFrame({
    x: dir[0],
    y: dir[1],
    z: dir[2],
  });
  const along =
    depthDir[0] * localX.x + depthDir[1] * localX.y + depthDir[2] * localX.z;
  const w: V3 = [
    depthDir[0] - along * localX.x,
    depthDir[1] - along * localX.y,
    depthDir[2] - along * localX.z,
  ];
  const cos = w[0] * localY.x + w[1] * localY.y + w[2] * localY.z;
  const sin = w[0] * localZ.x + w[1] * localZ.y + w[2] * localZ.z;
  if (Math.hypot(cos, sin) < 1e-9) return 0;
  const deg = (Math.atan2(sin, cos) * 180) / Math.PI;
  // A bar drawn square to the grid is square: do not carry 89.9997 into the model.
  const square = Math.round(deg / 90) * 90;
  const snapped = Math.abs(deg - square) < 0.05 ? square : deg;
  return snapped === -180 ? 180 : Math.round(snapped * 1e4) / 1e4 + 0;
}
