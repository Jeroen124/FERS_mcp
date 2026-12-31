/**
 * Exact Euler–Bernoulli solution of a single prismatic span, by singularity
 * (Macaulay) functions.
 *
 * One code path covers every load the tool offers — point forces, couples and
 * linearly varying line loads over any part of the span — and every classical
 * end: fixed, pinned, free, or held against translation by a rotational spring.
 * The cantilever is just A = fixed, B = free; the other beam pages can move
 * onto this solver without a new branch per case.
 *
 * Conventions (the ENGINE convention, not the UI's): x runs from end A to end B,
 * y is up, forces and line loads are positive UP, couples positive
 * COUNTER-CLOCKWISE, the bending moment M positive SAGGING, V = dM/dx, and
 * EI·v″ = M. The UI's down-positive loads are flipped in `toolState.toProblem`.
 *
 * Unknowns are the left-end reactions R_A (up) and M_A (CCW couple the support
 * puts on the beam) plus the two integration constants:
 *
 *   V(x)   = R_A + V_L(x)
 *   M(x)   = R_A·x − M_A + M_L(x)
 *   EIθ(x) = R_A·x²/2 − M_A·x + Θ_L(x) + C₁
 *   EIv(x) = R_A·x³/6 − M_A·x²/2 + Y_L(x) + C₁·x + C₂
 *
 * where V_L…Y_L are the load terms. Two boundary rows per end give a 4×4
 * system. Rows at B are evaluated at L⁺, i.e. a load exactly at the free end is
 * included — "V(L⁺) = 0" is what makes a tip load reach the support.
 *
 * A continuous beam adds one unknown and one row per interior support: its
 * reaction R_i enters every expression as a point force at x_i, and the row is
 * v(x_i) = 0. Nothing else changes, so the single span stays the n = 0 case of
 * the same system.
 *
 * Integer powers are written as products on purpose. This module runs during
 * server rendering AND in the browser, and `**` / `Math.pow` are not required
 * to be correctly rounded: one ulp of disagreement prints a different number
 * and React discards the server HTML. A test greps this file for both.
 */

export type EndKind = "fixed" | "pinned" | "free" | "spring";

export interface EndSupport {
  kind: EndKind;
  /** Rotational stiffness [N·m/rad] for "spring"; the end is held against translation. */
  k?: number;
}

export type BeamLoad =
  | { kind: "point"; x: number; F: number }
  | { kind: "moment"; x: number; C: number }
  | { kind: "line"; x1: number; x2: number; q1: number; q2: number };

export interface BeamProblem {
  /** Span [m]. */
  L: number;
  /** Bending stiffness [N·m²]. */
  EI: number;
  A: EndSupport;
  B: EndSupport;
  loads: readonly BeamLoad[];
  /** Interior simple supports: positions from A [m], inside (0, L), ascending. */
  supports?: readonly number[];
}

export interface BeamState {
  /** Shear [N], Σ upward force left of the cut. */
  V: number;
  /** Bending moment [N·m], sagging positive. */
  M: number;
  /** Slope [rad], counter-clockwise positive. */
  theta: number;
  /** Deflection [m], upward positive. */
  v: number;
}

export interface BeamStation extends BeamState {
  x: number;
}

export interface ExtremePoint {
  value: number;
  x: number;
}

export interface Extreme {
  max: ExtremePoint;
  min: ExtremePoint;
  absMax: ExtremePoint;
}

export interface EndReaction {
  /** Upward force the support puts on the beam [N]. */
  V: number;
  /** Counter-clockwise couple the support puts on the beam [N·m]. */
  M: number;
}

export interface SupportReaction {
  x: number;
  /** Upward force the support puts on the beam [N]. */
  V: number;
}

export interface SpanDeflection {
  /** The span runs from x1 to x2 [m]. */
  x1: number;
  x2: number;
  /** Largest |v| within it, with its sign and position. */
  peak: ExtremePoint;
}

