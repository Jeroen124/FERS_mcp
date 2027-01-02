// Triangles in a region of the plane that closed loops bound: a face of a part, laid
// flat. Every side of a loop is a side of one triangle, so that the faces beside it,
// which go through the same points, close with it.

import type { P2 } from "~/lib/ifc/types";

/** The loops cross or touch each other. With more points on them they may not. */
export class Crossing extends Error {
  constructor() {
    super("the outline of a face crosses itself");
    this.name = "Crossing";
  }
}

/** A curved face takes more points than there is room for. */
export class TooMany extends Error {
  constructor() {
    super("too many points");
    this.name = "TooMany";
  }
}

const SPLITTER = 134217729;

/** a·b without rounding, as a number and what it lacks. */
function product(a: number, b: number): [number, number] {
  const x = a * b;
  let c = SPLITTER * a;
  const ah = c - (c - a);
  const al = a - ah;
  c = SPLITTER * b;
  const bh = c - (c - b);
  const bl = b - bh;
  return [x, al * bl - (x - ah * bh - al * bh - ah * bl)];
}

/** Adds `b` to a sum that is kept without rounding, its largest part last. */
function grow(sum: number[], b: number): number[] {
  const out: number[] = [];
  let q = b;
  for (const e of sum) {
    const x = q + e;
    const virtual = x - q;
    const lost = q - (x - virtual) + (e - virtual);
    if (lost !== 0) out.push(lost);
    q = x;
  }
  out.push(q);
  return out;
}

/** Above zero where a, b, c run counterclockwise, zero where they are in line: the sign is exact. */
export function orient(a: P2, b: P2, c: P2): number {
  const left = (a[0] - c[0]) * (b[1] - c[1]);
  const right = (a[1] - c[1]) * (b[0] - c[0]);
  const det = left - right;
  if (Math.abs(det) > 3.4e-16 * (Math.abs(left) + Math.abs(right))) return det;
  let sum: number[] = [];
  for (const [p, q] of [
    [a[0], b[1]],
    [-a[0], c[1]],
    [-c[0], b[1]],
    [-a[1], b[0]],
    [a[1], c[0]],
    [c[1], b[0]],
  ] as const) {
    const [high, low] = product(p, q);
    sum = grow(grow(sum, low), high);
  }
  return sum[sum.length - 1]!;
}

/** True only where `d` is inside the circle through a, b, c beyond rounding. */
function inCircle(a: P2, b: P2, c: P2, d: P2): boolean {
  const [ax, ay] = [a[0] - d[0], a[1] - d[1]];
  const [bx, by] = [b[0] - d[0], b[1] - d[1]];
  const [cx, cy] = [c[0] - d[0], c[1] - d[1]];
  const al = ax * ax + ay * ay;
  const bl = bx * bx + by * by;
  const cl = cx * cx + cy * cy;
  const det =
    al * (bx * cy - cx * by) +
    bl * (cx * ay - ax * cy) +
    cl * (ax * by - bx * ay);
  const size =
    al * (Math.abs(bx * cy) + Math.abs(cx * by)) +
    bl * (Math.abs(cx * ay) + Math.abs(ax * cy)) +
    cl * (Math.abs(ax * by) + Math.abs(bx * ay));
  return det > 1.2e-15 * size;
}

/** What a curved face asks of its triangles. */
export interface Curved {
  /** One more point, which gets the next number. */
  add: (at: P2) => void;
  /** How much too far the surface turns along the side a–b: above 1 it is divided. */
  turn: (a: number, b: number, middle: P2) => number;
  /** How far the triangle a, b, c stands off the surface. */
  off: (a: number, b: number, c: number) => number;
  /** Most points to add: a face that takes more is a `TooMany`. */
  most: number;
}

type Three = [number, number, number];
/** A triangle, and which of its corners is across from a side. */
type Side = [number, number];

/** Triangles that know their neighbours. The first three points lie around all of it. */
class Net {
  readonly x: P2[];
  /** Three corners a triangle, counterclockwise. */
  readonly t: number[] = [];
  /** The triangle behind the side across from each corner, or -1. */
  readonly beside: number[] = [];
  /** Whether that side is of a loop. */
  readonly wall: boolean[] = [];
  readonly within: boolean[] = [];
  /** A triangle at each point. */
  private readonly at: number[] = [];
  private last = 0;

