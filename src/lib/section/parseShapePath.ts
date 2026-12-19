/**
 * `ShapeCommand[]` → raw boundary loops.
 *
 * The semantics deliberately mirror `createShapeFromPath`
 * (`src/components/fers/ViewPort/utils/ShapeUtils.ts:39-95`), which is the
 * incumbent authority on what a shape path means in this app. Where that
 * renderer is forgiving, so is this — a path that draws something on screen
 * must not fail to produce properties.
 *
 * Three behaviours are load-bearing and easy to get wrong:
 *
 *  - **A second `moveTo` implicitly closes the previous loop.** `create_chs_profile`
 *    relies on it: it emits two full circles and no `closePath` at all.
 *  - **An `arcTo` whose start is not the current pen position gets a bridging
 *    line.** Real generators do this, and it keeps malformed input parseable.
 *  - **Every loop is closed** with a final line back to its start if the ends
 *    do not already coincide.
 */

import type { ShapeCommand } from "~/types";

import { POINT_TOL_REL } from "./conventions";
import { bboxOfPoints, bboxDiagonal, segEnd, segStart } from "./geometry";
import type { Pt, Seg } from "./types";

function near(a: Pt, b: Pt, tol: number): boolean {
  return Math.abs(a.y - b.y) <= tol && Math.abs(a.z - b.z) <= tol;
}

/**
 * Parses to raw loops, before roles and winding are resolved. Loops with
 * fewer than two segments, or that enclose nothing, are dropped by
 * `normalizeRegion`, not here.
 */
export function parseShapePath(commands: readonly ShapeCommand[]): Seg[][] {
  const loops: Seg[][] = [];
  let cur: Seg[] = [];
  let start: Pt | null = null;
  let pen: Pt | null = null;

  // Tolerance scales with the drawing, so a section in metres and the same
  // section in millimetres behave identically.
  const coords: Pt[] = [];
  for (const c of commands) {
    if (c.y != null && c.z != null) coords.push({ y: c.y, z: c.z });
    if (c.center_y != null && c.center_z != null) {
      coords.push({ y: c.center_y, z: c.center_z });
    }
  }
  const tol = coords.length
    ? bboxDiagonal(bboxOfPoints(coords)) * POINT_TOL_REL
    : 1e-12;

  const closeLoop = () => {
    if (cur.length && start && pen && !near(pen, start, tol)) {
      cur.push({
        kind: "line",
        y0: pen.y,
        z0: pen.z,
        y1: start.y,
        z1: start.z,
      });
    }
    if (cur.length) loops.push(cur);
    cur = [];
    start = null;
    pen = null;
  };

  for (const c of commands) {
    switch (c.command) {
      case "moveTo": {
        closeLoop();
        if (c.y == null || c.z == null) break;
        start = { y: c.y, z: c.z };
        pen = start;
        break;
      }
      case "lineTo": {
        if (c.y == null || c.z == null || !pen) break;
        cur.push({ kind: "line", y0: pen.y, z0: pen.z, y1: c.y, z1: c.z });
        pen = { y: c.y, z: c.z };
        break;
      }
      case "arcTo": {
        if (c.center_y == null || c.center_z == null || c.r == null) break;
        if (c.theta0 == null || c.theta1 == null) break;
        const arc: Seg = {
          kind: "arc",
          cy: c.center_y,
          cz: c.center_z,
          r: c.r,
          t0: c.theta0,
          t1: c.theta1,
        };
        const a0 = segStart(arc);
        if (!pen) {
          start = a0;
          pen = a0;
        } else if (!near(pen, a0, tol)) {
          cur.push({ kind: "line", y0: pen.y, z0: pen.z, y1: a0.y, z1: a0.z });
        }
        cur.push(arc);
        pen = segEnd(arc);
        break;
      }
      case "closePath": {
        closeLoop();
        break;
      }
      default:
        break;
    }
  }
  closeLoop();

  return loops;
}
