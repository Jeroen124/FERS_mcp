// src/lib/agentLinkResults.ts
//
// What an agent's solve link hands back. The hosted MCP server runs no solver:
// it parks the model and returns a link (/share/{slug}) that solves it in the
// user's browser. The share page then condenses the results with this module,
// shows the headline as a card, and, when the viewer is the account that made
// the link, posts the summary back so the agent can read it with get_results.
//
// Pure and browser-safe: no Prisma, no Next. Values stay in the model's units.

import {
  aciContextOf,
  summarizeAciResult,
  type AciSummary,
} from "~/lib/aciSummary";
import { summarizeAiscResult, type AiscSummary } from "~/lib/aiscSummary";
import { summarizeEc3Result, type Ec3Summary } from "~/lib/ec3Summary";
import {
  concreteDigest,
  ec2ContextOf,
  summarizeEc2Result,
  type ConcreteDigest,
  type Ec2Summary,
} from "~/lib/ec2Summary";
import {
  ec5ContextOf,
  summarizeEc5Result,
  type Ec5Summary,
} from "~/lib/ec5Summary";

/** check_beam's own answer: steel (EN 1993-1-1, AISC 360-22), timber (EN 1995-1-1) or concrete (EN 1992-1-1, ACI 318-19). */
export type BeamSummary =
  | Ec3Summary
  | Ec5Summary
  | Ec2Summary
  | AiscSummary
  | AciSummary;
import { NO_RULE } from "~/lib/checkTrace";
import { isEndless } from "~/lib/resultVerdict";
import { wayToFit, type SolidSetDigest } from "~/lib/mcpSolidResults";
import { getPressureScaleFactor } from "~/utils/unit-conversion-functions";
import {
  type BucklingRun,
  byteSize,
  digestSolveResult,
  digestWithin,
  governingOverSets,
  lowestAlphaCr,
} from "~/lib/mcpResults";
import {
  checkPasses,
  failedSolveVerdict,
  isQuickChecksCarrier,
  notChecked,
  notCheckedText,
  resultVerdict,
  verdictContextOf,
  type ResultVerdict,
  type VerdictContext,
} from "~/lib/resultVerdict";

export interface LinkCheckSummary extends ConcreteDigest {
  check_id: string | null;
  name: string | null;
  status: string | null;
  /** null where the check read no rule. */
  utilization: number | null;
  /** null: the check could not decide (no rule evaluated, or Indeterminate). Never read null as a pass. */
  passes: boolean | null;
  governing_rule: string | null;
  governing_entity: unknown;
  governing_combination: string | null;
  /** Entities the check's code does not cover (a steel check on timber), with why. A pass covers only the rest. */
  not_checked?: ReturnType<typeof notChecked>;
}

/** What a model is warned of (modelNotes.ts), in the solver's own shape. */
export interface ModelNote {
  code: string;
  message: string;
}

export interface AgentLinkSummary {
  detail: "summary";
  /** Read first: with `usable` false, no number below may be reported. */
  verdict: ResultVerdict;
  units: { length: string; force: string; stress?: string };
  checks: LinkCheckSummary[];
  /** The solver's own are in `warnings`. */
  model_warnings?: ModelNote[];
  /** Over more result sets than one: the largest of each, with the set it is in. */
  governing?: Record<string, unknown>;
  /** Peak values per load case and combination, from digestSolveResult. */
  [key: string]: unknown;
}

/** Posted summaries larger than this are trimmed, and refused by the server above it. */
export const AGENT_RESULTS_MAX_BYTES = 200 * 1024;

interface TraceStep {
  label?: string;
  formula?: string;
  value?: unknown;
}

const r3 = (x: unknown): number | null =>
  typeof x === "number" && Number.isFinite(x) && !isEndless(x)
    ? Math.round(x * 1000) / 1000
    : null;

// The engine names the governing rule in the "Governing" step's formula
// (ec3Summary.ts reads it the same way); else the largest per-rule value.
function governingRule(trace: TraceStep[] | undefined): string | null {
  const steps = trace ?? [];
  const gov = steps.find((s) => s.label === "Governing");
  if (typeof gov?.formula === "string" && gov.formula) return gov.formula;
  // A Generic check has one rule; its other steps are the values that go into it.
  const [demand, capacity] = ["Demand", "Capacity"].map(
    (label) => steps.find((s) => s.label === label)?.formula,
  );
  if (demand && capacity) return `${demand} ≤ ${capacity}`;
  let best: TraceStep | undefined;
  for (const s of steps) {
    if (typeof s.value !== "number" || !s.label || NO_RULE.has(s.label))
      continue;
    if (!best || (s.value as number) > (best.value as number)) best = s;
  }
  return best?.label ?? null;
}

