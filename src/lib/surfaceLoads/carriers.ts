// Who carries a surface load, by the engine's own rule (`surface_loads.rs`): of the
// members in its plane those along its distribution direction, each half-way to the
// next one, and the outer ones to the edge of the load.

import { add, dot, scale, unitOf, type Vec3 } from "~/lib/geometry";
import { downOf } from "~/lib/gravityDirection";
import { getNodes, getPlateElements, getPlateSurfaces } from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import { MemberType, type Model, type SurfaceLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  between,
  cross2,
  dot2,
  flatten,
  heightOver,
  isConvex,
  isInside,
  meanOf,
  minus,
  nearPlane,
  overlapOf,
  PARALLEL,
  planeOf,
  reachOf,
  signedArea,
  type Plane,
  type Point,
} from "./plane";

/** A piece this nearly along a line, and within reach of it, is part of it. */
const PIECE_PARALLEL = 0.9;
/** The part of a load that may go missing before a direction counts as one that leaves some. */
const MOST = 0.05;

type Name =
  | "purlins"
  | "rafters"
  | "rails"
  | "columns"
  | "X"
  | "Y"
  | "Z"
  | "slanting";

/**
 * What the members that carry are called, or the axis they run along. A floor at an
 * angle in plan has slanting ones both ways: the second are "slanting-2".
 */
export type Way = Name | `slanting-${number}`;

export const nameOf = (way: Way): Name => way.split("-")[0] as Name;

const toldApart = (ways: Bearing[]): Bearing[] =>
  ways.map((bearing, i) => {
    const name = nameOf(bearing.way);
    const before = ways.slice(0, i).filter((w) => nameOf(w.way) === name);
    const way = before.length ? (`${name}-${before.length + 1}` as Way) : name;
    return { ...bearing, way };
  });

export interface Bearing {
  /** Along the members that carry, in the plane of the load. */
  direction: Vec3;
  way: Way;
  members: number[];
  /** The smallest and the largest distance from one line of them to the next. */
  spacing: [number, number] | null;
  /** The part of the load that reaches none of them, 0 to 1. */
  lost: number;
  /** The largest span the surface makes from line to line; past the last one twice as far. */
  span: number;
}

/** "otherWay": there are members under it, but none along the direction it was given. */
export type Trouble = "flat" | "inward" | "nobody" | "otherWay";

export interface Carried {
  area: number;
  /** cos of its slope: the ground under it over its own area. 0 for a wall. */
  level: number;
  /** Plates take a load alone: the part of it that lies on none, or null without any. */
  offPlates: number | null;
  /** The one the engine uses, where members carry it. */
  bearing: Bearing | null;
  /** Why the engine refuses the load as it is. */
  trouble: Trouble | null;
}

export interface WorkLine {
  id: number;
  type: MemberType;
  nodes: [number, number];
  a: Vec3;
  b: Vec3;
}

/** Up, as the model's own weight has it. */
export function upOf(data: FERS): Vec3 {
  return scale(downOf(data.analysis?.options?.gravity_direction), -1);
}

/** Worked out once for a model, for as long as its down and its unit of length stay too. */
export function onceFor<T>(make: (data: FERS) => T): (data: FERS) => T {
  const kept = new WeakMap<Model, { as: string; made: T }>();
  return (data) => {
    const { X, Y, Z } = upOf(data);
    const as = [X, Y, Z, metresPerModelLength(data)].join();
    const known = kept.get(data.model);
    if (known?.as === as) return known.made;
    const made = make(data);
    kept.set(data.model, { as, made });
    return made;
  };
}

/** The members of a model between their work points: node and end offset. */
export const workLines = onceFor(({ model }): WorkLine[] => {
  const nodes = new Map((model.nodes ?? []).map((n) => [n.id, n]));
  return (model.members ?? []).flatMap((m): WorkLine[] => {
    const [start, end] = [nodes.get(m.start_node_id), nodes.get(m.end_node_id)];
    if (!start || !end) return [];
    const none = { X: 0, Y: 0, Z: 0 };
    return [
      {
        id: m.id,
        type: m.member_type ?? MemberType.Normal,
        nodes: [start.id, end.id],
        a: add(start, { ...none, ...m.start_offset }),
        b: add(end, { ...none, ...m.end_offset }),
      },
    ];
  });
});

