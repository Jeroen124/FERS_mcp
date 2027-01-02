// src/lib/mcpResults.ts
// ─────────────────────────────────────────────────────────────────────────────
// Keeping solver output inside an LLM's context window.
//
// The solver emits everything it computed: per-member end forces, envelopes,
// section forces, a full internal-force series, per-node displacements and
// reactions, for every load case AND every load combination — plus, because
// `wasmSolver.withReportRequested` asks for it, a rendered HTML hand-calc
// report. On the bundled 21-member `simple_shed` template that is ~1.3 MB
// (~340k tokens), i.e. more than most agents can hold at all.
//
// Two independent levers fix that, and they act at different stages:
//   1. `result_filter` (engine >= 0.2.48) tells the SOLVER which result blocks to
//      emit. Cheapest possible saving — the data is never serialized.
//   2. the digest below tells us what to RETURN to the agent, which is usually
//      "the maxima and where they occur", not 8,000 sample points.
// ─────────────────────────────────────────────────────────────────────────────

import type { BucklingRef } from "./bucklingReferences";
import { bucklingLengthRows } from "./bucklingLengths";
import {
  bucklingRunLabel,
  bucklingRunsOf,
  runResultKey,
  type NamedLoads,
} from "./bucklingRuns";
import { concreteDigest } from "./ec2Summary";
import {
  digestedReactions,
  governingSolids,
  readWarnings,
  solidReaderOf,
  stressOnFaces,
  withoutSolidFields,
  withoutSolidPlaces,
  type SolidSetDigest,
} from "./mcpSolidResults";
import {
  stressFieldsOn,
  stressModelOf,
  type StressField,
} from "./memberStress";
import { platePeaksOn, type PlatePeaks } from "./platePeaks";
import { planResults } from "./resultPlan";
import {
  isQuickChecksCarrier,
  resultVerdict,
  verdictContextOf,
} from "./resultVerdict";
import { solveAssumptions } from "./solveAssumptions";
import { isMeanOfPeaks } from "./timeHistoryResults";
import type { Results, ResultsBundle, TimeHistoryResults } from "~/types";
import type FERS from "~/types/extendedFERS";

/**
 * `ResultBlock` — the solver's whitelist vocabulary (analysis.options.result_filter).
 * Absent = emit everything (backward compatible); an EMPTY list is a maximal strip.
 * Unity checks, `summary`, diagnostics, plate/modal/buckling/seismic/time-history
 * results and `report_html` are never filtered.
 */
export const RESULT_BLOCKS = [
  "local_envelopes",
  "global_envelopes",
  "local_end_forces",
  "global_end_forces",
  "section_forces",
  "internal_force_series",
  "local_displacements",
  "node_displacements",
  "reactions",
] as const;

export type ResultBlock = (typeof RESULT_BLOCKS)[number];

export type DetailLevel = "summary" | "standard" | "full";

/**
 * Blocks requested from the solver per detail level. Note `summary` still asks
 * for envelopes: the digest is computed FROM them, then they are dropped before
 * the response is returned. Filtering them out at the solver would leave nothing
 * to summarize. The end forces feed the digest's member_end_forces table, the
 * section forces its stresses, and a `standard` answer leaves both out again
 * (leanSet).
 */
const DETAIL_FILTERS: Record<DetailLevel, ResultBlock[] | null> = {
  summary: [
    "local_envelopes",
    "local_end_forces",
    "section_forces",
    "node_displacements",
    "reactions",
  ],
  standard: [
    "local_envelopes",
    "local_end_forces",
    "section_forces",
    "node_displacements",
    "reactions",
  ],
  full: null,
};

/** The blocks a request is for: its own filter, else its detail level's. null = every block. */
export function requestedBlocks(
  detail: DetailLevel,
  resultFilter?: ResultBlock[] | null,
): ResultBlock[] | null {
  return resultFilter !== undefined ? resultFilter : DETAIL_FILTERS[detail];
}

export function isDetailLevel(x: unknown): x is DetailLevel {
  return x === "summary" || x === "standard" || x === "full";
}

export function isResultBlock(x: unknown): x is ResultBlock {
  return (
    typeof x === "string" && (RESULT_BLOCKS as readonly string[]).includes(x)
  );
}

export interface SolveShapeOptions {
  detail?: DetailLevel;
  /** Explicit block whitelist; overrides the `detail` preset when given. */
  resultFilter?: ResultBlock[] | null;
  /** Embed the rendered HTML hand-calc report. Default false for agents. */
  includeReport?: boolean;
}

/**
 * Patch `analysis.options` with the result-shaping flags before solving.
 *
 * Returns the model JSON unchanged when it has no `analysis.options` (the same
 * conservative no-op `wasmSolver.withReportRequested` makes) — a model without
 * that block is invalid anyway and the solver should be the one to say so.
 */
export function applySolveShape(
  modelJson: string,
  opts: SolveShapeOptions,
): string {
  let model: Record<string, unknown>;
  try {
    model = JSON.parse(modelJson) as Record<string, unknown>;
  } catch {
    return modelJson; // let the solver report the parse error
  }
  const analysis = model?.analysis as Record<string, unknown> | undefined;
  const options = analysis?.options as Record<string, unknown> | undefined;
  if (!options || typeof options !== "object") return modelJson;

  let filter = requestedBlocks(opts.detail ?? "standard", opts.resultFilter);
  // The forces along every member are most of a large result.
  if (opts.resultFilter === undefined && planResults(model) === "lean")
    filter = filter?.filter((block) => block !== "section_forces") ?? null;
  if (filter !== null) options.result_filter = filter;
  else delete options.result_filter;
  // The model's own result requests are for its own readers; the digest needs
  // the blocks above, and the solver refuses requests beside a filter.
  delete options.result_requests;
  // A span's deflection is in no filter block: the digest reads it from the
  // deflected shape. A caller's own filter is its own selection.
  if (opts.resultFilter === undefined && planResults(model) === "full") {
    options.include_member_deflected_shape = true;
  }

  // `wasmSolver` force-enables both unless they are explicitly false, so an
  // agent that did not ask for the report must say so out loud.
  const includeReport = opts.includeReport ?? false;
  options.include_report_html = includeReport;
  options.render_unity_reports = includeReport;

  return JSON.stringify(model);
}

type NumMap = Record<string, number>;
type Entry = [id: string, record: Record<string, unknown>];

/** A map keyed by id, or an array, normalized to [id, record] pairs. */
function asEntries(x: unknown): Entry[] {
  if (!x || typeof x !== "object") return [];
  if (Array.isArray(x)) {
    return x.map(
      (v, i): Entry => [String(i + 1), v as Record<string, unknown>],
    );
  }
  return Object.entries(x as Record<string, Record<string, unknown>>);
}

// ─── A solved document held to what the request asked ────────────────────────

// The engine's own table (its functions/result_filter.rs).
const MEMBER_BLOCK_FIELDS: [ResultBlock, readonly string[]][] = [
  ["global_end_forces", ["start_node_forces", "end_node_forces"]],
  ["global_envelopes", ["maximums", "minimums"]],
  ["local_end_forces", ["local_start_forces", "local_end_forces"]],
  ["local_envelopes", ["local_maximums", "local_minimums"]],
  [
    "local_displacements",
    ["local_displacement_start_node", "local_displacement_end_node"],
  ],
  ["section_forces", ["section_forces"]],
  ["internal_force_series", ["internal_force_series"]],
];
const LIST_FIELDS = new Set(["section_forces", "internal_force_series"]);
const DEFLECTED_SHAPE_FIELDS = [
  "member_displacements",
  "member_displacement_peak",
];

/** Whether a model, as it goes to the solve, asks for each member's deflected shape. */
export function requestsDeflectedShape(modelJson: string): boolean {
  try {
    const doc = JSON.parse(modelJson) as {
      analysis?: { options?: Record<string, unknown> };
    };
    return doc.analysis?.options?.include_member_deflected_shape === true;
  } catch {
    return false;
  }
}

/**
 * `result` with only the named blocks, as the engine's result_filter leaves
 * it. A host whose solve is not the request's to shape (Studio's Calculate)
 * returns every block, and the filter was then a word with no effect; on a
 * document the engine already filtered this changes nothing. The deflected
 * shape is in no block: the engine writes it when the request's own
 * include_member_deflected_shape says so (requestsDeflectedShape), whatever
 * the filter. A copy: the document may be the one on screen.
 */
export function keepResultBlocks(
  result: Record<string, unknown>,
  blocks: readonly ResultBlock[],
  keepDeflectedShape: boolean,
): Record<string, unknown> {
  const results = result.results as Record<string, unknown> | undefined;
  if (!results || typeof results !== "object") return result;
  const keep = new Set<string>(blocks);
  const dropped = [
    ...MEMBER_BLOCK_FIELDS.filter(([block]) => !keep.has(block)).flatMap(
      ([, fields]) => fields,
    ),
    ...(keepDeflectedShape ? [] : DEFLECTED_SHAPE_FIELDS),
  ];
  const strip = (sets: unknown) =>
    Object.fromEntries(
      asEntries(sets).map(([name, res]) => {
        const members = res?.member_results;
        return [
          name,
          {
            ...res,
            ...(keep.has("node_displacements")
              ? {}
              : { displacement_nodes: {} }),
            ...(keep.has("reactions") ? {} : { reaction_nodes: {} }),
            ...(rowCount(res.solid_results)
              ? {
                  solid_results: withoutSolidFields(
                    res.solid_results as NonNullable<Results["solid_results"]>,
                  ),
                }
              : {}),
            ...(members && typeof members === "object" && dropped.length
              ? {
                  member_results: Object.fromEntries(
                    asEntries(members).map(([id, mr]) => {
                      const kept: Record<string, unknown> = { ...mr };
                      for (const field of dropped) {
                        if (!(field in kept)) continue;
                        if (LIST_FIELDS.has(field)) kept[field] = [];
                        else delete kept[field];
                      }
                      return [id, kept];
                    }),
                  ),
                }
              : {}),
          },
        ];
      }),
    );
  return {
    ...result,
    results: {
      ...results,
      ...(results.loadcases ? { loadcases: strip(results.loadcases) } : {}),
      ...(results.loadcombinations
        ? { loadcombinations: strip(results.loadcombinations) }
        : {}),
    },
  };
}

