/**
 * The beam tool's state, its reducer, and the translation to a solver problem.
 *
 * State is held in the units the visitor typed — a typed "10" ft stays 10, not
 * 3.048 m converted back to 10.000000000000002 — and is converted to SI only in
 * `toProblem`. The UI convention is the hand-calc one (loads positive DOWN,
 * couples positive CLOCKWISE, x from end A); `toProblem` flips it to the
 * solver's y-up, counter-clockwise-positive convention.
 *
 * Load ids are sequential, never random: the default state is rendered on the
 * server, and anything random here would differ between server and client.
 */
import type { BeamLoad, BeamProblem, EndSupport } from "./beamSolver";
import {
  BEAM_GRAVITY,
  SI_UNITS,
  US_UNITS,
  roundForInput,
  unitSet,
  type Quantity,
  type Units,
} from "./beamUnits";
import {
  CUSTOM_MATERIAL,
  resolveMaterial,
  type MaterialChoice,
  type ResolvedMaterial,
} from "./materials";
import {
  IPE240,
  IPE300,
  W10X22,
  W12X26,
  bendingSection,
  sectionProps,
  type BendingSection,
  type SectionAxis,
  type SectionProps,
  type SectionSpec,
} from "./sections";

/**
 * The beams the tool solves: four single spans, the continuous beam and the
 * general one. End A is at x = 0, end B at x = L; a cantilever is fixed at A. A
 * continuous beam is pinned at both ends and carried by a simple support
 * between every two spans. A general beam is the same with a free choice of
 * each end; next to a free end, the outer "span" is an overhang.
 */
export type BeamType =
  | "cantilever"
  | "simply-supported"
  | "fixed"
  | "propped"
  | "continuous"
  | "general";

/** English names, for file names, the report and the editor's project title. */
export const BEAM_NAME: Record<BeamType, string> = {
  cantilever: "Cantilever",
  "simply-supported": "Simply supported beam",
  fixed: "Fixed-ended beam",
  propped: "Propped cantilever",
  continuous: "Continuous beam",
  general: "Beam",
};

export const MIN_SPANS = 2;
export const MAX_SPANS = 10;

/** Supports are lettered along the beam: A, B, C … with A at x = 0. */
export const supportName = (index: number): string =>
  String.fromCharCode(65 + index);

export type EndChoice = "fixed" | "pinned" | "free";
export type EndChoices = { A: EndChoice; B: EndChoice };

/** How each end is held. A "fixed" end may be softened by a rotational spring. */
export function endKinds({
  beam,
  ends,
}: Pick<BeamToolState, "beam" | "ends">): EndChoices {
  switch (beam) {
    case "cantilever":
      return { A: "fixed", B: "free" };
    case "simply-supported":
      return { A: "pinned", B: "pinned" };
    case "fixed":
      return { A: "fixed", B: "fixed" };
    case "propped":
      return { A: "fixed", B: "pinned" };
    case "continuous":
      return { A: "pinned", B: "pinned" };
    case "general":
      return ends ?? { A: "pinned", B: "pinned" };
  }
}

/** Permanent (G, dead) or variable (Q, live): what a combination factors a load by. */
export type LoadCase = "G" | "Q";

/** UI convention, display units: P/w down-positive, M clockwise-positive, a/b from end A. `lc` defaults to Q. */
export type UiLoad = (
  | { kind: "point"; id: string; P: number; a: number }
  | { kind: "moment"; id: string; M: number; a: number }
  | { kind: "line"; id: string; w1: number; w2: number; a: number; b: number }
  /** Along the beam, at the centroid; positive pulls towards B (tension in a cantilever). */
  | { kind: "axial"; id: string; N: number; a: number }
) & { lc?: LoadCase };

export type CombinationPreset = "EN1990" | "ASCE7" | "custom";

/** Partial factors of each preset: EN 1990 eq. 6.10 and ASCE 7 LRFD 1.2D + 1.6L. */
export const PRESET_FACTORS: Record<
  Exclude<CombinationPreset, "custom">,
  { gG: number; gQ: number }
> = {
  EN1990: { gG: 1.35, gQ: 1.5 },
  ASCE7: { gG: 1.2, gQ: 1.6 },
};

/**
 * Load cases and one design combination. Off, every load counts once, as
 * typed. On, the page shows either the design combination (γ_G·G + γ_Q·Q) or
 * the characteristic one (G + Q) — strength is read from the first,
 * deflection from the second.
 */
