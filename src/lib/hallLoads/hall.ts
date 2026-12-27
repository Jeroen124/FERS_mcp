// Finds a rectangular hall under one flat or gable roof in a model: which way it
// spans, its sizes, and the lines of members that carry its walls and its roof.
//
// Hall axes, in metres: x across the hall, y up, z along the ridge, from the
// corner on the ground. A roof is read as laid flat: s runs over it from the low-x
// eaves across the ridge.

import { AXES, verticalAxis } from "~/lib/gravityDirection";
import { STEEPEST_ROOF } from "~/lib/hallLoads/codes";
import {
  getMembers,
  getNodes,
  getSections,
  memberIndex,
} from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import type { FERS, Member } from "~/types";

export type Vec = [number, number, number];
export type Range = [number, number];
type AxisName = "X" | "Y" | "Z";
type Axis = 0 | 1 | 2;

const PROBLEMS = {
  gravity:
    "Gravity has to act along one of the global axes: set analysis.options.gravity_direction.",
  "no-hall":
    "No hall found. It takes a rectangular hall along two global axes with a column in each corner: columns from the ground to the roof in both long walls, and beams from eaves to eaves, also over both end walls, under one flat roof or one gable with its ridge in the middle, all of member type Normal.",
  "which-way":
    "Beams of about the same size run both ways over this flat roof. Say along which axis the ones that carry the roof run.",
  "needs-length":
    "This model is one flat frame. Give the length of the hall and the spacing of its frames.",
  "too-high":
    "Halls up to 15 m high: above that the structural factor cs·cd is no longer 1 (EN 1991-1-4 §6.2).",
  "too-steep": "Roofs up to 45°.",
  "too-slender":
    "The hall is more than 5 times as high as it is deep: the pressure coefficients of a building end there.",
} as const;

export type HallProblem = keyof typeof PROBLEMS;

export class HallError extends Error {
  constructor(readonly problem: HallProblem) {
    super(PROBLEMS[problem]);
  }
}

interface End {
  node: number;
  /** The node, and where the member ends: an end offset lies between them. */
  joint: Vec;
  at: Vec;
}

interface Bar {
  id: number;
  ends: [End, End];
}

export interface Piece {
  member: number;
  /** Where its start and its end are along the line. */
  from: number;
  to: number;
}

/** Members in line, one behind the other. */
export interface Line {
  /** Its place across the wall or the roof. */
  at: number;
  pieces: Piece[];
  /** From low to high. */
  nodes: { id: number; at: number }[];
}

export interface Hall {
  /** The global axes of x, y and z, and which way up is. */
  axes: { across: AxisName; up: AxisName; along: AxisName; upward: 1 | -1 };
  width: number;
  length: number;
  eaves: number;
  ridge: number;
  /** Degrees. */
  pitch: number;
  /** Eaves to eaves over the roof. */
  overRoof: number;
  /** The long walls, at x = 0 and x = width: columns, their place along z. */
  sides: [Line[], Line[]];
  /** The end walls, at z = 0 and z = length: two corner columns and the posts between them, their place along x. */
  ends: [Line[], Line[]];
  /** Rafters from eaves to eaves, their place along z, running along s. */
  frames: Line[];
  /** What the roof lies on: rafters, or purlins at s running along z. Some may stop on the way. */
  roofOn: "rafters" | "purlins";
  roof: Line[];
  /** Every bay has purlins, so the roof can lie on either. */
  eitherWay: boolean;
  /** One plane frame of a hall: how much of the hall's length it carries. */
  single: { from: number; to: number } | null;
  /** Members that get none of the loads, or not over all of their length. */
  unloaded: {
    /** Upright in a wall, but not from the ground to the roof, or behind one that is. */
    posts: number[];
    /** Level in a wall. */
    rails: number[];
    /** Along the roof between the eaves and the ridge, where it lies on the rafters. */
    purlins: number[];
    /** Out past the walls or above the roof. */
    outside: number[];
  };
}

