// The dimensions placed by hand, kept at the root of the model's JSON (recordKeys.ts):
// which two nodes and which way, never the length, so that they follow an edit.

import type { DimensionLine, Dimensions } from "~/lib/dimensionLines";
import { add, dot, sub, type Vec3 } from "~/lib/geometry";
import { getNodes } from "~/lib/modelTree";
import type { NumberOf } from "~/lib/nodeNumbers";
import { DIMENSIONS_KEY } from "~/lib/recordKeys";
import type FERS from "~/types/extendedFERS";

export const WAYS = ["straight", "level", "up"] as const;
/** From node to node; or how far apart they are on plan, or in height. */
export type Way = (typeof WAYS)[number];

export interface PlacedDimension {
  from: number;
  to: number;
  way: Way;
}

const NONE: PlacedDimension[] = [];

const isPlaced = (row: unknown): row is PlacedDimension => {
  const { from, to, way } = (row ?? {}) as Partial<PlacedDimension>;
  return (
    Number.isInteger(from) &&
    Number.isInteger(to) &&
    from !== to &&
    WAYS.some((one) => one === way)
  );
};

/** What a model carries, as far as it can be read: it is a file's text. */
export function placedDimensionsOf(doc: unknown): PlacedDimension[] {
  const rows = (doc as Record<string, unknown> | null)?.[DIMENSIONS_KEY];
  if (!Array.isArray(rows)) return NONE;
  return rows.every(isPlaced) ? rows : rows.filter(isPlaced);
}

export function withPlacedDimensions<T extends object>(
  target: T,
  rows: PlacedDimension[],
): T {
  if (rows.length > 0) return { ...target, [DIMENSIONS_KEY]: rows };
  if (!(DIMENSIONS_KEY in target)) return target;
  const { [DIMENSIONS_KEY]: _none, ...rest } = target;
  return rest as T;
}

/** The dimensions with their nodes; one goes when a node of it goes. */
export function mapDimensions(data: FERS, numberOf: NumberOf): FERS {
  const rows = placedDimensionsOf(data);
  if (rows.length === 0) return data;
  const kept = rows.flatMap((row) => {
    const from = numberOf(row.from);
    const to = numberOf(row.to);
    if (from === null || to === null || from === to) return [];
    return from === row.from && to === row.to ? [row] : [{ ...row, from, to }];
  });
  return kept.length === rows.length && kept.every((row, i) => row === rows[i])
    ? data
    : withPlacedDimensions(data, kept);
}

/** Without those on a node that is gone: the next node could get its number. */
export function dropGoneDimensions(data: FERS): FERS {
  if (placedDimensionsOf(data).length === 0) return data;
  const ids = new Set(getNodes(data).map(({ id }) => id));
  return mapDimensions(data, (id) => (ids.has(id) ? id : null));
}

const times = ({ X, Y, Z }: Vec3, by: number): Vec3 => ({
  X: X * by,
  Y: Y * by,
  Z: Z * by,
});
const lengthOf = (v: Vec3) => Math.sqrt(dot(v, v));

/** How long it is; zero for two nodes at one height, measured up. */
export function placedLength(way: Way, from: Vec3, to: Vec3, up: Vec3): number {
  const run = sub(to, from);
  const rise = dot(run, up);
  if (way === "up") return Math.abs(rise);
  return lengthOf(way === "level" ? sub(run, times(up, rise)) : run);
}

/** Against the noise of a difference, as `placedLength` is one. */
export const isLength = (length: number, from: Vec3, to: Vec3): boolean =>
  length > 1e-6 * lengthOf(sub(to, from));

/**
 * The line of a dimension that was placed: `clear` off its nodes, to the side
 * that is nearest to the outside of the model.
 */
export function placedLine(
  way: Way,
  from: Vec3,
  to: Vec3,
  { axes, min, max }: Pick<Dimensions, "axes" | "min" | "max">,
  clear: number,
): DimensionLine | null {
  const up = axes[2];
  const length = placedLength(way, from, to, up);
  if (!isLength(length, from, to)) return null;

  const run = sub(to, from);
  const rise = times(up, dot(run, up));
  const level = sub(run, rise);
  const measured = way === "up" ? rise : way === "level" ? level : run;
  const along = times(measured, 1 / length);
  const rest = sub(run, measured);
  // Two nodes that differ in height too have their level dimension over or under
  // both, and one of their heights stands beside both.
  const sides =
    way === "level" && isLength(lengthOf(rest), from, to)
      ? [up]
      : way === "up"
        ? [axes[0], axes[1]]
        : [up, axes[1], axes[0]];

  const middle = times(add(from, to), 0.5);
  const size = Math.max(...max.map((most, i) => most - min[i]!));
  let away: Vec3 | null = null;
  let best = -Infinity;
  for (const side of sides) {
    const square = sub(side, times(along, dot(side, along)));
    const part = lengthOf(square);
    if (part < 0.3) continue;
    const i = axes.indexOf(side);
    const out = dot(middle, side) - (min[i]! + max[i]!) / 2;
    // Under it, or behind, when it is as far to both sides.
    const sign = out > 1e-6 * size ? 1 : -1;
    const far = Math.abs(out) / size;
    if (far > best + 1e-6) {
      best = far;
      away = times(square, sign / part);
    }
  }
  if (!away) return null;

  const [a, b] = [dot(from, away), dot(to, away)];
  const reach = Math.max(a, b) + clear;
  const start = add(from, times(away, reach - a));
  return {
    feet: [from, to],
    ends: [start, add(start, measured)],
    away,
    length,
    textAt: 0.5,
    // Before those the model has of itself.
    priority: 10 * size,
  };
}