export interface LoadCombos {
  on: boolean;
  preset: CombinationPreset;
  gG: number;
  gQ: number;
  view: "uls" | "sls";
}

export const DEFAULT_COMBOS: LoadCombos = {
  on: false,
  preset: "EN1990",
  gG: 1.35,
  gQ: 1.5,
  view: "uls",
};

/** The factor a load of case `lc` takes in the combination on show. */
export function loadFactor(
  combos: LoadCombos,
  lc: LoadCase | undefined,
): number {
  if (!combos.on || combos.view === "sls") return 1;
  return (lc ?? "Q") === "G" ? combos.gG : combos.gQ;
}

export type UiLoadKind = UiLoad["kind"];

export const MAX_LOADS = 12;

export interface DeflectionLimit {
  /** span/δ ratio, e.g. 180 for L/180; null = no check. */
  ratio: number | null;
  /** Reference length: the cantilever length, or twice it as several codes do. Spans use L. */
  ref: "L" | "2L";
}

/** The length a span/δ limit is measured against: 2L only for a cantilever that asks for it. */
export const limitLength = (
  beam: BeamType,
  limit: DeflectionLimit,
  L: number,
): number => (beam === "cantilever" && limit.ref === "2L" ? 2 * L : L);

export type BmdConvention = "tension" | "positive";

export interface BeamToolState {
  beam: BeamType;
  units: Units;
  /** Length from A to B; a continuous beam's is the sum of `spans`. */
  L: number;
  /** Span lengths from A, display units. A continuous or general beam only. */
  spans?: number[];
  /** A general beam only: the other types have their ends by name. */
  ends?: EndChoices;
  material: MaterialChoice;
  section: SectionSpec;
  axis: SectionAxis;
  loads: UiLoad[];
  selfWeight: boolean;
  limit: DeflectionLimit;
  /** Rotational stiffness at end A when A is fixed, display units (kN·m/rad); null = rigid. */
  rootSpring: number | null;
  /** The same at end B, which only a fixed-fixed beam has. */
  springB: number | null;
  combos: LoadCombos;
  bmd: BmdConvention;
}

/**
 * 2.5 m IPE 240 with 5 kN at the tip: M = 12.5 kN·m, δ = 3.19 mm (L/785). The
 * same beam as the published worked example, so the two cannot disagree.
 */
export const DEFAULT_SI_STATE: BeamToolState = {
  beam: "cantilever",
  units: SI_UNITS,
  L: 2.5,
  material: { preset: "S235" },
  section: { kind: "catalog", catalog: "en", name: "IPE240", props: IPE240 },
  axis: "strong",
  loads: [{ kind: "point", id: "l1", P: 5, a: 2.5 }],
  selfWeight: false,
  limit: { ratio: null, ref: "L" },
  rootSpring: null,
  springB: null,
  combos: DEFAULT_COMBOS,
  bmd: "tension",
};

/** 8 ft W10×22 A992 with 2 kip at the tip — round numbers a US reader recognises. */
export const DEFAULT_US_STATE: BeamToolState = {
  beam: "cantilever",
  units: US_UNITS,
  L: 8,
  material: { preset: "A992" },
  section: { kind: "catalog", catalog: "us", name: "W10X22", props: W10X22 },
  axis: "strong",
  loads: [{ kind: "point", id: "l1", P: 2, a: 8 }],
  selfWeight: false,
  limit: { ratio: null, ref: "L" },
  rootSpring: null,
  springB: null,
  combos: { ...DEFAULT_COMBOS, preset: "ASCE7", gG: 1.2, gQ: 1.6 },
  bmd: "positive",
};

/**
 * Span defaults: the beam each page's worked example uses, so the tool and the
 * page cannot disagree. The cantilever's are above.
 */
const SPAN_DEFAULTS: Record<
  Exclude<BeamType, "cantilever">,
  { SI: Partial<BeamToolState>; US: Partial<BeamToolState> }
