/**
 * Where the solver's mesh of a plate surface has its nodes, and what in the
 * model meets them. A plate joins a member or a support only at a node that
 * falls on its mesh.
 */

import type { Vec3 } from "./geometry";
import { getNodes, getPlateElements, getPlateSurfaces } from "./modelTree";
import type { PlateSurface } from "~/types";
import type FERS from "~/types/extendedFERS";

export type Point = [number, number, number];
/** `pairs`: "Quad" on a mesh of triangles, which the mesher then joins two by two. */
export type PlateMesh =
  | { u: number; v: number }
  | { targetSize: number; pairs?: boolean };

/** The model stays under this many nodes, or the solver runs out of memory. */
export const MAX_MESH_NODES = 20000;

const minus = (a: Point, b: Point): Point => [
  a[0] - b[0],
  a[1] - b[1],
  a[2] - b[2],
];
const cross = (a: Point, b: Point): Point => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const dot = (a: Point, b: Point) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const length = (a: Point) => Math.hypot(...a);
const distance = (a: Point, b: Point) => length(minus(a, b));

/** Twice the area, along the normal. */
function normalOf(ring: Point[]): Point {
  return ring.reduce<Point>(
    (sum, p, i) => {
      const c = cross(
        minus(p, ring[0]!),
        minus(ring[(i + 1) % ring.length]!, ring[0]!),
      );
      return [sum[0] + c[0], sum[1] + c[1], sum[2] + c[2]];
    },
    [0, 0, 0],
  );
}

const extentOf = (ring: Point[]) =>
  Math.max(...ring.map((p) => distance(p, ring[0]!)));

type Flat = [number, number];

/** The ring in its own plane, dropping the axis the normal is closest to. */
function flatten(ring: Point[], points: Point[]): Flat[] {
  const n = normalOf(ring).map(Math.abs);
  const drop = n.indexOf(Math.max(...n));
  return points.map((p) => p.filter((_, axis) => axis !== drop) as Flat);
}

