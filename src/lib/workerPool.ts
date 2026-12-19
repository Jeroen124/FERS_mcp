// A small pool of worker threads that run the synchronous WASM solver off the
// calling thread, for the local MCP server (src/mcp-local), which solves on the
// user's machine and must keep answering the MCP client while a long solve runs.
//
// The pool is deliberately small: each worker holds its own WASM instance
// (~200 MB at peak on a 1,000-member rack), so the useful range is 1-2 rather
// than "one per core".
import fs from "node:fs";
import { Worker } from "node:worker_threads";

/** The worker could not be used at all — callers may fall back to solving in-process. */
export class SolverPoolUnavailableError extends Error {
  constructor(message = "Solver worker pool is unavailable.") {
    super(message);
    this.name = "SolverPoolUnavailableError";
  }
}

/** A solve exceeded its time limit and its worker was terminated. */
export class SolverTimeoutError extends Error {
  constructor(public readonly timeoutMs: number) {
    super(
      `The solve exceeded the ${Math.round(timeoutMs / 1000)} s limit and was aborted. Try a smaller model or fewer load combinations.`,
    );
    this.name = "SolverTimeoutError";
  }
}

export interface SolverPoolOptions {
  /** A plain CommonJS worker (see server/solver-worker.js), loaded by path. */
  workerPath: string;
  poolSize: number;
  /** Default ceiling on a job, queue time included. */
  timeoutMs: number;
}

export interface SolverPoolStats {
  completed: number;
  timedOut: number;
  failed: number;
  /** Workers retired because the engine threw instead of returning an error. */
  retired: number;
}

export interface SolverPool {
  /**
   * Run one solver export on a worker thread and return its raw response
   * string. The caller unwraps the envelope — see `unwrapSolverEnvelope`.
   *
   * @throws {SolverPoolUnavailableError} if no worker could be started.
   * @throws {SolverTimeoutError} if the job outran `timeoutMs`.
   */
  call(fn: string, args: unknown[], timeoutMs?: number): Promise<string>;
  /** False when the worker file is missing (unit tests, an old release). */
  available(): boolean;
  stats(): Readonly<SolverPoolStats>;
  /** Terminate every worker and drop anything queued. */
  shutdown(): Promise<void>;
}

type Job = {
  fn: string;
  args: unknown[];
  timeoutMs: number;
  /**
   * Absolute deadline, fixed when the job is created rather than when it is
   * dispatched: what matters to the caller is its *total* wait, and with a pool
   * this small a job can sit in the queue for most of it.
   */
  deadline: number;
  resolve: (raw: string) => void;
  reject: (err: Error) => void;
};

type Slot = {
  worker: Worker;
  busy: boolean;
  /** Settles the in-flight job when the worker dies underneath it. */
  abort: ((err: Error) => void) | null;
};