> = {
  // Two equal spans under a uniform load: the case every handbook tabulates
  // (M_B = wL²/8, R_B = 1.25·wL), so a reader can check the first screen.
  continuous: {
    SI: {
      L: 10,
      spans: [5, 5],
      section: {
        kind: "catalog",
        catalog: "en",
        name: "IPE300",
        props: IPE300,
      },
      loads: [{ kind: "line", id: "l1", w1: 10, w2: 10, a: 0, b: 10 }],
    },
    US: {
      L: 32,
      spans: [16, 16],
      section: {
        kind: "catalog",
        catalog: "us",
        name: "W12X26",
        props: W12X26,
      },
      loads: [{ kind: "line", id: "l1", w1: 0.7, w2: 0.7, a: 0, b: 32 }],
    },
  },
  // One overhang, which none of the other pages can draw.
  general: {
    SI: {
      L: 8,
      spans: [6, 2],
      ends: { A: "pinned", B: "free" },
      section: {
        kind: "catalog",
        catalog: "en",
        name: "IPE300",
        props: IPE300,
      },
      loads: [{ kind: "line", id: "l1", w1: 10, w2: 10, a: 0, b: 8 }],
    },
    US: {
      L: 26,
      spans: [20, 6],
      ends: { A: "pinned", B: "free" },
      section: {
        kind: "catalog",
        catalog: "us",
        name: "W12X26",
        props: W12X26,
      },
      loads: [{ kind: "line", id: "l1", w1: 0.7, w2: 0.7, a: 0, b: 26 }],
    },
  },
  "simply-supported": {
    SI: { L: 6, loads: [{ kind: "point", id: "l1", P: 10, a: 3 }] },
    US: {
      L: 20,
      section: {
        kind: "catalog",
        catalog: "us",
        name: "W12X26",
        props: W12X26,
      },
      loads: [{ kind: "point", id: "l1", P: 3, a: 10 }],
    },
  },
  fixed: {
    SI: { L: 6, loads: [{ kind: "point", id: "l1", P: 10, a: 3 }] },
    US: {
      L: 20,
      section: {
        kind: "catalog",
        catalog: "us",
        name: "W12X26",
        props: W12X26,
      },
      loads: [{ kind: "point", id: "l1", P: 3, a: 10 }],
    },
  },
  propped: {
    SI: {
      L: 6,
      section: {
        kind: "catalog",
        catalog: "en",
        name: "IPE300",
        props: IPE300,
      },
      loads: [{ kind: "line", id: "l1", w1: 10, w2: 10, a: 0, b: 6 }],
    },
    US: {
      L: 20,
      section: {
        kind: "catalog",
        catalog: "us",
        name: "W12X26",
        props: W12X26,
      },
      loads: [{ kind: "line", id: "l1", w1: 0.7, w2: 0.7, a: 0, b: 20 }],
    },
  },
};

export function defaultStateFor(
  system: Units["system"],
  beam: BeamType = "cantilever",
): BeamToolState {
  const base = system === "US" ? DEFAULT_US_STATE : DEFAULT_SI_STATE;
  if (beam === "cantilever") return base;
  return { ...base, ...SPAN_DEFAULTS[beam][system], beam };
}

/** The spans of a continuous or general beam, or none: every other beam is one span. */
export const spansOf = (
  state: Pick<BeamToolState, "beam" | "spans">,
): readonly number[] =>
  (state.beam === "continuous" || state.beam === "general") && state.spans
    ? state.spans
    : [];

/**
 * Where the supports sit, from A, in display units: 0, every interior support
 * and L. Sums are rounded like any other input, so 4.2 + 5.1 reads 9.3.
 */
export function supportPositions(
  state: Pick<BeamToolState, "beam" | "spans" | "L">,
): number[] {
  const spans = spansOf(state);
  if (!spans.length) return [0, state.L];
  const out = [0];
  let x = 0;
  for (const s of spans) out.push(roundForInput((x += s), 9));
  return out;
}

// ── problem ──────────────────────────────────────────────────────────────────

export type StateIssue =
  | { code: "span" }
  | { code: "unstable" }
  | { code: "section" }
  | { code: "material" }
  | { code: "spring" }
  | { code: "self-weight-area" }
  | { code: "load-position"; id: string }
  | { code: "load-range"; id: string }
  | { code: "load-value"; id: string };

export interface ToolProblem {
  /** SI, solver convention. */
  problem: BeamProblem;
  section: BendingSection;
  sectionProps: SectionProps;
  material: ResolvedMaterial;
  /** Self-weight line load [N/m, downward]; 0 when off. */
  selfWeight: number;
  /**
   * The visitor's loads in SI with the UI's signs, in input order (for the step
   * table), already multiplied by `factor`, the combination's partial factor.
   */
  loadsSI: Array<
    (
      | { kind: "point"; id: string; P: number; a: number }
      | { kind: "moment"; id: string; M: number; a: number }
      | {
          kind: "line";
          id: string;
          w1: number;
          w2: number;
          a: number;
          b: number;
        }
    ) & { factor: number }
  >;
  /** Self-weight's factor (it is permanent), 1 when combinations are off. */
  selfWeightFactor: number;
  /** Root spring [N·m/rad], or null for a rigid root. */
  rootSpring: number | null;
  /** Spring at end B [N·m/rad] (fixed-fixed only), or null. */
  springB: number | null;
  /** Axial loads [N] at a [m], +x positive; they do not enter the bending problem. */
  axialSI: Array<{ id: string; N: number; a: number }>;
  /** Axial stiffness [N]; 0 when the section has no area. */
  EA: number;
}