/**
 * The part of a solve an answer is about. Without it an agent that wants one
 * node in one combination gets every result set, which on a 28-member frame
 * was past one answer even for a single block (eval of 2026-12-14).
 */
export interface ResultSelection {
  /** Load combinations by name or id; a load case by its name. */
  combinations?: string[];
  nodes?: string[];
  members?: string[];
}

export const hasSelection = (s: ResultSelection | undefined): boolean =>
  !!(s?.combinations?.length || s?.nodes?.length || s?.members?.length);

const sameName = (a: unknown, b: string) =>
  typeof a === "string" && a.trim().toLowerCase() === b.trim().toLowerCase();

const setId = (res: Record<string, unknown>, kind: string): unknown =>
  (res?.result_type as Record<string, unknown> | undefined)?.[kind];

type SetKeys = { loadcases: string[]; loadcombinations: string[] };

/** Ids read as combinations that load cases have as well. */
interface SharedIds {
  ids: string[];
  /** The load case with the first of them. */
  example: string;
}

/**
 * The result sets `wanted` names. A combination first: by its name (exactly,
 * then without regard to case), then by its id; else a load case the same way.
 * A token selects from the first of those that has a match and no further, so
 * "C3" never also brings "c3", nor id 1 the load case that is named "1".
 */
function pickSets(
  cases: Entry[],
  combos: Entry[],
  wanted: string[],
): SetKeys & { notFound: string[]; shared?: SharedIds } {
  const kept = {
    loadcombinations: new Set<string>(),
    loadcases: new Set<string>(),
  };
  const notFound: string[] = [];
  const shared: [id: string, loadCase: string][] = [];
  for (const raw of wanted) {
    const token = raw.trim();
    const id = /^\d+$/.test(token) ? Number(token) : undefined;
    const exact = (entries: Entry[]) =>
      entries.filter(([key, res]) => key === token || res?.name === token);
    const loose = (entries: Entry[]) =>
      entries.filter(
        ([key, res]) => sameName(key, token) || sameName(res?.name, token),
      );
    const byId = (entries: Entry[], kind: string) =>
      id === undefined
        ? []
        : entries.filter(([, res]) => setId(res, kind) === id);
    const combosById = byId(combos, "Loadcombination");
    const casesById = byId(cases, "Loadcase");
    const tiers: [keyof typeof kept, Entry[]][] = [
      ["loadcombinations", exact(combos)],
      ["loadcombinations", loose(combos)],
      ["loadcombinations", combosById],
      ["loadcases", exact(cases)],
      ["loadcases", loose(cases)],
      ["loadcases", casesById],
    ];
    const hit = tiers.find(([, entries]) => entries.length);
    if (!hit) notFound.push(token);
    else hit[1].forEach(([key]) => kept[hit[0]].add(key));
    if (hit?.[1] === combosById && casesById.length)
      shared.push([token, casesById[0]![0]]);
  }
  return {
    loadcases: cases.map(([key]) => key).filter((k) => kept.loadcases.has(k)),
    loadcombinations: combos
      .map(([key]) => key)
      .filter((k) => kept.loadcombinations.has(k)),
    notFound,
    ...(shared.length
      ? { shared: { ids: shared.map(([id]) => id), example: shared[0]![1] } }
      : {}),
  };
}

const idsIn = (sets: Entry[], block: string): Set<string> => {
  const ids = new Set<string>();
  for (const [, res] of sets) {
    for (const id of Object.keys((res?.[block] as object | undefined) ?? {})) {
      ids.add(id);
    }
  }
  return ids;
};

const LISTED_MAX = 40;
const listed = (ids: string[]) =>
  ids.length > LISTED_MAX
    ? `${ids.slice(0, LISTED_MAX).join(", ")} and ${ids.length - LISTED_MAX} more`
    : ids.join(", ");
// A selection of 3,900 nodes, said back whole, is an answer's length by itself.
const echoed = (ids: string[]) =>
  ids.length > LISTED_MAX
    ? [...ids.slice(0, LISTED_MAX), `and ${ids.length - LISTED_MAX} more`]
    : ids;

export interface SelectionMiss {
  kind: keyof ResultSelection;
  asked: string[];
  /** What the document does hold of that kind. */
  has: string;
  /** Why it is missing, when that is known. */
  reason?: string;
}

export const selectionMissText = (miss: SelectionMiss) =>
  `${miss.kind} ${miss.asked.join(", ")}: ${miss.reason ?? `not in the results, which hold ${miss.has}`}`;

export interface ResolvedSelection {
  /** What the answer is held to, as the document names it. */
  applied: ResultSelection;
  /** The result sets it is held to, by their own keys; absent = every set. */
  sets?: SetKeys;
  /** Asked for and in no result: per kind, with what the document does hold. */
  notFound: SelectionMiss[];
  /** Combinations asked for that did not solve: they are in solve_failures. */
  failed: string[];
  /** A kind of which nothing asked for exists: an answer would be empty. */
  empty: boolean;
  shared?: SharedIds;
}

/** `selection` held against a solved document. */
export function resolveSelection(
  result: Record<string, unknown>,
  selection: ResultSelection,
): ResolvedSelection {
  const results = (result.results ?? {}) as Record<string, unknown>;
  const cases = asEntries(results.loadcases);
  const combos = asEntries(results.loadcombinations);
  const applied: ResultSelection = {};
  const notFound: SelectionMiss[] = [];
  let empty = false;
  let sets = [...combos, ...cases];
  const holdsSolids = sets.some(([, res]) => rowCount(res?.solid_results));
  let keys: SetKeys | undefined;
  let failed: string[] = [];
  let shared: SharedIds | undefined;

  if (selection.combinations?.length) {
    const picked = pickSets(cases, combos, selection.combinations);
    applied.combinations = [...picked.loadcombinations, ...picked.loadcases];
    shared = picked.shared;
    // A combination that failed has no result set: "not in the results" would
    // send the reader to the ones that did solve.
    const failures = [
      ...asEntries(results.solve_failures),
      ...asEntries(results.load_case_failures),
    ].map(([, f]) => f ?? {});
    failed = picked.notFound.filter((token) =>
      failures.some(
        (f) =>
          sameName(f.name, token) ||
          String(f.combination_id ?? f.load_case_id ?? "") === token,
      ),
    );
    const unknown = picked.notFound.filter((token) => !failed.includes(token));
    const has = `combinations ${listed(combos.map(([key]) => key)) || "none"}; load cases ${listed(cases.map(([key]) => key)) || "none"}`;
    if (failed.length) {
      notFound.push({
        kind: "combinations",
        asked: failed,
        has,
        reason: "did not solve, see verdict and solve_failures",
      });
    }
    if (unknown.length) {
      notFound.push({ kind: "combinations", asked: unknown, has });
    }
    if (!applied.combinations.length) empty = true;
    else {
      keys = {
        loadcases: picked.loadcases,
        loadcombinations: picked.loadcombinations,
      };
      sets = [
        ...combos.filter(([key]) => picked.loadcombinations.includes(key)),
        ...cases.filter(([key]) => picked.loadcases.includes(key)),
      ];
    }
  }
  const ids = (
    kind: "nodes" | "members",
    blocks: string[],
    asked: string[] | undefined,
  ) => {
    if (!asked?.length) return;
    const known = new Set(blocks.flatMap((block) => [...idsIn(sets, block)]));
    const tokens = [...new Set(asked.map((id) => id.trim()))];
    // A filter can leave a block out of the document: then nothing is known
    // about its ids, and none of them is wrong.
    const found =
      known.size || holdsSolids ? tokens.filter((id) => known.has(id)) : tokens;
    applied[kind] = found;
    if (found.length < tokens.length) {
      notFound.push({
        kind,
        asked: tokens.filter((id) => !known.has(id)),
        has: `${kind} ${listed([...known])}`,
        ...(holdsSolids
          ? {
              reason: `a solid body has faces and no ${kind}; solid_bodies has the greatest of each result set and the face it is on`,
            }
          : {}),
      });
    }
    if (!found.length) empty = true;
  };
  ids("nodes", ["displacement_nodes", "reaction_nodes"], selection.nodes);
  ids("members", ["member_results"], selection.members);
  return {
    applied,
    ...(keys ? { sets: keys } : {}),
    notFound,
    failed,
    empty,
    ...(shared ? { shared } : {}),
  };
}

// ─── Digest ──────────────────────────────────────────────────────────────────

/**
 * Component-wise extreme of |value| across [id, record] pairs, keeping the
 * signed value and the id it came from. Components that are zero everywhere are
 * dropped — a 2-D frame otherwise reports six zeros for every real number.
 */
function peakComponents(entries: Entry[]): {
  peak: NumMap;
  at: Record<string, string>;
} {
  const peak: NumMap = {};
  const at: Record<string, string> = {};
  for (const [id, rec] of entries) {
    if (!rec || typeof rec !== "object") continue;
    for (const [k, v] of Object.entries(rec)) {
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      if (!(k in peak) || Math.abs(v) > Math.abs(peak[k])) {
        peak[k] = v;
        at[k] = id;
      }
    }
  }
  for (const k of Object.keys(peak)) {
    if (Math.abs(peak[k]) <= 1e-9) {
      delete peak[k];
      delete at[k];
    }
  }
  return { peak, at };
}

/**
 * A table's rows over the components that are non-zero somewhere, at six
 * significant digits: a 2-D frame keeps fx, fy and mz, and a solver double
 * costs three times the characters of the number an agent reads off it.
 */
function compactRows<T>(
  rows: [id: string, records: T][],
  recordsOf: (row: T) => Array<Record<string, unknown> | undefined>,
  rebuild: (row: T, compact: (rec: unknown) => NumMap) => unknown,
): Record<string, unknown> {
  const peak: NumMap = {};
  for (const [, row] of rows) {
    for (const rec of recordsOf(row)) {
      for (const [k, v] of Object.entries(rec ?? {})) {
        if (typeof v !== "number" || !Number.isFinite(v)) continue;
        peak[k] = Math.max(peak[k] ?? 0, Math.abs(v));
      }
    }
  }
  // Round-off, or a real value in a table of small ones: a unit load moves a
  // stiff column 3e-9 m, and that is its answer.
  const floor = Math.min(1e-9, 1e-9 * Math.max(0, ...Object.values(peak)));
  const compact = (rec: unknown): NumMap => {
    const out: NumMap = {};
    for (const [k, p] of Object.entries(peak)) {
      if (p <= floor) continue;
      const v = (rec as Record<string, unknown> | undefined)?.[k];
      const n = typeof v === "number" && Number.isFinite(v) ? v : 0;
      out[k] = Math.abs(n) < p * 1e-9 ? 0 : Number(n.toPrecision(6));
    }
    return out;
  };
  return Object.fromEntries(
    rows.map(([id, row]) => [id, rebuild(row, compact)]),
  );
}

