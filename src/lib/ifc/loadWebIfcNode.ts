// The IFC parser for Node (tests, the local connector). The browser gets its
// own build of it in src/workers/ifc.worker.ts.

import { createRequire } from "node:module";
import path from "node:path";

import type { IfcSource } from "./readIfc";

let ready: Promise<IfcSource> | null = null;

export function loadWebIfcNode(): Promise<IfcSource> {
  ready ??= (async () => {
    const ifc = await import("web-ifc");
    const api = new ifc.IfcAPI();
    // Next to its own entry file, wherever the package manager put it.
    const entry = createRequire(import.meta.url).resolve("web-ifc");
    api.SetWasmPath(path.dirname(entry) + path.sep, true);
    await api.Init();
    return { ifc, api };
  })();
  return ready;
}
