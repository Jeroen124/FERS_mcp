/**
 * The `profile` of a section that is known by its outline alone: built from
 * dimensions in the app, or read from a BIM or STEP file, whose arcs are short
 * straight pieces.
 *
 * The plates are measured on the outline, and the shape they make has to have
 * the outline's own area, centroid and second moments. Any other shape gets
 * null, which the checks report: a channel, an angle, a tapered or unequal
 * flange, a box with two wall thicknesses, and an I on its side, since the
 * checks take an I's web along `h`.
 */

import type { SectionProfile, ShapeCommand } from "~/types";

import { regionFromCommands } from "./computeSection";
import { tidy } from "./dimensionsFromOutline";
import { computeGeometric } from "./geometricProperties";
import {
  bboxDiagonal,
  loopSignedArea,
  polygoniseLoop,
  regionBBox,
  segEnd,
  segStart,
} from "./geometry";
import { dimensionsProfile } from "./profile";
import { buildFromDimensions, type SectionDimensions } from "./templates";
import type { Loop, Pt, Region } from "./types";

/** On areas and second moments: a circle drawn in 32 pieces is 1.3 % short. */
const CLOSE = 0.02;

const near = (a: number, b: number, of = b) => Math.abs(a - b) <= CLOSE * of;

/** Where the line at y or z = `at` crosses the outline, in order. */
function crossings(polygons: Pt[][], along: "y" | "z", at: number): number[] {
  const across = along === "y" ? "z" : "y";
  const out: number[] = [];
  for (const points of polygons)
    points.forEach((a, i) => {
      const b = points[(i + 1) % points.length]!;
      if (a[along] > at !== b[along] > at)
        out.push(
          a[across] +
            ((at - a[along]) / (b[along] - a[along])) * (b[across] - a[across]),
        );
    });
  return out.sort((p, q) => p - q);
}

/** The radius of the circle a loop follows, else null. */
function circleRadius(loop: Loop, points: Pt[]): number | null {
  const { yMin, yMax, zMin, zMax } = regionBBox({ loops: [loop] });
  const y = (yMin + yMax) / 2;
  const z = (zMin + zMax) / 2;
  const r = Math.max(...points.map((p) => Math.hypot(p.y - y, p.z - z)));
  const area = Math.abs(loopSignedArea(loop.segs));
  return near(area, Math.PI * r * r) ? r : null;
}

/**
 * The radius of the corners at either end of a loop's straight side at
 * z = `at`, a side `length` long up to the corners themselves.
 */
function cornerRadius(
  loop: Loop,
  at: number,
  length: number,
  plate: number,
): number {
  const straight = loop.segs.flatMap((s) => {
    const ends = [segStart(s), segEnd(s)];
    return s.kind === "line" &&
      ends.every((p) => Math.abs(p.z - at) <= 1e-3 * plate)
      ? ends.map((p) => p.y)
      : [];
  });
  if (!straight.length) return length / 2;
  const r = (length - Math.max(...straight) + Math.min(...straight)) / 2;
  return r > 0.05 * plate ? r : 0;
}

function measured(region: Region): SectionDimensions | null {
  const outer = region.loops.filter((l) => l.role === "solid");
  const holes = region.loops.filter((l) => l.role === "hole");
  if (outer.length !== 1 || holes.length > 1) return null;

  const loops = [...outer, ...holes];
  const box = regionBBox(region);
  const { yMin, yMax, zMin, zMax } = box;
  const h = yMax - yMin;
  const b = zMax - zMin;
  const y = (yMin + yMax) / 2;
  const z = (zMin + zMax) / 2;
  const polygons = loops.map((l) =>
    polygoniseLoop(l, 1e-5 * bboxDiagonal(box)),
  );
  const [r, rHole] = loops.map((l, i) => circleRadius(l, polygons[i]!));

  if (holes.length) {
    if (r && rHole) return { kind: "chs", d: 2 * r, t: r - rHole };
    const sides = crossings(polygons, "y", y);
    const walls = [sides, crossings(polygons, "z", z)];
    if (walls.some((c) => c.length !== 4)) return null;
    const t = Math.min(...walls.flatMap(([p, q, u, v]) => [q! - p!, v! - u!]));
    const r_out = cornerRadius(loops[0]!, zMax, h, t);
    const r_in = cornerRadius(loops[1]!, sides[2]!, h - 2 * t, t);
    if (2 * r_out >= Math.min(h, b)) return null;
    return { kind: "rhs", h, b, t, r_out, r_in };
  }

  const area = Math.abs(loopSignedArea(loops[0]!.segs));
  if (near(area, h * b)) return { kind: "rect", h, b };
  if (r) return { kind: "round", d: 2 * r };

  const web = crossings(polygons, "y", y);
  // Close to the flange tips, clear of the root fillets.
  const tips = [-0.45, 0.45].map((at) => crossings(polygons, "z", z + at * b));
  if (web.length !== 2 || tips.some((c) => c.length !== 4)) return null;
  const t_w = web[1]! - web[0]!;
  const t_f = Math.min(...tips.flatMap(([p, q, u, v]) => [q! - p!, v! - u!]));
  const root = cornerRadius(loops[0]!, web[1]!, h - 2 * t_f, t_w);
  if (2 * (t_f + root) >= h || t_w + 2 * root >= b) return null;
  return { kind: "i", h, b, t_f, t_w, r: root };
}

/** @param commands  In any one length unit, which the profile is then in. */
export function outlineProfile(
  commands: readonly ShapeCommand[],
): SectionProfile | null {
  const region = regionFromCommands(commands);
  const dims = measured(region);
  if (!dims) return null;
  // A drawn circle's own area is too far off to compare: 2 % each way.
  if (dims.kind === "round") return dimensionsProfile(dims);
  try {
    const drawn = computeGeometric(region);
    const made = computeGeometric(
      regionFromCommands(buildFromDimensions(dims)),
    );
    const { yMin, yMax, zMin, zMax } = regionBBox(region);
    const same =
      near(drawn.area, made.area) &&
      near(drawn.i_y, made.i_y) &&
      near(drawn.i_z, made.i_z) &&
      near(drawn.centroid_y, (yMin + yMax) / 2, drawn.h) &&
      near(drawn.centroid_z, (zMin + zMax) / 2, drawn.b);
    return same ? dimensionsProfile(tidy(dims)) : null;
  } catch {
    // Sizes that no section can have.
    return null;
  }
}
