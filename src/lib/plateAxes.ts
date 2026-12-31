import type { DrawnPlates, PlatePoint } from "~/lib/drawnPlates";
import type { PlateElement, PlateResult } from "~/types";

/**
 * The axes that forces per width and face stresses of plates are read in.
 *
 * z is the element's own normal, by the right-hand rule round its nodes, and
 * its top face is the +z side. x is the element's `local_x_direction`, laid on
 * the plate. Without one the engine takes the element's first side, which in a
 * mesh runs another way in each element: an even slab then has mx 15478 in one
 * element and 7204 in the next. The forces are a tensor in the plane, so they
 * are turned here, without loss, to one x for the whole sheet.
 */
export type Vec = readonly [number, number, number];

export interface PlateAxes {
  x: Vec;
  y: Vec;
  z: Vec;
}

/** Cosine and sine of the angle about z from the engine's x to the shown x. */
export type Turn = readonly [number, number];

/** Plates that meet at less than this (cosine) are one sheet, as in the engine. */
const FOLD = Math.cos(0.4);
/** Directions within 5° are one. */
const SAME = Math.cos((5 * Math.PI) / 180);
/** A direction with less than this part of it in a plate tells nothing there. */
const SQUARE = 1e-3;
/**
 * A global axis within 30° of a normal is no x for a sheet. Wide on purpose: a
 * round tank comes near square to X on any mesh, and on a narrow limit a finer
 * mesh would change its x.
 */
const STEEP = 0.5;

const GLOBAL: readonly Vec[] = [
  [1, 0, 0],
  [0, 0, 1],
  [0, 1, 0],
];

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: Vec, b: Vec): Vec => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const minus = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const unit = (a: Vec): Vec | null => {
  const n = Math.hypot(...a);
  return n > 0 ? [a[0] / n, a[1] / n, a[2] / n] : null;
};
const laidOn = (a: Vec, z: Vec): Vec => {
  const d = dot(a, z);
  return [a[0] - d * z[0], a[1] - d * z[1], a[2] - d * z[2]];
};

const idsOf = (el: PlateElement): number[] => Array.from(el.node_ids ?? []);

function axesOn(z: Vec, along: Vec): PlateAxes | null {
  const x = unit(laidOn(along, z));
  return x && { x, y: cross(z, x), z };
}

function givenX(el: PlateElement, z: Vec): Vec | null {
  const given = el.local_x_direction as unknown as Vec | null | undefined;
  if (given?.length !== 3) return null;
  return Math.hypot(...laidOn(given, z)) > SQUARE * Math.hypot(...given)
    ? given
    : null;
}

/** The axes the engine reports an element in (`own_frame` in plate_panel.rs). */
export function engineAxes(
  el: PlateElement,
  nodeById: ReadonlyMap<number, PlatePoint>,
): PlateAxes | null {
  const at: Vec[] = [];
  for (const id of idsOf(el)) {
    const n = nodeById.get(id);
    if (!n) return null;
    at.push([n.X, n.Y, n.Z]);
  }
  const [a, b, c, d] = at;
  if (!a || !b || !c || at.length > 4) return null;
  const z = unit(
    d ? cross(minus(c, a), minus(d, b)) : cross(minus(b, a), minus(c, a)),
  );
  return z && axesOn(z, givenX(el, z) ?? minus(b, a));
}

/** Whether two x directions run the same way on a sheet; the sense is free. */
const sameWay = (a: PlateAxes, b: PlateAxes): boolean => {
  const x = unit(laidOn(a.x, b.z));
  return x != null && Math.abs(dot(x, b.x)) > SAME;
};

/** Whether the top face of one goes on into the top face of the other. */
export const facesAgree = (a: PlateAxes, b: PlateAxes): boolean =>
  dot(a.z, b.z) > FOLD;

/** Whether a component means the same in both, so that a mean of it does too. */
export const axesAgree = (a: PlateAxes, b: PlateAxes): boolean =>
  facesAgree(a, b) && sameWay(a, b);