export type ProblemResult =
  | { ok: true; value: ToolProblem }
  | { ok: false; issues: StateIssue[] };

const finite = (...xs: number[]) => xs.every((x) => Number.isFinite(x));

export function toProblem(state: BeamToolState): ProblemResult {
  const us = unitSet(state.units);
  const issues: StateIssue[] = [];
  // A continuous beam's supports and length come from the same rounded sums
  // of its spans, so 3.2 + 5.5 + 4.1 is a support at 12.8, not 12.799…, and
  // the last support and the end cannot disagree.
  const spans = spansOf(state);
  const at = supportPositions(state);
  const supports = spans.length
    ? at.slice(1, -1).map((x) => x * us.length.factor)
    : [];
  const L = at[at.length - 1] * us.length.factor;
  if (
    !(L > 0) ||
    !Number.isFinite(L) ||
    spans.some((s) => !(s > 0) || !Number.isFinite(s)) ||
    (state.beam === "continuous" && spans.length < MIN_SPANS)
  )
    issues.push({ code: "span" });

  const props = sectionProps(state.section, state.units);
  if (!props) issues.push({ code: "section" });
  const material = resolveMaterial(state.material, state.units);
  if (!material) issues.push({ code: "material" });

  const kinds = endKinds(state);
  const held = [kinds.A, kinds.B];
  if (
    !held.includes("fixed") &&
    supports.length + held.filter((k) => k === "pinned").length < 2
  )
    issues.push({ code: "unstable" });
  const springSI = (k: number | null, endIsFixed: boolean): number | null => {
    if (k == null || !endIsFixed) return null;
    const kSI = k * us.rotSpring.factor;
    if (!(kSI > 0) || !Number.isFinite(kSI)) {
      issues.push({ code: "spring" });
      return null;
    }
    return kSI;
  };
  const rootSpring = springSI(state.rootSpring, kinds.A === "fixed");
  const springB = springSI(state.springB, kinds.B === "fixed");

  // Positions within a part in a billion of the span count as on the beam, so
  // a load typed at "2.5" on a 2.5 m cantilever is at the tip, not past it.
  const tol = 1e-9 * Math.max(L, 1e-9);
  const inSpan = (x: number) => x >= -tol && x <= L + tol;
  const clampX = (x: number) => Math.min(Math.max(x, 0), L);

  const loadsSI: ToolProblem["loadsSI"] = [];
  const axialSI: ToolProblem["axialSI"] = [];
  for (const ld of state.loads) {
    const factor = loadFactor(state.combos, ld.lc);
    if (ld.kind === "axial") {
      const N = ld.N * us.force.factor * factor;
      const a = ld.a * us.length.factor;
      if (!finite(N, a)) issues.push({ code: "load-value", id: ld.id });
      else if (!inSpan(a)) issues.push({ code: "load-position", id: ld.id });
      else axialSI.push({ id: ld.id, N, a: clampX(a) });
    } else if (ld.kind === "point") {
      const P = ld.P * us.force.factor * factor;
      const a = ld.a * us.length.factor;
      if (!finite(P, a)) issues.push({ code: "load-value", id: ld.id });
      else if (!inSpan(a)) issues.push({ code: "load-position", id: ld.id });
      else loadsSI.push({ kind: "point", id: ld.id, P, a: clampX(a), factor });
    } else if (ld.kind === "moment") {
      const M = ld.M * us.moment.factor * factor;
      const a = ld.a * us.length.factor;
      if (!finite(M, a)) issues.push({ code: "load-value", id: ld.id });
      else if (!inSpan(a)) issues.push({ code: "load-position", id: ld.id });
      else loadsSI.push({ kind: "moment", id: ld.id, M, a: clampX(a), factor });
    } else {
      const w1 = ld.w1 * us.line.factor * factor;
      const w2 = ld.w2 * us.line.factor * factor;
      const a = ld.a * us.length.factor;
      const b = ld.b * us.length.factor;
      if (!finite(w1, w2, a, b)) issues.push({ code: "load-value", id: ld.id });
      else if (!inSpan(a) || !inSpan(b))
        issues.push({ code: "load-position", id: ld.id });
      else if (!(b - a > tol)) issues.push({ code: "load-range", id: ld.id });
      else
        loadsSI.push({
          kind: "line",
          id: ld.id,
          w1,
          w2,
          a: clampX(a),
          b: clampX(b),
          factor,
        });
    }
  }

  // Self-weight is permanent load: it takes γ_G.
  const selfWeightFactor = loadFactor(state.combos, "G");
  let selfWeight = 0;
  if (state.selfWeight && props && material) {
    if (!(props.A > 0)) issues.push({ code: "self-weight-area" });
    else
      selfWeight = material.density * props.A * BEAM_GRAVITY * selfWeightFactor;
  }

  if (issues.length || !props || !material) return { ok: false, issues };

  const section = bendingSection(props, state.axis);
  const loads: BeamLoad[] = loadsSI.map((ld): BeamLoad => {
    if (ld.kind === "point") return { kind: "point", x: ld.a, F: -ld.P };
    if (ld.kind === "moment") return { kind: "moment", x: ld.a, C: -ld.M };
    return { kind: "line", x1: ld.a, x2: ld.b, q1: -ld.w1, q2: -ld.w2 };
  });
  if (selfWeight > 0)
    loads.push({
      kind: "line",
      x1: 0,
      x2: L,
      q1: -selfWeight,
      q2: -selfWeight,
    });

  const end = (kind: EndChoice, k: number | null): EndSupport =>
    kind === "fixed" && k != null ? { kind: "spring", k } : { kind };

  return {
    ok: true,
    value: {
      problem: {
        L,
        EI: material.E * section.I,
        A: end(kinds.A, rootSpring),
        B: end(kinds.B, springB),
        loads,
        ...(supports.length ? { supports } : {}),
      },
      section,
      sectionProps: props,
      material,
      selfWeight,
      selfWeightFactor,
      loadsSI,
      rootSpring,
      springB,
      axialSI,
      EA: material.E * props.A,
    },
  };
}