export interface HallOptions {
  /** The global axis the beams under a flat roof run along. */
  span?: AxisName;
  roofOn?: "rafters" | "purlins";
  /** For a model of one plane frame, in metres. */
  length?: number;
  spacing?: number;
  /** From the end of the hall to the frame. Left out: the first inner frame. */
  position?: number;
}

/** Level within this [m]. */
const ON = 0.01;
/** Members this far off a line, or beams this far off the roof, are still in it. */
const IN_LINE = 0.1;
/** Columns lined up by their flanges, or a post in front of its beam, are in one wall. */
const IN_THE_WALL = 0.3;
/** What a line may miss: a plinth under it, the depth of a beam over it, a stiff link in it. */
const SHORT = 0.5;
/** The most a parapet is over its roof; two floors are further apart. */
const PARAPET = 2;
/** A flat roof's beams are the stiffer ones, by at least this much. */
const CLEARLY_STIFFER = 1.5;
export const HIGHEST_HALL = 15;

type Size = Pick<Hall, "width" | "eaves" | "ridge">;

/** The height of the roof above x. */
export const roofAt = (hall: Size, x: number): number =>
  hall.eaves +
  (hall.ridge - hall.eaves) *
    (1 - Math.abs(x - hall.width / 2) / (hall.width / 2));

const slopeOf = ({ width, eaves, ridge }: Size) =>
  Math.hypot(width / 2, ridge - eaves);

/** s over the roof. */
const overRoof =
  (size: Size) =>
  ([x]: Vec): number => {
    const half = size.width / 2;
    const slope = slopeOf(size);
    return x <= half
      ? (x * slope) / half
      : 2 * slope - ((size.width - x) * slope) / half;
  };

const heightOver =
  (size: Size) =>
  ({ joint }: End): number =>
    joint[1] - roofAt(size, joint[0]);

function upwardOn(model: FERS, up: AxisName): 1 | -1 {
  const down = model.analysis?.options?.gravity_direction as
    | number[]
    | undefined;
  return (down?.[AXES.indexOf(up)] ?? -1) < 0 ? 1 : -1;
}

function barsOf(model: FERS, up: AxisName, across: AxisName): Bar[] {
  const metres = metresPerModelLength(model);
  const nodes = new Map(getNodes(model).map((n) => [n.id, n]));
  const along = AXES.find((a) => a !== up && a !== across)!;
  const upward = upwardOn(model, up);
  const end = (id: number, offset: Member["start_offset"]): End | undefined => {
    const node = nodes.get(id);
    if (!node) return undefined;
    const place = (shift: Member["start_offset"]) =>
      [across, up, along].map(
        (axis, i) =>
          ((node[axis] ?? 0) + (shift?.[axis] ?? 0)) *
          metres *
          (i === 1 ? upward : 1),
      ) as Vec;
    return { node: id, joint: place(null), at: place(offset) };
  };
  return getMembers(model).flatMap((member): Bar[] => {
    if (member.member_type !== "Normal") return [];
    const start = end(member.start_node_id, member.start_offset);
    const finish = end(member.end_node_id, member.end_offset);
    return start && finish ? [{ id: member.id, ends: [start, finish] }] : [];
  });
}

const moved = (bars: Bar[], corner: Vec): Bar[] => {
  const from = (at: Vec) => at.map((v, i) => v - corner[i]!) as Vec;
  return bars.map(({ id, ends }) => ({
    id,
    ends: ends.map(({ node, joint, at }) => ({
      node,
      joint: from(joint),
      at: from(at),
    })) as Bar["ends"],
  }));
};

const rangeOf = (values: number[]): Range =>
  values.reduce<Range>(
    ([low, high], v) => [Math.min(low, v), Math.max(high, v)],
    [Infinity, -Infinity],
  );
const joints = (bars: Bar[], i: Axis) =>
  bars.flatMap((b) => b.ends.map((e) => e.joint[i]));

const runsAlong =
  (axis: Axis) =>
  ({ ends: [a, b] }: Bar): boolean => {
    const by = a.joint.map((v, i) => Math.abs(v - b.joint[i]!));
    const off = Math.max(...by.filter((_, i) => i !== axis));
    return off <= IN_LINE && by[axis]! > Math.max(ON, 5 * off);
  };
