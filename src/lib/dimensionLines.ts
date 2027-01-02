// The dimensions of a model as a drawing gives them: from node to node on the
// model as it was drawn, so without end offsets and without the profile's size.

import { getMembers, getNodalSupports, getNodes } from "~/lib/modelTree";
import { dot, unit, type Vec3 } from "~/lib/geometry";
import type FERS from "~/types/extendedFERS";

type Axis = "X" | "Y" | "Z";
type Triple = [right: number, front: number, up: number];

export interface Dimensions {
  /** Unit directions: along the model to the right, to the front, and up. */
  axes: [Vec3, Vec3, Vec3];
  /** The extent along each of them, in model units. */
  min: Triple;
  max: Triple;
  /**
   * Per direction the rows of a dimension chain, from the model outwards. A row
   * is the places it measures between; the last one is the overall size.
   */
  rows: [number[][], number[][], number[][]];
}

/** Right and front for someone who stands in front of the model. */
const GROUND: Record<Axis, [Vec3, Vec3]> = {
  Y: [
    { X: 1, Y: 0, Z: 0 },
    { X: 0, Y: 0, Z: 1 },
  ],
  Z: [
    { X: 1, Y: 0, Z: 0 },
    { X: 0, Y: -1, Z: 0 },
  ],
  X: [
    { X: 0, Y: -1, Z: 0 },
    { X: 0, Y: 0, Z: 1 },
  ],
};

/** Of its length, how far a member may lean and still be upright or level. */
const LEAN = 0.01;

const mix = (a: Vec3, p: number, b: Vec3, q: number): Vec3 => ({
  X: p * a.X + q * b.X,
  Y: p * a.Y + q * b.Y,
  Z: p * a.Z + q * b.Z,
});

/** The different places among `values`, in order; what lies within `tol` is one place. */
export function places(values: number[], tol: number): number[] {
  const sorted = [...values].sort((a, b) => a - b);
  const found: number[] = [];
  for (const value of sorted)
    if (found.length === 0 || value - found[found.length - 1]! > tol)
      found.push(value);
  const last = sorted[sorted.length - 1];
  // The chain ends where the model does.
  if (found.length > 1 && last !== undefined) found[found.length - 1] = last;
  return found;
}

const placeOf = (found: number[], value: number, tol: number) =>
  found.findIndex((at) => Math.abs(at - value) <= 2 * tol);

/**
 * How far the model is turned in plan, in radians within ±45°: the direction, or
 * the one square to it, that most of its level length runs in.
 */
function turnInPlan(runs: [number, number][]): number {
  const STEP = 0.5;
  const lengths = new Map<number, { length: number; sum: number }>();
  for (const [x, y] of runs) {
    const length = Math.hypot(x, y);
    if (length === 0) continue;
    let angle = ((Math.atan2(y, x) * 180) / Math.PI + 360) % 90;
    if (angle > 90 - STEP / 2) angle -= 90;
    const key = Math.round(angle / STEP);
    const at = lengths.get(key) ?? { length: 0, sum: 0 };
    at.length += length;
    at.sum += length * angle;
    lengths.set(key, at);
  }
  const best = [...lengths].reduce<[number, { length: number; sum: number }]>(
    // A tie goes to the global axes.
    (most, one) => (one[1].length > most[1].length * 1.001 ? one : most),
    [0, lengths.get(0) ?? { length: 0, sum: 0 }],
  );
  if (best[0] === 0) return 0;
  const angle = best[1].sum / best[1].length;
  return ((angle > 45 ? angle - 90 : angle) * Math.PI) / 180;
}

/** A direction that is left out is fixed. */
function holdsUp(condition: unknown): boolean {
  const type = (condition as { condition_type?: string } | null | undefined)
    ?.condition_type;
  return type == null || type.toLowerCase() !== "free";
}

/** The chains that measure something the next one out does not. */
const withOverall = (...chains: number[][]): number[][] => {
  const overall = chains[chains.length - 1]!;
  if (overall.length < 2) return [];
  return chains.filter(
    (chain, i) =>
      i === chains.length - 1 ||
      (chain.length > 2 && chain.length > chains[i + 1]!.length),
  );
};

/**
 * The dimensions of the part of a model that is on screen: the bays between its
 * columns, its levels, and its overall sizes; the overall sizes only where the
 * columns stand in no rows. Null when there is nothing to measure.
 */
