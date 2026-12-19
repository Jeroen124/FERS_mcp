// Worker-thread host for the synchronous WASM solver.
//
// The engine's exports block for the entire duration of a solve — they are
// synchronous by design (see src/lib/solver.ts). On the main thread that
// freezes every other request in the process, /api/health included, because
// production runs a single Node process behind PM2. Here it blocks only this
// thread, so the site stays responsive while a large model is solving.
//
// Deliberately thin. It calls the named export and hands back the raw string;
// the `include_report_html` rewrite and the response-envelope unwrapping stay
// in src/lib/wasmSolver.ts so there is exactly one implementation of each and
// no chance of the two drifting apart.
//
// Plain CommonJS on purpose: it is loaded by path at runtime, not bundled by
// Next, so it must run as-is from the release directory.
const { parentPort } = require("node:worker_threads");

// Self-initialises the WASM binary at require() time — this is the expensive
// part, which is why the pool reuses workers rather than spawning per solve.
const wasm = require("@ferscloud/fers-calculation");

parentPort.on("message", (msg) => {
  const { id, fn, args } = msg;
  try {
    if (typeof wasm[fn] !== "function") {
      parentPort.postMessage({
        id,
        ok: false,
        code: "unsupported",
        message: `This solver build does not export ${fn}().`,
      });
      return;
    }
    parentPort.postMessage({ id, ok: true, raw: wasm[fn](...args) });
  } catch (err) {
    parentPort.postMessage({
      id,
      ok: false,
      code: "solver_threw",
      message: err && err.message ? err.message : String(err),
    });
  }
});

// Tells the pool the WASM binary finished initialising.
parentPort.postMessage({ ready: true });