/** Members that bend carry; a rod, a strut or a rigid part between them does not. */
const bends = (type: MemberType) => type === MemberType.Normal;

interface Piece {
  id: number;
  type: MemberType;
  start: Point;
  end: Point;
  axis: Point;
  length: number;
  t0: number;
  t1: number;
}

const at = (p: Piece, t: number) => between(p.start, p.end, t);
const middle = (p: Piece) => at(p, (p.t0 + p.t1) / 2);
const loaded = (p: Piece) => p.length * (p.t1 - p.t0);

/** What is left of a stretch inside an edge its two ends are these distances inside. */
function cutAt(
  [from, to]: [number, number],
  start: number,
  end: number,
): [number, number] | null {
  if (start < -1e-12 && end < -1e-12) return null;
  if (start >= -1e-12 && end >= -1e-12) return [from, to];
  const t = start / (start - end);
  const left: [number, number] =
    start < -1e-12 ? [Math.max(from, t), to] : [from, Math.min(to, t)];
  return left[0] - left[1] <= 1e-12 ? left : null;
}

/** The part of a segment inside a convex ring; `tol` outside an edge it runs along still is. */
function clip(
  start: Point,
  end: Point,
  ring: Point[],
  tol: number,
  metres: number,
): [number, number] | null {
  const way = Math.sign(signedArea(ring));
  const run = minus(end, start);
  const edges = ring.map((a, i) => {
    const edge = minus(ring[(i + 1) % ring.length]!, a);
    const size = Math.hypot(...edge);
    // Times the length of the side [m²], as in the engine: one without a length
    // (a corner typed twice) then cuts nothing.
    const inside = (p: Point) => way * cross2(edge, minus(p, a)) * metres ** 2;
    return {
      along: Math.abs(dot2(edge, run)) >= PARALLEL * size * Math.hypot(...run),
      ends: [inside(start), inside(end)] as Point,
      reach: tol * size * metres ** 2,
    };
  });
  let part: [number, number] | null = [0, 1];
  for (const { along, ends } of edges)
    if (!along) part = part && cutAt(part, ...ends);
  const crossed = part;
  for (const { along, ends, reach } of edges) {
    if (!along || !crossed) continue;
    const beside = crossed.every(
      (t) => Math.abs(ends[0] * (1 - t) + ends[1] * t) <= 5 * reach,
    );
    const give = beside ? reach : 0;
    part = part && cutAt(part, ends[0] + give, ends[1] + give);
  }
  return part;
}

function piecesUnder(
  members: WorkLine[],
  { plane, ring, tol, metres }: Under,
): Piece[] {
  const low = [0, 1].map((k) => Math.min(...ring.map((p) => p[k]!)) - tol);
  const high = [0, 1].map((k) => Math.max(...ring.map((p) => p[k]!)) + tol);
  return members.flatMap((m): Piece[] => {
    const off: Point = [heightOver(plane, m.a), heightOver(plane, m.b)];
    if (off.every((d) => d > tol) || off.every((d) => d < -tol)) return [];
    const [start, end] = [flatten(plane, m.a), flatten(plane, m.b)];
    const isClear = [0, 1].some(
      (k) =>
        Math.max(start[k]!, end[k]!) < low[k]! ||
        Math.min(start[k]!, end[k]!) > high[k]!,
    );
    if (isClear) return [];
    const run = minus(end, start);
    const length = Math.hypot(...run);
    const chord = Math.hypot(m.b.X - m.a.X, m.b.Y - m.a.Y, m.b.Z - m.a.Z);
    if (!(length > 1e-12) || length < PARALLEL * chord) return [];
    const part = clip(start, end, ring, tol, metres);
    if (!part || part[1] - part[0] <= 1e-9) return [];
    const isOff = part.some(
      (t) => Math.abs(off[0] + t * (off[1] - off[0])) > tol,
    );
    if (isOff) return [];
    const [t0, t1] = part;
    const axis: Point = [run[0] / length, run[1] / length];
    return [{ id: m.id, type: m.type, start, end, axis, length, t0, t1 }];
  });
}

