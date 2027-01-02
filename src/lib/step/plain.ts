// The plain surfaces: plane, cylinder, cone, ball and ring. And what a turned, a swept or
// a free-form surface is where it is one of those: CAD programs write them in every way.

import type { P2, V3 } from "~/lib/ifc/types";

import type { Frame } from "./assembly";
import { inFrame } from "./curves";
import {
  across,
  add,
  cross,
  distance,
  dot,
  norm,
  scale,
  sub,
  unit,
} from "./vector";

export type SurfaceKind =
  | "flat"
  | "cylinder"
  | "cone"
  | "ball"
  | "ring"
  /** Any other line turned about an axis, and one moved along a direction. */
  | "turned"
  | "swept"
  | "free";

/** A point of the surface where one of its parameters says nothing. */
export interface SurfacePole {
  at: V3;
  u?: number;
  v?: number;
}

export interface Surface {
  kind: SurfaceKind;
  at: (u: number, v: number) => V3;
  /** The unit normal, to the side from which u to v runs counterclockwise. */
  normal: (u: number, v: number) => V3;
  /** `from` is the (u, v) of a point that is not far from `p`. */
  near: (p: V3, from?: P2) => P2;
  /** What u and v grow by once around; 0 where they do not come back. */
  period: P2;
  poles: SurfacePole[];
  axis?: { at: V3; along: V3 };
  /** Of a cylinder, a ball and the tube of a ring; of a ring and a cone the other one. */
  radius?: number;
  outer?: number;
  /** The normal that the file means is the other one. */
  reversed?: boolean;
}

const around = (f: Frame, u: number): V3 =>
  add(scale(f.x, Math.cos(u)), scale(f.y, Math.sin(u)));

const upright = (o: V3, z: V3): Frame => {
  const x = across(z);
  return { o, x, y: cross(z, x), z };
};

export function plane(f: Frame): Surface {
  return {
    kind: "flat",
    at: (u, v) => add(f.o, add(scale(f.x, u), scale(f.y, v))),
    normal: () => f.z,
    near: (p) => {
      const [x, y] = inFrame(f, p);
      return [x, y];
    },
    period: [0, 0],
    poles: [],
  };
}

/** The plane of an outline that the file has none for, facing where it runs counterclockwise. */
export function flatOn(outline: V3[]): Surface {
  const n = unit(
    outline.reduce<V3>(
      (sum, a, i) => add(sum, cross(a, outline[(i + 1) % outline.length]!)),
      [0, 0, 0],
    ),
  );
  return plane(upright(outline[0] ?? [0, 0, 0], n));
}

export function cone(f: Frame, radius: number, slope: number): Surface {
  const axis = { at: f.o, along: f.z };
  const apex = slope === 0 ? null : -radius / slope;
  const long = Math.hypot(1, slope);
  // Past the apex the same lines go on, on the other side of the axis.
  const wayAt = (v: number) => (radius + v * slope < 0 ? -1 : 1);
  return {
    kind: slope === 0 ? "cylinder" : "cone",
    at: (u, v) =>
      add(f.o, add(scale(around(f, u), radius + v * slope), scale(f.z, v))),
    normal: (u, v) =>
      scale(add(around(f, u), scale(f.z, -slope)), wayAt(v) / long),
    near: (p) => {
      const [x, y, z] = inFrame(f, p);
      const way = wayAt(z);
      const out = way * Math.hypot(x, y) - radius;
      return [Math.atan2(way * y, way * x), (out * slope + z) / (long * long)];
    },
    period: [2 * Math.PI, 0],
    poles: apex === null ? [] : [{ at: add(f.o, scale(f.z, apex)), v: apex }],
    axis,
    radius,
  };
}