// A planar model holds every node out of its plane, so most of its "supports"
// carry nothing: only the ones with a reaction are a row.
const forcesOf = (row: Record<string, unknown> | undefined) =>
  (row?.nodal_forces ?? row ?? {}) as Record<string, unknown>;

/** The reaction rows that carry something, by the floor compactRows uses. */
function carrying(rows: Entry[]): Entry[] {
  const size = (row: Record<string, unknown>) =>
    Math.max(
      0,
      ...Object.values(forcesOf(row)).map((v) =>
        typeof v === "number" && Number.isFinite(v) ? Math.abs(v) : 0,
      ),
    );
  const peak = Math.max(0, ...rows.map(([, row]) => size(row)));
  const floor = Math.min(1e-9, 1e-9 * peak);
  return rows.filter(([, row]) => size(row) > floor);
}

const reactionEntries = (res: Record<string, unknown>): Entry[] =>
  carrying(asEntries(res.reaction_nodes)).map(
    ([id, r]): Entry => [id, forcesOf(r)],
  );

// A reaction acts on the structure, so the three add up to minus the load the
// engine applied: the number to hold against the load that was meant.
function reactionSum(rows: Entry[]): NumMap | undefined {
  if (rows.length === 0) return undefined;
  const sum: NumMap = { fx: 0, fy: 0, fz: 0 };
  let largest = 0;
  for (const [, forces] of rows) {
    for (const k of Object.keys(sum)) {
      const v = forces?.[k];
      if (typeof v !== "number" || !Number.isFinite(v)) continue;
      sum[k] += v;
      largest = Math.max(largest, Math.abs(v));
    }
  }
  for (const k of Object.keys(sum)) {
    sum[k] =
      Math.abs(sum[k]) < largest * 1e-9 ? 0 : Number(sum[k].toPrecision(6));
  }
  return sum;
}

// The engine's fx is the force ON the member at that end, in its local axes: a
// strut carries +fx at its start and in its envelopes, −fx at its end. Agents in
// the eval of 2026-12-13 read a chord's +fx as tension, so the answer gives the
// axial force as N, tension positive, and no fx.
export const AXIAL_SIGN_CONVENTION =
  "N is a member's axial force: tension positive, compression negative (N_start and N_end where it changes along the member). axial_extremes names the most tensile and the most compressed member when there are both.";

const finite = (v: unknown): number | undefined =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;

