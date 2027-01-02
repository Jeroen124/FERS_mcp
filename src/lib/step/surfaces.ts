// The surfaces of a STEP file: a point and a normal at (u, v), and the (u, v) of a
// point. u and v are those of the standard, up to the length of a step in v along
// a line.

import type { P2, V3 } from "~/lib/ifc/types";

import { direction } from "./assembly";
import {
  Broken,
  curveOf,
  length,
  numbers,
  pole,
  radiusOf,
  Unknown,
  worldDirection,
  worldPlacement,
  worldPoint,
  type Curve,
  type Reading,
} from "./curves";
import {
  ball,
  cone,
  plainFree,
  plainSwept,
  plainTurned,
  plane,
  ring,
  type Surface,
  type SurfacePole,
} from "./plain";
import { asEnum, asList, asNumber, asRef, part, type Entity } from "./part21";
import { knotsOf, SplineSurface, type Pole } from "./spline";
import {
  add,
  angle,
  cross,
  distance,
  dot,
  norm,
  scale,
  sub,
  unit,
} from "./vector";

/** Everything of the body lies in this ball: what bounds an endless line. */
export interface Extent {
  middle: V3;
  radius: number;
}

/** A curve with ends: an endless one ends where the body does. */
function bounded(c: Curve, extent: Extent): Curve & { range: P2 } {
  if (c.trims) return { ...c, range: c.trims, period: 0 };
  if (c.range) return { ...c, range: c.range };
  const middle = c.near(extent.middle);
  const reach = (way: 1 | -1) => {
    const inside = (t: number) =>
      distance(c.at(t), extent.middle) <
      2 * extent.radius + distance(c.at(middle), extent.middle);
    let far = extent.radius;
    while (!inside(middle + way * far) && far > 1e-12) far /= 2;
    while (inside(middle + way * far) && far < 1e12) far *= 2;
    return middle + way * far;
  };
  return { ...c, range: [reach(-1), reach(1)] };
}

const IN_PIECE = 12;

/** The parameter in the range of `c` where `miss` is least. */
function least(
  c: { breaks: number[]; range: P2; period?: number },
  miss: (t: number) => number,
  from?: number,
): number {
  const [low, high] = c.range;
  const inside = (t: number) =>
    c.period ? t : Math.min(Math.max(t, low), high);
  const starts = [low, ...c.breaks.filter((t) => t > low && t < high), high];
  let step = (high - low) / IN_PIECE;
  let best = inside(from ?? low);
  let found = miss(best);
  const look = () => {
    for (let i = 0; i + 1 < starts.length; i++) {
      const width = (starts[i + 1]! - starts[i]!) / IN_PIECE;
      for (let k = 0; k <= IN_PIECE; k++) {
        const t = starts[i]! + k * width;
        const m = miss(t);
        if (m < found) {
          found = m;
          best = t;
          step = width;
        }
      }
    }
  };
  if (from === undefined) look();
  else step = (high - low) / 200;
  // Down the parabola through three points, closer and closer.
  for (let i = 0; i < 80 && step > 1e-13 * (high - low); i++) {
    const a = miss(inside(best - step));
    const b = miss(inside(best + step));
    if (a < found || b < found) {
      best = inside(best + (a < b ? -step : step));
      found = Math.min(a, b);
      continue;
    }
    const bend = a + b - 2 * found;
    const t = bend > 0 ? inside(best + (step * (a - b)) / (2 * bend)) : best;
    const m = miss(t);
    if (m < found) {
      best = t;
      found = m;
    }
    step /= 4;
  }
  return best;
}

const slopeOf = (at: (t: number) => V3, t: number, h: number): V3 =>
  scale(sub(at(t + h), at(t - h)), 0.5 / h);

