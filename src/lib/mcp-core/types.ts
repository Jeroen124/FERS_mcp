// The seam between the FERS MCP tool surface and whatever hosts it.
//
// One server definition (server.ts) runs in two places: the hosted Next.js route
// (Postgres drafts, account billing, no solver) and the local stdio server on a
// user's machine (file drafts, the wasm engine in a worker thread, no billing).
// Everything that differs between the two is behind these interfaces; the tool
// code itself never imports Next, Prisma, Sentry, `fs` or `process.env`, and a
// test (importGraph.test.ts) fails the build if that changes.

import type { IfcExtract } from "~/lib/ifc/types";
import type { MutationResult } from "~/lib/mcpMutations";

import type { ChatAppModel, ChatAppPage, ChatSolveState } from "./chatApp";
import type { FeedbackOutcome, FeedbackReport } from "./feedback";
import type { Miss } from "./miss";

// "studio": inside a FERS Studio tab, for its assistant. The model is the one
// on screen and a solve is Studio's own Calculate (src/lib/assistant/studioHost.ts).
export type McpMode = "hosted" | "local" | "studio";

// "small": nine tools with short descriptions and short answers, for models
// that run on the user's own device (8B class), which the full list (~90 KB)
// does not fit. Chosen with the local server's --tools option.
export type McpToolset = "full" | "small";

export interface McpCtx {
  userId: string;
  isPremium: boolean;
  apiKeyId: string | null;
  mode: McpMode;
  toolset?: McpToolset;
}

export type SolveOutcome =
  | { kind: "ok"; result: Record<string, unknown> }
  /** The engine rejected the model; the message is its own wording. */
  | { kind: "solver_error"; message: string }
  /** Anything else that stopped the solve: timeout, worker death, licence. */
  | { kind: "error"; message: string }
  /** This host does not solve at all (the hosted server after 2.0). */
  | { kind: "unavailable" };

export interface DraftStash {
  ref: string;
  expiresAt: Date;
}

/** A draft that a browser can open and solve, via its public share URL. */
export interface BrowserSolveStash extends DraftStash {
  url: string;
}

export type ResolvedModelArg =
  | { ok: true; json: string; ref: string | null }
  | { ok: false; error: string };

export interface DraftsApi {
  stash(userId: string, modelJson: string, name?: string): Promise<DraftStash>;
  resolveModelArg(
    userId: string,
    args: { model?: unknown; model_ref?: unknown },
  ): Promise<ResolvedModelArg>;
  returnLikeInput(
    userId: string,
    inputRef: string | null,
    model: Record<string, unknown>,
  ): Promise<{ model_ref: string } | { model: Record<string, unknown> }>;
  /** Hosted only: park a model where /share/{slug} can solve it in the browser. */
  stashForBrowserSolve?(
    userId: string,
    modelJson: string,
    name?: string,
  ): Promise<BrowserSolveStash>;
  /**
   * Hosted only: the results the share page sent back for a browser-solve
   * draft. Absent → get_results is not registered.
   */
  browserResults?(
    userId: string,
    target: { ref?: string; slug?: string },
  ): Promise<BrowserResultsOutcome>;
  /**
   * Hosted only: what the in-chat result card solves for a browser-solve draft,
   * with a solve token at the account's tier. Marks the draft as solving in
   * the chat, so get_results knows a result is on its way.
   */
  chatAppModel?(
    userId: string,
    ref: string,
  ): Promise<{ ok: true; model: ChatAppModel } | { ok: false; error: string }>;
  /** Hosted only: the card's summary of its solve, or why it could not solve. */
  postChatAppResults?(
    userId: string,
    ref: string,
    outcome: { results: unknown } | { error: string },
  ): Promise<{ ok: true } | { ok: false; error: string }>;
}

export type BrowserResultsOutcome =
  | { status: "not_found"; error: string }
  | { status: "waiting"; open_url: string; in_chat?: ChatSolveState }
  | { status: "ready"; open_url: string; solved_at: string; results: unknown };

export interface SavedModelSummary {
  id: string;
  name: string;
  description: string | null;
  updatedAt: Date | string;
}

export interface ModelsApi {
  save(
    userId: string,
    input: { name: string; description: string | null; modelJson: string },
  ): Promise<({ ok: true } & SavedModelSummary) | { ok: false; error: string }>;
  load(
    userId: string,
    id: string,
  ): Promise<{ ok: true; modelJson: string } | { ok: false; error: string }>;
  list(userId: string): Promise<SavedModelSummary[]>;
}