/** The straight line that fits a growing set of pieces best, measured from the first. */
function fitOf(seed: Piece) {
  const origin = middle(seed);
  const half = loaded(seed) / 2;
  const sum = { length: 0, along: 0, across: 0, mixed: 0, square: 0 };
  const place = (p: Point): Point => {
    const arm = minus(p, origin);
    return [dot2(seed.axis, arm), cross2(seed.axis, arm)];
  };
  const add = (piece: Piece) => {
    const length = loaded(piece);
    const [s, p] = place(middle(piece));
    const [ds, dp] = minus(
      place(at(piece, piece.t1)),
      place(at(piece, piece.t0)),
    );
    sum.length += length;
    sum.along += length * s;
    sum.across += length * p;
    sum.mixed += length * (s * p + (ds * dp) / 12);
    sum.square += length * (s * s + (ds * ds) / 12);
  };
  add(seed);
  return {
    add,
    distance(piece: Piece, tol: number): number | null {
      const [s, p] = place(middle(piece));
      const isAlong = Math.abs(dot2(piece.axis, seed.axis)) >= PIECE_PARALLEL;
      const within = Math.abs(p) <= tol * (2 + Math.abs(s) / half);
      return isAlong && within ? Math.abs(s) : null;
    },
    holds(piece: Piece, tol: number): boolean {
      const { length, mixed, square } = sum;
      const [s0, p0] = [sum.along / length, sum.across / length];
      const slope = (mixed - length * s0 * p0) / (square - length * s0 * s0);
      return [piece.t0, piece.t1].every((t) => {
        const [s, p] = place(at(piece, t));
        return Math.abs(p - p0 - slope * (s - s0)) <= tol;
      });
    },
  };
}

/** The pieces sorted into the straight lines they lie on: end to end, apart or side by side. */
function straightLines(pieces: Piece[], tol: number): Piece[][] {
  let left = [...pieces].sort((a, b) => loaded(b) - loaded(a));
  const found: Piece[][] = [];
  while (left.length > 0) {
    const [seed, ...others] = left;
    const fit = fitOf(seed!);
    const line = [seed!];
    const waiting = others
      .map((piece) => ({ piece, far: fit.distance(piece, tol) }))
      .filter((w): w is { piece: Piece; far: number } => w.far !== null)
      // Nearest first: a line of short pieces is known better the longer it gets.
      .sort((a, b) => a.far - b.far);
    for (const { piece } of waiting) {
      if (!fit.holds(piece, tol)) continue;
      fit.add(piece);
      line.push(piece);
    }
    const taken = new Set(line);
    left = left.filter((piece) => !taken.has(piece));
    found.push(line);
  }
  // In the order of the model: of two directions with as many lines the engine
  // takes the first.
  const place = new Map(pieces.map((piece, i) => [piece, i]));
  const inOrder = (a: Piece, b: Piece) => place.get(a)! - place.get(b)!;
  return found
    .map((line) => line.sort(inOrder))
    .sort(([a], [b]) => inOrder(a!, b!));
}

const spanAlong = (piece: Piece, axis: Point): [number, number] => {
  const [a, b] = [piece.t0, piece.t1].map((t) => dot2(axis, at(piece, t)));
  return [Math.min(a!, b!), Math.max(a!, b!)];
};

/** Spans joined where they meet, overlap or are no more than `gap` apart. */
function joined(spans: [number, number][], gap: number): [number, number][] {
  const all: [number, number][] = [];
  for (const [from, to] of [...spans].sort((a, b) => a[0] - b[0])) {
    const last = all[all.length - 1];
    if (last && from - last[1] <= gap) last[1] = Math.max(last[1], to);
    else all.push([from, to]);
  }
  return all;
}