export function dimensionsOf(
  data: FERS,
  up: Axis,
  isVisible: (memberId: number) => boolean = () => true,
  plateNodeIds: Iterable<number> = [],
): Dimensions | null {
  const nodes = new Map(getNodes(data).map((node) => [node.id, node]));
  const members = getMembers(data).flatMap((member) => {
    const start = nodes.get(member.start_node_id);
    const end = nodes.get(member.end_node_id);
    return start && end && isVisible(member.id) ? [{ start, end }] : [];
  });
  const used = new Map(
    members.flatMap(({ start, end }) => [
      [start.id, start],
      [end.id, end],
    ]),
  );
  const framed = new Set(used.keys());
  for (const id of plateNodeIds) {
    const node = nodes.get(id);
    if (node) used.set(id, node);
  }
  if (used.size < 2) return null;

  const [east, south] = GROUND[up];
  const turn = turnInPlan(
    members.map(({ start, end }) => {
      const run = mix(end, 1, start, -1);
      return [dot(run, east), dot(run, south)];
    }),
  );
  const axes: Dimensions["axes"] = [
    mix(east, Math.cos(turn), south, Math.sin(turn)),
    mix(east, -Math.sin(turn), south, Math.cos(turn)),
    unit(up),
  ];
  const at = new Map(
    [...used].map(([id, node]) => [
      id,
      axes.map((axis) => dot(node, axis)) as Triple,
    ]),
  );
  const all = [...at.values()];
  const min = [0, 1, 2].map((i) =>
    all.reduce((least, p) => Math.min(least, p[i]!), Infinity),
  ) as Triple;
  const max = [0, 1, 2].map((i) =>
    all.reduce((most, p) => Math.max(most, p[i]!), -Infinity),
  ) as Triple;
  const size = Math.max(...max.map((value, i) => value - min[i]!));
  if (!(size > 0)) return null;
  const tol = 1e-4 * size;
  // An imperfection, or a joint a little beside its column, is no width.
  const tols = max.map((value, i) =>
    value - min[i]! < 0.01 * size ? value - min[i]! : tol,
  ) as Triple;
  const ends = (i: number) => places([min[i]!, max[i]!], tols[i]!);

  // Where the model stands: on the supports that carry it, and on the uprights
  // that start at its base.
  const carries = new Set(
    getNodalSupports(data)
      .filter((support) => holdsUp(support[up]))
      .map(({ id }) => id),
  );
  const isFoot = (id: number) => {
    const support = nodes.get(id)?.nodal_support;
    return support != null && carries.has(support);
  };
  const uprights = members.flatMap(({ start, end }) => {
    const a = at.get(start.id)!;
    const b = at.get(end.id)!;
    const rise = Math.abs(b[2] - a[2]);
    if (Math.hypot(b[0] - a[0], b[1] - a[1]) > LEAN * rise) return [];
    return a[2] < b[2]
      ? [{ foot: start.id, low: a, high: b }]
      : [{ foot: end.id, low: b, high: a }];
  });
  const feet = [
    ...[...framed].filter(isFoot).map((id) => at.get(id)!),
    ...uprights
      .filter(({ foot, low }) => isFoot(foot) || low[2] - min[2] <= tol)
      .map(({ low }) => low),
  ];

  const lines = [0, 1].map((i) =>
    places(
      feet.map((foot) => foot[i]!),
      tols[i]!,
    ),
  ) as [number[], number[]];
  const spotOf = (p: Triple): string =>
    `${placeOf(lines[0], p[0], tols[0])} ${placeOf(lines[1], p[1], tols[1])}`;
  const spots = new Set(feet.map(spotOf));
  // Columns in rows share their lines; each on its own, a chain tells nothing.
  const inRows = lines[0].length + lines[1].length <= spots.size + 1;
  const bays = (i: 0 | 1) =>
    withOverall(
      inRows ? places([min[i], ...lines[i], max[i]], tols[i]) : ends(i),
      ends(i),
    );

  const corners = new Set(
    [0, lines[0].length - 1].flatMap((a) =>
      [0, lines[1].length - 1].map((b) => `${a} ${b}`),
    ),
  );
  const tops = new Map<string, number>();
  for (const { high } of uprights) {
    const spot = spotOf(high);
    if (corners.has(spot) && spots.has(spot))
      tops.set(spot, Math.max(tops.get(spot) ?? -Infinity, high[2]));
  }
  const upright = new Set(uprights.map(({ high, low }) => [high, low]).flat());
  const floors = members.flatMap(({ start, end }) => {
    const a = at.get(start.id)!;
    const b = at.get(end.id)!;
    const run = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (run === 0 || Math.abs(b[2] - a[2]) > LEAN * run) return [];
    return [a, b].filter((p) => upright.has(p)).map((p) => p[2]);
  });
  const main = [min[2], ...tops.values(), max[2]];

  return {
    axes,
    min,
    max,
    rows: [
      bays(0),
      bays(1),
      withOverall(
        places([...main, ...floors], tols[2]),
        places(main, tols[2]),
        ends(2),
      ),
    ],
  };
}

