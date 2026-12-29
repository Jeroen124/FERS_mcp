// The local host's wiring of the MCP core: the engine on this machine, drafts
// and saved models under ~/.fers, and the licence token as the only call home.
import fs from "node:fs/promises";
import path from "node:path";
import {
  ENTERPRISE_MEMBER_LIMIT,
  FREE_MEMBER_LIMIT,
  FREE_TIER_USE,
  PRO_MEMBER_LIMIT,
  PRO_TIER_USE,
} from "~/lib/limits";
import { memberLimitOf } from "~/lib/plan";
import type { McpDeps } from "~/lib/mcp-core/types";
import { fileDrafts } from "./fileDrafts";
import { fileModels } from "./fileModels";
import { readIfcFile } from "./ifcFile";
import { readStepFile } from "./stepFile";
import type { Licence } from "./licence";
import type { LocalEngine } from "./localEngine";

export interface LocalDepsOptions {
  engine: LocalEngine;
  licence: Licence;
  /** Root for drafts/ and models/ (default ~/.fers). */
  home: string;
  /** Where detail:"full" results are written; null keeps them in the response. */
  outDir: string | null;
  now?: () => number;
}

/** Explains the tier that ran, for get_usage and the member-limit error. */
export function tierHint(licence: Licence): string {
  const s = licence.status();
  if (s.tier === "enterprise") {
    return `This run used the Enterprise tier (up to ${ENTERPRISE_MEMBER_LIMIT} members).`;
  }
  if (s.tier === "premium") {
    return `This run used the Pro tier (up to ${PRO_MEMBER_LIMIT} members and as many plate elements).`;
  }
  const why =
    s.state === "no_key"
      ? "no FERS_API_KEY is set"
      : s.state === "rejected"
        ? "FERS Cloud rejected the FERS_API_KEY"
        : s.state === "offline"
          ? "the licence could not be checked (offline)"
          : "the API key belongs to a Free account";
  return `This run used the Free tier (${FREE_TIER_USE}, up to ${FREE_MEMBER_LIMIT} members and as many plate elements) because ${why}. A Pro key in FERS_API_KEY covers commercial use and raises both limits to ${PRO_MEMBER_LIMIT}.`;
}

export function localDeps(o: LocalDepsOptions): McpDeps {
  const now = o.now ?? Date.now;
  return {
    solve: (modelJson) => o.engine.solve(modelJson),
    renderReports: (json) => o.engine.renderReports(json),
    ...(o.outDir
      ? {
          saveResult: async (solved, label) => {
            await fs.mkdir(o.outDir!, { recursive: true });
            const stamp = new Date(now()).toISOString().replace(/[:.]/g, "-");
            const file = path.join(o.outDir!, `${stamp}-${label}.json`);
            await fs.writeFile(file, JSON.stringify(solved), "utf-8");
            return file;
          },
        }
      : {}),
    readIfcFile,
    readStepFile,
    drafts: fileDrafts(path.join(o.home, "mcp-drafts"), now),
    models: fileModels(path.join(o.home, "models"), now),
    account: {
      usage: async () => {
        // Refresh first, so the answer reflects the key as it is now.
        await o.licence.getToken();
        const licence = o.licence.status();
        return {
          solves_on_this_server: true,
          where: "on this machine, with the FERS engine",
          engine_version: await o.engine.version(),
          tier: licence.tier,
          member_limit: memberLimitOf(licence.tier),
          use: licence.tier === "free" ? FREE_TIER_USE : PRO_TIER_USE,
          tier_note: tierHint(o.licence),
          licence,
          metered: false,
          output_dir: o.outDir,
          data_dir: o.home,
        };
      },
    },
    report: (err) => {
      console.error("[fers-mcp]", err);
    },
  };
}
