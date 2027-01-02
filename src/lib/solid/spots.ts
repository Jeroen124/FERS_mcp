// Where the arrows of a load on faces stand: places spread evenly over them, and their middle.

import type { V3 } from "~/lib/ifc/types";
import {
  add,
  cross,
  distance,
  norm,
  scale,
  sub,
  unit,
} from "~/lib/step/vector";
import type { SolidBody } from "~/types";

type Surface = Pick<SolidBody, "points" | "triangles" | "triangle_faces">;

export interface Spot {
  at: V3;
  /** Out of the body. */
  normal: V3;
}

interface Piece {
  corners: [V3, V3, V3];
  normal: V3;
  area: number;
}

function piecesOf(body: Surface, faces: readonly number[]): Piece[] {
  const on = new Set(faces);
  return body.triangles.flatMap((triangle, i) => {
    if (!on.has(body.triangle_faces[i]!)) return [];
    const corners = triangle.map((p) => body.points[p]) as unknown as [
      V3,
      V3,
      V3,
    ];
    const across = cross(
      sub(corners[1], corners[0]),
      sub(corners[2], corners[0]),
    );
    const area = norm(across) / 2;
    return area > 0 ? [{ corners, normal: unit(across), area }] : [];
  });
}

export interface Middle {
  /** The centre of their area: there the solver lets a force act. */
  at: V3;
  area: number;
  /** How they face out of the body as one: shorter than 1 where they are bent, 0 around a hole. */
  normal: V3;
}

export function middleOf(
  body: Surface,
  faces: readonly number[],
): Middle | null {
  const pieces = piecesOf(body, faces);
  const area = pieces.reduce((sum, piece) => sum + piece.area, 0);
  if (!(area > 0)) return null;
  let at: V3 = [0, 0, 0];
  let normal: V3 = [0, 0, 0];
  for (const { corners, normal: n, area: share } of pieces) {
    const [a, b, c] = corners;
    at = add(at, scale(add(add(a, b), c), share / (3 * area)));
    normal = add(normal, scale(n, share / area));
  }
  return { at, area, normal };
}

const TRIES = 30;
const ROUNDS = 6;
// The steps of a sequence that fills a square evenly, whatever its length.
const STEPS = [0.7548776662466927, 0.5698402909980532] as const;

/** `count` places over the faces, as far apart as they fit; the first is nearest their middle. */
export function spotsOn(
  body: Surface,
  faces: readonly number[],
  count: number,
): Spot[] {
  const pieces = piecesOf(body, faces);
  const middle = middleOf(body, faces);
  if (!middle) return [];

  const tries: Spot[] = [];
  const all = TRIES * count;
  let piece = 0;
  let passed = 0;
  for (let i = 0; i < all; i++) {
    const sought = ((i + 0.5) / all) * middle.area;
    while (passed + pieces[piece]!.area < sought && piece < pieces.length - 1)
      passed += pieces[piece++]!.area;
    const { corners, normal } = pieces[piece]!;
    let [u, v] = STEPS.map((step) => ((i + 1) * step) % 1) as [number, number];
    if (u + v > 1) [u, v] = [1 - u, 1 - v];
    const [a, b, c] = corners;
    tries.push({
      at: add(a, add(scale(sub(b, a), u), scale(sub(c, a), v))),
      normal,
    });
  }
  const nearest = (to: V3, among: readonly Spot[]) =>
    among.reduce((best, spot) =>
      distance(spot.at, to) < distance(best.at, to) ? spot : best,
    );

  let spots = [nearest(middle.at, tries)];
  const reach = tries.map(({ at }) => distance(at, spots[0]!.at));
  while (spots.length < count) {
    const far = reach.indexOf(Math.max(...reach));
    spots.push(tries[far]!);
    tries.forEach(({ at }, i) => {
      reach[i] = Math.min(reach[i]!, distance(at, tries[far]!.at));
    });
  }
  // From the rims to the middle of what lies nearest to each.
  for (let round = 0; round < ROUNDS && count > 1; round++) {
    const around = new Map(spots.map((spot) => [spot, [] as Spot[]]));
    for (const one of tries) around.get(nearest(one.at, spots))!.push(one);
    spots = [...around].map(([spot, own]) =>
      own.length
        ? nearest(
            scale(
              own.reduce((sum, { at }) => add(sum, at), [0, 0, 0] as V3),
              1 / own.length,
            ),
            own,
          )
        : spot,
    );
  }
  const first = nearest(middle.at, spots);
  return [first, ...spots.filter((spot) => spot !== first)];
}
