// The curves of a STEP file, as something that has a point at a parameter and
// the parameter of a point.

import type { V3 } from "~/lib/ifc/types";

import {
  applyDir,
  applyPoint,
  direction,
  placement,
  point,
  type Entities,
  type Frame,
} from "./assembly";
import {
  asBool,
  asList,
  asNumber,
  asRef,
  part,
  type Entity,
  type Param,
} from "./part21";
import { knotsOf, SplineCurve, type Pole } from "./spline";
import { add, cross, distance, dot, scale, sub, unit } from "./vector";

export interface Curve {
  at: (t: number) => V3;
  /** The parameter of the point of the curve that is nearest to `p`. */
  near: (p: V3) => number;
  /** What the parameter grows by once around; 0 on a curve that does not close. */
  period: number;
  /** Parameters where a new piece begins: the bend can jump there. */
  breaks: number[];
  /** Where it runs, for one that has ends or comes back. */
  range?: [number, number];
  /** The part that the file cuts out of it: an edge has its own ends. */
  trims?: [number, number];
  /** One of the file's own parameter is so many of this one. */
  step?: number;
}

/** Something in the file that this reader has no geometry for. */
export class Unknown extends Error {
  constructor(readonly what: string) {
    super(what);
    this.name = "Unknown";
  }
}

/** Something that the file refers to and does not have, or not as it should be. */
export class Broken extends Error {
  constructor(readonly what: string) {
    super(what);
    this.name = "Broken";
  }
}

export interface Reading {
  ents: Entities;
  frame: Frame;
  /** Metres per unit of length, and radians per unit of angle. */
  scale: number;
  angle: number;
}

export const worldPoint = (r: Reading, ref: number | null): V3 => {
  const e = r.ents.get(ref ?? -1);
  if (e?.type !== "CARTESIAN_POINT" || asList(e.args[1]).length < 3)
    throw new Broken("a point");
  return applyPoint(r.frame, point(r.ents, ref, r.scale));
};

export const worldPlacement = (r: Reading, ref: number | null): Frame => {
  // Its directions may be left out, and its place may not.
  worldPoint(r, asRef(r.ents.get(ref ?? -1)?.args[1]));
  const f = placement(r.ents, ref, r.scale);
  return {
    o: applyPoint(r.frame, f.o),
    x: applyDir(r.frame, f.x),
    y: applyDir(r.frame, f.y),
    z: applyDir(r.frame, f.z),
  };
};

export const worldDirection = (r: Reading, ref: number | null): V3 => {
  const d = direction(r.ents, ref);
  if (!d) throw new Broken("a direction");
  return applyDir(r.frame, d);
};

export const length = (r: Reading, p: Param | undefined): number => {
  const value = asNumber(p);
  if (value == null) throw new Broken("a length");
  return value * r.scale;
};

export const radiusOf = (r: Reading, p: Param | undefined): number => {
  const value = length(r, p);
  if (!(value > 0 && Number.isFinite(value))) throw new Broken("a radius");
  return value;
};

export const numbers = (p: Param | undefined): number[] =>
  asList(p).map((v) => asNumber(v) ?? 0);

export const pole = (r: Reading, ref: number | null, weight = 1): Pole => {
  const p = worldPoint(r, ref);
  return [p[0] * weight, p[1] * weight, p[2] * weight, weight];
};

/** In the frame's own axes, from its origin. */
export const inFrame = (f: Frame, p: V3): V3 => {
  const d = sub(p, f.o);
  return [dot(d, f.x), dot(d, f.y), dot(d, f.z)];
};

const fromFrame = (f: Frame, x: number, y: number): V3 =>
  add(f.o, add(scale(f.x, x), scale(f.y, y)));

function conic(
  f: Frame,
  period: number,
  at: (t: number) => [number, number],
  near: (x: number, y: number) => number,
  step = 1,
): Curve {
  return {
    at: (t) => fromFrame(f, ...at(t)),
    near: (p) => {
      const [x, y] = inFrame(f, p);
      return near(x, y);
    },
    period,
    breaks: [],
    step,
    ...(period ? { range: [0, period] as [number, number] } : {}),
  };
}

