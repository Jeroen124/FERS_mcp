// One body of a STEP file as the solver takes a solid: all of its outside, in metres and in the
// model's axes (Y up).

import type { V3 } from "~/lib/ifc/types";
import { boxOf, diagonalOf, type ClosedSurface } from "~/lib/solid/outline";

import { compose, type Frame, type StepMaterial } from "./assembly";
import { outsideOf } from "./outside";
import type { StepFile } from "./readStep";
import type { UpAxis } from "./types";
import { norm, scale, sub } from "./vector";

export interface StepPart extends ClosedSurface {
  name: string;
  /** [m³] */
  volume: number;
  material?: StepMaterial;
  /** A body far from the origin, as at map coordinates, is moved to it. */
  moved?: boolean;
}

/** File Z up → the model's Y up: a quarter turn about X. */
const Z_UP: Frame = { o: [0, 0, 0], x: [1, 0, 0], y: [0, 0, -1], z: [0, 1, 0] };

/** Over the size of the body: farther than this it is out of reach of the view's grid. */
const FAR = 20;

/** Throws a `NoOutside` that names what is in the way. */
export function partOf(file: StepFile, index: number, up: UpAxis): StepPart {
  const solid = file.solids[index];
  if (!solid) throw new RangeError(`The file has no body ${index}.`);
  const frame = up === "Z" ? compose(Z_UP, solid.frame) : solid.frame;
  const { points, triangles, triangleFaces, volume } = outsideOf(file.ents, {
    ...solid,
    frame,
  });
  const { low, high } = boxOf(points);
  const middle: V3 = scale([0, 1, 2].map((k) => low[k]! + high[k]!) as V3, 0.5);
  const moved = norm(middle) > FAR * diagonalOf(points);
  return {
    name: solid.name,
    points: moved ? points.map((p) => sub(p, low)) : points,
    triangles,
    triangleFaces,
    volume,
    ...(solid.material && { material: solid.material }),
    ...(moved && { moved }),
  };
}