function summarizeChecks(
  unity: unknown,
  combinationNames: Record<string, string>,
  usable: boolean,
  context: VerdictContext,
  lengthUnit: string | undefined,
): LinkCheckSummary[] {
  if (!Array.isArray(unity)) return [];
  return unity
    .filter((raw) => !isQuickChecksCarrier(raw))
    .map((raw) => {
      const c = raw as Record<string, unknown>;
      const gov = (c.governing ?? null) as Record<string, unknown> | null;
      const trace = (gov?.trace ?? []) as TraceStep[];
      const util = (c.max_utilization ?? gov?.utilization) as unknown;
      const status = (c.status ?? gov?.status ?? null) as string | null;
      const comboId = gov?.governing_combination_id;
      const left = notChecked(c.per_entity);
      const rule = governingRule(trace);
      return {
        check_id: (c.check_id as string) ?? null,
        name: (c.name as string) ?? null,
        status,
        utilization: rule === null && status === "NotChecked" ? null : r3(util),
        // The verdict's own rule per check, and a check of a solve that may
        // not be used has passed nothing.
        passes: usable ? checkPasses(raw, context) : null,
        governing_rule: rule,
        governing_entity: gov?.entity ?? null,
        governing_combination:
          comboId === undefined || comboId === null
            ? null
            : (combinationNames[String(comboId)] ?? String(comboId)),
        ...(left.length > 0 ? { not_checked: left } : {}),
        ...concreteDigest(raw, lengthUnit),
      };
    });
}

/**
 * Condense a solve's `results` block for the agent: whether its numbers may
 * be used, each code check's verdict and governing rule, plus the peak
 * displacements, member forces and reactions per load case and combination.
 */
export function summarizeAgentLinkResults(
  results: Record<string, unknown>,
  opts: {
    units?: { length?: string; force?: string; stress?: string };
    combinationNames?: Record<string, string>;
    loadCombinations?: unknown[];
    /** The document that was solved: the stresses need its sections. */
    solved?: Record<string, unknown>;
    modelWarnings?: ModelNote[];
  } & VerdictContext = {},
): AgentLinkSummary {
  const {
    unity_checks: _headline,
    note: _note,
    ...digest
  } = digestSolveResult(
    { results },
    opts.solved ? { solved: opts.solved } : {},
  ) as Record<string, unknown>;
  // The digest saw no model here, so it could not name a missing limit state.
  const verdict = resultVerdict(results, opts);
  const setCount = [digest.load_combinations, digest.load_cases]
    .map((sets) => Object.keys(sets ?? {}).length)
    .find((n) => n > 0);
  const summary: AgentLinkSummary = {
    ...digest,
    detail: "summary",
    verdict,
    ...(opts.modelWarnings?.length
      ? { model_warnings: opts.modelWarnings }
      : {}),
    // From the whole results: a summary that has to be cut has lost some sets.
    ...(setCount && setCount > 1
      ? {
          governing: governingOverSets(digest, {
            results,
            analysis: { load_combinations: opts.loadCombinations },
          }),
        }
      : {}),
    units: {
      length: opts.units?.length ?? "m",
      force: opts.units?.force ?? "N",
      ...(digest.stress_convention ||
      digest.plate_convention ||
      digest.solid_convention
        ? { stress: opts.units?.stress ?? "Pa" }
        : {}),
    },
    checks: summarizeChecks(
      results.unity_check_results,
      opts.combinationNames ?? {},
      verdict.usable,
      opts,
      opts.units?.length,
    ),
  };
  return digestWithin(summary, AGENT_RESULTS_MAX_BYTES, decidingSets(summary));
}

const decidingSets = ({ checks }: AgentLinkSummary) =>
  (checks ?? []).flatMap((c) => c.governing_combination ?? []);

/**
 * A posted summary as get_results gives it: whole, or within `max` bytes with
 * `governing` for the result sets it leaves out.
 */