const isPlumb = runsAlong(1);
const isLengthwise = runsAlong(2);
/** In a frame, level or on a slope. */
const isAcross = (b: Bar) =>
  !isPlumb(b) &&
  Math.abs(b.ends[0].joint[2] - b.ends[1].joint[2]) <= IN_LINE &&
  Math.abs(b.ends[0].joint[0] - b.ends[1].joint[0]) > ON;

const isInPlane =
  (i: 0 | 2, place: number) =>
  ({ ends }: Bar): boolean =>
    ends.every((e) => Math.abs(e.joint[i] - place) <= IN_THE_WALL);

const wallPlanes = ({ width, depth }: Pick<Walls, "width" | "depth">) => [
  isInPlane(0, 0),
  isInPlane(0, width),
  ...(depth > ON ? [isInPlane(2, 0), isInPlane(2, depth)] : []),
];

/** The bars in lines by their `place`; `run` is the way along them. */
function linesOf(
  bars: Bar[],
  place: (at: Vec) => number,
  run: (at: Vec) => number,
  within = IN_LINE,
): Line[] {
  const lines: Line[] = [];
  for (const { id, ends } of bars) {
    const [a, b] = ends;
    const at = (place(a.joint) + place(b.joint)) / 2;
    let line = lines.find((l) => Math.abs(l.at - at) <= within);
    if (!line) lines.push((line = { at, pieces: [], nodes: [] }));
    line.pieces.push({ member: id, from: run(a.at), to: run(b.at) });
    for (const e of ends) {
      const u = run(e.at);
      if (!line.nodes.some((n) => n.id === e.node && Math.abs(n.at - u) <= ON))
        line.nodes.push({ id: e.node, at: u });
    }
  }
  for (const line of lines) line.nodes.sort((p, q) => p.at - q.at);
  return lines.sort((p, q) => p.at - q.at);
}

/** Where a line misses more than it may, between 0 and `end`. */
function gapsOf(line: Line, end: number): Range[] {
  const pieces = line.pieces
    .map((p) => rangeOf([p.from, p.to]))
    .sort((p, q) => p[0] - q[0]);
  const gaps: Range[] = [];
  let reached = 0;
  for (const [from, to] of [...pieces, [end, end]] as Range[]) {
    const next = Math.min(from, end);
    if (next - reached > SHORT) gaps.push([reached, next]);
    reached = Math.max(reached, to);
  }
  return gaps;
}

/** From 0 to `end`, cut wherever one of the lines stops or starts: the lines that are there. */
export function stretches(
  lines: Line[],
  end: number,
): { span: Range; there: Line[] }[] {
  const gaps = lines.map((l) => gapsOf(l, end));
  const cuts = [0, end, ...gaps.flat(2)]
    .sort((a, b) => a - b)
    .filter((u, i, all) => i === 0 || u - all[i - 1]! > ON);
  return cuts.slice(1).map((to, i) => {
    const span: Range = [cuts[i]!, to];
    const middle = (span[0] + to) / 2;
    return {
      span,
      there: lines.filter(
        (_, k) => !gaps[k]!.some(([a, b]) => a < middle && middle < b),
      ),
    };
  });
}

const topOf = (line: Line) => line.nodes.at(-1)!.at;

/** The columns or posts of one wall, each from the ground up without a gap. */
function uprights(
  bars: Bar[],
  place: 0 | 2,
  supported: ReadonlySet<number>,
): Line[] {
  const standing = (some: Bar[]) =>
    linesOf(
      some,
      (at) => at[place],
      (at) => at[1],
    ).filter((line) =>
      gapsOf(line, topOf(line)).every(
        ([from]) => from === 0 && supported.has(line.nodes[0]!.id),
      ),
    );
  // Of two behind each other, the one that gets there by itself takes the wind.
  const depth = place === 0 ? 2 : 0;
  const alone = [...new Set(joints(bars, depth))].flatMap((at) =>
    standing(
      bars.filter(({ ends }) =>
        ends.every((e) => Math.abs(e.joint[depth] - at) <= ON),
      ),
    ),
  );
  return standing(bars).map(
    (line) =>
      alone.find(
        (l) =>
          Math.abs(l.at - line.at) <= IN_LINE &&
          topOf(l) >= topOf(line) - SHORT,
      ) ?? line,
  );
}

