/**
 * Reinforcement of concrete sections that are no rectangle: a ring of bars in a
 * circle, and rows of bars laid in an outline. The counterpart of
 * `reinforcement.ts`, with its axes and units; positions are from the centroid,
 * as the model stores them.
 */

import type {
  ReinforcingBar,
  Section,
  SectionReinforcement,
  ShapeCommand,
  ShapePath,
} from "~/types";

import { regionFromCommands } from "./computeSection";
import { computeGeometric } from "./geometricProperties";
import {
  bboxDiagonal,
  bboxOfPoints,
  pointInPolygon,
  polygoniseLoop,
  regionBBox,
} from "./geometry";
import {
  rectangleSides,
  type FaceBars,
  type LayoutError,
  type LinkLayout,
} from "./reinforcement";
import type { Pt } from "./types";

/** The loops of a section's concrete, arcs in pieces, from its centroid. */
export interface ConcreteOutline {
  loops: Pt[][];
  area: number;
}

export type ConcreteShape =
  | { kind: "rectangle"; dy: number; dz: number }
  | { kind: "circle"; d: number }
  | { kind: "outline"; outline: ConcreteOutline };

/** Null for a drawing that encloses no area. */
export function outlineOf(
  commands: readonly ShapeCommand[],
): ConcreteOutline | null {
  try {
    const region = regionFromCommands([...commands]);
    const { area, centroid_y, centroid_z } = computeGeometric(region);
    const sagitta = 1e-4 * bboxDiagonal(regionBBox(region));
    const loops = region.loops.map((loop) =>
      polygoniseLoop(loop, sagitta).map((p) => ({
        y: p.y - centroid_y,
        z: p.z - centroid_z,
      })),
    );
    return area > 0 ? { loops, area } : null;
  } catch {
    return null;
  }
}

/** The diameter where A and both I are those of one solid circle, within 1 %. */
export function circleDiameter(
  s: Pick<Section, "area" | "i_y" | "i_z">,
): number | null {
  if (!(s.area > 0)) return null;
  const round = s.area ** 2 / (4 * Math.PI);
  const near = (i: number) => Math.abs(i - round) <= 0.01 * round;
  return near(s.i_y) && near(s.i_z) ? Math.sqrt((4 * s.area) / Math.PI) : null;
}

/** What the concrete check takes a section for, by the engine's own rules. */
export function concreteShape(
  section: Section,
  paths: readonly ShapePath[],
): ConcreteShape | null {
  const path = paths.find((p) => p.id === section.shape_path);
  const drawn = path ? outlineOf(path.shape_commands) : null;
  const box = drawn && bboxOfPoints(drawn.loops.flat());
  const fills = (dy: number, dz: number) =>
    !box ||
    (Math.abs(box.yMax - box.yMin - dy) <= 0.01 * dy &&
      Math.abs(box.zMax - box.zMin - dz) <= 0.01 * dz);
  const sides = rectangleSides(section);
  if (sides && fills(sides.dy, sides.dz))
    return { kind: "rectangle", ...sides };
  const d = circleDiameter(section);
  if (d != null && fills(d, d)) return { kind: "circle", d };
  return drawn && { kind: "outline", outline: drawn };
}

export interface RingLayout {
  /** To the hoops, or to the bars where there are none. */
  cover: number;
  bars: FaceBars;
  links?: LinkLayout | null;
  fYk?: number | null;
}

const tidy = (v: number) => Number(v.toPrecision(12)) || 0;

/** Bars evenly round, the first at the +y side. */
export function barsOfRing(
  d: number,
  { cover, bars, links }: RingLayout,
): ReinforcingBar[] | { error: LayoutError } {
  const { count, diameter } = bars;
  const radius = d / 2 - cover - (links?.diameter ?? 0) - diameter / 2;
  if (!(radius > 0)) return { error: "noDepth" };
  if (count > 1 && 2 * radius * Math.sin(Math.PI / count) < diameter)
    return { error: "noWidth" };
  return Array.from({ length: count }, (_, i) => {
    const angle = (2 * Math.PI * i) / count;
    const at = (v: number) => (Math.abs(v) < 1e-12 ? 0 : tidy(radius * v));
    return { y: at(Math.cos(angle)), z: at(Math.sin(angle)), diameter };
  });
}

