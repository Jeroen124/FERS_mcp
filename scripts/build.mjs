// Builds dist/fers-mcp.cjs, the file the npm package @ferscloud/fers-mcp runs.
//
// The engine and the IFC parser stay external: each loads its .wasm from its
// own folder, so they must be installed beside the bundle, not inlined. The
// solver worker is loaded by path, so it is copied, not bundled.
import { build } from "esbuild";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const out = path.join(root, "dist");
fs.rmSync(out, { recursive: true, force: true });

await build({
  entryPoints: [path.join(root, "src", "mcp-local", "main.ts")],
  outfile: path.join(out, "fers-mcp.cjs"),
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node18",
  external: ["@ferscloud/fers-calculation", "web-ifc"],
  tsconfig: path.join(root, "tsconfig.json"),
  // CommonJS output has no import.meta; the IFC loader finds web-ifc's .wasm
  // from import.meta.url. "use strict" first, or it is no longer a directive.
  banner: {
    js: '#!/usr/bin/env node\n"use strict";\nconst __fersBundleUrl = require("node:url").pathToFileURL(__filename).href;',
  },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.url": "__fersBundleUrl",
  },
  legalComments: "eof",
  logLevel: "warning",
});

fs.copyFileSync(
  path.join(root, "server", "solver-worker.js"),
  path.join(out, "solver-worker.cjs"),
);
const mb = fs.statSync(path.join(out, "fers-mcp.cjs")).size / 1024 / 1024;
console.log(`dist/fers-mcp.cjs: ${mb.toFixed(2)} MB`);