export function ball(f: Frame, radius: number): Surface {
  return {
    kind: "ball",
    at: (u, v) =>
      add(
        f.o,
        add(
          scale(around(f, u), radius * Math.cos(v)),
          scale(f.z, radius * Math.sin(v)),
        ),
      ),
    normal: (u, v) =>
      add(scale(around(f, u), Math.cos(v)), scale(f.z, Math.sin(v))),
    near: (p) => {
      const [x, y, z] = inFrame(f, p);
      return [Math.atan2(y, x), Math.atan2(z, Math.hypot(x, y))];
    },
    period: [2 * Math.PI, 0],
    poles: [-1, 1].map((s) => ({
      at: add(f.o, scale(f.z, s * radius)),
      v: (s * Math.PI) / 2,
    })),
    axis: { at: f.o, along: f.z },
    radius,
  };
}

export function ring(f: Frame, outer: number, radius: number): Surface {
  // A tube wider than its ring runs through the axis: what is outside of that.
  const reach = radius > outer ? Math.acos(-outer / radius) : null;
  return {
    kind: "ring",
    at: (u, v) =>
      add(
        f.o,
        add(
          scale(around(f, u), outer + radius * Math.cos(v)),
          scale(f.z, radius * Math.sin(v)),
        ),
      ),
    normal: (u, v) =>
      add(scale(around(f, u), Math.cos(v)), scale(f.z, Math.sin(v))),
    near: (p) => {
      const [x, y, z] = inFrame(f, p);
      return [Math.atan2(y, x), Math.atan2(z, Math.hypot(x, y) - outer)];
    },
    period: [2 * Math.PI, reach === null ? 2 * Math.PI : 0],
    poles:
      reach === null
        ? []
        : [-1, 1].map((s) => ({
            at: add(f.o, scale(f.z, s * radius * Math.sin(reach))),
            v: s * reach,
          })),
    axis: { at: f.o, along: f.z },
    radius,
    outer,
  };
}

/** A place of a line in a plane or of a surface, and its unit normal there. */
type Place = [at: number[], normal: number[]];

/** The point that all the normals run through at one distance, and how far they miss it. */
function middleOf(places: Place[]): {
  at: number[];
  radius: number;
  off: number;
} {
  const mean = (k: 0 | 1) =>
    places[0]![k].map(
      (_, i) => places.reduce((sum, s) => sum + s[k][i]!, 0) / places.length,
    );
  const [p, n] = [mean(0), mean(1)];
  let [pn, nn] = [0, 0];
  for (const [q, m] of places)
    q.forEach((x, i) => {
      const d = m[i]! - n[i]!;
      pn += (x - p[i]!) * d;
      nn += d * d;
    });
  const r = -pn / nn;
  const at = p.map((x, i) => x + r * n[i]!);
  const off = Math.max(
    ...places.map(([q, m]) =>
      Math.hypot(...q.map((x, i) => x + r * m[i]! - at[i]!)),
    ),
  );
  return { at, radius: Math.abs(r), off: nn > 0 ? off : Infinity };
}

/** The direction that all `rows` are square to, as near as there is one. */
function squareTo(rows: number[][]): number[] {
  const n = rows[0]!.length;
  const every = Array.from({ length: n }, (_, i) => i);
  const a = every.map((i) =>
    every.map((j) => rows.reduce((sum, row) => sum + row[i]! * row[j]!, 0)),
  );
  const turns = every.map((i) => every.map((j) => Number(i === j)));
  // Jacobi: turns two axes at a time until only the diagonal is left.
  for (let round = 0; round < 30; round++) {
    let rest = 0;
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const apq = a[p]![q]!;
        rest += apq * apq;
        if (apq === 0) continue;
        const half = (a[q]![q]! - a[p]![p]!) / (2 * apq);
        const t = (half < 0 ? -1 : 1) / (Math.abs(half) + Math.hypot(half, 1));
        const c = 1 / Math.hypot(t, 1);
        const s = t * c;
        for (const k of every) {
          const [x, y] = [a[k]![p]!, a[k]![q]!];
          a[k]![p] = c * x - s * y;
          a[k]![q] = s * x + c * y;
        }
        for (const k of every) {
          const [x, y] = [a[p]![k]!, a[q]![k]!];
          a[p]![k] = c * x - s * y;
          a[q]![k] = s * x + c * y;
        }
        for (const row of turns) {
          const [x, y] = [row[p]!, row[q]!];
          row[p] = c * x - s * y;
          row[q] = s * x + c * y;
        }
      }
    if (rest < 1e-300) break;
  }
  const least = every.reduce((i, j) => (a[j]![j]! < a[i]![i]! ? j : i));
  return turns.map((row) => row[least]!);
}