/** The ring a set of bars was made from; null when they are not one. */
export function ringOfReinforcement(
  d: number,
  r: SectionReinforcement,
): RingLayout | null {
  const bars = r.bars ?? [];
  const first = bars[0];
  if (!first) return null;
  const links = r.links;
  const cover =
    d / 2 -
    Math.hypot(first.y, first.z) -
    first.diameter / 2 -
    (links?.diameter ?? 0);
  if (cover < -1e-6 * d) return null;
  const layout: RingLayout = {
    cover: Math.max(tidy(cover), 0),
    bars: { count: bars.length, diameter: first.diameter },
    links: links && {
      diameter: links.diameter,
      spacing: links.spacing,
      legsY: links.legs_y ?? 2,
      legsZ: links.legs_z ?? 2,
    },
    fYk: r.f_yk ?? null,
  };
  const again = barsOfRing(d, layout);
  if ("error" in again) return null;
  const same = (a: ReinforcingBar, b: ReinforcingBar) =>
    Math.hypot(a.y - b.y, a.z - b.z) <= 1e-6 * d &&
    Math.abs(a.diameter - b.diameter) <= 1e-6 * d;
  return again.every((a) => bars.some((b) => same(a, b))) ? layout : null;
}

export type Side = "bottom" | "top" | "left" | "right";

/** Where a line across the concrete lies in it, as intervals along the line. */
function chords(
  loops: Pt[][],
  at: number,
  along: "y" | "z",
): [number, number][] {
  const across = along === "y" ? "z" : "y";
  const cuts: number[] = [];
  for (const loop of loops)
    loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length]!;
      if (a[across] > at === b[across] > at) return;
      const t = (at - a[across]) / (b[across] - a[across]);
      cuts.push(a[along] + t * (b[along] - a[along]));
    });
  cuts.sort((p, q) => p - q);
  const out: [number, number][] = [];
  for (let i = 0; i + 1 < cuts.length; i += 2)
    out.push([cuts[i]!, cuts[i + 1]!]);
  return out;
}

/**
 * One row of bars along a side, `inset` (cover and link) inside the concrete,
 * spread over the width it has there. Where that width is in parts, as at the
 * top of a U, each part gets its share.
 */
export function rowInOutline(
  { loops }: ConcreteOutline,
  side: Side,
  { count, diameter }: FaceBars,
  inset: number,
): ReinforcingBar[] | { error: LayoutError } {
  const { yMin, yMax, zMin, zMax } = bboxOfPoints(loops.flat());
  const back = inset + diameter / 2;
  const [at, along] = {
    bottom: [yMin + back, "z"] as const,
    top: [yMax - back, "z"] as const,
    left: [zMin + back, "y"] as const,
    right: [zMax - back, "y"] as const,
  }[side];
  const parts = chords(loops, at, along)
    .map(([a, b]) => ({ from: a + back, room: b - a - 2 * back, n: 0 }))
    .filter((p) => p.room >= 0);
  if (parts.length === 0) return { error: "noWidth" };
  // One bar at a time to the part where they lie farthest apart.
  const apart = (p: { room: number; n: number }) =>
    p.n ? p.room / p.n : Infinity;
  for (let i = 0; i < count; i++)
    parts.reduce((a, b) => (apart(b) > apart(a) ? b : a)).n += 1;
  const bars: ReinforcingBar[] = [];
  for (const { from, room, n } of parts) {
    if (n > 1 && room / (n - 1) < diameter * (1 - 1e-9))
      return { error: "noWidth" };
    for (let i = 0; i < n; i++) {
      const v = tidy(n === 1 ? from + room / 2 : from + (room * i) / (n - 1));
      const c = Math.abs(v) < 1e-9 * (zMax - zMin) ? 0 : v;
      bars.push(
        along === "z"
          ? { y: tidy(at), z: c, diameter }
          : { y: c, z: tidy(at), diameter },
      );
    }
  }
  return bars;
}

export interface OutlineLayout {
  /** To the links, or to the bars where there are none. */
  cover: number;
  rows: Partial<Record<Side, FaceBars>>;
  /** Bars placed one by one. */
  others: ReinforcingBar[];
  links?: LinkLayout | null;
  fYk?: number | null;
}

export const SIDES = ["bottom", "top", "left", "right"] as const;

