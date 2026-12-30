import type { DiagramType } from "~/lib/diagramType";

// Shared helper for turning a member's solver result into a *continuous*
// internal-force series for the force diagrams + the heat-map colour overlay,
// so the two stay identical.
//
// Why a conversion is needed: the solver reports member END forces (nodal
// forces). The start node and the interior `section_forces` are given in one
// convention, but the end-node force is its Newton's-3rd-law opposite — e.g. a
// column in 4000 kN compression reports fx = +4000 at the start (and at every
// section) and −4000 at the end. Plotting those raw makes each element draw a
// `value → −value` segment that doesn't join the next element → a sawtooth,
// most obvious on the constant axial of a finely-meshed member. Negating the
// end node yields the physical internal force, continuous across elements.
//
// Verified against the WASM solver: a simply-supported beam under a central
// point load gives a continuous moment triangle (peak PL/4 on the tension side)
// and a ±P/2 shear step, and a cantilever gives a flat axial line.

export interface LocalForces {
  fx: number;
  fy: number;
  fz: number;
  mx: number;
  my: number;
  mz: number;
}

export interface SectionForcePoint {
  x_frac: number;
  forces: LocalForces;
}

/**
 * Member result as produced at runtime by the WASM solver — it adds local-frame
 * forces and per-section forces on top of the OpenAPI `MemberResult` (these are
 * not yet in the generated types; see the TODO in `MemberDiagrams.tsx`).
 */
export interface MemberForceResult {
  // Since 0.2.48 every force block may be absent when the results were
  // produced with an `AnalysisOptions.result_filter` (e.g. SDK-saved
  // envelope-only output loaded in the viewer).
  start_node_forces?: LocalForces | null;
  end_node_forces?: LocalForces | null;
  local_start_forces?: LocalForces | null;
  local_end_forces?: LocalForces | null;
  section_forces?: SectionForcePoint[] | null;
  /**
   * Solver ≥ 0.2.38: a ready-to-plot continuous internal-force series along the
   * member (`local_start_forces`, then `section_forces`, then the negated
   * `local_end_forces`). When present we use it directly; otherwise we
   * reconstruct it from the node/section forces (see `memberInternalForceSeries`).
   */
  internal_force_series?: SectionForcePoint[] | null;
  local_maximums?: LocalForces | null;
  local_minimums?: LocalForces | null;
}

/** A point on an internal-force diagram: `t` in [0,1] along the member. */
export interface DiagramPoint {
  t: number;
  value: number;
}

const FORCE_COMPONENT: Partial<Record<DiagramType, keyof LocalForces>> = {
  N: "fx",
  Vy: "fy",
  Vz: "fz",
  T: "mx",
  My: "my",
  Mz: "mz",
};

/** True for the internal-force diagram types (N, Vy, Vz, T, My, Mz). */
export function isForceDiagram(type: DiagramType): boolean {
  return type in FORCE_COMPONENT;
}

/** The local-force component a diagram type plots (0 for non-force types). */
export function pickForceComponent(f: LocalForces, type: DiagramType): number {
  const key = FORCE_COMPONENT[type];
  return key ? f[key] : 0;
}

/**
 * Continuous internal-force series along the member, `t` from 0 (start) to 1
 * (end). Start and section values are taken as reported; the end value is
 * negated so adjacent elements line up (see file header).
 */
export function memberInternalForceSeries(
  mr: MemberForceResult,
  type: DiagramType,
): DiagramPoint[] {
  // Solver ≥ 0.2.38 ships a ready-to-plot continuous series (end already
  // negated). Prefer it — it also carries the corrected corotational local
  // frame, so the moment no longer splits across My/Mz on a meshed member.
  if (mr.internal_force_series && mr.internal_force_series.length > 0) {
    return mr.internal_force_series.map((sf) => ({
      t: sf.x_frac,
      value: pickForceComponent(sf.forces, type),
    }));
  }
  // Fallback for older solver output: start + interior sections as reported,
  // end node negated (Newton's-3rd-law opposite → internal-force convention).
  const s = mr.local_start_forces ?? mr.start_node_forces;
  const e = mr.local_end_forces ?? mr.end_node_forces;
  if (!s || !e) return []; // blocks stripped by result_filter — no diagram
  return [
    { t: 0, value: pickForceComponent(s, type) },
    ...(mr.section_forces ?? []).map((sf) => ({
      t: sf.x_frac,
      value: pickForceComponent(sf.forces, type),
    })),
    { t: 1, value: -pickForceComponent(e, type) },
  ];
}

