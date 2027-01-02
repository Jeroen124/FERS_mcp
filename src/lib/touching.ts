/**
 * What lies on a member without being joined to it, and what stands in one place
 * twice. Only the finding: the connector reads it too, and its published source
 * takes no code of the app (scripts/export-mcp-source.mjs).
 */
import type FERS from "~/types/extendedFERS";
import {
  type Member,
  type MemberEndOffset,
  MemberType,
  type Node,
} from "~/types";
import { distance, lerp, pointOnSegment, type Vec3 } from "./geometry";
import {
  connectedNodeIds,
  getLoadCases,
  getMembers,
  getNodes,
  getPlateSurfaces,
} from "./modelTree";
import {
  canBeCut,
  nodesAround,
  type NodeOnTheWay,
  onTheWay,
} from "./nodesOnTheWay";
import {
  elementSize,
  type GridPlace,
  gridPlaces,
  MAX_MESH_NODES,
  meshIn,
  nodesById,
  placeIn,
  placeKey,
  type PlateMesh,
  type Point,
  pointOf,
  ringsOf,
  stretchesOn,
} from "./plateGeometry";
import { metresPerModelLength } from "./section/modelUnits";

/** The nodes that share a place, within a millionth of the model's size, lowest id first. */
export function coincidentGroups(
  nodes: { id: number; X: number; Y: number; Z: number }[],
): number[][] {
  if (nodes.length < 2) return [];
  // A loop, not Math.max(...values): spread past ~125k nodes throws, and the
  // top bar runs this on every model.
  let extent = 0;
  for (const axis of ["X", "Y", "Z"] as const) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const n of nodes) {
      const v = Number(n[axis]) || 0;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    extent = Math.max(extent, hi - lo);
  }
  const tol = 1e-6 * Math.max(extent, 1);
  const byPlace = new Map<string, number[]>();
  for (const n of nodes) {
    const key = [n.X, n.Y, n.Z]
      .map((v) => Math.round((Number(v) || 0) / tol))
      .join(",");
    byPlace.set(key, [...(byPlace.get(key) ?? []), n.id]);
  }
  return [...byPlace.values()]
    .filter((ids) => ids.length > 1)
    .map((ids) => ids.sort((a, b) => a - b));
}

/**
 * Members of one type that lie on another one from end to end, either way round,
 * each with the first one there: the two share what one should carry. Side by side
 * on the same nodes, they differ in their end offsets.
 */
export function membersInOnePlace(
  data: FERS,
): { member: number; on: number }[] {
  const nodeOf = new Map(
    coincidentGroups(getNodes(data)).flatMap(([first, ...rest]) =>
      rest.map((id) => [id, first!]),
    ),
  );
  const end = (id: number, off?: MemberEndOffset | null) =>
    [nodeOf.get(id) ?? id, off?.X ?? 0, off?.Y ?? 0, off?.Z ?? 0].join(" ");
  const firstAt = new Map<string, number>();
  return getMembers(data).flatMap((m) => {
    const ends = [
      end(m.start_node_id, m.start_offset),
      end(m.end_node_id, m.end_offset),
    ];
    const place = [m.member_type, ...ends.sort()].join("#");
    const on = firstAt.get(place);
    if (on !== undefined) return [{ member: m.id, on }];
    firstAt.set(place, m.id);
    return [];
  });
}

/** Nodes with a load or a mass on them. */
export const loadedNodeIds = (data: FERS): Set<number> =>
  new Set(
    [
      ...(data.model.nodal_masses ?? []),
      ...getLoadCases(data).flatMap((lc) => [
        ...(lc.nodal_loads ?? []),
        ...(lc.nodal_moments ?? []),
      ]),
    ].map((on) => on.node),
  );

/** The nodes with something built on them, or with a support, a load or a mass. */
export function nodesInUse(data: FERS) {
  const connected = connectedNodeIds(data);
  const loaded = loadedNodeIds(data);
  return getNodes(data).filter(
    ({ id, nodal_support }) =>
      nodal_support != null || connected.has(id) || loaded.has(id),
  );
}

/** What a place on a sloping member is off when it is given in two decimals of a metre. */
const OFF_MEMBER_M = 0.005;
const offMember = (data: FERS) => OFF_MEMBER_M / metresPerModelLength(data);
/** The same as a share of an element: of a mesh in millimetres two rows are that near. */
const OFF_GRID = 0.1;

/**
 * The members that go on over some of these places. Those that cannot be cut there
 * are left out: the braces of a bay may cross.
 */