export function agentLinkAnswer(posted: unknown, max: number): unknown {
  if (!posted || typeof posted !== "object") return posted;
  const { governing, ...whole } = posted as AgentLinkSummary;
  if (byteSize(whole) <= max) return whole;
  return digestWithin(
    { ...whole, governing: governing ?? governingOverSets(whole, {}) },
    max,
    decidingSets(whole as AgentLinkSummary),
  );
}

/**
 * The summary of a solve the engine refused as a whole: no numbers, and a
 * verdict that says why. Without it the chat that made the link heard nothing
 * and get_results kept answering "waiting" (until 2026-12-13). `refusal` is
 * the engine's own text, where `message` is written for the reader of a page.
 */
export function failedSolveSummary(
  message: string,
  solveJson: string,
  refusal = message,
): AgentLinkSummary {
  const { units } = summaryContextOf(solveJson);
  let hasChecks = false;
  try {
    const doc = JSON.parse(solveJson) as {
      analysis?: { unity_checks?: unknown[] };
    };
    hasChecks = (doc.analysis?.unity_checks?.length ?? 0) > 0;
  } catch {
    // Unreadable JSON: the engine's own message says so.
  }
  return {
    ...summarizeAgentLinkResults({}, { units }),
    verdict: failedSolveVerdict(
      [message, wayToFit(refusal)].filter(Boolean).join(" "),
      hasChecks,
    ),
  };
}

// ─── check_beam's own answer ─────────────────────────────────────────────────

/** The section and span check_beam names its draft with ("check_beam IPE300 6 m"). */
export function checkBeamOf(
  label: string,
): { section: string; span_m: number; code?: string } | null {
  // A US code goes with the label: "check_beam W10X22 6 m (AISC 360-22 LRFD)".
  const m =
    /^check_beam (.+?) ([\d.]+) m(?: \((AISC 360-22 (?:LRFD|ASD)|ACI 318-19)\))?$/.exec(
      label,
    );
  return m
    ? { section: m[1]!, span_m: Number(m[2]), ...(m[3] ? { code: m[3] } : {}) }
    : null;
}

/**
 * What check_beam answers on the local server, for a check_beam draft: the
 * rule-by-rule utilizations, the characteristic deflection and the advice.
 * `solved` is the solved document, or the JSON that was solved with its
 * `results`. Its builder leaves the LTB rule out when the flange is
 * restrained, and the advice depends on which it was.
 */
export function checkBeamSummary(
  label: string,
  solved: { results?: unknown },
): BeamSummary | undefined {
  const beam = checkBeamOf(label);
  if (!beam) return undefined;
  const checks = ((solved.results as Record<string, unknown> | undefined)
    ?.unity_check_results ?? []) as Array<{
    check_id?: string;
    governing?: { trace?: Array<{ label?: string }> };
  }>;
  if (checks.some((c) => c.check_id === "ec5")) {
    return summarizeEc5Result(solved, ec5ContextOf(solved, beam.span_m));
  }
  if (checks.some((c) => c.check_id === "ec2")) {
    return summarizeEc2Result(solved, ec2ContextOf(solved, beam.span_m));
  }
  if (checks.some((c) => c.check_id === "aci318")) {
    return summarizeAciResult(solved, aciContextOf(solved, beam.span_m));
  }
  if (checks.some((c) => c.check_id === "aisc360")) {
    return summarizeAiscResult(solved, {
      section: beam.section,
      span_m: beam.span_m,
      method: beam.code?.endsWith("ASD") ? "ASD" : "LRFD",
    });
  }
  const hasLtb = checks.some((c) =>
    (c.governing?.trace ?? []).some((t) => t.label?.includes("LTB")),
  );
  return summarizeEc3Result(solved, { ...beam, restrained: !hasLtb });
}

// ─── The card's headline ─────────────────────────────────────────────────────

const LENGTH_TO_M: Record<string, number> = {
  m: 1,
  cm: 0.01,
  mm: 0.001,
  ft: 0.3048,
  in: 0.0254,
};
const FORCE_TO_N: Record<string, number> = {
  N: 1,
  kN: 1000,
  MN: 1e6,
  lbf: 4.4482216,
  kip: 4448.2216,
};

export interface PeakValue {
  /** Already converted for display: mm, kN·m, kN and N/mm² when the units are known. */
  value: number;
  unit: string;
  at: string | null;
  result: string;
}

