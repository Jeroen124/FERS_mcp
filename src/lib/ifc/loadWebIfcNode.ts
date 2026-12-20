// The IFC parser for Node (tests, the local connector, the hosted connector's
// file reader). The browser gets its own build of it in src/workers/ifc.worker.ts.

import { createRequire } from "node:module";
import path from "node:path";

import type { IfcSource } from "./readIfc";

let ready: Promise<IfcSource> | null = null;

async function start(wasmDir?: string): Promise<IfcSource> {
  const ifc = await import("web-ifc");
  const api = new ifc.IfcAPI();
  if (wasmDir !== "own") {
    const dir =
      wasmDir ??
      path.dirname(createRequire(import.meta.url).resolve("web-ifc"));
    api.SetWasmPath(dir + path.sep, true);
  }
  await api.Init();
  return { ifc, api };
}

/**
 * `wasmDir`: the folder that holds web-ifc's .wasm, or "own" to leave it to
 * web-ifc, which under plain Node looks next to its own file. Default: the
 * folder of the package's entry, looked up here, because under the tests'
 * jsdom web-ifc takes itself for a page. Next's server build must not use the
 * default: webpack turns `require.resolve` into a module number.
 *
 * `fresh`: a parser of its own, not the shared one (a start takes some 10 ms).
 * A long-running server takes one per file, so a file that breaks the parser
 * or grows its memory does not stay with the process.
 */
export function loadWebIfcNode(
  wasmDir?: string,
  { fresh = false }: { fresh?: boolean } = {},
): Promise<IfcSource> {
  if (fresh) return start(wasmDir);
  ready ??= start(wasmDir);
  // A failed start is not kept: the next call tries again.
  ready.catch(() => {
    ready = null;
  });
  return ready;
}