/** Where a line of pieces runs, all pointing the same way, times its loaded length. */
const runOf = (line: Piece[]): Point =>
  line.reduce<Point>(
    (sum, piece) => {
      const length = loaded(piece);
      const run: Point = [piece.axis[0] * length, piece.axis[1] * length];
      const way = dot2(sum, run) < 0 ? -1 : 1;
      return [sum[0] + way * run[0], sum[1] + way * run[1]];
    },
    [0, 0],
  );

const unit2 = (a: Point): Point => {
  const size = Math.hypot(...a);
  return [a[0] / size, a[1] / size];
};
const isAlong = (line: Piece[], axis: Point) =>
  Math.abs(dot2(unit2(runOf(line)), axis)) >= PARALLEL;

type Rated = Pick<Bearing, "spacing" | "lost" | "span">;
type Spread = Rated & { pieces: Piece[] };

/** Below 0 where a surface is better off on `a`: less of it lost, or its lines closer. */
const rank = (a: Rated, b: Rated): number => {
  const leaves = ({ lost }: Rated) => (lost > MOST ? lost : 0);
  const isAlone = ({ spacing }: Rated) => (spacing ? 0 : 1);
  const near = 1e-3 * Math.max(a.span, b.span);
  return (
    leaves(a) - leaves(b) ||
    isAlone(a) - isAlone(b) ||
    (Math.abs(a.span - b.span) > near ? a.span - b.span : 0)
  );
};

/** A load spread over the lines along `axis`, stretch by stretch. */
function spreadOver(
  all: Piece[][],
  ring: Point[],
  axis: Point,
  tol: number,
): Spread | null {
  const across: Point = [-axis[1], axis[0]];
  const bearing = all.filter((line) => isAlong(line, axis));
  // Rounded to the millimetre, a member of the next bay can reach a hair in.
  const carrying = bearing.flat().filter((piece) => loaded(piece) > tol);
  if (carrying.length === 0) return null;

  const stretches = bearing.flatMap((line) => {
    const run = unit2(runOf(line));
    const slope = dot2(run, across) / dot2(run, axis);
    const length = line.reduce((sum, p) => sum + loaded(p), 0);
    const mean = (way: Point) =>
      line.reduce((sum, p) => sum + loaded(p) * dot2(way, middle(p)), 0) /
      length;
    const [s0, p0] = [mean(axis), mean(across)];
    const place = (station: number) => p0 + slope * (station - s0);
    const spans = line.map((piece) => spanAlong(piece, axis));
    return joined(spans, tol).map((span) => ({ span, place }));
  });

  const corners = ring.map((p): Point => [dot2(axis, p), dot2(across, p)]);
  const stations: number[] = [];
  const places = [
    ...corners.map(([station]) => station),
    ...stretches.flatMap(({ span }) => span),
  ];
  for (const place of places.sort((a, b) => a - b))
    if (!stations.length || place - stations[stations.length - 1]! > tol)
      stations.push(place);

  const edgesAt = (station: number): number[] =>
    corners.flatMap((a, i) => {
      const b = corners[(i + 1) % corners.length]!;
      if (a[0] < station === b[0] < station) return [];
      return [a[1] + ((station - a[0]) / (b[0] - a[0])) * (b[1] - a[1])];
    });

  let lost = 0;
  let span = 0;
  const gaps: number[] = [];
  stations.slice(1).forEach((to, i) => {
    const from = stations[i]!;
    const half = (from + to) / 2;
    const edges = edgesAt(half);
    if (edges.length < 2) return;
    const [low, high] = [Math.min(...edges), Math.max(...edges)];
    const there = stretches
      .filter(({ span: [a, b] }) => a < half && half < b)
      .map(({ place }) => place(half))
      .sort((a, b) => a - b);
    if (there.length === 0) {
      lost += (to - from) * (high - low);
      return;
    }
    const apart = there.slice(1).map((place, k) => place - there[k]!);
    gaps.push(...apart);
    const ends = [there[0]! - low, high - there[there.length - 1]!];
    span = Math.max(span, ...apart, ...ends.map((end) => 2 * end));
  });

  return {
    pieces: carrying,
    spacing: gaps.length ? [Math.min(...gaps), Math.max(...gaps)] : null,
    lost: lost / Math.abs(signedArea(ring)),
    span,
  };
}