interface Walls {
  width: number;
  depth: number;
  /** From the corner on the ground. */
  bars: Bar[];
  sides: [Line[], Line[]];
}

/** The walls of a rectangle: a column in each of its corners, and none outside it. */
function wallsOf(all: Bar[], supported: ReadonlySet<number>): Walls | null {
  const columns = all.filter(isPlumb);
  const [west, east] = rangeOf(joints(columns, 0));
  const width = east - west;
  if (!(width > 2 * SHORT)) return null;
  const inWalls = (i: 0 | 2, places: Range) =>
    places.flatMap((place) => columns.filter(isInPlane(i, place)));
  const long = inWalls(0, [west, east]);
  const [south, north] = rangeOf(joints(long, 2));
  const depth = north - south;
  const [ground] = rangeOf(joints([...long, ...inWalls(2, [south, north])], 1));

  const bars = moved(all, [west, ground, south]);
  const plumb = bars.filter(isPlumb);
  const sides = [0, width].map((x) =>
    uprights(plumb.filter(isInPlane(0, x)), 2, supported),
  ) as [Line[], Line[]];
  const [first, last] = rangeOf(joints(plumb, 2));
  if (first < -IN_THE_WALL || last > depth + IN_THE_WALL) return null;
  const isLongWall = (wall: Line[]) => {
    const [from, to] = [wall[0], wall.at(-1)];
    if (!from || !to) return false;
    // The posts under a gable are higher than its corners: it is no long wall.
    const corners = Math.max(topOf(from), topOf(to));
    return (
      from.at <= IN_THE_WALL &&
      to.at >= depth - IN_THE_WALL &&
      wall.every((l) => topOf(l) <= corners + IN_LINE)
    );
  };
  return sides.every(isLongWall) ? { width, depth, bars, sides } : null;
}

interface Roof extends Size {
  /** From eaves to eaves. */
  frames: Line[];
  /** With those that stop on the way. */
  beams: Line[];
  /** How far they lie off it on average. */
  off: number;
}

function roofOver(
  { width, depth, bars, sides }: Walls,
  eaves: number,
  ridge: number,
): Roof | null {
  const size = { width, eaves, ridge };
  const end = 2 * slopeOf(size);
  const above = heightOver(size);
  const half = width / 2;
  const onOneSlope = ({ ends }: Bar) => {
    const [from, to] = rangeOf(ends.map((e) => e.joint[0]));
    return ridge - eaves <= ON || from >= half - ON || to <= half + ON;
  };
  const near = bars.filter(
    (b) =>
      isAcross(b) &&
      b.ends.every((e) => Math.abs(above(e)) <= IN_LINE) &&
      onOneSlope(b),
  );
  const beams = linesOf(near, (at) => at[2], overRoof(size));
  const frames = beams.filter(
    (l) =>
      l.at >= -IN_THE_WALL &&
      l.at <= depth + IN_THE_WALL &&
      gapsOf(l, end).length === 0,
  );
  const [first, last] = [frames[0], frames.at(-1)];
  const isCarried = sides.every((wall) =>
    [wall[0]!, wall.at(-1)!].every((l) => topOf(l) >= eaves - SHORT),
  );
  if (
    !first ||
    !last ||
    first.at > IN_THE_WALL ||
    last.at < depth - IN_THE_WALL ||
    !isCarried
  )
    return null;
  const onColumns = new Set(
    bars.filter(isPlumb).flatMap((b) => b.ends.map((e) => e.node)),
  );
  // A beam that stops on a column stops at a wall inside the rectangle.
  const stopsAtAWall = (line: Line) =>
    gapsOf(line, end).some((gap) =>
      gap
        .filter((u) => u > 0 && u < end)
        .every((u) =>
          line.nodes.some(
            (n) => Math.abs(n.at - u) <= ON && onColumns.has(n.id),
          ),
        ),
    );
  const inRoof = beams.filter(
    (l) =>
      l.at >= first.at &&
      l.at <= last.at &&
      l.pieces.some(
        ({ from, to }) => (from + to) / 2 > 0 && (from + to) / 2 < end,
      ),
  );
  if (inRoof.some(stopsAtAWall)) return null;
  const off = near.flatMap((b) => b.ends).map((e) => Math.abs(above(e)));
  return {
    ...size,
    frames,
    beams: inRoof,
    off: off.reduce((sum, d) => sum + d, 0) / off.length,
  };
}

