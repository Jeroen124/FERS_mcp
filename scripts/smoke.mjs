// Drives a built fers-mcp over stdio the way an MCP client does: initialize,
// list the tools, check a beam, solve a frame to a result file, import an IFC
// file. Exits non-zero on any surprise. Used locally and in CI.
//
//   node scripts/smoke.mjs dist/fers-mcp.cjs
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const entry = process.argv[2];
if (!entry) {
  console.error("usage: node scripts/smoke.mjs <fers-mcp.cjs>");
  process.exit(2);
}

const home = fs.mkdtempSync(path.join(os.tmpdir(), "fers-mcp-smoke-"));
const outDir = path.join(home, "results");
const fail = (msg) => {
  console.error(`SMOKE FAIL: ${msg}`);
  process.exitCode = 1;
};

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [path.resolve(entry), "--out-dir", outDir],
  env: { ...process.env, FERS_HOME: home, FERS_API_KEY: "" },
  stderr: "inherit",
});
const client = new Client({ name: "fers-mcp-smoke", version: "1.0.0" });
// A line on stdout that is not JSON-RPC: a library printed into the channel.
transport.onerror = (err) => fail(`stdout is not clean: ${err.message}`);
const t0 = Date.now();
await client.connect(transport);
console.log(
  `connected: ${client.getServerVersion()?.name} ${client.getServerVersion()?.version} in ${Date.now() - t0} ms`,
);

const text = (r) => r.content?.[0]?.text ?? "";

try {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  console.log(`tools: ${names.length}`);
  for (const must of [
    "solve_model",
    "check_beam",
    "render_report",
    "get_usage",
  ]) {
    if (!names.includes(must)) fail(`missing tool ${must}`);
  }
  for (const mustNot of ["get_balance", "buy_credits"]) {
    if (names.includes(mustNot)) fail(`unexpected tool ${mustNot}`);
  }

  let t = Date.now();
  const beam = await client.callTool({
    name: "check_beam",
    arguments: { span_m: 6, section: "IPE200", udl: 10 },
  });
  if (beam.isError) fail(`check_beam: ${text(beam)}`);
  const summary = JSON.parse(text(beam));
  console.log(
    `check_beam IPE200 6 m 10 kN/m: utilization ${summary.governing_utilization} (${summary.governing_check}) in ${Date.now() - t} ms`,
  );
  if (!(summary.governing_utilization > 0)) fail("no utilization");

  const frame = JSON.parse(
    text(
      await client.callTool({
        name: "create_frame",
        arguments: { bays: 2, storeys: 2 },
      }),
    ),
  );
  if (!frame.model_ref) fail("create_frame answered without a model_ref");
  t = Date.now();
  const solved = await client.callTool({
    name: "solve_model",
    arguments: { model_ref: frame.model_ref, detail: "full" },
  });
  if (solved.isError) fail(`solve_model: ${text(solved)}`);
  const payload = JSON.parse(text(solved));
  console.log(
    `solve_model full: ${text(solved).length} chars in the response, file ${payload.result_path} (${fs.statSync(payload.result_path).size} bytes) in ${Date.now() - t} ms`,
  );

  const usage = JSON.parse(
    text(await client.callTool({ name: "get_usage", arguments: {} })),
  );
  console.log(
    `get_usage: tier ${usage.tier}, limit ${usage.member_limit}, engine ${usage.engine_version}, licence ${usage.licence?.state}`,
  );
  if (usage.tier !== "free") fail("expected the Free tier without a key");

  // The parser is installed beside the bundle and finds its own .wasm.
  t = Date.now();
  const portal = await client.callTool({
    name: "import_ifc",
    arguments: {
      path: fileURLToPath(
        new URL("../test/fixtures/portal_ifc2x3_mm.ifc", import.meta.url),
      ),
    },
  });
  if (portal.isError) fail(`import_ifc: ${text(portal)}`);
  else {
    const read = JSON.parse(text(portal));
    console.log(
      `import_ifc portal: ${read.import?.members} members, ${read.import?.nodes} nodes, ${read.import?.supports} supports in ${Date.now() - t} ms`,
    );
    if (!read.model_ref) fail("import_ifc answered without a model_ref");
    if (read.import?.members !== 3) fail("import_ifc: expected 3 members");
  }
  // The parser prints its complaint about a file that is not IFC; that must
  // go to stderr, and the answer must be an error, not a dropped connection.
  const junk = path.join(home, "junk.ifc");
  fs.writeFileSync(junk, '{"model": {}}');
  const refused = await client.callTool({
    name: "import_ifc",
    arguments: { path: junk },
  });
  if (!refused.isError) fail("import_ifc read a file that is not IFC");
} finally {
  await client.close();
  fs.rmSync(home, { recursive: true, force: true });
}
if (!process.exitCode) console.log("SMOKE OK");