export interface BeamSolution {
  problem: BeamProblem;
  /** `supports` follows `problem.supports`; empty for a single span. */
  reactions: {
    A: EndReaction;
    B: EndReaction;
    supports: readonly SupportReaction[];
  };
  /** "right" (default) includes a point load or couple sitting exactly at x. */
  at(x: number, side?: "left" | "right"): BeamState;
  /** Distributed load intensity at x [N/m], up positive. */
  lineLoadAt(x: number): number;
  breakpoints: readonly number[];
  extremes: { V: Extreme; M: Extreme; theta: Extreme; v: Extreme };
  /** One entry per span between supports; a single span has one. */
  spans: readonly SpanDeflection[];
  /** About `stations` points; a jump in V or M shows as two stations at one x. */
  sample(stations?: number): BeamStation[];
}

export class BeamSolveError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "BeamSolveError";
  }
}

/** ⟨x − a⟩ⁿ. `inclusive` decides the n = 0 step at x = a (true: x⁺, false: x⁻). */
function mac(x: number, a: number, n: number, inclusive: boolean): number {
  const d = x - a;
  if (d < 0) return 0;
  if (n === 0) return d > 0 || inclusive ? 1 : 0;
  let r = d;
  for (let i = 1; i < n; i++) r *= d;
  return r;
}

interface LoadTerms {
  V: number;
  M: number;
  T: number; // ∫M  (EIθ without the reaction/constant part)
  Y: number; // ∫∫M (EIv  without the reaction/constant part)
}

function loadTerms(
  loads: readonly BeamLoad[],
  x: number,
  inclusive: boolean,
): LoadTerms {
  let V = 0;
  let M = 0;
  let T = 0;
  let Y = 0;
  for (const ld of loads) {
    if (ld.kind === "point") {
      const { F } = ld;
      V += F * mac(x, ld.x, 0, inclusive);
      M += F * mac(x, ld.x, 1, inclusive);
      T += (F * mac(x, ld.x, 2, inclusive)) / 2;
      Y += (F * mac(x, ld.x, 3, inclusive)) / 6;
    } else if (ld.kind === "moment") {
      const { C } = ld;
      M -= C * mac(x, ld.x, 0, inclusive);
      T -= C * mac(x, ld.x, 1, inclusive);
      Y -= (C * mac(x, ld.x, 2, inclusive)) / 2;
    } else {
      const { x1, x2, q1, q2 } = ld;
      if (!(x2 > x1)) continue;
      const k = (q2 - q1) / (x2 - x1);
      const a = (n: number) => mac(x, x1, n, inclusive);
      const b = (n: number) => mac(x, x2, n, inclusive);
      V += q1 * a(1) + (k * a(2)) / 2 - q2 * b(1) - (k * b(2)) / 2;
      M += (q1 * a(2)) / 2 + (k * a(3)) / 6 - (q2 * b(2)) / 2 - (k * b(3)) / 6;
      T +=
        (q1 * a(3)) / 6 + (k * a(4)) / 24 - (q2 * b(3)) / 6 - (k * b(4)) / 24;
      Y +=
        (q1 * a(4)) / 24 +
        (k * a(5)) / 120 -
        (q2 * b(4)) / 24 -
        (k * b(5)) / 120;
    }
  }
  return { V, M, T, Y };
}

/** Gaussian elimination with partial pivoting; throws on a singular system. */
function solveLinear(Ain: number[][], bin: number[]): number[] {
  const n = bin.length;
  const A = Ain.map((r) => r.slice());
  const b = bin.slice();
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++)
      if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    if (Math.abs(A[p][c]) < 1e-12) {
      throw new BeamSolveError(
        "This beam is a mechanism: the supports cannot hold it in place.",
      );
    }
    [A[c], A[p]] = [A[p], A[c]];
    [b[c], b[p]] = [b[p], b[c]];
    for (let r = c + 1; r < n; r++) {
      const f = A[r][c] / A[c][c];
      if (f === 0) continue;
      for (let k = c; k < n; k++) A[r][k] -= f * A[c][k];
      b[r] -= f * b[c];
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = b[r];
    for (let k = r + 1; k < n; k++) s -= A[r][k] * x[k];
    x[r] = s / A[r][r];
  }
  return x;
}