/** Places in every piece of a line, none of them at an end of one. */
function placesOf(c: Curve & { range: P2 }): { at: V3; slope: V3 }[] {
  const [low, high] = c.range;
  const h = 1e-5 * (high - low);
  const starts = [low, ...c.breaks.filter((t) => t > low && t < high), high];
  const each = Math.max(3, Math.ceil(17 / (starts.length - 1)));
  return starts.slice(1).flatMap((to, i) => {
    const from = starts[i]!;
    return Array.from({ length: each }, (_, k) => {
      const t = from + ((to - from) * (k + 0.5)) / each;
      return { at: c.at(t), slope: slopeOf(c.at, t, h) };
    });
  });
}

const MOST_PLACES = 20_000;

/**
 * More places between those of a line on a surface, until `normal` turns by no more than
 * `turn` from one to the next.
 */
export function divided(
  places: number[],
  normal: (t: number) => V3,
  turn: number,
): number[] {
  let at = places;
  for (let round = 0; round < 4; round++) {
    const next = [at[0]!];
    for (let i = 0; i + 1 < at.length; i++) {
      const [a, b] = [at[i]!, at[i + 1]!];
      const [p, q, s] = [0.25, 0.5, 0.75].map((f) => normal(a + f * (b - a)));
      const bend = 2 * (angle(p!, q!) + angle(q!, s!));
      const isFar = bend > 1.02 * turn && next.length < MOST_PLACES;
      const n = isFar ? Math.min(Math.ceil(bend / turn), 64) : 1;
      for (let k = 1; k <= n; k++) next.push(a + ((b - a) * k) / n);
    }
    const done = next.length === at.length;
    at = next;
    if (done) break;
  }
  return at;
}

/** `plain`, with the side of it that the file means: its own normal at `p`. */
const sided = (plain: Surface, p: V3, normal: V3): Surface => ({
  ...plain,
  reversed: dot(plain.normal(...plain.near(p)), normal) < 0,
});

function swept(c: Curve & { range: P2 }, along: V3): Surface {
  const places = placesOf(c);
  const plain = plainSwept(along, places);
  if (plain) return sided(plain, places[0]!.at, cross(places[0]!.slope, along));
  const h = 1e-6 * (c.range[1] - c.range[0]);
  return {
    kind: "swept",
    at: (u, v) => add(c.at(u), scale(along, v)),
    normal: (u) => unit(cross(slopeOf(c.at, u, h), along)),
    near: (p, from) => {
      const miss = (t: number) => {
        const d = sub(p, c.at(t));
        const v = dot(d, along);
        return dot(d, d) - v * v;
      };
      let u = least(c, miss, from?.[0]);
      const far = 1e-6 * norm(sub(c.at(c.range[0]), p)) + 1e-9;
      if (from && miss(u) > far * far) u = least(c, miss);
      return [u, dot(sub(p, c.at(u)), along)];
    },
    period: [c.period, 0],
    poles: [],
  };
}