export interface PlateFrames {
  /** Per element the axes its values are shown in. */
  axes: ReadonlyMap<number, PlateAxes>;
  /** Per element the turn from the engine's axes to those. */
  turns: ReadonlyMap<number, Turn>;
  /** The axes of all of them, where they are the same. */
  common: PlateAxes | null;
  /** Whether a sheet had another x in each element, so that it got one here. */
  turned: boolean;
  /** Two neighbours in one sheet whose normals, so whose top faces, are opposed. */
  opposed: readonly [number, number] | null;
  /** The parts of the plates over which the axes agree. */
  parts: readonly PlatePart[];
}

export interface PlatePart {
  /** The element nearest its middle. */
  element: number;
  /** From there to its farthest corner. */
  reach: number;
}

/** Sets of numbers that grow together. */
function joined(size: number) {
  const up = Array.from({ length: size }, (_, i) => i);
  const root = (i: number): number => {
    while (up[i] !== i) {
      up[i] = up[up[i]!]!;
      i = up[i]!;
    }
    return i;
  };
  return {
    root,
    join: (a: number, b: number) => {
      up[root(a)] = root(b);
    },
  };
}

function grouped(count: number, rootOf: (i: number) => number): number[][] {
  const groups = new Map<number, number[]>();
  for (let i = 0; i < count; i++) {
    const r = rootOf(i);
    const g = groups.get(r);
    if (g) g.push(i);
    else groups.set(r, [i]);
  }
  return Array.from(groups.values());
}

/** The global axis for a sheet's x: X, else Z, else Y; the first that suits all of it. */
function globalX(normals: readonly Vec[]): Vec {
  let best = GLOBAL[0]!;
  let most = -1;
  for (const axis of GLOBAL) {
    let least = Infinity;
    for (const z of normals)
      least = Math.min(least, Math.hypot(...laidOn(axis, z)));
    if (least > STEEP) return axis;
    if (least > most) [best, most] = [axis, least];
  }
  return best;
}

/** One x per sheet, and what the reader has to be told of it. */
export function plateFrames({
  elements,
  nodeById,
}: Pick<DrawnPlates, "elements" | "nodeById">): PlateFrames {
  const known: { el: PlateElement; own: PlateAxes; free: boolean }[] = [];
  for (const el of elements) {
    const own = engineAxes(el, nodeById);
    if (own) known.push({ el, own, free: givenX(el, own.z) == null });
  }

  const bySide = new Map<string, number[]>();
  known.forEach(({ el }, i) => {
    const ids = idsOf(el);
    ids.forEach((a, k) => {
      const b = ids[(k + 1) % ids.length]!;
      const key = a < b ? `${a}-${b}` : `${b}-${a}`;
      const there = bySide.get(key);
      if (there) there.push(i);
      else bySide.set(key, [i]);
    });
  });
  const pairs: [number, number][] = [];
  bySide.forEach((there) => {
    for (let k = 0; k < there.length; k++)
      for (let l = k + 1; l < there.length; l++)
        pairs.push([there[k]!, there[l]!]);
  });

  // The free elements by sheet: those of one surface, else those that go on
  // into each other. Where they agree already, the engine's x stays, which is
  // also the x that bars and required steel are given along.
  const surfaceOf = (i: number) => known[i]!.el.source_surface_id ?? null;
  const sheets = joined(known.length);
  const astrayAt: number[] = [];
  for (const [i, j] of pairs) {
    const [a, b] = [known[i]!, known[j]!];
    if (!a.free || !b.free || surfaceOf(i) !== surfaceOf(j)) continue;
    if (Math.abs(dot(a.own.z, b.own.z)) <= FOLD) continue;
    sheets.join(i, j);
    if (!sameWay(a.own, b.own)) astrayAt.push(i);
  }
  const astray = new Set(astrayAt.map(sheets.root));
  const shown = known.map(({ own }) => own);
  for (const sheet of grouped(known.length, sheets.root)) {
    if (!astray.has(sheets.root(sheet[0]!))) continue;
    const along = globalX(sheet.map((i) => known[i]!.own.z));
    for (const i of sheet)
      shown[i] = axesOn(known[i]!.own.z, along) ?? known[i]!.own;
  }

  const parts = joined(known.length);
  let opposed: [number, number] | null = null;
  for (const [i, j] of pairs) {
    if (axesAgree(shown[i]!, shown[j]!)) parts.join(i, j);
    if (!opposed && dot(shown[i]!.z, shown[j]!.z) < -FOLD)
      opposed = [known[i]!.el.id, known[j]!.el.id];
  }

  const first = shown[0];
  const alike = (a: Vec, b: Vec) => dot(a, b) > 1 - 1e-6;
  return {
    axes: new Map(known.map(({ el }, i) => [el.id, shown[i]!])),
    turns: new Map(
      known.map(({ el, own }, i) => [
        el.id,
        [dot(own.x, shown[i]!.x), dot(own.y, shown[i]!.x)],
      ]),
    ),
    common:
      first && shown.every((a) => alike(a.x, first.x) && alike(a.z, first.z))
        ? first
        : null,
    turned: astray.size > 0,
    opposed,
    parts: grouped(known.length, parts.root).map((part) =>
      partOf(
        part.map((i) => known[i]!.el),
        nodeById,
      ),
    ),
  };
}