const EMPTY: ExtremePoint = { value: 0, x: 0 };

function track(): {
  push: (value: number, x: number) => void;
  result: () => Extreme;
} {
  let max: ExtremePoint | null = null;
  let min: ExtremePoint | null = null;
  return {
    push(value, x) {
      if (!Number.isFinite(value)) return;
      // A later point has to beat the first by more than rounding: equal
      // peaks in two spans report the first, where a reader looks first.
      const eps = 1e-12 * Math.abs(value);
      if (!max || value > max.value + eps) max = { value, x };
      if (!min || value < min.value - eps) min = { value, x };
    },
    result() {
      const hi = max ?? EMPTY;
      const lo = min ?? EMPTY;
      // Ties go to the positive side, so a symmetric diagram reports its peak
      // where a reader would look first.
      const absMax = Math.abs(lo.value) > Math.abs(hi.value) ? lo : hi;
      return { max: hi, min: lo, absMax };
    },
  };
}

/**
 * Roots of f on (a, b) by sign change over `n` probes, then bisection. The ends
 * are read from inside the segment, so a jump sitting on a breakpoint (a point
 * load in V, a couple in M) cannot fake a sign change.
 */
function rootsIn(
  f: (x: number, side: "left" | "right") => number,
  a: number,
  b: number,
  n: number,
): number[] {
  const out: number[] = [];
  const h = (b - a) / n;
  let x0 = a;
  let f0 = f(a, "right");
  for (let i = 1; i <= n; i++) {
    const x1 = i === n ? b : a + h * i;
    const f1 = f(x1, i === n ? "left" : "right");
    if (f0 === 0 && i > 1) out.push(x0);
    else if (f0 * f1 < 0) {
      let lo = x0;
      let hi = x1;
      let flo = f0;
      for (let it = 0; it < 80 && hi - lo > 1e-13 * (b - a + 1); it++) {
        const mid = (lo + hi) / 2;
        const fm = f(mid, "right");
        if (fm === 0) {
          lo = hi = mid;
          break;
        }
        if (flo * fm < 0) hi = mid;
        else {
          lo = mid;
          flo = fm;
        }
      }
      out.push((lo + hi) / 2);
    }
    x0 = x1;
    f0 = f1;
  }
  return out;
}

