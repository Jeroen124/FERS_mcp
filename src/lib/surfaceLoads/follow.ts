// A surface load goes along with what it lies on: its corners with their nodes and
// members, and its direction and size with the slope.

import {
  add,
  cross,
  distance,
  dot,
  lengthOf,
  lerp,
  scale,
  sub,
  unitOf,
  type Vec3,
} from "~/lib/geometry";
import { inRow, rowIdOf } from "~/lib/loadRowIds";
import {
  getLoadCases,
  getNodes,
  getPlateSurfaces,
  withAnalysis,
  withModel,
} from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import type { LoadCase, Node, SurfaceLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  alongOf,
  carriedBy,
  upOf,
  wayNear,
  waysToCarry,
  workLines,
} from "./carriers";
import { flatParts, type FlatPart } from "./parts";
import {
  isPutOnGround,
  levelOf,
  perSurface,
  surfaceKindOf,
  toArray,
} from "./place";
import {
  flatten,
  heightOver,
  isInside,
  meanOf,
  overlapOf,
  planeOf,
  reachOf,
  signedArea,
  type Plane,
} from "./plane";

const NOT: Vec3 = { X: 0, Y: 0, Z: 0 };
const isSame = (a: number) => a > 1 - 1e-6;

/** A member, or a side of a plate surface, between two nodes. */
interface Edge {
  nodes: [number, number];
  a: Vec3;
  b: Vec3;
}

function sidesOfPlates(data: FERS): (Edge & { surface: number })[] {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  return getPlateSurfaces(data).flatMap(
    ({ id, boundary_node_ids: ring = [] }) =>
      ring.flatMap((from, i) => {
        const to = ring[(i + 1) % ring.length]!;
        const [a, b] = [nodes.get(from), nodes.get(to)];
        return a && b ? [{ surface: id, nodes: [from, to], a, b }] : [];
      }),
  );
}

/** The flat part that has the most of a load on it. */
export function partUnder(
  parts: FlatPart[],
  corners: Vec3[],
  metres: number,
): FlatPart | null {
  let best: FlatPart | null = null;
  let most = 0;
  for (const part of parts) {
    const ring = corners.map((c) => flatten(part.plane, c));
    const tol = reachOf(Math.abs(signedArea(ring)), metres);
    if (corners.some((c) => Math.abs(heightOver(part.plane, c)) > tol))
      continue;
    const on = overlapOf(ring, part.ring);
    if (on > most * (1 + 1e-9)) [best, most] = [part, on];
  }
  return best;
}

/** Three axes at right angles: along an edge, square to a plane, and the third. */
function axesOf(along: Vec3, normal: Vec3): Vec3[] | null {
  const one = unitOf(along);
  const two = one && unitOf(sub(normal, scale(one, dot(normal, one))));
  return one && two && [one, two, cross(one, two)];
}

/** How far each place of a model moves with its nodes. */
function movesOf(before: FERS, moves: Map<number, Vec3>, metres: number) {
  const nodes = getNodes(before);
  const all = [...moves.values()];
  const isModelMoved =
    all.length === nodes.length &&
    all.every((move) => distance(move, all[0]!) <= 1e-9);
  if (isModelMoved)
    return (_load: SurfaceLoad, corners: Vec3[]) => corners.map(() => all[0]!);

  const members = workLines(before);
  const sides = sidesOfPlates(before);
  const moveOf = (id: number) => moves.get(id) ?? NOT;

  const nearest = (edges: Edge[], corner: Vec3) => {
    let found = { far: Infinity, move: NOT, edge: edges[0]!, foot: corner };
    for (const edge of edges) {
      const { a, b, nodes: ends } = edge;
      const run = sub(b, a);
      const long = dot(run, run);
      const t = long > 0 ? dot(sub(corner, a), run) / long : 0;
      const place = Math.min(1, Math.max(0, t));
      const foot = lerp(a, b, place);
      const far = distance(corner, foot);
      if (far >= found.far) continue;
      const move = lerp(moveOf(ends[0]), moveOf(ends[1]), place);
      found = { far, move, edge, foot };
    }
    return found;
  };

  /** With the edge it is beside, as far from it and on the same side when that turns. */
  const beside = (edges: Edge[], corner: Vec3, normal: Vec3, now: Vec3) => {
    const { move, edge, foot } = nearest(edges, corner);
    const { a, b, nodes: ends } = edge;
    const run = sub(b, a);
    const was = axesOf(run, normal);
    const is = axesOf(add(run, sub(moveOf(ends[1]), moveOf(ends[0]))), now);
    if (!was || !is) return move;
    const arm = sub(corner, foot);
    const turned = was.reduce(
      (sum, axis, i) => add(sum, scale(is[i]!, dot(arm, axis))),
      NOT,
    );
    return add(move, sub(turned, arm));
  };

  /** For corners on nothing: with the part they lie in, else with the members that carry. */
  const withoutHold = (corners: Vec3[], load: SurfaceLoad, tol: number) => {
    const part = partUnder(flatParts(before), corners, metres);
    const own =
      part?.members ?? new Set(carriedBy(before, load).bearing?.members);
    const edges: Edge[] =
      part?.surface == null
        ? members.filter(({ id }) => own.has(id))
        : sides.filter((side) => side.surface === part.surface);
    if (edges.length === 0) return () => NOT;
    const first = moveOf(edges[0]!.nodes[0]);
    const isWhole = edges.every(({ nodes: ends }) =>
      ends.every((id) => distance(moveOf(id), first) <= 1e-9),
    );
    if (isWhole) return () => first;

    const outline = part?.corners ?? corners;
    const was = planeOf(outline)!;
    if (!part)
      return (corner: Vec3) => beside(edges, corner, was.normal, was.normal);
    const moved = outline.map((c) => add(c, nearest(edges, c).move));
    const plane = planeOf(moved);
    const is =
      plane && moved.every((c) => Math.abs(heightOver(plane, c)) <= tol)
        ? plane
        : null;
    // Inside it, a corner goes straight up or down with a slope, or in or out with a wall.
    const way = part.level > 0.05 ? upOf(before) : was.normal;
    const lean = is ? dot(way, is.normal) : 0;
    return (corner: Vec3) => {
      if (!isInside(flatten(part.plane, corner), part.ring, tol))
        return beside(edges, corner, was.normal, is?.normal ?? was.normal);
      const height = is ? heightOver(is, corner) : 0;
      return Math.abs(height) > 1e-9 && Math.abs(lean) > 0.05
        ? scale(way, -height / lean)
        : NOT;
    };
  };

  return (load: SurfaceLoad, corners: Vec3[], tol: number): Vec3[] => {
    let onNothing: ReturnType<typeof withoutHold> | undefined;
    return corners.map((corner) => {
      const here = nodes.filter((n) => distance(n, corner) <= tol);
      if (here.length > 0)
        return here.every(({ id }) => moves.has(id))
          ? moveOf(here[0]!.id)
          : NOT;
      const on = nearest([...members, ...sides], corner);
      if (on.far <= tol) return on.move;
      onNothing ??= withoutHold(corners, load, tol);
      return onNothing(corner);
    });
  };
}