export function centreOf(
  el: PlateElement,
  nodeById: ReadonlyMap<number, PlatePoint>,
): Vec {
  const ids = idsOf(el);
  const sum = [0, 0, 0];
  for (const id of ids) {
    const n = nodeById.get(id);
    if (!n) continue;
    sum[0]! += n.X / ids.length;
    sum[1]! += n.Y / ids.length;
    sum[2]! += n.Z / ids.length;
  }
  return sum as unknown as Vec;
}

function partOf(
  part: readonly PlateElement[],
  nodeById: ReadonlyMap<number, PlatePoint>,
): PlatePart {
  const at = part.map((el) => centreOf(el, nodeById));
  const mean = [0, 1, 2].map(
    (k) => at.reduce((s, p) => s + p[k]!, 0) / at.length,
  ) as unknown as Vec;
  let best = 0;
  let least = Infinity;
  at.forEach((p, i) => {
    const d = Math.hypot(...minus(p, mean));
    if (d < least) [best, least] = [i, d];
  });
  let reach = 0;
  for (const el of part)
    for (const id of idsOf(el)) {
      const { X, Y, Z } = nodeById.get(id)!;
      reach = Math.max(reach, Math.hypot(...minus([X, Y, Z], at[best]!)));
    }
  return { element: part[best]!.id, reach };
}

/** A direction in words: "+X", or its parts where it is along no global axis. */
export function directionName(v: Vec): string {
  const k = v.findIndex((c) => Math.abs(c) > 1 - 1e-4);
  if (k >= 0) return `${v[k]! > 0 ? "+" : "−"}${"XYZ"[k]}`;
  const parts = v.map((c) => String(Number(c.toFixed(2)) || 0));
  return `(${parts.join(", ").replace(/-/g, "−")})`;
}

interface InPlane {
  nx: number;
  ny: number;
  nxy: number;
  mx: number;
  my: number;
  mxy: number;
}

/** Forces per width in axes turned by `turn` about z. */
export function turnedForces<T extends InPlane>(r: T, [c, s]: Turn): T {
  if (Math.abs(s) < 1e-12) return r;
  const of = (xx: number, yy: number, xy: number): Vec => {
    const both = 2 * c * s * xy;
    return [
      c * c * xx + s * s * yy + both,
      s * s * xx + c * c * yy - both,
      (c * c - s * s) * xy - c * s * (xx - yy),
    ];
  };
  const [nx, ny, nxy] = of(r.nx, r.ny, r.nxy);
  const [mx, my, mxy] = of(r.mx, r.my, r.mxy);
  return { ...r, nx, ny, nxy, mx, my, mxy };
}

/** A plate's result in axes turned by `turn`, its shear forces and corners too. */
export function turnedPlateResult(pr: PlateResult, turn: Turn): PlateResult {
  const [c, s] = turn;
  // Half a turn leaves the plane components and points the shear the other way.
  if (Math.abs(s) < 1e-12 && c > 0) return pr;
  const { qx, qy } = pr.resultants;
  return {
    ...pr,
    resultants: {
      ...turnedForces(pr.resultants, turn),
      qx: c * qx + s * qy,
      qy: c * qy - s * qx,
    },
    ...(pr.nodal_resultants && {
      nodal_resultants: Object.fromEntries(
        Object.entries(pr.nodal_resultants).map(([id, r]) => [
          id,
          turnedForces(r, turn),
        ]),
      ),
    }),
  };
}