/** The direction the engine takes for a load that gives none: the one with the most lines. */
function enginesOwn(all: Piece[][]): Point | null {
  const counted = all.flatMap((line) => {
    const axis = line[0]!.axis;
    const spans = line.map((p): [number, number] => {
      const [a, b] = [dot2(axis, p.start), dot2(axis, p.end)];
      return [Math.min(a, b), Math.max(a, b)];
    });
    const whole = joined(spans, 0).reduce((sum, [a, b]) => sum + b - a, 0);
    return line.map((p, i) => ({
      axis: p.axis,
      count: ((p.t1 - p.t0) * (spans[i]![1] - spans[i]![0])) / whole,
    }));
  });
  let best: { axis: Point; score: number; inLine: number } | null = null;
  for (const { axis } of counted) {
    let [score, inLine] = [0, 0];
    for (const other of counted) {
      const along = Math.abs(dot2(axis, other.axis));
      if (along < PARALLEL) continue;
      score += other.count;
      inLine += other.count * along;
    }
    const isLevel =
      best && Math.abs(score - best.score) <= Math.min(0.25, 5e-3 * best.score);
    const isBetter = isLevel
      ? Math.abs(dot2(best!.axis, axis)) >= PARALLEL &&
        inLine > best!.inLine + 1e-9 * score
      : score > (best?.score ?? 0);
    if (isBetter) best = { axis, score, inLine };
  }
  return best?.axis ?? null;
}

const AXES = ["X", "Y", "Z"] as const;

/** What members along `direction` in a plane are called. */
function wayOf(direction: Vec3, normal: Vec3, up: Vec3): Name {
  const level = Math.abs(dot(normal, up));
  const rise = Math.abs(dot(direction, up));
  const aside = Math.sqrt(1 - PARALLEL ** 2);
  if (level >= PARALLEL)
    return (
      AXES.find((axis) => Math.abs(direction[axis]) >= PARALLEL) ?? "slanting"
    );
  const steepest = Math.sqrt(1 - level ** 2);
  const isUpright = level <= aside;
  if (rise <= aside * steepest) return isUpright ? "rails" : "purlins";
  if (rise >= PARALLEL * steepest) return isUpright ? "columns" : "rafters";
  return "slanting";
}

const tidy = (v: Vec3): Vec3 => {
  const clean = (c: number) => (Math.abs(c) < 1e-9 ? 0 : c);
  return { X: clean(v.X), Y: clean(v.Y), Z: clean(v.Z) };
};

interface Under {
  plane: Plane;
  ring: Point[];
  area: number;
  tol: number;
  metres: number;
  isFlat: boolean;
}

function under(data: FERS, corners: Vec3[]): Under | null {
  const plane = planeOf(corners);
  if (!plane) return null;
  const metres = metresPerModelLength(data);
  const ring = corners.map((c) => flatten(plane, c));
  const area = Math.abs(signedArea(ring));
  const tol = reachOf(area, metres);
  const isFlat = corners.every((c) => Math.abs(heightOver(plane, c)) <= tol);
  return { plane, ring, area, tol, metres, isFlat };
}

const toBearing = (
  { plane }: Under,
  axis: Point,
  { pieces, spacing, lost, span }: Spread,
  up: Vec3,
): Bearing => {
  const direction = tidy(
    unitOf(add(scale(plane.u, axis[0]), scale(plane.v, axis[1])))!,
  );
  return {
    direction,
    way: wayOf(direction, plane.normal, up),
    members: [...new Set(pieces.map(({ id }) => id))].sort((a, b) => a - b),
    spacing,
    lost,
    span,
  };
};

/**
 * The part of a load that plates leave, or null where members take it. As in the
 * engine a plate counts by its middle, and one off the plane, by no more than the
 * tolerance, where such plates have more than half of the load.
 */