function turned(
  c: Curve & { range: P2 },
  axis: { at: V3; along: V3 },
): Surface {
  const { along } = axis;
  const places = placesOf(c);
  const plain = plainTurned(axis, places);
  if (plain) {
    // A circle through the axis draws a ball twice: the first time counts.
    const { at, slope } = places[0]!;
    const round = cross(along, sub(at, axis.at));
    return sided(plain, at, cross(round, slope));
  }
  const turn = (p: V3, u: number): V3 => {
    const d = sub(p, axis.at);
    const up = scale(along, dot(d, along));
    const out = sub(d, up);
    const side = cross(along, out);
    return add(
      axis.at,
      add(up, add(scale(out, Math.cos(u)), scale(side, Math.sin(u)))),
    );
  };
  /** Distance to the axis, and height along it. */
  const seen = (p: V3): P2 => {
    const d = sub(p, axis.at);
    const z = dot(d, along);
    return [norm(sub(d, scale(along, z))), z];
  };
  const h = 1e-6 * (c.range[1] - c.range[0]);
  const slope = (v: number) => slopeOf(c.at, v, h);
  const size = Math.max(
    ...[0, 1, 2, 3, 4].map(
      (k) => seen(c.at(c.range[0] + ((c.range[1] - c.range[0]) * k) / 5.3))[0],
    ),
    1e-12,
  );
  const poles: SurfacePole[] = [];
  const steps = 64;
  for (let k = 0; k < steps; k++) {
    const width = (c.range[1] - c.range[0]) / steps;
    const piece: P2 = [c.range[0] + k * width, c.range[0] + (k + 1) * width];
    const v = least({ breaks: [], range: piece }, (t) => {
      const [r] = seen(c.at(t));
      return r * r;
    });
    const at = c.at(v);
    if (
      seen(at)[0] < 1e-6 * size &&
      v > piece[0] - 1e-6 * width &&
      v < piece[1] + 1e-6 * width &&
      !poles.some((q) => distance(q.at, at) < 1e-6 * size)
    )
      poles.push({ at, v });
  }
  const [first, second] = poles.map((q) => q.v!).sort((a, b) => a - b);
  if (c.period && second !== undefined) {
    // A closed line through the axis draws everything twice.
    const low = c.range[0];
    const range: P2 =
      first! - low < 1e-6 * c.period
        ? [first!, second]
        : [second - c.period, first!];
    return turned({ ...c, range, period: 0 }, axis);
  }
  return {
    kind: "turned",
    at: (u, v) => turn(c.at(v), u),
    normal: (u, v) => {
      const p = turn(c.at(v), u);
      const round = cross(along, sub(p, axis.at));
      const up = sub(turn(add(c.at(v), slope(v)), u), p);
      return unit(cross(round, up));
    },
    near: (p, from) => {
      const [r, z] = seen(p);
      const miss = (t: number) => {
        const [a, b] = seen(c.at(t));
        return (a - r) ** 2 + (b - z) ** 2;
      };
      let v = least(c, miss, from?.[1]);
      const far = 1e-6 * (r + size);
      if (from && miss(v) > far * far) v = least(c, miss);
      const out = (q: V3) => {
        const d = sub(q, axis.at);
        return sub(d, scale(along, dot(d, along)));
      };
      const [a, b] = [out(c.at(v)), out(p)];
      return [Math.atan2(dot(cross(a, b), along), dot(a, b)), v];
    },
    period: [2 * Math.PI, c.period],
    poles,
    axis,
  };
}

/** Most places on a free-form surface where the search for a point begins. */
const PLACES = 4000;