export function goingOver<N extends Vec3 & { side?: number }>(
  data: FERS,
  places: N[],
): { member: Member; on: NodeOnTheWay<N>[]; tol: number }[] {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const off = offMember(data);
  const around = nodesAround(places, off);
  return getMembers(data).flatMap((member) => {
    const a = nodes.get(member.start_node_id);
    const b = nodes.get(member.end_node_id);
    if (!a || !b || !canBeCut(member)) return [];
    const tol = Math.min(off, 0.01 * distance(a, b));
    const on = onTheWay(around(a, b), a, b, tol).filter(
      ({ node, off }) => off <= OFF_GRID * (node.side ?? Infinity),
    );
    return on.length > 0 ? [{ member, on, tol }] : [];
  });
}

/**
 * The members that go on over a node and are not joined to it, as a purlin over
 * three rafters in one piece. The solver joins a member at its two end nodes only,
 * so no force passes there, and it does not say so. A node with nothing on it is
 * only loose, and one that a member ties to a nearer one is joined through that: the
 * end of a beam can stand 5 mm beside its upright.
 */
export function unjoinedNodes(data: FERS) {
  const found = goingOver(data, nodesInUse(data));
  if (!found.some(({ on }) => on.length > 1)) return found;
  const ties = new Set(
    getMembers(data).flatMap(({ start_node_id: a, end_node_id: b }) => [
      `${a} ${b}`,
      `${b} ${a}`,
    ]),
  );
  return found.map(({ member, on, tol }) => ({
    member,
    tol,
    on: on.filter(
      ({ node, at, off }) =>
        !on.some(
          (other) =>
            other.off < off &&
            Math.abs(other.at - at) <= tol &&
            ties.has(`${node.id} ${other.node.id}`),
        ),
    ),
  }));
}

type Around = (a: Vec3, b: Vec3) => Node[];
const standingAround = (data: FERS, standing = nodesInUse(data)): Around =>
  nodesAround(standing, offMember(data));

/** Each corner of a ring, with what stands on the edge from there to the next one. */
function edgesOf<C extends Vec3>(around: Around, corners: C[]) {
  const size = Math.max(0, ...corners.map((c) => distance(c, corners[0]!)));
  return corners.map((from, i) => {
    const to = corners[(i + 1) % corners.length]!;
    const on = onTheWay(around(from, to), from, to, 1e-6 * size);
    // Two nodes in one place are one point of the outline.
    const at = new Map(on.map(({ node }) => [placeKey(node), node]));
    return { from, on: [...at.values()], to };
  });
}

/** The corners of a ring, and between them which of the `standing` are on its edges. */
export const outlineOf = <C extends Vec3>(
  data: FERS,
  corners: C[],
  standing?: Node[],
) =>
  edgesOf(standingAround(data, standing), corners).flatMap(({ from, on }) => [
    from,
    ...on,
  ]);

/** Points along the edges, `size` apart at most, over what stands on them. */
const alongEdges = (
  around: Around,
  corners: Vec3[],
  size: number,
): GridPlace[] =>
  edgesOf(around, corners).flatMap(({ from, on, to }) =>
    [from, ...on].flatMap((a, i) => {
      const b = on[i] ?? to;
      const length = distance(a, b);
      // A hair over whole parts is rounding.
      const parts = Math.max(1, Math.ceil(length / size - 1e-6));
      return Array.from(
        { length: Math.min(parts, MAX_MESH_NODES) },
        (_, k) => ({ ...lerp(a, b, k / parts), side: length / parts }),
      );
    }),
  );

export const placeOf = ([X, Y, Z]: Point): Vec3 => ({ X, Y, Z });

/**
 * Where a plate can join a member that goes on over it: at the nodes of its grid. Of
 * a mesh of triangles nothing tells where it has them, but at each point of its
 * rings: the outline and the openings. So that one joins along those, at points that
 * the rings then get.
 */
function joiningPlaces(
  around: Around,
  rings: Point[][],
  mesh: PlateMesh,
): GridPlace[] {
  if ("u" in mesh)
    return rings[0]!.length === 4 ? gridPlaces(rings[0]!, mesh) : [];
  return rings.flatMap((ring) =>
    alongEdges(around, ring.map(placeOf), mesh.targetSize),
  );
}

/** The members that go on over a plate where it can join them. */
export const touchedBy = (data: FERS, rings: Point[][], mesh: PlateMesh) =>
  goingOver(data, joiningPlaces(standingAround(data), rings, mesh));

/**
 * What lies on a plate and does not join it: nodes beside its mesh, and members with more
 * than an element on it between the places where it joins them, as a joist that goes on
 * over a slab between two rows of its grid. One that carries axial force only would take
 * nothing of the plate there either.
 */