  constructor(points: P2[]) {
    const low: P2 = [Infinity, Infinity];
    const high: P2 = [-Infinity, -Infinity];
    for (const p of points)
      for (const k of [0, 1] as const) {
        low[k] = Math.min(low[k], p[k]);
        high[k] = Math.max(high[k], p[k]);
      }
    const [cx, cy] = [(low[0] + high[0]) / 2, (low[1] + high[1]) / 2];
    const far = 40 * Math.max(high[0] - low[0], high[1] - low[1]);
    this.x = [
      [cx - far, cy - far],
      [cx + far, cy - far],
      [cx, cy + far],
      ...points,
    ];
    this.add([0, 1, 2], [-1, -1, -1]);
  }

  private add(
    corners: Three,
    beside: Three,
    wall: boolean[] = [false, false, false],
    within = false,
  ) {
    this.within.push(within);
    this.set(this.within.length - 1, corners, beside, wall);
  }

  private set(id: number, [a, b, c]: Three, beside: Three, wall: boolean[]) {
    const at = 3 * id;
    this.t[at] = a;
    this.t[at + 1] = b;
    this.t[at + 2] = c;
    for (let k = 0; k < 3; k++) {
      this.beside[at + k] = beside[k]!;
      this.wall[at + k] = wall[k]!;
    }
    this.at[a] = this.at[b] = this.at[c] = id;
  }

  private relink(id: number, from: number, to: number) {
    if (id < 0) return;
    for (let k = 3 * id; k < 3 * id + 3; k++)
      if (this.beside[k] === from) {
        this.beside[k] = to;
        return;
      }
  }

  corner(id: number, k: number): number {
    return this.t[3 * id + (k % 3)]!;
  }
  /** The corner across from a side, and the two at it. */
  corners([id, k]: Side): Three {
    return [this.corner(id, k), this.corner(id, k + 1), this.corner(id, k + 2)];
  }
  private p(i: number): P2 {
    return this.x[i]!;
  }
  /** What is behind the side across from corner `k`, and whether that is of a loop. */
  private behind(id: number, k: number): [number, boolean] {
    const at = 3 * id + (k % 3);
    return [this.beside[at]!, this.wall[at]!];
  }

  /** What lies on the other side: the triangle, and its corner across from the side. */
  across([id, k]: Side): Side | null {
    const other = this.beside[3 * id + k]!;
    if (other < 0) return null;
    const b = this.corner(id, k + 1);
    return [other, [0, 1, 2].find((j) => this.corner(other, j + 2) === b)!];
  }

  /** The two triangles on a side get the other diagonal of their four corners. */
  flip([one, i]: Side) {
    const [two, j] = this.across([one, i])!;
    const [a, b, c] = this.corners([one, i]);
    const d = this.corner(two, j);
    const [nca, wca] = this.behind(one, i + 1);
    const [nab, wab] = this.behind(one, i + 2);
    const [nbd, wbd] = this.behind(two, j + 1);
    const [ndc, wdc] = this.behind(two, j + 2);
    this.set(one, [a, b, d], [nbd, two, nab], [wbd, false, wab]);
    this.set(two, [d, c, a], [nca, one, ndc], [wca, false, wdc]);
    this.relink(nbd, two, one);
    this.relink(nca, one, two);
  }

  private four(side: Side): [P2, P2, P2, P2] {
    const [a, b, c] = this.corners(side);
    const d = this.corner(...this.across(side)!);
    return [this.p(a), this.p(b), this.p(c), this.p(d)];
  }

  /** Whether the four corners at a side have another diagonal inside them. */
  convex(side: Side): boolean {
    const [a, b, c, d] = this.four(side);
    return orient(a, b, d) > 0 && orient(a, d, c) > 0;
  }

  /** Whether a point on a side, but for rounding, makes four triangles there. */
  divisible(side: Side, p: P2): boolean {
    const [a, b, c, d] = this.four(side);
    return (
      orient(a, b, p) > 0 &&
      orient(a, p, c) > 0 &&
      orient(d, c, p) > 0 &&
      orient(d, p, b) > 0
    );
  }