function free(s: SplineSurface): Surface {
  const rows = s.poles;
  const plain = (p: Pole): V3 => [p[0] / p[3], p[1] / p[3], p[2] / p[3]];
  const all = rows.flat().map(plain);
  const low = [0, 1, 2].map((k) => Math.min(...all.map((p) => p[k]!)));
  const high = [0, 1, 2].map((k) => Math.max(...all.map((p) => p[k]!)));
  const size = Math.hypot(...high.map((x, k) => x - low[k]!));
  // Its four borders, as points: only with clamped knots do they have the outer poles.
  const along = (k: 0 | 1, [from, to]: P2) => {
    const own = [...new Set(s.knots[k])].filter((t) => t >= from && t <= to);
    const places = own.flatMap((t, i) =>
      i ? [0.25, 0.5, 0.75, 1].map((f) => own[i - 1]! * (1 - f) + t * f) : [t],
    );
    const every = Math.ceil(places.length / 64);
    return places.filter((_, i) => i % every === 0);
  };
  const [overU, overV] = [along(0, s.u), along(1, s.v)];
  const [lowU, highU] = s.u.map((u) => overV.map((v) => s.at(u, v)));
  const [lowV, highV] = s.v.map((v) => overU.map((u) => s.at(u, v)));
  const one = (side: V3[]) =>
    side.every((p) => distance(p, side[0]!) < 1e-6 * size);
  const alike = (a: V3[], b: V3[]) =>
    a.every((p, i) => distance(p, b[i]!) < 1e-6 * size);
  const closed: [boolean, boolean] = [
    alike(lowU!, highU!),
    alike(lowV!, highV!),
  ];
  const width: P2 = [s.u[1] - s.u[0], s.v[1] - s.v[0]];
  const inside = (t: number, k: 0 | 1) => {
    const [from, to] = k === 0 ? s.u : s.v;
    if (!closed[k]) return Math.min(Math.max(t, from), to);
    return from + ((((t - from) % width[k]) + width[k]) % width[k]);
  };
  const poles: SurfacePole[] = [];
  if (one(lowU!)) poles.push({ at: lowU![0]!, u: s.u[0] });
  if (one(highU!)) poles.push({ at: highU![0]!, u: s.u[1] });
  if (one(lowV!)) poles.push({ at: lowV![0]!, v: s.v[0] });
  if (one(highV!)) poles.push({ at: highV![0]!, v: s.v[1] });

  const at = (u: number, v: number) => s.at(inside(u, 0), inside(v, 1));
  let places: { uv: P2; p: V3 }[] | null = null;
  const start = (p: V3): P2[] => {
    if (!places) {
      const spread = (knots: number[], [from, to]: P2, each: number) => {
        const own = [...new Set(knots)].filter((k) => k >= from && k <= to);
        const out: number[] = [];
        for (let i = 0; i + 1 < own.length; i++)
          for (let k = 0; k < each; k++)
            out.push(own[i]! + ((own[i + 1]! - own[i]!) * (k + 0.5)) / each);
        return out;
      };
      let each = 4;
      let us = spread(s.knots[0], s.u, each);
      let vs = spread(s.knots[1], s.v, each);
      while (us.length * vs.length > PLACES && each > 1) {
        each--;
        us = spread(s.knots[0], s.u, each);
        vs = spread(s.knots[1], s.v, each);
      }
      places = us.flatMap((u) =>
        vs.map((v) => ({ uv: [u, v] as P2, p: s.at(u, v) })),
      );
    }
    const near: { uv: P2; far: number }[] = [];
    for (const place of places) {
      const far = distance(place.p, p);
      if (near.length < 4 || far < near[near.length - 1]!.far) {
        near.push({ uv: place.uv, far });
        near.sort((a, b) => a.far - b.far);
        if (near.length > 4) near.pop();
      }
    }
    return near.map((n) => n.uv);
  };
  /** Down to the nearest point from (u, v), and how far that is. */
  const down = (p: V3, [u0, v0]: P2): { uv: P2; far: number } => {
    let u = inside(u0, 0);
    let v = inside(v0, 1);
    let far = distance(s.at(u, v), p);
    for (let i = 0; i < 40; i++) {
      const [x, du, dv] = s.withSlopes(u, v);
      const d = sub(p, x);
      const [a, b, c] = [dot(du, du), dot(du, dv), dot(dv, dv)];
      const [e, f] = [dot(du, d), dot(dv, d)];
      const keep = 1e-12 * (a + c);
      const det = (a + keep) * (c + keep) - b * b;
      let su = ((c + keep) * e - b * f) / det;
      let sv = ((a + keep) * f - b * e) / det;
      if (!Number.isFinite(su) || !Number.isFinite(sv)) break;
      let [nu, nv] = [inside(u + su, 0), inside(v + sv, 1)];
      let there = distance(s.at(nu, nv), p);
      for (let half = 0; there > far && half < 12; half++) {
        su /= 2;
        sv /= 2;
        [nu, nv] = [inside(u + su, 0), inside(v + sv, 1)];
        there = distance(s.at(nu, nv), p);
      }
      if (there > far) break;
      const still =
        Math.abs(su) < 1e-13 * width[0] && Math.abs(sv) < 1e-13 * width[1];
      [u, v, far] = [nu, nv, there];
      if (still) break;
    }
    return { uv: [u, v], far };
  };
  return {
    kind: "free",
    at,
    normal: (u, v) => {
      const [a, b] = [inside(u, 0), inside(v, 1)];
      let [, du, dv] = s.withSlopes(a, b);
      let n = cross(du, dv);
      if (norm(n) < 1e-9 * norm(du) * norm(dv) || norm(n) === 0) {
        // At a pole: a little into the surface.
        const into = (t: number, [from, to]: P2) =>
          t + 1e-4 * ((from + to) / 2 - t);
        [, du, dv] = s.withSlopes(into(a, s.u), into(b, s.v));
        n = cross(du, dv);
      }
      return unit(n);
    },
    near: (p, from) => {
      const good = 1e-7 * size;
      let best = from ? down(p, from) : null;
      if (!best || best.far > good)
        for (const place of start(p)) {
          const found = down(p, place);
          if (!best || found.far < best.far) best = found;
          if (best.far < good) break;
        }
      return best!.uv;
    },
    period: [closed[0] ? width[0] : 0, closed[1] ? width[1] : 0],
    poles,
  };
}