export function missedByMesh(
  data: FERS,
  rings: Point[][],
  mesh: PlateMesh,
): { nodes: number[]; members: number[] } {
  const places = joiningPlaces(standingAround(data), rings, mesh);
  const onMesh = "u" in mesh ? places : rings.flat().map(placeOf);
  const keys = new Set(onMesh.map(placeKey));
  const [inRing, ...inHoles] = rings.map((ring) => placeIn(ring));
  const nodes = getNodes(data).filter((n) => {
    const p = pointOf(n);
    return (
      !keys.has(placeKey(n)) &&
      inRing!(p) &&
      !inHoles.some((of) => of(p) === "inside")
    );
  });

  const byId = nodesById(data);
  const joints = new Map(
    goingOver(data, places).map(({ member, on }) => [member.id, on]),
  );
  const stretches = stretchesOn(rings, offMember(data));
  const most = 1.5 * elementSize(rings[0]!, mesh);
  const members = getMembers(data).filter((m) => {
    const [a, b] = [byId.get(m.start_node_id), byId.get(m.end_node_id)];
    if (!a || !b || (!canBeCut(m) && m.member_type !== MemberType.Rigid))
      return false;
    const long = distance(a, b);
    if (long <= most) return false;
    return stretches(pointOf(a), pointOf(b)).some(([from, to]) => {
      const on = (joints.get(m.id) ?? []).map(({ t }) => t);
      const stops = [from, ...on.filter((t) => t > from && t < to), to];
      return stops.some((t, i) => i > 0 && (t - stops[i - 1]!) * long > most);
    });
  });
  return { nodes: nodes.map((n) => n.id), members: members.map((m) => m.id) };
}

/** Whether a member goes from a node along an edge from one place to another. */
function beamsAlong(data: FERS) {
  const byId = nodesById(data);
  const others = new Map<number, Node[]>();
  for (const { start_node_id: a, end_node_id: b } of getMembers(data))
    for (const [at, far] of [
      [a, byId.get(b)],
      [b, byId.get(a)],
    ] as const)
      if (far) others.set(at, [...(others.get(at) ?? []), far]);
  return (node: number, from: Vec3, to: Vec3) => {
    const tol = 1e-6 * distance(from, to);
    return (others.get(node) ?? []).some(
      (far) =>
        distance(far, from) <= tol ||
        distance(far, to) <= tol ||
        pointOnSegment(far, from, to, tol) !== null,
    );
  };
}

/**
 * What stands on the edges of a plate of triangles where its mesh may have no node. A
 * beam along the edge is joined well enough at points no further apart than its elements
 * are large, so its nodes between two of those do not count.
 */
function looseOnEdges(
  around: Around,
  rings: Point[][],
  mesh: PlateMesh,
  isOnBeam: ReturnType<typeof beamsAlong>,
) {
  if ("u" in mesh) return [];
  const near = Number.isFinite(mesh.targetSize) ? mesh.targetSize : 0;
  return rings
    .flatMap((ring) => edgesOf(around, ring.map(placeOf)))
    .flatMap(({ from, on, to }) => {
      const isNear = distance(from, to) <= near * (1 + 1e-6);
      return on.filter(({ id }) => !isNear || !isOnBeam(id, from, to));
    })
    .map(({ id }) => id);
}

/**
 * The same as `unjoinedNodes` for plates: a beam in one piece along a slab joins it at
 * its ends only, and the slab sags past it. `on` is where to cut the member, and
 * `ends` are nodes of it that a plate of triangles needs as points of its rings. A
 * column through the corner of a slab is left to `unjoinedNodes`.
 */
export function unjoinedPlates(data: FERS) {
  const surfaces = getPlateSurfaces(data);
  if (surfaces.length === 0) return [];
  const around = standingAround(data);
  const nodes = nodesById(data);
  const shapes = surfaces.map((surface) => ({
    id: surface.id,
    rings: ringsOf(data, surface, nodes),
    mesh: meshIn(surface),
  }));
  const places = shapes.flatMap(({ id, rings, mesh }) =>
    joiningPlaces(around, rings, mesh).map((place) => ({
      ...place,
      plate: id,
    })),
  );
  const inUse = new Set(nodesInUse(data).map(placeKey));
  const cuts = new Map(
    goingOver(data, places)
      .filter(({ on }) => on.some(({ node }) => !inUse.has(placeKey(node))))
      .map(({ member, on }) => [member.id, on]),
  );
  const loose = new Map<number, number[]>();
  const isOnBeam = beamsAlong(data);
  for (const { id: plate, rings, mesh } of shapes)
    for (const id of looseOnEdges(around, rings, mesh, isOnBeam))
      loose.set(id, [...(loose.get(id) ?? []), plate]);
  return getMembers(data).flatMap((member) => {
    const on = cuts.get(member.id) ?? [];
    const ends = [member.start_node_id, member.end_node_id].filter((id) =>
      loose.has(id),
    );
    const plates = new Set([
      ...on.map(({ node }) => node.plate),
      ...ends.flatMap((id) => loose.get(id)!),
    ]);
    return plates.size > 0 ? [{ member, on, ends, plates: [...plates] }] : [];
  });
}