/** The same to the millimetre is one. */
const distinct = (rows: number[][]): number[][] => [
  ...new Map(
    rows.map((r) => [r.map((v) => Math.round(v * 1000)).join(), r]),
  ).values(),
];

/** Every height at which a beam comes to a long wall and to the middle: eaves and ridge. */
function roofHeights(beams: Bar[], width: number): number[][] {
  const half = width / 2;
  const joint = beams
    .flatMap((b) => b.ends.map((e) => e.joint))
    .filter(([, y]) => y > SHORT);
  const ridges = distinct(
    joint.filter(([x]) => Math.abs(x - half) <= IN_LINE).map(([, y]) => [y]),
  ).flat();
  const atWalls = joint.flatMap(([x, y]) => {
    const inside = Math.min(x, width - x);
    return Math.abs(inside) <= SHORT ? [[inside, y]] : [];
  });
  return distinct(
    distinct(atWalls).flatMap(([inside, y]) => [
      [y!, y!],
      // A rafter need not have a joint at the wall: its slope tells how high it is there.
      ...ridges
        .filter((ridge) => ridge > y! + ON)
        .map((ridge) => [
          y! - ((ridge - y!) * inside!) / (half - inside!),
          ridge,
        ]),
    ]),
  ).sort((a, b) => b[0]! - a[0]! || b[1]! - a[1]!);
}

/** The highest roof that fits on the walls, with no other over it. */
function roofOf(walls: Walls): Roof | null {
  const { width, bars } = walls;
  const across = bars.filter(isAcross);
  const roofs = roofHeights(across, width).flatMap(
    ([eaves, ridge]) => roofOver(walls, eaves!, ridge!) ?? [],
  );
  const bestAt = (roof: Roof) =>
    roofs
      .filter(
        (r) =>
          Math.abs(r.eaves - roof.eaves) <= 2 * IN_LINE &&
          Math.abs(r.ridge - roof.ridge) <= 2 * IN_LINE,
      )
      .reduce((a, b) => (b.off < a.off ? b : a));
  if (!roofs[0]) return null;
  const top = bestAt(roofs[0]);
  // Level beams over the end walls alone are a parapet's, with the roof right below.
  const isParapet = top.ridge === top.eaves && top.beams.length === 2;
  const below =
    isParapet &&
    roofs.find((r) => r.beams.length > 2 && top.eaves - r.eaves <= PARAPET);
  const roof = below ? bestAt(below) : top;
  const above = heightOver(roof);
  const isOverIt = (b: Bar) =>
    !isPlumb(b) &&
    b.ends.some(
      (e) =>
        above(e) > SHORT &&
        e.joint[0] > -SHORT &&
        e.joint[0] < width + SHORT &&
        !(
          above(e) <= PARAPET + ON && wallPlanes(walls).some((isIn) => isIn(b))
        ),
    );
  return bars.some(isOverIt) ? null : roof;
}

