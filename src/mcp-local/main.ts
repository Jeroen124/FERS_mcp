// fers-mcp — the FERS MCP server on the user's own machine (stdio).
//
// Same tools as the hosted server at ferscloud.com/api/mcp, but solve_model,
// run_unity_checks, check_beam and render_report run the FERS engine here, in a
// worker thread. FERS Cloud is asked only for a licence token when FERS_API_KEY
// is set (Pro: up to 10,000 members); without one, solves run on the Free tier.
//
//   npx -y @ferscloud/fers-mcp [--out-dir <folder>] [--tools small]
//
// Environment: FERS_API_KEY, FERS_CLOUD_URL (default https://ferscloud.com),
// FERS_HOME (default ~/.fers), FERS_MCP_OUT_DIR, FERS_MCP_TIMEOUT_S (default 300),
// FERS_MCP_TOOLS (full or small).
import "./stdioGuard";

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createFersMcpServer, SERVER_VERSION } from "~/lib/mcp-core/server";
import { makeLicence } from "./licence";
import { makeLocalEngine } from "./localEngine";
import { localDeps, tierHint } from "./localDeps";

const HELP = `fers-mcp ${SERVER_VERSION} — FERS structural FEM tools for MCP clients, solving on this machine.

Usage: fers-mcp [--out-dir <folder>] [--tools full|small]

  --out-dir <folder>  write the complete result of solve_model detail:"full" to a
                      file here and return its path instead of the whole document
  --tools small       nine tools with short descriptions and short answers, for
                      models that run on this device (8B class); default full
  --version           print the version
  --help              this text

Environment:
  FERS_API_KEY        a FersCloud API key; a Pro account raises the member limit
                      from 100 to 10,000. Without it every solve runs on the Free tier.
  FERS_CLOUD_URL      licence server (default https://ferscloud.com)
  FERS_HOME           drafts and saved models (default ~/.fers)
  FERS_MCP_OUT_DIR    same as --out-dir
  FERS_MCP_TIMEOUT_S  ceiling on one solve, seconds (default 300)
  FERS_MCP_TOOLS      same as --tools
`;

function parseArgs(argv: string[]) {
  const out: {
    outDir: string | null;
    tools: string | null;
    help: boolean;
    version: boolean;
  } = {
    outDir: null,
    tools: null,
    help: false,
    version: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--help" || a === "-h") out.help = true;
    else if (a === "--version" || a === "-v") out.version = true;
    else if (a === "--out-dir") out.outDir = argv[++i] ?? null;
    else if (a.startsWith("--out-dir="))
      out.outDir = a.slice("--out-dir=".length);
    else if (a === "--tools") out.tools = argv[++i] ?? null;
    else if (a.startsWith("--tools=")) out.tools = a.slice("--tools=".length);
    else {
      process.stderr.write(`fers-mcp: unknown argument ${a}\n\n${HELP}`);
      process.exit(2);
    }
  }
  return out;
}

/** The bundle ships solver-worker.cjs beside it; from source, use the repo's. */
function workerPath(): string {
  const bundled = path.join(__dirname, "solver-worker.cjs");
  if (fs.existsSync(bundled)) return bundled;
  return path.resolve(__dirname, "..", "..", "server", "solver-worker.js");
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  // Not in MCP mode yet, so stdout is still ours to write to.
  if (args.version) {
    process.stdout.write(`${SERVER_VERSION}\n`);
    return;
  }
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }

  const env = process.env;
  const outDirRaw = args.outDir ?? env.FERS_MCP_OUT_DIR ?? null;
  const toolsRaw = (args.tools ?? env.FERS_MCP_TOOLS ?? "").trim() || "full";
  if (toolsRaw !== "full" && toolsRaw !== "small") {
    process.stderr.write(
      `fers-mcp: --tools is full or small, not "${toolsRaw}"\n\n${HELP}`,
    );
    process.exit(2);
  }
  const timeoutS = Number(env.FERS_MCP_TIMEOUT_S ?? 300);
  const licence = makeLicence({
    apiKey: env.FERS_API_KEY?.trim() || null,
    baseUrl: env.FERS_CLOUD_URL?.trim() || "https://ferscloud.com",
  });
  const engine = makeLocalEngine({
    workerPath: workerPath(),
    timeoutMs:
      (Number.isFinite(timeoutS) && timeoutS > 0 ? timeoutS : 300) * 1000,
    getToken: () => licence.getToken(),
    tierHint: () => tierHint(licence),
  });

  // The licence is checked lazily, on the first solve or get_usage: a client
  // waits for `initialize`, and an offline start must not cost it a timeout.
  const server = createFersMcpServer(
    {
      userId: "local",
      isPremium: false,
      apiKeyId: null,
      mode: "local",
      toolset: toolsRaw,
    },
    localDeps({
      engine,
      licence,
      home: env.FERS_HOME
        ? path.resolve(env.FERS_HOME)
        : path.join(os.homedir(), ".fers"),
      outDir: outDirRaw ? path.resolve(outDirRaw) : null,
    }),
  );

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    await engine.shutdown().catch(() => undefined);
    await server.close().catch(() => undefined);
    process.exit(0);
  };
  process.stdin.on("close", () => void shutdown());
  process.on("SIGINT", () => void shutdown());
  process.on("SIGTERM", () => void shutdown());

  await server.connect(new StdioServerTransport());
}

main().catch((err) => {
  console.error("[fers-mcp] failed to start:", err);
  process.exit(1);
});