/** An envelope record with its fx given as N = −fx, in fx's place. */
const withAxialN = (rec: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(
    Object.entries(rec).map(([k, v]) => {
      const fx = k === "fx" ? finite(v) : undefined;
      return fx === undefined ? [k, v] : ["N", fx === 0 ? 0 : -fx];
    }),
  );

const withoutFx = (rec: Record<string, unknown> | undefined) => {
  const { fx: _fx, ...rest } = rec ?? {};
  return rest;
};

type MemberEnds = {
  start?: Record<string, unknown>;
  end?: Record<string, unknown>;
};

const memberEndEntries = (
  res: Record<string, unknown>,
): [string, MemberEnds][] =>
  asEntries(res.member_results)
    .map(([id, mr]): [string, MemberEnds] => [
      id,
      {
        start: mr?.local_start_forces as Record<string, unknown> | undefined,
        end: mr?.local_end_forces as Record<string, unknown> | undefined,
      },
    ])
    .filter(([, ends]) => ends.start && ends.end);

type MemberPeak = { x_frac: number; d: NumMap };

// Where each member's deflected shape is largest, between its nodes as well as
// at them: a single-span beam has no node at mid-span, so the node peaks miss
// its deflection. Global axes; there only when the model asks for the shape.
const memberPeakEntries = (
  res: Record<string, unknown>,
): [string, MemberPeak][] =>
  asEntries(res.member_results).flatMap(([id, mr]): [string, MemberPeak][] => {
    const peak = mr?.member_displacement_peak as
      | { x_frac?: unknown; displacement?: unknown }
      | null
      | undefined;
    const d = peak?.displacement;
    if (typeof peak?.x_frac !== "number" || !Array.isArray(d)) return [];
    const at = (i: number) => {
      const v: unknown = d[i];
      return typeof v === "number" && Number.isFinite(v) ? v : 0;
    };
    return [
      [id, { x_frac: peak.x_frac, d: { dx: at(0), dy: at(1), dz: at(2) } }],
    ];
  });

/**
 * Each member's end forces without fx, led by its axial force N (tension
 * positive): one number when it is the same at both ends, else N_start and
 * N_end. N and the end blocks are left out where they are zero throughout.
 */
function memberEndTable(rows: [string, MemberEnds][]): Record<string, unknown> {
  const axial = (ends: MemberEnds): [number, number] => [
    -(finite(ends.start?.fx) ?? 0),
    finite(ends.end?.fx) ?? 0,
  ];
  const peakN = Math.max(
    0,
    ...rows.flatMap(([, ends]) => axial(ends).map(Math.abs)),
  );
  const roundN = (v: number) =>
    Math.abs(v) < peakN * 1e-9 ? 0 : Number(v.toPrecision(6));
  return compactRows(
    rows,
    (ends) => [withoutFx(ends.start), withoutFx(ends.end)],
    (ends, compact) => {
      const [nStart, nEnd] = axial(ends).map(roundN);
      const start = compact(withoutFx(ends.start));
      return {
        ...(peakN > 1e-9
          ? nStart === nEnd
            ? { N: nStart }
            : { N_start: nStart, N_end: nEnd }
          : {}),
        ...(Object.keys(start).length
          ? { start, end: compact(withoutFx(ends.end)) }
          : {}),
      };
    },
  );
}

/**
 * The most tensile and the most compressed member, when there are both: the
 * peak N gives only the larger, and a strut's buckling check needs the other.
 */
function axialExtremes(records: Entry[]) {
  let tension: { N: number; member: string } | undefined;
  let compression: { N: number; member: string } | undefined;
  for (const [id, rec] of records) {
    const n = finite(rec.N);
    if (n === undefined) continue;
    if (!tension || n > tension.N) tension = { N: n, member: id };
    if (!compression || n < compression.N) compression = { N: n, member: id };
  }
  if (!tension || !compression) return undefined;
  const floor = 1e-6 * Math.max(tension.N, -compression.N);
  return tension.N > floor && compression.N < -floor
    ? { tension, compression }
    : undefined;
}

export const STRESS_CONVENTION =
  "member_stress: normal stress from N, My and Mz, tension positive. Elastic, full section, concrete uncracked; no shear, torsion or warping; not a check. On the combinations, or a load case you name.";

const PLATE_CONVENTION =
  "peak_plate_results: nx, ny, nxy per width and mx, my, mxy per width in each plate's own axes, von_mises on the worse of its two faces. The largest over the middle and the corners of the elements; node says which corner. On the combinations, or a load case you name.";

type PlateReader = ReturnType<typeof platePeaksOn>;

const PLATE_READERS = new WeakMap<object, PlateReader | null>();

function plateReaderOf(
  solved: Record<string, unknown>,
  results: Record<string, unknown>,
): PlateReader | null {
  if (!PLATE_READERS.has(results))
    PLATE_READERS.set(
      results,
      solved.model
        ? platePeaksOn(
            solved as unknown as FERS,
            results as unknown as ResultsBundle,
          )
        : null,
    );
  return PLATE_READERS.get(results)!;
}

interface StressReader {
  fieldOf: (res: Results) => StressField;
  /** Names of the sections no stress can be given for. */
  gaps: () => string[];
}

// An answer that is too long is made again, up to three times.
const READERS = new WeakMap<object, StressReader | null>();

/** Null without the model: a stress needs its sections. */
function stressReaderOf(solved: Record<string, unknown>): StressReader | null {
  if (!READERS.has(solved)) READERS.set(solved, newStressReader(solved));
  return READERS.get(solved)!;
}

function newStressReader(solved: Record<string, unknown>): StressReader | null {
  const doc = solved as unknown as FERS;
  if (!doc.model) return null;
  try {
    const model = stressModelOf(doc);
    const make = stressFieldsOn(model);
    const made = new WeakMap<Results, StressField>();
    const fieldOf = (res: Results) => {
      if (!made.has(res)) made.set(res, make(res));
      return made.get(res)!;
    };
    return {
      fieldOf,
      gaps: () => {
        try {
          return fieldOf({} as Results).gaps.map(
            ({ section }) => section.name || `section ${section.id}`,
          );
        } catch {
          return [];
        }
      },
    };
  } catch {
    return null;
  }
}

const hasStations = (mr: Record<string, unknown>) =>
  ["section_forces", "internal_force_series"].some(
    (key) => Array.isArray(mr?.[key]) && (mr[key] as unknown[]).length > 0,
  );

function stressExtremes(
  res: Record<string, unknown>,
  read: StressReader | null,
  pick: RowPick,
) {
  if (!read) return undefined;
  // Between its ends alone, a member's moment is not known.
  const rows = asEntries(res.member_results)
    .filter(inPick(pick.members))
    .filter(([, mr]) => hasStations(mr));
  if (!rows.length) return undefined;
  let max: { value: number; t: number; member: string } | undefined;
  let min: typeof max;
  try {
    const field = read.fieldOf(res as unknown as Results);
    for (const [member] of rows) {
      const s = field.of(member);
      if (!s) continue;
      if (!max || s.max.value > max.value) max = { ...s.max, member };
      if (!min || s.min.value < min.value) min = { ...s.min, member };
    }
  } catch {
    return undefined;
  }
  if (!max || !min || (max.value === 0 && min.value === 0)) return undefined;
  const row = ({ value, t, member }: typeof max) => ({
    sigma: Number(value.toPrecision(4)),
    member,
    x_frac: Number(t.toPrecision(3)),
  });
  return { max: row(max), min: row(min) };
}

const magnitude = (d: NumMap) => Math.hypot(d.dx ?? 0, d.dy ?? 0, d.dz ?? 0);
const fracOf = (p: MemberPeak) => Number(p.x_frac.toPrecision(4));

interface TableChoice {
  reactions: boolean;
  memberEnds: boolean;
  memberPeaks: boolean;
  /** Only for nodes the caller named: every node of every set is `results`' job. */
  nodeDisplacements: boolean;
}

/** The nodes and members an answer is held to; absent = all of them. */
interface RowPick {
  nodes?: Set<string>;
  members?: Set<string>;
}

/**
 * A selection as row sets. Naming one kind is asking about that kind: nodes
 * without members leave the member tables out, and the other way round, or
 * one node's displacement would arrive behind 28 members' end forces.
 */
function pickOf(selection: ResultSelection | undefined): RowPick & {
  tablesOfMembers: boolean;
  tablesOfNodes: boolean;
} {
  const nodes = selection?.nodes?.length ? new Set(selection.nodes) : undefined;
  const members = selection?.members?.length
    ? new Set(selection.members)
    : undefined;
  return {
    ...(nodes ? { nodes } : {}),
    ...(members ? { members } : {}),
    tablesOfMembers: !nodes || !!members,
    tablesOfNodes: !members || !!nodes,
  };
}

const inPick =
  <T>(ids: Set<string> | undefined) =>
  ([id]: [string, T]) =>
    !ids || ids.has(id);

const rowCount = (block: unknown) =>
  block && typeof block === "object" ? Object.keys(block).length : 0;

/**
 * What a result set holds. The engine's own summary counts support
 * DEFINITIONS as total_reaction_forces: 2 on a frame with four fixed bases,
 * which four eval sessions of 2026-12-14 could not explain. The supports are
 * counted here, and only when the answer has the reactions at all.
 */
function setCounts(res: Record<string, unknown>, supports: number) {
  const summary = (res.summary ?? {}) as Record<string, unknown>;
  // The rows first: the engine counts the pieces of a member it cut at a point
  // load (6 members in a model of 5), and merges them back in member_results.
  const count = (key: string, block: unknown) =>
    rowCount(block) || (finite(summary[key]) ?? 0);
  const plates = count("total_plate_forces", res.plate_results);
  return {
    nodes: count("total_displacements", res.displacement_nodes),
    members: count("total_member_forces", res.member_results),
    ...(plates ? { plates } : {}),
    ...(rowCount(res.reaction_nodes)
      ? { supports_with_a_reaction: supports }
      : {}),
  };
}

/**
 * One load case / combination reduced to its extremes: the largest force
 * component over all members and the largest displacement/reaction over all
 * nodes, each tagged with where it occurred. With `tables`, also the reaction
 * at every support and every member's end forces: an agent asked for a moment
 * over a support otherwise reads it off an envelope and gets the span moment.
 * With `pick`, the extremes and tables are of those nodes and members only;
 * the counts and reaction_sum stay the whole model's.
 */
function digestOneResult(
  res: Record<string, unknown>,
  tables?: TableChoice,
  pick: RowPick = {},
  stresses: StressReader | null = null,
  readPlates: PlateReader | null = null,
) {
  const stress = stressExtremes(res, stresses, pick);
  const plates =
    pick.members && !pick.nodes
      ? undefined
      : readPlates?.(res as unknown as Results, pick.nodes);
  // Both ends of each member's envelope: maximums AND minimums, since the
  // governing value can be either (sagging vs hogging).
  const memberRecords: Entry[] = [];
  for (const [id, mr] of asEntries(res.member_results).filter(
    inPick(pick.members),
  )) {
    for (const key of ["local_maximums", "local_minimums"]) {
      const rec = mr?.[key];
      if (rec && typeof rec === "object") {
        memberRecords.push([id, withAxialN(rec as Record<string, unknown>)]);
      }
    }
  }
  const forces = peakComponents(memberRecords);
  const axial = axialExtremes(memberRecords);
  const dispRows = asEntries(res.displacement_nodes).filter(inPick(pick.nodes));
  const disp = peakComponents(dispRows);
  const everyReaction = reactionEntries(res);
  const reactionRows = everyReaction.filter(inPick(pick.nodes));
  const reactions = peakComponents(reactionRows);
  const reactionTotal = reactionSum(everyReaction);
  const endRows = tables?.memberEnds
    ? memberEndEntries(res).filter(inPick(pick.members))
    : [];
  const peakRows = memberPeakEntries(res).filter(inPick(pick.members));
  const largest = peakRows.reduce<[string, MemberPeak] | undefined>(
    (best, row) =>
      !best || magnitude(row[1].d) > magnitude(best[1].d) ? row : best,
    undefined,
  );

  return {
    counts: setCounts(res, everyReaction.length),
    peak_member_forces: forces.peak,
    peak_member_forces_at_member: forces.at,
    ...(axial ? { axial_extremes: axial } : {}),
    ...(stress ? { member_stress: stress } : {}),
    ...(plates ? { peak_plate_results: plates } : {}),
    peak_node_displacements: disp.peak,
    peak_node_displacements_at_node: disp.at,
    ...(tables?.nodeDisplacements && dispRows.length
      ? {
          node_displacements: compactRows(
            dispRows,
            (rec) => [rec],
            (rec, compact) => compact(rec),
          ),
        }
      : {}),
    ...(largest && magnitude(largest[1].d) > 1e-12
      ? {
          peak_member_displacement: {
            member: largest[0],
            x_frac: fracOf(largest[1]),
            ...Object.fromEntries(
              Object.entries(largest[1].d)
                .filter(([, v]) => Math.abs(v) > 1e-12)
                .map(([k, v]) => [k, Number(v.toPrecision(6))]),
            ),
          },
        }
      : {}),
    peak_reactions: reactions.peak,
    peak_reactions_at_node: reactions.at,
    ...(reactionTotal ? { reaction_sum: reactionTotal } : {}),
    ...(tables?.reactions && reactionRows.length
      ? {
          support_reactions: compactRows(
            reactionRows,
            (rec) => [rec],
            (rec, compact) => compact(rec),
          ),
        }
      : {}),
    ...(endRows.length ? { member_end_forces: memberEndTable(endRows) } : {}),
    ...(tables?.memberPeaks && peakRows.length
      ? {
          member_displacement_peaks: compactRows(
            peakRows,
            (p) => [p.d],
            (p, compact) => ({ x_frac: fracOf(p), ...compact(p.d) }),
          ),
        }
      : {}),
  };
}

/** A table is left out once it would run past this many rows over all its result sets. */
export const TABLE_MAX_ROWS = 150;

const IN_MAX_LABELS = 8;

// The engine writes the set's name and its own magnitudes into a message: one
// mechanism in ten combinations is one finding, shown in its first wording.
const sameFinding = (message: string) =>
  message.replace(/'[^']*'/g, "''").replace(/\d[\d.]*(e[+-]?\d+)?/gi, "#");

interface HoistedMessage {
  code: string;
  message: string;
  in: string[];
}

/**
 * Every solver error and warning once, with the result sets that carry it. A
 * mechanism used to sit inside each load case, behind everything else, and one
 * warning repeated in each of a few hundred combinations.
 */
function hoistMessages(sets: [label: string, res: Record<string, unknown>][]) {
  const isRead = readWarnings(sets.map(([, res]) => res));
  const collect = (kind: "errors" | "warnings"): HoistedMessage[] => {
    const byKey = new Map<string, HoistedMessage>();
    for (const [label, res] of sets) {
      const list = (res?.errors_and_warnings as Record<string, unknown>)?.[
        kind
      ];
      if (!Array.isArray(list)) continue;
      for (const m of list as { code?: unknown; message?: unknown }[]) {
        const code = String(m?.code ?? "");
        const message = String(m?.message ?? "");
        if (!isRead(res, code, message)) continue;
        const key = `${code}\u0000${sameFinding(message)}`;
        const seen = byKey.get(key);
        if (seen) seen.in.push(label);
        else byKey.set(key, { code, message, in: [label] });
      }
    }
    return [...byKey.values()].map((m) =>
      m.in.length > IN_MAX_LABELS
        ? {
            ...m,
            in: [
              ...m.in.slice(0, IN_MAX_LABELS),
              `and ${m.in.length - IN_MAX_LABELS} more`,
            ],
          }
        : m,
    );
  };
  return { errors: collect("errors"), warnings: collect("warnings") };
}

type FrameDigest = ReturnType<typeof digestOneResult>;

const isOfSolids = (d: SolidSetDigest | FrameDigest): d is SolidSetDigest =>
  "solid_bodies" in d;

/**
 * Reduce a full solve result to something an agent can read in one breath:
 * the verdict and every solver error first, then peak forces / displacements / reactions per
 * load case and combination, the reaction at each support and each member's end
 * forces, and the unity-check headline. Units are the model's (SI base by
 * default: metres, newtons, pascals).
 */
export function digestSolveResult(
  result: Record<string, unknown>,
  opts: DigestOptions = {},
): unknown {
  const results = (result.results ?? {}) as Record<string, unknown>;
  const everyCase = asEntries(results.loadcases);
  const everyCombo = asEntries(results.loadcombinations);
  const selected =
    opts.resolved ??
    (hasSelection(opts.selection)
      ? resolveSelection(result, opts.selection!)
      : undefined);
  const sets = selected?.sets;
  const cases = sets
    ? everyCase.filter(([key]) => sets.loadcases.includes(key))
    : everyCase;
  const combos = sets
    ? everyCombo.filter(([key]) => sets.loadcombinations.includes(key))
    : everyCombo;
  const pick = pickOf(selected?.applied);
  const maxRows = opts.tableMaxRows ?? TABLE_MAX_ROWS;

  // The tables go on what a design reads: the combinations, or the load cases
  // of a model that has none; or on the sets the caller named.
  const tableSets = sets
    ? [...combos, ...cases]
    : combos.length
      ? combos
      : cases;
  const most = (count: (res: Record<string, unknown>) => number) =>
    Math.max(0, ...tableSets.map(([, res]) => count(res)));
  const supports = pick.tablesOfNodes
    ? most((res) => reactionEntries(res).filter(inPick(pick.nodes)).length)
    : 0;
  const members = pick.tablesOfMembers
    ? most((res) => memberEndEntries(res).filter(inPick(pick.members)).length)
    : 0;
  const peaks = pick.tablesOfMembers
    ? most((res) => memberPeakEntries(res).filter(inPick(pick.members)).length)
    : 0;
  const namedNodes = pick.nodes?.size ?? 0;
  const tables: TableChoice = {
    reactions: pick.tablesOfNodes && tableSets.length * supports <= maxRows,
    memberEnds: pick.tablesOfMembers && tableSets.length * members <= maxRows,
    memberPeaks: pick.tablesOfMembers && tableSets.length * peaks <= maxRows,
    nodeDisplacements:
      namedNodes > 0 && tableSets.length * namedNodes <= maxRows,
  };
  const leftOut = [
    ...(tables.reactions || !pick.tablesOfNodes
      ? []
      : [`support_reactions (${supports} supports)`]),
    ...(tables.memberEnds || !pick.tablesOfMembers
      ? []
      : [`member_end_forces (${members} members)`]),
    ...(namedNodes > 0 && !tables.nodeDisplacements
      ? [`node_displacements (${namedNodes} nodes)`]
      : []),
  ];
  const peaksLeftOut =
    tables.memberPeaks || !pick.tablesOfMembers
      ? []
      : [`member_displacement_peaks (${peaks} members)`];
  const stresses = stressReaderOf(opts.solved ?? result);
  const readPlates = plateReaderOf(opts.solved ?? result, results);
  const solids = solidReaderOf(
    opts.solved ?? result,
    results,
    tableSets.length,
  );
  const digestMap = (entries: Entry[], withTables: boolean) =>
    Object.fromEntries(
      entries.map(([name, res]) => [
        name,
        // A solid stands by itself: beside it there are no nodes, members or plates.
        solids?.read(res, withTables) ??
          digestOneResult(
            res,
            withTables ? tables : undefined,
            pick,
            withTables ? stresses : null,
            withTables ? readPlates : null,
          ),
      ]),
    );

  // Every set's, whatever the answer is held to: a mechanism in a combination
  // the caller did not name is still a mechanism.
  const messages = hoistMessages([
    ...everyCase.map(([name, res]): [string, typeof res] => [
      `load case ${name}`,
      res,
    ]),
    ...everyCombo.map(([name, res]): [string, typeof res] => [
      `combination ${name}`,
      res,
    ]),
  ]);
  const unitSettings = (result.settings as Record<string, unknown> | undefined)
    ?.unit_settings as
    | { lengthUnit?: string; forceUnit?: string; pressureUnit?: string }
    | undefined;

  const unity = results.unity_check_results;
  const unityHeadline = Array.isArray(unity)
    ? unity
        .filter((c) => !isQuickChecksCarrier(c))
        .map((c) => {
          const check = c as Record<string, unknown>;
          const gov = check.governing as Record<string, unknown> | undefined;
          return {
            check_id: check.check_id,
            name: check.name,
            // A check that evaluated nothing has no governing entity.
            status: gov?.status ?? check.status ?? null,
            utilization: gov?.utilization ?? null,
            governing_entity: gov?.entity ?? null,
            ...concreteDigest(c, unitSettings?.lengthUnit),
          };
        })
    : [];

  const modal = results.modal as Record<string, unknown> | undefined;
  const bucklingRuns = asEntries(results.buckling_runs).map(([, run]) => ({
    reference: run.reference ?? null,
    // The reference is an id; agents matched ids to combinations by guessing
    // their creation order (eval 2026-12-21, M02).
    name: bucklingRunLabel(
      (run.reference ?? null) as BucklingRef | null,
      loadNamesOf(result),
    ),
    ...(run.error ? { error: run.error } : {}),
    ...(run.results
      ? summarizeBuckling(run.results as Record<string, unknown>)
      : {}),
  }));
  // With several runs the engine's `buckling` is a copy of the first, which
  // read as the only one.
  const buckling =
    bucklingRuns.length > 1
      ? undefined
      : (results.buckling as Record<string, unknown> | undefined);
  const lengths = pick.tablesOfMembers
    ? effectiveLengths(
        results,
        loadNamesOf(result),
        sets,
        pick,
        Math.min(LENGTHS_MAX_ROWS, Math.max(LENGTHS_MIN_ROWS, maxRows)),
      )
    : undefined;
  const loadCaseFailures = results.load_case_failures;
  const assumptions = solveAssumptions(result);
  const caseDigests = digestMap(cases, sets ? true : combos.length === 0);
  const comboDigests = digestMap(combos, true);
  const held = selected
    ? {
        selection: {
          ...Object.fromEntries(
            Object.entries(selected.applied).map(([kind, ids]) => [
              kind,
              echoed(ids as string[]),
            ]),
          ),
          ...(selected.notFound.length
            ? { not_found: selected.notFound.map(selectionMissText) }
            : {}),
          // An agent passed the load case ids it had just been given and got
          // twenty combinations (eval 2026-12-28, G-wind-shed).
          ...(selected.shared
            ? {
                read_as_combinations: `${listed(selected.shared.ids)}: load cases have these ids too. For a load case give its name, e.g. "${selected.shared.example}".`,
              }
            : {}),
          covers:
            "The extremes and tables below, and `results`, are of this selection only; nodes named without members leave the member tables out, and the other way round. verdict, errors, warnings, counts and reaction_sum are the whole model's. `results` has no checks, modes or plate mesh under a selection.",
        },
      }
    : {};
  const everyDigest = [
    ...Object.values(caseDigests),
    ...Object.values(comboDigests),
  ];
  const ofSolids = everyDigest.filter(isOfSolids);
  const digests = everyDigest.filter((d) => !isOfSolids(d)) as FrameDigest[];
  const hasStress = digests.some((d) => d.member_stress);
  const hasPlates = digests.some((d) => d.peak_plate_results);
  const noStress =
    stresses &&
    [...cases, ...combos].some(([, res]) =>
      asEntries(res.member_results).some(([, mr]) => hasStations(mr)),
    )
      ? stresses.gaps()
      : [];
  const history = results.time_history
    ? summarizeTimeHistory(results.time_history as TimeHistoryResults, pick)
    : null;
  const hasAxial =
    "N" in (history?.combined.peak_member_forces ?? {}) ||
    digests.some(
      (d) =>
        "N" in d.peak_member_forces ||
        Object.values(d.member_end_forces ?? {}).some(
          (row) => "N" in (row as object) || "N_start" in (row as object),
        ),
    );

  return {
    detail: "summary",
    verdict: resultVerdict(results, verdictContextOf(result)),
    ...held,
    engine_version: results.engine_version ?? null,
    ...(unitSettings?.lengthUnit && unitSettings.forceUnit
      ? {
          units: {
            length: unitSettings.lengthUnit,
            force: unitSettings.forceUnit,
            ...(hasStress || hasPlates || solids
              ? { stress: unitSettings.pressureUnit ?? "Pa" }
              : {}),
          },
        }
      : {}),
    ...(hasAxial ? { sign_convention: AXIAL_SIGN_CONVENTION } : {}),
    ...(hasStress ? { stress_convention: STRESS_CONVENTION } : {}),
    ...(hasPlates ? { plate_convention: PLATE_CONVENTION } : {}),
    ...(solids
      ? {
          solid_convention: solids.convention(ofSolids),
          solid_meshes: solids.meshes,
        }
      : {}),
    ...(noStress.length
      ? {
          no_stress_for: {
            sections: echoed(noStress),
            reason:
              "The outline is not known, or does not fit the stated area and moments of inertia.",
          },
        }
      : {}),
    ...(assumptions ? { assumptions } : {}),
    errors: messages.errors,
    ...(messages.warnings.length ? { warnings: messages.warnings } : {}),
    load_cases: caseDigests,
    load_combinations: comboDigests,
    ...(unityHeadline.length ? { unity_checks: unityHeadline } : {}),
    ...(modal ? { modal: summarizeModal(modal) } : {}),
    ...(buckling ? { buckling: summarizeBuckling(buckling) } : {}),
    ...(bucklingRuns.length ? { buckling_runs: bucklingRuns } : {}),
    ...(lengths ? { member_effective_lengths: lengths } : {}),
    ...(results.seismic
      ? {
          seismic: summarizeSeismic(
            results.seismic as Record<string, unknown>,
            pick,
          ),
        }
      : {}),
    ...(history ? { time_history: rounded(history) } : {}),
    solve_failures: results.solve_failures ?? [],
    ...(Array.isArray(loadCaseFailures) && loadCaseFailures.length
      ? { load_case_failures: loadCaseFailures }
      : {}),
    ...(leftOut.length || peaksLeftOut.length
      ? {
          tables_left_out: `${[...leftOut, ...peaksLeftOut].join(" and ")} over ${tableSets.length} result sets: ${maxRows > 0 ? `past ${maxRows} rows` : "left out to fit one answer"}.${leftOut.length ? " Name the combinations, nodes or members you need and they fit." : ""}`,
        }
      : {}),
    note: solids
      ? 'Read `verdict` first: with usable false, no number here may be reported. reaction_sum is every reaction of the solid bodies added up: minus the load that was applied. For one result set, name it in combinations. detail:"standard" adds the greatest von Mises stress on each face.' +
        (unityHeadline.length
          ? ""
          : ' No check compares the stress with a limit yet: add_unity_check {"solid_stress":"VonMises"} does, with f_y unless it has a limit_MPa.')
      : 'Read `verdict` first: with usable false, no number here may be reported. Extremes, with the reaction at every support that carries one (support_reactions) and each member\'s end forces in its own axes (member_end_forces) on the combinations, or on the load cases of a model without any. reaction_sum is every support reaction added up: minus the load that was applied. An end force acts on the member at that end, so the moment over a support is the end moment of a member that meets it. For one value, name it: nodes:[5] adds those nodes\' displacements (node_displacements), combinations and members narrow the rest. detail:"standard" adds per-member envelopes, detail:"full" section forces and the complete internal-force series.',
  };
}

type Digests = Record<string, Record<string, unknown>>;

interface Largest {
  value: number;
  in: string;
  other_way?: Largest;
  [where: string]: unknown;
}

/** `value` beside `most` where it is the largest of the other sign, and no round-off. */
function putOtherWay(most: Largest | undefined, other: Largest) {
  if (!most || other.value * most.value >= 0) return;
  const least = Math.abs(most.other_way?.value ?? most.value * 1e-6);
  if (Math.abs(other.value) > least) most.other_way = other;
}

/**
 * The largest of each peak over a digest's result sets, with the set it is in:
 * what there is to say of forty combinations when their extremes, set by set,
 * are past one answer. A reaction and an axial force have the largest the other
 * way beside them: a column that lifts in the wind stood behind the snow that
 * presses it down.
 */
export function governingOverSets(
  digest: Record<string, unknown>,
  solved: Record<string, unknown>,
  resolved?: ResolvedSelection,
): Record<string, unknown> {
  const combos = Object.entries((digest.load_combinations ?? {}) as Digests);
  const cases = Object.entries((digest.load_cases ?? {}) as Digests);
  const sets = combos.length ? combos : cases;
  // Where the ULS moves most, no deflection can be read.
  const { load_combinations } = (solved.analysis ?? {}) as {
    load_combinations?: { name?: string; limit_state?: string | null }[];
  };
  const isSls = new Set(
    load_combinations
      ?.filter((c) => c.limit_state === "SLS")
      .map((c) => c.name),
  );
  const serviceable = combos.filter(([name]) => isSls.has(name));
  const serviceability = (greatest: (among: typeof sets) => object) =>
    serviceable.length && serviceable.length < sets.length
      ? {
          serviceability: {
            over: `${serviceable.length} SLS combinations`,
            ...greatest(serviceable),
          },
        }
      : {};
  const everySet = `${sets.length} ${combos.length ? "load combinations" : "load cases"}`;
  if (sets.some(([, set]) => set.solid_bodies)) {
    const held: Record<string, Largest> = {};
    const rows = (digestedReactions(sets) ?? []).map(
      ({ component, ...row }): [string, Largest] => [component, row],
    );
    for (const [component, row] of rows)
      if (Math.abs(row.value) > Math.abs(held[component]?.value ?? 0))
        held[component] = row;
    for (const [component, row] of rows) putOtherWay(held[component], row);
    return {
      over: everySet,
      solid_bodies: governingSolids(sets),
      ...(rows.length ? { reactions: held } : {}),
      ...serviceability((among) => ({
        displacement: governingSolids(among).displacement,
      })),
    };
  }
  const over = (
    peakKey: string,
    atKey: string,
    where: string,
    among = sets,
  ) => {
    const best: Record<string, Largest> = {};
    for (const [name, set] of among) {
      const at = (set[atKey] ?? {}) as Record<string, unknown>;
      for (const [component, value] of Object.entries(set[peakKey] ?? {})) {
        if (typeof value !== "number") continue;
        if (Math.abs(value) > Math.abs(best[component]?.value ?? 0)) {
          best[component] = { value, in: name, [where]: at[component] };
        }
      }
    }
    return best;
  };
  const memberForces = over(
    "peak_member_forces",
    "peak_member_forces_at_member",
    "member",
  );
  type Axial = { N: number; member: string };
  for (const [name, set] of sets) {
    const { N } = (set.peak_member_forces ?? {}) as Record<string, number>;
    const at = (set.peak_member_forces_at_member ?? {}) as { N?: string };
    const ends = Object.values(
      (set.axial_extremes ?? {}) as Record<string, Axial>,
    );
    for (const { N: value, member } of [{ N, member: at.N }, ...ends]) {
      if (typeof value === "number")
        putOtherWay(memberForces.N, { value, in: name, member });
    }
  }
  type Stress = { sigma: number };
  const stressOver = (end: "max" | "min", sign: 1 | -1) => {
    let best: Stress | undefined;
    for (const [name, { member_stress: extremes }] of sets) {
      const s = (extremes as Record<string, Stress> | undefined)?.[end];
      if (s && (!best || sign * s.sigma > sign * best.sigma))
        best = { ...s, in: name } as Stress;
    }
    return best;
  };
  const maxStress = stressOver("max", 1);
  const minStress = stressOver("min", -1);
  const plates: Record<string, Largest> = {};
  for (const [name, set] of sets) {
    const peaks = (set.peak_plate_results ?? {}) as PlatePeaks;
    for (const [component, { value, ...where }] of Object.entries(peaks)) {
      if (Math.abs(value) > Math.abs(plates[component]?.value ?? 0))
        plates[component] = { value, in: name, ...where };
    }
  }
  const displacements = (among: typeof sets) => {
    // A span sags between its nodes.
    let inSpan: Record<string, unknown> | undefined;
    for (const [name, { peak_member_displacement: peak }] of among) {
      if (
        peak &&
        magnitude(peak as NumMap) > magnitude((inSpan ?? {}) as NumMap)
      )
        inSpan = { ...peak, in: name };
    }
    return {
      node_displacements: over(
        "peak_node_displacements",
        "peak_node_displacements_at_node",
        "node",
        among,
      ),
      ...(inSpan ? { member_displacement: inSpan } : {}),
    };
  };
  const reactions = over("peak_reactions", "peak_reactions_at_node", "node");
  const raw = ((solved.results ?? {}) as Record<string, Digests | undefined>)[
    combos.length ? "loadcombinations" : "loadcases"
  ];
  const nodes = pickOf(resolved?.applied).nodes;
  for (const [name] of sets) {
    for (const [node, forces] of reactionEntries(raw?.[name] ?? {}).filter(
      inPick(nodes),
    )) {
      for (const [component, value] of Object.entries(forces)) {
        if (typeof value === "number")
          putOtherWay(reactions[component], { value, in: name, node });
      }
    }
  }
  return {
    over: everySet,
    member_forces: memberForces,
    ...(maxStress && minStress
      ? { member_stress: { max: maxStress, min: minStress } }
      : {}),
    ...(Object.keys(plates).length ? { plate_results: plates } : {}),
    ...displacements(sets),
    reactions,
    ...serviceability(displacements),
  };
}

/** What a part of an answer takes, in UTF-8. */
export const byteSize = (x: unknown) =>
  new TextEncoder().encode(JSON.stringify(x) ?? "").length;

/** The lists of a digest that can run to one entry for each result set. */
const PER_SET_LISTS = [
  "errors",
  "warnings",
  "solve_failures",
  "load_case_failures",
  "buckling_runs",
];
const PER_SET_KEPT = 10;
/** Never left out to fit: what the numbers are worth, and the largest of them. */
const FIRST_PARTS = [
  "detail",
  "verdict",
  "note",
  "units",
  "governing",
  "checks",
  "unity_checks",
  "check_beam",
  "errors",
  "model_warnings",
];

export type BucklingRun = { modes?: { alpha_cr?: unknown }[] };
export const lowestAlphaCr = ({ modes }: BucklingRun) =>
  Math.min(
    Infinity,
    ...(modes ?? [])
      .map((m) => m.alpha_cr)
      .filter((a): a is number => typeof a === "number" && a > 0),
  );

function shortList(key: string, list: unknown[]): unknown[] {
  if (key !== "buckling_runs") return list.slice(0, PER_SET_KEPT);
  return [...(list as BucklingRun[])]
    .sort((a, b) => lowestAlphaCr(a) - lowestAlphaCr(b))
    .slice(0, PER_SET_KEPT);
}

const setsNamedIn = (x: unknown): string[] =>
  x && typeof x === "object"
    ? Object.entries(x).flatMap(([key, value]) =>
        key === "in" && typeof value === "string"
          ? [value]
          : setsNamedIn(value),
      )
    : [];

/**
 * A digest within `max` bytes. The parts of the whole solve stay, their lists cut
 * short. Then come the result sets that hold an extreme of `governing` or are named
 * in `telling`, then the others, as many as fit: load cases beside combinations go
 * first, as a design reads the combinations. `trimmed` says what is not there.
 */
export function digestWithin<T extends Record<string, unknown>>(
  digest: T,
  max: number,
  telling: string[] = [],
): T {
  if (byteSize(digest) <= max) return digest;
  const cases = Object.entries((digest.load_cases ?? {}) as Digests);
  const combos = Object.entries((digest.load_combinations ?? {}) as Digests);
  const sets = combos.length ? combos : cases;

  const whole: Record<string, unknown> = {
    ...digest,
    ...("load_cases" in digest ? { load_cases: {} } : {}),
    ...("load_combinations" in digest ? { load_combinations: {} } : {}),
  };
  const gone: string[] = [];
  for (const key of PER_SET_LISTS) {
    const list = whole[key];
    if (!Array.isArray(list) || list.length <= PER_SET_KEPT) continue;
    whole[key] = shortList(key, list);
    gone.push(
      `${list.length - PER_SET_KEPT} of the ${list.length} ${key}${key === "buckling_runs" ? " (those with the lowest alpha_cr are here)" : ""}`,
    );
  }
  const about = (parts: string[]) =>
    [digest.trimmed, `Left out to fit: ${parts.join(", ")}.`]
      .filter(Boolean)
      .join(" ");
  // With room for the two parts that are named last.
  const taken = () => byteSize({ ...whole, trimmed: about(gone) }) + 100;
  while (taken() > max) {
    const [longest] = Object.keys(whole)
      .filter((key) => !FIRST_PARTS.includes(key) && key !== "trimmed")
      .sort((a, b) => byteSize(whole[b]) - byteSize(whole[a]));
    if (!longest || byteSize(whole[longest]) <= 2) break;
    delete whole[longest];
    gone.push(longest);
  }

  const first = new Set([...setsNamedIn(digest.governing), ...telling]);
  // Each measured once: measuring the growing answer again is quadratic, and this
  // runs on the share page's main thread.
  let room = max - taken();
  const kept = new Set(
    [
      ...sets.filter(([name]) => first.has(name)),
      ...sets.filter(([name]) => !first.has(name)),
    ]
      .filter((set) => (room -= byteSize(Object.fromEntries([set]))) >= 0)
      .map(([name]) => name),
  );
  const there = Object.fromEntries(sets.filter(([name]) => kept.has(name)));
  const noun = combos.length ? "load combinations" : "load cases";
  if (combos.length && cases.length) gone.unshift("the load cases");
  if (kept.size < sets.length) {
    const count = `${sets.length - kept.size} of the ${sets.length} ${noun}`;
    const holdsOne = sets.some(([name]) => first.has(name) && !kept.has(name));
    gone.unshift(
      digest.governing && !holdsOne
        ? `${count} (none holds an extreme)`
        : count,
    );
  }
  return {
    ...whole,
    ...(sets.length
      ? { [combos.length ? "load_combinations" : "load_cases"]: there }
      : {}),
    trimmed: about(gone),
  } as unknown as T;
}

export interface DigestOptions {
  /** The solved document, where `result` is its results only. */
  solved?: Record<string, unknown>;
  selection?: ResultSelection;
  /** `selection` already held against this document (resolveSelection). */
  resolved?: ResolvedSelection;
  /** Rows a table may run to over all its result sets; a host with a shorter answer gives fewer. */
  tableMaxRows?: number;
}

function summarizeModal(modal: Record<string, unknown>) {
  const modes = asEntries(modal.modes ?? modal).map(([, m]) => ({
    natural_frequency: m.natural_frequency,
    period: m.period,
    effective_mass: m.effective_mass,
  }));
  return modes.length ? { modes, ...warningsIn(modal) } : modal;
}

const warningsIn = ({ warnings }: Record<string, unknown>) =>
  Array.isArray(warnings) && warnings.length ? { warnings } : {};

function loadNamesOf(result: Record<string, unknown>): NamedLoads {
  const analysis = (result.analysis ?? {}) as Record<string, unknown>;
  const named = (list: unknown) =>
    (Array.isArray(list) ? list : []) as { id: number; name?: string | null }[];
  return {
    loadCases: named(analysis.load_cases),
    combinations: named(analysis.load_combinations),
  };
}

function summarizeBuckling(buckling: Record<string, unknown>) {
  const modes = asEntries(buckling.modes ?? buckling).map(([, m]) => ({
    mode: m.mode ?? null,
    // The engine's name is critical_load_factor. Reading only the aliases is how
    // every summary used to drop alpha_cr, the number buckling exists to report.
    alpha_cr: m.critical_load_factor ?? m.alpha_cr ?? m.eigenvalue ?? null,
    classification: m.classification ?? null,
  }));
  if (!modes.length) return buckling;
  return {
    ...(buckling.reference ? { reference: buckling.reference } : {}),
    modes,
    ...warningsIn(buckling),
  };
}

const LENGTHS_MAX_ROWS = 40;
const LENGTHS_MIN_ROWS = 10;

/**
 * Each member's effective length, where the buckling analysis was asked for
 * them. Without it two agents had alpha_cr and worked L_cr out by hand (eval
 * 2026-12-28, S02). A part of its own: digestWithin leaves out the longest one,
 * and inside `buckling` the table would take alpha_cr with it.
 */
function effectiveLengths(
  results: Record<string, unknown>,
  loads: NamedLoads,
  sets: SetKeys | undefined,
  pick: RowPick,
  maxRows: number,
) {
  const bundle = results as unknown as ResultsBundle;
  const runs = bucklingRunsOf(bundle).filter(
    (run) => run.results?.member_effective_lengths,
  );
  if (!runs.length) return undefined;
  const named = runs.filter((run) => {
    const key = runResultKey(bundle, run.reference, loads);
    return (
      key &&
      sets?.[
        key.type === "loadcase" ? "loadcases" : "loadcombinations"
      ].includes(key.id)
    );
  });
  const among = named.length ? named : runs;
  const factor = (run: (typeof runs)[number]) =>
    lowestAlphaCr(
      summarizeBuckling(
        run.results as unknown as Record<string, unknown>,
      ) as BucklingRun,
    );
  const run = among.reduce((a, b) => (factor(b) < factor(a) ? b : a));

  const members = bucklingLengthRows(run.results).filter(
    (row) => !pick.members || pick.members.has(String(row.memberId)),
  );
  const rows = members
    .filter((row) => row.lengthY != null || row.lengthZ != null)
    .sort((a, b) => (b.axialForce ?? 0) - (a.axialForce ?? 0));
  const about = (length: number | null, mode: number | null) =>
    length == null ? null : { L_cr: Number(length.toPrecision(6)), mode };
  return {
    run: bucklingRunLabel(run.reference, loads),
    members: Object.fromEntries(
      rows.slice(0, maxRows).map((row) => [
        row.memberId,
        {
          // The engine's reference force is compression positive.
          N: Number((-(row.axialForce ?? 0)).toPrecision(6)),
          about_y: about(row.lengthY, row.modeY),
          about_z: about(row.lengthZ, row.modeZ),
        },
      ]),
    ),
    note: [
      ...(among.length > 1
        ? [`Of ${among.length} runs, the one with the lowest alpha_cr.`]
        : []),
      ...(rows.length > maxRows
        ? [
            `The ${maxRows} most compressed of the ${rows.length} members with a length.`,
          ]
        : []),
      "L_cr = π·√(E·I/(alpha_cr·|N|)) of the lowest computed mode that bends the member about that local axis, not cut to the member's own length.",
      ...(rows.length < members.length
        ? [
            `Without one: ${members.length - rows.length} of ${members.length} members (not in compression, or bent by no computed mode).`,
          ]
        : []),
      "null: no computed mode bends it that way; a larger num_modes can find one, unless the model is held there.",
    ].join(" "),
  };
}

/** The largest of each component, with the member or the node it is at. */
function peaksOf(forces: Entry[], moved: Entry[], reactions: Entry[]) {
  const [ofForces, ofMoved, ofReactions] = [forces, moved, reactions].map(
    peakComponents,
  );
  return {
    peak_member_forces: ofForces!.peak,
    peak_member_forces_at_member: ofForces!.at,
    peak_node_displacements: ofMoved!.peak,
    peak_node_displacements_at_node: ofMoved!.at,
    peak_reactions: ofReactions!.peak,
    peak_reactions_at_node: ofReactions!.at,
  };
}

const SEISMIC_MODES_MAX = 5;

/**
 * A seismic analysis without its result sets, one per direction and one over
 * them, each as long as a load case. Passed on whole, they took the answer for
 * any building past its limit, and all of it was dropped: the base shear, the
 * share of the mass and the engine's warning that the share is too small.
 */
function summarizeSeismic(seismic: Record<string, unknown>, pick: RowPick) {
  // An envelope holds sizes: +E as its maximum, −E as its minimum.
  const envelope = (set: Record<string, unknown>) => ({
    note: "Of the earthquake alone. Sizes without a sign: each can act either way, and they do not add up.",
    ...peaksOf(
      asEntries(set.member_results)
        .filter(inPick(pick.members))
        .map(([id, mr]): Entry => {
          const { fx, ...rest } = (mr.local_maximums ?? {}) as NumMap;
          return [id, { N: fx, ...rest }];
        }),
      asEntries(set.displacement_nodes).filter(inPick(pick.nodes)),
      reactionEntries(set).filter(inPick(pick.nodes)),
    ),
  });
  const massOf = (mode: Record<string, unknown>) =>
    finite(mode.effective_mass_ratio) ?? 0;
  const direction = ({
    combined: _set,
    modes,
    ...rest
  }: Record<string, unknown>) => {
    const all = asEntries(modes).map(([, mode]) => mode);
    const largest = all
      .filter((mode) => massOf(mode) > 1e-3)
      .sort((a, b) => massOf(b) - massOf(a))
      .slice(0, SEISMIC_MODES_MAX)
      .map(({ mode, period, effective_mass_ratio, base_shear }) => ({
        mode,
        period,
        effective_mass_ratio,
        base_shear,
      }));
    return {
      ...rest,
      ...(all.length ? { num_modes: all.length, largest_modes: largest } : {}),
    };
  };
  const { warnings, ...methods } = seismic;
  return rounded({
    ...(Array.isArray(warnings) && warnings.length ? { warnings } : {}),
    ...Object.fromEntries(
      asEntries(methods).map(([name, method]) => [
        name,
        method?.combined
          ? {
              per_direction: asEntries(method.per_direction).map(([, d]) =>
                direction(d),
              ),
              combined: envelope(method.combined as Record<string, unknown>),
            }
          : method,
      ]),
    ),
  });
}

/** The ground motions of a time history without their series over time. */
const runsWithoutSeries = (runs: unknown) =>
  asEntries(runs).map(([, { nodes, directions, ...run }]) => ({
    ...run,
    directions: asEntries(directions).map(
      ([, { ground_accelerations: _g, base_shears: _b, ...axis }]) => axis,
    ),
    ...(rowCount(nodes)
      ? {
          nodes: asEntries(nodes).map(([, { node, peak_acceleration }]) => ({
            node,
            peak_acceleration,
          })),
        }
      : {}),
  }));

/** A time history as {@link summarizeSeismic} has it: no result sets and no series. */
function summarizeTimeHistory(history: TimeHistoryResults, pick: RowPick) {
  const { warnings, directions, runs, damping } = history;
  const sides = [history.maximum, history.minimum].map(
    (set) => (set ?? {}) as unknown as Record<string, unknown>,
  );
  const mean = isMeanOfPeaks(history)
    ? " Of each ground motion, and then the mean of these; base_shear in `directions` is such a mean too, with the ground_motion and the time of the greatest."
    : "";
  return {
    ...(Array.isArray(warnings) && warnings.length ? { warnings } : {}),
    note: "Accelerations are in m/s² and masses in kg. The series over time are left out.",
    directions: asEntries(directions).map(
      ([, { at_peak: _set, ...axis }]) => axis,
    ),
    combined: {
      note: `The largest over time of each value, with its sign; a static_load's part is in it. Each has its own moment: they do not add up.${mean}`,
      ...peaksOf(
        // Each side carries the extremes along the member of both.
        asEntries(sides[0]!.member_results)
          .filter(inPick(pick.members))
          .flatMap(([id, mr]) =>
            [mr.local_maximums, mr.local_minimums].map(
              (rec): Entry => [
                id,
                withAxialN((rec ?? {}) as Record<string, unknown>),
              ],
            ),
          ),
        sides
          .flatMap((set) => asEntries(set.displacement_nodes))
          .filter(inPick(pick.nodes)),
        sides.flatMap(reactionEntries).filter(inPick(pick.nodes)),
      ),
    },
    runs: runsWithoutSeries(runs),
    ...(damping ? { damping } : {}),
  };
}

// A member's force and displacement records, in the pairs that share columns.
const MEMBER_RECORD_PAIRS: [string, string][] = [
  ["local_maximums", "local_minimums"],
  ["maximums", "minimums"],
  ["local_start_forces", "local_end_forces"],
  ["start_node_forces", "end_node_forces"],
  ["local_displacement_start_node", "local_displacement_end_node"],
];

const isEmptyList = (v: unknown) => Array.isArray(v) && v.length === 0;

/** Six significant digits throughout; whole numbers (ids, counts) as they are. */
function rounded(value: unknown): unknown {
  if (typeof value === "number") {
    return Number.isFinite(value) && !Number.isInteger(value)
      ? Number(value.toPrecision(6))
      : value;
  }
  if (Array.isArray(value)) return value.map(rounded);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, rounded(v)]),
    );
  }
  return value;
}