const SAMPLES = 8;

function ofSpline(s: SplineCurve): Curve {
  const width = s.to - s.from;
  const closed =
    distance(s.at(s.from), s.at(s.to)) <
    1e-9 * Math.max(...s.poles.map((p) => Math.hypot(p[0], p[1], p[2]) / p[3]));
  const knots = [...new Set(s.knots)].filter((k) => k >= s.from && k <= s.to);
  const samples: { t: number; p: V3 }[] = [];
  for (let i = 0; i + 1 < knots.length; i++)
    for (let k = 0; k < SAMPLES; k++) {
      const t = knots[i]! + ((knots[i + 1]! - knots[i]!) * k) / SAMPLES;
      samples.push({ t, p: s.at(t) });
    }
  samples.push({ t: s.to, p: s.at(s.to) });
  const inside = (t: number) =>
    closed ? s.from + ((((t - s.from) % width) + width) % width) : t;
  const clamp = (t: number) => Math.min(Math.max(t, s.from), s.to);
  return {
    at: (t) => s.at(clamp(inside(t))),
    near: (p) => {
      let best = samples[0]!;
      for (const sample of samples)
        if (distance(sample.p, p) < distance(best.p, p)) best = sample;
      let { t } = best;
      let far = distance(best.p, p);
      for (let i = 0; i < 30; i++) {
        const [x, d] = s.withSlope(clamp(t));
        const step = dot(sub(p, x), d) / dot(d, d);
        if (!Number.isFinite(step)) break;
        let next = clamp(t + step);
        let there = distance(s.at(next), p);
        for (let half = 0; there > far && half < 20; half++) {
          next = (t + next) / 2;
          there = distance(s.at(next), p);
        }
        if (there > far || Math.abs(next - t) < 1e-14 * width) break;
        t = next;
        far = there;
      }
      return t;
    },
    period: closed ? width : 0,
    breaks: knots,
    range: [s.from, s.to],
  };
}

function polyline(points: V3[]): Curve {
  const near = (p: V3) => {
    let best = 0;
    let far = Infinity;
    for (let i = 0; i + 1 < points.length; i++) {
      const [a, b] = [points[i]!, points[i + 1]!];
      const along = sub(b, a);
      const f = Math.min(
        Math.max(dot(sub(p, a), along) / dot(along, along), 0),
        1,
      );
      const d = distance(p, add(a, scale(along, f)));
      if (d < far) {
        far = d;
        best = i + f;
      }
    }
    return best;
  };
  const last = points.length - 1;
  const closed = distance(points[0]!, points[last]!) < 1e-12;
  return {
    at: (t) => {
      const wrapped = closed ? ((t % last) + last) % last : t;
      const i = Math.min(Math.max(Math.floor(wrapped), 0), last - 1);
      const [a, b] = [points[i]!, points[i + 1]!];
      return add(a, scale(sub(b, a), wrapped - i));
    },
    near,
    period: closed ? last : 0,
    breaks: points.map((_, i) => i),
    range: [0, last],
  };
}

/** Where a TRIMMED_CURVE cuts `c`: by a point, or else by a parameter of the file. */
function trimmed(r: Reading, c: Curve, cuts: Param[], sense: boolean) {
  const [a, b] = cuts.map((cut) => {
    const all = asList(cut);
    const at = all.map(asRef).find((ref) => ref !== null);
    if (at !== undefined) return c.near(worldPoint(r, at));
    const t = all.map(asNumber).find((x) => x !== null);
    return t === undefined ? null : t! * (c.step ?? 1);
  });
  if (a == null || b == null) return undefined;
  const from = sense ? a : b;
  let to = sense ? b : a;
  if (c.period) {
    to -= c.period * Math.floor((to - from) / c.period);
    if (to - from < 1e-9 * c.period || from + c.period - to < 1e-9 * c.period)
      return undefined;
  }
  return from < to ? ([from, to] as [number, number]) : undefined;
}