/**
 * The diagram as Studio draws it: on its curve between the engine's stations,
 * up to the engine's own maximum and minimum, where memberInternalForceSeries
 * gives the stations. An envelope that one result governs is drawn as that one.
 */
export function memberDiagramCurve(
  mr: MemberForceResult,
  type: DiagramType,
): DiagramPoint[] {
  return drawn(forceLine(governingAlone(mr, type) ?? mr, type));
}

/** The curve through a diagram's stations where only those are known. */
export function diagramCurve(points: DiagramPoint[]): DiagramPoint[] {
  return drawn(
    piecesOf(points).flatMap((p) => oneCurve(p, 3) ?? straightLine(p)),
  );
}

/** Steps drawn from one station to the next. */
const DRAWN_STEPS = 4;

function drawn(line: Stretch[]): DiagramPoint[] {
  const out: DiagramPoint[] = [];
  for (const { from, to, c } of line) {
    if (out[out.length - 1] !== from) out.push(from);
    if (to === from) continue;
    const ss = [
      ...Array.from(
        { length: DRAWN_STEPS - 1 },
        (_, i) => (i + 1) / DRAWN_STEPS,
      ),
      ...cubicTurns(c),
    ].sort((a, b) => a - b);
    for (const s of ss)
      out.push({ t: from.t + s * (to.t - from.t), value: evalPoly(c, s) });
    out.push(to);
  }
  return out;
}

/** Internal-force values at the member ends only: `[start, end]`. */
export function memberInternalEndValues(
  mr: MemberForceResult,
  type: DiagramType,
): [number, number] {
  const s = mr.local_start_forces ?? mr.start_node_forces;
  const e = mr.local_end_forces ?? mr.end_node_forces;
  if (!s || !e) return [0, 0]; // blocks stripped by result_filter
  return [pickForceComponent(s, type), -pickForceComponent(e, type)];
}

const negated = (f: LocalForces): LocalForces => ({
  fx: -f.fx,
  fy: -f.fy,
  fz: -f.fz,
  mx: -f.mx,
  my: -f.my,
  mz: -f.mz,
});

/**
 * The member's internal forces at its two ends, in its local axes and in the
 * diagram's convention: the end value is the negated end-node force, so N, Vy,
 * Vz, T, My and Mz read the same as the diagram at both ends.
 */
export function memberEndForces(
  mr: MemberForceResult,
): { start: LocalForces; end: LocalForces } | null {
  const series = mr.internal_force_series;
  if (series && series.length > 0) {
    return { start: series[0]!.forces, end: series[series.length - 1]!.forces };
  }
  if (!mr.local_start_forces || !mr.local_end_forces) return null;
  return { start: mr.local_start_forces, end: negated(mr.local_end_forces) };
}

export interface MemberExtremes {
  max: LocalForces;
  min: LocalForces;
}

// Results whose stored local_maximums/local_minimums are not read off one line:
// an envelope (its diagram is a per-station abs-max, so its own max and min are
// not the envelope's), a seismic combination (magnitudes, reported ±) and the
// maximum or the minimum of a time history (a diagram of one side).
const STORED_EXTREMES = new WeakSet<object>();

/** The results that an envelope is over. */
const ENVELOPED = new WeakMap<object, MemberForceResult[]>();

/** Say that this result's diagram and its stored extremes are not of one line. */
export function markStoredExtremes(mr: MemberForceResult): void {
  STORED_EXTREMES.add(mr);
}

/** Mark a member's envelope, and say which of its results it is over. */
export function markEnvelope(
  mr: MemberForceResult,
  over: MemberForceResult[],
): void {
  markStoredExtremes(mr);
  ENVELOPED.set(mr, over);
}

