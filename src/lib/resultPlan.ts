/**
 * How much of a solve's results the editor asks the engine for.
 *
 * The engine writes every result block of every load case and combination
 * into one JSON string. That is about 3.7 kB per member per result set, so a
 * 1,058-member rack with 35 result sets came to 138 MB and a 6,546-member one
 * to about 1 GB: more than a string in the browser can hold (512 MB), and the
 * solve failed after two minutes with the tab at 12 GB.
 *
 * Above a size the editor therefore asks for the lean blocks only (what the
 * checks, the report, the envelope numbers and the quick checks read across
 * all result sets) and loads the rest for the one result set on screen
 * ({@link loadResultSet}): read back from the solver that still holds the
 * solve, or else by solving that set alone ({@link detailModel}).
 */
import type { NodeDisplacement, Results, SolidBody } from "~/types";

import type { ResultBlock } from "./mcpResults";
import { placesOnOutside } from "./solid/model";

export type ResultPlan = "full" | "lean";

/**
 * Members times result sets from which the editor asks for the lean blocks:
 * about 90 MB of full results. Below it a solve returns everything, as it
 * always did.
 */
export const LEAN_FROM_MEMBER_SETS = 25_000;

/** The same for solids, in places on their outside: some 90 bytes of JSON each. */
export const LEAN_FROM_PLACE_SETS = 1_000_000;

/** What every result set keeps in a lean solve. */
export const LEAN_BLOCKS: readonly ResultBlock[] = [
  "local_envelopes",
  "node_displacements",
  "reactions",
];

interface Named {
  id: number;
  name?: string | null;
}

interface PlannedModel {
  model?: {
    members?: unknown[] | null;
    solid_bodies?: SolidBody[] | null;
  } | null;
  analysis?: {
    options?: { solve_loadcases?: boolean | null } | null;
    load_cases?: Named[] | null;
    load_combinations?: Named[] | null;
  } | null;
}

/** The result sets a solve of `model` returns, give or take a shared name. */
export function resultSetCount(model: PlannedModel): number {
  const analysis = model.analysis;
  return (
    (analysis?.options?.solve_loadcases === false
      ? 0
      : (analysis?.load_cases?.length ?? 0)) +
    (analysis?.load_combinations?.length ?? 0)
  );
}

export function planResults(model: PlannedModel): ResultPlan {
  const members = model.model?.members?.length ?? 0;
  const places = (model.model?.solid_bodies ?? []).reduce(
    (sum, body) => sum + placesOnOutside(body),
    0,
  );
  const sets = resultSetCount(model);
  return members * sets >= LEAN_FROM_MEMBER_SETS ||
    places * sets >= LEAN_FROM_PLACE_SETS
    ? "lean"
    : "full";
}

/**
 * The solve options for a plan. A lean solve leaves out the member deflected
 * shape too: it is not a filter block, and at 11 stations a member it is the
 * largest single part of the results.
 */
export function withResultPlan<T extends object>(
  options: T,
  plan: ResultPlan,
): T {
  if (plan === "full") return options;
  return {
    ...options,
    result_filter: [...LEAN_BLOCKS],
    include_member_deflected_shape: false,
  };
}

/**
 * `modelJson` asking for each member's deflected shape, as the editor's own
 * solve does: without it the sag of a member between its nodes is in no
 * result, and a frame's beam is one member. A model the editor would solve
 * lean is left as it is.
 */
export function withDeflectedShape(modelJson: string): string {
  let model: PlannedModel;
  try {
    model = JSON.parse(modelJson) as PlannedModel;
  } catch {
    return modelJson;
  }
  const options = model?.analysis?.options as
    | Record<string, unknown>
    | null
    | undefined;
  if (!options || typeof options !== "object") return modelJson;
  if (options.include_member_deflected_shape === true) return modelJson;
  if (planResults(model) !== "full") return modelJson;
  options.include_member_deflected_shape = true;
  return JSON.stringify(model);
}

export interface ResultSetRef {
  type: "loadcase" | "loadcombination";
  /** The set's key in the results bundle. */
  id: string;
}

/**
 * What the result set on screen carries: every block ("complete"); the lean
 * blocks while the rest loads; or the lean blocks for good ("unavailable": the
 * envelope of a lean bundle, or a set that could not be loaded).
 */
export type ResultDetail = "complete" | "loading" | "unavailable";

/**
 * Whether the set on screen has the lean blocks only: no end forces, no
 * diagram stations, no deflected shape. A view must then not show those as
 * zero.
 */
export function lacksDetail(detail: ResultDetail | undefined): boolean {
  return detail === "loading" || detail === "unavailable";
}

/**
 * A result set's load was stopped from outside (the solver was cancelled or
 * restarted, or a newer calculation took its place). Nothing is wrong with the
 * set: loading it again is the answer.
 */
