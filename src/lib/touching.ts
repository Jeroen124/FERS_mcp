/**
 * What lies on a member without being joined to it, and what stands in one place
 * twice. Only the finding: the connector reads it too, and its published source
 * may not reach the code that edits a model (scripts/export-mcp-source.mjs).
 */
import type FERS from "~/types/extendedFERS";
import type { Member, MemberEndOffset } from "~/types";
import { distance, type Vec3 } from "./geometry";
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
import { gridOn, placeKey } from "./plateGeometry";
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
function nodesInUse(data: FERS) {
  const connected = connectedNodeIds(data);
  const loaded = loadedNodeIds(data);
  return getNodes(data).filter(
    ({ id, nodal_support }) =>
      nodal_support != null || connected.has(id) || loaded.has(id),
  );
}

/** What a place on a sloping member is off when it is given in two decimals of a metre. */
const OFF_MEMBER_M = 0.005;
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
  const off = OFF_MEMBER_M / metresPerModelLength(data);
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

/**
 * The same for the nodes of the grid that the solver lays on a plate: a beam in
 * one piece along a slab joins it at its ends only, and the slab sags past it. A
 * column through the corner of a slab is left to `unjoinedNodes`.
 */
export function unjoinedPlates(data: FERS) {
  const grid = getPlateSurfaces(data).flatMap((surface) =>
    gridOn(data, surface).map((place) => ({ ...place, plate: surface.id })),
  );
  if (grid.length === 0) return [];
  const inUse = new Set(nodesInUse(data).map(placeKey));
  return goingOver(data, grid).filter(({ on }) =>
    on.some(({ node }) => !inUse.has(placeKey(node))),
  );
}