/** Whether N, V, T and M of this result act at the same moment. */
export const forcesActTogether = (mr: MemberForceResult): boolean =>
  !STORED_EXTREMES.has(mr);

/** The one result that governs an envelope at every station, if any does. */
function governingAlone(
  envelope: MemberForceResult,
  type: DiagramType,
): MemberForceResult | undefined {
  const over = ENVELOPED.get(envelope);
  if (!over) return;
  const stations = memberInternalForceSeries(envelope, type);
  // Any result can have the largest round-off where the moment is zero.
  const tol = 1e-9 * Math.max(...stations.map((p) => Math.abs(p.value)));
  return over.find((one) => {
    const own = memberInternalForceSeries(one, type);
    // At a point load a result has two values, the envelope the worse of them.
    return stations.every(({ t, value }) =>
      own.some((p) => p.t === t && Math.abs(p.value - value) <= tol),
    );
  });
}

/** A force between two points along the member. */
interface Stretch {
  from: DiagramPoint;
  to: DiagramPoint;
  /** Its polynomial in s = 0…1, lowest power first. */
  c: number[];
  /** Whether a load inside it can turn it where the stations do not tell. */
  open?: boolean;
  /** A shear where the load changes inside it, less the straight line there. */
  kink?: number;
}

/**
 * The runs of stations between jumps: the engine splits a member at each point
 * load or moment and gives the junction twice (left and right value).
 */
function piecesOf(stations: DiagramPoint[]): DiagramPoint[][] {
  const pieces: DiagramPoint[][] = [[]];
  stations.forEach((s, i) => {
    if (i > 0 && s.t - stations[i - 1]!.t < 1e-9) pieces.push([]);
    pieces[pieces.length - 1]!.push(s);
  });
  return pieces.filter((p) => p.length > 0);
}

/** Solve a small dense system by Gaussian elimination; null when singular. */
function solve(a: number[][], b: number[]): number[] | null {
  const n = b.length;
  const m = a.map((row, i) => [...row, b[i]!]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++)
      if (Math.abs(m[r]![c]!) > Math.abs(m[p]![c]!)) p = r;
    if (Math.abs(m[p]![c]!) < 1e-300) return null;
    [m[c], m[p]] = [m[p]!, m[c]!];
    for (let r = c + 1; r < n; r++) {
      const k = m[r]![c]! / m[c]![c]!;
      for (let j = c; j <= n; j++) m[r]![j]! -= k * m[c]![j]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = m[r]![n]!;
    for (let j = r + 1; j < n; j++) s -= m[r]![j]! * x[j]!;
    x[r] = s / m[r]![r]!;
  }
  return x;
}

export const evalPoly = (c: number[], s: number) =>
  c.reduceRight((acc, ci) => acc * s + ci, 0);

/**
 * The curve of at most `degree` through a piece's stations, in s = 0…1 over the
 * piece, when the stations lie on one. Under a span load that is uniform or
 * linear over the piece (a UDL, a trapezoid, self-weight) M is at most a cubic
 * and N, V and T are at most a parabola, so the engine's five stations of a
 * piece fix the curve and check it. Null when they do not lie on it, e.g. a
 * partial load that starts between them.
 */
function curveThrough(piece: DiagramPoint[], degree: 2 | 3): number[] | null {
  if (piece.length < 5) return null;
  const t0 = piece[0]!.t;
  const span = piece[piece.length - 1]!.t - t0;
  if (span <= 0) return null;
  const ss = piece.map((p) => (p.t - t0) / span);
  const powers = [0, 1, 2, 3].slice(0, degree + 1);
  const ata = powers.map((i) =>
    powers.map((j) => ss.reduce((acc, s) => acc + s ** (i + j), 0)),
  );
  const atb = powers.map((i) =>
    ss.reduce((acc, s, k) => acc + s ** i * piece[k]!.value, 0),
  );
  const c = solve(ata, atb);
  if (!c) return null;
  const scale = Math.max(...piece.map((p) => Math.abs(p.value)));
  const tol = 1e-7 * scale + 1e-12;
  return ss.every((s, k) => Math.abs(evalPoly(c, s) - piece[k]!.value) <= tol)
    ? c
    : null;
}

