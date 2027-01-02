// The closed surface of a part that is drawn as an outline with a thickness, with its faces
// numbered as FERS_core's `SolidBody.from_outline` does: a fixture holds the two together.

import type { P2, V3 } from "~/lib/ifc/types";
import { orient, triangulate } from "~/lib/step/triangulate";
import {
  cross,
  distance,
  dot,
  norm,
  scale,
  sub,
  unit,
} from "~/lib/step/vector";

type Three = [number, number, number];

/** A circle (x, y, diameter), or corners (x, y) of which some have a radius (x, y, radius). */
export type Ring = number[] | number[][];

export interface ClosedSurface {
  points: V3[];
  /** Counterclockwise seen from outside the body. */
  triangles: Three[];
  /** The number of the face that each triangle is of. */
  triangleFaces: number[];
}

export type OutlineReason =
  | "thickness"
  | "corner"
  | "corners"
  | "repeated"
  | "back"
  | "radii"
  | "circle"
  | "crosses"
  | "outside"
  | "nested";

export class OutlineProblem extends Error {
  constructor(
    readonly reason: OutlineReason,
    message: string,
    /** 0 is the outline, 1 the first hole. */
    readonly ring?: number,
  ) {
    super(message);
    this.name = "OutlineProblem";
  }
}

/** Degrees that one flat piece of a bend turns: between larger ones small elements find an edge. */
const TURN = 5;

const pieces = (turn: number) =>
  Math.max(1, Math.ceil((turn * 180) / Math.PI / TURN - 1e-9));

const said = (value: number) => String(Number(value.toPrecision(6)));

/** The sides and the rounded corners of an outline, each as its points without the last. */
function around(corners: number[][], what: string, ring: number): P2[][] {
  const wrong = (reason: OutlineReason, message: string) =>
    new OutlineProblem(reason, message, ring);
  const given = corners.map((corner) => {
    const [x, y, radius = 0] = corner;
    if (![2, 3].includes(corner.length) || !corner.every(Number.isFinite))
      throw wrong(
        "corner",
        `A corner is (x, y), or (x, y, radius) to round it; got (${corner.join(", ")}).`,
      );
    if (radius < 0)
      throw wrong(
        "corner",
        `A corner cannot have a radius below zero; got (${corner.join(", ")}).`,
      );
    return { at: [x!, y!] as P2, radius };
  });
  const same = (a: P2, b: P2) => a[0] === b[0] && a[1] === b[1];
  if (given.length > 1 && same(given[0]!.at, given.at(-1)!.at)) given.pop();
  if (given.length < 3)
    throw wrong("corners", `${what} needs at least three corners.`);
  const rounded = given.map(({ at, radius }, i) => {
    const to = (next: P2): P2 => [next[0] - at[0], next[1] - at[1]];
    const u = to(given.at(i - 1)!.at);
    const v = to(given[(i + 1) % given.length]!.at);
    const [longU, longV] = [Math.hypot(...u), Math.hypot(...v)];
    if (Math.min(longU, longV) === 0)
      throw wrong(
        "repeated",
        `${what} has the corner (${at.join(", ")}) twice in a row.`,
      );
    for (const k of [0, 1] as const) {
      u[k] /= longU;
      v[k] /= longV;
    }
    const turns = u[0] * v[1] - u[1] * v[0];
    const opening = Math.atan2(Math.abs(turns), u[0] * v[0] + u[1] * v[1]);
    if (opening < 1e-9)
      throw wrong(
        "back",
        `${what} turns back on itself at (${at.join(", ")}).`,
      );
    if (radius === 0 || opening > Math.PI - 1e-9)
      return { at, arc: [] as P2[], reach: 0 };
    const reach = radius / Math.tan(opening / 2);
    const half: P2 = [u[0] + v[0], u[1] + v[1]];
    const far = radius / Math.sin(opening / 2) / Math.hypot(...half);
    const middle: P2 = [at[0] + half[0] * far, at[1] + half[1] * far];
    const start: P2 = [at[0] + u[0] * reach, at[1] + u[1] * reach];
    const end: P2 = [at[0] + v[0] * reach, at[1] + v[1] * reach];
    const first = Math.atan2(start[1] - middle[1], start[0] - middle[0]);
    const turned = turns > 0 ? opening - Math.PI : Math.PI - opening;
    const many = pieces(Math.abs(turned));
    const arc = Array.from({ length: many - 1 }, (_, k): P2 => {
      const a = first + (turned * (k + 1)) / many;
      return [
        middle[0] + radius * Math.cos(a),
        middle[1] + radius * Math.sin(a),
      ];
    });
    return { at, arc: [start, ...arc, end], reach };
  });
  return rounded.flatMap(({ at, arc, reach }, i) => {
    const next = rounded[(i + 1) % rounded.length]!;
    const side = Math.hypot(next.at[0] - at[0], next.at[1] - at[1]);
    const left = side - reach - next.reach;
    if (left < -1e-9 * side)
      throw wrong(
        "radii",
        `${what}: the radii at (${at.join(", ")}) and (${next.at.join(", ")}) take ` +
          `${said(reach + next.reach)} of the side between them, which is ${said(side)} long.`,
      );
    const parts: P2[][] = [];
    if (arc.length) parts.push(arc.slice(0, -1));
    if (left > 1e-9 * side) parts.push([arc.at(-1) ?? at]);
    return parts;
  });
}

