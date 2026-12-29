import { withoutRecords } from "~/lib/recordKeys";

export type FERSWASM = {
  calculate_from_json: (json: string) => string;
  calculate_from_json_with_token?: (json: string, token: string) => string;
  /**
   * Engine ≥ 0.2.131: one part of a solve split over several instances (see
   * solverParts.ts). `start_part…` solves its share of the load cases and waits
   * in the instance, `part_starts` gives their displacements for the others,
   * and `finish_part`, given every part's, solves the part's combinations.
   */
  start_part_from_json?: (json: string, index: number, count: number) => string;
  start_part_from_json_with_token?: (
    json: string,
    token: string,
    index: number,
    count: number,
  ) => string;
  part_starts?: () => Uint8Array;
  finish_part?: (starts: Uint8Array[]) => Uint8Array;
  merge_finished_parts?: (json: string, parts: Uint8Array[]) => string;
  merge_finished_parts_with_token?: (
    json: string,
    token: string,
    parts: Uint8Array[],
  ) => string;
  /**
   * Engine ≥ 0.2.98: one result set of this instance's last solve, in the
   * blocks asked for, without solving it again; see solverWorkerProtocol.ts.
   */
  results_for?: (request: string) => string;
  /** The names `results_for` answers to here, in the JSON envelope. */
  kept_result_sets?: () => string;
  /**
   * Engine ≥ 0.2.104: called with (done, total) as each load case,
   * combination and eigen analysis of this instance's solves and parts
   * finishes, and with done = 0 as each starts. Undefined stops it.
   */
  set_progress_listener?: (
    listener?: (done: number, total: number) => void,
  ) => void;
  load_fers_from_file?: (path: string) => string;
  /** Engine ≥ 0.2.179: one concrete section without a model; see concreteSection.ts. */
  concrete_section_resistance?: (json: string) => string;
};

/**
 * Ask the solver to embed the consolidated unity-check HTML report
 * (`analysis.options.include_report_html = true`) and to render each check's
 * authored narrative — its `report_template` — into `rendered_report` and that
 * report (`analysis.options.render_unity_reports = true`, solver ≥ 0.2.37), so
 * the UI can offer it. A no-op when the model has no `analysis.options` or isn't
 * valid JSON. Studio's own notes at the root stay behind: every solve on the main
 * thread and in Node passes here.
 *
 * An EXPLICIT `false` is honoured. The editor and the EC3 calculator set both
 * to true themselves; any other caller gets the report by default; an MCP
 * agent that only wants a bending moment can opt out and avoid carrying a
 * rendered HTML document in its context.
 */
export function withReportRequested(jsonData: string): string {
  try {
    const given = JSON.parse(jsonData);
    const model = withoutRecords(given);
    const opts = model?.analysis?.options;
    if (opts && typeof opts === "object") {
      if (opts.include_report_html !== false) opts.include_report_html = true;
      if (opts.render_unity_reports !== false) opts.render_unity_reports = true;
      return JSON.stringify(model);
    }
    if (model !== given) return JSON.stringify(model);
  } catch {
    /* fall through — leave the input untouched */
  }
  return jsonData;
}

/** Error thrown when the solver returns an `{ ok: false }` envelope (engine ≥ 0.2.41). */
export class SolverError extends Error {
  constructor(
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "SolverError";
  }
}

/**
 * Whether a trap is the engine running out of memory. Its panic hook writes
 * every panic to console.error before the trap; "capacity overflow" is a
 * request for more than wasm32's 2 GiB in one block. Running out of the 4 GB
 * itself traps with no panic at all: Rust reports a failed allocation on
 * stderr, which wasm32 does not have.
 */
export function trappedForMemory(
  message: string,
  panics: readonly string[],
): boolean {
  if (!/unreachable/i.test(message)) return false;
  const panic = panics.find((line) => /panicked at/i.test(line));
  return (
    panic === undefined ||
    /capacity overflow|memory allocation|out of memory/i.test(panic)
  );
}

/**
 * Runs `solve`, and throws a trap that ran out of memory as a SolverError
 * "OutOfMemory", reading the panic from what the engine wrote to
 * console.error meanwhile.
 */
export function codingMemoryTraps<T>(solve: () => T): T {
  const panics: string[] = [];
  const consoleError = console.error;
  console.error = (...args: unknown[]) => {
    panics.push(args.map(String).join(" "));
    consoleError.apply(console, args);
  };
  try {
    return solve();
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (!(e instanceof SolverError) && trappedForMemory(message, panics)) {
      throw new SolverError("OutOfMemory", message);
    }
    throw e;
  } finally {
    console.error = consoleError;
  }
}

/**
 * Unwrap the JSON response envelope every solver export now returns (engine ≥
 * 0.2.41): `{ ok: true, result }` → the result as a JSON string;
 * `{ ok: false, error }` → throws a {@link SolverError} carrying the structured
 * `code` + `message`. Replaces the old "does the output start with `{`?" sniffing.
 */
export function unwrapSolverEnvelope(raw: string): string {
  const env = JSON.parse(raw) as
    | { ok: true; result: unknown }
    | { ok: false; error?: { code?: string; message?: string } };
  if (!env.ok) {
    throw new SolverError(
      env.error?.code ?? "Error",
      env.error?.message ?? "Solver failed",
    );
  }
  return JSON.stringify(env.result);
}

/**
 * Like {@link unwrapSolverEnvelope} but returns the parsed `result` object
 * directly instead of re-stringifying it — so callers that need the object
 * (e.g. to run `ResultsBundleFromJSON`) avoid a redundant second `JSON.parse`.
 */
export function unwrapSolverEnvelopeObject(raw: string): unknown {
  const env = JSON.parse(raw) as
    | { ok: true; result: unknown }
    | { ok: false; error?: { code?: string; message?: string } };
  if (!env.ok) {
    throw new SolverError(
      env.error?.code ?? "Error",
      env.error?.message ?? "Solver failed",
    );
  }
  return env.result;
}

export function calculateWithAvailableSolver(
  wasm: FERSWASM,
  jsonData: string,
  solveToken: string | null,
): string {
  const input = withReportRequested(jsonData);
  const raw = codingMemoryTraps(() =>
    solveToken && typeof wasm.calculate_from_json_with_token === "function"
      ? wasm.calculate_from_json_with_token(input, solveToken)
      : wasm.calculate_from_json(input),
  );
  return unwrapSolverEnvelope(raw);
}
