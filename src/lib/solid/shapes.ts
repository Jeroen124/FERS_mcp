// Parts that a few numbers describe, as the outlines that `drawnOut` takes. In any unit of length.

import { AXES, downAxis, horizontalAxes } from "~/lib/gravityDirection";
import type { V3 } from "~/lib/ifc/types";
import { add, cross, scale } from "~/lib/step/vector";
import type { SolidBody } from "~/types";
import { boxOfBodies } from "./model";
import {
  boxOf,
  drawnOut,
  placed,
  type ClosedSurface,
  type Ring,
} from "./outline";

export interface Drawing {
  outline: Ring;
  thickness: number;
  holes: Ring[];
}

export const SHAPES = ["plate", "lug", "ring", "angle"] as const;
export type Shape = (typeof SHAPES)[number];

/** The numbers of each shape: lengths, but for `columns`, `rows` and `bolts`. */
export interface ShapeNumbers {
  plate: {
    width: number;
    height: number;
    thickness: number;
    radius: number;
    columns: number;
    rows: number;
    hole: number;
    /** From the sides to the middle of the outer holes. */
    edgeX: number;
    edgeY: number;
  };
  lug: {
    width: number;
    /** From where it is held to the middle of the hole. */
    height: number;
    thickness: number;
    hole: number;
  };
  ring: {
    outer: number;
    inner: number;
    thickness: number;
    bolts: number;
    boltCircle: number;
    hole: number;
  };
  angle: {
    width: number;
    height: number;
    /** Of its legs. */
    leg: number;
    /** In the corner between them. */
    radius: number;
    /** How far it is drawn out. */
    thickness: number;
  };
}

export const COUNTS: ReadonlySet<string> = new Set([
  "columns",
  "rows",
  "bolts",
]);

/** The middles of holes over a side; one hole stands halfway. */
const spread = (side: number, edge: number, count: number): number[] =>
  count === 1
    ? [side / 2]
    : Array.from(
        { length: count },
        (_, i) => edge + ((side - 2 * edge) * i) / (count - 1),
      );

const DRAWN: { [S in Shape]: (numbers: ShapeNumbers[S]) => Drawing } = {
  plate: (p) => ({
    outline: [
      [0, 0, p.radius],
      [p.width, 0, p.radius],
      [p.width, p.height, p.radius],
      [0, p.height, p.radius],
    ],
    thickness: p.thickness,
    holes: spread(p.width, p.edgeX, p.columns).flatMap((x) =>
      spread(p.height, p.edgeY, p.rows).map((y) => [x, y, p.hole]),
    ),
  }),
  lug: ({ width, height, thickness, hole }) => {
    const [side, top] = [width / 2, height + width / 2];
    return {
      outline: [
        [-side, 0],
        [side, 0],
        [side, top, side],
        [-side, top, side],
      ],
      thickness,
      holes: [[0, height, hole]],
    };
  },
  ring: ({ outer, inner, thickness, bolts, boltCircle, hole }) => ({
    outline: [0, 0, outer],
    thickness,
    holes: [
      ...(inner > 0 ? [[0, 0, inner]] : []),
      ...Array.from({ length: bolts }, (_, i) => {
        const turn = (2 * Math.PI * (i + 0.5)) / bolts;
        return [
          (boltCircle / 2) * Math.cos(turn),
          (boltCircle / 2) * Math.sin(turn),
          hole,
        ];
      }),
    ],
  }),
  angle: ({ width, height, leg, radius, thickness }) => ({
    outline: [
      [0, 0],
      [width, 0],
      [width, leg],
      [leg, leg, radius],
      [leg, height],
      [0, height],
    ],
    thickness,
    holes: [],
  }),
};

export const drawingOf = <S extends Shape>(
  shape: S,
  numbers: ShapeNumbers[S],
): Drawing => DRAWN[shape](numbers);

const GAP = 0.2;

/**
 * A drawing as a part of the model: `upright`, or lying with its thickness up, and beside the
 * solids that are there, as bodies that touch pass no force to each other.
 */
export function standing(
  { outline, thickness, holes }: Drawing,
  upright: boolean,
  gravity: unknown,
  others: readonly Pick<SolidBody, "points">[] = [],
): ClosedSurface {
  const up = scale(downAxis(gravity), -1);
  const along = AXES.map((axis) =>
    axis === horizontalAxes(gravity)[0] ? 1 : 0,
  ) as V3;
  const made = placed(
    drawnOut(outline, thickness, holes),
    [0, 0, 0],
    along,
    upright ? up : cross(up, along),
  );
  const there = boxOfBodies(others);
  if (!there) return made;
  const at = along.indexOf(1);
  const { low, high } = boxOf(made.points);
  const gap =
    GAP * Math.max(high[at]! - low[at]!, there[1][at]! - there[0][at]!);
  const move = scale(along, there[1][at]! + gap - low[at]!);
  return { ...made, points: made.points.map((point) => add(point, move)) };
}