export function makeSolverPool(options: SolverPoolOptions): SolverPool {
  const { workerPath, poolSize } = options;
  const slots: Slot[] = [];
  const queue: Job[] = [];
  let seq = 0;
  let workerFileExists: boolean | null = null;
  const stats: SolverPoolStats = {
    completed: 0,
    timedOut: 0,
    failed: 0,
    retired: 0,
  };

  function available(): boolean {
    if (workerFileExists === null) {
      try {
        workerFileExists = fs.existsSync(workerPath);
      } catch {
        workerFileExists = false;
      }
    }
    return workerFileExists;
  }

  function spawn(): Slot | null {
    try {
      const worker = new Worker(workerPath);
      const slot: Slot = { worker, busy: false, abort: null };
      worker.on("error", (err: Error) => {
        slot.abort?.(err);
        retire(slot);
      });
      worker.on("exit", () => {
        slot.abort?.(new Error("The solver worker exited unexpectedly."));
        retire(slot);
      });
      // An idle worker must not hold the process open at shutdown.
      worker.unref();
      return slot;
    } catch {
      return null;
    }
  }

  function retire(slot: Slot): void {
    slot.abort = null;
    const i = slots.indexOf(slot);
    if (i !== -1) slots.splice(i, 1);
    pump();
  }

  function idleSlot(): Slot | null {
    const free = slots.find((s) => !s.busy);
    if (free) return free;
    if (slots.length < poolSize) {
      const fresh = spawn();
      if (fresh) {
        slots.push(fresh);
        return fresh;
      }
    }
    return null;
  }

  function pump(): void {
    while (queue.length > 0) {
      const slot = idleSlot();
      if (!slot) return;
      dispatch(slot, queue.shift()!);
    }
  }

  function dispatch(slot: Slot, job: Job): void {
    const remaining = job.deadline - Date.now();
    if (remaining <= 0) {
      // Spent its whole budget waiting for a free worker.
      stats.timedOut += 1;
      job.reject(new SolverTimeoutError(job.timeoutMs));
      return;
    }

    const id = ++seq;
    slot.busy = true;
    slot.worker.ref();

    let settled = false;
    const finish = () => {
      settled = true;
      clearTimeout(timer);
      slot.worker.off("message", onMessage);
      slot.abort = null;
    };

    const onMessage = (msg: {
      id?: number;
      ok?: boolean;
      raw?: string;
      code?: string;
      message?: string;
    }) => {
      // The worker also emits a { ready: true } notice with no id — ignore it.
      if (settled || !msg || msg.id !== id) return;
      finish();
      if (msg.ok) {
        slot.busy = false;
        slot.worker.unref();
        stats.completed += 1;
        job.resolve(msg.raw ?? "");
      } else {
        stats.failed += 1;
        if (msg.code === "solver_threw") {
          // The engine reports model errors in its {ok:false} envelope; a
          // throw is a WASM trap (a Rust panic surfaces as "unreachable"),
          // after which that instance's memory cannot be trusted. Replace it.
          stats.retired += 1;
          void slot.worker.terminate();
          retire(slot);
        } else {
          slot.busy = false;
          slot.worker.unref();
        }
        job.reject(new Error(msg.message ?? "The solver failed."));
      }
      pump();
    };

    const timer = setTimeout(() => {
      if (settled) return;
      finish();
      // A runaway solve cannot be cancelled cooperatively: the thread is inside
      // WASM and never returns to JS to check a flag. Terminating the worker is
      // the only way to reclaim it; idleSlot() spawns a replacement on demand.
      void slot.worker.terminate();
      retire(slot);
      stats.timedOut += 1;
      job.reject(new SolverTimeoutError(job.timeoutMs));
    }, remaining);

    slot.abort = (err: Error) => {
      if (settled) return;
      finish();
      job.reject(err);
    };

    slot.worker.on("message", onMessage);
    slot.worker.postMessage({ id, fn: job.fn, args: job.args });
  }

  function call(
    fn: string,
    args: unknown[],
    timeoutMs: number = options.timeoutMs,
  ): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      if (!available()) {
        reject(new SolverPoolUnavailableError());
        return;
      }
      const job: Job = {
        fn,
        args,
        timeoutMs,
        deadline: Date.now() + timeoutMs,
        resolve,
        reject,
      };
      const slot = idleSlot();
      if (slot) {
        dispatch(slot, job);
        return;
      }
      if (slots.length === 0) {
        // Nothing running and nothing spawnable — do not queue a job that can
        // never be picked up.
        workerFileExists = false;
        reject(
          new SolverPoolUnavailableError("No solver worker could be started."),
        );
        return;
      }
      queue.push(job);
    });
  }

  async function shutdown(): Promise<void> {
    const retired = slots.splice(0, slots.length);
    queue.length = 0;
    await Promise.all(
      retired.map((s) => s.worker.terminate().catch(() => undefined)),
    );
  }

  return { call, available, stats: () => ({ ...stats }), shutdown };
}