function besidePlates(data: FERS, load: Under): number | null {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const { plane, ring, area, tol, metres } = load;
  const outline = (ids: readonly number[] | undefined): Vec3[] | null => {
    const points = (ids ?? []).map((id) => nodes.get(id));
    if (points.length < 3 || points.some((p) => !p)) return null;
    const own = planeOf(points as Vec3[]);
    return own && Math.abs(dot(own.normal, plane.normal)) >= PARALLEL
      ? (points as Vec3[])
      : null;
  };
  let on = 0;
  let isInPlane = false;
  const place = (height: number) => {
    isInPlane ||= Math.abs(height) * metres <= 1e-6;
  };
  const meshed = new Set<number>();
  for (const surface of getPlateSurfaces(data)) {
    meshed.add(surface.id);
    const edge = outline(surface.boundary_node_ids);
    const under = edge ? overlapOf(nearPlane(plane, edge, tol), ring) : 0;
    if (!edge || under === 0) continue;
    on += under;
    place(Math.max(...edge.map((p) => Math.abs(heightOver(plane, p)))));
    for (const { boundary_node_ids } of surface.openings ?? []) {
      const hole = outline(boundary_node_ids);
      if (hole) on -= overlapOf(nearPlane(plane, hole, tol), ring);
    }
  }
  for (const element of getPlateElements(data)) {
    if (
      element.source_surface_id != null &&
      meshed.has(element.source_surface_id)
    )
      continue;
    const edge = outline(element.node_ids);
    const mean = edge && meanOf(edge);
    if (!mean || Math.abs(heightOver(plane, mean)) > tol) continue;
    if (!isInside(flatten(plane, mean), ring)) continue;
    on += Math.abs(signedArea(edge.map((p) => flatten(plane, p))));
    place(heightOver(plane, mean));
  }
  return on > (isInPlane ? 1e-6 : 0.5) * area
    ? Math.max(0, 1 - on / area)
    : null;
}

/**
 * Every direction in which members can carry a load on these corners, the best
 * one first: the one with the members closest together, of those that leave
 * (nearly) nothing. None where a plate takes it.
 */
export function waysToCarry(data: FERS, corners: Vec3[]): Bearing[] {
  const load = under(data, corners);
  if (!load?.isFlat || !isConvex(load.ring, load.metres)) return [];
  if (besidePlates(data, load) !== null) return [];
  const { ring, tol } = load;
  const all = straightLines(piecesUnder(workLines(data), load), tol);

  const ways: { axis: Point; run: Point }[] = [];
  for (const line of all) {
    if (!line.some((piece) => bends(piece.type))) continue;
    const run = runOf(line);
    const axis = unit2(run);
    const same = ways.find((w) => Math.abs(dot2(w.axis, axis)) >= PARALLEL);
    if (!same) {
      ways.push({ axis, run });
      continue;
    }
    const way = dot2(same.run, run) < 0 ? -1 : 1;
    same.run = [same.run[0] + way * run[0], same.run[1] + way * run[1]];
  }

  const up = upOf(data);
  const found = ways
    .flatMap(({ run }) => {
      const axis = unit2(run);
      const spread = spreadOver(all, ring, axis, tol);
      // The engine refuses load on a cable's span.
      const isOnCable = spread?.pieces.some((p) => p.type === MemberType.Cable);
      return spread && !isOnCable ? [{ axis, spread }] : [];
    })
    .sort(
      ({ spread: a }, { spread: b }) =>
        rank(a, b) || b.pieces.length - a.pieces.length,
    )
    .map(({ axis, spread }) => toBearing(load, axis, spread, up));
  const useful = found.filter(({ lost, spacing }) => lost <= 0.5 && spacing);
  return toldApart(useful.length ? useful : found);
}

const known = onceFor(() => new WeakMap<object, Carried>());

/** Whether any of these members lies under a load, or did. */
export function anyUnder(
  data: FERS,
  corners: Vec3[],
  lines: WorkLine[],
): boolean {
  const load = under(data, corners);
  return !!load && piecesUnder(lines, load).length > 0;
}

