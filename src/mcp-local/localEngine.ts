// The FERS engine on the user's machine: the nodejs wasm pack in one worker
// thread, so the stdio loop keeps answering the client while a long Pro solve
// runs, and a solve that traps or overruns costs a worker, not the server.
import { makeSolverPool } from "~/lib/workerPool";
import {
  SolverError,
  unwrapSolverEnvelope,
  withReportRequested,
} from "~/lib/wasmSolver";
import { MEMBER_LIMIT_ERROR_SUBSTRING } from "~/lib/limits";
import type { SolveOutcome } from "~/lib/mcp-core/types";

export interface LocalEngineOptions {
  /** server/solver-worker.js, shipped next to the bundle as solver-worker.cjs. */
  workerPath: string;
  timeoutMs: number;
  getToken(): Promise<string | null>;
  /** Appended to a member-limit error: which tier ran and how to raise it. */
  tierHint(): string;
}

export interface LocalEngine {
  solve(modelJson: string): Promise<SolveOutcome>;
  renderReports(solvedJson: string): Promise<Record<string, unknown>>;
  version(): Promise<string>;
  shutdown(): Promise<void>;
}

const TRAP_RE = /unreachable|RuntimeError/;

export function makeLocalEngine(opts: LocalEngineOptions): LocalEngine {
  const pool = makeSolverPool({
    workerPath: opts.workerPath,
    poolSize: 1,
    timeoutMs: opts.timeoutMs,
  });

  async function solve(modelJson: string): Promise<SolveOutcome> {
    const token = await opts.getToken();
    const input = withReportRequested(modelJson);
    let raw: string;
    try {
      raw = await pool.call(
        token ? "calculate_from_json_with_token" : "calculate_from_json",
        token ? [input, token] : [input],
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      return {
        kind: "error",
        message: TRAP_RE.test(message)
          ? `The FERS engine crashed on this model (${message}) and has been restarted. A very large model or a very fine plate mesh can run it out of memory: try a coarser mesh. Otherwise please report it with the model at https://ferscloud.com/support.`
          : message,
      };
    }
    try {
      return {
        kind: "ok",
        result: JSON.parse(unwrapSolverEnvelope(raw)) as Record<
          string,
          unknown
        >,
      };
    } catch (err) {
      let message = err instanceof Error ? err.message : String(err);
      if (
        err instanceof SolverError &&
        message.includes(MEMBER_LIMIT_ERROR_SUBSTRING)
      ) {
        message = `${message.replace(/\.$/, "")}. ${opts.tierHint()}`;
      }
      return { kind: "solver_error", message };
    }
  }

  async function renderReports(solvedJson: string) {
    const raw = await pool.call("render_reports_from_json", [solvedJson]);
    return JSON.parse(unwrapSolverEnvelope(raw)) as Record<string, unknown>;
  }

  return {
    solve,
    renderReports,
    version: () => pool.call("version", []),
    shutdown: () => pool.shutdown(),
  };
}