/** Two buildings in line: a wide bay with nothing in it, where the others hang together. */
function isTorn(bars: Bar[], frames: Line[]): boolean {
  const spans = bars
    .map((b) => rangeOf(b.ends.map((e) => e.joint[2])))
    .filter(([a, b]) => b - a > ON);
  const bays = frames.slice(1).map((f, i) => {
    const middle = (frames[i]!.at + f.at) / 2;
    return {
      length: f.at - frames[i]!.at,
      isBridged: spans.some(([a, b]) => a <= middle && middle <= b),
    };
  });
  const longest = Math.max(
    0,
    ...bays.filter((b) => b.isBridged).map((b) => b.length),
  );
  return (
    longest > 0 && bays.some((b) => !b.isBridged && b.length > 1.5 * longest)
  );
}

function hallAcross(
  model: FERS,
  up: AxisName,
  across: AxisName,
  options: HallOptions,
): Hall | null {
  const supported = new Set(
    getNodes(model)
      .filter((n) => n.nodal_support != null)
      .map((n) => n.id),
  );
  const walls = wallsOf(barsOf(model, up, across), supported);
  const found = walls && roofOf(walls);
  if (!walls || !found) return null;
  const { width, depth, bars } = walls;
  const { eaves, ridge, frames, beams } = found;
  const single = depth <= ON;
  if (!single && isTorn(bars, frames)) return null;

  const size = { width, eaves, ridge };
  const isFlat = ridge - eaves <= ON;
  const slope = slopeOf(size);
  const above = heightOver(size);
  const layer = (from: number, to: number) =>
    linesOf(
      bars.filter(
        (b) =>
          isLengthwise(b) &&
          b.ends.every((e) => above(e) >= from && above(e) <= to),
      ),
      overRoof(size),
      (at) => at[2],
      ON,
    ).filter((l) => l.at >= -IN_LINE && l.at <= 2 * slope + IN_LINE);
  // Between the rafters, or on top of them.
  const layers = single
    ? []
    : [layer(-IN_LINE, IN_LINE), layer(IN_LINE, SHORT)];
  const inEveryBay = (lines: Line[], carry: (there: Line[]) => boolean) =>
    lines.length > 0 &&
    stretches(lines, depth).every(({ there }) => carry(there));
  const onBothSlopes = (there: Line[]) =>
    [0, slope].every((from) =>
      there.some((l) => l.at > from + IN_LINE && l.at < from + slope - IN_LINE),
    );
  // The ties at the eaves and the ridge alone are no purlins.
  const isPurlin = ({ at }: Line) =>
    at > IN_LINE &&
    at < 2 * slope - IN_LINE &&
    (isFlat || Math.abs(at - slope) > IN_LINE);
  const purlins =
    layers.find((l) => inEveryBay(l, onBothSlopes)) ?? layers[0] ?? [];
  const canCarry = inEveryBay(purlins, (there) => there.length > 0);
  const isTold = options.span && isFlat;
  const likely =
    !isTold && inEveryBay(purlins, onBothSlopes) ? "purlins" : "rafters";
  const roofOn = canCarry ? (options.roofOn ?? likely) : "rafters";

  const reachesTheRoof = (l: Line) => topOf(l) >= eaves - SHORT;
  const sides = walls.sides.map((wall) => wall.filter(reachesTheRoof)) as [
    Line[],
    Line[],
  ];
  const isBetweenCorners = ({ ends }: Bar) =>
    ends.every(({ joint: [x] }) => x > IN_THE_WALL && x < width - IN_THE_WALL);
  const plumb = bars.filter(isPlumb);
  const ends = ([0, -1] as const).map((corner) =>
    single
      ? []
      : [
          { ...sides[0].at(corner)!, at: 0 },
          ...uprights(
            plumb
              .filter(isInPlane(2, corner ? depth : 0))
              .filter(isBetweenCorners),
            0,
            supported,
          ).filter(reachesTheRoof),
          { ...sides[1].at(corner)!, at: width },
        ],
  ) as [Line[], Line[]];

  const loaded = new Set(
    [...sides, ...ends].flat().flatMap((l) => l.pieces.map((p) => p.member)),
  );
  const isInAWall = (b: Bar) => wallPlanes(walls).some((isIn) => isIn(b));
  const isOut = (v: number, until: number) =>
    v < -IN_THE_WALL || v > until + IN_THE_WALL;
  const idsOf = (is: (b: Bar) => boolean) => bars.filter(is).map((b) => b.id);

  const hall: Hall = {
    axes: {
      across,
      up,
      along: AXES.find((a) => a !== up && a !== across)!,
      upward: upwardOn(model, up),
    },
    width,
    length: depth,
    eaves,
    ridge,
    pitch: (Math.atan2(ridge - eaves, width / 2) * 180) / Math.PI,
    overRoof: 2 * slope,
    sides,
    ends,
    frames,
    roofOn,
    roof: roofOn === "purlins" ? purlins : beams,
    eitherWay: canCarry && purlins.some(isPurlin),
    single: null,
    unloaded: {
      posts: idsOf((b) => isPlumb(b) && isInAWall(b) && !loaded.has(b.id)),
      rails: idsOf(
        (b) =>
          (runsAlong(0)(b) || isLengthwise(b)) &&
          isInAWall(b) &&
          b.ends.every((e) => e.joint[1] > IN_LINE && above(e) < -SHORT),
      ),
      purlins:
        roofOn === "purlins"
          ? []
          : layers
              .flat()
              .filter(isPurlin)
              .flatMap((l) => l.pieces.map((p) => p.member)),
      outside: idsOf(({ ends }) =>
        ends.some(
          (e) =>
            above(e) > SHORT ||
            isOut(e.joint[0], width) ||
            (!single && isOut(e.joint[2], depth)),
        ),
      ),
    },
  };
  return single ? inItsHall(hall, options) : hall;
}