interface Kept {
  endForces: boolean;
  stations: boolean;
  sectionForces: boolean;
}

/**
 * One result set as an agent reads it. The engine writes 17 digits and every
 * component: on a 20-node plane frame a node's displacement was 177
 * characters, of which the three numbers that are not zero need 50, and 16 of
 * the 20 reaction rows were nodes without a support. Left out here: components
 * that are zero in the whole set, a reaction row that carries nothing, a
 * member with nothing left, each member's deflected-shape stations (its peak
 * stays) and, unless the caller named them, the end forces the digest tabled.
 */
function leanSet(
  res: Record<string, unknown>,
  pick: ReturnType<typeof pickOf>,
  keep: Kept & { facesOfSolids: number },
): Record<string, unknown> {
  const {
    displacement_nodes,
    reaction_nodes,
    member_results,
    plate_results,
    solid_results,
    summary: _counts,
    errors_and_warnings,
    solver_diagnostics,
    ...rest
  } = res ?? {};

  const ofNodes = (block: unknown) =>
    pick.tablesOfNodes ? asEntries(block).filter(inPick(pick.nodes)) : [];
  const dispRows = ofNodes(displacement_nodes);
  const reactionRows = carrying(ofNodes(reaction_nodes));

  const memberRows = (
    pick.tablesOfMembers
      ? asEntries(member_results).filter(inPick(pick.members))
      : []
  ).map(([id, mr]): Entry => {
    const kept = { ...mr };
    if (!keep.stations) delete kept.member_displacements;
    if (!keep.sectionForces) delete kept.section_forces;
    if (!keep.endForces) {
      delete kept.local_start_forces;
      delete kept.local_end_forces;
    }
    return [id, kept];
  });
  const members = new Map<string, Record<string, unknown>>(
    memberRows.map(([id, mr]) => {
      const paired = new Set(MEMBER_RECORD_PAIRS.flat());
      return [
        id,
        Object.fromEntries(
          Object.entries(mr)
            .filter(([k, v]) => !paired.has(k) && !isEmptyList(v) && v != null)
            .map(([k, v]) => [k, rounded(v)]),
        ),
      ];
    }),
  );
  for (const pair of MEMBER_RECORD_PAIRS) {
    const rows = memberRows.filter(([, mr]) => pair.some((k) => mr[k]));
    if (!rows.length) continue;
    const table = compactRows(
      rows,
      (mr) => pair.map((k) => mr[k] as Record<string, unknown> | undefined),
      (mr, compact) =>
        Object.fromEntries(
          pair.filter((k) => mr[k]).map((k) => [k, compact(mr[k])]),
        ),
    );
    for (const [id, records] of Object.entries(table)) {
      Object.assign(members.get(id)!, records);
    }
  }
  const memberTable = Object.fromEntries(
    [...members].filter(([, mr]) => Object.keys(mr).length > 0),
  );

  const messages = errors_and_warnings as
    | { errors?: unknown[]; warnings?: unknown[] }
    | undefined;
  return {
    ...rest,
    ...(dispRows.length
      ? {
          displacement_nodes: compactRows(
            dispRows,
            (rec) => [rec],
            (rec, compact) => compact(rec),
          ),
        }
      : {}),
    ...(reactionRows.length
      ? {
          reaction_nodes: compactRows(
            reactionRows,
            (row) => [(row.nodal_forces ?? row) as Record<string, unknown>],
            (row, compact) =>
              row.nodal_forces
                ? { ...row, nodal_forces: compact(row.nodal_forces) }
                : compact(row),
          ),
        }
      : {}),
    ...(Object.keys(memberTable).length ? { member_results: memberTable } : {}),
    // Plates are neither nodes nor members: naming those is not asking for them.
    ...(rowCount(plate_results) && !pick.nodes && !pick.members
      ? { plate_results }
      : {}),
    ...(rowCount(solid_results)
      ? { solid_results: stressOnFaces({ solid_results }, keep.facesOfSolids) }
      : {}),
    // Those on solids are long, and all of them are at the top of the answer.
    ...(messages?.errors?.length ||
    (messages?.warnings?.length && !rowCount(solid_results))
      ? { errors_and_warnings }
      : {}),
    ...(solver_diagnostics
      ? { solver_diagnostics: rounded(solver_diagnostics) }
      : {}),
  };
}

