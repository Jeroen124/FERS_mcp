// B-splines of a STEP file, rational or not: points and slopes of a curve and of
// a surface.

import type { V3 } from "~/lib/ifc/types";

/** Poles with their weight, already multiplied by it: x·w, y·w, z·w, w. */
export type Pole = [number, number, number, number];

/** No CAD program writes a higher one, and the work grows with its square. */
const MOST_DEGREE = 60;

/**
 * Every knot of a B-spline, as often as its multiplicity says: those in the file, or the
 * ones that a uniform, a quasi-uniform and a Bézier curve leave unsaid. Nothing where they
 * do not fit so many poles of that degree.
 */
export function knotsOf(
  type: string,
  poles: number,
  degree: number,
  given?: { knots: number[]; mults: number[] },
): number[] | null {
  const count = poles + degree + 1;
  if (!(degree >= 1 && degree <= MOST_DEGREE && degree < poles)) return null;
  if (!Number.isInteger(degree)) return null;
  let all: number[];
  if (given) {
    const { knots, mults } = given;
    const times = knots.map((_, i) => mults[i] ?? 1);
    if (times.reduce((sum, n) => sum + n, 0) !== count) return null;
    if (times.some((n) => !(n >= 0) || !Number.isInteger(n))) return null;
    all = knots.flatMap((k, i) => Array.from({ length: times[i]! }, () => k));
  } else all = impliedKnots(type, poles, degree);
  const runs =
    all.length === count &&
    all.every((k, i) => Number.isFinite(k) && (!i || k >= all[i - 1]!));
  return runs && all[poles]! > all[degree]! ? all : null;
}

function impliedKnots(type: string, poles: number, degree: number): number[] {
  if (type.startsWith("BEZIER")) {
    const pieces = Math.round((poles - 1) / degree);
    return [
      0,
      ...Array.from({ length: pieces + 1 }, (_, i) =>
        Array.from({ length: degree }, () => i),
      ).flat(),
      pieces,
    ];
  }
  const count = poles + degree + 1;
  if (type.startsWith("QUASI_UNIFORM"))
    return Array.from({ length: count }, (_, i) =>
      Math.min(Math.max(i - degree, 0), poles - degree),
    );
  return Array.from({ length: count }, (_, i) => i - degree);
}

/** The span of `t`: knots[i] ≤ t < knots[i + 1], the last one closed. */
function span(knots: number[], degree: number, count: number, t: number) {
  let lo = degree;
  let hi = count;
  if (t >= knots[hi]!) {
    let i = count - 1;
    while (i > degree && knots[i]! >= knots[count]!) i--;
    return i;
  }
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (t < knots[mid]!) hi = mid;
    else lo = mid;
  }
  return lo;
}

/** The basis functions that are not zero in span `i`, and their slopes. */
function basis(knots: number[], degree: number, i: number, t: number) {
  const n = [1];
  const left: number[] = [0];
  const right: number[] = [0];
  let lower = [1];
  for (let j = 1; j <= degree; j++) {
    left[j] = t - knots[i + 1 - j]!;
    right[j] = knots[i + j]! - t;
    if (j === degree) lower = [...n];
    let saved = 0;
    for (let r = 0; r < j; r++) {
      const width = right[r + 1]! + left[j - r]!;
      const f = width === 0 ? 0 : n[r]! / width;
      n[r] = saved + right[r + 1]! * f;
      saved = left[j - r]! * f;
    }
    n[j] = saved;
  }
  const d = Array.from({ length: degree + 1 }, () => 0);
  for (let r = 0; r < degree; r++) {
    const width = knots[i + r + 1]! - knots[i + r + 1 - degree]!;
    const f = width === 0 ? 0 : (degree * lower[r]!) / width;
    d[r]! -= f;
    d[r + 1]! += f;
  }
  return { n, d };
}

const zero = (): Pole => [0, 0, 0, 0];
const addTo = (a: Pole, b: Pole, f: number) => {
  a[0] += b[0] * f;
  a[1] += b[1] * f;
  a[2] += b[2] * f;
  a[3] += b[3] * f;
};
const point = (h: Pole): V3 => [h[0] / h[3], h[1] / h[3], h[2] / h[3]];
/** The slope of h/w, from the slope of h. */
const slope = (h: Pole, dh: Pole, p: V3): V3 => [
  (dh[0] - p[0] * dh[3]) / h[3],
  (dh[1] - p[1] * dh[3]) / h[3],
  (dh[2] - p[2] * dh[3]) / h[3],
];

export class SplineCurve {
  readonly from: number;
  readonly to: number;
  constructor(
    readonly degree: number,
    readonly poles: Pole[],
    readonly knots: number[],
  ) {
    this.from = knots[degree]!;
    this.to = knots[poles.length]!;
  }

  at(t: number): V3 {
    return this.withSlope(t)[0];
  }

  withSlope(t: number): [V3, V3] {
    const i = span(this.knots, this.degree, this.poles.length, t);
    const { n, d } = basis(this.knots, this.degree, i, t);
    const h = zero();
    const dh = zero();
    for (let r = 0; r <= this.degree; r++) {
      const pole = this.poles[i - this.degree + r]!;
      addTo(h, pole, n[r]!);
      addTo(dh, pole, d[r]!);
    }
    const p = point(h);
    return [p, slope(h, dh, p)];
  }
}

export class SplineSurface {
  readonly u: [number, number];
  readonly v: [number, number];
  constructor(
    readonly degrees: [number, number],
    /** A row per place along u, and in it a pole per place along v. */
    readonly poles: Pole[][],
    readonly knots: [number[], number[]],
  ) {
    const [p, q] = degrees;
    this.u = [knots[0][p]!, knots[0][poles.length]!];
    this.v = [knots[1][q]!, knots[1][poles[0]!.length]!];
  }

  at(u: number, v: number): V3 {
    return this.withSlopes(u, v)[0];
  }

  withSlopes(u: number, v: number): [V3, V3, V3] {
    const [p, q] = this.degrees;
    const i = span(this.knots[0], p, this.poles.length, u);
    const j = span(this.knots[1], q, this.poles[0]!.length, v);
    const a = basis(this.knots[0], p, i, u);
    const b = basis(this.knots[1], q, j, v);
    const h = zero();
    const hu = zero();
    const hv = zero();
    for (let r = 0; r <= p; r++) {
      const row = this.poles[i - p + r]!;
      for (let s = 0; s <= q; s++) {
        const pole = row[j - q + s]!;
        addTo(h, pole, a.n[r]! * b.n[s]!);
        addTo(hu, pole, a.d[r]! * b.n[s]!);
        addTo(hv, pole, a.n[r]! * b.d[s]!);
      }
    }
    const x = point(h);
    return [x, slope(h, hu, x), slope(h, hv, x)];
  }

  /** The same surface with u and v changed places. */
  turned(): SplineSurface {
    const rows = this.poles[0]!.map((_, j) => this.poles.map((row) => row[j]!));
    return new SplineSurface([this.degrees[1], this.degrees[0]], rows, [
      this.knots[1],
      this.knots[0],
    ]);
  }
}