/** The part of a curve from s = a to b, in 0…1 of its own. */
function partOf(c: number[], a: number, b: number): number[] {
  const [, c1 = 0, c2 = 0, c3 = 0] = c;
  const h = b - a;
  return [
    evalPoly(c, a),
    (c1 + (2 * c2 + 3 * c3 * a) * a) * h,
    (c2 + 3 * c3 * a) * h * h,
    c3 * h ** 3,
  ];
}

/** The cubic from a to b with the slopes ga and gb there. */
const cubicFrom = (a: number, ga: number, b: number, gb: number): number[] => [
  a,
  ga,
  3 * (b - a) - 2 * ga - gb,
  ga + gb - 2 * (b - a),
];

/**
 * Real roots of a·x² + b·x + c, in the cancellation-free form: a cubic whose
 * leading term is round-off (a quadratic moment) still gives its true root.
 */
function quadraticRoots(a: number, b: number, c: number): number[] {
  if (a === 0) return b === 0 ? [] : [-c / b];
  const disc = b * b - 4 * a * c;
  if (disc < 0) return [];
  const q = -0.5 * (b + (b >= 0 ? 1 : -1) * Math.sqrt(disc));
  return q === 0 ? [0] : [q / a, c / q];
}

/** Interior points of s in (0, 1) where a cubic's slope is zero. */
export function cubicTurns(c: number[]): number[] {
  const [, c1 = 0, c2 = 0, c3 = 0] = c;
  return quadraticRoots(3 * c3, 2 * c2, c1).filter((s) => s > 0 && s < 1);
}

// The shear and the moment of each plane, with the sign of dM/dx = σ·V in the
// engine's convention (section_force_at): dMz/dx = −Vy, dMy/dx = +Vz.
const PLANES = [
  { shear: "Vy", moment: "Mz", sign: -1 },
  { shear: "Vz", moment: "My", sign: 1 },
] as const;

/**
 * σ times the member's length, for a caller that does not know it: the rise of
 * the moment per unit of t against the mean shear, from stretch to stretch. What
 * second order adds to the rise is the same in each, so it drops out. The
 * stretches without a change of load lie on one line, and without second order
 * the origin does too; where no three points do, the best line through all.
 */
function leverOf(rises: number[], means: number[], most: number): number {
  const at = [{ v: 0, r: 0 }, ...means.map((v, i) => ({ v, r: rises[i]! }))];
  const apart = 1e-3 * most;
  for (const a of at)
    for (const b of at)
      for (const c of at) {
        if (b.v - a.v <= apart || c.v - b.v <= apart) continue;
        const lever = (c.r - a.r) / (c.v - a.v);
        const off = a.r + lever * (b.v - a.v) - b.r;
        if (Math.abs(off) <= 1e-6 * Math.abs(lever) * most) return lever;
      }
  const mean = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const [v0, r0] = [mean(means), mean(rises)];
  const spread = means.reduce((acc, v) => acc + (v - v0) ** 2, 0);
  if (spread <= 1e-6 * most * most) return 0;
  return (
    means.reduce((acc, v, i) => acc + (v - v0) * (rises[i]! - r0), 0) / spread
  );
}

/**
 * How the moment of a piece follows from its shear, per unit of t: its slope at
 * each station, and what it rises over each stretch beyond the mean of the two.
 */