  /** Flips from the sides given outwards until no circle holds the point behind it. */
  settle(sides: Side[]) {
    const waiting = sides.map((side) => this.ends(side));
    while (waiting.length) {
      const side = this.side(...waiting.pop()!);
      if (!side || this.wall[3 * side[0] + side[1]]) continue;
      const other = this.across(side);
      if (!other || !inCircle(...this.four(side)) || !this.convex(side))
        continue;
      const [a, b, c] = this.corners(side);
      const d = this.corner(...other);
      this.flip(side);
      waiting.push([a, b], [b, d], [d, c], [c, a]);
    }
  }

  ends([id, k]: Side): [number, number] {
    return [this.corner(id, k + 1), this.corner(id, k + 2)];
  }
  /** Whether a side is inside the region and may go. */
  free([id, k]: Side): boolean {
    return this.within[id]! && !this.wall[3 * id + k];
  }
  /** The points that sides go to from a point inside the region. */
  around(a: number): number[] {
    const out: number[] = [];
    this.fan(a, (id, k) => {
      out.push(this.corner(id, k + 1));
      return false;
    });
    return out;
  }

  /** Goes by every triangle at a point, with the place of the point in it, until one will do. */
  private fan(a: number, will: (id: number, k: number) => boolean) {
    const start = this.at[a]!;
    for (let way = 1; way <= 2; way++) {
      let id = start;
      do {
        const at = 3 * id;
        const k = this.t[at] === a ? 0 : this.t[at + 1] === a ? 1 : 2;
        if ((way === 1 || id !== start) && will(id, k)) return;
        id = this.beside[at + ((k + way) % 3)]!;
      } while (id >= 0 && id !== start);
      if (id === start) return;
    }
  }

  /**
   * The side from a to b, seen from a triangle that has it. It is looked for around both
   * in turn: one of them may have thousands of triangles.
   */
  side(a: number, b: number): Side | null {
    const walk = [a, b].map((own, e) => ({
      own,
      other: e ? a : b,
      start: this.at[own]!,
      id: this.at[own]!,
      way: 1,
    }));
    for (;;)
      for (const w of walk) {
        const at = 3 * w.id;
        const k = this.t[at] === w.own ? 0 : this.t[at + 1] === w.own ? 1 : 2;
        const [next, over] = [(k + 1) % 3, (k + 2) % 3];
        if (this.t[at + next] === w.other) return [w.id, over];
        if (this.t[at + over] === w.other) return [w.id, next];
        w.id = this.beside[at + (w.way === 1 ? next : over)]!;
        if (w.id < 0 && w.way === 1) {
          // At the rim of it all: from the start the other way.
          w.way = 2;
          const from = 3 * w.start;
          const j =
            this.t[from] === w.own ? 0 : this.t[from + 1] === w.own ? 1 : 2;
          w.id = this.beside[from + ((j + 2) % 3)]!;
        }
        if (w.id < 0 || w.id === w.start) return null;
      }
  }

  /** Puts point `i` in, wherever it is. */
  insert(i: number) {
    const p = this.p(i);
    let id = this.last;
    let on: number[] = [];
    const seen = (at: number) =>
      [0, 1, 2].map((k) =>
        orient(
          this.p(this.corner(at, k + 1)),
          this.p(this.corner(at, k + 2)),
          p,
        ),
      );
    for (let step = 0; ; step++) {
      // Rounding cannot make a walk between Delaunay triangles go round, but
      // the search of them all is there if it does.
      if (step > this.t.length) {
        id = this.within.findIndex((_, at) => seen(at).every((s) => s >= 0));
        if (id < 0) throw new Crossing();
      }
      const s = seen(id);
      const out = s.findIndex((v) => v < 0);
      if (out >= 0) {
        id = this.beside[3 * id + out]!;
        if (id < 0) throw new Crossing();
        continue;
      }
      on = [0, 1, 2].filter((k) => s[k] === 0);
      break;
    }
    if (on.length > 1) throw new Crossing();
    if (on.length === 1) this.divide([id, on[0]!], i);
    else {
      const [a, b, c] = this.corners([id, 0]);
      const [na, nb, nc] = [0, 1, 2].map(
        (k) => this.beside[3 * id + k]!,
      ) as Three;
      const two = this.within.length;
      this.add([b, c, i], [two + 1, id, na]);
      this.add([c, a, i], [id, two, nb]);
      this.set(id, [a, b, i], [two, two + 1, nc], [false, false, false]);
      this.relink(na, id, two);
      this.relink(nb, id, two + 1);
      this.settle([
        [id, 2],
        [two, 2],
        [two + 1, 2],
      ]);
    }
    this.last = this.at[i]!;
  }