// ── reducer ──────────────────────────────────────────────────────────────────

export type ToolAction =
  | { type: "restore"; state: BeamToolState }
  /** The general beam's own edits, worked out by its page (generalBeam.ts). */
  | { type: "patch"; patch: Partial<BeamToolState> }
  | { type: "setL"; L: number }
  | { type: "setSpan"; index: number; L: number }
  | { type: "addSpan" }
  | { type: "removeSpan" }
  | { type: "setUnits"; units: Units }
  | { type: "setMaterial"; material: MaterialChoice }
  | { type: "setSection"; section: SectionSpec }
  | { type: "setAxis"; axis: SectionAxis }
  | { type: "addLoad"; kind: UiLoadKind }
  | { type: "updateLoad"; id: string; patch: Partial<Record<string, number>> }
  | { type: "removeLoad"; id: string }
  | { type: "setLoads"; loads: UiLoad[] }
  | { type: "preset"; preset: LoadPreset }
  | { type: "setSelfWeight"; on: boolean }
  | { type: "setLimit"; limit: DeflectionLimit }
  | { type: "setRootSpring"; k: number | null }
  | { type: "setSpringB"; k: number | null }
  | { type: "setCombos"; patch: Partial<LoadCombos> }
  | { type: "setLoadCase"; id: string; lc: LoadCase }
  | { type: "setBmd"; bmd: BmdConvention };

/**
 * Cantilever presets load the tip; span presets load the middle. Not every
 * preset suits every beam. "alternate" and "adjacent" are a continuous beam's
 * pattern loadings: every second span for the largest sagging moment, the
 * first two for the largest hogging moment over B.
 */
export type LoadPreset =
  | "tip"
  | "center"
  | "thirds"
  | "udl"
  | "triangle"
  | "combined"
  | "moment"
  | "partial"
  | "alternate"
  | "adjacent";

export const PRESETS: Record<
  "cantilever" | "span" | "continuous" | "general",
  readonly LoadPreset[]
> = {
  general: ["udl", "center", "combined", "alternate"],
  continuous: ["udl", "alternate", "adjacent", "center", "combined"],
  cantilever: ["tip", "udl", "triangle", "combined", "partial", "moment"],
  span: [
    "center",
    "udl",
    "thirds",
    "combined",
    "partial",
    "triangle",
    "moment",
  ],
};