export function solveBeam(problem: BeamProblem): BeamSolution {
  const { L, EI, A, B, loads } = problem;
  if (!(L > 0) || !(EI > 0) || !Number.isFinite(L) || !Number.isFinite(EI)) {
    throw new BeamSolveError("Span and bending stiffness must be positive.");
  }
  const xs = problem.supports ?? [];
  for (let i = 0; i < xs.length; i++) {
    const lo = i === 0 ? 0 : xs[i - 1];
    if (!(xs[i] > lo) || !(xs[i] < L)) {
      throw new BeamSolveError(
        "Interior supports must lie between the ends, in order.",
      );
    }
  }

  const LL = L * L;
  const LLL = LL * L;
  const end = loadTerms(loads, L, true);

  // Rows over z = [R_A, M_A, C1, C2, R_1 … R_n]; right-hand side alongside.
  // `tail(n)` is what the interior reactions add at L⁺ to the n-th integral
  // of the shear: 1, (L − x_i), (L − x_i)²/2, (L − x_i)³/6.
  const rows: number[][] = [];
  const rhs: number[] = [];
  const row = (coeffs: number[], value: number, extra?: number[]) => {
    rows.push([...coeffs, ...(extra ?? xs.map(() => 0))]);
    rhs.push(value);
  };
  const tail = (n: 0 | 1 | 2 | 3): number[] =>
    xs.map((x) => {
      const d = L - x;
      if (n === 0) return 1;
      if (n === 1) return d;
      if (n === 2) return (d * d) / 2;
      return (d * d * d) / 6;
    });

  switch (A.kind) {
    case "fixed":
      row([0, 0, 1, 0], 0);
      row([0, 0, 0, 1], 0);
      break;
    case "pinned":
      row([0, 0, 0, 1], 0);
      row([0, 1, 0, 0], 0);
      break;
    case "free":
      row([1, 0, 0, 0], 0);
      row([0, 1, 0, 0], 0);
      break;
    case "spring": {
      const kappa = (A.k ?? 0) / EI;
      row([0, 0, 0, 1], 0);
      // M_A = −k·θ(0): the spring resists the end's rotation.
      row([0, 1, kappa, 0], 0);
      break;
    }
  }

  const vRow = (): void => row([LLL / 6, -LL / 2, L, 1], -end.Y, tail(3));
  const mRow = (): void => row([L, -1, 0, 0], -end.M, tail(1));

  switch (B.kind) {
    case "free":
      row([1, 0, 0, 0], -end.V, tail(0));
      mRow();
      break;
    case "pinned":
      vRow();
      mRow();
      break;
    case "fixed":
      vRow();
      row([LL / 2, -L, 1, 0], -end.T, tail(2));
      break;
    case "spring": {
      const kappa = (B.k ?? 0) / EI;
      const t1 = tail(1);
      const t2 = tail(2);
      vRow();
      // M(L⁺) + k·θ(L) = 0 for the couple the spring returns.
      row(
        [L + (kappa * LL) / 2, -1 - kappa * L, kappa, 0],
        -end.M - kappa * end.T,
        t1.map((m, i) => m + kappa * t2[i]),
      );
      break;
    }
  }

  // v(x_j) = 0 at every interior support. A reaction further along the beam
  // has not entered yet, hence the Macaulay bracket on the other reactions.
  for (const xj of xs) {
    const here = loadTerms(loads, xj, true);
    row(
      [(xj * xj * xj) / 6, -(xj * xj) / 2, xj, 1],
      -here.Y,
      xs.map((xi) => mac(xj, xi, 3, true) / 6),
    );
  }

  // Scale columns so every unknown is a moment-sized number, then rows to unit
  // size, before eliminating: R·L, M_A, C1/L and C2/L² are commensurate.
  const colScale = [1 / L, 1, L, LL, ...xs.map(() => 1 / L)];
  const scaled = rows.map((r, i) => {
    const s = r.map((c, j) => c * colScale[j]);
    const m = Math.max(...s.map(Math.abs), 1e-300);
    rhs[i] /= m;
    return s.map((c) => c / m);
  });
  const u = solveLinear(scaled, rhs);
  const RA = u[0] * colScale[0];
  const MA = u[1] * colScale[1];
  const C1 = u[2] * colScale[2];
  const C2 = u[3] * colScale[3];
  const supports: SupportReaction[] = xs.map((x, i) => ({
    x,
    V: u[4 + i] * colScale[4 + i],
  }));
  // From here on an interior reaction is one more point force on the beam.
  const acting: readonly BeamLoad[] = supports.length
    ? [
        ...loads,
        ...supports.map((s): BeamLoad => ({ kind: "point", x: s.x, F: s.V })),
      ]
    : loads;

  const at = (x: number, side: "left" | "right" = "right"): BeamState => {
    const t = loadTerms(acting, x, side === "right");
    const xx = x * x;
    return {
      V: RA + t.V,
      M: RA * x - MA + t.M,
      theta: ((RA * xx) / 2 - MA * x + t.T + C1) / EI,
      v: ((RA * xx * x) / 6 - (MA * xx) / 2 + t.Y + C1 * x + C2) / EI,
    };
  };

  const lineLoadAt = (x: number): number => {
    let q = 0;
    for (const ld of loads) {
      if (ld.kind !== "line" || !(ld.x2 > ld.x1)) continue;
      if (x < ld.x1 || x > ld.x2) continue;
      q += ld.q1 + ((ld.q2 - ld.q1) * (x - ld.x1)) / (ld.x2 - ld.x1);
    }
    return q;
  };

  const tip = at(L, "right");
  const reactions = {
    A: { V: RA, M: MA },
    B: { V: -tip.V, M: tip.M },
    supports,
  };

  const cuts = new Set<number>([0, L, ...xs]);
  for (const ld of loads) {
    if (ld.kind === "line") {
      cuts.add(Math.min(Math.max(ld.x1, 0), L));
      cuts.add(Math.min(Math.max(ld.x2, 0), L));
    } else cuts.add(Math.min(Math.max(ld.x, 0), L));
  }
  const breakpoints = [...cuts].sort((p, q) => p - q);

  // Extremes: segment ends (both sides of every jump) plus interior stationary
  // points, found where each quantity's derivative changes sign.
  const tV = track();
  const tM = track();
  const tT = track();
  const tv = track();
  const ends = [0, ...xs, L];
  const perSpan = ends.slice(0, -1).map(() => track());
  let span = 0;
  const PROBES = 48;
  for (let i = 0; i + 1 < breakpoints.length; i++) {
    const s = breakpoints[i];
    const e = breakpoints[i + 1];
    if (!(e > s)) continue;
    // Supports are breakpoints, so a segment never straddles one.
    while (span + 1 < perSpan.length && s >= ends[span + 1]) span++;
    const tSpan = perSpan[span];
    for (const [x, side] of [
      [s, "right"],
      [e, "left"],
    ] as const) {
      const st = at(x, side);
      tV.push(st.V, x);
      tM.push(st.M, x);
      tT.push(st.theta, x);
      tv.push(st.v, x);
      tSpan.push(st.v, x);
    }
    const mid =
      (fn: (st: BeamState) => number) => (x: number, side: "left" | "right") =>
        fn(at(x, side));
    for (const x of rootsIn((x) => lineLoadAt(x), s, e, PROBES))
      tV.push(at(x).V, x);
    for (const x of rootsIn(
      mid((st) => st.V),
      s,
      e,
      PROBES,
    ))
      tM.push(at(x).M, x);
    for (const x of rootsIn(
      mid((st) => st.M),
      s,
      e,
      PROBES,
    ))
      tT.push(at(x).theta, x);
    for (const x of rootsIn(
      mid((st) => st.theta),
      s,
      e,
      PROBES,
    )) {
      const v = at(x).v;
      tv.push(v, x);
      tSpan.push(v, x);
    }
  }

  const sample = (stations = 96): BeamStation[] => {
    const out: BeamStation[] = [];
    for (let i = 0; i + 1 < breakpoints.length; i++) {
      const s = breakpoints[i];
      const e = breakpoints[i + 1];
      if (!(e > s)) continue;
      // Spread over the span by length, but never fewer than two intervals a
      // segment, so a short load segment still draws its curvature.
      const n = Math.max(2, Math.ceil((stations * (e - s)) / L));
      for (let j = 0; j <= n; j++) {
        const x = j === n ? e : s + ((e - s) * j) / n;
        out.push({ x, ...at(x, j === n ? "left" : "right") });
      }
    }
    return out;
  };

  return {
    problem,
    reactions,
    at,
    lineLoadAt,
    breakpoints,
    extremes: {
      V: tV.result(),
      M: tM.result(),
      theta: tT.result(),
      v: tv.result(),
    },
    spans: perSpan.map((t, i) => ({
      x1: ends[i],
      x2: ends[i + 1],
      peak: t.result().absMax,
    })),
    sample,
  };
}