/** One plane frame, put at its place in a hall of the length given. */
function inItsHall(
  hall: Hall,
  { length, spacing, position }: HallOptions,
): Hall {
  if (!(length! > 0) || !(spacing! > 0)) throw new HallError("needs-length");
  const inner = length! >= 2 * spacing! - ON ? spacing! : 0;
  const at = Math.min(Math.max(position ?? inner, 0), length!);
  const placed = (lines: Line[]) => lines.map((line) => ({ ...line, at }));
  return {
    ...hall,
    length: length!,
    sides: [placed(hall.sides[0]), placed(hall.sides[1])],
    frames: placed(hall.frames),
    roof: placed(hall.roof),
    single: {
      from: Math.max(0, at - spacing! / 2),
      to: Math.min(length!, at + spacing! / 2),
    },
  };
}

/** The mean of what bending stiffness the rafters have, by their length. */
function stiffness(model: FERS, hall: Hall): number {
  const sections = new Map(getSections(model).map((s) => [s.id, s]));
  const members = memberIndex(model);
  let [sum, length] = [0, 0];
  for (const { member, from, to } of hall.frames.flatMap((f) => f.pieces)) {
    const section = sections.get(members.get(member)!.section ?? -1);
    const run = Math.abs(to - from);
    sum += run * Math.max(section?.i_y ?? 0, section?.i_z ?? 0);
    length += run;
  }
  return length ? sum / length : 0;
}

export function findHall(model: FERS, options: HallOptions = {}): Hall {
  const up = verticalAxis(model.analysis?.options?.gravity_direction);
  if (!up) throw new HallError("gravity");
  const found = AXES.filter(
    (a) => a !== up && (!options.span || a === options.span),
  )
    .map((across) => hallAcross(model, up, across, options))
    .filter((h): h is Hall => h !== null);
  let hall = found[0];
  if (!hall) throw new HallError("no-hall");
  if (found.length > 1) {
    const [a, b] = found.map((h) => stiffness(model, h));
    if (Math.max(a!, b!) < CLEARLY_STIFFER * Math.min(a!, b!))
      throw new HallError("which-way");
    hall = found[a! > b! ? 0 : 1]!;
  }
  if (hall.ridge >= HIGHEST_HALL) throw new HallError("too-high");
  if (hall.pitch > STEEPEST_ROOF + 0.01) throw new HallError("too-steep");
  if (hall.ridge > 5 * Math.min(hall.width, hall.length))
    throw new HallError("too-slender");
  return hall;
}