/**
 * `results` of a standard answer: the sets and rows it is held to, each lean.
 * Under a selection it is those result sets and nothing else: the checks, the
 * modes and the plate mesh of the whole model were 42,000 of the 42,500
 * characters of "one member in one combination" on a shed with code checks,
 * and their headlines are in the digest above.
 */
function leanResults(
  { solid_meshes, ...results }: Record<string, unknown>,
  selected: ResolvedSelection | undefined,
  kept: Kept,
): Record<string, unknown> {
  const sets = selected?.sets;
  const cases = asEntries(results.loadcases).filter(
    ([key]) => !sets || sets.loadcases.includes(key),
  );
  const combos = asEntries(results.loadcombinations).filter(
    ([key]) => !sets || sets.loadcombinations.includes(key),
  );
  const pick = pickOf(selected?.applied);
  const solids =
    (cases.length + combos.length) * Math.max(1, rowCount(solid_meshes));
  const keep = {
    ...kept,
    facesOfSolids: Math.max(10, Math.floor(TABLE_MAX_ROWS / solids)),
  };
  const lean = (entries: Entry[]) =>
    Object.fromEntries(
      entries.map(([name, res]) => [name, leanSet(res, pick, keep)]),
    );
  const leanHistory = (history: Record<string, unknown>) => {
    const set = (res: unknown) =>
      leanSet(res as Record<string, unknown>, pick, keep);
    return {
      ...history,
      maximum: set(history.maximum),
      minimum: set(history.minimum),
      directions: asEntries(history.directions).map(([, axis]) => ({
        ...axis,
        at_peak: set(axis.at_peak),
      })),
      runs: runsWithoutSeries(history.runs),
    };
  };
  return {
    ...(selected ? {} : results),
    ...(results.time_history && !selected
      ? {
          time_history: leanHistory(
            results.time_history as Record<string, unknown>,
          ),
        }
      : {}),
    ...(results.loadcases ? { loadcases: lean(cases) } : {}),
    ...(results.loadcombinations ? { loadcombinations: lean(combos) } : {}),
  };
}