/** The bars of a layout; two rows that meet share the bar in their corner. */
export function barsOfOutline(
  outline: ConcreteOutline,
  { cover, rows, others, links }: OutlineLayout,
): ReinforcingBar[] | { error: LayoutError | "outside" } {
  const bars: ReinforcingBar[] = [];
  for (const side of SIDES) {
    const row = rows[side];
    if (!row || row.count < 1) continue;
    const laid = rowInOutline(
      outline,
      side,
      row,
      cover + (links?.diameter ?? 0),
    );
    if ("error" in laid) return laid;
    const free = (a: ReinforcingBar) =>
      bars.every(
        (b) =>
          Math.hypot(a.y - b.y, a.z - b.z) >= (a.diameter + b.diameter) / 2.001,
      );
    bars.push(...laid.filter(free));
  }
  bars.push(...others);
  return bars.every((b) => barInOutline(outline, b))
    ? bars
    : { error: "outside" };
}

/** The rows a set of bars has along the sides; the bars left over are `others`. */
export function outlineLayoutOf(
  outline: ConcreteOutline,
  r: SectionReinforcement,
): OutlineLayout {
  const { yMin, yMax, zMin, zMax } = bboxOfPoints(outline.loops.flat());
  const tol = 1e-6 * Math.max(yMax - yMin, zMax - zMin);
  const all = r.bars ?? [];
  const inside = {
    bottom: (b: ReinforcingBar) => b.y - yMin,
    top: (b: ReinforcingBar) => yMax - b.y,
    left: (b: ReinforcingBar) => b.z - zMin,
    right: (b: ReinforcingBar) => zMax - b.z,
  };
  const same = (a: ReinforcingBar, b: ReinforcingBar) =>
    Math.hypot(a.y - b.y, a.z - b.z) <= tol &&
    Math.abs(a.diameter - b.diameter) <= tol;
  const rows: OutlineLayout["rows"] = {};
  const taken = new Set<ReinforcingBar>();
  let inset: number | null = null;
  for (const side of SIDES) {
    const back = (b: ReinforcingBar) => inside[side](b) - b.diameter / 2;
    const least = Math.min(...all.map(back));
    if (inset != null && Math.abs(least - inset) > tol) continue;
    const row = all.filter((b) => Math.abs(back(b) - least) <= tol);
    const bars = { count: row.length, diameter: row[0]?.diameter ?? 0 };
    if (!row.length || row.every((b) => taken.has(b))) continue;
    const laid = rowInOutline(outline, side, bars, least);
    if ("error" in laid) continue;
    if (!laid.every((a) => row.some((b) => same(a, b)))) continue;
    inset = least;
    rows[side] = bars;
    row.forEach((b) => taken.add(b));
  }
  const links = r.links;
  return {
    cover: Math.max(tidy((inset ?? 0) - (links?.diameter ?? 0)), 0),
    rows,
    others: all.filter((b) => !taken.has(b)),
    links: links && {
      diameter: links.diameter,
      spacing: links.spacing,
      legsY: links.legs_y ?? 2,
      legsZ: links.legs_z ?? 2,
    },
    fYk: r.f_yk ?? null,
  };
}

/** Whether a bar lies wholly inside the concrete, a thousandth of it to spare. */
export function barInOutline(
  { loops }: ConcreteOutline,
  bar: ReinforcingBar,
): boolean {
  const { yMin, yMax, zMin, zMax } = bboxOfPoints(loops.flat());
  const within = loops.filter((l) => pointInPolygon(bar, l)).length % 2 === 1;
  let nearest = Infinity;
  for (const loop of loops)
    loop.forEach((a, i) => {
      const b = loop[(i + 1) % loop.length]!;
      const [ey, ez] = [b.y - a.y, b.z - a.z];
      const size = ey ** 2 + ez ** 2;
      const t = size
        ? Math.min(
            Math.max(((bar.y - a.y) * ey + (bar.z - a.z) * ez) / size, 0),
            1,
          )
        : 0;
      nearest = Math.min(
        nearest,
        Math.hypot(bar.y - a.y - t * ey, bar.z - a.z - t * ez),
      );
    });
  const slack = 1e-3 * Math.min(yMax - yMin, zMax - zMin);
  return within && nearest >= bar.diameter / 2 - slack;
}
