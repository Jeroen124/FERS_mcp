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
 * The diagram as Studio draws it: on its curve between the engine's stations
 * (see diagramCurve), where memberInternalForceSeries gives the stations.
 */
export function memberDiagramCurve(
  mr: MemberForceResult,
  type: DiagramType,
): DiagramPoint[] {
  return diagramCurve(memberInternalForceSeries(mr, type));
}

/** Points drawn per piece of a diagram that lies on a cubic. */
const DRAWN_STEPS = 16;

/**
 * A diagram drawn on its curve between the engine's five stations rather than
 * as straight lines through them, so a span peak between two stations shows,
 * and the peak label reads, at its true height (see memberLocalExtremes). A
 * piece whose stations do not lie on one cubic is drawn through them as given.
 */
export function diagramCurve(points: DiagramPoint[]): DiagramPoint[] {
  const pieces: DiagramPoint[][] = [[]];
  points.forEach((p, i) => {
    if (i > 0 && p.t - points[i - 1]!.t < 1e-9) pieces.push([]);
    pieces[pieces.length - 1]!.push(p);
  });
  const out: DiagramPoint[] = [];
  for (const piece of pieces) {
    const c = pieceCubic(
      piece.map((p) => p.t),
      piece.map((p) => p.value),
    );
    if (!c) {
      out.push(...piece);
      continue;
    }
    const t0 = piece[0]!.t;
    const span = piece[piece.length - 1]!.t - t0;
    const ss = [
      ...Array.from(
        { length: DRAWN_STEPS - 1 },
        (_, i) => (i + 1) / DRAWN_STEPS,
      ),
      ...cubicTurns(c),
    ].sort((a, b) => a - b);
    out.push(piece[0]!);
    for (const s of ss) out.push({ t: t0 + s * span, value: evalPoly(c, s) });
    out.push(piece[piece.length - 1]!);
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

const FORCE_KEYS = ["fx", "fy", "fz", "mx", "my", "mz"] as const;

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

// Results whose stored local_maximums/local_minimums are the extremes to show:
// an envelope (its diagram is a per-station abs-max, so its own max and min are
// not the envelope's), a seismic combination (magnitudes, reported ±) and the
// maximum or the minimum of a time history (a diagram of one side).
const STORED_EXTREMES = new WeakSet<object>();

/** Show this result's stored local extremes rather than its diagram's. */
export function markStoredExtremes(mr: MemberForceResult): void {
  STORED_EXTREMES.add(mr);
}

/** Whether N, V, T and M of this result act at the same moment. */
export const forcesActTogether = (mr: MemberForceResult): boolean =>
  !STORED_EXTREMES.has(mr);

type ForceKey = (typeof FORCE_KEYS)[number];

interface Station {
  t: number;
  f: LocalForces;
}

/** The diagram's stations in order, ends in the diagram's sign. */
function stationsOf(mr: MemberForceResult): Station[] | null {
  if (mr.internal_force_series && mr.internal_force_series.length > 0)
    return mr.internal_force_series.map((p) => ({ t: p.x_frac, f: p.forces }));
  const ends = memberEndForces(mr);
  if (!ends) return null;
  return [
    { t: 0, f: ends.start },
    ...(mr.section_forces ?? []).map((p) => ({ t: p.x_frac, f: p.forces })),
    { t: 1, f: ends.end },
  ];
}

/**
 * The runs of stations between jumps. The engine splits a member at each point
 * load or moment and gives the junction twice (left and right value); between
 * junctions the span load on a piece is smooth.
 */
function piecesOf(stations: Station[]): Station[][] {
  const pieces: Station[][] = [[]];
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
 * The cubic through a piece's stations, in s = 0…1 over the piece, when the
 * stations lie on one. Under a span load that is uniform or linear over the
 * piece (a UDL, a trapezoid, self-weight) every component is a polynomial of
 * at most third degree (M cubic, V quadratic, N linear or quadratic), so the
 * engine's five stations of a piece fix it and a fifth checks it. Null when
 * they do not lie on a cubic, e.g. a partial load that starts between them.
 */
function pieceCubic(ts: number[], vs: number[]): number[] | null {
  if (ts.length < 5) return null;
  const t0 = ts[0]!;
  const span = ts[ts.length - 1]! - t0;
  if (span <= 0) return null;
  const ss = ts.map((t) => (t - t0) / span);
  const ata = [0, 1, 2, 3].map((i) =>
    [0, 1, 2, 3].map((j) => ss.reduce((acc, s) => acc + s ** (i + j), 0)),
  );
  const atb = [0, 1, 2, 3].map((i) =>
    ss.reduce((acc, s, k) => acc + s ** i * vs[k]!, 0),
  );
  const c = solve(ata, atb);
  if (!c) return null;
  const scale = Math.max(...vs.map(Math.abs));
  const tol = 1e-7 * scale + 1e-12;
  return ss.every((s, k) => Math.abs(evalPoly(c, s) - vs[k]!) <= tol)
    ? c
    : null;
}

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

// The moment that each shear integrates into, with the sign of dM/dx = σ·V in
// the engine's convention (section_force_at): dMz/dx = −Vy, dMy/dx = +Vz.
const SHEAR_MOMENT: { v: ForceKey; m: ForceKey; sign: number }[] = [
  { v: "fy", m: "mz", sign: -1 },
  { v: "fz", m: "my", sign: 1 },
];

/**
 * Values of V and M inside one segment [t0, t1] where the span load is linear:
 * V is then quadratic and M cubic. V at both stations and the change in M
 * (which is σ·∫V dx) fix the quadratic, so no load needs to be known — only
 * the segment's length in model units.
 */
function segmentTurns(
  v0: number,
  v1: number,
  m0: number,
  m1: number,
  h: number,
  sign: number,
): { v: number[]; m: number[] } {
  const c = 6 * ((sign * (m1 - m0)) / h - (v0 + v1) / 2);
  const V = (u: number) => v0 * (1 - u) + v1 * u + c * u * (1 - u);
  const M = (u: number) =>
    m0 +
    sign *
      h *
      (v0 * u + ((v1 - v0) * u * u) / 2 + c * ((u * u) / 2 - (u * u * u) / 3));
  const inside = (u: number) => u > 0 && u < 1;
  const v: number[] = [];
  const m: number[] = [];
  if (Math.abs(c) > 1e-12 * (Math.abs(v0) + Math.abs(v1) + 1e-300)) {
    const u = 0.5 + (v1 - v0) / (2 * c);
    if (inside(u)) v.push(V(u));
    // V(u) = 0: −c u² + (v1 − v0 + c) u + v0 = 0
    for (const u2 of quadraticRoots(-c, v1 - v0 + c, v0))
      if (inside(u2)) m.push(M(u2));
  } else if (v0 !== v1) {
    const u = v0 / (v0 - v1);
    if (inside(u)) m.push(M(u));
  }
  return { v, m };
}

/**
 * Per-component maximum and minimum along the member in its local axes (N, Vy,
 * Vz, T, My, Mz), taken from the continuous internal-force diagram — including
 * the peaks BETWEEN its stations. The engine samples a member (or each piece
 * of it between point loads) at five stations only, so a span moment that
 * peaks between two of them was read low: a propped cantilever's 9/128 wL² at
 * 3L/8 came out as 1/16 wL², 11 % low.
 *
 * Between stations the diagram is a polynomial set by the span load: a cubic
 * through a piece's five stations when the load is uniform or linear over it,
 * and otherwise (a partial load starting between stations), given `length`,
 * one quadratic shear and cubic moment per segment from the shear at its ends
 * and the change in moment.
 *
 * Not the solver's `maximums`/`minimums`: those are GLOBAL components, so on a
 * rafter the "axial" column was the horizontal force. Not its
 * `local_maximums`/`local_minimums` either: they take the end node in the
 * nodal-reaction sign, so a beam's end shear and a rafter's end axial force
 * enter with the wrong sign. They are used only when no diagram can be built
 * (a result_filter stripped the force blocks).
 *
 * @param length the member's length in model units (work point to work point),
 *   for the segment-by-segment fallback.
 */
export function memberLocalExtremes(
  mr: MemberForceResult,
  length?: number,
): MemberExtremes | null {
  const stored =
    mr.local_maximums && mr.local_minimums
      ? { max: mr.local_maximums, min: mr.local_minimums }
      : null;
  if (STORED_EXTREMES.has(mr)) return stored;
  const stations = stationsOf(mr);
  if (!stations) return stored;
  const max = { ...stations[0]!.f };
  const min = { ...stations[0]!.f };
  const take = (k: ForceKey, v: number) => {
    if (v > max[k]) max[k] = v;
    if (v < min[k]) min[k] = v;
  };
  for (const s of stations) for (const k of FORCE_KEYS) take(k, s.f[k]);

  for (const piece of piecesOf(stations)) {
    const ts = piece.map((s) => s.t);
    const fitted = new Set<ForceKey>();
    for (const k of FORCE_KEYS) {
      const c = pieceCubic(
        ts,
        piece.map((s) => s.f[k]),
      );
      if (!c) continue;
      fitted.add(k);
      for (const s of cubicTurns(c)) take(k, evalPoly(c, s));
    }
    if (!length || length <= 0) continue;
    for (const { v, m, sign } of SHEAR_MOMENT) {
      if (fitted.has(m)) continue;
      for (let i = 1; i < piece.length; i++) {
        const a = piece[i - 1]!;
        const b = piece[i]!;
        const turns = segmentTurns(
          a.f[v],
          b.f[v],
          a.f[m],
          b.f[m],
          (b.t - a.t) * length,
          sign,
        );
        turns.v.forEach((x) => take(v, x));
        turns.m.forEach((x) => take(m, x));
      }
    }
  }
  return { max, min };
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

/** The cubic moment of {@link segmentTurns} over one segment, in u = 0…1. */
function segmentMoment(
  v0: number,
  v1: number,
  m0: number,
  m1: number,
  h: number,
  sign: number,
): number[] {
  const c = 6 * ((sign * (m1 - m0)) / h - (v0 + v1) / 2);
  const k = sign * h;
  return [m0, k * v0, (k * (v1 - v0 + c)) / 2, (-k * c) / 3];
}

/**
 * N, My and Mz along the member, for a quantity that adds them at each place:
 * the same curves {@link memberLocalExtremes} reads its peaks from, so what is
 * made of them peaks where they do. A jump at a point load stands between two
 * spans. Null for a result whose forces along the member do not act together
 * (see {@link markStoredExtremes}) or that has none between the member's ends:
 * a result filter can leave those out, and with them the peak under a load.
 */
export function memberForceSpans(
  mr: MemberForceResult,
  length?: number,
): ForceSpan[] | null {
  if (STORED_EXTREMES.has(mr)) return null;
  if (!mr.internal_force_series?.length && !mr.section_forces?.length)
    return null;
  const stations = stationsOf(mr);
  if (!stations) return null;
  const spans: ForceSpan[] = [];
  for (const piece of piecesOf(stations)) {
    const ts = piece.map((s) => s.t);
    const [fx, my, mz] = (["fx", "my", "mz"] as const).map((k) =>
      pieceCubic(
        ts,
        piece.map((s) => s.f[k]),
      ),
    );
    if (fx && my && mz) {
      spans.push({ t0: ts[0]!, t1: ts[ts.length - 1]!, fx, my, mz });
      continue;
    }
    for (let i = 1; i < piece.length; i++) {
      const a = piece[i - 1]!;
      const b = piece[i]!;
      const line = (k: ForceKey) => [a.f[k], b.f[k] - a.f[k]];
      const moment = ({ v, m, sign }: (typeof SHEAR_MOMENT)[number]) =>
        length && length > 0
          ? segmentMoment(
              a.f[v],
              b.f[v],
              a.f[m],
              b.f[m],
              (b.t - a.t) * length,
              sign,
            )
          : line(m);
      spans.push({
        t0: a.t,
        t1: b.t,
        fx: line("fx"),
        mz: moment(SHEAR_MOMENT[0]!),
        my: moment(SHEAR_MOMENT[1]!),
      });
    }
  }
  return spans;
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