function reversed(c: Curve): Curve {
  return {
    at: (t) => c.at(-t),
    near: (p) => -c.near(p),
    period: c.period,
    breaks: c.breaks.map((t) => -t).reverse(),
    ...(c.range
      ? { range: [-c.range[1], -c.range[0]] as [number, number] }
      : {}),
    ...(c.trims
      ? { trims: [-c.trims[1], -c.trims[0]] as [number, number] }
      : {}),
  };
}

/** The B-spline of `e`, which gives its parts in one entity or in several. */
function splineOf(r: Reading, e: Entity): SplineCurve | null {
  const type = e.parts
    .map((p) => p.type)
    .find((t) => /^(B_SPLINE|BEZIER|UNIFORM|QUASI_UNIFORM)_CURVE/.test(t));
  if (!type) return null;
  // Its own name comes first in an entity that is all in one.
  const whole = e.parts.length === 1 ? e.args.slice(1) : null;
  const base = whole ?? part(e, "B_SPLINE_CURVE")?.args ?? [];
  const degree = asNumber(base[0]) ?? 0;
  const refs = asList(base[1]).map(asRef);
  const weights = numbers(part(e, "RATIONAL_B_SPLINE_CURVE")?.args[0]);
  const poles = refs.map((ref, i) => pole(r, ref, weights[i] ?? 1));
  const own = whole?.slice(5) ?? part(e, "B_SPLINE_CURVE_WITH_KNOTS")?.args;
  const knots = knotsOf(
    e.parts.map((p) => p.type).find((t) => /^(BEZIER|QUASI)/.test(t)) ?? type,
    poles.length,
    degree,
    own?.length
      ? { knots: numbers(own[1]), mults: numbers(own[0]) }
      : undefined,
  );
  if (!knots) throw new Broken("B_SPLINE_CURVE");
  return new SplineCurve(degree, poles, knots);
}

export function curveOf(r: Reading, ref: number | null, depth = 0): Curve {
  const e = r.ents.get(ref ?? -1);
  if (!e || depth > 6) throw new Broken("a curve");
  const { args } = e;
  switch (e.type) {
    case "LINE": {
      const o = worldPoint(r, asRef(args[1]));
      const along = r.ents.get(asRef(args[2]) ?? -1);
      const d = worldDirection(r, asRef(along?.args[1]));
      return {
        at: (t) => add(o, scale(d, t)),
        near: (p) => dot(sub(p, o), d),
        period: 0,
        breaks: [],
        step: (asNumber(along?.args[2]) ?? 1) * r.scale,
      };
    }
    case "CIRCLE": {
      const f = worldPlacement(r, asRef(args[1]));
      const radius = length(r, args[2]);
      return conic(
        f,
        2 * Math.PI,
        (t) => [radius * Math.cos(t), radius * Math.sin(t)],
        (x, y) => Math.atan2(y, x),
        r.angle,
      );
    }
    case "ELLIPSE": {
      const f = worldPlacement(r, asRef(args[1]));
      const [a, b] = [length(r, args[2]), length(r, args[3])];
      return conic(
        f,
        2 * Math.PI,
        (t) => [a * Math.cos(t), b * Math.sin(t)],
        (x, y) => Math.atan2(y / b, x / a),
        r.angle,
      );
    }
    case "HYPERBOLA": {
      const f = worldPlacement(r, asRef(args[1]));
      const [a, b] = [length(r, args[2]), length(r, args[3])];
      return conic(
        f,
        0,
        (t) => [a * Math.cosh(t), b * Math.sinh(t)],
        (_, y) => Math.asinh(y / b),
      );
    }
    case "PARABOLA": {
      const f = worldPlacement(r, asRef(args[1]));
      const focus = length(r, args[2]);
      return conic(
        f,
        0,
        (t) => [focus * t * t, 2 * focus * t],
        (_, y) => y / (2 * focus),
      );
    }
    case "POLYLINE":
      return polyline(asList(args[1]).map((p) => worldPoint(r, asRef(p))));
    case "SURFACE_CURVE":
    case "SEAM_CURVE":
    case "INTERSECTION_CURVE":
      return curveOf(r, asRef(args[1]), depth + 1);
    case "TRIMMED_CURVE": {
      const whole = curveOf(r, asRef(args[1]), depth + 1);
      const sense = asBool(args[4]);
      const trims = trimmed(r, whole, [args[2]!, args[3]!], sense);
      const cut = trims ? { ...whole, trims } : whole;
      return sense ? cut : reversed(cut);
    }
  }
  const spline = splineOf(r, e);
  if (spline) return ofSpline(spline);
  throw new Unknown(e.type);
}