export class ResultDetailInterrupted extends Error {
  constructor() {
    super("The loading of this result was interrupted.");
    this.name = "ResultDetailInterrupted";
  }
}

interface DetailAnalysis {
  options: object;
  load_cases?: Named[] | null;
  load_combinations?: Array<
    Named & { load_case_factors?: Array<{ load_case_id: number }> | null }
  > | null;
  imperfection_cases?: Array<{ load_combinations?: number[] | null }> | null;
}

interface DetailSource {
  model?: { members?: object[] | null } | null;
  analysis: DetailAnalysis;
}

/**
 * Where a combination solved alone starts from: nothing ("cold"), or its own
 * load cases, solved first ("load-cases"), as it does in a whole solve that
 * solves the load cases. The second is the whole solve's combination to the
 * bit, at the price of solving and returning those load cases as well.
 */
export type CombinationStart = "cold" | "load-cases";

/** What {@link detailModel} was given for one solve of {@link loadResultSet}. */
export interface DetailSolve {
  ref: ResultSetRef;
  name: string | null | undefined;
  start: CombinationStart;
}

/**
 * The model that solves one result set of `model` alone, with every block, or
 * null when the model does not say which set that is.
 *
 * A load case solved alone is the load case of the whole solve to the last
 * bit: load cases never read each other. A combination solved "cold" goes
 * without the load cases the whole solve started it from: in second order it
 * then agrees to the solver's tolerance, not to the bit, and in first order
 * with tension-only members it can settle on other working members.
 * {@link sameResultSet} is the check that it is the same answer, and
 * {@link loadResultSet} the way from one start to the other.
 *
 * Cases or combinations that share a name stay together: the engine keys
 * results by name, and numbers the ones that repeat it itself, "ULS (2)".
 */
export function detailModel<T extends DetailSource>(
  model: T,
  ref: ResultSetRef,
  name: string | null | undefined,
  start: CombinationStart = "cold",
): T | null {
  const analysis = model.analysis;
  const pick = <N extends Named>(list: N[] | null | undefined): N[] => {
    const all = list ?? [];
    const wanted = [name, ref.id, ref.id.replace(/ \(\d+\)$/, "")];
    for (const candidate of wanted) {
      const named = all.filter((item) => item.name === candidate);
      if (named.length > 0) return named;
    }
    return all.filter((item) => String(item.id) === ref.id);
  };

  const options: Record<string, unknown> = {
    ...analysis.options,
    include_report_html: false,
    render_unity_reports: false,
    include_member_deflected_shape: true,
  };
  delete options.result_filter;
  delete options.result_requests;

  // Checks, eigen analyses and the shaking belong to the whole solve.
  const rest: Record<string, unknown> = {
    ...analysis,
    options,
    unity_checks: [],
  };
  delete rest.modal;
  delete rest.buckling;
  delete rest.seismic;
  delete rest.time_history;

  if (ref.type === "loadcombination") {
    const combinations = pick(analysis.load_combinations);
    if (combinations.length === 0) return null;
    const ids = new Set(combinations.map((c) => c.id));
    rest.load_combinations = combinations;
    rest.imperfection_cases = (analysis.imperfection_cases ?? [])
      .map((imperfection) => ({
        ...imperfection,
        load_combinations: (imperfection.load_combinations ?? []).filter((id) =>
          ids.has(id),
        ),
      }))
      .filter((imperfection) => imperfection.load_combinations.length > 0);
    if (start === "load-cases" && startsFromLoadCases(model)) {
      const own = new Set(
        combinations.flatMap((c) =>
          (c.load_case_factors ?? []).map((factor) => factor.load_case_id),
        ),
      );
      const cases = (analysis.load_cases ?? []).filter((c) => own.has(c.id));
      rest.load_cases = cases;
      options.solve_loadcases = true;
      keepSelfWeightOf(options, cases);
    } else {
      options.solve_loadcases = false;
    }
    return { ...model, results: undefined, analysis: rest } as unknown as T;
  }

  const cases = pick(analysis.load_cases);
  if (cases.length === 0) return null;
  rest.load_cases = cases;
  rest.load_combinations = [];
  rest.imperfection_cases = [];
  options.solve_loadcases = true;
  keepSelfWeightOf(options, cases);
  return { ...model, results: undefined, analysis: rest } as unknown as T;
}

/** Self-weight goes into one named case; without that case it is no load. */
function keepSelfWeightOf(
  options: Record<string, unknown>,
  cases: Named[],
): void {
  if (
    options.enable_self_weight &&
    !cases.some((c) => c.id === options.self_weight_load_case_id)
  ) {
    options.enable_self_weight = false;
  }
}

const optionsOf = (model: DetailSource) =>
  model.analysis.options as { solve_loadcases?: unknown; order?: unknown };

/** Whether the whole solve starts a combination from its load cases' results. */
function startsFromLoadCases(model: DetailSource): boolean {
  return optionsOf(model).solve_loadcases !== false;
}