/** Smaller than this against the size of the surface is nothing. */
const EXACT = 1e-7;

/** The plane, cone, ball or ring that a line draws which turns about an axis. */
export function plainTurned(
  axis: { at: V3; along: V3 },
  line: { at: V3; slope: V3 }[],
): Surface | null {
  const { along } = axis;
  const seen = line.map(({ at }) => {
    const d = sub(at, axis.at);
    const z = dot(d, along);
    return { z, out: sub(d, scale(along, z)) };
  });
  const far = seen.reduce((a, b) => (norm(b.out) > norm(a.out) ? b : a));
  const x = unit(far.out);
  const size = Math.max(...line.map(({ at }) => distance(at, line[0]!.at)));
  const exact = EXACT * size;
  const flat = cross(along, x);
  if (!(size > 0) || !(norm(far.out) > exact)) return null;
  // Only a line in one plane with the axis draws any of these.
  if (seen.some(({ out }) => Math.abs(dot(out, flat)) > exact)) return null;
  const places = line.map(({ slope }, i): Place => {
    const n = unit(cross(slope, flat));
    return [
      [dot(seen[i]!.out, x), seen[i]!.z],
      [dot(n, x), dot(n, along)],
    ];
  });
  const [r0, z0] = [dot(far.out, x), far.z];
  const [nr, nz] = places[seen.indexOf(far)]![1] as P2;
  const straight = places.every(
    ([p]) => Math.abs((p[0]! - r0) * nr + (p[1]! - z0) * nz) < exact,
  );
  const middle = add(axis.at, scale(along, z0));
  if (straight) {
    if (Math.abs(nr) < EXACT) return plane(upright(middle, along));
    const slope = Math.abs(nz) < EXACT ? 0 : -nz / nr;
    return cone(upright(middle, along), r0, slope);
  }
  const { at, radius, off } = middleOf(places);
  if (off > exact) return null;
  const f = upright(add(axis.at, scale(along, at[1]!)), along);
  if (Math.abs(at[0]!) < 10 * exact) return ball(f, radius);
  // Of a tube through the axis only what is outside of it is a surface of its own.
  if (radius > at[0]! && places.some(([p]) => p[0]! < -exact)) return null;
  return at[0]! > 0 ? ring(f, at[0]!, radius) : null;
}

/** The plane or cylinder that a line draws which moves along a direction. */
export function plainSwept(
  along: V3,
  line: { at: V3; slope: V3 }[],
): Surface | null {
  const x = across(along);
  const y = cross(along, x);
  const places = line.map(({ at, slope }): Place => {
    const n = unit(cross(slope, along));
    return [
      [dot(at, x), dot(at, y)],
      [dot(n, x), dot(n, y)],
    ];
  });
  const [p0, n0] = places[0]!;
  const off = places.map(
    ([p]) => (p[0]! - p0[0]!) * n0[0]! + (p[1]! - p0[1]!) * n0[1]!,
  );
  const size = Math.max(
    ...places.map(([p]) => Math.hypot(p[0]! - p0[0]!, p[1]! - p0[1]!)),
  );
  const in3 = ([a, b]: number[]): V3 => add(scale(x, a!), scale(y, b!));
  if (!(size > 0)) return null;
  if (off.every((d) => Math.abs(d) < EXACT * size))
    return plane(upright(line[0]!.at, in3(n0)));
  const { at, radius, off: miss } = middleOf(places);
  if (miss > EXACT * size) return null;
  return cone(upright(in3(at), along), radius, 0);
}