function bendingOf(
  moment: DiagramPoint[],
  shear: DiagramPoint[],
  known?: number,
): { lever: number; slopes: number[]; extra: number[] } {
  const rises = moment
    .slice(1)
    .map((to, i) => (to.value - moment[i]!.value) / (to.t - moment[i]!.t));
  const means = shear.slice(1).map((to, i) => (shear[i]!.value + to.value) / 2);
  const most = Math.max(...shear.map((p) => Math.abs(p.value)));
  const lever = known ?? leverOf(rises, means, most);
  // What the shears at both ends of a stretch give beyond its rise is there for
  // two reasons: a load on part of the stretch, and the lean of a member in
  // second order. The lean is the same in all of them, so take what two agree on,
  // or else the least.
  const over = means.map((v, i) => lever * v - rises[i]!);
  const tol = 1e-5 * Math.abs(lever) * most;
  const lean =
    over.find((a, i) => over.some((b, j) => j > i && Math.abs(b - a) <= tol)) ??
    over.reduce((a, b) => (Math.abs(b) < Math.abs(a) ? b : a));
  return {
    lever,
    slopes: shear.map((p) => lever * p.value - lean),
    extra: over.map((o) => lean - o),
  };
}

/** A piece straight from station to station. */
const straightLine = (piece: DiagramPoint[]): Stretch[] =>
  piece.slice(1).map((to, i) => {
    const from = piece[i]!;
    return { from, to, c: [from.value, to.value - from.value], open: true };
  });

/** A piece on the curve through its stations, where they lie on one. */
function oneCurve(piece: DiagramPoint[], degree: 2 | 3): Stretch[] | null {
  const first = piece[0]!;
  if (piece.length === 1) return [{ from: first, to: first, c: [first.value] }];
  const c = curveThrough(piece, degree);
  if (!c) return null;
  const span = piece[piece.length - 1]!.t - first.t;
  const at = ({ t }: DiagramPoint) => (t - first.t) / span;
  return straightLine(piece).map(({ from, to }) => ({
    from,
    to,
    c: partOf(c, at(from), at(to)),
  }));
}

/**
 * One piece of a moment's line. On one curve only if its shear is too: with a
 * load on exactly half of a piece the five moments always fit one cubic, though
 * the line has two parts. Otherwise from station to station on the cubic whose
 * slopes at both ends are its shears.
 */
function momentLine(
  piece: DiagramPoint[],
  shear: DiagramPoint[],
  lever?: number,
): Stretch[] {
  const one = oneCurve(shear, 2) && oneCurve(piece, 3);
  if (one) return one;
  const { slopes, extra } = bendingOf(piece, shear, lever);
  const tol = 1e-5 * Math.max(...slopes.map(Math.abs));
  return straightLine(piece).map((s, i) => {
    const [g0, g1] = [slopes[i]!, slopes[i + 1]!];
    if (Math.abs(g1 - g0) <= tol)
      return { ...s, open: Math.abs(extra[i]!) > tol };
    const h = s.to.t - s.from.t;
    return { ...s, c: cubicFrom(s.from.value, g0 * h, s.to.value, g1 * h) };
  });
}

/**
 * One piece of a shear's line. Over a stretch the moment rises by the area under
 * the shear, which tells how far that is off the straight line in between.
 */
function shearLine(
  piece: DiagramPoint[],
  moment: DiagramPoint[],
  known?: number,
): Stretch[] {
  const one = oneCurve(piece, 2);
  if (one) return one;
  const { lever, extra } = bendingOf(moment, piece, known);
  return straightLine(piece).map((s, i) => ({
    ...s,
    kink: lever && (2 * extra[i]!) / lever,
  }));
}

/** How far a stretch goes up (side 1) or down (−1): the largest of side × force. */
function reachOf({ from, to, c }: Stretch, side: 1 | -1): number {
  return Math.max(
    side * from.value,
    side * to.value,
    ...cubicTurns(c).map((s) => side * evalPoly(c, s)),
  );
}

/** Where in a stretch, 0…1, the load changes if its shear is `value` there. */
function placeOf(value: number, { from, to, kink }: Stretch): number | null {
  if (!kink) return null;
  const at = (value - from.value - kink) / (to.value - from.value);
  return at > 0 && at < 1 ? at : null;
}

/**
 * A stretch as two that meet at its highest (side 1) or lowest (−1) point. Of a
 * moment, the height up to it over the slope at the station is half the way there
 * under a uniform load, and all of it where the load is short: the ratio of the
 * two sides gives its place in both.
 */