export interface DimensionLine {
  /** Where its two extension lines start, at the model. */
  feet: [Vec3, Vec3];
  /** The ends of the line itself. */
  ends: [Vec3, Vec3];
  /** From the model to the line. */
  away: Vec3;
  /** In model units. */
  length: number;
  /** Where along the line its text stands, from 0 to 1. */
  textAt: number;
  /** Where two texts meet, the highest stays. */
  priority: number;
}

/** Where a text is clear of those in the row before: in the middle, if it can. */
function clearOf(others: number[], from: number, to: number): number {
  const room = (at: number) =>
    Math.min(...others.map((one) => Math.abs(from + at * (to - from) - one))) /
    (to - from);
  let best = 0.5;
  for (const at of [0.4, 0.6, 0.3, 0.7, 0.2, 0.8])
    if (room(best) < 0.25 && room(at) > room(best) + 0.01) best = at;
  return best;
}

/** Where the model is looked at from. */
export interface Look {
  /** The side the camera is on: 1 right and in front, -1 left and behind. */
  near: [right: 1 | -1, front: 1 | -1];
  /** The directions, of `axes`, that are looked along. */
  endOn: [boolean, boolean, boolean];
  /** From the side: neither from above nor from below. */
  isLevel: boolean;
}

/**
 * Where the lines are drawn, in model units, per direction: on the near side of
 * the model, and up the corner that is on the left. None in a direction that is
 * looked along: there a line is a point, with its number on it.
 */
export function linesAround(
  { axes, min, max, rows }: Dimensions,
  { near, endOn, isLevel }: Look,
  /** From the model to the first row, and from row to row. */
  { clear, step }: { clear: number; step: number },
): DimensionLine[] {
  const point = (p: Triple): Vec3 =>
    axes.reduce((sum, axis, i) => mix(sum, 1, axis, p[i]!), {
      X: 0,
      Y: 0,
      Z: 0,
    });
  const edge = (i: 0 | 1, side: number) => (side > 0 ? max[i] : min[i]);
  const chain = (i: 0 | 1 | 2, corner: Triple, outward: Triple) => {
    if (endOn[i]) return [];
    const away = point(outward);
    const size = Math.hypot(...outward);
    // Rows of heights stand beside each other, so that their texts would meet.
    const isUp = i === 2;
    let texts: number[] = [];
    return rows[i].flatMap((row, nth) => {
      const before = texts;
      texts = [];
      return row.slice(1).map((to, k): DimensionLine => {
        const feet = [row[k]!, to].map((value) => {
          const p: Triple = [...corner];
          p[i] = value;
          return point(p);
        }) as [Vec3, Vec3];
        const reach = (clear + nth * step) / size;
        const textAt =
          isUp && before.length > 0 ? clearOf(before, row[k]!, to) : 0.5;
        texts.push(row[k]! + textAt * (to - row[k]!));
        return {
          feet,
          ends: feet.map((foot) => mix(foot, 1, away, reach)) as [Vec3, Vec3],
          away: mix(away, 1 / size, away, 0),
          length: to - row[k]!,
          textAt,
          // The eaves before the total, and the total before a sliver.
          priority:
            (to - row[k]!) * (isUp && nth < rows[i].length - 1 ? 1.5 : 1),
        };
      });
    });
  };

  const [right, front] = near;
  // From the side the ground is a line: what lies on it hangs under it then.
  const flat = (outward: Triple): Triple => (isLevel ? [0, 0, -1] : outward);
  // The left hand of whoever looks from there.
  const left: Triple = [
    endOn[0] || rows[0].length === 0 ? 0 : -front,
    endOn[1] || rows[1].length === 0 ? 0 : right,
    0,
  ];
  if (left[0] === 0 && left[1] === 0) left[0] = -front;
  return [
    ...chain(0, [0, edge(1, front), min[2]], flat([0, front, 0])),
    ...chain(1, [edge(0, right), 0, min[2]], flat([right, 0, 0])),
    ...chain(
      2,
      [edge(0, left[0] || right), edge(1, left[1] || front), 0],
      left,
    ),
  ];
}

const DECIMALS: Record<string, number> = { mm: 0, cm: 1, m: 3, in: 2, ft: 3 };

/** "6.25 m": a length in the unit it is shown in, with that unit. */
export const dimensionText = (length: number, unit: string): string =>
  `${Number(length.toFixed(DECIMALS[unit] ?? 3))} ${unit}`;