export interface ShapeOptions extends DigestOptions {
  /** The caller's own result_filter named the end forces: leave them in. */
  keepEndForces?: boolean;
  /** The same for the forces along the members. */
  keepSectionForces?: boolean;
  /** Every block of a selection: the deflected-shape stations stay too. */
  keepStations?: boolean;
}

/**
 * Shape a solve result for an MCP response according to the requested detail
 * level, and drop the HTML report unless it was asked for.
 *
 * `standard` is the digest followed by `results`. It used to be the solver's
 * whole document, which opens with the input model: an agent had to read past
 * its own input to reach a number, and a mechanism's error came after all of it.
 */
export function shapeSolveResult(
  result: Record<string, unknown>,
  detail: DetailLevel,
  includeReport: boolean,
  options: ShapeOptions | boolean = {},
): unknown {
  const opts: ShapeOptions =
    typeof options === "boolean" ? { keepEndForces: options } : options;
  const selected =
    opts.resolved ??
    (hasSelection(opts.selection)
      ? resolveSelection(result, opts.selection!)
      : undefined);
  const digestOpts = { ...opts, resolved: selected };
  if (detail === "summary") return digestSolveResult(result, digestOpts);
  let results = result.results as Record<string, unknown> | undefined;
  if (results && !includeReport && "report_html" in results) {
    const { report_html: _dropped, ...rest } = results;
    results = rest;
  }
  if (detail === "full")
    return results
      ? { ...result, results: withoutSolidPlaces(results) }
      : result;
  const { note: _summaryNote, ...digest } = digestSolveResult(
    result,
    digestOpts,
  ) as Record<string, unknown>;
  const rawFx = digest.sign_convention
    ? " There fx is the engine's own force on the member: compression positive in the envelopes and at its start (N = −fx)."
    : "";
  return {
    ...digest,
    detail: "standard",
    note: digest.solid_meshes
      ? "Read `verdict` first: with usable false, no number here may be reported. reaction_sum is every reaction of the solid bodies added up: minus the load that was applied. `results` below has the greatest von Mises stress on each face, away from sharp places. combinations narrows the answer to the result sets you name."
      : "Read `verdict` first: with usable false, no number here may be reported. The fields above are the solve reduced to its extremes, the reaction at every support that carries one (support_reactions) and each member's end forces in its own axes (member_end_forces); an end force acts on the member at that end, so the moment over a support is the end moment of a member that meets it. `results` below holds every member envelope, node displacement and reaction at six significant digits; a component that is zero throughout a result set is left out, and so is a reaction for a node that carries none." +
        rawFx +
        ' The input model is not repeated here: load_model returns it. combinations, nodes and members narrow the answer to what you name. detail:"full" adds section forces and the complete internal-force series.',
    results: results
      ? leanResults(results, selected, {
          endForces: opts.keepEndForces ?? false,
          stations: opts.keepStations ?? false,
          sectionForces: opts.keepSectionForces ?? false,
        })
      : {},
  };
}