/** The plain surface that all these places are on. */
export function plainFree(given: { p: V3; n: V3 }[]): Surface | null {
  const p0 = given[0]!.p;
  const size = Math.max(...given.map(({ p }) => distance(p, p0)));
  const exact = EXACT * size;
  if (!(size > 0)) return null;
  const { n: n0 } = given[0]!;
  if (given.every(({ p }) => Math.abs(dot(sub(p, p0), n0)) < exact))
    return plane(upright(p0, n0));

  const round = middleOf(given.map(({ p, n }) => [p, n]));
  if (round.off < exact)
    return ball(upright(round.at as unknown as V3, [0, 0, 1]), round.radius);

  /** Distance to an axis and height along it, and the normal in those. */
  const about = (o: V3, along: V3): Place[] | null => {
    const out = given.map(({ p, n }): Place => {
      const d = sub(p, o);
      const z = dot(d, along);
      const r = sub(d, scale(along, z));
      const x = unit(r);
      return [
        [norm(r), z, dot(n, cross(along, x))],
        [dot(n, x), dot(n, along)],
      ];
    });
    // A normal beside the axis is of a surface that does not turn about it.
    return out.every(([p]) => Math.abs(p[2]!) < 1e-6)
      ? out.map(([p, n]) => [p.slice(0, 2), n])
      : null;
  };

  const mean = scale(
    given.reduce<V3>((sum, { n }) => add(sum, n), [0, 0, 0]),
    1 / given.length,
  );
  const lean = unit(
    squareTo(given.map(({ n }) => sub(n, mean))) as unknown as V3,
  );
  if (given.every(({ n }) => Math.abs(dot(sub(n, mean), lean)) < EXACT)) {
    // Every normal at one angle to an axis: a cylinder or a cone.
    if (Math.abs(dot(mean, lean)) < EXACT) {
      const x = across(lean);
      const y = cross(lean, x);
      const { at, radius, off } = middleOf(
        given.map(({ p, n }) => [
          [dot(p, x), dot(p, y)],
          [dot(n, x), dot(n, y)],
        ]),
      );
      if (off > exact) return null;
      const o = add(scale(x, at[0]!), scale(y, at[1]!));
      return cone(upright(o, lean), radius, 0);
    }
    // The apex is in every plane that touches it.
    const h = squareTo(
      given.map(({ p, n }) => [...n, -dot(n, sub(p, p0)) / size]),
    );
    if (Math.abs(h[3]!) < 1e-9) return null;
    const apex = add(p0, scale([h[0]!, h[1]!, h[2]!], size / h[3]!));
    const from = given.map(({ p }) => sub(p, apex));
    const far = from.reduce((a, b) => (norm(b) > norm(a) ? b : a));
    const along = dot(far, lean) < 0 ? scale(lean, -1) : lean;
    const high = dot(far, along);
    const wide = norm(sub(far, scale(along, high)));
    const slope = wide / high;
    const long = Math.hypot(1, slope);
    const off = from.map((d) => {
      const z = dot(d, along);
      return Math.abs(norm(sub(d, scale(along, z))) - slope * z) / long;
    });
    if (off.some((d) => !(d < exact))) return null;
    return cone(upright(add(apex, scale(along, high)), along), wide, slope);
  }

  // All normals of a ring cross its axis: m = o × along, and n·m + (p × n)·along = 0.
  const h = squareTo(
    given.map(({ p, n }) => [...cross(scale(sub(p, p0), 1 / size), n), ...n]),
  );
  const [d, m] = [h.slice(0, 3), h.slice(3)] as unknown as [V3, V3];
  if (!(norm(d) > 1e-6)) return null;
  const along = unit(d);
  const o = add(p0, scale(cross(d, m), size / dot(d, d)));
  const places = about(o, along);
  if (!places) return null;
  const { at, radius, off } = middleOf(places);
  if (off > exact || at[0]! < exact) return null;
  return ring(upright(add(o, scale(along, at[1]!)), along), at[0]!, radius);
}
