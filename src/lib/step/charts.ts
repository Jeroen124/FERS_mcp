// A face of a part in triangles. Its surface is laid flat on a chart that fits how its
// outline runs over it: straight where it stays on one side, around the axis where it
// goes all the way around, and through the middle of a ball where it is on one.

import type { P2, V3 } from "~/lib/ifc/types";

import { Broken, sampled, Unknown } from "./curves";
import type { Surface, SurfacePole } from "./plain";
import { divided, exchanged } from "./surfaces";
import { Crossing, orient, TooMany, triangulate } from "./triangulate";
import {
  across,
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

/** A point of the part, and where it is on the surface. */
interface Spot {
  i: number;
  uv: P2;
  pole?: SurfacePole;
}
type Ring = Spot[];

/** A surface with the side of it that the part ends at: 1 where its normal points out. */
interface Side {
  surface: Surface;
  sense: 1 | -1;
  /** A point that lies in the face, where the file gives one. */
  within?: V3;
}

/** The outlines run the wrong way round: they leave out a point that is in the face. */
export class WrongSide extends Error {
  constructor() {
    super("an outline runs the wrong way round");
    this.name = "WrongSide";
  }
}

/** From (u, v) to a plane that keeps the turning direction, and back. */
interface Chart {
  to: (uv: P2) => P2;
  from: (p: P2) => P2;
}

export interface Drawing {
  /** The points of the part so far: a curved face adds its own, and a `TooMany` ends it. */
  points: V3[];
  most: number;
  /** Radians that the outside may turn from one point to the next. */
  turn: number;
  /** Two points closer than this are one. */
  near: number;
  /** An outline farther than this from the surface is not on it. */
  beside: number;
  /** Curved faces are laid flat by their lengths, and not by how much they turn. */
  byLength?: boolean;
}

type Three = [number, number, number];

const TURN = 2 * Math.PI;

const area = (ring: Ring): number =>
  ring.reduce((sum, { uv: a }, i) => {
    const b = ring[(i + 1) % ring.length]!.uv;
    return sum + (a[0] * b[1] - b[0] * a[1]) / 2;
  }, 0);

const around = (p: P2, ring: P2[]): boolean => {
  let inside = false;
  ring.forEach((a, i) => {
    const b = ring[(i + 1) % ring.length]!;
    if (
      a[1] > p[1] !== b[1] > p[1] &&
      p[0] < a[0] + ((p[1] - a[1]) / (b[1] - a[1])) * (b[0] - a[0])
    )
      inside = !inside;
  });
  return inside;
};

const range = (rings: Ring[], k: 0 | 1): P2 => {
  let [low, high] = [Infinity, -Infinity];
  for (const { uv } of rings.flat()) {
    low = Math.min(low, uv[k]);
    high = Math.max(high, uv[k]);
  }
  return [low, high];
};

/** `x` moved by whole periods to where it is nearest to `to`. */
const beside = (x: number, to: number, period: number) =>
  period ? x + period * Math.round((to - x) / period) : x;

/**
 * An outline as it runs over the surface, without jumps where u or v begins again, and
 * how often it goes around in each.
 */
function laid(
  surface: Surface,
  loop: number[],
  d: Drawing,
  level: number,
): [Ring, P2] {
  const [pu, pv] = surface.period;
  let last: P2 | undefined;
  /** A corner that is at a tip but for the rounding of the file, and not one of a ring about it. */
  const isAt = ({ at }: SurfacePole, k: number) => {
    const far = (step: number) =>
      distance(at, d.points[loop[(k + step + loop.length) % loop.length]!]!);
    const off = far(0);
    return (
      off < d.near ||
      (off < d.beside && far(1) > 20 * off && far(-1) > 20 * off)
    );
  };
  const ring = loop.map((i, k): Spot => {
    const p = d.points[i]!;
    const pole = surface.poles.find((q) => isAt(q, k));
    if (pole) {
      const [u, v] = last ?? [0, 0];
      return { i, uv: [pole.u ?? u, pole.v ?? v], pole };
    }
    let uv = surface.near(p, last);
    const off =
      surface.kind === "flat"
        ? Math.abs(dot(surface.normal(...uv), p) - level)
        : distance(surface.at(...uv), p);
    if (!(off < d.beside)) throw new Broken("an outline on its surface");
    if (last) uv = [beside(uv[0], last[0], pu), beside(uv[1], last[1], pv)];
    last = uv;
    return { i, uv };
  });
  const free = ring.filter((s) => !s.pole);
  if (!free.length) return [ring, [0, 0]];
  const [first, end] = [free[0]!.uv, free[free.length - 1]!.uv];
  const turns = [pu, pv].map((period, k) =>
    period ? Math.round((end[k]! - first[k]!) / period) : 0,
  ) as P2;
  // A pole at the start had nothing before it.
  for (const s of ring)
    if (s.pole) s.uv = [s.pole.u ?? s.uv[0], s.pole.v ?? s.uv[1]];
  // Points along one line of the surface lie in line, and not beside it for rounding.
  for (const k of [0, 1] as const) {
    const [low, high] = range([free], k);
    const same = 1e-6 * (high - low);
    let line = free[0]!.uv[k];
    for (const s of free) {
      if (Math.abs(s.uv[k] - line) < same) s.uv[k] = line;
      line = s.uv[k];
    }
  }
  return [ring, turns];
}

/**
 * What a step in u and one in v are worth in a chart, where the outline runs: how much
 * the surface turns over it or, in a drawing by length, how long it is.
 */
function steps(surface: Surface, rings: Ring[], { byLength }: Drawing): P2 {
  const all = rings.flat().filter((s) => !s.pole);
  const every = Math.max(1, Math.floor(all.length / 16));
  const width = ([0, 1] as const).map((k) => {
    const [low, high] = range(rings, k);
    return Math.max(high - low, 1e-3 * surface.period[k], 1e-12);
  }) as P2;
  const mean = (far: (p: P2, q: P2) => number): P2 => {
    const sum: P2 = [0, 0];
    let count = 0;
    for (let i = 0; i < all.length; i += every, count++) {
      const [u, v] = all[i]!.uv;
      const [h, g] = [1e-4 * width[0], 1e-4 * width[1]];
      sum[0] += far([u + h, v], [u - h, v]) / (2 * h);
      sum[1] += far([u, v + g], [u, v - g]) / (2 * g);
    }
    return [sum[0] / count || 1, sum[1] / count || 1];
  };
  const long = mean((p, q) => distance(surface.at(...p), surface.at(...q)));
  if (byLength) return long;
  const bent = mean((p, q) =>
    angle(surface.normal(...p), surface.normal(...q)),
  );
  const most = (x: P2) => Math.max(x[0] * width[0], x[1] * width[1]);
  const least = (0.1 * most(bent)) / most(long);
  return [
    Math.hypot(bent[0], least * long[0]),
    Math.hypot(bent[1], least * long[1]),
  ];
}

/**
 * Along its straight lines a surface does not turn. With those drawn no longer than one
 * step around, a triangle goes from end to end and there need be no points between.
 */
const isRuled = ({ kind }: Surface) =>
  kind === "cylinder" || kind === "cone" || kind === "swept";

function straight(surface: Surface, rings: Ring[], d: Drawing): Chart {
  const [a, across] =
    surface.kind === "flat" ? [1, 1] : steps(surface, rings, d);
  let b = across;
  if (isRuled(surface)) {
    const [u, v] = ([0, 1] as const).map((k) => range(rings, k)) as [P2, P2];
    const [wide, high] = [u[1] - u[0], v[1] - v[0]];
    const parts = [0, 1, 2, 3, 4, 5, 6, 7, 8].map((k) =>
      surface.normal(u[0] + (k * wide) / 8, v[0]),
    );
    const bend = parts
      .slice(1)
      .reduce((sum, n, k) => sum + angle(parts[k]!, n), 0);
    if (bend > 0) b = Math.min(b, (a * wide * d.turn) / (bend * high));
  }
  return { to: ([u, v]) => [u * a, v * b], from: ([x, y]) => [x / a, y / b] };
}

/** u around a middle and v outwards from it: from `pole`, or from beyond the outline. */
function wheel(
  surface: Surface,
  rings: Ring[],
  d: Drawing,
  pole?: SurfacePole,
): Chart {
  const [period] = surface.period;
  const [first, last] = range(rings, 0);
  const start = period ? 0 : first;
  const f = period ? TURN / period : (0.75 * Math.PI) / (last - first || 1);
  const [low, high] = range(rings, 1);
  const at = (r: number, u: number): P2 => {
    const a = (u - start) * f;
    return [r * Math.cos(a), r * Math.sin(a)];
  };
  const u = (x: number, y: number) => start + Math.atan2(y, x) / f;
  if (pole) {
    const from = pole.v!;
    const up = high - from > from - low ? 1 : -1;
    const far = Math.max(high - from, from - low);
    return {
      to: (uv) => {
        const [x, y] = at(Math.abs(uv[1] - from) / far, uv[0]);
        return [x, -up * y];
      },
      from: ([x, y]) => [u(x, -up * y), from + up * far * Math.hypot(x, y)],
    };
  }
  const [a, b] = steps(surface, rings, d);
  const wide = high - low || 1;
  const k = isRuled(surface)
    ? Math.min((b * f) / a, d.turn / wide)
    : Math.min(Math.max((b * f) / a, 1 / wide), 8 / wide);
  const middle = (low + high) / 2;
  return {
    to: (uv) => {
      const [x, y] = at(Math.exp(k * (uv[1] - middle)), uv[0]);
      return [x, -y];
    },
    from: ([x, y]) => [u(x, -y), middle + Math.log(Math.hypot(x, y)) / k],
  };
}

/** A ball seen from the point of it in direction `eye`. */
function seenFrom(surface: Surface, eye: V3): Chart {
  const n = scale(eye, -1);
  const x = across(n);
  const y = cross(n, x);
  const middle = surface.axis!.at;
  return {
    to: ([u, v]) => {
      const d = surface.normal(u, v);
      const k = 1 / (1 + dot(d, n));
      return [k * dot(d, x), k * dot(d, y)];
    },
    from: ([a, b]) => {
      const s = a * a + b * b;
      const d = add(add(scale(x, 2 * a), scale(y, 2 * b)), scale(n, 1 - s));
      return surface.near(add(middle, scale(d, surface.radius! / (1 + s))));
    },
  };
}

/** Whether `p` is between the outlines, any number of times around. */
function holds(surface: Surface, rings: Ring[], chart: Chart, p: V3): boolean {
  const [u, v] = surface.near(p);
  const plane = rings.map((ring) => ring.map((s) => chart.to(s.uv)));
  const shifts = surface.period.map((period) =>
    period ? [-2, -1, 0, 1, 2].map((k) => k * period) : [0],
  );
  return shifts[0]!.some((i) =>
    shifts[1]!.some((j) => {
      const at = chart.to([u + i, v + j]);
      return plane.filter((ring) => around(at, ring)).length % 2 === 1;
    }),
  );
}

/** Parts of the range of u and of v in which the turning of a surface is looked at. */
const PARTS = 16;

/** Where the sum of `turns`, each over an equal part of the range, grows by another `turn`. */
function evenly([low, high]: P2, turns: number[], turn: number): number[] {
  const sum = turns.reduce((a, b) => a + b, 0);
  const n = Math.max(1, Math.ceil(sum / turn - 0.05));
  const part = (high - low) / turns.length;
  const out = [low];
  let [i, before] = [0, 0];
  for (let k = 1; k < n; k++) {
    const to = (k * sum) / n;
    while (i < turns.length - 1 && before + turns[i]! < to)
      before += turns[i++]!;
    out.push(low + part * (i + Math.min((to - before) / turns[i]!, 1)));
  }
  return [...out, high];
}

/**
 * Places inside a face that bends both ways, in rows and columns: the surface turns by
 * `turn` from one to the next, and they stay half a step from the outlines. Where it
 * turns less only every second is there, or every fourth and so on.
 */
function woven(
  surface: Surface,
  rings: Ring[],
  inside: (uv: P2) => boolean,
  turn: number,
  middle?: SurfacePole,
): P2[] {
  if (isRuled(surface)) return [];
  const [pu] = surface.period;
  const all = rings.flat();
  const spans = ([0, 1] as const).map((k): P2 => {
    if (surface.kind === "ball")
      return k ? [-Math.PI / 2, Math.PI / 2] : [0, TURN];
    const [low, high] = range(rings, k);
    const v = middle?.v ?? low;
    return k ? [Math.min(low, v), Math.max(high, v)] : [low, high];
  }) as [P2, P2];
  const wide = spans.map(([a, b]) => (b - a) / PARTS) as P2;

  /** The most that it turns over each part of the range of u, and of v. */
  const most = [0, 1].map(() => Array.from({ length: PARTS }, () => 0));
  const look = (uv: P2) => {
    const [a, b] = [wide[0] / 2, wide[1] / 2];
    const [u, v] = uv;
    const over = [
      angle(surface.normal(u - a, v), surface.normal(u + a, v)),
      angle(surface.normal(u, v - b), surface.normal(u, v + b)),
    ];
    for (const k of [0, 1] as const) {
      const part = Math.floor((uv[k] - spans[k][0]) / wide[k]);
      const at = Math.min(Math.max(part, 0), PARTS - 1);
      most[k]![at] = Math.max(most[k]![at]!, over[k]!);
    }
  };
  for (let i = 0; i < PARTS; i++)
    for (let j = 0; j < PARTS; j++) {
      const uv: P2 = [
        spans[0][0] + (i + 0.5) * wide[0],
        spans[1][0] + (j + 0.5) * wide[1],
      ];
      if (inside(uv)) look(uv);
    }
  const every = Math.ceil(all.length / 48);
  all.forEach((s, i) => {
    if (!s.pole && i % every === 0) look(s.uv);
  });
  const [us, vs] = spans.map((span, k) => evenly(span, most[k]!, turn)) as [
    number[],
    number[],
  ];
  const [m, n] = [us.length, vs.length];
  if (m < 3 || n < 3 || m * n > 60_000) return [];

  const net = us.map((u) =>
    vs.map((v) =>
      inside([u, v]) ? { p: surface.at(u, v), n: surface.normal(u, v) } : null,
    ),
  );
  type Line = (typeof net)[number];
  /**
   * How many places on from place `i` of a line there is one again. A longer side has to
   * stay well away from the next line where the line bends within the surface.
   */
  const step = (along: Line, i: number, next: Line): number => {
    const { length } = along;
    const own = along[i]!.p;
    const beyond = next[i];
    const near = (from: number, to: number) => {
      let sum = 0;
      for (let k = from; k < to; k++) {
        const [a, b] = [along[k], along[k + 1]];
        if (a && b) sum += angle(a.n, b.n);
      }
      if (sum > 1.05 * turn) return false;
      const [a, b, c] = [along[from], along[(from + to) / 2], along[to]];
      if (!a || !b || !c || !beyond) return true;
      const off = distance(b.p, scale(add(a.p, c.p), 0.5));
      return off < 0.25 * distance(own, beyond.p);
    };
    let every = 1;
    while (
      2 * every < length &&
      (i < 2 * every || near(i - 2 * every, i)) &&
      (i + 2 * every >= length || near(i, i + 2 * every))
    )
      every *= 2;
    return every;
  };
  const sides = rings.flatMap((ring) =>
    ring.map((s, i) => {
      const { uv } = ring[(i + 1) % ring.length]!;
      return [s.uv, [beside(uv[0], s.uv[0], pu), uv[1]] as P2] as const;
    }),
  );
  /** Half a step or more from every side. */
  const free = ([u, v]: P2, du: number, dv: number) =>
    sides.every(([p, q]) => {
      const off = beside(p[0], u, pu) - p[0];
      const [x, y] = [(p[0] + off - u) / du, (p[1] - v) / dv];
      const [a, b] = [(q[0] - p[0]) / du, (q[1] - p[1]) / dv];
      const t = -(x * a + y * b) / (a * a + b * b || 1);
      const on = Math.min(Math.max(t, 0), 1);
      return Math.hypot(x + on * a, y + on * b) > 0.5;
    });
  const gap = (lines: number[], i: number) => {
    const [a, b] = [Math.max(i - 1, 0), Math.min(i + 1, lines.length - 1)];
    return (lines[b]! - lines[a]!) / (b - a);
  };
  const out: P2[] = [];
  for (let j = 1; j < n - 1; j++) {
    const [row, below] = [j, j - 1].map((k) => net.map((line) => line[k]!));
    for (let i = pu ? 0 : 1; i < m - 1; i++) {
      if (!row![i]) continue;
      const du = step(row!, i, below!);
      if (i % du) continue;
      const dv = step(net[i]!, j, net[i ? i - 1 : 1]!);
      const uv: P2 = [us[i]!, vs[j]!];
      if (j % dv === 0 && free(uv, du * gap(us, i), dv * gap(vs, j)))
        out.push(uv);
    }
  }
  return out;
}

/** The triangles between `rings`, counterclockwise as seen against the outward normal. */
function between(
  { surface, sense, within }: Side,
  rings: Ring[],
  chart: Chart,
  d: Drawing,
  middle?: SurfacePole,
): Three[] {
  if (within && !holds(surface, rings, chart, within)) throw new WrongSide();
  const spots = rings.flat();
  const plane = spots.map((s) => chart.to(s.uv));
  const place = spots.map((s) => s.i);
  let start = 0;
  // A point where outlines touch is one point.
  const known = new Map<string, number>();
  const loops = rings.map((ring) =>
    ring.map((s) => {
      const at = start++;
      const key = `${s.i} ${s.uv[0].toPrecision(6)} ${s.uv[1].toPrecision(6)}`;
      const other = known.get(key);
      if (other === undefined) known.set(key, at);
      return other ?? at;
    }),
  );
  if (surface.kind === "flat")
    return facing(triangulate(plane, loops), place, sense);

  const normals: (V3 | null)[] = spots.map((s) =>
    s.pole ? null : surface.normal(...s.uv),
  );
  const inner: number[] = [];
  if (middle) {
    inner.push(plane.length);
    plane.push([0, 0]);
    place.push(d.points.length);
    d.points.push(middle.at);
    normals.push(null);
  }
  const outlines = loops.map((loop) => loop.map((i) => plane[i]!));
  const inside = (uv: P2) => {
    const p = chart.to(uv);
    return outlines.filter((ring) => around(p, ring)).length % 2 === 1;
  };
  const first = plane.length;
  for (const uv of woven(surface, rings, inside, d.turn, middle)) {
    inner.push(plane.length);
    plane.push(chart.to(uv));
    place.push(d.points.length);
    d.points.push(surface.at(...uv));
    normals.push(surface.normal(...uv));
  }
  const last = plane.length;
  if (d.points.length > d.most) throw new TooMany();
  const inRow = (i: number) => i >= first && i < last;
  const at = (i: number) => d.points[place[i]!]!;
  const triangles = triangulate(plane, loops, inner, {
    most: d.most - d.points.length,
    add: (p) => {
      const uv = chart.from(p);
      place.push(d.points.length);
      d.points.push(surface.at(...uv));
      normals.push(surface.normal(...uv));
    },
    turn: (a, b, p) => {
      const n = surface.normal(...chart.from(p));
      const [na, nb] = [normals[a], normals[b]];
      const bend =
        na && nb ? angle(na, n) + angle(n, nb) : 2 * angle(na ?? nb ?? n, n);
      const most = (inRow(a) || inRow(b) ? 1.5 : 1.1) * d.turn;
      if (bend <= most) return bend / most;
      return distance(at(a), at(b)) < 20 * d.near ? 1 : bend / d.turn;
    },
    off: (a, b, c) =>
      1 -
      facet(
        at(a),
        at(b),
        at(c),
        [a, b, c].map((i) => normals[i]),
      ),
  });
  for (const [a, b, c] of triangles) {
    // Folded over, and not for being thinner than the file is exact.
    const long = Math.max(
      distance(at(a), at(b)),
      distance(at(b), at(c)),
      distance(at(c), at(a)),
    );
    const high =
      norm(cross(sub(at(b), at(a)), sub(at(c), at(a)))) / (long || 1);
    if (
      high > 5 * d.near &&
      facet(
        at(a),
        at(b),
        at(c),
        [a, b, c].map((i) => normals[i]),
      ) < 0
    )
      throw new Crossing();
  }
  return facing(triangles, place, sense);
}

/** The least cosine between a triangle's normal and those of the surface at its corners. */
function facet(a: V3, b: V3, c: V3, normals: (V3 | null | undefined)[]) {
  const n = unit(cross(sub(b, a), sub(c, a)));
  return Math.min(...normals.map((m) => (m ? dot(n, m) : 1)));
}

const facing = (triangles: Three[], place: number[], sense: 1 | -1): Three[] =>
  triangles
    .map((t) => t.map((i) => place[i]!) as Three)
    .map(([a, b, c]) => (sense === 1 ? [a, b, c] : [a, c, b]));

/** Moves the outlines of holes by whole periods to where they are inside the largest. */
function gathered(surface: Surface, rings: Ring[]): Ring[] {
  const [pu, pv] = surface.period;
  const sizes = rings.map((ring) => Math.abs(area(ring)));
  const outer = rings[sizes.indexOf(Math.max(...sizes))]!;
  const outline = outer.map((s) => s.uv);
  const shifts = [0, -1, 1, -2, 2];
  return rings.map((ring) => {
    if (ring === outer || (!pu && !pv)) return ring;
    const [u, v] = ring[0]!.uv;
    for (const i of pu ? shifts : [0])
      for (const j of pv ? shifts : [0])
        if (around([u + i * pu, v + j * pv], outline))
          return ring.map((s) => ({
            ...s,
            uv: [s.uv[0] + i * pu, s.uv[1] + j * pv] as P2,
          }));
    return ring;
  });
}

const turnedAround = ({ surface, sense, within }: Side): Side => ({
  surface: exchanged(surface),
  sense: -sense as 1 | -1,
  within,
});
const swapped = (rings: Ring[]): Ring[] =>
  rings.map((ring) =>
    ring.map(({ i, uv, pole }) => ({
      i,
      uv: [uv[1], uv[0]] as P2,
      ...(pole ? { pole: { at: pole.at, u: pole.v, v: pole.u } } : {}),
    })),
  );

/** Whether p–q and a–b have a point in common. */
const meet = (p: P2, q: P2, a: P2, b: P2) =>
  orient(p, q, a) * orient(p, q, b) <= 0 &&
  orient(a, b, p) * orient(a, b, q) <= 0;

/** New points of the part on the line from `p` to `q`, straight in u and v, without those two. */
function cutAlong(surface: Surface, p: P2, q: P2, d: Drawing): Ring {
  const on = (t: number): P2 => [
    p[0] + t * (q[0] - p[0]),
    p[1] + t * (q[1] - p[1]),
  ];
  const line = sampled(
    {
      at: (t) => surface.at(...on(t)),
      near: () => 0,
      period: 0,
      // Four chords of a line that winds may each go around once.
      breaks: isRuled(surface) ? [] : [1, 2, 3, 4, 5, 6, 7].map((k) => k / 8),
    },
    0,
    1,
    () => d.turn,
    d.near,
  );
  return divided(line, (t) => surface.normal(...on(t)), d.turn)
    .slice(1, -1)
    .map((t): Spot => {
      d.points.push(surface.at(...on(t)));
      return { i: d.points.length - 1, uv: on(t) };
    });
}

/**
 * A tube that is long for its width, cut open along a line from one end to the other and
 * laid flat: drawn around a middle, one end would be thousands of times the other.
 */
function opened(
  side: Side,
  rings: Ring[],
  turns: number[],
  d: Drawing,
): Three[] | null {
  const { surface } = side;
  const [pu] = surface.period;
  const [one, two] = [rings[turns.indexOf(1)], rings[turns.indexOf(-1)]];
  if (!one || !two || turns.filter((n) => n !== 0).length !== 2) return null;
  const [a, b] = steps(surface, rings, d);
  const [low, high] = range(rings, 1);
  if ((high - low) * b < (d.byLength ? 1 : 0.1) * pu * a) return null;

  const by = (s: Spot, times: number): Spot => ({
    ...s,
    uv: [s.uv[0] + times * pu, s.uv[1]],
  });
  const flat = ({ uv: [u, v] }: Spot): P2 => [u * a, v * b];
  const sides = rings.flatMap((ring, r) =>
    ring.map((s, i) => {
      const next = ring[i + 1] ?? by(ring[0]!, turns[r]!);
      return [s, next] as const;
    }),
  );
  /** From spot `i` once around, as it runs on. */
  const from = (ring: Ring, i: number, turn: number) => [
    ...ring.slice(i),
    ...ring.slice(0, i).map((s) => by(s, turn)),
  ];
  const free = (p: Spot, q: Spot) =>
    sides.every(([s, t]) =>
      [-2, -1, 0, 1, 2].every((k) => {
        const [x, y] = [by(s, k), by(t, k)];
        const own = [x, y].some((e) =>
          [p, q].some(
            (o) => o.i === e.i && Math.abs(o.uv[0] - e.uv[0]) < 0.5 * pu,
          ),
        );
        return own || !meet(flat(p), flat(q), flat(x), flat(y));
      }),
    );
  // Not through the place that tells which part of the surface the face is.
  const away = side.within
    ? surface.near(side.within)[0] + pu / 2
    : one[0]!.uv[0];
  const aside = (s: Spot) => Math.abs(beside(s.uv[0], away, pu) - away);
  const start = one.reduce((i, s, k) => (aside(s) < aside(one[i]!) ? k : i), 0);
  const every = Math.ceil(one.length / 24);
  for (let n = 0; n < one.length; n += every) {
    const i = (start + n) % one.length;
    const p = one[i]!;
    const there = two.map((s) => by(s, Math.round((p.uv[0] - s.uv[0]) / pu)));
    const off = (s: Spot) => Math.abs(s.uv[0] - p.uv[0]);
    const q = there.reduce((x, y) => (off(y) < off(x) ? y : x));
    if (!free(p, q)) continue;
    const cut = cutAlong(surface, p.uv, q.uv, d);
    const j = there.indexOf(q);
    const shift = Math.round((q.uv[0] - two[j]!.uv[0]) / pu);
    const strip: Ring = [
      ...from(one, i, 1),
      by(p, 1),
      ...cut.map((s) => by(s, 1)),
      ...from(two, j, -1).map((s) => by(s, shift + 1)),
      q,
      ...cut.reverse(),
    ];
    const all = gathered(surface, [
      strip,
      ...rings.filter((ring) => ring !== one && ring !== two),
    ]);
    return between(side, all, straight(surface, all, d), d);
  }
  return null;
}

/** Outlines that go around in u, with the pole they go around if there is one. */
function wound(
  side: Side,
  rings: Ring[],
  turns: number[],
  d: Drawing,
): Three[] {
  const { surface, sense } = side;
  const [, pv] = surface.period;
  const sum = turns.reduce((a, b) => a + b, 0);
  if (sum === 0) {
    const tube = (all: Ring[]) =>
      opened(side, all, turns, d) ??
      between(side, all, wheel(surface, all, d), d);
    if (!pv) return tube(rings);
    // The part of the tube above the outline that has the face to its left.
    const level = (ring: Ring) => {
      const [low, high] = range([ring], 1);
      return (low + high) / 2;
    };
    const lower = rings[turns.findIndex((n) => n * sense > 0)]!;
    const from = level(lower);
    const moved = rings.map((ring, i) => {
      if (ring === lower) return ring;
      const off = (((level(ring) - from) % pv) + pv) % pv;
      // The circle that the tube is cut along is at both ends of it.
      const same = Math.min(off, pv - off) < 1e-9 * pv;
      const up = from + (same ? (turns[i] ? pv : 0) : off) - level(ring);
      return ring.map((s) => ({ ...s, uv: [s.uv[0], s.uv[1] + up] as P2 }));
    });
    return tube(moved);
  }
  const poles = surface.poles.filter((q) => q.v !== undefined);
  const [low, high] = range(rings, 1);
  const pole =
    poles.length === 1
      ? poles[0]
      : poles.find((q) =>
          sum * sense > 0 ? q.v! > (low + high) / 2 : q.v! < (low + high) / 2,
        );
  if (Math.abs(sum) !== 1 || !pole) throw new Crossing();
  return between(side, rings, wheel(surface, rings, d, pole), d, pole);
}

/**
 * A face through both poles in two parts with one pole each, with that pole's part of the
 * holes: cut halfway from one side of the outline to the other. Nothing where a hole is in
 * the way.
 */
function halved(side: Side, rings: Ring[], d: Drawing): Ring[][] | null {
  const { surface, sense } = side;
  const [pu] = surface.period;
  const ring = rings.find((r) => r.filter((s) => s.pole).length === 2);
  if (!ring || rings.some((r) => r !== ring && r.some((s) => s.pole)))
    return null;
  const at = ring.findIndex((s) => s.pole);
  const from = [...ring.slice(at), ...ring.slice(0, at)];
  const over = from.findIndex((s, i) => i > 0 && s.pole);
  const [first, second] = [from[0]!, from[over]!];
  const [low, high] = [first.pole!.v!, second.pole!.v!];
  const out = from.slice(1, over);
  const back = from.slice(over + 1);
  if (low === high || !out.length || !back.length) return null;
  const [before, after] = [out[out.length - 1]!.uv[0], back[0]!.uv[0]];
  const way = (high > low ? -1 : 1) * sense;
  const wide = pu
    ? ((((after - before) * way) % pu) + pu) % pu || pu
    : (after - before) * way;
  const there = back.map((s) => ({
    ...s,
    uv: [s.uv[0] + before + way * wide - after, s.uv[1]] as P2,
  }));
  const nearest = (all: Ring, v: number) =>
    all.reduce(
      (best, s, i) =>
        Math.abs(s.uv[1] - v) < Math.abs(all[best]!.uv[1] - v) ? i : best,
      0,
    );
  const i = nearest(out, (low + high) / 2);
  const p = out[i]!;
  const j = nearest(there, p.uv[1]);
  const q = there[j]!;
  /** Above zero on the side of the second pole. */
  const beyond = ([u, v]: P2) => {
    const f = (beside(u, p.uv[0], pu) - p.uv[0]) / (q.uv[0] - p.uv[0] || 1);
    return (v - p.uv[1] - f * (q.uv[1] - p.uv[1])) * (high - low);
  };
  const holes = rings.filter((r) => r !== ring);
  const [far, close] = [1, -1].map((s) =>
    holes.filter((r) => r.every((spot) => s * beyond(spot.uv) > 0)),
  ) as [Ring[], Ring[]];
  if (far.length + close.length < holes.length) return null;
  const cut = cutAlong(surface, p.uv, q.uv, d);
  return [
    [[first, ...out.slice(0, i + 1), ...cut, ...there.slice(j)], ...close],
    [
      [...out.slice(i), second, ...there.slice(0, j + 1), ...cut.reverse()],
      ...far,
    ],
  ];
}

/** An outline through one pole of the surface, or through both. */
function throughPole(side: Side, rings: Ring[], d: Drawing): Three[] {
  const { surface, sense } = side;
  const halves = halved(side, rings, d);
  if (halves)
    return halves.flatMap((own) => {
      const { pole } = own[0]!.find((s) => s.pole)!;
      return between(side, own, wheel(surface, own, d, pole), d);
    });
  const touched = [
    ...new Set(rings.flatMap((ring) => ring.map((s) => s.pole?.v))),
  ].filter((v): v is number => v !== undefined);
  const [first, second] = touched;
  const [period] = surface.period;
  const all = rings.map((ring) =>
    ring.map((s, i) => {
      if (!s.pole || s.pole.v !== second) return s;
      // Over there a point has every angle: it gets the middle of the face's.
      const before = ring[(i + ring.length - 1) % ring.length]!.uv[0];
      const after = ring[(i + 1) % ring.length]!.uv[0];
      const way = (second! > first! ? -1 : 1) * sense;
      const wide = period
        ? ((((after - before) * way) % period) + period) % period || period
        : (after - before) * way;
      return { ...s, uv: [before + (way * wide) / 2, s.uv[1]] as P2 };
    }),
  );
  const pole = surface.poles.find((q) => q.v === first)!;
  return between(side, all, wheel(surface, all, d, pole), d);
}

/**
 * All of a surface that has no edge of its own, but for what the outlines cut out of
 * it: it is cut along a circle that none of them meets.
 */
function whole(given: Side, rings: Ring[], d: Drawing): Three[] {
  const { surface, sense, within } = given;
  if (within && holds(surface, rings, straight(surface, rings, d), within))
    throw new WrongSide();
  const side: Side = { surface, sense };
  const [pu, pv] = surface.period;
  const ends = surface.poles
    .flatMap((q) => (q.v === undefined ? [] : [q.v]))
    .sort((a, b) => a - b);
  if (!pu || (!pv && ends.length !== 2)) throw new Unknown(surface.kind);
  const [bottom, top] = pv ? [0, pv] : [ends[0]!, ends[1]!];
  const inside = (v: number) =>
    pv ? (((v - bottom) % pv) + pv) % pv : v - bottom;
  // The widest gap that the outlines leave in v.
  const spans = rings
    .map((ring) => {
      const [low, high] = range([ring], 1);
      return [inside(low), inside(low) + high - low] as P2;
    })
    .sort((a, b) => a[0] - b[0]);
  let at = bottom + (top - bottom) / 2;
  if (spans.length) {
    let [widest, end] = [0, pv ? Math.max(...spans.map((s) => s[1])) - pv : 0];
    for (const [low, high] of [...spans, [top - bottom, 0] as P2]) {
      if (low - end > widest) {
        widest = low - end;
        at = bottom + (low + end) / 2;
      }
      end = Math.max(end, high);
    }
    if (widest <= 0) throw new Crossing();
  }
  const count = Math.ceil(TURN / d.turn);
  const circle: Ring = Array.from({ length: count }, (_, k) => {
    const uv: P2 = [(k * pu) / count, at];
    d.points.push(surface.at(...uv));
    return { i: d.points.length - 1, uv };
  });
  const back = [...circle].reverse();
  if (pv) {
    const top: Ring = back.map((s) => ({ ...s, uv: [s.uv[0], at + pv] }));
    const pair = sense > 0 ? [circle, top] : [back, [...top].reverse()];
    return wound(
      side,
      [...pair, ...rings],
      [sense, -sense, ...rings.map(() => 0)],
      d,
    );
  }
  const above = (ring: Ring) => range([ring], 1)[0] > at;
  return [
    ...wound(side, [circle, ...rings.filter(above)], [sense], d),
    ...wound(
      side,
      [circle, ...rings.filter((ring) => !above(ring))],
      [-sense],
      d,
    ),
  ];
}

/** A ball is seen from the middle of the largest piece that is not of the face. */
function onBall(side: Side, rings: Ring[], d: Drawing): Three[] {
  const { surface, sense } = side;
  const seen = (ring: Ring) => ring.map((s) => surface.normal(...s.uv));
  if (!rings.length) {
    const count = Math.ceil(TURN / d.turn);
    const circle: Ring = Array.from({ length: count }, (_, k) => {
      const uv: P2 = [(k * TURN) / count, 0];
      d.points.push(surface.at(...uv));
      return { i: d.points.length - 1, uv };
    });
    const along = surface.axis!.along;
    return [1, -1].flatMap((way) =>
      between(side, [circle], seenFrom(surface, scale(along, way)), d),
    );
  }
  let [eye, least]: [V3, number] = [[0, 0, 0], Infinity];
  for (const ring of rings) {
    const all = seen(ring);
    const left = all.reduce<V3>(
      (sum, a, i) => add(sum, cross(a, all[(i + 1) % all.length]!)),
      [0, 0, 0],
    );
    const out = scale(unit(left), -sense);
    const reach = all.reduce((sum, a) => sum + dot(a, out), 0) / all.length;
    if (reach < least) [eye, least] = [out, reach];
  }
  return between(side, rings, seenFrom(surface, eye), d);
}

/**
 * The triangles of a face, with the numbers of the points in `d.points`. `loops` are its
 * outlines, each without its first point again; an edge that it has twice is not in them.
 */
export function faceTriangles(
  side: Side,
  loops: number[][],
  d: Drawing,
): Three[] {
  const before = d.points.length;
  try {
    return flattened(side, loops, d);
  } catch (e) {
    if (!(e instanceof Crossing) || side.surface.kind === "flat") throw e;
    // By how much it turns there are fewer triangles, but long ones may fold over.
    d.points.length = before;
    return flattened(side, loops, { ...d, byLength: true });
  }
}

function flattened(given: Side, loops: number[][], d: Drawing): Three[] {
  let side = given;
  // A flat face is where its outline is: programs that hollow a part may write the
  // plane that it was hollowed from.
  const start = d.points[loops[0]?.[0] ?? -1];
  const level =
    start && side.surface.kind === "flat"
      ? dot(side.surface.normal(0, 0), start)
      : 0;
  const read = loops.map((loop) => laid(side.surface, loop, d, level));
  let rings = read.map(([ring]) => ring);
  let turns = read.map(([, t]) => t);
  if (side.surface.kind === "ball") return onBall(side, rings, d);

  const poles = new Set(rings.flat().flatMap((s) => (s.pole ? [s.pole] : [])));
  const round = [0, 1].map((k) => turns.some((t) => t[k] !== 0));
  if (
    (!poles.size && round[1] && !round[0]) ||
    [...poles].some((q) => q.v === undefined)
  ) {
    side = turnedAround(side);
    rings = swapped(rings);
    turns = turns.map(([u, v]) => [v, u]);
  }
  const { surface } = side;
  if (poles.size) {
    if (rings.flat().some((s) => s.pole && s.pole.v === undefined))
      throw new Unknown(surface.kind);
    return throughPole(side, rings, d);
  }
  if (round[0] && round[1]) throw new Unknown(surface.kind);
  if (round[0] || round[1])
    return wound(
      side,
      rings,
      turns.map((t) => t[0]),
      d,
    );

  const { period } = surface;
  const endless =
    (period[0] > 0 && period[1] > 0) ||
    surface.poles.filter((q) => q.v !== undefined).length === 2;
  const largest = rings
    .map(area)
    .reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a), 0);
  if (!rings.length || (endless && largest * side.sense < 0))
    return whole(side, rings, d);
  rings = gathered(surface, rings);
  return between(side, rings, straight(surface, rings, d), d);
}
