// What the hosted server answers instead of a solve.
//
// FERS Cloud runs no solver compute: a solve tool
// on the hosted server validates the model, parks it, and hands back a link that
// solves it in the user's browser, plus the ways to get results inside the chat:
// get_results once the user has opened the link, a sandbox, or the local server.

import type { SolveAssumptions } from "~/lib/solveAssumptions";
import {
  FREE_MEMBER_LIMIT,
  FREE_SOLID_LIMIT,
  FREE_TIER_USE,
  PRO_MEMBER_LIMIT,
  PRO_SOLID_LIMIT,
  PRO_TIER_USE,
} from "~/lib/limits";
import { CHAT_RESULTS_SUGGESTED_WAIT_S } from "./chatApp";

export const LOCAL_SERVER_HINTS = {
  npx: "npx -y @ferscloud/fers-mcp",
  claude_code:
    "claude mcp add --transport stdio fers --env FERS_API_KEY=<your key> -- npx -y @ferscloud/fers-mcp",
  claude_desktop: "https://ferscloud.com/mcp#local",
  docs: "https://ferscloud.com/mcp#local",
} as const;

export const PYTHON_HINT = "pip install FERS && fers solve model.json";

/** Members as the engine counts them for the tier limit (plates excluded). */
export function countMembers(modelJson: string): number | null {
  try {
    const doc = JSON.parse(modelJson) as {
      model?: { members?: unknown };
    };
    const members = doc.model?.members;
    return Array.isArray(members) ? members.length : 0;
  } catch {
    return null;
  }
}

/** The bodies of a model of solid parts, whose elements the solve counts. */
export function countSolids(modelJson: string): number {
  try {
    const doc = JSON.parse(modelJson) as {
      model?: { solid_bodies?: unknown };
    };
    const bodies = doc.model?.solid_bodies;
    return Array.isArray(bodies) ? bodies.length : 0;
  } catch {
    return 0;
  }
}

/**
 * Up to this size the model rides along inline, because the sandbox cannot
 * fetch the draft: Claude.ai's code sandbox reaches PyPI but not ferscloud.com.
 */
export const INLINE_MODEL_MAX_BYTES = 60 * 1024;

export interface SolveInBrowserArgs {
  openUrl: string;
  expiresAt: Date;
  modelRef: string;
  members: number | null;
  /** Bodies, of a model of solid parts: nearly all triangles, so the answer does not repeat it. */
  solids?: number;
  /** load_model gives the whole of it. */
  loadable?: boolean;
  validation?: { valid: boolean; warnings: unknown[] };
  /** The model, when the agent does not already hold it (a model_ref, a builder). */
  modelJson?: string;
  /** A check tool: the sandbox recipe runs `fers check` instead of `fers solve`. */
  checks?: boolean;
  /**
   * check_beam's steel grade as `fers sections get --material` spells it
   * ("S355", not "steel_S355"): the grade moves the EC3 buckling curves (S460: a0).
   */
  resizeGrade?: string;
  /** The host offers the in-chat result card (chatApp.ts). */
  chatApp?: boolean;
  /** What the browser will solve with: get_results carries the numbers only. */
  assumptions?: SolveAssumptions;
}

/** How an agent with a code sandbox gets the numbers into the chat itself. */
function sandboxRecipe(a: SolveInBrowserArgs) {
  const bytes =
    a.modelJson === undefined
      ? 0
      : new TextEncoder().encode(a.modelJson).length;
  const inline =
    a.modelJson !== undefined && !a.solids && bytes <= INLINE_MODEL_MAX_BYTES;
  const source =
    a.modelJson === undefined
      ? "Save the model JSON you passed to this tool as model.json."
      : inline
        ? "Save `model` below as model.json."
        : a.solids && a.loadable
          ? "Save what load_model returns for this model_ref as model.json."
          : `The model is ${Math.ceil(bytes / 1024)} kB, too large to send here: ${a.solids ? "" : "rebuild it in the sandbox, or "}use open_url.`;
  const run = a.checks
    ? "fers check model.json: each check's utilization and a verdict. Exit 0: every check passes; 6: one fails; 5: nothing decided, not a pass; 4: do not use the numbers."
    : "fers solve model.json --out results.json, then read results.loadcases / results.loadcombinations by name. Exit 4: do not use the numbers.";
  // Sizing loops spent minutes rediscovering these two facts (2026-11-27 harness test).
  const resize =
    a.resizeGrade === undefined
      ? []
      : [
          `Another section: fers sections get <NAME> --material ${a.resizeGrade} --json, copy its values over the matching keys of model.sections[0] (keep id and material), check again. Deflection under the characteristic load: fers check model.json --out out.json, then results.loadcases.Q.member_results["1"].member_displacement_peak.displacement in out.json (m).`,
        ];
  return {
    when: "You can run Python with internet access (Claude's code execution, a terminal): solve there and quote the numbers in the chat.",
    steps: ['pip install "FERS>=0.2"', source, run, ...resize],
    ...(inline ? { model: JSON.parse(a.modelJson!) as unknown } : {}),
  };
}

const LINK_STEP =
  "Give the user open_url. When they have opened it (signed in to FERS as this account), call get_results with model_ref: it returns the numbers to this chat.";

// The model cannot see whether the card rendered (claude.ai's Claude said a
// probe page was showing when it was not), so the wait is what tells it.
const CARD_STEP = `Call get_results now with model_ref and wait_seconds ${CHAT_RESULTS_SUGGESTED_WAIT_S}. In a chat that shows FERS's result card under this answer (claude.ai, ChatGPT), the model is solving there, on the user's computer, and the numbers arrive within seconds. If it still answers waiting, give the user open_url: it solves the model in their browser, and get_results returns the numbers once they have opened it (signed in to FERS as this account).`;

export function solveInBrowserPayload(a: SolveInBrowserArgs) {
  return {
    status: "solve_in_browser",
    open_url: a.openUrl,
    next_step: a.chatApp ? CARD_STEP : LINK_STEP,
    expires_at: a.expiresAt.toISOString(),
    model_ref: a.modelRef,
    ...(a.solids ? { solid_bodies: a.solids } : { members: a.members }),
    ...(a.assumptions ? { assumptions: a.assumptions } : {}),
    tier: {
      ...(a.solids
        ? {
            free_solid_element_limit: FREE_SOLID_LIMIT,
            pro_solid_element_limit: PRO_SOLID_LIMIT,
          }
        : {
            free_member_limit: FREE_MEMBER_LIMIT,
            pro_member_limit: PRO_MEMBER_LIMIT,
          }),
      free_use: FREE_TIER_USE,
      pro_use: PRO_TIER_USE,
      solves_at:
        "the tier of the account that made the link, for this model only",
    },
    ...(a.validation
      ? {
          validation: {
            valid: a.validation.valid,
            warnings: a.validation.warnings,
          },
        }
      : {}),
    in_chat_sandbox: sandboxRecipe(a),
    local_server: LOCAL_SERVER_HINTS,
    python: PYTHON_HINT,
    note: `This server does not run solves. ${a.chatApp ? "The result card in the chat, or open_url, solves the model on the user's computer" : "open_url solves the model in the user's browser and shows the results there"}, and get_results brings the numbers back to this chat. Without either: solve in your code sandbox (in_chat_sandbox) or install the local FERS MCP server (local_server). The link lives as long as the draft: 24 hours, or until 50 newer drafts exist.`,
  };
}