  /** Puts point `i` on a side, between the four corners about it. */
  divide(side: Side, i: number) {
    const [one, k] = side;
    const other = this.across(side);
    if (!other) throw new Crossing();
    const [two, j] = other;
    const [a, b, c] = this.corners(side);
    const d = this.corner(two, j);
    const [nca, wca] = this.behind(one, k + 1);
    const [nab, wab] = this.behind(one, k + 2);
    const [nbd, wbd] = this.behind(two, j + 1);
    const [ndc, wdc] = this.behind(two, j + 2);
    const three = this.within.length;
    const four = three + 1;
    const within = this.within[one];
    this.add([a, i, c], [two, nca, one], [false, wca, false], within);
    this.add([d, i, b], [one, nbd, two], [false, wbd, false], within);
    this.set(one, [a, b, i], [four, three, nab], [false, false, wab]);
    this.set(two, [d, c, i], [three, four, ndc], [false, false, wdc]);
    this.relink(nca, one, three);
    this.relink(nbd, two, four);
    this.settle([
      [one, 2],
      [three, 1],
      [two, 2],
      [four, 1],
    ]);
  }

  /** Makes a–b a side of two triangles and keeps it. */
  build(a: number, b: number) {
    let side = this.side(a, b);
    if (!side) {
      this.clear(a, b);
      side = this.side(a, b);
      if (!side) throw new Crossing();
    }
    const other = this.across(side);
    // Two loops along one side leave no face between them.
    if (this.wall[3 * side[0] + side[1]] || !other) throw new Crossing();
    this.wall[3 * side[0] + side[1]] = true;
    this.wall[3 * other[0] + other[1]] = true;
  }

  /** Flips away what crosses a–b. */
  private clear(a: number, b: number) {
    const [pa, pb] = [this.p(a), this.p(b)];
    let first: Side | null = null;
    this.fan(a, (id, k) => {
      const right = orient(pa, pb, this.p(this.corner(id, k + 1)));
      const left = orient(pa, pb, this.p(this.corner(id, k + 2)));
      if (right < 0 && left > 0) first = [id, k];
      return first !== null;
    });
    if (!first) throw new Crossing();
    let at: Side = first;
    const crossing: [number, number][] = [];
    for (;;) {
      if (this.wall[3 * at[0] + at[1]]) throw new Crossing();
      crossing.push(this.ends(at));
      const next = this.across(at);
      if (!next) throw new Crossing();
      const d = this.corner(...next);
      if (d === b) break;
      const s = orient(pa, pb, this.p(d));
      if (s === 0) throw new Crossing();
      // On to the side between d and the end that is over there.
      const [id, j] = next;
      at = [id, (j + (s > 0 ? 1 : 2)) % 3];
    }
    let patience = 20 * crossing.length * crossing.length + 100;
    while (crossing.length) {
      const [p, q] = crossing.shift()!;
      if (patience-- < 0) throw new Crossing();
      const side = this.side(p, q)!;
      if (!this.convex(side)) {
        crossing.push([p, q]);
        continue;
      }
      const c = this.corner(...side);
      const d = this.corner(...this.across(side)!);
      this.flip(side);
      const [sc, sd] = [c, d].map((i) =>
        i === a || i === b ? 0 : orient(pa, pb, this.p(i)),
      );
      if (sc! * sd! < 0) crossing.push([c, d]);
    }
  }

  /** Marks what an odd number of loops goes around. */
  fill() {
    const known = new Set<number>([this.at[0]!]);
    const waiting = [...known];
    while (waiting.length) {
      const id = waiting.pop()!;
      for (let k = 0; k < 3; k++) {
        const other = this.beside[3 * id + k]!;
        if (other < 0 || known.has(other)) continue;
        this.within[other] = this.within[id] !== this.wall[3 * id + k];
        known.add(other);
        waiting.push(other);
      }
    }
  }

  /** The sides inside the region, each once. */
  *inner(): Generator<Side> {
    for (let id = 0; id < this.within.length; id++) {
      if (!this.within[id]) continue;
      for (let k = 0; k < 3; k++) {
        const at = 3 * id + k;
        if (!this.wall[at] && this.beside[at]! > id) yield [id, k];
      }
    }
  }