/** A free-form surface that is a plain one all over, as such. */
function plainOf(s: SplineSurface): Surface | null {
  const places = (each: number, knots: number[], [from, to]: P2) => {
    const own = [...new Set(knots)].filter((k) => k >= from && k <= to);
    return own
      .slice(1)
      .flatMap((k, i) =>
        Array.from(
          { length: each },
          (_, j) => own[i]! + ((k - own[i]!) * (j + 0.5)) / each,
        ),
      );
  };
  const some = (all: number[], most: number) => {
    const every = Math.max(1, all.length / most);
    return Array.from(
      { length: Math.min(all.length, most) },
      (_, i) => all[Math.floor((i + 0.5) * every)]!,
    );
  };
  const [us, vs] = [places(4, s.knots[0], s.u), places(4, s.knots[1], s.v)];
  const look = (most: number) =>
    some(us, most).flatMap((u) =>
      some(vs, most).flatMap((v) => {
        const [p, du, dv] = s.withSlopes(u, v);
        const n = cross(du, dv);
        return norm(n) > 1e-9 * norm(du) * norm(dv) ? [{ p, n: unit(n) }] : [];
      }),
    );
  const few = look(6);
  if (few.length < 9) return null;
  const plain = plainFree(few);
  if (!plain) return null;
  const size = Math.max(...few.map(({ p }) => distance(p, few[0]!.p)));
  const { p, n } = few[Math.floor(few.length / 2)]!;
  return look(24).every(
    (at) => distance(plain.at(...plain.near(at.p)), at.p) < 2e-7 * size,
  )
    ? sided(plain, p, n)
    : null;
}

/** The same surface with u and v changed places. */
export function exchanged(s: Surface): Surface {
  return {
    ...s,
    at: (u, v) => s.at(v, u),
    normal: (u, v) => scale(s.normal(v, u), -1),
    near: (p, from) => {
      const [u, v] = s.near(p, from && [from[1], from[0]]);
      return [v, u];
    },
    period: [s.period[1], s.period[0]],
    poles: s.poles.map(({ at, u, v }) => ({ at, u: v, v: u })),
  };
}