export type SandboxTokenOutcome =
  | { ok: true; solve_token: string; expires_at: string; use: string }
  | { ok: false; error: string };

export interface AccountApi {
  usage(): Promise<Record<string, unknown>>;
  /**
   * A short-lived Pro solve token for a code sandbox that cannot reach FERS
   * Cloud (the engine checks it offline). Hosted only: the local server solves
   * here and holds its own licence.
   */
  sandboxToken?(): Promise<SandboxTokenOutcome>;
}

export type IfcFileOutcome =
  | { ok: true; fileName: string; extract: IfcExtract }
  | { ok: false; error: string };

/** A STEP import the host ran: the file, read and converted, or why not. */
export type StepImportOutcome =
  | { ok: true; fileName: string; result: MutationResult }
  | { ok: false; error: string };

/**
 * A file the user attached in a chat, as the tool call names it. The bytes
 * never pass through the call: the client sent them to the host beforehand.
 */
export interface ChatFile {
  id: string;
  name?: string;
  mimeType?: string;
  size?: number;
}

/** Hosted: the files a chat sent with this call, read by the host's parsers. */
export interface ModelFilesApi {
  /** Largest file each import takes, in bytes. */
  maxBytes: { ifc: number; step: number };
  readIfc(file: ChatFile): Promise<IfcFileOutcome>;
  /**
   * Read and convert in one: the STEP reader and three.js stay out of the core,
   * which each host reaches through its own reader (importGraph.test.ts).
   */
  importStep(
    file: ChatFile,
    args: Record<string, unknown>,
  ): Promise<StepImportOutcome>;
}

export interface McpDeps {
  solve(
    modelJson: string,
    opts: { idempotencyKey?: string },
  ): Promise<SolveOutcome>;
  /** Absent → the render_report tool is not registered. */
  renderReports?(solvedJson: string): Promise<Record<string, unknown>>;
  /**
   * Where a host can write files (the local server with an output folder): keep
   * a full solved document out of the conversation. Returns the file's path.
   */
  saveResult?(solved: Record<string, unknown>, label: string): Promise<string>;
  /**
   * The longest solve answer this host's reader takes, in characters. Absent →
   * the server's own limit. A host that cuts answers shorter than that (the
   * Studio assistant) must say so here, or its cut lands in the middle of a
   * JSON document that the server thought fitted.
   */
  answerMaxChars?: number;
  /**
   * Local only: the bars of an IFC file on this machine. The file system and
   * the parser (several MB) stay with the host. Absent → import_ifc is not
   * registered; the hosted server cannot reach a user's files.
   */
  readIfcFile?(filePath: string): Promise<IfcFileOutcome>;
  /**
   * Local only: a STEP file on this machine, read and converted (mcpStep.ts).
   * Absent → import_step takes no path.
   */
  readStepFile?(
    filePath: string,
    args: Record<string, unknown>,
  ): Promise<StepImportOutcome>;
  /**
   * Hosted only: model files the chat sent (import_ifc and import_step take a
   * `file`). Absent → neither is registered with a file argument.
   */
  modelFiles?: ModelFilesApi;
  drafts: DraftsApi;
  /** Absent → save_model / load_model / list_models are not registered. */
  models?: ModelsApi;
  account: AccountApi;
  /** Where an unexpected error goes: Sentry hosted, stderr locally. */
  report(err: unknown): void;
  /** Called with the tool's name before each tool call. The hosted server counts; the local one leaves it out. */
  onToolCall?(name: string): void;
  /**
   * Called after a tool call that asked for something FERS does not have (an
   * unknown section, grade, field name). The hosted server counts these.
   */
  onMiss?(tool: string, misses: Miss[]): void;
  /**
   * Called after each call that was refused, threw, or brought results nobody
   * may use, with a label in FERS's own words (refusal.ts). The hosted server
   * counts these.
   */
  onRefusal?(tool: string, reason: string): void;
  /** Hosted only: keep an AI app's report for the developer. Absent → send_feedback is not registered. */
  sendFeedback?(report: FeedbackReport): Promise<FeedbackOutcome>;
  /**
   * Hosted only: the in-chat result card's page (chatApp.ts). Absent → the
   * solve tools answer with the link alone, as before.
   */
  chatApp?: ChatAppPage;
}
