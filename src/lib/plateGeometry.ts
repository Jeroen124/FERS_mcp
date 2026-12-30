/**
 * Where the solver's mesh of a plate surface has its nodes, and what in the
 * model meets them. A plate joins a member or a support only at a node that
 * falls on its mesh.
 */

import type { Vec3 } from "./geometry";
import {
  getMembers,
  getNodes,
  getPlateElements,
  getPlateSurfaces,
} from "./modelTree";
import type { PlateSurface } from "~/types";
import type FERS from "~/types/extendedFERS";

export type Point = [number, number, number];
export type PlateMesh = { u: number; v: number } | { targetSize: number };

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

/** The ring in its own plane, dropping the axis the normal is closest to. */
function flatten(ring: Point[], points: Point[]): [number, number][] {
  const n = normalOf(ring).map(Math.abs);
  const drop = n.indexOf(Math.max(...n));
  return points.map(
    (p) => p.filter((_, axis) => axis !== drop) as [number, number],
  );
}

const side = (
  a: [number, number],
  b: [number, number],
  c: [number, number],
): number => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);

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
 * Elements in the mesh, as the plan's limit counts them. Exact for a grid; for
 * triangles an estimate, by Euler's formula from the nodes.
 */
export function meshElementCount(ring: Point[], mesh: PlateMesh): number {
  if ("u" in mesh) return mesh.u * mesh.v;
  const edge = ring.reduce(
    (sum, p, i) => sum + distance(p, ring[(i + 1) % ring.length]!),
    0,
  );
  const nodes = Math.ceil(
    (1.7 * length(normalOf(ring))) / 2 / mesh.targetSize ** 2,
  );
  return Math.max(2, Math.round(2 * nodes - 2 - edge / mesh.targetSize));
}

/** Plate elements the solver counts in this model: drawn ones and meshes. */
export function plateElementCount(data: FERS): number {
  const drawn = getPlateElements(data).filter(
    (e) => e.source_surface_id == null,
  ).length;
  return getPlateSurfaces(data).reduce((sum, surface) => {
    const { divisions, target_size: targetSize } = surface.mesh ?? {};
    const mesh = divisions ?? (targetSize ? { targetSize } : null);
    return sum + (mesh ? meshElementCount(ringOf(data, surface), mesh) : 0);
  }, drawn);
}

/**
 * The element size for a new plate: `across` elements over its shorter side, or
 * the most that stay within `budget` elements. Null when even one does not.
 */
export function sizeWithin(
  ring: Point[],
  across: number,
  budget: number,
): number | null {
  for (let n = across; n >= 1; n--) {
    const size = shortSide(ring) / n;
    if (meshElementCount(ring, meshOf(ring, size)) <= budget) return size;
  }
  return null;
}

/** Rounded as the mesher rounds: a nanometre further is another node. */
const keyOf = (p: Point) =>
  p.map((x) => (Math.round(x * 1e9) / 1e9 || 0).toFixed(9)).join();

function gridPoints(ring: Point[], { u, v }: { u: number; v: number }) {
  const points: Point[] = [];
  for (let i = 0; i <= u; i++)
    for (let j = 0; j <= v; j++) {
      const [s, t] = [i / u, j / v];
      points.push(
        [0, 1, 2].map(
          (k) =>
            (1 - s) * (1 - t) * ring[0]![k]! +
            s * (1 - t) * ring[1]![k]! +
            s * t * ring[2]![k]! +
            (1 - s) * t * ring[3]![k]!,
        ) as Point,
      );
    }
  return points;
}

const pointOf = (n: Vec3): Point => [n.X, n.Y, n.Z];
/** The same for two nodes that the mesher takes for one. */
export const placeKey = (n: Vec3) => keyOf(pointOf(n));

/** Nodes in the plane of the ring, inside it or on its edge. */
function nodesWithin(data: FERS, ring: Point[]) {
  const tolerance = Math.max(1e-9, extentOf(ring) * 1e-6);
  const normal = normalOf(ring);
  const size = length(normal);
  const flat = flatten(ring, ring);
  return getNodes(data).filter((node) => {
    const p = pointOf(node);
    if (Math.abs(dot(minus(p, ring[0]!), normal)) / size > tolerance)
      return false;
    const [q] = flatten(ring, [p]) as [[number, number]];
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
        return true;
      if (
        a[1] > q[1] !== b[1] > q[1] &&
        q[0] < ((b[0] - a[0]) * (q[1] - a[1])) / (b[1] - a[1]) + a[0]
      )
        inside = !inside;
    }
    return inside;
  });
}

/**
 * What lies on a plate and does not join it: nodes beside the mesh, and members
 * along a mesh of triangles, which joins them at the plate's corners only.
 */
export function missedByMesh(
  data: FERS,
  ring: Point[],
  mesh: PlateMesh,
): { nodes: number[]; members: number[] } {
  const keys = new Set(
    ("u" in mesh ? gridPoints(ring, mesh) : ring).map((p) => keyOf(p)),
  );
  const within = nodesWithin(data, ring);
  const nodes = within.filter((n) => !keys.has(keyOf(pointOf(n))));
  const places = new Map(within.map((n) => [n.id, pointOf(n)]));
  const members =
    "u" in mesh
      ? []
      : getMembers(data).filter((m) => {
          const a = places.get(m.start_node_id);
          const b = places.get(m.end_node_id);
          return a && b && distance(a, b) > 1.5 * mesh.targetSize;
        });
  return { nodes: nodes.map((n) => n.id), members: members.map((m) => m.id) };
}

export function ringOf(data: FERS, surface: PlateSurface): Point[] {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  return surface.boundary_node_ids.flatMap((id) => {
    const n = nodes.get(id);
    return n ? [pointOf(n)] : [];
  });
}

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
export function gridOn(data: FERS, surface: PlateSurface): GridPlace[] {
  const { method, divisions } = surface.mesh ?? {};
  const ring = ringOf(data, surface);
  if (method !== "Structured" || !divisions || ring.length !== 4) return [];
  return gridPlaces(ring, divisions);
}

/** The nodes a plate surface's grid lands on, its corners included. */
export function nodesOnMesh(data: FERS, surface: PlateSurface): number[] {
  const keys = new Set(gridOn(data, surface).map(placeKey));
  if (keys.size === 0) return [...surface.boundary_node_ids];
  return getNodes(data)
    .filter((n) => keys.has(placeKey(n)))
    .map((n) => n.id);
}

export const nodesOnAnyMesh = (data: FERS) =>
  new Set(getPlateSurfaces(data).flatMap((s) => nodesOnMesh(data, s)));
