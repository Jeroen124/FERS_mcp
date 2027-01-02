// Joins plates to what they touch: a plate joins a member only at a node that is an
// end of it. No code of the app, so the connector can do it too.

import type { Member, Node, PlateSurface } from "~/types";
import type FERS from "~/types/extendedFERS";
import { withBeamsThatGoOn } from "./beamsGoOn";
import type { Vec3 } from "./geometry";
import { replaceMembers } from "./memberPieces";
import { getNodes, getPlateSurfaces, withModel } from "./modelTree";
import {
  meshIn,
  placeKey,
  type Point,
  pointOf,
  ringsOf,
} from "./plateGeometry";
import { chainMembers, type Cut } from "./repairOps";
import { outlineOf, placeOf, touchedBy, type unjoinedPlates } from "./touching";
import { maxMemberId, maxNodeId } from "./transformOps";

export interface CutModel {
  data: FERS;
  /** By the number of each member that was cut: its pieces, from its start on. */
  pieces: Map<number, number[]>;
}

/** `next`, which an edit made of `before`, with each member cut where it is told. */
export function withCuts(
  before: FERS,
  next: FERS,
  cuts: { member: Member; on: Cut[] }[],
): CutModel {
  let nextId = maxMemberId(next) + 1;
  const pieces = new Map(
    cuts.map(({ member, on }) => [
      member.id,
      chainMembers(member, on, () => nextId++),
    ]),
  );
  const joints = cuts.flatMap(({ on }) => on.map(({ node }) => node.id));
  return {
    data: withBeamsThatGoOn(
      before,
      replaceMembers(next, pieces),
      new Set(joints),
    ),
    pieces: new Map(
      [...pieces].map(([id, own]) => [id, own.map(({ member }) => member.id)]),
    ),
  };
}

/** Cuts members at places on a mesh, whose nodes become nodes of the model. */
export function cutAtMesh(
  data: FERS,
  lying: { member: Member; on: { node: Vec3; t: number }[] }[],
): CutModel {
  const nodes = [...getNodes(data)];
  const there = new Map(nodes.map((n) => [placeKey(n), n]));
  let nextId = maxNodeId(data) + 1;
  const nodeAt = ({ X, Y, Z }: Vec3): Node => {
    const found = there.get(placeKey({ X, Y, Z }));
    if (found) return found;
    const made = { id: nextId++, X, Y, Z };
    nodes.push(made);
    there.set(placeKey(made), made);
    return made;
  };
  const cuts = lying.map(({ member, on }) => ({
    member,
    // Two plates side by side have the nodes between them in common.
    on: [...new Map(on.map(({ node, t }) => [nodeAt(node), t] as const))].map(
      ([node, t]) => ({ node, t }),
    ),
  }));
  return withCuts(data, withModel(data, { nodes }), cuts);
}

/**
 * These plates with what stands on their edges, and on those of their openings, as
 * points of the ring there: a mesh of triangles has a node at each of those, and
 * nowhere else for certain.
 */
export function withEdgeNodes(
  data: FERS,
  plates: Set<number>,
  standing?: Node[],
): FERS {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const through = <R extends { boundary_node_ids: number[] }>(ring: R): R => {
    if (!Array.isArray(ring.boundary_node_ids)) return ring;
    const corners = ring.boundary_node_ids.flatMap((id) => nodes.get(id) ?? []);
    const outline = outlineOf(data, corners, standing);
    return { ...ring, boundary_node_ids: outline.map(({ id }) => id) };
  };
  return withModel(data, {
    plate_surfaces: getPlateSurfaces(data).map((plate) =>
      !plates.has(plate.id) || "u" in meshIn(plate)
        ? plate
        : { ...through(plate), openings: plate.openings?.map(through) },
    ),
  });
}

/** Joins members to the plates that they touch. */
export function joinToPlates(
  data: FERS,
  touching: ReturnType<typeof unjoinedPlates>,
): FERS {
  const lying = touching.filter(({ on }) => on.length > 0);
  const plates = touching.flatMap((one) => one.plates);
  return withEdgeNodes(cutAtMesh(data, lying).data, new Set(plates));
}

/** Joins a plate to what it touches: over its grid, or along its edges. */
export function joinToPlate(data: FERS, plate: PlateSurface): CutModel {
  const touched = touchedBy(data, ringsOf(data, plate), meshIn(plate));
  const { data: next, pieces } = cutAtMesh(data, touched);
  return { data: withEdgeNodes(next, new Set([plate.id])), pieces };
}

/** The outline that a new plate of triangles gets when it is joined to what is there. */
export const joinedOutline = (data: FERS, ring: Point[]): Point[] =>
  outlineOf(data, ring.map(placeOf)).map(pointOf);