function splineOf(r: Reading, e: Entity): SplineSurface | null {
  const type = e.parts
    .map((p) => p.type)
    .find((t) => /^(B_SPLINE|BEZIER|UNIFORM|QUASI_UNIFORM)_SURFACE/.test(t));
  if (!type) return null;
  const whole = e.parts.length === 1 ? e.args.slice(1) : null;
  const base = whole ?? part(e, "B_SPLINE_SURFACE")?.args ?? [];
  const degrees: P2 = [asNumber(base[0]) ?? 0, asNumber(base[1]) ?? 0];
  const weights = asList(part(e, "RATIONAL_B_SPLINE_SURFACE")?.args[0]);
  const poles = asList(base[2]).map((row, i) => {
    const w = numbers(weights[i]);
    return asList(row).map((ref, j) => pole(r, asRef(ref), w[j] ?? 1));
  });
  const [m, n] = [poles.length, poles[0]?.length ?? 0];
  const own = whole?.slice(7) ?? part(e, "B_SPLINE_SURFACE_WITH_KNOTS")?.args;
  const implied =
    e.parts.map((p) => p.type).find((t) => /^(BEZIER|QUASI)/.test(t)) ?? type;
  const [u, v] = ([0, 1] as const).map((k) =>
    knotsOf(
      implied,
      [m, n][k]!,
      degrees[k],
      own?.length
        ? { knots: numbers(own[2 + k]), mults: numbers(own[k]) }
        : undefined,
    ),
  );
  if (!u || !v || poles.some((row) => row.length !== n))
    throw new Broken("B_SPLINE_SURFACE");
  return new SplineSurface(degrees, poles, [u, v]);
}

export function surfaceOf(
  r: Reading,
  ref: number | null,
  extent: Extent,
  depth = 0,
): Surface {
  const e = r.ents.get(ref ?? -1);
  if (!e || depth > 6) throw new Broken("a surface");
  const { args } = e;
  switch (e.type) {
    case "PLANE":
      return plane(worldPlacement(r, asRef(args[1])));
    case "CYLINDRICAL_SURFACE":
      return cone(worldPlacement(r, asRef(args[1])), radiusOf(r, args[2]), 0);
    case "CONICAL_SURFACE":
      return cone(
        worldPlacement(r, asRef(args[1])),
        length(r, args[2]),
        Math.tan((asNumber(args[3]) ?? 0) * r.angle),
      );
    case "SPHERICAL_SURFACE":
      return ball(worldPlacement(r, asRef(args[1])), radiusOf(r, args[2]));
    case "DEGENERATE_TOROIDAL_SURFACE":
    case "TOROIDAL_SURFACE":
      if (e.type !== "TOROIDAL_SURFACE" && asEnum(args[4]) === "F")
        throw new Unknown(e.type);
      return ring(
        worldPlacement(r, asRef(args[1])),
        radiusOf(r, args[2]),
        radiusOf(r, args[3]),
      );
    case "SURFACE_OF_LINEAR_EXTRUSION": {
      const along = r.ents.get(asRef(args[2]) ?? -1);
      return swept(
        bounded(curveOf(r, asRef(args[1])), extent),
        worldDirection(r, asRef(along?.args[1])),
      );
    }
    case "SURFACE_OF_REVOLUTION": {
      const axis = r.ents.get(asRef(args[2]) ?? -1);
      const z = asRef(axis?.args[2]);
      return turned(bounded(curveOf(r, asRef(args[1])), extent), {
        at: worldPoint(r, asRef(axis?.args[1])),
        along: direction(r.ents, z) ? worldDirection(r, z) : r.frame.z,
      });
    }
    case "RECTANGULAR_TRIMMED_SURFACE":
      return surfaceOf(r, asRef(args[1]), extent, depth + 1);
    case "OFFSET_SURFACE": {
      const under = surfaceOf(r, asRef(args[1]), extent, depth + 1);
      const off = length(r, args[2]) * (under.reversed ? -1 : 1);
      const at = (u: number, v: number) =>
        add(under.at(u, v), scale(under.normal(u, v), off));
      return {
        kind: under.kind === "flat" ? "flat" : "free",
        at,
        normal: under.normal,
        near: under.near,
        period: under.period,
        poles: under.poles.map(({ at: _, u, v }) => ({
          at: at(u ?? 0, v ?? 0),
          u,
          v,
        })),
        reversed: under.reversed,
      };
    }
  }
  const spline = splineOf(r, e);
  if (spline) return plainOf(spline) ?? free(spline);
  throw new Unknown(e.type);
}
