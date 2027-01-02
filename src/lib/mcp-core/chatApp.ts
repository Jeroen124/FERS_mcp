// The result card the hosted server shows inside the chat (an MCP App,
// ext-apps spec 2026-01-26). The solve tools point at one `ui://` page; the
// host renders it under the tool's answer, and the page solves the model with
// the FERS engine on the user's machine, so FERS Cloud still runs no solver.
// Shared by the server (src/lib/mcp-core) and the page (src/mcp-app): keep it
// free of imports.

/** The card's first address: a chat app that holds an old tool list still asks for it. */
export const CHAT_APP_URI = "ui://fers/result.html";
/**
 * A chat app keeps a card page by its address (the Claude desktop app ran a
 * page from two deploys back), so every build of the page gets its own.
 */
export function chatAppUri(build: string): string {
  return `ui://fers/result-${build}.html`;
}
/** Matches every address the card has had; they all get today's page. */
export const CHAT_APP_URI_TEMPLATE = "ui://fers/{page}";
export function isChatAppPage(page: string): boolean {
  return /^result(-[0-9a-z]+)?\.html$/.test(page);
}
/** The built page and a short hash of it, which is what its address carries. */
export interface ChatAppPage {
  html: string;
  build: string;
}
export const CHAT_APP_MIME_TYPE = "text/html;profile=mcp-app";
export const CHAT_APP_EXTENSION = "io.modelcontextprotocol/ui";

/** App-only tools: the page calls them through the host; the model does not see them. */
export const CHAT_APP_MODEL_TOOL = "chat_app_model";
export const CHAT_APP_RESULTS_TOOL = "chat_app_results";

/**
 * The page solves on the chat's own thread, which freezes the card while it
 * runs; above this many members it hands the user the link instead.
 */
export const CHAT_SOLVE_MEMBER_LIMIT = 2000;
/** The same for the elements of solid parts: some four seconds. */
export const CHAT_SOLVE_SOLID_LIMIT = 5000;

/** get_results may wait this long for the card to report (seconds). */
export const CHAT_RESULTS_MAX_WAIT_S = 30;
/** What the solve tools tell the agent to wait: the card reported in ~5 s on claude.ai. */
export const CHAT_RESULTS_SUGGESTED_WAIT_S = 20;

/** What chat_app_model hands the page. */
export interface ChatAppModel {
  model_ref: string;
  /** The exact bytes to solve: a Pro solve token is bound to their SHA-256. */
  solve_json: string;
  solve_token: string | null;
  label: string;
  open_url: string;
  members: number | null;
  /** Analysis settings of the stored model that solve_json leaves out (shareSolveJson.ts). */
  input_not_used?: string[];
}

/** Where an in-chat solve stands, while get_results still answers waiting. */
export interface ChatSolveState {
  state: "solving" | "failed";
  since: string;
  error?: string;
}