function turnedAt(value: number, side: 1 | -1, s: Stretch): Stretch[] {
  const { from, to, c, open } = s;
  const [, c1 = 0, c2 = 0, c3 = 0] = c;
  const top = side * Math.max(side * value, side * from.value, side * to.value);
  const [h0, h1] = [side * (top - from.value), side * (top - to.value)];
  const [g0, g1] = [side * c1, -side * (c1 + 2 * c2 + 3 * c3)];
  const [w0, w1] = g0 > 0 && g1 > 0 ? [h0 / g0, h1 / g1] : [h0, h1];
  const at = placeOf(top, s) ?? (w0 + w1 > 0 ? w0 / (w0 + w1) : 0.5);
  const peak = { t: from.t + at * (to.t - from.t), value: top };
  // Steeper than three times its rise a cubic goes past its end.
  const slope = (g: number, h: number) =>
    side * Math.min(Math.max(g, 0), 3 * h);
  const part = (
    a: DiagramPoint,
    b: DiagramPoint,
    ga: number,
    gb: number,
  ): Stretch => ({
    from: a,
    to: b,
    c:
      c.length === 2
        ? [a.value, b.value - a.value]
        : cubicFrom(a.value, ga, b.value, gb),
    open,
  });
  return [
    part(from, peak, slope(g0 * at, h0), 0),
    part(peak, to, 0, -slope(g1 * (1 - at), h1)),
  ].filter((p) => p.to.t > p.from.t);
}

/**
 * Bring a line's maximum (side 1) or minimum (−1) to `value`, the engine's own:
 * the stations do not tell it where a load starts or ends between two of them.
 */
function bringTo(
  line: Stretch[],
  value: number,
  side: 1 | -1,
  tol: number,
): Stretch[] {
  const reaches = line.map((s) => reachOf(s, side));
  if (Math.max(...reaches) >= side * value - tol)
    return line.flatMap((s, i) =>
      reaches[i]! > side * value + tol ? turnedAt(value, side, s) : [s],
    );
  const open = line.filter((s) => s.open);
  // A kink takes a shear no further than this past its ends.
  const far = (s: Stretch) =>
    reachOf(s, side) + Math.max(0, side * (s.kink ?? 0));
  const [furthest] = (open.length > 0 ? open : line)
    .filter((s) => s.from !== s.to)
    .sort((a, b) => far(b) - far(a));
  return line.flatMap((s) => (s === furthest ? turnedAt(value, side, s) : [s]));
}

/**
 * A force along the member as everything here reads it, stretch by stretch.
 *
 * @param length the member's length in model units (work point to work point);
 *   without it, it is read off the stations.
 */
function forceLine(
  mr: MemberForceResult,
  type: DiagramType,
  length?: number,
): Stretch[] {
  const piecesFor = (t: DiagramType) =>
    piecesOf(memberInternalForceSeries(mr, t));
  const together = forcesActTogether(mr);
  const plane = PLANES.find((p) => p.shear === type || p.moment === type);
  let line: Stretch[];
  if (together && plane) {
    const [lineOf, other] =
      plane.shear === type
        ? [shearLine, piecesFor(plane.moment)]
        : [momentLine, piecesFor(plane.shear)];
    const lever = length ? plane.sign * length : undefined;
    line = piecesFor(type).flatMap((p, i) => lineOf(p, other[i]!, lever));
  } else {
    const degree = together ? 2 : 3;
    line = piecesFor(type).flatMap(
      (p) => oneCurve(p, degree) ?? straightLine(p),
    );
  }
  if (together && mr.local_maximums && mr.local_minimums) {
    const max = pickForceComponent(mr.local_maximums, type);
    const min = pickForceComponent(mr.local_minimums, type);
    const tol = 1e-6 * Math.max(Math.abs(max), Math.abs(min));
    return bringTo(bringTo(line, max, 1, tol), min, -1, tol);
  }
  return line;
}

/**
 * Per-component maximum and minimum along the member in its local axes (N, Vy,
 * Vz, T, My, Mz): the engine's own, which hold the peaks between its stations
 * wherever a load starts or ends. A result without them is read off its line.
 *
 * Not the solver's `maximums`/`minimums`: those are GLOBAL components, so on a
 * rafter the "axial" column was the horizontal force.
 *
 * @param length the member's length in model units, for that own reading.
 */