/** Curves that are straight need no points between their ends. */
export const isLine = (r: Reading, ref: number | null): boolean => {
  let e = r.ents.get(ref ?? -1);
  for (let depth = 0; depth < 6; depth++) {
    if (
      !e ||
      !/^(SURFACE|SEAM|INTERSECTION|TRIMMED)_CURVE$/.test(e.type) // their basis
    )
      break;
    e = r.ents.get(asRef(e.args[1]) ?? -1);
  }
  return e?.type === "LINE";
};

/** No more points than this on one line, whatever it winds. */
const MOST_POINTS = 20_000;

/**
 * Points of a curve from parameter `t0` to `t1`, both in it, so close that it
 * turns by no more than `turn` from one to the next: that may depend on how wide it
 * bends there. What it turns over a length of a few `near` is rounding.
 */
export function sampled(
  curve: Curve,
  t0: number,
  t1: number,
  turn: (radius: number) => number,
  near = 0,
): number[] {
  const [low, high] = t0 < t1 ? [t0, t1] : [t1, t0];
  const inside = new Set<number>();
  for (const at of curve.breaks) {
    const shifts = curve.period ? [-1, 0, 1, 2] : [0];
    for (const k of shifts) {
      const t = at + k * curve.period;
      if (t > low + 1e-9 * (high - low) && t < high - 1e-9 * (high - low))
        inside.add(t);
    }
  }
  const starts = [low, ...[...inside].sort((a, b) => a - b), high];
  const out: number[] = [low];
  const divide = (a: number, b: number, depth: number) => {
    // How much it turns, from four chords.
    const p = [0, 1, 2, 3, 4].map((k) => curve.at(a + ((b - a) * k) / 4));
    const chords = p.slice(1).map((q, k) => unit(sub(q, p[k]!)));
    let bend = 0;
    for (let k = 0; k < 3; k++) {
      const [c, d] = [chords[k]!, chords[k + 1]!];
      const s = cross(c, d);
      bend += Math.atan2(Math.hypot(...s), dot(c, d));
    }
    const long = p.slice(1).reduce((sum, q, k) => sum + distance(q, p[k]!), 0);
    const room = Math.min(long / (4 * near), MOST_POINTS - out.length, 100);
    // Three of its four quarters are between the middles of the chords.
    const whole = (bend * 4) / 3;
    const most = turn(long / whole);
    if (whole > most * 1.0001 && depth < 12 && room >= 2) {
      const pieces = Math.min(
        Math.max(Math.ceil(whole / most - 1e-3), 2),
        Math.floor(room),
      );
      for (let k = 0; k < pieces; k++)
        divide(
          a + ((b - a) * k) / pieces,
          a + ((b - a) * (k + 1)) / pieces,
          depth + 1,
        );
    } else out.push(b);
  };
  for (let i = 0; i + 1 < starts.length; i++)
    divide(starts[i]!, starts[i + 1]!, 0);
  return t0 < t1 ? out : out.reverse();
}