export interface LinkHeadline {
  /** Why no number of this solve may be used; then nothing else is shown. */
  stop: string | null;
  /** Those that fail first, then those without a verdict: few of them are shown. */
  checks: LinkCheckSummary[];
  /** `along`: `at` is a member, and this is how far along it (0 to 1). `onSolid`: it is a place on a body. */
  displacement: (PeakValue & { along?: number; onSolid?: true }) | null;
  moment: PeakValue | null;
  /**
   * The greatest von Mises stress of the solid bodies away from sharp places. `off`: how far it may
   * be off; `timesDefault`: how many times too large the elements there are.
   */
  stress?: PeakValue & { off?: number; timesDefault?: number };
  /** The greatest force of each support of the solid bodies. */
  reactions?: PeakValue[];
  /** The gravest first, whether the numbers may be used or not: few of them are shown. */
  warnings: string[];
}

const MAX_REACTIONS_SHOWN = 4;

/** What the card shows of solid bodies; undefined where the model has none. */
function solidHeadline(
  sets: Record<string, Record<string, unknown>>,
  units: AgentLinkSummary["units"],
): Pick<LinkHeadline, "displacement" | "stress" | "reactions"> | undefined {
  const bodies = Object.entries(sets).flatMap(([result, set]) =>
    Object.entries((set as Partial<SolidSetDigest>).solid_bodies ?? {}).map(
      ([id, body]) => ({ result, id, body }),
    ),
  );
  if (!bodies.length) return undefined;
  const isOnlyOne = new Set(bodies.map(({ id }) => id)).size === 1;
  const place = (id: string, faces: number[] | undefined, before = "") =>
    `${before}${faces?.length ? `face${faces.length > 1 ? "s" : ""} ${faces.join(", ")}` : "inside the body"}${isOnlyOne ? "" : ` of solid ${id}`}`;
  const greatest = (key: "von_mises" | "displacement") =>
    bodies.reduce((a, b) => (b.body[key].value > a.body[key].value ? b : a));

  const toMm = LENGTH_TO_M[units.length];
  const toN = FORCE_TO_N[units.force];
  const moved = greatest("displacement");
  const stressed = greatest("von_mises");
  const peak = stressed.body.von_mises;
  const toStress = getPressureScaleFactor(units.stress ?? "Pa") / 1e6;

  const held = new Map<string, PeakValue>();
  for (const { result, id, body } of bodies)
    for (const [support, reaction] of Object.entries(body.reactions ?? {})) {
      const force = Math.hypot(
        reaction.fx ?? 0,
        reaction.fy ?? 0,
        reaction.fz ?? 0,
      );
      const key = `${id} ${support}`;
      if (held.has(key) && held.get(key)!.value >= force) continue;
      held.set(key, {
        value: force,
        unit: units.force,
        at: reaction.on_faces
          ? place(id, reaction.on_faces, `support ${support} on `)
          : `support ${support}`,
        result,
      });
    }
  const reactions = [...held.values()]
    .sort((a, b) => b.value - a.value)
    .slice(0, MAX_REACTIONS_SHOWN)
    .map((row) =>
      toN ? { ...row, value: (row.value * toN) / 1000, unit: "kN" } : row,
    );
  return {
    displacement: {
      value: moved.body.displacement.value * (toMm ? toMm / 0.001 : 1),
      unit: toMm ? "mm" : units.length,
      at: place(moved.id, moved.body.displacement.faces),
      onSolid: true,
      result: moved.result,
    },
    stress: {
      value: peak.value * toStress,
      ...(peak.mesh_error ? { off: peak.mesh_error * toStress } : {}),
      ...(peak.elements_times_default
        ? { timesDefault: peak.elements_times_default }
        : {}),
      unit: "N/mm²",
      at: place(stressed.id, peak.faces),
      result: stressed.result,
    },
    ...(reactions.length ? { reactions } : {}),
  };
}

/** A model's warning goes before the solver's, but these say less of the numbers. */
const AFTER_THE_SOLVERS = new Set([
  "noLoadCases",
  "zeroLengthMembers",
  "weakAxisColumns",
  "disconnectedNodes",
]);
/** With these no number is wrong. */
const LAST = new Set(["emptyLoadCases", "twist.asOne"]);