  /** Those inside the region, by the numbers of the points given. */
  triangles(): Three[] {
    return this.within.flatMap((within, id) =>
      within ? [this.corners([id, 0]).map((i) => i - 3) as Three] : [],
    );
  }
}

const middle = (p: P2, q: P2): P2 => [(p[0] + q[0]) / 2, (p[1] + q[1]) / 2];

type Ends = [number, number];

/** Divides the sides that the surface turns too far along, the worst first. */
function refine(net: Net, curved: Curved) {
  const turn = (a: number, b: number) =>
    curved.turn(a - 3, b - 3, middle(net.x[a]!, net.x[b]!));
  let left = curved.most;
  let fresh: Ends[] = [...net.inner()].map((side) => net.ends(side));
  for (let round = 0; round < 40 && fresh.length; round++) {
    const far = fresh
      .map(([a, b]) => ({ a, b, by: turn(a, b) }))
      .filter(({ by }) => by > 1)
      .sort((p, q) => q.by - p.by || p.a - q.a || p.b - q.b);
    fresh = [];
    for (const { a, b, by } of far) {
      const side = net.side(a, b);
      if (!side || !net.free(side)) continue;
      const [c, d] = [net.corner(...side), net.corner(...net.across(side)!)];
      if (net.convex(side) && turn(c, d) <= Math.min(1, 0.6 * by)) {
        net.flip(side);
        continue;
      }
      const at = middle(net.x[a]!, net.x[b]!);
      if (!net.divisible(side, at)) continue;
      if (left <= 0) throw new TooMany();
      net.x.push(at);
      curved.add(at);
      const i = net.x.length - 1;
      net.divide(side, i);
      left--;
      // What the new point changed all ends at it.
      for (const other of net.around(i)) fresh.push([i, other]);
    }
  }
}

/** Of two diagonals the one whose triangles lie closer to the surface. */
function smooth(net: Net, curved: Curved) {
  const off = (a: number, b: number, c: number) =>
    curved.off(a - 3, b - 3, c - 3);
  let waiting: Ends[] = [...net.inner()].map((side) => net.ends(side));
  for (let round = 0; round < 8 && waiting.length; round++) {
    const next: Ends[] = [];
    for (const ends of waiting) {
      const side = net.side(...ends);
      if (!side || !net.free(side)) continue;
      const [a, b, c] = net.corners(side);
      const d = net.corner(...net.across(side)!);
      const now = Math.max(off(a, b, c), off(d, c, b));
      if (now < 1e-4 || !net.convex(side)) continue;
      if (Math.max(off(a, b, d), off(d, c, a)) < 0.8 * now) {
        net.flip(side);
        next.push([a, b], [b, d], [d, c], [c, a]);
      }
    }
    waiting = next;
  }
}

/**
 * In rounds, each of about twice as many as the one before and as if drawn by lot: put in one
 * after another, each point of a circle or of a comb turns all that is in it.
 */
function spread(all: number[]): number[] {
  const rounds: number[][] = [];
  all.forEach((point, i) => {
    let lot = Math.imul(i ^ (i >>> 16), 0x45d9f3b);
    lot = Math.imul(lot ^ (lot >>> 16), 0x45d9f3b);
    (rounds[Math.clz32(lot ^ (lot >>> 16))] ??= []).push(point);
  });
  return rounds.reverse().flat();
}

/**
 * The region that an odd number of `loops` goes around, in triangles that run
 * counterclockwise. The loops name their points by number and do not repeat the first
 * one; `inner` are points inside. A curved face adds points behind the ones given.
 */
export function triangulate(
  points: P2[],
  loops: number[][],
  inner: number[] = [],
  curved?: Curved,
): [number, number, number][] {
  const net = new Net(points);
  for (const i of spread([...new Set([...loops.flat(), ...inner])]))
    net.insert(i + 3);
  for (const loop of loops)
    loop.forEach((a, i) => net.build(a + 3, loop[(i + 1) % loop.length]! + 3));
  net.fill();
  net.settle([...net.inner()]);
  if (curved) {
    refine(net, curved);
    smooth(net, curved);
  }
  return net.triangles();
}