const side = (a: Flat, b: Flat, c: Flat): number =>
  (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

export type RingProblem =
  | "corners"
  | "coincident"
  | "line"
  | "bent"
  | "crossed";

export function ringProblem(ring: Point[]): RingProblem | null {
  if (ring.length < 3) return "corners";
  const tolerance = Math.max(1e-9, extentOf(ring) * 1e-6);
  if (
    ring.some((p, i) =>
      ring.some((q, j) => j > i && distance(p, q) <= tolerance),
    )
  )
    return "coincident";
  const normal = normalOf(ring);
  const size = length(normal);
  if (size <= tolerance * extentOf(ring)) return "line";
  if (
    ring.some(
      (p) => Math.abs(dot(minus(p, ring[0]!), normal)) / size > tolerance,
    )
  )
    return "bent";
  const flat = flatten(ring, ring);
  const count = flat.length;
  for (let i = 0; i < count; i++)
    for (let j = i + 2; j < count; j++) {
      if (i === 0 && j === count - 1) continue;
      const [a, b, c, d] = [
        flat[i]!,
        flat[i + 1]!,
        flat[j]!,
        flat[(j + 1) % count]!,
      ];
      if (
        side(a, b, c) * side(a, b, d) <= 0 &&
        side(c, d, a) * side(c, d, b) <= 0
      )
        return "crossed";
    }
  return null;
}

/** Four corners without a hollow one take a regular grid; others triangles. */
export function takesGrid(ring: Point[]): boolean {
  if (ring.length !== 4) return false;
  const flat = flatten(ring, ring);
  const turns = flat.map((p, i) =>
    Math.sign(side(p, flat[(i + 1) % 4]!, flat[(i + 2) % 4]!)),
  );
  return turns[0] !== 0 && turns.every((s) => s === turns[0]);
}

/** The shorter way across: what sixteen elements are taken over. */
export const shortSide = (ring: Point[]) =>
  Math.min(...ring.map((p, i) => distance(p, ring[(i + 1) % ring.length]!)));

export function meshOf(ring: Point[], size: number): PlateMesh {
  if (!takesGrid(ring)) return { targetSize: size };
  const along = (a: Point, b: Point) =>
    Math.max(1, Math.round(distance(a, b) / size));
  return {
    u: along(ring[0]!, ring[1]!),
    v: along(ring[0]!, ring[3]!),
  };
}

export const meshNodeCount = (ring: Point[], mesh: PlateMesh) =>
  "u" in mesh
    ? (mesh.u + 1) * (mesh.v + 1)
    : Math.ceil(
        (1.7 * length(normalOf(ring))) / 2 / mesh.targetSize ** 2 + ring.length,
      );

/**
 * Elements in the mesh, as the plan's limit counts them. Exact for a grid. For
 * triangles fitted to 480 meshes of the solver: 3.1 to a square of the size, and more
 * where a ring has its points closer together, for the mesh keeps each of those.
 * Joined in pairs, 0.56 of them are left.
 */
export function meshElementCount(rings: Point[][], mesh: PlateMesh): number {
  if ("u" in mesh) return mesh.u * mesh.v;
  const [area, ...holes] = rings.map((ring) => length(normalOf(ring)) / 2);
  const net = holes.reduce((left, hole) => left - hole, area!);
  const counts = [
    (3.1 * net) / mesh.targetSize ** 2,
    ...rings.map(
      (r) => r.length * Math.max(0, 1.25 * Math.log2(r.length) - 3.6),
    ),
  ];
  const cubes = counts.reduce((sum, count) => sum + count ** 3, 0);
  return Math.max(2, Math.round(Math.cbrt(cubes) * (mesh.pairs ? 0.56 : 1)));
}

/** Plate elements the solver counts in this model: drawn ones and meshes. */
export function plateElementCount(data: FERS): number {
  const drawn = getPlateElements(data).filter(
    (e) => e.source_surface_id == null,
  ).length;
  const nodes = nodesById(data);
  return getPlateSurfaces(data).reduce(
    (sum, surface) =>
      sum + meshElementCount(ringsOf(data, surface, nodes), meshIn(surface)),
    drawn,
  );
}

/**
 * The element size for a new plate: `across` elements over its shorter side, or
 * the most that stay within `budget` elements. Null when even one does not. The
 * `outline` is the ring with the points that it gets by joining.
 */
export function sizeWithin(
  ring: Point[],
  across: number,
  budget: number,
  outline = ring,
): number | null {
  for (let n = across; n >= 1; n--) {
    const size = shortSide(ring) / n;
    if (meshElementCount([outline], meshOf(ring, size)) <= budget) return size;
  }
  return null;
}

/** Rounded as the mesher rounds: a nanometre further is another node. */
const keyOf = (p: Point) =>
  p.map((x) => (Math.round(x * 1e9) / 1e9 || 0).toFixed(9)).join();

/**
 * Where the grid of a plate with these four corners has its nodes, by the shares of its
 * sides. The mesher blends the corners in the plane of the first three. Typed in seven
 * decimals the fourth lies a hair off it, and a node blended from that one is no node of
 * the mesh.
 */
export function onGrid(ring: Point[]): (s: number, t: number) => Point {
  const [a, b, c, d] = ring as [Point, Point, Point, Point];
  const normal = cross(minus(b, a), minus(c, a));
  const off = dot(minus(d, a), normal) / (dot(normal, normal) || 1);
  return (s, t) =>
    s === 0 && t === 1
      ? d
      : ([0, 1, 2].map(
          (k) =>
            (1 - s) * (1 - t) * a[k]! +
            s * (1 - t) * b[k]! +
            s * t * c[k]! +
            (1 - s) * t * (d[k]! - off * normal[k]!),
        ) as Point);
}

function gridPoints(ring: Point[], { u, v }: { u: number; v: number }) {
  const at = onGrid(ring);
  const points: Point[] = [];
  for (let i = 0; i <= u; i++)
    for (let j = 0; j <= v; j++) points.push(at(i / u, j / v));
  return points;
}

export const pointOf = (n: Vec3): Point => [n.X, n.Y, n.Z];
/** The same for two nodes that the mesher takes for one. */
export const placeKey = (n: Vec3) => keyOf(pointOf(n));

/** How far a point lies off the plane of the ring. */
function offPlane(ring: Point[]) {
  const normal = normalOf(ring);
  const size = length(normal);
  return (p: Point) => Math.abs(dot(minus(p, ring[0]!), normal)) / size;
}

/** Whether a point is on an edge of the ring or inside it; null off it or its plane. */
export function placeIn(
  ring: Point[],
  tolerance = Math.max(1e-9, extentOf(ring) * 1e-6),
) {
  const off = offPlane(ring);
  const flat = flatten(ring, ring);
  return (p: Point): "edge" | "inside" | null => {
    if (off(p) > tolerance) return null;
    const [q] = flatten(ring, [p]) as [Flat];
    let inside = false;
    for (let i = 0; i < flat.length; i++) {
      const [a, b] = [flat[i]!, flat[(i + 1) % flat.length]!];
      const edge = Math.hypot(b[0] - a[0], b[1] - a[1]);
      const at =
        ((q[0] - a[0]) * (b[0] - a[0]) + (q[1] - a[1]) * (b[1] - a[1])) /
        edge ** 2;
      if (
        Math.abs(side(a, b, q)) / edge <= tolerance &&
        at >= -1e-6 &&
        at <= 1 + 1e-6
      )
        return "edge";
      if (
        a[1] > q[1] !== b[1] > q[1] &&
        q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]
      )
        inside = !inside;
    }
    return inside ? "inside" : null;
  };
}