/** A direction in an outline, turned and stretched as its corners are: least squares. */
function turnedWith(
  { u, v }: Plane,
  from: Vec3[],
  to: Vec3[],
  direction: Vec3,
): Vec3 | null {
  const [was, is] = [meanOf(from), meanOf(to)];
  let [uu, uv, vv, alongU, alongV] = [0, 0, 0, NOT, NOT];
  from.forEach((corner, i) => {
    const arm = sub(corner, was);
    const [a, b] = [dot(arm, u), dot(arm, v)];
    const now = sub(to[i]!, is);
    [uu, uv, vv] = [uu + a * a, uv + a * b, vv + b * b];
    alongU = add(alongU, scale(now, a));
    alongV = add(alongV, scale(now, b));
  });
  const [a, b] = [dot(direction, u), dot(direction, v)];
  return unitOf(
    add(scale(alongU, a * vv - b * uv), scale(alongV, b * uu - a * uv)),
  );
}

/** `before` with its nodes where `nodes` has them, and the surface loads on them. */
export function withMovedNodes(before: FERS, nodes: Node[]): FERS {
  const after = withModel(before, { nodes });
  const cases = getLoadCases(before);
  if (!cases.some((lc) => lc.surface_loads?.length)) return after;

  const was = new Map(getNodes(before).map((n) => [n.id, n]));
  const moves = new Map(
    nodes.flatMap((node) => {
      const old = was.get(node.id);
      const move = old && sub(node, old);
      return move && lengthOf(move) > 0 ? [[node.id, move] as const] : [];
    }),
  );
  if (moves.size === 0) return after;

  const metres = metresPerModelLength(before);
  const moveAt = movesOf(before, moves, metres);

  const follow = (load: SurfaceLoad, loadCase: LoadCase): SurfaceLoad => {
    const corners = load.polygon.map(({ X, Y, Z }) => ({ X, Y, Z }));
    const old = planeOf(corners);
    if (!old) return load;
    const area = Math.abs(signedArea(corners.map((c) => flatten(old, c))));
    const steps = moveAt(load, corners, reachOf(area, metres));
    if (steps.every((step) => lengthOf(step) === 0)) return load;

    const polygon = corners.map((corner, i) => add(corner, steps[i]!));
    const next: SurfaceLoad = { ...load, polygon };
    const plane = planeOf(polygon);
    if (plane) {
      const [from, to] = [corners, polygon].map((c) => levelOf(before, c));
      const [X = 0, Y = 0, Z = 0] = load.direction.map(Number);
      // The engine multiplies by it, so [0, -2, 0] is twice the load.
      const size = Math.hypot(X, Y, Z);
      const across = dot({ X, Y, Z }, old.normal) / size;
      // Down on a level floor is square to it as well, and stays down.
      const isSquare =
        isSame(Math.abs(across)) &&
        (!isSame(from!) || surfaceKindOf(loadCase) === "wind");
      if (isSquare)
        next.direction = toArray(scale(plane.normal, Math.sign(across) * size));
      if (isPutOnGround(before, loadCase, load) && from! > 1e-3)
        next.magnitude = perSurface(load.magnitude / from!, to!);
      const along = alongOf(load);
      const turned = along && turnedWith(old, corners, polygon, along);
      if (turned) {
        const way = wayNear(waysToCarry(after, polygon), turned);
        const now = way?.direction ?? turned;
        if (!isSame(Math.abs(dot(now, along))))
          next.distribution_direction = toArray(now);
      }
    }
    return inRow(next, rowIdOf(load));
  };

  return withAnalysis(after, {
    load_cases: cases.map((lc) =>
      lc.surface_loads?.length
        ? { ...lc, surface_loads: lc.surface_loads.map((l) => follow(l, lc)) }
        : lc,
    ),
  });
}