/**
 * Where a new point load or couple goes: the tip of a cantilever, the middle
 * of a span. On a continuous beam that is the middle of the first span — the
 * middle of the whole beam may well be a support.
 */
const naturalPosition = (
  beam: BeamType,
  L: number,
  spans: readonly number[] = [],
  ends?: EndChoices,
) => {
  if (beam === "cantilever") return L;
  // Past an overhang at A, the first span between supports is the second.
  const x0 = ends?.A === "free" && spans.length > 1 ? spans[0] : 0;
  const span = (x0 ? spans[1] : spans[0]) ?? L;
  return roundForInput(x0 + span / 2);
};

export function nextLoadId(loads: readonly UiLoad[]): string {
  let max = 0;
  for (const l of loads) {
    const n = Number(l.id.replace(/^l/, ""));
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `l${max + 1}`;
}

/** Typical magnitudes in display units, so a new load is a believable number. */
function typical(units: Units): { P: number; w: number; M: number } {
  // Picked in the system's everyday units, then carried into the chosen ones:
  // 5 kN·m is 5,000,000 N·mm, and that is what an N·mm user expects to see.
  const lb = units.system === "US" && units.force === "lbf";
  const base: Units =
    units.system === "SI" ? SI_UNITS : { ...US_UNITS, force: units.force };
  const t =
    units.system === "SI"
      ? { P: 5, w: 2, M: 5 }
      : lb
        ? { P: 500, w: 50, M: 500 }
        : { P: 2, w: 0.2, M: 2 };
  const from = unitSet(base);
  const to = unitSet(units);
  // One significant figure: a placeholder reads 500 kgf, not 509.9.
  const c = (q: Quantity, v: number) =>
    Number(((v * from[q].factor) / to[q].factor).toPrecision(1));
  return { P: c("force", t.P), w: c("line", t.w), M: c("moment", t.M) };
}

export function presetLoads(
  preset: LoadPreset,
  L: number,
  units: Units,
  beam: BeamType = "cantilever",
  spans: readonly number[] = [],
  endChoices?: EndChoices,
): UiLoad[] {
  const t = typical(units);
  const at = naturalPosition(beam, L, spans, endChoices);
  const ends = supportPositions({ beam, spans: [...spans], L });
  /** A uniform load on each of the given spans (0-based), one load a span. */
  const onSpans = (which: readonly number[]): UiLoad[] =>
    which
      .filter((i) => i + 1 < ends.length)
      .map((i, n) => ({
        kind: "line",
        id: `l${n + 1}`,
        w1: t.w,
        w2: t.w,
        a: ends[i],
        b: ends[i + 1],
      }));
  switch (preset) {
    case "alternate":
      return onSpans(spans.map((_, i) => i).filter((i) => i % 2 === 0));
    case "adjacent":
      return onSpans([0, 1]);
    case "tip":
      return [{ kind: "point", id: "l1", P: t.P, a: L }];
    case "center":
      return [{ kind: "point", id: "l1", P: t.P, a: at }];
    case "thirds":
      return [
        { kind: "point", id: "l1", P: t.P, a: roundForInput(L / 3) },
        { kind: "point", id: "l2", P: t.P, a: roundForInput((2 * L) / 3) },
      ];
    case "udl":
      return [{ kind: "line", id: "l1", w1: t.w, w2: t.w, a: 0, b: L }];
    case "triangle":
      return beam === "cantilever"
        ? [{ kind: "line", id: "l1", w1: t.w * 2, w2: 0, a: 0, b: L }]
        : [{ kind: "line", id: "l1", w1: 0, w2: t.w * 2, a: 0, b: L }];
    case "combined":
      return [
        { kind: "line", id: "l1", w1: t.w, w2: t.w, a: 0, b: L },
        { kind: "point", id: "l2", P: t.P, a: at },
      ];
    case "moment":
      return [{ kind: "moment", id: "l1", M: t.M, a: at }];
    case "partial":
      // A cantilever's outer half moves the tip most; a span's first half is
      // the textbook unsymmetric case.
      return beam === "cantilever"
        ? [
            {
              kind: "line",
              id: "l1",
              w1: t.w,
              w2: t.w,
              a: roundForInput(L / 2),
              b: L,
            },
          ]
        : [
            {
              kind: "line",
              id: "l1",
              w1: t.w,
              w2: t.w,
              a: 0,
              b: roundForInput(L / 2),
            },
          ];
  }
}

const near = (x: number, y: number) =>
  Math.abs(x - y) <= 1e-9 * Math.max(Math.abs(y), 1);

/**
 * Change the length. A load that sat at the old tip stays at the tip, and a
 * line load that reached the old tip still reaches the new one — the common
 * intent when someone lengthens a cantilever — while anything now past the
 * end is pulled back onto the beam.
 */
function withLength(state: BeamToolState, L: number): BeamToolState {
  if (!(L > 0) || !Number.isFinite(L)) return { ...state, L };
  const old = state.L;
  const move = (x: number) => (near(x, old) ? L : Math.min(x, L));
  const loads = state.loads.map((ld): UiLoad => {
    if (ld.kind === "line") {
      const b = move(ld.b);
      return { ...ld, a: Math.min(ld.a, b), b };
    }
    return { ...ld, a: move(ld.a) };
  });
  return { ...state, L, loads };
}

/**
 * Change the spans of a continuous beam. A load position that sat on a support
 * travels with that support — a load "over the second span" stays over the
 * second span — and one at the old end stays at the end, so a full-length load
 * also covers an added span. What is left beyond the new end is dropped.
 */
function withSpans(state: BeamToolState, spans: number[]): BeamToolState {
  const next = { ...state, spans };
  if (spans.some((s) => !(s > 0) || !Number.isFinite(s))) return next;
  const was = supportPositions(state);
  const now = supportPositions({ ...next, L: 0 });
  const L = now[now.length - 1];
  const oldL = was[was.length - 1];
  const move = (x: number): number => {
    if (near(x, oldL)) return L;
    const k = was.findIndex((s) => near(x, s));
    return k >= 0 && k < now.length ? now[k] : x;
  };
  const loads: UiLoad[] = [];
  for (const ld of state.loads) {
    if (ld.kind === "line") {
      const a = Math.min(move(ld.a), L);
      const b = Math.min(move(ld.b), L);
      if (b - a > 1e-9 * L) loads.push({ ...ld, a, b });
    } else {
      const a = move(ld.a);
      if (a <= L * (1 + 1e-9)) loads.push({ ...ld, a: Math.min(a, L) });
    }
  }
  return { ...next, L, loads };
}

/** Convert every typed number to another unit system, preserving the physical beam. */
function withUnits(state: BeamToolState, units: Units): BeamToolState {
  const from = unitSet(state.units);
  const to = unitSet(units);
  const conv = (q: Quantity, v: number) =>
    roundForInput((v * from[q].factor) / to[q].factor);

  const loads = state.loads.map((ld): UiLoad => {
    if (ld.kind === "point")
      return { ...ld, P: conv("force", ld.P), a: conv("length", ld.a) };
    if (ld.kind === "axial")
      return { ...ld, N: conv("force", ld.N), a: conv("length", ld.a) };
    if (ld.kind === "moment")
      return { ...ld, M: conv("moment", ld.M), a: conv("length", ld.a) };
    return {
      ...ld,
      w1: conv("line", ld.w1),
      w2: conv("line", ld.w2),
      a: conv("length", ld.a),
      b: conv("length", ld.b),
    };
  });

  let section = state.section;
  switch (section.kind) {
    case "catalog":
      break;
    case "custom":
      section = {
        kind: "custom",
        I: conv("inertia", section.I),
        ...(section.W != null ? { W: conv("modulusW", section.W) } : {}),
        ...(section.A != null ? { A: conv("area", section.A) } : {}),
      };
      break;
    default: {
      const dims = Object.fromEntries(
        Object.entries(section)
          .filter(([k]) => k !== "kind")
          .map(([k, v]) => [k, conv("dim", v as number)]),
      );
      section = { ...section, ...dims } as SectionSpec;
    }
  }

  let material = state.material;
  if (material.preset === CUSTOM_MATERIAL && "E" in material) {
    material = {
      preset: CUSTOM_MATERIAL,
      E: conv("modulus", material.E),
      density: conv("density", material.density),
      ...(material.fy != null ? { fy: conv("stress", material.fy) } : {}),
    };
  }

  const spans = state.spans?.map((s) => conv("length", s));
  const oldAt = supportPositions(state);
  const newAt = spans
    ? supportPositions({ beam: state.beam, spans, L: 0 })
    : [0, conv("length", state.L)];
  const L = newAt[newAt.length - 1];
  // Rounding a length and a position independently could leave a load a hair
  // off the end or off a support; re-snap anything that sat on one. A single
  // span only ever snapped its tip, and a load at A needs no help.
  const snap = (wasX: number, x: number): number => {
    const k = oldAt.findIndex((s, i) => i > 0 && near(wasX, s));
    return k > 0 && k < newAt.length ? newAt[k] : x;
  };
  const snapped = loads.map((ld): UiLoad => {
    const was = state.loads.find((o) => o.id === ld.id)!;
    if (ld.kind === "line" && was.kind === "line")
      return {
        ...ld,
        a: spans ? snap(was.a, ld.a) : ld.a,
        b: snap(was.b, ld.b),
      };
    if (ld.kind !== "line" && was.kind !== "line")
      return { ...ld, a: snap(was.a, ld.a) };
    return ld;
  });

  return {
    ...state,
    units,
    L,
    ...(spans ? { spans } : {}),
    loads: snapped,
    section,
    material,
    rootSpring:
      state.rootSpring == null ? null : conv("rotSpring", state.rootSpring),
    springB: state.springB == null ? null : conv("rotSpring", state.springB),
    // A unit switch is also a switch of drawing habit, unless the visitor
    // already chose; the toggle stays theirs to flip back.
    bmd:
      units.system === state.units.system
        ? state.bmd
        : units.system === "US"
          ? "positive"
          : "tension",
  };
}

export function toolReducer(
  state: BeamToolState,
  action: ToolAction,
): BeamToolState {
  switch (action.type) {
    case "restore":
      return action.state;
    case "patch":
      return { ...state, ...action.patch };
    case "setL":
      return withLength(state, action.L);
    case "setSpan": {
      const spans = [...spansOf(state)];
      if (action.index < 0 || action.index >= spans.length) return state;
      spans[action.index] = action.L;
      return withSpans(state, spans);
    }
    case "addSpan": {
      const spans = [...spansOf(state)];
      if (!spans.length || spans.length >= MAX_SPANS) return state;
      return withSpans(state, [...spans, spans[spans.length - 1]]);
    }
    case "removeSpan": {
      const spans = spansOf(state);
      if (spans.length <= MIN_SPANS) return state;
      return withSpans(state, spans.slice(0, -1));
    }
    case "setUnits":
      return withUnits(state, action.units);
    case "setMaterial":
      return { ...state, material: action.material };
    case "setSection":
      return { ...state, section: action.section };
    case "setAxis":
      return { ...state, axis: action.axis };
    case "addLoad": {
      if (state.loads.length >= MAX_LOADS) return state;
      const id = nextLoadId(state.loads);
      const t = typical(state.units);
      const L = state.L;
      const at = naturalPosition(state.beam, L, spansOf(state), state.ends);
      const load: UiLoad =
        action.kind === "point"
          ? { kind: "point", id, P: t.P, a: at }
          : action.kind === "moment"
            ? { kind: "moment", id, M: t.M, a: at }
            : action.kind === "axial"
              ? { kind: "axial", id, N: t.P, a: L }
              : { kind: "line", id, w1: t.w, w2: t.w, a: 0, b: L };
      return { ...state, loads: [...state.loads, load] };
    }
    case "updateLoad":
      return {
        ...state,
        loads: state.loads.map((ld) =>
          ld.id === action.id ? ({ ...ld, ...action.patch } as UiLoad) : ld,
        ),
      };
    case "removeLoad":
      return {
        ...state,
        loads: state.loads.filter((ld) => ld.id !== action.id),
      };
    case "setLoads":
      return { ...state, loads: action.loads.slice(0, MAX_LOADS) };
    case "preset":
      return {
        ...state,
        loads: presetLoads(
          action.preset,
          state.L,
          state.units,
          state.beam,
          spansOf(state),
          state.ends,
        ),
      };
    case "setSelfWeight":
      return { ...state, selfWeight: action.on };
    case "setLimit":
      return { ...state, limit: action.limit };
    case "setRootSpring":
      return { ...state, rootSpring: action.k };
    case "setSpringB":
      return { ...state, springB: action.k };
    case "setCombos": {
      const next = { ...state.combos, ...action.patch };
      // Choosing a preset sets its factors; typing a factor makes it custom.
      if (action.patch.preset && action.patch.preset !== "custom")
        Object.assign(next, PRESET_FACTORS[action.patch.preset]);
      else if (action.patch.gG != null || action.patch.gQ != null)
        next.preset = "custom";
      return { ...state, combos: next };
    }
    case "setLoadCase":
      return {
        ...state,
        loads: state.loads.map((ld) =>
          ld.id === action.id ? { ...ld, lc: action.lc } : ld,
        ),
      };
    case "setBmd":
      return { ...state, bmd: action.bmd };
  }
}
