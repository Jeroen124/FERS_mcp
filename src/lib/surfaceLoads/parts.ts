// The flat parts of a model: a roof slope, a wall, a floor. Members in one plane
// that are joined to each other, and plate surfaces.

import {
  cross,
  dot,
  lengthOf,
  scale,
  sub,
  unitOf,
  type Vec3,
} from "~/lib/geometry";
import { getNodes, getPlateSurfaces } from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import { MemberType } from "~/types";
import type FERS from "~/types/extendedFERS";
import { onceFor, upOf, workLines, type WorkLine } from "./carriers";
import {
  cross2,
  dot2,
  flatten,
  heightOver,
  hullOf,
  isConvex,
  isInside,
  minus,
  PARALLEL,
  planeOf,
  reachOf,
  signedArea,
  type Plane,
  type Point,
} from "./plane";

export interface FlatPart {
  id: string;
  /** The corners of its outline: convex, whatever the part itself is (`inward`). */
  corners: Vec3[];
  plane: Plane;
  ring: Point[];
  area: number;
  /** The members in it; none for a plate surface. */
  members: Set<number>;
  surface: number | null;
  /** The cosine of its slope: 1 for a floor, 0 for a wall. */
  level: number;
  /** A corner of it points inwards, so no one load has its shape. */
  inward: boolean;
}

type Found = Omit<FlatPart, "id">;

const directionOf = (line: WorkLine) => unitOf(sub(line.b, line.a));

const isInPlane = (plane: Plane, line: WorkLine, tol: number) =>
  Math.abs(heightOver(plane, line.a)) <= tol &&
  Math.abs(heightOver(plane, line.b)) <= tol;

/** The plane of two members, or null where they run on or pass each other. */
function planeThrough(one: WorkLine, other: WorkLine, tol: number) {
  const [d1, d2] = [directionOf(one), directionOf(other)];
  if (!d1 || !d2 || Math.abs(dot(d1, d2)) >= PARALLEL) return null;
  const normal = unitOf(cross(d1, d2))!;
  const plane = { origin: one.a, normal, u: d1, v: cross(normal, d1) };
  return isInPlane(plane, other, tol) ? plane : null;
}

/** Two that run side by side: a member with a brace on it spans a plane, but no surface. */
const hasSides = (lines: WorkLine[], plane: Plane, apart: number): boolean => {
  const bars = lines
    .filter(({ type }) => type === MemberType.Normal)
    .map((line): [Point, Point] => [
      flatten(plane, line.a),
      flatten(plane, line.b),
    ]);
  return bars.some(([a, b], i) => {
    const run = minus(b, a);
    const size = Math.hypot(...run);
    return bars.slice(i + 1).some(([c, d]) => {
      const other = minus(d, c);
      return (
        Math.abs(dot2(run, other)) >= PARALLEL * size * Math.hypot(...other) &&
        Math.abs(cross2(run, minus(c, a))) > apart * size
      );
    });
  });
};

/** All members in a plane that can be walked to from these. */
function walk(
  from: WorkLine[],
  plane: Plane,
  at: Map<number, WorkLine[]>,
  tol: number,
): WorkLine[] {
  const seen = new Set(from);
  const queue = [...from];
  for (const line of queue)
    for (const node of line.nodes)
      for (const next of at.get(node)!) {
        if (seen.has(next) || !isInPlane(plane, next, tol)) continue;
        seen.add(next);
        queue.push(next);
      }
  return queue;
}

/**
 * Whether the convex outline runs across a corner that points inwards. A side with
 * members all along it does not, nor does the foot of a wall or a roof. Nor does an
 * open side where members run out to it, as the tips of cantilevers do.
 */