type Warned = { warnings?: ({ message?: string } | null)[] } | undefined;

/** A check that passes does not say so: none of them reads alpha_cr. */
function buckles(runs: (BucklingRun & { name?: string })[]): string[] {
  const [lowest] = runs
    .map((run) => ({ name: run.name, alpha: lowestAlphaCr(run) }))
    .sort((a, b) => a.alpha - b.alpha);
  if (!lowest || lowest.alpha >= 1) return [];
  return [
    `alpha_cr is ${lowest.alpha.toFixed(2)}${lowest.name ? ` for ${lowest.name}` : ""}. Below 1 the structure buckles before it carries this load, and no check reads that.`,
  ];
}

function warningsOf(s: AgentLinkSummary): string[] {
  const buckling = (s.buckling_runs ??
    (s.buckling ? [s.buckling] : [])) as (BucklingRun & Warned)[];
  const notes = s.model_warnings ?? [];
  const model = (when: (code: string) => boolean) =>
    notes.filter(({ code }) => when(code)).map(({ message }) => message);
  const buckled = buckles(buckling);
  // No other alpha_cr is shown, nor a frequency: what the solver says of those is for the AI.
  const solver = (
    [
      s,
      ...(buckled.length > 0 ? buckling : []),
      s.seismic,
      s.time_history,
    ] as Warned[]
  )
    .flatMap((part) => part?.warnings ?? [])
    .flatMap((w) => w?.message || []);
  const reasons = s.verdict.reasons.map((r) => r.message);
  return [
    ...new Set([
      ...buckled,
      ...model((code) => !AFTER_THE_SOLVERS.has(code) && !LAST.has(code)),
      ...solver,
      ...model((code) => AFTER_THE_SOLVERS.has(code)),
      ...model((code) => LAST.has(code)),
    ]),
    // A reason can be the solver's warning with its code in front.
  ].filter((message) => !reasons.some((reason) => reason.endsWith(message)));
}

const inOrder = (checks: LinkCheckSummary[]) => [
  ...checks.filter((c) => c.passes === false),
  ...checks.filter((c) => c.passes === null),
  ...checks.filter((c) => c.passes === true),
];

/** "and 3 more checks (1 fails)": what a list with the first `shown` leaves out. */
export function checksLeftOut(
  checks: LinkCheckSummary[],
  shown: number,
): string | null {
  const more = checks.slice(shown);
  if (more.length === 0) return null;
  const failing = more.filter((c) => c.passes === false).length;
  return `and ${more.length} more check${more.length === 1 ? "" : "s"}${failing ? ` (${failing} ${failing === 1 ? "fails" : "fail"})` : ""}`;
}

/**
 * The few numbers the card shows: every check's verdict, else the largest
 * displacement and bending moment over the combinations (load cases when the
 * model has none).
 */