export function memberLocalExtremes(
  mr: MemberForceResult,
  length?: number,
): MemberExtremes | null {
  if (mr.local_maximums && mr.local_minimums)
    return { max: mr.local_maximums, min: mr.local_minimums };
  if (!forcesActTogether(mr) || !memberEndForces(mr)) return null;
  const over = (side: 1 | -1): LocalForces => {
    const of = (type: DiagramType) =>
      side *
      Math.max(...forceLine(mr, type, length).map((s) => reachOf(s, side)));
    return {
      fx: of("N"),
      fy: of("Vy"),
      fz: of("Vz"),
      mx: of("T"),
      my: of("My"),
      mz: of("Mz"),
    };
  };
  return { max: over(1), min: over(-1) };
}

/** A stretch of a member over which its forces are polynomials in s = 0…1. */
export interface ForceSpan {
  t0: number;
  t1: number;
  /** Coefficients, lowest power first. */
  fx: number[];
  my: number[];
  mz: number[];
}

/**
 * N, My and Mz along the member, for a quantity that adds them at each place:
 * the lines {@link memberDiagramCurve} draws, so what is made of them peaks where
 * they do. A jump at a point load stands between two spans. Null
 * for a result whose forces along the member do not act together (see
 * {@link markStoredExtremes}) or that has none between the member's ends:
 * a result filter can leave those out, and with them the peak under a load.
 */
export function memberForceSpans(
  mr: MemberForceResult,
  length?: number,
): ForceSpan[] | null {
  if (!forcesActTogether(mr) || !memberEndForces(mr)) return null;
  if (!mr.internal_force_series?.length && !mr.section_forces?.length)
    return null;
  const lines = (["N", "My", "Mz"] as const).map((type) =>
    forceLine(mr, type, length),
  );
  // The peak of one force can stand between two stations of the others.
  const ts = [
    ...new Set(lines.flat().flatMap(({ from, to }) => [from.t, to.t])),
  ].sort((a, b) => a - b);
  return ts.slice(1).flatMap((t1, i) => {
    const t0 = ts[i]!;
    const [fx, my, mz] = lines.map((line) => {
      const s = line.find(({ from, to }) => from.t <= t0 && t1 <= to.t);
      if (!s) return;
      const h = s.to.t - s.from.t;
      return partOf(s.c, (t0 - s.from.t) / h, (t1 - s.from.t) / h);
    });
    return fx && my && mz ? [{ t0, t1, fx, my, mz }] : [];
  });
}

type Offset = { X?: number; Y?: number; Z?: number };

/**
 * Each member's length in model units, between its work points (node plus end
 * offset), as the engine measures it.
 */
export function memberLengths(
  nodes: { id: number; X: number; Y: number; Z: number }[],
  members: {
    id: number;
    start_node_id: number;
    end_node_id: number;
    start_offset?: Offset | null;
    end_offset?: Offset | null;
  }[],
): Map<number, number> {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const out = new Map<number, number>();
  for (const m of members) {
    const a = byId.get(m.start_node_id);
    const b = byId.get(m.end_node_id);
    if (!a || !b) continue;
    const so = m.start_offset;
    const eo = m.end_offset;
    out.set(
      m.id,
      Math.hypot(
        b.X + (eo?.X ?? 0) - a.X - (so?.X ?? 0),
        b.Y + (eo?.Y ?? 0) - a.Y - (so?.Y ?? 0),
        b.Z + (eo?.Z ?? 0) - a.Z - (so?.Z ?? 0),
      ),
    );
  }
  return out;
}

/** The larger magnitude of a component's maximum and minimum, with its sign. */
export function governingValue(
  ext: MemberExtremes | null,
  key: keyof LocalForces,
): number {
  if (!ext) return 0;
  return Math.abs(ext.min[key]) > Math.abs(ext.max[key])
    ? ext.min[key]
    : ext.max[key];
}