function hasInwardCorner(
  ring: Point[],
  lines: [Point, Point, MemberType][],
  downhill: Point | null,
  tol: number,
): boolean {
  const way = Math.sign(signedArea(ring));
  return ring.some((a, i) => {
    const side = minus(ring[(i + 1) % ring.length]!, a);
    const size = Math.hypot(...side);
    const along: Point = [side[0] / size, side[1] / size];
    const outward: Point = [way * along[1], -way * along[0]];
    if (downhill && dot2(outward, downhill) >= Math.SQRT1_2) return false;
    const off = (p: Point) => Math.abs(cross2(along, minus(p, a)));
    const place = (p: Point) => dot2(along, minus(p, a));

    let [covered, reached] = [0, 0];
    lines
      .filter(([p, q]) => off(p) <= tol && off(q) <= tol)
      .map(([p, q]) => [place(p), place(q)].sort((x, y) => x - y) as Point)
      .sort((x, y) => x[0] - y[0])
      .forEach(([from, to]) => {
        covered += Math.max(0, to - Math.max(from, reached));
        reached = Math.max(reached, to);
      });
    if (covered >= 0.98 * size) return false;
    if (covered > 0.02 * size) return true;
    return lines.some(([p, q, type]) => {
      const [near, far] = off(p) <= tol ? [p, q] : [q, p];
      if (type !== MemberType.Normal || off(near) > tol) return false;
      const run = minus(far, near);
      return Math.abs(dot2(along, run)) > 0.5 * Math.hypot(...run);
    });
  });
}

function outlineOf(points: Vec3[], seed: Plane, up: Vec3, metres: number) {
  const flat = points.map((p) => flatten(seed, p));
  const extent = [0, 1].map((k) => {
    const all = flat.map((p) => p[k]!);
    return Math.max(...all) - Math.min(...all);
  });
  const size = Math.max(...extent);
  const corners = hullOf(flat, reachOf(size * size, metres)).map(
    (i) => points[i]!,
  );
  const plane = planeOf(corners);
  if (!plane) return null;
  // A level or sloping part is seen from above.
  if (dot(plane.normal, up) < 0) {
    plane.normal = scale(plane.normal, -1);
    plane.v = scale(plane.v, -1);
  }
  const ring = corners.map((c) => flatten(plane, c));
  const area = Math.abs(signedArea(ring));
  const level = Math.abs(dot(plane.normal, up));
  return { corners, plane, ring, area, level };
}

function membersPart(
  seed: [WorkLine, WorkLine],
  first: Plane,
  at: Map<number, WorkLine[]>,
  up: Vec3,
  metres: number,
): { part: Found | null; lines: WorkLine[] } {
  const [one, other] = seed.map((l) => lengthOf(sub(l.b, l.a)));
  let lines = walk(seed, first, at, reachOf(one! * other!, metres));
  const outline = () =>
    outlineOf(
      lines.flatMap(({ a, b }) => [a, b]),
      first,
      up,
      metres,
    );
  let found = outline();
  // Two short members with rounded nodes give a plane that is off further away.
  for (let again = 0; found && again < 4; again++) {
    const more = walk(seed, found.plane, at, reachOf(found.area, metres));
    if (more.length <= lines.length) break;
    lines = more;
    found = outline();
  }
  if (!found || !hasSides(lines, found.plane, 0.02 * Math.sqrt(found.area)))
    return { part: null, lines };

  const { plane, ring, area, level } = found;
  const down: Point = [-dot(up, plane.u), -dot(up, plane.v)];
  const fall = Math.hypot(...down);
  const inward = hasInwardCorner(
    ring,
    lines.map(({ a, b, type }) => [flatten(plane, a), flatten(plane, b), type]),
    level < PARALLEL ? [down[0] / fall, down[1] / fall] : null,
    0.02 * Math.sqrt(area),
  );
  const members = new Set(lines.map(({ id }) => id));
  return { part: { ...found, members, surface: null, inward }, lines };
}

function membersParts(data: FERS, up: Vec3, metres: number): Found[] {
  const at = new Map<number, WorkLine[]>();
  for (const line of workLines(data))
    for (const node of line.nodes)
      at.set(node, [...(at.get(node) ?? []), line]);

  const planesOf = new Map<WorkLine, Set<number>>();
  const areTogether = (one: WorkLine, other: WorkLine) => {
    const theirs = planesOf.get(other);
    return [...(planesOf.get(one) ?? [])].some((k) => theirs?.has(k));
  };
  const parts: Found[] = [];
  let walks = 0;
  for (const meeting of at.values())
    meeting.forEach((one, i) => {
      for (const other of meeting.slice(i + 1)) {
        if (areTogether(one, other)) continue;
        const [a, b] = [one, other].map((l) => lengthOf(sub(l.b, l.a)));
        const plane = planeThrough(one, other, reachOf(a! * b!, metres));
        if (!plane) continue;
        const { part, lines } = membersPart(
          [one, other],
          plane,
          at,
          up,
          metres,
        );
        for (const line of lines)
          planesOf.set(line, (planesOf.get(line) ?? new Set()).add(walks));
        walks += 1;
        if (part) parts.push(part);
      }
    });
  return parts;
}