export function linkHeadline(s: AgentLinkSummary): LinkHeadline {
  const warnings = warningsOf(s);
  const checks = inOrder(s.checks);
  if (!s.verdict.usable) {
    const why = s.verdict.reasons[0];
    const where = why?.in?.length ? ` (${why.in.join(", ")})` : "";
    return {
      stop: why
        ? `${why.message}${where}`
        : "The solver's results cannot be used.",
      checks,
      displacement: null,
      moment: null,
      warnings,
    };
  }
  const toM = LENGTH_TO_M[s.units.length];
  const toN = FORCE_TO_N[s.units.force];
  const combos = s.load_combinations as
    | Record<string, Record<string, unknown>>
    | undefined;
  const sets =
    combos && Object.keys(combos).length
      ? combos
      : ((s.load_cases ?? {}) as Record<string, Record<string, unknown>>);

  const solids = solidHeadline(sets, s.units);
  if (solids) return { stop: null, checks, moment: null, warnings, ...solids };

  let displacement: LinkHeadline["displacement"] = null;
  let moment: PeakValue | null = null;
  for (const [name, res] of Object.entries(sets)) {
    const d = (res.peak_node_displacements ?? {}) as Record<string, number>;
    const dAt = (res.peak_node_displacements_at_node ?? {}) as Record<
      string,
      string
    >;
    // A span sags between its nodes: the member's own peak counts as well.
    const span = (res.peak_member_displacement ?? {}) as Record<
      string,
      number | string
    >;
    for (const k of ["dx", "dy", "dz"]) {
      const v = d[k];
      if (
        typeof v === "number" &&
        (!displacement || Math.abs(v) > Math.abs(displacement.value))
      ) {
        displacement = {
          value: v,
          unit: s.units.length,
          at: dAt[k] ?? null,
          result: name,
        };
      }
      const w = span[k];
      if (
        typeof w === "number" &&
        typeof span.x_frac === "number" &&
        (!displacement || Math.abs(w) > Math.abs(displacement.value))
      ) {
        displacement = {
          value: w,
          unit: s.units.length,
          at: String(span.member),
          along: span.x_frac,
          result: name,
        };
      }
    }
    const f = (res.peak_member_forces ?? {}) as Record<string, number>;
    const fAt = (res.peak_member_forces_at_member ?? {}) as Record<
      string,
      string
    >;
    for (const k of ["my", "mz"]) {
      const v = f[k];
      if (typeof v !== "number") continue;
      if (!moment || Math.abs(v) > Math.abs(moment.value)) {
        moment = {
          value: v,
          unit: `${s.units.force}·${s.units.length}`,
          at: fAt[k] ?? null,
          result: name,
        };
      }
    }
  }
  if (displacement && toM) {
    displacement = {
      ...displacement,
      value: (displacement.value * toM) / 0.001,
      unit: "mm",
    };
  }
  if (moment && toM && toN) {
    moment = {
      ...moment,
      value: (moment.value * toN * toM) / 1000,
      unit: "kN·m",
    };
  }
  return { stop: null, checks, displacement, moment, warnings };
}

/** Why a check has no verdict, on all or on a part of its members, in the engine's words. */
export function leftOpen(c: LinkCheckSummary): string | null {
  const left = c.not_checked ?? [];
  if (c.status === "NotChecked" && left.length < 2)
    return left[0]?.reason ?? null;
  return left.length > 0 ? notCheckedText(left) : null;
}

/** What to say beside a stress of elements that are far too large for it. */
export function tooLow(stress: LinkHeadline["stress"]): string | null {
  return stress?.timesDefault
    ? `The elements are ${stress.timesDefault} times the default size, so it can be 10 to 30 % too low.`
    : null;
}

/** "node 4", "member 2, 50% along" or "face 7": where the headline displacement is. */
export function displacementPlace(
  d: NonNullable<LinkHeadline["displacement"]>,
): string | null {
  if (d.at === null || d.onSolid) return d.at;
  return d.along === undefined
    ? `node ${d.at}`
    : `member ${d.at}, ${Math.round(d.along * 100)}% along`;
}

/** The units, combination names and verdict context summarizeAgentLinkResults needs, read from the JSON that was solved. */
export function summaryContextOf(solveJson: string): {
  units: { length?: string; force?: string; stress?: string };
  combinationNames: Record<string, string>;
  loadCombinations?: unknown[];
  solved?: Record<string, unknown>;
} & VerdictContext {
  try {
    const doc = JSON.parse(solveJson) as {
      settings?: {
        unit_settings?: {
          lengthUnit?: string;
          forceUnit?: string;
          pressureUnit?: string;
        };
      };
      analysis?: {
        load_combinations?: Array<{ id?: unknown; name?: unknown }>;
      };
    };
    const names: Record<string, string> = {};
    for (const c of doc.analysis?.load_combinations ?? []) {
      if (c.id !== undefined && typeof c.name === "string") {
        names[String(c.id)] = c.name;
      }
    }
    const u = doc.settings?.unit_settings;
    return {
      units: {
        length: u?.lengthUnit,
        force: u?.forceUnit,
        stress: u?.pressureUnit,
      },
      solved: doc,
      combinationNames: names,
      loadCombinations: doc.analysis?.load_combinations,
      ...verdictContextOf(doc),
    };
  } catch {
    return { units: {}, combinationNames: {} };
  }
}

/** The slug of a /share/{slug} URL, or the argument itself when it is a bare slug. */
export function shareSlugOf(urlOrSlug: string): string | null {
  const m = /\/share\/([^/?#\s]+)/.exec(urlOrSlug);
  if (m) return decodeURIComponent(m[1]!);
  return /^[A-Za-z0-9_-]{8,}$/.test(urlOrSlug) ? urlOrSlug : null;
}