function circle([x, y, diameter]: number[], ring: number): P2[][] {
  if (!(diameter! > 0) || !Number.isFinite(diameter! + x! + y!))
    throw new OutlineProblem(
      "circle",
      `A circle is (x, y, diameter); got (${[x, y, diameter].join(", ")}).`,
      ring,
    );
  const many = pieces(2 * Math.PI);
  const point = (k: number): P2 => {
    const turn = (2 * Math.PI * k) / many;
    return [
      x! + (diameter! / 2) * Math.cos(turn),
      y! + (diameter! / 2) * Math.sin(turn),
    ];
  };
  return [Array.from({ length: many }, (_, k) => point(k))];
}

const isCircle = (ring: Ring): ring is number[] =>
  ring.length === 3 && ring.every((value) => typeof value === "number");

const areaOf = (ring: P2[]) =>
  ring.reduce((sum, a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    return sum + (a[0] * b[1] - b[0] * a[1]) / 2;
  }, 0);

function refuseCrossings(rings: P2[][]) {
  const sides = rings.flatMap((ring) =>
    ring.map((a, i) => {
      const b = ring[(i + 1) % ring.length]!;
      const [low, high] = [0, 1].map((k) => [
        Math.min(a[k]!, b[k]!),
        Math.max(a[k]!, b[k]!),
      ]);
      return { a, b, x: low!, y: high! };
    }),
  );
  const place = new Map(sides.map((side, i) => [side, i]));
  const fromLeft = [...sides].sort((one, two) => one.x[0]! - two.x[0]!);
  let first = Infinity;
  const between = (p: P2, q: P2, c: P2, d: P2) =>
    Math.sign(orient(p, q, c)) * Math.sign(orient(p, q, d)) <= 0;
  fromLeft.forEach((one, i) => {
    for (let j = i + 1; j < fromLeft.length; j++) {
      const two = fromLeft[j]!;
      if (two.x[0]! > one.x[1]!) break;
      if (
        two.y[0]! > one.y[1]! ||
        two.y[1]! < one.y[0]! ||
        two.a === one.b ||
        two.b === one.a
      )
        continue;
      if (
        between(one.a, one.b, two.a, two.b) &&
        between(two.a, two.b, one.a, one.b)
      )
        first = Math.min(first, place.get(one)!, place.get(two)!);
    }
  });
  const crossed = sides[first];
  if (crossed) {
    const middle = [0, 1].map((k) => said((crossed.a[k]! + crossed.b[k]!) / 2));
    throw new OutlineProblem(
      "crosses",
      `The outline crosses or touches itself or a hole near (${middle.join(", ")}).`,
    );
  }
}

/** For a ring that `at` is not on. */
function isInside(at: P2, ring: P2[]): boolean {
  let inside = false;
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    if (a[1] > at[1] === b[1] > at[1]) return;
    if (at[0] < a[0] + ((at[1] - a[1]) / (b[1] - a[1])) * (b[0] - a[0]))
      inside = !inside;
  });
  return inside;
}