function platePart(data: FERS, up: Vec3, metres: number): Found[] {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  return getPlateSurfaces(data).flatMap((surface): Found[] => {
    const edge = (surface.boundary_node_ids ?? []).map((id) => nodes.get(id));
    if (edge.length < 3 || edge.some((n) => !n)) return [];
    const points = edge.map((n) => ({ X: n!.X, Y: n!.Y, Z: n!.Z }));
    const seed = planeOf(points);
    const found = seed && outlineOf(points, seed, up, metres);
    if (!found) return [];
    const own = points.map((p) => flatten(found.plane, p));
    const area = Math.abs(signedArea(own));
    return [
      {
        ...found,
        members: new Set(),
        surface: surface.id,
        inward: !isConvex(own, metres) && found.area > 1.02 * area,
      },
    ];
  });
}

/** Every flat part of a model, the largest first. */
export const flatParts = onceFor((data): FlatPart[] => {
  const [up, metres] = [upOf(data), metresPerModelLength(data)];
  return [...membersParts(data, up, metres), ...platePart(data, up, metres)]
    .sort((a, b) => b.area - a.area)
    .map((part, i) => ({ ...part, id: `part-${i}` }));
});

/** The outline round corners clicked in any order; `inward` where one lies inside it. */
export function outlineRound(
  data: FERS,
  points: Vec3[],
): Pick<FlatPart, "corners" | "inward"> {
  const [first, ...rest] = points;
  let [seed, most]: [Plane | null, number] = [null, 0];
  rest.forEach((a, i) =>
    rest.slice(i + 1).forEach((b) => {
      const size = lengthOf(cross(sub(a, first!), sub(b, first!)));
      const plane = size > most ? planeOf([first!, a, b]) : null;
      if (plane) [seed, most] = [plane, size];
    }),
  );
  if (!seed) return { corners: points, inward: false };
  const flat = points.map((p) => flatten(seed!, p));
  const tol = reachOf(most, metresPerModelLength(data));
  const ids = hullOf(flat, tol);
  const ring = ids.map((i) => flat[i]!);
  return {
    corners: ids.map((i) => points[i]!),
    inward: flat.some((p, i) => !ids.includes(i) && isInside(p, ring, -tol)),
  };
}

export interface PartUnder {
  part: FlatPart;
  /** How far along the line of sight. */
  at: number;
  /** Square to the part, away from the eye. */
  away: Vec3;
}

/** The parts under the pointer, the nearest first; of two in one plane the plate. */
export function partsUnder(
  parts: FlatPart[],
  eye: Vec3,
  sight: Vec3,
): PartUnder[] {
  return parts
    .flatMap((part): PartUnder[] => {
      const { plane, ring } = part;
      const into = dot(sight, plane.normal);
      // Seen from its edge a part is a line.
      if (Math.abs(into) < 0.02 * lengthOf(sight)) return [];
      const at = -heightOver(plane, eye) / into;
      const point = {
        X: eye.X + at * sight.X,
        Y: eye.Y + at * sight.Y,
        Z: eye.Z + at * sight.Z,
      };
      return at > 0 && isInside(flatten(plane, point), ring)
        ? [{ part, at, away: scale(plane.normal, Math.sign(into)) }]
        : [];
    })
    .sort((a, b) => {
      const isSamePlane = Math.abs(a.at - b.at) <= 1e-6 * Math.max(a.at, b.at);
      if (!isSamePlane) return a.at - b.at;
      const isPlate = ({ part }: PartUnder) => (part.surface === null ? 1 : 0);
      return isPlate(a) - isPlate(b) || a.part.area - b.part.area;
    });
}

/** The fewest parts that hold these members: each time the one with the most left. */
export function partsHolding(
  parts: FlatPart[],
  members: readonly number[],
): FlatPart[] {
  const left = new Set(members);
  const found: FlatPart[] = [];
  while (left.size > 0) {
    let best: FlatPart | null = null;
    let most = 0;
    // The largest comes first, so it wins where two hold as many.
    for (const part of parts) {
      let holds = 0;
      left.forEach((id) => (holds += part.members.has(id) ? 1 : 0));
      if (holds > most) [best, most] = [part, holds];
    }
    if (!best) break;
    found.push(best);
    best.members.forEach((id) => left.delete(id));
  }
  return found;
}