/** Which stretches of a line lie on a plate of these rings, as shares of its length. */
export function stretchesOn(
  rings: Point[][],
  tolerance: number,
): (a: Point, b: Point) => [number, number][] {
  const ring = rings[0]!;
  const off = offPlane(ring);
  const [onIt, ...inHoles] = rings.map((one) => placeIn(one, tolerance));
  const edges = rings.flatMap((one) => {
    const flat = flatten(ring, one);
    return flat.map((p, i) => [p, flat[(i + 1) % flat.length]!] as const);
  });
  return (a, b) => {
    if (off(a) > tolerance || off(b) > tolerance) return [];
    const [p, q] = flatten(ring, [a, b]) as [Flat, Flat];
    const long = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (!(long > 0)) return [];
    const at = ([x, y]: Flat) =>
      ((x - p[0]) * (q[0] - p[0]) + (y - p[1]) * (q[1] - p[1])) / long ** 2;
    const stops = edges.flatMap(([from, to]) => {
      const [d, e] = [side(p, q, from), side(p, q, to)];
      const share = d / (d - e);
      return [
        ...(Math.abs(d) <= tolerance * long ? [at(from)] : []),
        ...(d * e < 0
          ? [
              at(
                [0, 1].map(
                  (k) => from[k]! + share * (to[k]! - from[k]!),
                ) as Flat,
              ),
            ]
          : []),
      ];
    });
    const cuts = [0, ...stops.filter((t) => t > 0 && t < 1), 1];
    cuts.sort((s, t) => s - t);
    const found: [number, number][] = [];
    for (let i = 1; i < cuts.length; i++) {
      const [from, to] = [cuts[i - 1]!, cuts[i]!];
      const middle = [0, 1, 2].map(
        (k) => a[k]! + ((from + to) / 2) * (b[k]! - a[k]!),
      ) as Point;
      if (!onIt!(middle) || inHoles.some((of) => of(middle) === "inside"))
        continue;
      const last = found.at(-1);
      if (last?.[1] === from) last[1] = to;
      else found.push([from, to]);
    }
    return found;
  };
}

/** The longest side of an element in the mesh. */
export const elementSize = (ring: Point[], mesh: PlateMesh) =>
  "u" in mesh
    ? Math.max(
        ...ring.map(
          (p, i) => distance(p, ring[(i + 1) % 4]!) / (i % 2 ? mesh.v : mesh.u),
        ),
      )
    : mesh.targetSize;

export const nodesById = (data: FERS) =>
  new Map(getNodes(data).map((n) => [n.id, n]));

/** The nodes of its outline, and after them those of its openings. */
const ringNodes = (surface: PlateSurface): number[][] =>
  [surface, ...(surface.openings ?? [])].map(
    // An AI's document can lack the list.
    (ring) => (ring.boundary_node_ids as number[] | undefined) ?? [],
  );

/** The outline of a plate surface, and after it those of its openings. */
export const ringsOf = (
  data: FERS,
  surface: PlateSurface,
  nodes = nodesById(data),
): Point[][] =>
  ringNodes(surface).map((ids) =>
    ids.flatMap((id) => {
      const n = nodes.get(id);
      return n ? [pointOf(n)] : [];
    }),
  );

export const ringOf = (data: FERS, surface: PlateSurface): Point[] =>
  ringsOf(data, surface)[0]!;

/** The mesh that a plate surface asks for: without a size, two triangles over its corners. */
export const meshIn = ({ mesh }: PlateSurface): PlateMesh =>
  mesh?.method === "Structured" && mesh.divisions
    ? mesh.divisions
    : {
        targetSize: mesh?.target_size || Infinity,
        pairs: mesh?.element_shape === "Quad",
      };

/** A node of a grid, with the shortest side of an element there. */
export type GridPlace = Vec3 & { side: number };

/** Where the solver's grid has its nodes on a plate with these four corners. */
export function gridPlaces(
  ring: Point[],
  divisions: { u: number; v: number },
): GridPlace[] {
  const { u, v } = divisions;
  const sides = ring.map(
    (corner, i) => distance(corner, ring[(i + 1) % 4]!) / (i % 2 ? v : u),
  );
  const side = Math.min(...sides);
  return gridPoints(ring, divisions).map(([X, Y, Z]) => ({ X, Y, Z, side }));
}

/**
 * The same on a plate surface. None for a mesh of triangles: nothing tells where
 * that has them, its corners apart.
 */
function gridOn(data: FERS, surface: PlateSurface): GridPlace[] {
  const { method, divisions } = surface.mesh ?? {};
  const ring = ringOf(data, surface);
  if (method !== "Structured" || !divisions || ring.length !== 4) return [];
  return gridPlaces(ring, divisions);
}

/** As `plateEdgeSupport` names the support that it makes along the edges of a plate. */
export const PLATE_EDGE_SUPPORT = /^Plate edge \(/;

/** The nodes that a plate surface's mesh has for certain, its corners included. */
export function nodesOnMesh(data: FERS, surface: PlateSurface): number[] {
  const keys = new Set(gridOn(data, surface).map(placeKey));
  if (keys.size === 0) return ringNodes(surface).flat();
  return getNodes(data)
    .filter((n) => keys.has(placeKey(n)))
    .map((n) => n.id);
}

export const nodesOnAnyMesh = (data: FERS) =>
  new Set(getPlateSurfaces(data).flatMap((s) => nodesOnMesh(data, s)));