/**
 * Face 1 is below, at z = 0, and 2 on top. From 3 the faces go around the outline from its
 * first corner, one per side and per rounded corner, and then around each hole; a circle is
 * one face.
 */
export function drawnOut(
  outline: Ring,
  thickness: number,
  holes: Ring[] = [],
): ClosedSurface {
  if (!(thickness > 0 && Number.isFinite(thickness)))
    throw new OutlineProblem(
      "thickness",
      "The thickness has to be above zero.",
    );
  const rings = [outline, ...holes].map((ring, i) =>
    isCircle(ring)
      ? circle(ring, i)
      : around(ring as number[][], i ? `Hole ${i}` : "The outline", i),
  );
  const flat = rings.map((parts) => parts.flat());
  refuseCrossings(flat);
  flat.slice(1).forEach((hole, i) => {
    if (!isInside(hole[0]!, flat[0]!))
      throw new OutlineProblem(
        "outside",
        "A hole lies outside the outline.",
        i + 1,
      );
    if (
      flat.some((other, j) => j > 0 && j !== i + 1 && isInside(hole[0]!, other))
    )
      throw new OutlineProblem("nested", "A hole lies in another one.", i + 1);
  });

  const points = flat.flat();
  const triangles: Three[] = [];
  const triangleFaces: number[] = [];
  const add = (face: number, ...more: Three[]) => {
    triangles.push(...more);
    more.forEach(() => triangleFaces.push(face));
  };
  let face = 3;
  let first = 0;
  const loops = rings.map((parts, place) => {
    const count = flat[place]!.length;
    // The material is on the left of the outline, and on the right of a hole.
    const turned = areaOf(flat[place]!) < 0 !== place > 0;
    let at = 0;
    for (const part of parts) {
      for (let k = at; k < at + part.length; k++) {
        let [a, b] = [2 * (first + k), 2 * (first + ((k + 1) % count))];
        if (turned) [a, b] = [b, a];
        add(face, [a, b, b + 1], [a, b + 1, a + 1]);
      }
      at += part.length;
      face++;
    }
    first += count;
    return Array.from({ length: count }, (_, k) => first - count + k);
  });
  for (const [a, b, c] of triangulate(points, loops)) {
    add(1, [2 * a, 2 * c, 2 * b]);
    add(2, [2 * a + 1, 2 * b + 1, 2 * c + 1]);
  }
  return {
    points: points.flatMap(([x, y]): V3[] => [
      [x, y, 0],
      [x, y, thickness],
    ]),
    triangles,
    triangleFaces,
  };
}

/** Lays it with its outline along `x` and `y` from `origin`, thick towards their cross product. */
export function placed(
  surface: ClosedSurface,
  origin: V3,
  xAxis: V3 = [1, 0, 0],
  yAxis: V3 = [0, 1, 0],
): ClosedSurface {
  const x = unit(xAxis);
  const off = sub(yAxis, scale(x, dot(yAxis, x)));
  if (!(norm(off) > 1e-9 * norm(yAxis)))
    throw new Error("x_axis and y_axis point the same way.");
  const y = unit(off);
  const z = cross(x, y);
  return {
    ...surface,
    points: surface.points.map(
      ([u, v, w]): V3 => [
        origin[0] + u * x[0] + v * y[0] + w * z[0],
        origin[1] + u * x[1] + v * y[1] + w * z[1],
        origin[2] + u * x[2] + v * y[2] + w * z[2],
      ],
    ),
  };
}

export const boxOf = (points: number[][]): { low: V3; high: V3 } => {
  const low: V3 = [Infinity, Infinity, Infinity];
  const high: V3 = [-Infinity, -Infinity, -Infinity];
  for (const point of points)
    for (const k of [0, 1, 2] as const) {
      low[k] = Math.min(low[k], point[k]!);
      high[k] = Math.max(high[k], point[k]!);
    }
  return { low, high };
};

export const diagonalOf = (points: number[][]): number => {
  const { low, high } = boxOf(points);
  return points.length ? distance(low, high) : 0;
};