/** What becomes of a load as it stands in the model. */
export function carriedBy(
  data: FERS,
  load: Pick<SurfaceLoad, "polygon" | "distribution_direction">,
): Carried {
  const kept = known(data);
  const before = kept.get(load);
  if (before) return before;
  const made = whoCarries(data, load);
  kept.set(load, made);
  return made;
}

function whoCarries(
  data: FERS,
  {
    polygon,
    distribution_direction,
  }: Pick<SurfaceLoad, "polygon" | "distribution_direction">,
): Carried {
  const load = under(data, polygon);
  const nothing: Carried = {
    area: 0,
    level: 0,
    offPlates: null,
    bearing: null,
    trouble: "flat",
  };
  if (!load) return nothing;
  const { plane, ring, area, tol, metres, isFlat } = load;
  const up = upOf(data);
  const known = { ...nothing, area, level: Math.abs(dot(plane.normal, up)) };
  if (!isFlat) return known;
  if (!isConvex(ring, metres)) return { ...known, trouble: "inward" };

  const offPlates = besidePlates(data, load);
  if (offPlates !== null) return { ...known, offPlates, trouble: null };

  const all = straightLines(piecesUnder(workLines(data), load), tol);
  const given = Array.isArray(distribution_direction)
    ? distribution_direction.map(Number)
    : null;
  const [X = 0, Y = 0, Z = 0] = given ?? [];
  const inPlane: Point = [dot({ X, Y, Z }, plane.u), dot({ X, Y, Z }, plane.v)];
  const axis = given
    ? Math.hypot(...inPlane) > 1e-12
      ? unit2(inPlane)
      : null
    : enginesOwn(all);
  const spread = axis && spreadOver(all, ring, axis, tol);
  if (spread)
    return {
      ...known,
      bearing: toBearing(load, axis, spread, up),
      trouble: null,
    };
  const isOtherWay = given && waysToCarry(data, polygon).length > 0;
  return { ...known, trouble: isOtherWay ? "otherWay" : "nobody" };
}

/** The direction a load was given to be carried in, if it is one. */
export function alongOf({
  distribution_direction,
}: Pick<SurfaceLoad, "distribution_direction">): Vec3 | null {
  const [X = 0, Y = 0, Z = 0] = (distribution_direction ?? []).map(Number);
  return unitOf({ X, Y, Z });
}

/** Whether two ways to carry run along the same members. */
export const isOneWay = (
  a: Pick<Bearing, "direction">,
  b: Pick<Bearing, "direction">,
): boolean => Math.abs(dot(a.direction, b.direction)) >= PARALLEL;

/** The one of these ways nearest a direction, if any is within 30° of it. */
export const wayNear = (ways: Bearing[], direction: Vec3): Bearing | null => {
  const along = (way: Bearing) => Math.abs(dot(way.direction, direction));
  const [near] = [...ways].sort((a, b) => along(b) - along(a));
  return near && along(near) > Math.cos(Math.PI / 6) ? near : null;
};

/** Whether a load is on members that no others are closer together than. */
export function isOnClosest(
  data: FERS,
  load: Pick<SurfaceLoad, "polygon" | "distribution_direction">,
): boolean {
  const { bearing } = carriedBy(data, load);
  return (
    !!bearing &&
    !waysToCarry(data, load.polygon).some((way) => rank(way, bearing) < 0)
  );
}

/**
 * Who can carry a load of the model, with who does (`own`): the engine also takes
 * a direction nobody would choose.
 */
export function waysOf(
  data: FERS,
  load: Pick<SurfaceLoad, "polygon" | "distribution_direction">,
): { own: Bearing | null; ways: Bearing[] } {
  const ways = waysToCarry(data, load.polygon);
  const own = carriedBy(data, load).bearing;
  if (!own) return { own, ways };
  const same = ways.find((way) => isOneWay(way, own));
  if (same) return { own: same, ways };
  const all = toldApart([own, ...ways]);
  return { own: all[0]!, ways: all };
}

/** Whether members in two directions could each carry the load whole. */
export const runsBothWays = (ways: Bearing[]): boolean =>
  ways.filter(({ lost, spacing }) => lost <= MOST && spacing).length > 1;