/**
 * Whether a combination's answer can depend on where it starts. In first
 * order a member that takes tension or compression only is switched on or off
 * from the starting point, and a diagonal at the edge of working can end up
 * either way: measured on a braced frame, 1e-3 of the largest displacement
 * apart, with other diagonals working. (In second order the engine gives such
 * a model no starting point at all, alone or not.)
 */
function dependsOnStart(model: DetailSource): boolean {
  const secondOrder =
    String(optionsOf(model).order ?? "").toUpperCase() === "NONLINEAR";
  return (
    !secondOrder &&
    (model.model?.members ?? []).some((member) => {
      const type = (member as { member_type?: unknown }).member_type;
      return type === "Tension" || type === "Compression";
    })
  );
}

const TRANSLATIONS = ["dx", "dy", "dz"] as const;

/** Largest translation of any node, and the largest difference between two sets. */
function displacementGap(
  a: { [key: string]: NodeDisplacement },
  b: { [key: string]: NodeDisplacement },
): { largest: number; gap: number } {
  let largest = 0;
  let gap = 0;
  for (const [id, da] of Object.entries(a)) {
    const db = b[id];
    for (const k of TRANSLATIONS) {
      largest = Math.max(largest, Math.abs(da[k]));
      gap = Math.max(gap, db ? Math.abs(da[k] - db[k]) : Math.abs(da[k]));
    }
  }
  return { largest, gap };
}

/**
 * Two solves of one result set agree to well inside what a table shows.
 * Measured on a 1,058-member second-order rack: 6e-6 of the largest
 * displacement.
 */
const SAME_SET_TOLERANCE = 1e-3;

/**
 * Whether `detail`, a result set solved alone, is the same answer as `lean`,
 * that set in the whole solve. Read on the node displacements, which both
 * carry and which every other block follows from.
 */
export function sameResultSet(lean: Results, detail: Results): boolean {
  const a = lean.displacement_nodes ?? {};
  const b = detail.displacement_nodes ?? {};
  const ids = Object.keys(a);
  if (ids.length !== Object.keys(b).length) return false;
  if (ids.some((id) => !(id in b))) return false;
  const { largest, gap } = displacementGap(a, b);
  return gap <= SAME_SET_TOLERANCE * largest;
}

/** Loaded sets the editor keeps: fewer as a set grows, 75 MB at 8,500 members. */
export function detailSetsToKeep(members: number): number {
  return Math.max(1, Math.min(12, Math.floor(20_000 / Math.max(1, members))));
}

/**
 * One result set of `model` with every block, once it has been checked
 * against `lean`, that set in the whole solve.
 *
 * `read` asks the solver that ran the whole solve for the set as it solved
 * it, and gives null when that solver cannot say any more. The set is then
 * solved alone. A combination is solved cold first, which is one solve. When
 * that is not the whole solve's answer it is solved again from its own load
 * cases, which is; a model whose answer can depend on the start goes there at
 * once.
 *
 * `solve` also hears which set it solves: a share link asks its server for a
 * token bound to those bytes, which the server builds the same way.
 */
export async function loadResultSet<T extends DetailSource>(
  model: T,
  ref: ResultSetRef,
  lean: Results,
  solve: (
    json: string,
    set: DetailSolve,
  ) => Promise<{
    loadcases: { [key: string]: Results };
    loadcombinations: { [key: string]: Results };
  } | null>,
  read?: (ref: ResultSetRef) => Promise<Results | null>,
): Promise<Results> {
  const kept = await read?.(ref);
  if (kept && sameResultSet(lean, kept)) return kept;
  const starts: CombinationStart[] =
    ref.type === "loadcombination" && startsFromLoadCases(model)
      ? dependsOnStart(model)
        ? ["load-cases"]
        : ["cold", "load-cases"]
      : ["cold"];
  for (const start of starts) {
    const alone = detailModel(model, ref, lean.name, start);
    if (!alone) {
      throw new Error(`The model has no ${ref.type} named "${ref.id}".`);
    }
    // The whole model again for every set: 17 ms at 8,546 members, of which
    // writing the unchanged part once would save 10.
    const bundle = await solve(JSON.stringify(alone), {
      ref,
      name: lean.name,
      start,
    });
    const sets =
      (ref.type === "loadcase"
        ? bundle?.loadcases
        : bundle?.loadcombinations) ?? {};
    const only = Object.values(sets);
    const detail = sets[ref.id] ?? (only.length === 1 ? only[0] : undefined);
    if (!detail) {
      throw new Error(`Solving "${ref.id}" alone returned no results for it.`);
    }
    if (sameResultSet(lean, detail)) return detail;
  }
  throw new Error(
    `Solving "${ref.id}" alone gave different displacements than the whole solve.`,
  );
}
