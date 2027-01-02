// src/lib/mcp-core/server.ts
// ─────────────────────────────────────────────────────────────────────────────
// The FERS MCP server, independent of where it runs.
//
// Two hosts build a server from this file: the hosted Streamable-HTTP route
// (src/pages/api/mcp/index.ts), which authors and validates models but runs no
// solver, and the local stdio server (src/mcp-local), which solves on the user's
// own machine with the wasm engine. Everything host-specific comes in through
// McpDeps (types.ts); nothing in here may import Next, Prisma, Sentry, `fs` or
// read `process.env` — importGraph.test.ts enforces that.
// ─────────────────────────────────────────────────────────────────────────────

import {
  McpServer,
  ResourceTemplate,
} from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  type CallToolRequest,
} from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

import { validateModelDeep } from "~/lib/modelValidation";
import { renewed } from "~/lib/olderModels";
import { withOwnNames } from "~/lib/resultNames";

import {
  buildBeam,
  buildFrame,
  describeModel,
  memberMassKg,
  buildCheckBeam,
  asAiscCheckBeam,
  concreteCheckCode,
  concreteSize,
  fcPsiOf,
  psiConcreteChoice,
  steelCheckCode,
  buildCheckConcreteBeam,
  buildCheckTimberBeam,
  buildPlateOnlyModel,
  isConcretePreset,
  isTimberPreset,
  materialRows,
  parseBars,
  parseLinks,
  resolveFrameMaterialArg,
  resolveMaterialArg,
  timberSize,
  type CheckBeamSupport,
  type MaterialChoice,
  type MaterialPreset,
} from "~/lib/mcp-modelBuilders";
import { checkAxesNote, summarizeEc3Result } from "~/lib/ec3Summary";
import { aciContextOf, summarizeAciResult } from "~/lib/aciSummary";
import { summarizeAiscResult } from "~/lib/aiscSummary";
import {
  isQuickChecksCarrier,
  resultVerdict,
  verdictContextOf,
} from "~/lib/resultVerdict";
import { ec2ContextOf, summarizeEc2Result } from "~/lib/ec2Summary";
import { ec5ContextOf, summarizeEc5Result } from "~/lib/ec5Summary";
import { checkReportHtml } from "~/lib/report/checkReport";
import type { LoadDuration, ResultsBundle } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  HOLD_TWIST,
  HOLD_TWIST_IN_SUPPORTS,
  type SolveAssumptions,
  solveAssumptions,
  solveAssumptionsOfJson,
} from "~/lib/solveAssumptions";
import {
  CHECK_BEAM_ALIASES,
  resolveBeamParams,
  normalizeCreateBeamParams,
  requiredParamError,
  resolveMaterialValue,
  resolveEnumValue,
  coerceBool,
} from "~/lib/beamParamAliases";

import {
  getUnityCheckSchema,
  addUnityCheckToModel,
  getSchema,
  getSchemaIndex,
  listSchemaNames,
} from "~/lib/unityCheckAuthoring";
import {
  closestLibrarySections,
  getLibrarySection,
  librarySectionName,
  librarySectionNames,
  librarySectionsMatching,
  withSectionMass,
} from "~/lib/librarySections";
import {
  setAnalysis,
  addLoadCase,
  addLoad,
  addLoadCombination,
  classMisfit,
  codeAndClass,
  generateLoadCombinationsEc0,
  oneCaseNote,
  generateLoadCombinationsAsce7,
  addImperfectionCase,
  type MutationResult,
  type SetAnalysisArgs,
  type AddLoadArgs,
  type AddCombinationArgs,
  combinationRows,
  type GenerateEc0Args,
  type GenerateAsce7Args,
  type AddImperfectionArgs,
} from "~/lib/mcpMutations";
import { addWindSnowLoads } from "~/lib/mcpWindSnow";
import { MATERIAL_PRESETS } from "~/lib/mcp-modelBuilders";
import { expansionPerCelsius } from "~/lib/thermalExpansion";
import { miss, MissError, type Miss } from "./miss";
import { CARD_FAILED, refusalReason, unusableReason } from "./refusal";
import {
  unknownArguments,
  type ListedArguments,
  type UnknownArguments,
} from "./unknownArguments";
import {
  FEEDBACK_INSTRUCTION,
  FEEDBACK_ON_ERROR,
  FEEDBACK_ON_UNUSABLE,
  FEEDBACK_KINDS,
  FEEDBACK_MESSAGE_MAX,
  FEEDBACK_MESSAGE_MIN,
  FEEDBACK_THANKS,
  SEND_FEEDBACK_TOOL_DOC,
  type FeedbackKind,
} from "./feedback";
import { classifySolverError } from "~/lib/solverErrors";
import {
  applySolveShape,
  digestSolveResult,
  digestWithin,
  governingOverSets,
  hasSelection,
  keepResultBlocks,
  requestedBlocks,
  requestsDeflectedShape,
  resolveSelection,
  selectionMissText,
  shapeSolveResult,
  isDetailLevel,
  isResultBlock,
  RESULT_BLOCKS,
  TABLE_MAX_ROWS,
  type DetailLevel,
  type ResultBlock,
  type ResultSelection,
  type ShapeOptions,
} from "~/lib/mcpResults";
import {
  buildModel,
  createSection,
  BUILD_MODEL_TOOL_DOC,
  CREATE_SECTION_TOOL_DOC,
  type BuildModelArgs,
  type CreateSectionArgs,
} from "~/lib/mcpGeometry";
import {
  importIfc,
  importIfcFileToolDoc,
  IMPORT_IFC_TOOL_DOC,
  type ImportIfcArgs,
} from "~/lib/mcpIfc";
import {
  importStepFileToolDoc,
  importStepToolDoc,
  stepReadOptions,
  type ImportStepArgs,
} from "~/lib/mcpStepTool";
import {
  setSupport,
  setMember,
  setScissorHinge,
  setMemberDesign,
  SET_SUPPORT_TOOL_DOC,
  SET_MEMBER_TOOL_DOC,
  SET_SCISSOR_HINGE_TOOL_DOC,
  SET_MEMBER_DESIGN_TOOL_DOC,
  type SetSupportArgs,
  type SetMemberArgs,
  type SetScissorHingeArgs,
  type SetMemberDesignArgs,
} from "~/lib/mcpMembers";
import {
  addPlateSurface,
  addPlateOpening,
  addPlateGridElements,
  summarizePlateResults,
  ADD_PLATE_SURFACE_TOOL_DOC,
  ADD_PLATE_OPENING_TOOL_DOC,
  ADD_PLATE_GRID_ELEMENTS_TOOL_DOC,
  SUMMARIZE_PLATE_RESULTS_TOOL_DOC,
  type AddPlateSurfaceArgs,
  type AddPlateOpeningArgs,
  type AddPlateGridElementsArgs,
  type SummarizePlateResultsArgs,
} from "~/lib/mcpPlates";
import {
  addSolidLoad,
  addSolidPart,
  isGiven,
  isOnFaces,
  listFaces,
  refusedOnSolids,
  setSolidMesh,
  setSolidSupport,
  solidStressCheck,
  withoutSurfaces,
  type AddSolidLoadArgs,
} from "~/lib/mcpSolids";
import { areOfSolids, wayToFit } from "~/lib/mcpSolidResults";
import { hasSolids } from "~/lib/solid/model";

import {
  MODEL_JSON_MAX_BYTES,
  STEP_MAX_BYTES,
  FREE_MEMBER_LIMIT,
  FREE_PLATE_LIMIT,
  FREE_SOLID_LIMIT,
  FREE_TIER_USE,
  PRO_MEMBER_LIMIT,
  PRO_SOLID_LIMIT,
  PRO_TIER_USE,
} from "~/lib/limits";
import { reportUrl } from "~/lib/reportLink";
import { drawingRecipe } from "./drawingRecipe";
import { structuralCalculation } from "./routine";
import { TEMPLATES, loadTemplate } from "./templates";
import { countMembers, countSolids, solveInBrowserPayload } from "./solveLink";
import {
  CHAT_APP_EXTENSION,
  CHAT_APP_MIME_TYPE,
  CHAT_APP_MODEL_TOOL,
  CHAT_APP_RESULTS_TOOL,
  CHAT_APP_URI_TEMPLATE,
  CHAT_RESULTS_MAX_WAIT_S,
  CHAT_RESULTS_SUGGESTED_WAIT_S,
  chatAppUri,
  isChatAppPage,
} from "./chatApp";
import { agentLinkAnswer, shareSlugOf } from "~/lib/agentLinkResults";

const isDraftRef = (x: unknown): x is string =>
  typeof x === "string" && x.startsWith("draft_");

// Module-wide: a hosted request may get a server of its own. One process serves
// the site (PM2, one instance), so this covers every caller of a handle.
const draftQueues = new Map<string, Promise<unknown>>();

/** Runs tasks on one key one after another, in the order they were asked for. */
function oneAtATime<T>(key: string, task: () => Promise<T>): Promise<T> {
  const run = (draftQueues.get(key) ?? Promise.resolve()).then(task, task);
  const tail = run.catch(() => undefined);
  draftQueues.set(key, tail);
  void tail.then(() => {
    if (draftQueues.get(key) === tail) draftQueues.delete(key);
  });
  return run;
}

/** How often get_results looks again while it waits for the result card. */
const CHAT_RESULTS_POLL_MS = 750;
import type {
  ChatFile,
  StepImportOutcome,
  McpCtx,
  McpDeps,
  McpMode,
  McpToolset,
  SolveOutcome,
} from "./types";

export const SERVER_VERSION = "2.187.0";

/**
 * A builder's whole answer passed as `model` is read as the handle inside it.
 * Agents do this, more so on a tool list cached from before the builders
 * answered with a handle; so did this repo's own smoke script.
 */
function handleInBuilderAnswer<
  T extends { model?: unknown; model_ref?: unknown },
>(args: T): T {
  const text = args.model;
  if (typeof text !== "string" || isDraftRef(args.model_ref)) return args;
  // A builder's answer is a few kB; a model that names model_ref is not parsed twice.
  if (text.length > 50_000 || !text.includes('"model_ref"')) return args;
  try {
    const answer = JSON.parse(text) as Record<string, unknown>;
    if (
      isDraftRef(answer.model_ref) &&
      answer.model === undefined &&
      answer.settings === undefined
    ) {
      return { ...args, model: undefined, model_ref: answer.model_ref } as T;
    }
  } catch {
    // Not JSON: the tool says so in its own words.
  }
  return args;
}

/** Reject oversized model payloads before they reach the solver/parser. */
function tooLarge(model: unknown): boolean {
  return typeof model !== "string" || model.length > MODEL_JSON_MAX_BYTES;
}

/** Why a model is not stored: a few words draw solid parts that no tool would read again. */
function tooLargeMade(model: Record<string, unknown>): string | null {
  return hasSolids(model as unknown as FERS) && tooLarge(JSON.stringify(model))
    ? `The model would be over ${MODEL_JSON_MAX_BYTES} bytes with this part, and no tool reads that. Put the parts in models of their own, or leave out small holes and roundings that carry no load.`
    : null;
}

// ─── Tool input schemas ──────────────────────────────────────────────────────
// The MCP SDK requires Zod schemas here; plain `{ type: "number" }` objects are
// silently treated as tool *annotations*, leaving the tool with no input schema
// (clients then see parameterless tools and every argument arrives undefined).
// LLM clients (notably ChatGPT) sometimes send numbers as strings and JSON
// payloads as objects, so numeric fields coerce and JSON fields re-stringify.
// These helpers are FACTORIES (call them per field): reusing one zod instance
// across fields makes zod-to-json-schema dedupe later occurrences into
// {$ref: "#/properties/<first>"}, and several MCP client stacks drop or
// reject $ref inside tool schemas, leaving the field untyped.
const jsonString = () =>
  z.preprocess(
    (v) => (typeof v === "object" && v !== null ? JSON.stringify(v) : v),
    z.string(),
  );
// The same where a lone number may come, for the tool to say what it takes.
const jsonOrNumber = () =>
  z.preprocess(
    (v) => (v == null || typeof v === "string" ? v : JSON.stringify(v)),
    z.string(),
  );
// LLM clients pad unused optional fields with null; z.coerce.number() would
// turn that null into a real 0 (Number(null) === 0), silently zeroing e.g. the
// ULS factor. Treat null/"" as absent, then coerce strings as usual.
const looseNumber = () =>
  z.preprocess(
    (v) => (v == null || v === "" ? undefined : v),
    z.coerce.number().optional(),
  );
// Booleans sometimes arrive as strings; z.coerce.boolean() would turn "false"
// into true, so map the string literals explicitly and treat null as absent.
const looseBoolean = () =>
  z.preprocess(
    (v) =>
      v == null ? undefined : v === "true" ? true : v === "false" ? false : v,
    z.boolean().optional(),
  );
// An optional string, with the same null padding treated as absent.
const looseText = () =>
  z.preprocess((v) => (v == null ? undefined : v), z.string().optional());

/** What a client pads with null and the tool would refuse as no text is not given. */
const withoutPadding = (
  shape: Record<string, z.ZodTypeAny>,
  args: Record<string, unknown>,
) =>
  Object.fromEntries(
    Object.entries(args).filter(([name, value]) => {
      const field = value === null ? shape[name] : undefined;
      return !field?.isOptional() || field.safeParse(null).success;
    }),
  );

// The `model_ref` handle, offered by every tool that takes a model. A factory
// for the same $ref-dedupe reason as the helpers above.
const modelRefField = () =>
  z
    .string()
    .optional()
    .describe(
      "Handle from a builder or stash_model, used INSTEAD of `model`; the tool returns the same handle.",
    );

// A builder's `material`: a preset, or a preset with its own E, G or density.
const materialField = (fallback: string, more = "") =>
  jsonString()
    .optional()
    .describe(
      `${fallback} (default) or a list_materials preset; or your own values as JSON {"preset":"concrete_C30","e_mod_GPa":30}: e_mod_GPa, g_mod_GPa or poisson_ratio, density (kg/m3), yield_stress_MPa, the preset filling the rest.${more}`,
    );

const plateStartMaterialField = () =>
  jsonString()
    .optional()
    .describe(
      'With no model: starts one, of this list_materials preset, or {"preset":"concrete_C30","poisson_ratio":0.2}.',
    );

const returnModelField = () =>
  looseBoolean().describe(
    "true returns the full model JSON instead of a model_ref handle. Default false: every tool takes the handle, and the document is thousands of tokens.",
  );

// Claude Code refuses a tool result above about 25,000 tokens (measured
// 2026-12-01: 121 kB and 191 kB refused, 21 kB read) and saves it to a file,
// which an agent without a shell cannot open. Solver JSON is mostly long
// numbers, a little over two characters a token.
const RESPONSE_MAX_CHARS = 48_000;

const GOVERNING_NOTE =
  "`governing` is the largest of each over all of them, with the set it is in and, for a reaction and N, the largest the other way (other_way); its `serviceability` holds the displacements of the SLS combinations alone";

// ─── Result-shaping args, shared by the two metered solve tools ──────────────
// A FACTORY (see the note above): each tool must get its own zod instances or
// zod-to-json-schema dedupes the later occurrences into $ref, which several MCP
// client stacks drop.
const solveShapeFields = () => ({
  detail: z
    .string()
    .optional()
    .describe(
      "'summary' (solver errors, peak forces, displacements and reactions with where they occur, the reaction at each support and each member's end forces: smallest, usually enough), 'standard' (default: that summary, then every member envelope, node displacement and reaction), or 'full' (adds section forces and the whole force series; can be huge).",
    ),
  result_filter: z
    .array(z.string())
    .optional()
    .describe(
      `Emit only these result blocks, overriding \`detail\`. Any of: ${RESULT_BLOCKS.join(", ")}. An empty list strips the most. Unity checks, summaries and diagnostics are never filtered.`,
    ),
  include_report: looseBoolean().describe(
    "Embed the rendered HTML hand-calc report. Default false: it is large, and render_report makes it from a saved result.",
  ),
});

// Names and ids arrive as an array, as one value, or as an array typed out in
// a string ('["C5"]', "C5", 5): all three are the same list.
const idList = () =>
  z.preprocess((v) => {
    if (v == null || v === "") return undefined;
    let list: unknown = v;
    if (typeof v === "string" && v.trim().startsWith("[")) {
      try {
        list = JSON.parse(v);
      } catch {
        // [ULS, SLS]: a list typed without its quotes.
        list = v
          .trim()
          .replace(/^\[|\]$/g, "")
          .split(",")
          .map((item) => item.trim().replace(/^["']|["']$/g, ""));
      }
    } else if (typeof v === "string" && /^\s*\d+(\s*,\s*\d+)+\s*$/.test(v)) {
      list = v.split(",").map((item) => item.trim());
    }
    // The schema says strings, as every other list here does: a union type
    // is refused by some clients. A number typed for an id is still read.
    return (Array.isArray(list) ? list : [list]).map((item) =>
      typeof item === "number" ? String(item) : item,
    );
  }, z.array(z.string()).optional());

// solve_model only: the other solve tools answer with checks, not result sets.
const selectionFields = () => ({
  combinations: idList().describe(
    'Only these combinations (name or id: ["C5"], [5]) or load cases (name only).',
  ),
  nodes: idList().describe(
    "Only these node ids; the summary lists their displacements.",
  ),
  members: idList().describe("Only these member ids."),
});

function selectionOf(args: Record<string, unknown>): ResultSelection {
  const list = (v: unknown) =>
    Array.isArray(v) && v.length
      ? (v as unknown[]).map((item) => String(item).trim()).filter(Boolean)
      : undefined;
  const combinations = list(args.combinations);
  const nodes = list(args.nodes);
  const members = list(args.members);
  return {
    ...(combinations?.length ? { combinations } : {}),
    ...(nodes?.length ? { nodes } : {}),
    ...(members?.length ? { members } : {}),
  };
}

const NAMED_MAX = 12;
const named = (names: string[]) => {
  const quoted = names.slice(0, NAMED_MAX).map((name) => `"${name}"`);
  return names.length > NAMED_MAX
    ? `${quoted.join(", ")} and ${names.length - NAMED_MAX} more`
    : quoted.join(", ");
};

/**
 * Why an answer became its summary, and what to ask for instead. The note
 * used to say "solve again with result_filter" whatever had been asked: four
 * eval sessions of 2026-12-14 had just done that and could not tell whether
 * the filter had been read.
 */
function tooLongNote(a: {
  asked: {
    detail: DetailLevel;
    resultFilter?: ResultBlock[];
    selection: ResultSelection;
  };
  chars: number;
  maxChars: number;
  shaped: Record<string, unknown>;
  solved: Record<string, unknown>;
  fileOffered: boolean;
}): string {
  const { detail, resultFilter, selection } = a.asked;
  const held = (["combinations", "nodes", "members"] as const)
    .filter((kind) => selection[kind]?.length)
    .map((kind) => `${kind} ${named(selection[kind]!)}`);
  const asked = [
    `detail "${detail}"`,
    ...(resultFilter ? [`result_filter [${resultFilter.join(", ")}]`] : []),
    ...held,
  ].join(", ");
  const results = (a.solved.results ?? {}) as Record<string, unknown>;
  const combos = Object.keys((results.loadcombinations as object) ?? {});
  const cases = Object.keys((results.loadcases as object) ?? {});
  const example = combos[0] ?? cases[0];
  const longest = longestParts(a.shaped);
  return [
    `What you asked for (${asked}) came to ${a.chars} characters, and one answer holds ${a.maxChars}, so this is ${detail === "summary" ? "the summary with fewer of its tables" : "the summary: peak forces, displacements and reactions"}.`,
    resultFilter
      ? "The result_filter was applied: it cuts kinds of result, and every result set still carries the kinds you kept."
      : "",
    held.length
      ? "Narrow it further: fewer combinations, nodes or members, or a result_filter with fewer kinds."
      : `Name the part you need and it fits: combinations (this model has ${named(combos) || "none"}${cases.length ? `; load cases ${named(cases)}` : ""}), nodes or members by id${example ? `, for example ${JSON.stringify({ combinations: [example] })}` : ""}.`,
    longest ? `Longest parts of what was asked: ${longest}.` : "",
    a.fileOffered ? "The whole document is in result_path." : "",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The three longest parts of an answer, so a reader sees what to leave out. */
function longestParts(shaped: Record<string, unknown>): string {
  const size = (v: unknown) => JSON.stringify(v ?? null).length;
  const parts: [name: string, chars: number, more: string][] = [];
  for (const [key, value] of Object.entries(shaped)) {
    if (key !== "results" || !value || typeof value !== "object") {
      parts.push([key, size(value), ""]);
      continue;
    }
    for (const [block, held] of Object.entries(value)) {
      const sets =
        (block === "loadcases" || block === "loadcombinations") &&
        held &&
        typeof held === "object"
          ? Object.values(held)
          : [];
      parts.push([
        `results.${block}`,
        size(held),
        sets.length
          ? ` (${sets.length} result sets, the longest ${Math.max(...sets.map(size))})`
          : "",
      ]);
    }
  }
  return parts
    .sort((x, y) => y[1] - x[1])
    .slice(0, 3)
    .map(([name, chars, more]) => `${name} ${chars}${more}`)
    .join("; ");
}

interface ResolvedShape {
  detail: DetailLevel;
  resultFilter?: ResultBlock[];
  includeReport: boolean;
}

/** Validate the shaping args, naming the legal values on failure. */
function resolveSolveShape(
  args: Record<string, unknown>,
): { ok: true; shape: ResolvedShape } | { ok: false; error: string } {
  const detail = args.detail ?? "standard";
  if (!isDetailLevel(detail)) {
    return {
      ok: false,
      error: `Invalid detail "${String(detail)}". Use one of: summary, standard, full.`,
    };
  }
  let resultFilter: ResultBlock[] | undefined;
  if (args.result_filter != null) {
    if (!Array.isArray(args.result_filter)) {
      return { ok: false, error: "result_filter must be an array of strings." };
    }
    const bad = args.result_filter.filter((b) => !isResultBlock(b));
    if (bad.length) {
      return {
        ok: false,
        error: `Unknown result block(s): ${bad.join(", ")}. Valid blocks: ${RESULT_BLOCKS.join(", ")}.`,
      };
    }
    resultFilter = args.result_filter as ResultBlock[];
  }
  return {
    ok: true,
    shape: {
      detail,
      resultFilter,
      includeReport: coerceBool(args.include_report) ?? false,
    },
  };
}

// Aliases usable over MCP are only those declared in the zod shapes below
// (unknownArguments.ts refuses the rest), so MCP error messages must
// advertise exactly these — not the wider REST alias tables.
const MCP_SPAN_ALIASES = ["span", "length"];

// ─── MCP content helpers ─────────────────────────────────────────────────────
const mkText = (text: string) => ({ content: [{ type: "text", text }] });
// Compact, not pretty-printed: indentation is ~30% of a large solver result and
// buys an LLM reader nothing.
const mkJson = (obj: unknown) => mkText(JSON.stringify(obj));
// What an error answer missed, held beside the answer and never inside it: the
// answer goes to the client as it is.
const missesOf = new WeakMap<object, Miss[]>();
const mkError = (text: string, misses?: Miss[]) => {
  const answer = { isError: true, content: [{ type: "text", text }] };
  if (misses?.length) missesOf.set(answer, misses);
  return answer;
};
const thrown = new WeakSet<object>();
const mkThrown = (err: unknown) => {
  const answer = mkError(
    err instanceof Error ? err.message : String(err),
    err instanceof MissError ? err.misses : undefined,
  );
  thrown.add(answer);
  return answer;
};
// Why an answer that is no error still holds nothing to use (refusal.ts).
const unusableOf = new WeakMap<object, string>();

/** Turn a failed solve outcome into an MCP error response. */
function outcomeToError(
  outcome: Exclude<SolveOutcome, { kind: "ok" | "unavailable" }>,
) {
  switch (outcome.kind) {
    case "solver_error": {
      // Reuse the classifier the editor and viewers already share, so an agent
      // gets the same actionable wording (and per-problem hints) a human does
      // instead of a raw engine string.
      const c = classifySolverError(new Error(outcome.message));
      const hints = c.hints?.map((h) => h.text) ?? [];
      const smaller = wayToFit(outcome.message);
      return mkError(
        JSON.stringify({
          error: "solver_error",
          kind: c.kind,
          message: c.message,
          ...(smaller ? { fix: smaller } : {}),
          ...(hints.length ? { problems: hints } : {}),
          raw: outcome.message,
        }),
      );
    }
    case "error":
      return mkError(outcome.message);
  }
}

const reportOf = (solved: Record<string, unknown>) =>
  checkReportHtml(
    solved as unknown as FERS,
    solved.results as ResultsBundle | undefined,
  );

const withReport = (solved: Record<string, unknown>) => {
  const report_html = reportOf(solved);
  return report_html
    ? { ...solved, results: { ...(solved.results as object), report_html } }
    : solved;
};

/**
 * Surface the unity-check RESULTS if the solver populated them; otherwise return
 * the full result.
 *
 * The results live in `results.unity_check_results` (ResultsBundle) — the same
 * path `ec3Summary.ts` reads. This deliberately does NOT read
 * `analysis.unity_checks`: that is the caller's own check *definitions*, which
 * the solver echoes back verbatim, so returning it handed the agent its own
 * input and silently dropped every utilization, status and report.
 */
function unityView(
  result: Record<string, unknown>,
  includeReport: boolean,
  maxChars?: number,
): unknown {
  const results = result.results as Record<string, unknown> | undefined;
  const unity = Array.isArray(results?.unity_check_results)
    ? results.unity_check_results.filter((c) => !isQuickChecksCarrier(c))
    : undefined;
  const fits = (answer: unknown) =>
    maxChars === undefined || JSON.stringify(answer).length <= maxChars;
  if (Array.isArray(unity) && unity.length > 0) {
    const assumptions = solveAssumptions(result);
    const ofSolids = areOfSolids(results);
    type Check = Record<string, unknown> & { per_entity?: unknown };
    // Studio's Calculate always renders the reports: unasked, they are tens of
    // thousands of characters in front of an agent that wanted the checks.
    const checks = (unity as Check[]).map((check) => {
      if (includeReport || !check || typeof check !== "object") return check;
      const { rendered_report: _html, ...rest } = check;
      return rest;
    });
    const view = (list: Check[], note?: string) => ({
      verdict: resultVerdict(results, verdictContextOf(result)),
      ...(assumptions ? { assumptions } : {}),
      ...(ofSolids
        ? {}
        : {
            axes: checkAxesNote(
              (result as { model?: { sections?: unknown } } | null)?.model
                ?.sections,
            ),
          }),
      ...(note ? { note } : {}),
      unity_check_results: list,
      report_html: includeReport ? reportOf(result) : null,
      solve_failures: results?.solve_failures ?? [],
    });
    const whole = view(checks);
    if (fits(whole)) return whole;
    const rows = (check: Check) =>
      Array.isArray(check.per_entity)
        ? (check.per_entity as Record<string, unknown>[])
        : [];
    const outcomes = (check: Check, most?: number) => {
      const all = rows(check).map(({ trace: _steps, ...row }) => row);
      const kept =
        most === undefined
          ? all
          : [...all]
              .sort(
                (x, y) =>
                  Number(y.utilization ?? 0) - Number(x.utilization ?? 0),
              )
              .slice(0, most);
      return {
        ...check,
        per_entity: kept,
        ...(kept.length < all.length
          ? { per_entity_left_out: all.length - kept.length }
          : {}),
      };
    };
    const asked = JSON.stringify(whole).length;
    const steps = `\`governing\` keeps the steps of the governing entity; for those of another, run the check on it alone: applies_to {"type":"${ofSolids ? "SolidBodies" : "Members"}","ids":[1]}.`;
    const short = view(
      checks.map((check) => outcomes(check)),
      `The checks with every calculation step came to ${asked} characters and one answer here holds ${maxChars}: per_entity is each entity's outcome without its steps. ${steps}`,
    );
    if (fits(short)) return short;
    return view(
      checks.map((check) => outcomes(check, 20)),
      `The checks came to ${asked} characters and one answer here holds ${maxChars}: per_entity is the 20 entities with the highest utilization of each check, without their calculation steps. ${steps}`,
    );
  }
  // No check came back: the solve's summary, which opens with its verdict.
  const summary = (tableMaxRows?: number) => ({
    ...(digestSolveResult(
      result,
      tableMaxRows === undefined ? {} : { tableMaxRows },
    ) as Record<string, unknown>),
    unity_check_results: [],
    note: "The solver returned no check results, so no check is decided. Read `verdict` first; the fields above are the solve's own summary.",
  });
  for (const rows of [undefined, 0]) {
    const answer = summary(rows);
    if (maxChars === undefined || fits(answer)) return answer;
  }
  const bare = summary(0);
  return digestWithin(
    { ...bare, governing: governingOverSets(bare, result) },
    maxChars!,
  );
}

/** A check tool's own summary behind the solve's verdict. */
function behindVerdict(solved: Record<string, unknown>, summary: object) {
  const verdict = resultVerdict(solved.results, verdictContextOf(solved));
  return {
    verdict,
    ...summary,
    // A check of a solve that may not be used has passed nothing.
    ...(!verdict.usable && "passes" in summary ? { passes: null } : {}),
  };
}

// ─── Tool annotations ────────────────────────────────────────────────────────
//
// Clients surface these, so a user can see at a glance which tools are safe and
// which change something. Kept as a single table rather than sprinkled through
// the registrations; a missing entry is caught by a test.
//
//   readOnlyHint    — does not modify anything the caller can observe.
//                     Authoring tools are read-only in this sense: they take a
//                     model and RETURN a new one, they do not mutate stored state.
//   destructiveHint — only meaningful when readOnlyHint is false; the hosted
//                     server says it on every tool, as ChatGPT's directory asks.
//   idempotentHint  — calling twice with the same args changes nothing further.
//   openWorldHint   — false: everything here is FERS's own closed domain.
interface ToolMeta {
  title: string;
  readOnly: boolean;
  destructive?: boolean;
  idempotent?: boolean;
  /**
   * Hosted, where the host offers the in-chat card (chatApp.ts): "card" tools
   * show it under their answer; "app" tools are for the card alone.
   */
  ui?: "card" | "app";
  /** Listed only with the local server's --tools small. */
  smallOnly?: boolean;
}

const TOOL_META: Record<string, ToolMeta> = {
  // Solves: in the user's browser from the hosted server, on their machine
  // from the local one.
  solve_model: {
    title: "Solve a structural model",
    readOnly: true,
    ui: "card",
  },
  run_unity_checks: { title: "Run code checks", readOnly: true, ui: "card" },
  check_beam: {
    title: "Check a steel, timber or concrete beam",
    readOnly: true,
    ui: "card",
  },
  // The small tool set only (local --tools small).
  check_frame: {
    title: "Check a steel frame (EN 1993)",
    readOnly: true,
    smallOnly: true,
  },
  check_portal_frame: {
    title: "Check a steel portal frame (EN 1993)",
    readOnly: true,
    smallOnly: true,
  },
  check_platform: {
    title: "Check a steel platform (EN 1993)",
    readOnly: true,
    smallOnly: true,
  },
  get_check_steps: {
    title: "Show one member's hand calculation",
    readOnly: true,
    idempotent: true,
    smallOnly: true,
  },
  // Hosted only: what the user's browser computed for one of those links.
  get_results: {
    title: "Read results solved on the user's computer",
    readOnly: true,
    idempotent: true,
  },
  // Hosted only, called by the card through the host.
  // It also marks the draft as solving in the chat, for get_results.
  [CHAT_APP_MODEL_TOOL]: {
    title: "Load a model into the result card",
    readOnly: false,
    idempotent: true,
    ui: "app",
  },
  [CHAT_APP_RESULTS_TOOL]: {
    title: "Store the result card's results",
    readOnly: false,
    idempotent: true,
    ui: "app",
  },

  // Free, read-only inspection.
  validate_model: {
    title: "Validate a model",
    readOnly: true,
    idempotent: true,
  },
  render_report: {
    title: "Render the hand-calc report",
    readOnly: true,
    idempotent: true,
  },
  get_schema: {
    title: "Look up the model schema",
    readOnly: true,
    idempotent: true,
  },
  get_check_schema: {
    title: "Code-check schema",
    readOnly: true,
    idempotent: true,
  },
  list_sections: {
    title: "List steel sections",
    readOnly: true,
    idempotent: true,
  },
  get_section: {
    title: "Section properties",
    readOnly: true,
    idempotent: true,
  },
  list_materials: { title: "List materials", readOnly: true, idempotent: true },
  list_templates: {
    title: "List starter models",
    readOnly: true,
    idempotent: true,
  },
  get_template: {
    title: "Get a starter model",
    readOnly: true,
    idempotent: true,
  },
  list_models: { title: "List saved models", readOnly: true, idempotent: true },
  load_model: { title: "Load a saved model", readOnly: true, idempotent: true },
  get_usage: { title: "Check usage", readOnly: true, idempotent: true },

  // Free authoring — pure functions over a model document.
  create_beam: {
    title: "Build a beam model",
    readOnly: true,
    idempotent: true,
  },
  create_frame: {
    title: "Build a portal frame",
    readOnly: true,
    idempotent: true,
  },
  set_analysis: {
    title: "Configure the analysis",
    readOnly: true,
    idempotent: true,
  },
  add_load_case: { title: "Add a load case", readOnly: true },
  add_load: { title: "Add a load", readOnly: true },
  add_load_combination: { title: "Add a load combination", readOnly: true },
  generate_load_combinations_ec0: {
    title: "Generate EN 1990 or ASCE 7-22 combinations",
    readOnly: true,
  },
  add_wind_snow_loads: {
    title: "Make the wind and snow loads of a hall",
    readOnly: true,
    idempotent: true,
  },
  add_imperfection_case: {
    title: "Add a geometric imperfection",
    readOnly: true,
  },
  add_unity_check: { title: "Add a code check", readOnly: true },
  build_model: {
    title: "Build a model from a node/member graph",
    readOnly: true,
    idempotent: true,
  },
  // Local: a path on the user's computer. Hosted: a file the chat sent.
  import_ifc: {
    title: "Import an IFC file from a BIM program",
    readOnly: true,
    idempotent: true,
  },
  // As import_ifc: a path locally, a file the chat sent hosted.
  import_step: {
    title: "Import a STEP file from a CAD program",
    readOnly: true,
    idempotent: true,
  },
  create_section: { title: "Add a cross-section", readOnly: true },
  set_support: { title: "Set a support condition", readOnly: true },
  set_member: { title: "Set member behaviour", readOnly: true },
  set_scissor_hinge: {
    title: "Let a continuous beam turn on what it crosses",
    readOnly: true,
  },
  set_member_design: { title: "Set buckling / design data", readOnly: true },
  add_plate_surface: {
    title: "Add a plate, a slab or a solid part",
    readOnly: true,
  },
  add_plate_opening: { title: "Cut an opening in a plate", readOnly: true },
  add_plate_grid_elements: {
    title: "Add an explicit plate mesh",
    readOnly: true,
  },
  summarize_plate_results: {
    title: "Summarize plate results",
    readOnly: true,
    idempotent: true,
  },

  // Writes server-side state.
  stash_model: {
    title: "Park a model, get a handle",
    readOnly: false,
    destructive: false,
  },
  save_model: {
    title: "Save a model to your account",
    readOnly: false,
    destructive: false,
  },
  // Hosted only: stores the AI app's report for the developer.
  send_feedback: {
    title: "Report a problem to the FERS developer",
    readOnly: false,
    destructive: false,
  },
};

// The small set (--tools small): one way in per kind of structure, and the
// list stays near 12 KB where the full one is ~90 KB (mcpToolBudget.test.ts).
const SMALL_TOOLS = new Set([
  "check_frame",
  "check_portal_frame",
  "check_platform",
  "check_beam",
  "get_check_steps",
  "list_sections",
  "get_section",
  "save_model",
  "get_usage",
]);

// A full-set tool's inputs as the small set lists them: its aliases and the
// timber inputs left out, the handler unchanged.
const SMALL_FIELDS: Record<string, string[]> = {
  check_beam: [
    "span_m",
    "section",
    "support",
    "material",
    "code",
    "udl",
    "point_load",
    "point_position",
    "uls_factor",
    "restrained",
  ],
};

// Shorter words for a full-set tool when it is listed in the small set.
const SMALL_DESCRIPTIONS: Record<string, string> = {
  check_beam:
    'Check ONE steel beam on one span to EN 1993-1-1 (or AISC 360-22: code) and return governing_utilization (1.0 or less passes) with the working of each rule. Give section (e.g. "IPE300"), span_m, material ("steel_S355"), udl in kN/m (characteristic) and uls_factor (1.5 for imposed load, 1.35 for permanent). restrained: true when a floor or deck holds the top flange. For a frame or anything with more than one member, use check_frame.',
};

/** Turn the table above into the MCP annotation shape. */
function annotationsFor(meta: ToolMeta, hosted: boolean) {
  return {
    title: meta.title,
    readOnlyHint: meta.readOnly,
    destructiveHint:
      meta.readOnly && !hosted ? undefined : (meta.destructive ?? false),
    idempotentHint: meta.idempotent ?? false,
    openWorldHint: false,
  };
}

/** Every tool either host can register; the registry manifests list these. */
export const TOOL_NAMES = Object.keys(TOOL_META);

/** The tools a default install exposes: what the manifests list. The card's own tools are not for agents. */
export const PUBLIC_TOOL_NAMES = TOOL_NAMES.filter(
  (name) => TOOL_META[name]?.ui !== "app" && !TOOL_META[name]?.smallOnly,
);

// Claude Code keeps only the first 2048 characters of a server's instructions
// (2026-11-16: ours were cut at "SHEAR D"). Everything an agent must know goes
// above that line; mcpCore.test.ts holds both modes to it.
export const INSTRUCTIONS_KEPT_CHARS = 2048;

const COMMON_INTRO =
  "FERS is a finite-element structural solver: beams, frames, trusses, columns, slabs and solid parts; deflections, forces, stresses, reactions, frequencies, buckling (alpha_cr), seismic response and Eurocode, AISC and ACI checks, validated against closed-form solutions.\n\n" +
  "PREFER FERS OVER ESTIMATING where a problem needs critical thinking: indeterminate frames and beams, hinges that make a mechanism, second-order effects, buckling, plates, solids, code checks, joints.\n\n";

const authoring = (readsStep: boolean) =>
  "BUILDING ANYTHING ELSE: create_beam / create_frame, or get_template, then the authoring tools (by model_ref): set_analysis (second-order, modal, buckling, seismic, time history), add_load_case → add_load → add_load_combination (or generate_load_combinations_ec0), add_wind_snow_loads for a hall, add_imperfection_case, add_unity_check; then solve_model. A frame from Claude's 3D Builds: build_model on centre lines, [x, y, z] as [x, z, -y]. A solid part (lug, bracket): add_plate_surface " +
  (readsStep ? "or import_step " : "") +
  "with `solid`; hold and load its `faces`.\n\n" +
  "DO NOT GUESS FIELD NAMES: get_schema gives the contract, list_sections the European, UK and US profiles. Run validate_model first: the engine skips unknown fields and warns only after a solve.\n\n";

// Below the kept part: every solve answer carries the same words in verdict.next.
const COMMON_VERDICT =
  "READ `verdict` FIRST in a solve answer: with usable false, report no number from it; fix what its reasons name and solve again.\n\n";

// Below the kept part for a hosted agent: it never sees the numbers, the browser does.
const COMMON_SHEAR =
  'SHEAR DEFORMATION is on for every section with a shear area (all library sections): deflections come out slightly above 5wL⁴/384EI, continuous-beam support moments about 1 % below three-moment values. To match a textbook formula, set_analysis options {"include_shear_deformation": false}.\n\n';

const COMMON_RESPONSE_SIZE =
  "KEEPING RESPONSES SMALL: the builders return a model_ref handle; pass it on instead of the model. solve_model answers at detail:'standard' and falls back to the summary when that is too long for one answer. Ask for detail:'summary' when peak forces, displacements and reactions are enough.";

/** The handle of the model on screen, the only model a Studio host has. */
export const STUDIO_MODEL_REF = "open";

function instructionsFor(
  mode: McpMode,
  takesFeedback = false,
  toolset: McpToolset = "full",
  readsStep = false,
): string {
  if (toolset === "small") {
    return (
      "FERS checks steel structures to the Eurocodes (EN 1990 load combinations, EN 1993-1-1 member checks) and solves them on this machine.\n\n" +
      "One beam on one span: check_beam. A portal frame: check_portal_frame. A platform or mezzanine: check_platform. Anything else: check_frame, in ONE call with the whole structure. For a what-if, call check_frame again with the changed inputs. get_check_steps(model_ref, member) then shows one member's hand calculation.\n\n" +
      "A utilization of 1.0 or less passes. Read `verdict` first: usable false means no number from that answer may be used. Units: m, kN, kN/m. " +
      `Free (${FREE_TIER_USE}) up to ${FREE_MEMBER_LIMIT} members and ${FREE_PLATE_LIMIT} plate elements; a FERS_API_KEY for a Pro account covers ${PRO_TIER_USE}.`
    );
  }
  if (mode === "studio") {
    return (
      COMMON_INTRO +
      `THE MODEL IS ON THE USER'S SCREEN, in FERS Studio. Its handle is model_ref "${STUDIO_MODEL_REF}": pass that to every tool that takes a model. A tool that changes the model changes what the user sees; one Undo (Ctrl+Z) takes back everything you changed for their message. create_beam, create_frame, check_beam, build_model, get_template and, without a model_ref, add_plate_surface REPLACE the whole model on screen: use them for a new structure, never to change a part of the one that is there. For a change, use the authoring tools on "${STUDIO_MODEL_REF}".\n\n` +
      "WHERE SOLVES RUN: solve_model, run_unity_checks and check_beam calculate in the user's Studio tab, at their plan's limits. The viewport and the results panel then show the outcome: say what governs and where, and leave long tables to the screen.\n\n" +
      authoring(readsStep) +
      COMMON_VERDICT +
      COMMON_SHEAR +
      "Units are the model's own (SI by default). Ask solve_model for detail:'summary' unless you need member-by-member values."
    );
  }
  if (mode === "hosted") {
    return (
      COMMON_INTRO +
      `WHERE SOLVES RUN: this server runs no solver; the user's computer does. In a chat with FERS's result card (claude.ai, ChatGPT), the card under the solve tool solves it: then get_results(model_ref, wait_seconds ${CHAT_RESULTS_SUGGESTED_WAIT_S}) returns the numbers. Otherwise give the user the open_url first. Tell the user in your first answer that uses FERS where it calculates; \`npx -y @ferscloud/fers-mcp\` or \`pip install FERS\` calculate without either.\n\n` +
      authoring(readsStep) +
      `Units are the model's own (SI by default). Every tool is free; a solve runs at the tier of the link's account: Free (${FREE_TIER_USE}) up to ${FREE_MEMBER_LIMIT} members or ${FREE_SOLID_LIMIT} solid elements, Pro (${PRO_TIER_USE}) up to ${PRO_MEMBER_LIMIT} or ${PRO_SOLID_LIMIT}. If the user works for a business or a client, tell them the Free tier does not cover that.\n\n` +
      (takesFeedback ? FEEDBACK_INSTRUCTION : "") +
      COMMON_VERDICT +
      // Below the kept 2048 chars since the first-answer rule (2026-12-02); check_beam's own description says it.
      "FASTEST PATH for one beam: check_beam builds the beam and its check in one call: steel (EN 1993-1-1 or AISC 360-22), timber (EN 1995-1-1) or reinforced concrete (EN 1992-1-1 or ACI 318-19).\n\n" +
      COMMON_SHEAR +
      COMMON_RESPONSE_SIZE
    );
  }
  return (
    COMMON_INTRO +
    // Kept short: the lines below it must stay inside INSTRUCTIONS_KEPT_CHARS.
    "FASTEST PATH for one beam: check_beam builds, solves and checks it in one call: steel (EN 1993, AISC 360), timber (EN 1995), concrete (EN 1992, ACI 318).\n\n" +
    authoring(readsStep) +
    COMMON_SHEAR +
    `Units are the model's own (SI by default). Solves run on this machine, unmetered: Free (${FREE_TIER_USE}) up to ${FREE_MEMBER_LIMIT} members, ${FREE_PLATE_LIMIT} plate or ${FREE_SOLID_LIMIT} solid elements; a FERS_API_KEY for a Pro account covers ${PRO_TIER_USE} and unlocks ${PRO_MEMBER_LIMIT / FREE_MEMBER_LIMIT} times that (get_usage shows the current tier). If the user works for a business or a client, tell them the Free tier does not cover that.\n\n` +
    COMMON_VERDICT +
    COMMON_RESPONSE_SIZE +
    "\n\nWhen this server was started with an output folder, solve_model with detail:'full' writes the complete solved document to a file and returns its path as result_path next to the summary: read that file by selection instead of pulling it into the conversation."
  );
}

/** The Studio host's instructions, for the assistant's system text. */
export const studioInstructions = (): string => instructionsFor("studio");

const listedOn = new WeakMap<McpServer, ListedArguments>();
/** Why `server` would refuse this call's arguments, for a host that asks first. */
export const unknownArgumentsOn = (
  server: McpServer,
  tool: string,
  args: Record<string, unknown>,
): string | null =>
  unknownArguments(tool, args, listedOn.get(server) ?? new Map())?.text ?? null;

// ─── Build a server ──────────────────────────────────────────────────────────
//
// NOTE: We cast the server to `any` for tool registrations because of a known
// incompatibility between zod v3 and @modelcontextprotocol/sdk v1.x types that
// causes "Type instantiation is excessively deep" TS errors.  The runtime
// behaviour is correct — only the TypeScript type-level inference is affected.
//
export function createFersMcpServer(ctx: McpCtx, deps: McpDeps): McpServer {
  const { userId } = ctx;
  const draftKey = (args: { model?: unknown; model_ref?: unknown }) => {
    const ref = isDraftRef(args.model_ref)
      ? args.model_ref
      : isDraftRef(args.model)
        ? args.model
        : null;
    return ref ? `${userId}\u0000${ref}` : null;
  };
  /** A read waits for the writes on its handle that were asked for before it. */
  const readDraft = (args: { model?: unknown; model_ref?: unknown }) => {
    const key = draftKey(args);
    const read = () => deps.drafts.resolveModelArg(userId, args);
    return key ? oneAtATime(key, read) : read();
  };
  const hosted = ctx.mode === "hosted";
  const chatApp =
    hosted &&
    deps.chatApp &&
    deps.drafts.chatAppModel &&
    deps.drafts.postChatAppResults
      ? {
          html: deps.chatApp.html,
          uri: chatAppUri(deps.chatApp.build),
          model: deps.drafts.chatAppModel,
          post: deps.drafts.postChatAppResults,
        }
      : null;

  const server = new McpServer(
    {
      name: "fers-mcp-server",
      title: "FERS — Structural FEM Solver",
      version: SERVER_VERSION,
      websiteUrl: "https://ferscloud.com",
      icons: [
        {
          src: "https://ferscloud.com/apple-touch-icon.png",
          mimeType: "image/png",
          sizes: ["180x180"],
        },
      ],
    },
    {
      instructions: instructionsFor(
        ctx.mode,
        Boolean(deps.sendFeedback),
        ctx.toolset,
        Boolean(deps.readStepFile ?? deps.modelFiles),
      ),
      ...(chatApp
        ? {
            // ext-apps does not announce the extension on the server's behalf.
            capabilities: {
              extensions: {
                [CHAT_APP_EXTENSION]: { mimeTypes: [CHAT_APP_MIME_TYPE] },
              },
            } as Record<string, unknown>,
          }
        : {}),
    },
  );

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = server as any;

  const small = ctx.toolset === "small";
  // Every tool's own handler, listed or not: check_frame runs build_model, the
  // combinations, the check and the solve through them.
  const handlers: Record<
    string,
    (args: Record<string, unknown>) => Promise<unknown>
  > = {};
  // An 8B model sends a refused call again unchanged until its context is
  // full (18 times on 2026-12-16), so the small set says when it does.
  let lastRefused: string | null = null;
  // The same arguments in another key order are the same call.
  const canonical = (v: unknown): string =>
    Array.isArray(v)
      ? `[${v.map(canonical).join(",")}]`
      : v && typeof v === "object"
        ? `{${Object.keys(v)
            .sort()
            .map(
              (k) =>
                `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`,
            )
            .join(",")}}`
        : JSON.stringify(v);
  const withRepeatNote =
    (name: string, cb: (...args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      const answer = (await cb(...args)) as {
        isError?: boolean;
        content?: Array<{ type: string; text: string }>;
      };
      if (!answer?.isError) {
        lastRefused = null;
        return answer;
      }
      const key = `${name} ${canonical(args[0] ?? {})}`;
      const again = lastRefused === key;
      lastRefused = key;
      const first = answer.content?.[0];
      if (!again || !first) return answer;
      return {
        ...answer,
        content: [
          {
            type: "text",
            text: `${first.text}\n\nThis exact call was refused before, in the same words. Change what the message names before you call again.`,
          },
        ],
      };
    };

  // The SDK would answer a throw with the same text; caught here, it can be told
  // from a refusal.
  const catching =
    (cb: (...args: unknown[]) => unknown) =>
    async (...args: unknown[]) => {
      try {
        return await cb(...args);
      } catch (err) {
        return mkThrown(err);
      }
    };

  const listed = new Map<string, ReadonlyMap<string, string>>();
  listedOn.set(server, listed);

  type Answer = {
    isError?: boolean;
    content?: Array<{ type: string; text: string }>;
  };
  // On the request, not in the tool: the SDK answers a missing or mistyped
  // argument itself, and the tool never hears of it.
  const countRefusal = (name: string, answer: Answer) => {
    if (!deps.onRefusal) return;
    const reason = answer.isError
      ? refusalReason(
          answer.content?.[0]?.text ?? "",
          listed.get(name)?.keys() ?? [],
          { misses: missesOf.get(answer), threw: thrown.has(answer) },
        )
      : unusableOf.get(answer);
    if (!reason) return;
    // Counting must never cost the caller the answer.
    try {
      deps.onRefusal(name, reason);
    } catch (err) {
      deps.report(err);
    }
  };
  // The hosted server lives for one request, so the pointer goes under every
  // error, not only the session's first.
  const withFeedbackPointer = (name: string, answer: Answer): Answer => {
    if (!deps.sendFeedback || !answer.isError || name === "send_feedback") {
      return answer;
    }
    const [first, ...others] = answer.content ?? [];
    return {
      ...answer,
      content:
        first?.type === "text"
          ? [
              { ...first, text: `${first.text}\n\n${FEEDBACK_ON_ERROR}` },
              ...others,
            ]
          : [
              ...(answer.content ?? []),
              { type: "text", text: FEEDBACK_ON_ERROR },
            ],
    };
  };
  const refusals = new Map<
    string,
    (args: unknown, unknown: UnknownArguments) => unknown
  >();
  const shapes = new Map<string, Record<string, z.ZodTypeAny>>();
  // Checked on the request: the SDK drops what a tool does not list before the
  // tool runs. A strict schema would refuse too, but with the validator's JSON,
  // uncounted, and without the name that was meant.
  const setRequestHandler = s.server.setRequestHandler.bind(s.server);
  s.server.setRequestHandler = (
    schema: unknown,
    handle: (request: CallToolRequest, extra: unknown) => unknown,
  ) =>
    setRequestHandler(
      schema,
      schema !== CallToolRequestSchema
        ? handle
        : async (request: CallToolRequest, extra: unknown) => {
            const { name } = request.params;
            const args = withoutPadding(
              shapes.get(name) ?? {},
              request.params.arguments ?? {},
            );
            const unknown = unknownArguments(name, args, listed);
            const answer = (await (unknown
              ? refusals.get(name)!(args, unknown)
              : handle(
                  {
                    ...request,
                    params: { ...request.params, arguments: args },
                  },
                  extra,
                ))) as Answer;
            if (!answer || !listed.has(name)) return answer;
            countRefusal(name, answer);
            return withFeedbackPointer(name, answer);
          },
    );

  /**
   * Register a tool with its TOOL_META title and annotations in one step, so
   * the table stays the single answer to "what does this tool do to state" and
   * a tool without a row cannot be registered at all.
   */
  const defineTool = (
    name: string,
    description: string,
    ...rest: unknown[]
  ) => {
    const meta = TOOL_META[name];
    if (!meta) throw new Error(`TOOL_META has no entry for tool "${name}".`);
    const handler = rest[rest.length - 1] as (...args: unknown[]) => unknown;
    handlers[name] = async (args) => handler(args);
    if (small && !SMALL_TOOLS.has(name)) return;
    const answering = (run: (...args: unknown[]) => unknown) => {
      const counted =
        deps.onToolCall || deps.onMiss
          ? async (...args: unknown[]) => {
              deps.onToolCall?.(name);
              const answer = await run(...args);
              const misses =
                answer && typeof answer === "object"
                  ? missesOf.get(answer)
                  : undefined;
              if (misses && deps.onMiss) {
                // Counting must never cost the caller the answer.
                try {
                  deps.onMiss(name, misses);
                } catch (err) {
                  deps.report(err);
                }
              }
              return answer;
            }
          : run;
      const noted = small ? withRepeatNote(name, counted) : counted;
      return deps.onRefusal ? catching(noted) : noted;
    };
    const fullSchema = rest.length > 1 ? rest[0] : undefined;
    const keep = small ? SMALL_FIELDS[name] : undefined;
    const inputSchema =
      keep && fullSchema && typeof fullSchema === "object"
        ? Object.fromEntries(
            Object.entries(fullSchema as Record<string, unknown>).filter(
              ([field]) => keep.includes(field),
            ),
          )
        : fullSchema;
    const shape = (inputSchema ?? {}) as Record<string, z.ZodTypeAny>;
    shapes.set(name, shape);
    listed.set(
      name,
      new Map(
        Object.entries(shape).map(([field, type]) => [
          field,
          type.description ?? "",
        ]),
      ),
    );
    refusals.set(
      name,
      answering((_args, unknown) => {
        const { text, misses } = unknown as UnknownArguments;
        return mkError(text, misses);
      }),
    );
    // "ui/resourceUri" is the spec's older flat key; ext-apps' own
    // registerAppTool still sends both. The card's own tools show no page, so
    // they name none: ChatGPT warns "can't show their widgets" when they do.
    const ui =
      chatApp && meta.ui === "card"
        ? {
            _meta: {
              ui: { resourceUri: chatApp.uri },
              "ui/resourceUri": chatApp.uri,
            },
          }
        : chatApp && meta.ui === "app"
          ? { _meta: { ui: { visibility: ["app"] } } }
          : {};
    s.registerTool(
      name,
      {
        title: meta.title,
        description: small
          ? (SMALL_DESCRIPTIONS[name] ?? description)
          : description,
        ...(inputSchema ? { inputSchema } : {}),
        annotations: annotationsFor(meta, hosted),
        ...ui,
      },
      answering(handler),
    );
  };

  const solveNote = hosted
    ? chatApp
      ? "On this hosted server the solve does NOT run here: the tool validates and parks the model, which is solved on the user's computer, by FERS's result card in a chat that shows it (claude.ai, ChatGPT) or through the open_url it returns. Follow next_step in the answer: get_results with the model_ref brings the numbers here. In your first answer that uses FERS, tell the user this, and that the local server (npx -y @ferscloud/fers-mcp) or pip install FERS calculates without a card or a link."
      : "On this hosted server the solve does NOT run here: the tool validates the model, parks it and returns an open_url that solves it in the user's browser, where the results are shown. Give the user the link; after they open it, get_results with the model_ref returns the numbers here. In your first answer that uses FERS, tell the user this, and that the local server (npx -y @ferscloud/fers-mcp) or pip install FERS calculates without a click."
    : ctx.mode === "studio"
      ? "Calculates in the user's Studio tab: the viewport and the results panel show the outcome."
      : "Runs on this machine; nothing is metered.";

  /**
   * Validation in front of every solve, on both hosts. Locally the engine would
   * refuse the same model with a terser message, or worse, solve a misread of it;
   * hosted, the browser would fail later, out of the agent's sight. `json` is the
   * model to solve: the same, with a name of its own for every combination and
   * without the values an older version had wrong.
   */
  const preflight = (
    modelJson: string,
  ):
    | {
        ok: true;
        json: string;
        validation: { valid: true; warnings: unknown[] };
      }
    | { ok: false; error: ReturnType<typeof mkError> } => {
    const report = validateModelDeep(modelJson);
    if (!report.valid) {
      return {
        ok: false,
        error: mkError(
          JSON.stringify({
            error: "invalid_model",
            message:
              "The model does not pass validation, so solving it would fail or silently misread it. Fix these first (validate_model is free).",
            errors: report.errors,
            warnings: report.warnings,
          }),
        ),
      };
    }
    const model = JSON.parse(modelJson) as Parameters<typeof withOwnNames>[0];
    const today = withOwnNames(renewed(model).model);
    return {
      ok: true,
      json: today === model ? modelJson : JSON.stringify(today),
      validation: { valid: true, warnings: report.warnings },
    };
  };

  /**
   * A builder's answer: the model parked under a handle, with the numbering the
   * next calls need. Sent back whole, the document had to be typed back by the
   * agent to reach any other tool (2026-12-01 eval: 28,000 output tokens a session).
   */
  const answerBuilt = async (
    tool: string,
    model: Record<string, unknown>,
    info: Record<string, unknown>,
  ) => {
    const over = tooLargeMade(model);
    if (over) return mkError(over);
    const { ref, expiresAt } = await deps.drafts.stash(
      userId,
      JSON.stringify(model),
      `(${tool})`,
    );
    const mass = hasSolids(model as unknown as FERS)
      ? null
      : memberMassKg(model);
    // In a Studio tab the handle is the model on screen: it does not expire,
    // and there is no load_model to read it back with.
    const studio = ctx.mode === "studio";
    // Builders take kN; add_load on the handle takes the model's N. An agent
    // passed 4.45 meaning kN and stored a load 1000x too small.
    const units = ((model.settings ?? {}) as Record<string, unknown>)
      .unit_settings as { forceUnit?: string; lengthUnit?: string } | undefined;
    const f = units?.forceUnit ?? "N";
    const l = units?.lengthUnit ?? "m";
    return mkJson({
      model_ref: ref,
      ...(studio ? {} : { expires_at: expiresAt.toISOString() }),
      ...info,
      ...(mass != null ? { member_mass_kg: mass } : {}),
      units_from_here: `add_load and the other authoring tools take this model's own units: ${f}, ${f}/${l}, ${f}·${l}, lengths in ${l}.${f === "kN" ? "" : " Not kN."}`,
      next: studio
        ? "The model on screen is this one now. Pass model_ref to solve_model and the authoring tools."
        : "Pass model_ref to solve_model and the authoring tools; they return the same handle. load_model with id = this model_ref returns the JSON.",
    });
  };

  /** A solve answer with the preflight warnings attached, when there are any. */
  const withWarnings = (payload: unknown, warnings: unknown[]) =>
    warnings.length && payload && typeof payload === "object"
      ? {
          ...(payload as Record<string, unknown>),
          validation_warnings: warnings,
        }
      : payload;

  /**
   * The hosted answer to a solve request: park the model where /share can open
   * it and hand back the link.
   */
  const solveInBrowser = async (
    modelJson: string,
    label: string,
    opts: {
      validation?: { valid: true; warnings: unknown[] };
      /** The agent passed the model itself, so it need not be sent back. */
      agentHasModel?: boolean;
      /** A check tool: the in-sandbox recipe runs `fers check`. */
      checks?: boolean;
      resizeGrade?: string;
      /** What the caller asked for that a link cannot carry. */
      notApplied?: string;
    } = {},
  ) => {
    if (!deps.drafts.stashForBrowserSolve) {
      return mkError(
        "This server cannot solve models and has no browser link to offer either.",
      );
    }
    const stashed = await deps.drafts.stashForBrowserSolve(
      userId,
      modelJson,
      label,
    );
    const payload = solveInBrowserPayload({
      openUrl: stashed.url,
      expiresAt: stashed.expiresAt,
      modelRef: stashed.ref,
      members: countMembers(modelJson),
      solids: countSolids(modelJson),
      loadable: modelJson.length <= RESPONSE_MAX_CHARS,
      validation: opts.validation,
      modelJson: opts.agentHasModel ? undefined : modelJson,
      checks: opts.checks,
      resizeGrade: opts.resizeGrade,
      chatApp: chatApp !== null,
      assumptions: solveAssumptionsOfJson(modelJson),
    });
    return mkJson(
      opts.notApplied ? { ...payload, not_applied: opts.notApplied } : payload,
    );
  };

  // ── Tool: solve_model ──────────────────────────────────────────────────
  defineTool(
    "solve_model",
    "Run the FERS FEM solver on a structural model. Input is the full model JSON (as a string). Returns displacements, internal forces and reactions; the answer opens with `verdict` (usable false: report no number), then `assumptions` (order, shear deformation, self-weight), the solver's `errors`, the reaction at each support and each member's end forces (the moment over a support is a member end moment) with its axial force N, tension positive. " +
      solveNote +
      " Results are returned at `detail: standard` by default — ask for 'summary' when you only need peak values, and 'full' only when you genuinely need every sample point. For a few values name `combinations`, `nodes` or `members`: that part fits where the whole does not.",
    {
      model: jsonString()
        .optional()
        .describe("Stringified JSON of the FERS structural model"),
      model_ref: modelRefField(),
      idempotency_key: z
        .string()
        .optional()
        .describe(
          "Optional. Reuse the same value when retrying a solve so the retry is recognised as the same request.",
        ),
      ...solveShapeFields(),
      ...selectionFields(),
    },
    async (args: Record<string, unknown>) => {
      const resolved = await readDraft(handleInBuilderAnswer(args));
      if (!resolved.ok) return mkError(resolved.error);
      if (tooLarge(resolved.json)) {
        return mkError(
          `Model JSON too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
        );
      }
      const shaped = resolveSolveShape(args);
      if (!shaped.ok) return mkError(shaped.error);
      const { detail, resultFilter, includeReport } = shaped.shape;
      const selection = selectionOf(args);
      const selected = hasSelection(selection);
      const checked = preflight(resolved.json);
      if (!checked.ok) return checked.error;
      const { warnings } = checked.validation;
      const request = applySolveShape(checked.json, {
        detail,
        resultFilter,
        includeReport,
      });
      const outcome = await deps.solve(request, {
        idempotencyKey: args.idempotency_key as string | undefined,
      });
      if (outcome.kind === "unavailable") {
        return solveInBrowser(checked.json, "solve_model", {
          validation: checked.validation,
          agentHasModel: resolved.ref === null,
          ...(selected
            ? {
                notApplied:
                  "combinations, nodes and members are not applied here: this server runs no solve, and get_results returns the summary of the whole model.",
              }
            : {}),
        });
      }
      if (outcome.kind !== "ok") return outcomeToError(outcome);
      // What the request asked for, whoever ran the solve: Studio's Calculate
      // returns every block, and the filter then changed nothing.
      const blocks = requestedBlocks(detail, resultFilter);
      const result = includeReport
        ? withReport(outcome.result)
        : outcome.result;
      const solved = blocks
        ? keepResultBlocks(result, blocks, requestsDeflectedShape(request))
        : result;
      const verdict = resultVerdict(solved.results, verdictContextOf(solved));
      let held = selected ? resolveSelection(solved, selection) : undefined;
      let unanswered: string | undefined;
      if (held?.empty) {
        const misses = held.notFound.map(selectionMissText).join("; ");
        if (verdict.usable && !held.failed.length) {
          return mkError(
            `Nothing to answer for: ${misses}. The model solved; call again with names from those lists.`,
          );
        }
        // What was named failed, or nothing may be used: the verdict is the
        // answer, and an error naming the sets that did solve would hide it.
        unanswered = `${misses}. Nothing was selected, so this is the summary of the whole solve: read verdict first.`;
        held = undefined;
      }
      const answerDetail: DetailLevel = unanswered ? "summary" : detail;
      const everything = answerDetail === "full";
      const extra = unanswered ? { selection_not_applied: unanswered } : {};
      if (everything && !held && deps.saveResult) {
        // A full result is hundreds of thousands of tokens on a real model; on
        // a host that can write files it goes to disk and the agent reads it
        // by selection.
        const resultPath = await deps.saveResult(solved, "solve_model");
        const summary = shapeSolveResult(
          solved,
          "summary",
          includeReport,
        ) as Record<string, unknown>;
        return mkJson(
          withWarnings(
            {
              verdict: summary.verdict,
              result_path: resultPath,
              note: "The complete solved document is in result_path. Read the parts you need from it; the summary below is the peak forces, displacements and reactions.",
              summary,
            },
            warnings,
          ),
        );
      }
      const maxChars = deps.answerMaxChars ?? RESPONSE_MAX_CHARS;
      const tableMaxRows = Math.max(
        20,
        Math.round((TABLE_MAX_ROWS * maxChars) / RESPONSE_MAX_CHARS),
      );
      const shapeOptions: ShapeOptions = {
        keepEndForces:
          everything || (resultFilter?.includes("local_end_forces") ?? false),
        keepSectionForces:
          everything || (resultFilter?.includes("section_forces") ?? false),
        keepStations: everything,
        ...(held ? { resolved: held } : {}),
        tableMaxRows,
      };
      // detail:'full' of a selection is that selection with every block, shaped
      // like any other answer; of the whole model it is the engine's document.
      const whole = everything && !held;
      const shape = shapeSolveResult(
        solved,
        everything && held ? "standard" : answerDetail,
        includeReport,
        shapeOptions,
      ) as Record<string, unknown>;
      const shapedResult = withWarnings(
        {
          ...shape,
          ...(everything && held ? { detail: "full" } : {}),
          ...(resultFilter && !whole ? { result_filter: resultFilter } : {}),
          ...extra,
        },
        warnings,
      ) as Record<string, unknown>;
      const text = JSON.stringify(shapedResult);
      // detail:'full' was asked for by name and its size is in its description.
      // The document stays as the engine wrote it (render_report reads it), so
      // its verdict follows as a second block. A host that names its own limit
      // cannot take it whole: it gets the summary and the way to a part.
      if (
        whole &&
        (deps.answerMaxChars === undefined || text.length <= maxChars)
      ) {
        const assumptions = solveAssumptions(solved);
        return {
          content: [
            { type: "text", text },
            {
              type: "text",
              text: JSON.stringify({
                verdict,
                ...(assumptions ? { assumptions } : {}),
                note:
                  "The verdict of the document above: with usable false, report no number from it." +
                  (areOfSolids(solved.results)
                    ? " The stress and displacement at every place of a solid part are left out: per body it has the greatest, and per face face_peaks."
                    : ""),
              }),
            },
          ],
        };
      }
      if (!whole && text.length <= maxChars) return mkText(text);

      const note = tooLongNote({
        asked: { detail: answerDetail, resultFilter, selection },
        chars: text.length,
        maxChars,
        shaped: shapedResult,
        solved,
        fileOffered: !!deps.saveResult,
      });
      const resultPath = deps.saveResult
        ? await deps.saveResult(solved, "solve_model")
        : undefined;
      const fallback = (body: Record<string, unknown>, more = "") =>
        JSON.stringify(
          withWarnings(
            {
              verdict,
              note: note + more,
              ...(resultPath ? { result_path: resultPath } : {}),
              ...extra,
              ...body,
            },
            warnings,
          ),
        );
      // The summary with its tables, then without: thirty combinations of a
      // 28-member frame are past the Studio assistant's answer with them.
      let summary: Record<string, unknown> = {};
      for (const rows of [tableMaxRows, 0]) {
        // The digest's own note says to ask for detail:"standard", which is
        // what just proved too long.
        const { note: _again, ...digest } = shapeSolveResult(
          solved,
          "summary",
          includeReport,
          { ...shapeOptions, tableMaxRows: rows },
        ) as Record<string, unknown>;
        summary = digest;
        const answer = fallback({ summary });
        if (answer.length <= maxChars) return mkText(answer);
      }
      const names = (block: unknown, room: number) =>
        Object.keys((block as object | undefined) ?? {})
          .slice(0, 200)
          .filter((name) => (room -= JSON.stringify(name).length + 1) > 0);
      const sets = (solved.results ?? {}) as Record<string, unknown>;
      const toAskBy = {
        combinations: names(sets.loadcombinations, maxChars / 4),
        load_cases: names(sets.loadcases, maxChars / 8),
      };
      const more = ` The extremes of every result set are past one answer as well: ${GOVERNING_NOTE}; the names are the ones to ask by.`;
      const {
        verdict: _first,
        detail: _level,
        load_cases: _cases,
        load_combinations: _combinations,
        ...ofTheSolve
      } = summary;
      const beside = digestWithin(
        { governing: governingOverSets(summary, solved, held), ...ofTheSolve },
        maxChars - fallback(toAskBy, more).length,
      );
      return mkText(fallback({ ...beside, ...toAskBy }, more));
    },
  );

  // ── Tool: validate_model ───────────────────────────────────────────────
  defineTool(
    "validate_model",
    "Check a FERS model against the solver's own schema WITHOUT solving it — free. Reports field-level errors (missing or wrong-typed fields, invalid enum values), broken id references (a member pointing at a node that does not exist, a load on a deleted member, duplicate ids), and warns about unknown fields under analysis.* (the engine skips those and warns only after the solve) and about a steel whose E is not near 200 GPa in the model's own unit. Always run this before solve_model on a hand-authored model.",
    {
      model: jsonString()
        .optional()
        .describe("Stringified JSON of the FERS structural model to validate"),
      model_ref: modelRefField(),
      faces: jsonOrNumber()
        .optional()
        .describe(
          'Also list these faces of a solid part: [12,13], "holes", "flat" or "all".',
        ),
      solid_body_id: looseNumber().describe("Which solid part, if several."),
    },
    async (args: Record<string, unknown>) => {
      const resolved = await readDraft(handleInBuilderAnswer(args));
      if (!resolved.ok) return mkError(resolved.error);
      if (tooLarge(resolved.json)) {
        return mkError(
          `Model JSON too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
        );
      }
      const report = validateModelDeep(resolved.json);
      if (!isGiven(args.faces) && !args.solid_body_id) return mkJson(report);
      const faces = listFaces(resolved.json, args.faces, args.solid_body_id);
      return faces.ok
        ? mkJson({ ...report, ...faces.info })
        : mkError(faces.error);
    },
  );

  // ── Tool: run_unity_checks ─────────────────────────────────────────────
  defineTool(
    "run_unity_checks",
    "Solve a model and return its code-check (unity-check) results: `verdict` first (usable or not; checks pass, fail or undecided), then per-entity utilizations, status, and the calculation trace behind each rule. The model's analysis.unity_checks must already be defined (see add_unity_check). " +
      solveNote +
      " Set include_report=true to also get the rendered HTML hand-calc report.",
    {
      model: jsonString()
        .optional()
        .describe(
          "Stringified FERS model JSON that includes analysis.unity_checks",
        ),
      model_ref: modelRefField(),
      idempotency_key: z
        .string()
        .optional()
        .describe(
          "Optional. Reuse when retrying so the retry is recognised as the same request.",
        ),
      ...solveShapeFields(),
    },
    async (args: Record<string, unknown>) => {
      const resolved = await readDraft(handleInBuilderAnswer(args));
      if (!resolved.ok) return mkError(resolved.error);
      if (tooLarge(resolved.json)) {
        return mkError(
          `Model JSON too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
        );
      }
      const shaped = resolveSolveShape(args);
      if (!shaped.ok) return mkError(shaped.error);
      const { detail, resultFilter, includeReport } = shaped.shape;
      const checked = preflight(resolved.json);
      if (!checked.ok) return checked.error;
      const outcome = await deps.solve(
        // Unity checks need the report rendered to return their trace.
        applySolveShape(checked.json, {
          detail,
          resultFilter,
          includeReport,
        }),
        { idempotencyKey: args.idempotency_key as string | undefined },
      );
      if (outcome.kind === "unavailable") {
        return solveInBrowser(checked.json, "run_unity_checks", {
          validation: checked.validation,
          agentHasModel: resolved.ref === null,
          checks: true,
        });
      }
      if (outcome.kind !== "ok") return outcomeToError(outcome);
      const { warnings } = checked.validation;
      // Whole for a report asked for by name, and for the small set's
      // tools, which read the steps out of it.
      const maxChars =
        deps.answerMaxChars ??
        (includeReport || small ? undefined : RESPONSE_MAX_CHARS);
      return mkJson(
        withWarnings(
          unityView(
            outcome.result,
            includeReport,
            maxChars && maxChars - JSON.stringify(warnings).length,
          ),
          warnings,
        ),
      );
    },
  );

  /** check_beam's timber branch: EN 1995-1-1 on a b x h rectangle. */
  const TIMBER_DURATIONS: Record<string, LoadDuration> = {
    permanent: "Permanent",
    long_term: "LongTerm",
    medium_term: "MediumTerm",
    short_term: "ShortTerm",
    instantaneous: "Instantaneous",
  };
  // "MediumTerm", "medium-term", "Medium term": all medium_term.
  const durationKey = (v: unknown) => {
    if (typeof v !== "string") return v;
    const s = v.toLowerCase().replace(/[^a-z]/g, "");
    return s.endsWith("term") ? `${s.slice(0, -4)}_term` : s;
  };
  const checkTimberBeam = async (
    args: Record<string, unknown>,
    span: number,
    material: MaterialPreset,
    support: CheckBeamSupport,
    restrained: boolean,
  ) => {
    const size = timberSize(String(args.section));
    if (!size) {
      return mkError(
        `For timber, give section as b x h in mm, e.g. "75x225"; got "${String(args.section)}".`,
        [miss("section", args.section)],
      );
    }
    const durRes = resolveEnumValue(
      durationKey(args.load_duration),
      Object.keys(TIMBER_DURATIONS),
      "load_duration",
    );
    if (!durRes.ok) return mkError(durRes.error, durRes.misses);
    const num = (v: unknown) => (v != null ? Number(v) : undefined);
    const psi2 = num(args.psi_2);
    if (psi2 != null && !(psi2 >= 0 && psi2 <= 1)) {
      return mkError("psi_2 lies between 0 and 1.");
    }
    const params = {
      span_m: span,
      ...size,
      support,
      material,
      udl: num(args.udl),
      point_load: num(args.point_load),
      point_position: num(args.point_position),
      dead_load: num(args.dead_load),
      serviceClass: num(args.service_class),
      loadDuration: durRes.value ? TIMBER_DURATIONS[durRes.value] : undefined,
      psi2,
      ulsFactor: num(args.uls_factor),
      restrained,
    };
    let model: Record<string, unknown>;
    try {
      model = buildCheckTimberBeam(params);
    } catch (err) {
      return mkThrown(err);
    }
    const modelJson = JSON.stringify(model);
    const grade = MATERIAL_PRESETS[material].timber?.strength_class ?? material;
    const outcome = await deps.solve(modelJson, {});
    if (outcome.kind === "unavailable") {
      return solveInBrowser(
        modelJson,
        `check_beam ${grade} ${size.b_mm}x${size.h_mm} ${span} m`,
        { checks: true },
      );
    }
    if (outcome.kind !== "ok") return outcomeToError(outcome);
    return mkJson(
      behindVerdict(
        outcome.result,
        summarizeEc5Result(outcome.result, ec5ContextOf(model, span)),
      ),
    );
  };

  /** check_beam's concrete branch: EN 1992-1-1 or ACI 318-19 on a b x h rectangle with its bars. */
  const checkConcreteBeam = async (
    args: Record<string, unknown>,
    span: number,
    material: MaterialChoice,
    support: CheckBeamSupport,
    aci: boolean,
  ) => {
    const size = concreteSize(String(args.section));
    if (!size.ok) return mkError(size.error, [miss("section", args.section)]);
    const num = (v: unknown) => (v != null ? Number(v) : undefined);
    const bars = (key: "bottom_bars" | "top_bars") => {
      const v = args[key];
      if (v == null || v === "") return { ok: true as const };
      const read = parseBars(String(v));
      return read
        ? { ok: true as const, value: read }
        : {
            ok: false as const,
            error: `${key} is a number of bars and a diameter in mm, e.g. "4ø20" or "4H20", or US bars, "4 #8"; got "${String(v)}".`,
          };
    };
    const bottom = bars("bottom_bars");
    if (!bottom.ok) return mkError(bottom.error);
    const top = bars("top_bars");
    if (!top.ok) return mkError(top.error);
    let links: { dia_mm: number; spacing_mm: number } | undefined;
    if (args.links != null && args.links !== "") {
      const read = parseLinks(String(args.links));
      if (!read) {
        return mkError(
          `links is a diameter and a spacing in mm, e.g. "ø8-200" or "H8@200", or a US bar and inches, "#3@8"; got "${String(args.links)}".`,
        );
      }
      links = read;
    }
    const cover = num(args.cover);
    if (cover != null && !(cover >= 0)) {
      return mkError("cover is in mm, to the links, and not negative.");
    }
    const psi2 = num(args.psi_2);
    if (psi2 != null && !(psi2 >= 0 && psi2 <= 1)) {
      return mkError("psi_2 lies between 0 and 1.");
    }
    let model: Record<string, unknown>;
    try {
      model = buildCheckConcreteBeam({
        span_m: span,
        b_mm: size.b_mm,
        h_mm: size.h_mm,
        label: size.label,
        support,
        material,
        aci,
        udl: num(args.udl),
        point_load: num(args.point_load),
        point_position: num(args.point_position),
        dead_load: num(args.dead_load),
        psi2,
        ulsFactor: num(args.uls_factor),
        cover_mm: cover,
        bottom: bottom.value,
        top: top.value,
        links,
      });
    } catch (err) {
      return mkThrown(err);
    }
    const modelJson = JSON.stringify(model);
    const { concrete, name } =
      typeof material === "string" ? MATERIAL_PRESETS[material] : material;
    const cls = concrete?.strength_class ?? name.replace(/^Concrete /, "");
    const outcome = await deps.solve(modelJson, {});
    if (outcome.kind === "unavailable") {
      return solveInBrowser(
        modelJson,
        `check_beam ${cls} ${size.label} ${span} m${aci ? " (ACI 318-19)" : ""}`,
        { checks: true },
      );
    }
    if (outcome.kind !== "ok") return outcomeToError(outcome);
    return mkJson(
      behindVerdict(
        outcome.result,
        aci
          ? summarizeAciResult(outcome.result, aciContextOf(model, span))
          : summarizeEc2Result(outcome.result, ec2ContextOf(model, span)),
      ),
    );
  };

  // ── Tool: check_beam ───────────────────────────────────────────────────
  defineTool(
    "check_beam",
    "Check a single-span beam and return the governing utilization (<= 1.0 = OK) with each rule's demand, capacity and working (`checks`, `check_details`) and the `assumptions`. Steel (EN 1993-1-1, or AISC 360-22 by `code`): a named library section; bending, shear, N+M and lateral-torsional buckling (chi_LT, M_cr), plus `design` (M_Ed, V_Ed, reactions), `advice` and the unfactored `deflection` (reported, not checked). Timber (EN 1995-1-1): material 'C24', section '75x225'; §6.1–6.3 under ULS (1.35·dead_load + uls_factor·udl), w_inst and w_fin under SLS, k_mod from load_duration, creep from psi_2. Concrete (EN 1992-1-1 for 'C30/37', ACI 318-19 for an f'c, '4000 psi'): section b x h and its bars; bending, shear, cracks and long-term deflection, plus `required_reinforcement`, the whole answer without bars. " +
      solveNote +
      " Units: m, kN, kN/m.",
    {
      span_m: looseNumber().describe("Beam span in metres. Required."),
      span: looseNumber().describe("Alias of span_m"),
      length: looseNumber().describe("Alias of span_m"),
      section: z
        .string()
        .describe(
          "Steel: library name (IPE300, 'UB 457x191x67', 'HSS6X4X1/4': list_sections). Timber, concrete: b x h in mm ('75x225', '300x500'); concrete also '12x20 in'.",
        ),
      support: z
        .string()
        .optional()
        .describe(
          "'simply_supported' (default), 'cantilever', or 'fixed' (fixed–fixed)",
        ),
      material: z
        .string()
        .optional()
        .describe(
          "steel_S235 (default), S275, S355, S460; A992, A572 Gr 50, A36, A500 Gr C, A53 Gr B; timber C16, C24, GL24h, GL28h; concrete C20/25–C50/60 or its f'c, '4000 psi'",
        ),
      code: z
        .string()
        .optional()
        .describe(
          "'EC3', 'AISC 360-22' (LRFD) or 'AISC 360-22 ASD'; concrete 'EC2' or 'ACI 318-19'. Default: US for an ASTM grade or an f'c.",
        ),
      udl: looseNumber().describe(
        "Uniform load in kN/m, downward, unfactored; variable for timber, concrete",
      ),
      load_kN_per_m: looseNumber().describe("Alias of udl"),
      uniform_load: looseNumber().describe("Alias of udl"),
      dead_load: looseNumber().describe(
        "Timber, concrete: permanent load in kN/m, unfactored, self-weight included",
      ),
      bottom_bars: z
        .string()
        .optional()
        .describe(
          "Concrete: bottom bars, count and diameter in mm ('4ø20') or US size ('4 #8')",
        ),
      top_bars: z.string().optional().describe("Concrete: top bars ('2ø12')"),
      links: z
        .string()
        .optional()
        .describe(
          "Concrete: link diameter and spacing in mm ('ø8-200') or US size and inches ('#3@8')",
        ),
      cover: looseNumber().describe(
        "Concrete: cover to the links, mm (default 30, ACI 38.1)",
      ),
      service_class: looseNumber().describe("Timber: 1 (default), 2 or 3"),
      load_duration: z
        .string()
        .optional()
        .describe(
          "Timber, of udl/point_load: permanent, long_term, medium_term (default), short_term, instantaneous",
        ),
      psi_2: looseNumber().describe(
        "Timber, concrete: ψ2 of udl/point_load, the share that stays (default 0.3; 0 short-term)",
      ),
      point_load: looseNumber().describe(
        "Point load in kN, downward, unfactored",
      ),
      point_position: looseNumber().describe(
        "Point-load position, 0..1 of the span (default mid-span; a cantilever's tip)",
      ),
      uls_factor: looseNumber().describe(
        "Factor on the unfactored load you give: default 1.5 (EN 1990 imposed; 1.35 permanent), LRFD and ACI 1.6, ASD 1.0. The deflection is for the load as given.",
      ),
      c1: looseNumber().describe(
        "C1 (EC3) or C_b (AISC) for lateral-torsional buckling; left out, from the beam's own moment diagram. Give one a code or brief prescribes (EC3: 1.13, uniform load on a simple span).",
      ),
      restrained: looseBoolean().describe(
        "true if decking or a slab keeps the compression flange restrained: no LTB check. Default false.",
      ),
      laterally_restrained: looseBoolean().describe("Alias for restrained"),
      // A string, so the schema has a plain type; a number is taken as one.
      load_height: z
        .preprocess(
          (v) =>
            v == null ? undefined : typeof v === "number" ? String(v) : v,
          z.string().optional(),
        )
        .describe(
          "Where the load acts, for lateral-torsional buckling: 'shear_centre' (default), 'top_flange' (a floor beam or purlin loaded from above: lower M_cr) or 'bottom_flange', or metres above the shear centre.",
        ),
      c2: looseNumber().describe(
        "C2 of the M_cr formula for load_height. Not needed on a simply supported span under a uniform and/or mid-span point load; give it for any other beam.",
      ),
    },
    async (rawArgs: Record<string, unknown>) => {
      const resolved = resolveBeamParams(rawArgs, CHECK_BEAM_ALIASES);
      if (!resolved.ok) return mkError(resolved.error);
      const args = resolved.params;
      const span = Number(args.span_m);
      if (args.span_m == null || !(span > 0)) {
        return mkError(
          requiredParamError(
            "span_m",
            small ? [] : MCP_SPAN_ALIASES,
            "beam span in metres, > 0",
          ),
        );
      }
      if (typeof args.section !== "string" || !args.section) {
        return mkError(
          requiredParamError(
            "section",
            [],
            "a named library section, e.g. IPE300",
          ),
        );
      }
      const psi =
        typeof args.material === "string" ? fcPsiOf(args.material) : null;
      const matRes = resolveMaterialValue(psi != null ? null : args.material, [
        "steel_S235",
        "steel_S275",
        "steel_S355",
        "steel_S460",
        "steel_A992",
        "steel_A572_50",
        "steel_A36",
        "steel_A500C_rect",
        "steel_A500C_round",
        "steel_A53B",
        "timber_C16",
        "timber_C24",
        "glulam_GL24h",
        "glulam_GL28h",
        "concrete_C20",
        "concrete_C25",
        "concrete_C30",
        "concrete_C35",
        "concrete_C40",
        "concrete_C45",
        "concrete_C50",
        "concrete_4000psi",
      ]);
      if (!matRes.ok) return mkError(matRes.error, matRes.misses);
      const material = matRes.value as MaterialPreset | undefined;
      const concreteMaterial =
        psi != null
          ? psiConcreteChoice(psi)
          : material && isConcretePreset(material)
            ? material
            : null;
      const supRes = resolveEnumValue(
        args.support,
        ["simply_supported", "cantilever", "fixed"],
        "support",
      );
      if (!supRes.ok) return mkError(supRes.error, supRes.misses);
      const support = (supRes.value ?? "simply_supported") as
        | "simply_supported"
        | "cantilever"
        | "fixed";
      const restrained = coerceBool(args.restrained) ?? false;
      const concrete = concreteMaterial != null;
      const rebarGiven = (
        ["bottom_bars", "top_bars", "links", "cover"] as const
      ).filter((k) => args[k] != null && args[k] !== "");
      if (!concrete && rebarGiven.length > 0) {
        return mkError(
          `${rebarGiven.join(", ")}: reinforcement is read for a concrete beam only. Give material as a concrete, "C30/37" or "4000 psi", or leave ${rebarGiven.length > 1 ? "them" : "it"} out.`,
        );
      }
      if (concrete) {
        const steelOnly = (
          ["load_height", "c1", "c2", "service_class", "load_duration"] as const
        ).filter((k) => args[k] != null && args[k] !== "");
        if (steelOnly.length > 0) {
          return mkError(
            `${steelOnly.join(", ")}: not read by the concrete check (load_height, c1 and c2 are steel's lateral-torsional buckling, service_class and load_duration are timber's). Leave ${steelOnly.length > 1 ? "them" : "it"} out.`,
          );
        }
        const code = concreteCheckCode(args.code, psi != null);
        if (!code.ok)
          return mkError(code.error, [miss("unsupported", args.code)]);
        return checkConcreteBeam(
          args,
          span,
          concreteMaterial,
          support,
          code.aci,
        );
      }
      if (material && isTimberPreset(material)) {
        if (
          (args.load_height != null && args.load_height !== "") ||
          args.c2 != null
        ) {
          return mkError(
            "load_height and c2 are read for steel beams only: a timber check takes the load at mid-depth. Leave them out, and say so with the answer.",
          );
        }
        return checkTimberBeam(args, span, material, support, restrained);
      }
      if (Number(args.dead_load)) {
        return mkError(
          "dead_load is read for a timber or concrete beam only. A steel beam takes one load: add it to udl, in kN/m.",
        );
      }
      const steelCode = steelCheckCode(args.code, args.design_method, material);
      if (!steelCode.ok) {
        return mkError(steelCode.error, [
          miss("unsupported", args[steelCode.field]),
        ]);
      }
      const { aisc, method: methodText } = steelCode;
      if (
        aisc &&
        ((args.load_height != null && args.load_height !== "") ||
          args.c2 != null)
      ) {
        return mkError(
          "load_height and c2 are EN 1993-1-1's M_cr inputs; the AISC 360 check takes C_b (pass it as c1) and the load at the shear centre. Leave them out.",
        );
      }
      let model: Record<string, unknown>;
      try {
        model = buildCheckBeam(
          {
            span_m: span,
            section: args.section,
            support,
            material,
            udl: args.udl != null ? Number(args.udl) : undefined,
            point_load:
              args.point_load != null ? Number(args.point_load) : undefined,
            point_position:
              args.point_position != null
                ? Number(args.point_position)
                : undefined,
            ulsFactor:
              args.uls_factor != null ? Number(args.uls_factor) : undefined,
            restrained,
            c1: args.c1 != null ? Number(args.c1) : undefined,
            load_height:
              typeof args.load_height === "string" ||
              typeof args.load_height === "number"
                ? args.load_height
                : undefined,
            c2: args.c2 != null ? Number(args.c2) : undefined,
          },
          getLibrarySection,
        );
        if (aisc) {
          model = asAiscCheckBeam(model, {
            method: methodText as "LRFD" | "ASD",
            ulsFactor:
              args.uls_factor != null ? Number(args.uls_factor) : undefined,
            restrained,
            cb: args.c1 != null ? Number(args.c1) : undefined,
          });
        }
      } catch (err) {
        return mkThrown(err);
      }
      const modelJson = JSON.stringify(model);
      const outcome = await deps.solve(modelJson, {});
      if (outcome.kind === "unavailable") {
        // The builder's output is trusted; validating it would only cost time.
        return solveInBrowser(
          modelJson,
          `check_beam ${args.section} ${span} m${aisc ? ` (AISC 360-22 ${methodText})` : ""}`,
          {
            checks: true,
            resizeGrade: (material ?? "steel_S235").replace(/^steel_/, ""),
          },
        );
      }
      if (outcome.kind !== "ok") return outcomeToError(outcome);
      if (aisc) {
        return mkJson(
          behindVerdict(
            outcome.result,
            summarizeAiscResult(outcome.result, {
              section: args.section,
              span_m: span,
              method: methodText as "LRFD" | "ASD",
            }),
          ),
        );
      }
      return mkJson(
        behindVerdict(outcome.result, {
          code: "EN 1993-1-1",
          ...summarizeEc3Result(outcome.result, {
            section: args.section,
            span_m: span,
            restrained,
          }),
        }),
      );
    },
  );

  // ── Tool: create_beam ──────────────────────────────────────────────────
  defineTool(
    "create_beam",
    "Generate a solver-ready FERS model JSON for one beam. Use a named library section (IPE300, HEA200, 'RHS 100x50x5', 'UB 457x191x67', 'W10X22', …) or a solid rectangle. Returns a model_ref handle (with the node, member and load-case ids) to pass to solve_model and the authoring tools. Accepts common parameter aliases (span/length for span_m, load/udl/uniform_load for load_kn; point_load implies load_type 'point'). Units: metres, kN, kN/m. The model carries two load combinations: 1 'SLS characteristic (auto)' at factor 1.0 and 2 'ULS (auto)' at 1.5, so ULS unity checks evaluate factored loads. Shear deformation is included, so a deflection comes out a little above 5wL⁴/384EI (include_shear_deformation: false turns it off). Free.",
    {
      span_m: looseNumber().describe("Beam span in metres. Required."),
      span: looseNumber().describe("Alias for span_m (beam span in metres)"),
      length: looseNumber().describe("Alias for span_m (beam span in metres)"),
      support: z
        .string()
        .optional()
        .describe("'simply_supported' (default) or 'cantilever'"),
      section: z
        .string()
        .optional()
        .describe(
          "Library section name, e.g. 'IPE300', 'HEA200', 'RHS 100x50x5', 'UB 457x191x67', 'W10X22'. Overrides height_mm/width_mm.",
        ),
      height_mm: looseNumber().describe(
        "Rectangular section depth h in mm (default 200; ignored if `section` is set)",
      ),
      width_mm: looseNumber().describe("Section width b in mm (default 100)"),
      material: materialField("steel_S235"),
      load_type: z.string().optional().describe("'udl' (default) or 'point'"),
      load_kn: looseNumber().describe(
        "UDL in kN/m or point load in kN, downward (default 10)",
      ),
      load: looseNumber().describe(
        "Alias for load_kn (kN/m as a UDL, kN as a point load)",
      ),
      udl: looseNumber().describe("Alias for load_kn as a UDL in kN/m"),
      uniform_load: looseNumber().describe(
        "Alias for load_kn as a UDL in kN/m",
      ),
      point_load: looseNumber().describe(
        "Point load in kN, downward (implies load_type 'point')",
      ),
      load_position_frac: looseNumber().describe(
        "Point-load position along the span, 0..1 (default 0.5; 1.0 for cantilever)",
      ),
      load_position: looseNumber().describe(
        "Alias for load_position_frac (0..1 along the span)",
      ),
      point_position: looseNumber().describe(
        "Alias for load_position_frac (0..1 along the span)",
      ),
      include_shear_deformation: looseBoolean().describe(
        "Default true. false: bending only.",
      ),
      return_model: returnModelField(),
    },
    async (rawArgs: Record<string, unknown>) => {
      const resolved = normalizeCreateBeamParams(rawArgs);
      if (!resolved.ok) return mkError(resolved.error);
      const args = resolved.params;
      const span = Number(args.span_m);
      if (args.span_m == null || !(span > 0)) {
        return mkError(
          requiredParamError(
            "span_m",
            MCP_SPAN_ALIASES,
            "beam span in metres, > 0",
          ),
        );
      }
      const matRes = resolveMaterialArg(args.material, "steel_S235");
      if (!matRes.ok) return mkError(matRes.error, matRes.misses);
      const material = matRes.value;
      const supRes = resolveEnumValue(
        args.support,
        ["simply_supported", "cantilever"],
        "support",
      );
      if (!supRes.ok) return mkError(supRes.error, supRes.misses);
      const ltRes = resolveEnumValue(
        args.load_type,
        ["udl", "point"],
        "load_type",
      );
      if (!ltRes.ok) return mkError(ltRes.error, ltRes.misses);
      try {
        const model = buildBeam(
          {
            span_m: span,
            support:
              supRes.value === "cantilever" ? "cantilever" : "simply_supported",
            sectionName:
              typeof args.section === "string" ? args.section : undefined,
            height_mm:
              args.height_mm != null ? Number(args.height_mm) : undefined,
            width_mm: args.width_mm != null ? Number(args.width_mm) : undefined,
            material,
            loadType: ltRes.value === "point" ? "point" : "udl",
            loadKn: args.load_kn != null ? Number(args.load_kn) : undefined,
            positionFrac:
              args.load_position_frac != null
                ? Number(args.load_position_frac)
                : undefined,
            includeShearDeformation: coerceBool(
              rawArgs.include_shear_deformation,
            ),
          },
          getLibrarySection,
        );
        return coerceBool(rawArgs.return_model)
          ? mkJson(model)
          : await answerBuilt("create_beam", model, describeModel(model));
      } catch (err) {
        return mkThrown(err);
      }
    },
  );

  // ── Tool: create_frame ─────────────────────────────────────────────────
  defineTool(
    "create_frame",
    "Generate a solver-ready FERS model JSON for a 2-D rectangular portal frame (columns + beams). Returns a model_ref handle (with the node, member and load-case ids) to pass to solve_model and the authoring tools. Units: metres, kN, kN/m. Columns are turned 90° so their depth (column_height_mm) resists sway in the frame plane. Load combinations as create_beam: 1 'SLS characteristic (auto)' at 1.0, 2 'ULS (auto)' at 1.5. Free.",
    {
      bays: z.coerce.number().optional().describe("Number of bays (default 1)"),
      storeys: z.coerce
        .number()
        .optional()
        .describe("Number of storeys (default 1)"),
      bay_width_m: z.coerce
        .number()
        .optional()
        .describe("Bay width in metres (default 5)"),
      storey_height_m: z.coerce
        .number()
        .optional()
        .describe("Storey height in metres (default 3)"),
      column_height_mm: z.coerce
        .number()
        .optional()
        .describe("Column section depth in mm (default 200)"),
      column_width_mm: z.coerce
        .number()
        .optional()
        .describe("Column section width in mm (default 200)"),
      beam_height_mm: z.coerce
        .number()
        .optional()
        .describe("Beam section depth in mm (default 240)"),
      beam_width_mm: z.coerce
        .number()
        .optional()
        .describe("Beam section width in mm (default 120)"),
      material: materialField(
        "steel_S355",
        ' {"columns":…,"beams":…} gives each its own.',
      ),
      base: z
        .string()
        .optional()
        .describe("'fixed' (default) or 'pinned' column bases"),
      roof_udl_kn_per_m: z.coerce
        .number()
        .optional()
        .describe("Gravity UDL on the top-storey beams, kN/m (default 10)"),
      lateral_kn: z.coerce
        .number()
        .optional()
        .describe(
          "Horizontal point load at the top-left corner, kN (default 0)",
        ),
      return_model: returnModelField(),
    },
    async (args: Record<string, unknown>) => {
      // An unrecognized value is refused, never swapped for the default: S355
      // for "S235", or fixed bases for "pin", is a stronger frame than asked for.
      const given = (v: unknown) => (typeof v === "string" ? v.trim() : v);
      const matRes = resolveFrameMaterialArg(
        given(args.material),
        "steel_S355",
      );
      if (!matRes.ok) return mkError(matRes.error, matRes.misses);
      const baseRes = resolveEnumValue(
        given(args.base),
        ["fixed", "pinned"],
        "base",
      );
      if (!baseRes.ok) return mkError(baseRes.error, baseRes.misses);
      const num = (v: unknown) => (v != null ? Number(v) : undefined);
      const model = buildFrame({
        bays: num(args.bays),
        storeys: num(args.storeys),
        bayWidthM: num(args.bay_width_m),
        storeyHeightM: num(args.storey_height_m),
        columnHeightMm: num(args.column_height_mm),
        columnWidthMm: num(args.column_width_mm),
        beamHeightMm: num(args.beam_height_mm),
        beamWidthMm: num(args.beam_width_mm),
        columnMaterial: matRes.columns,
        beamMaterial: matRes.beams,
        base: baseRes.value === "pinned" ? "pinned" : "fixed",
        roofUdlKnPerM: num(args.roof_udl_kn_per_m),
        lateralKn: num(args.lateral_kn),
      });
      return coerceBool(args.return_model)
        ? mkJson(model)
        : answerBuilt("create_frame", model, describeModel(model));
    },
  );

  // ── Model-authoring mutation tools ─────────────────────────────────────
  // All free (no solve). Each takes the model and returns the mutated model, so
  // they chain: create_frame -> set_analysis -> add_load_case -> solve_model.

  /**
   * Run a mutation over whatever the caller passed — inline `model` JSON or a
   * `model_ref` handle — and answer in the same currency. A chain started with a
   * handle stays on handles instead of silently reverting to shipping the whole
   * document back through the agent's context every step.
   */
  const runMutation = async (
    args: Record<string, unknown>,
    mutate: (modelJson: string) => MutationResult,
  ) => {
    const input = handleInBuilderAnswer(args);
    const run = async () => {
      const resolved = await deps.drafts.resolveModelArg(userId, input);
      if (!resolved.ok) return mkError(resolved.error);
      const res = mutate(resolved.json);
      if (!res.ok) return mkError(res.error, res.misses);
      const refused =
        refusedOnSolids(resolved.json, res.model) ?? tooLargeMade(res.model);
      if (refused) return mkError(refused);
      const payload = await deps.drafts.returnLikeInput(
        userId,
        resolved.ref,
        res.model,
      );
      return mkJson({ ...(res.info ?? {}), ...payload });
    };
    // Each call reads the draft, changes it and writes it back: agents send
    // independent calls on one handle in parallel, and run together every
    // write but the last was lost while all of them answered success.
    const key = draftKey(input);
    return key ? oneAtATime(key, run) : run();
  };

  /**
   * The plate tools given no model start a plates-only one from `material`.
   * Until 2026-12-21 a slab had to begin from create_beam, whose beam and load
   * stayed in the model and in its reaction sum.
   */
  const plateMutation = async (
    tool: string,
    args: Record<string, unknown>,
    mutate: (modelJson: string) => MutationResult,
  ) => {
    const input = handleInBuilderAnswer(args);
    const hasModel = input.model != null || input.model_ref != null;
    const hasMaterial = args.material != null && args.material !== "";
    if (hasModel) {
      if (hasMaterial) {
        return mkError(
          "material starts a new plates-only model, so it goes with no model or model_ref. On an existing model, name one of its materials with material_id.",
        );
      }
      return runMutation(input, mutate);
    }
    if (!hasMaterial) {
      return mkError(
        `Pass model_ref (or model) to add the plate to a model, or material (e.g. "concrete_C30", or {"preset":"concrete_C30","e_mod_GPa":30,"poisson_ratio":0.2}) to start a plates-only model.`,
      );
    }
    const matRes = resolveMaterialArg(args.material, "concrete_C30");
    if (!matRes.ok) return mkError(matRes.error, matRes.misses);
    const start = buildPlateOnlyModel(matRes.value ?? "concrete_C30");
    const { ref } = await deps.drafts.stash(
      userId,
      JSON.stringify(start),
      `(${tool})`,
    );
    const { material: _material, ...rest } = input;
    return runMutation({ ...rest, model_ref: ref }, (json) => {
      const res = mutate(json);
      if (!res.ok) return res;
      return {
        ...res,
        info: {
          ...(res.info ?? {}),
          new_model: {
            materials: materialRows(start.model.materials),
            load_case: { id: 1, name: "Load" },
            load_combinations: start.analysis.load_combinations.map((c) => ({
              id: c.id,
              name: c.name,
            })),
          },
        },
      };
    });
  };

  defineTool(
    "stash_model",
    "Park a model and get back a short handle (model_ref). Every authoring tool, and solve_model, accepts `model_ref` instead of `model`, which on a real model saves thousands of tokens per step. Tools called with a handle return the same handle. Handles are private to you and expire after 24 hours; they are NOT saved models and never appear in list_models (use save_model for that). Free.",
    {
      model: jsonString().describe("Stringified FERS model JSON to park"),
      name: z
        .string()
        .optional()
        .describe(
          "Optional label, purely to help you keep several drafts apart.",
        ),
    },
    async (args: { model: string; name?: string }) => {
      if (tooLarge(args.model)) {
        return mkError(
          `Model JSON too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
        );
      }
      try {
        JSON.parse(args.model);
      } catch (e) {
        return mkError(
          `model is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
        );
      }
      const { ref, expiresAt } = await deps.drafts.stash(
        userId,
        args.model,
        args.name,
      );
      return mkJson({
        model_ref: ref,
        expires_at: expiresAt.toISOString(),
        note: "Pass this as model_ref to any authoring tool or to solve_model instead of the full model.",
      });
    },
  );

  defineTool(
    "set_analysis",
    'Configure HOW a model is solved, and switch on the analyses beyond plain statics. Writes analysis.options (first- vs second-order, P-Delta, self-weight, gravity, shear deformation, tolerances) and the optional blocks: analysis.modal (natural frequencies), analysis.buckling (linear eigenvalue alpha_cr), analysis.seismic (EN 1998-1 response spectrum / lateral force) and analysis.time_history (linear response in time to accelerograms). Pass only what you change: each object is merged into the existing block; the rest of the model stays. KEY FACTS: models from create_beam, create_frame and build_model are LINEAR, so set order:"NONLINEAR" for second-order/P-Delta. Those models include shear deformation; options {"include_shear_deformation": false} gives the bending-only answer a textbook formula assumes. Buckling gives buckling.modes[].alpha_cr (critical_load_factor in the full document). Seismic directions and the x, y, z of a ground motion are GLOBAL AXES and these models are Y-up, so the horizontal ones are usually X and Z. Unknown field names are REJECTED: the solver would ignore them. Call get_schema("BucklingAnalysisSettings") etc. for the exact fields.',
    {
      model: jsonString()
        .optional()
        .describe("Stringified FERS model JSON to update"),
      model_ref: modelRefField(),
      options: jsonString()
        .optional()
        .describe(
          'AnalysisOptions fields to merge, as a JSON object. e.g. {"order":"NONLINEAR","nonlinear_method":"P_DELTA","enable_self_weight":true,"self_weight_load_case_id":1}. Self-weight reaches a combination only through its load case: point self_weight_load_case_id at the permanent-load case (G) your combinations factor. See get_schema("AnalysisOptions").',
        ),
      modal: jsonString()
        .optional()
        .describe(
          'ModalAnalysisSettings, e.g. {"num_modes":6,"mass_formulation":"CONSISTENT"}. Pass "null" to remove the block.',
        ),
      buckling: jsonString()
        .optional()
        .describe(
          'BucklingAnalysisSettings, e.g. {"num_modes":3,"all_combinations":true,"member_effective_lengths":true,"elements_per_member":4}, or one "reference":{"LoadCombination":id} instead. elements_per_member (1-16) meshes each member for this solve only; on one element alpha_cr reads up to 21 % high. Pass "null" to remove.',
        ),
      seismic: jsonString()
        .optional()
        .describe(
          'SeismicAnalysisSettings, e.g. {"method":"MODAL_RESPONSE_SPECTRUM","num_modes":30,"directions":["X","Z"],"spectrum_x":{"EurocodeParametric":{"ag":2.45,"ground_type":"C","spectrum_type":"TYPE1","q":3.0,"beta":0.2}},"mass_sources":[{"load_case_id":1,"psi":1.0}]}. Pass "null" to remove.',
        ),
      time_history: jsonString()
        .optional()
        .describe(
          'TimeHistoryAnalysisSettings, e.g. {"ground_motions":[{"x":{"Artificial":{"spectrum":{...}}}}],"static_load":{"LoadCase":1}}, spectrum as in seismic, or a record in m/s²: "x":{"Record":{"time_step":0.01,"accelerations":[...]}}. EN 1998-1 asks for three or more. Pass "null" to remove.',
        ),
      clear: jsonString()
        .optional()
        .describe(
          'Optional JSON array of blocks to delete first, e.g. ["modal","buckling"].',
        ),
      solid_mesh: jsonOrNumber()
        .optional()
        .describe(
          'Element size of a solid part: {"solid_body_id":1,"size":5,"face_sizes":[{"faces":[7],"size":2}],"unit":"mm"}. size null: FERS chooses.',
        ),
    },
    async ({ solid_mesh, ...args }: Record<string, unknown>) =>
      runMutation(args, (model) => {
        const set = setAnalysis({
          ...args,
          model,
        } as unknown as SetAnalysisArgs);
        if (!set.ok || !isGiven(solid_mesh)) return set;
        const sized = setSolidMesh(set.model, solid_mesh);
        return sized.ok
          ? { ...sized, info: { ...set.info, ...sized.info } }
          : sized;
      }),
  );

  defineTool(
    "add_load_case",
    "Add an empty load case — a named bucket of UNFACTORED loads of one origin (dead, snow, wind, imposed, temperature). Put loads in it with add_load, then combine cases with partial factors using add_load_combination. A load case on its own never reaches a code check: checks envelope over COMBINATIONS only. Returns the model plus the new load_case_id. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      name: z
        .string()
        .describe(
          'Name, e.g. "G - Permanent", "S - Snow", "W - Wind (+X)". results.loadcases is keyed by this, so it must be unique.',
        ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) => addLoadCase(model, args.name)),
  );

  defineTool(
    "add_load",
    'Add ONE load to a load case. `kind`: "nodal_force", "nodal_moment" (`direction` is the moment AXIS, right-hand rule), "distributed" (line load along a member: uniform, TRAPEZOIDAL/TRIANGULAR via end_magnitude, PARTIAL via start_frac/end_frac), "member_point_force" / "member_point_moment" (at a fraction along a member, in global or local axes), "surface" (pressure over a convex planar polygon, onto the coplanar members inside it), "plate_pressure" (on a meshed plate surface), "temperature" (`magnitude` = warmer by, below zero cooler, in °C unless the model\'s temperatureUnit is fahrenheit; on the whole model unless member, member_set_id, surface_id or solid_body_id is given; no direction). On `faces` of a solid part: "face_pressure" (square into them), "face_force" and "face_moment" (all of it, spread over them), "face_pin" (a pin or bolt pressing in a hole). SIGN: direction_x/y/z is a GLOBAL vector — gravity is direction_y = -1. The direction is normalised: the whole load is in `magnitude`. Distributed intensity is per unit of MEMBER length, not of horizontal projection. A Cable takes no load along its span: load its end nodes. Units are the model\'s own (default N, m), plate_pressure too: force per area. Free.',
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      load_case_id: looseNumber().describe(
        "id of the load case to append to (from add_load_case). face_*: optional.",
      ),
      kind: z
        .string()
        .describe(
          "nodal_force | nodal_moment | distributed | member_point_force | member_point_moment | surface | plate_pressure | temperature | face_pressure | face_force | face_moment | face_pin",
        ),
      magnitude: looseNumber().describe(
        "Load size, positive: the sense is in direction_x/y/z. Only a temperature takes a sign. Force, force*length, force per length or per area, by kind.",
      ),
      direction_x: looseNumber().describe(
        "X component of the direction (or moment axis). Default 0.",
      ),
      direction_y: looseNumber().describe(
        "Y component. Gravity is -1 in these Y-up models. Default 0.",
      ),
      direction_z: looseNumber().describe(
        "Z component. Default 0. Not all three 0.",
      ),
      delta_t_y: looseNumber().describe(
        "temperature only: how much warmer the local +y face is than the -y face.",
      ),
      delta_t_z: looseNumber().describe(
        "The same along local z, or over a plate's thickness.",
      ),
      member_set_id: looseNumber().describe(
        "distributed, temperature: on every member of this set, as a beam in pieces.",
      ),
      node: looseNumber().describe(
        "Node id. Required for nodal_force and nodal_moment.",
      ),
      member: looseNumber().describe(
        "Member id. Required for member_point_*, and for distributed without member_set_id.",
      ),
      position: looseNumber().describe(
        "Fraction along the member, 0 = start node, 1 = end node. Required for member_point_*. Clamped to [0,1].",
      ),
      start_frac: looseNumber().describe(
        "distributed only. Where it starts, 0..1 (default 0).",
      ),
      end_frac: looseNumber().describe(
        "distributed only. Where it ends, 0..1 (default 1).",
      ),
      end_magnitude: looseNumber().describe(
        "distributed only. Intensity at end_frac. Omit for uniform; set it different from magnitude for a TRAPEZOID; magnitude 0 + end_magnitude w gives a TRIANGLE.",
      ),
      axes: z
        .string()
        .optional()
        .describe(
          'member_point_* only: "global" (default) or "local" (member frame, local x along the member).',
        ),
      polygon: jsonString()
        .optional()
        .describe(
          "surface only. >= 3 vertices, planar and CONVEX, e.g. [[0,0,0],[6,0,0],[6,0,4],[0,0,4]]. Loads the members in that plane.",
        ),
      distribution_dx: looseNumber().describe(
        "surface only: direction of the members that take it, X. Default: those closest together.",
      ),
      distribution_dy: looseNumber().describe("Its Y."),
      distribution_dz: looseNumber().describe("Its Z."),
      continuous: looseBoolean().describe(
        "surface only. true: a plate in one piece on the members (on 3: 0.375, 1.25, 0.375 bay). Else half a bay a side.",
      ),
      surface_id: looseNumber().describe(
        "plate_pressure, temperature: id of a model.plate_surfaces[] entry.",
      ),
      plate_element_id: looseNumber().describe(
        "One generated element. Its id changes with the mesh: prefer surface_id.",
      ),
      projected: looseBoolean().describe(
        "plate_pressure only. false (default) = pressure on the true area; true = on the projected area (snow-style).",
      ),
      faces: jsonOrNumber()
        .optional()
        .describe(
          "face_* only: JSON array of face numbers of a solid part, e.g. [5,6]. They share the one load.",
        ),
      at: jsonOrNumber()
        .optional()
        .describe(
          "face_force only: the point [x,y,z] it acts at, in the model's length unit. Default: the middle of the faces.",
        ),
      delta_t_formula: z
        .string()
        .optional()
        .describe(
          'temperature of a solid only: warmer still by place, e.g. "200*Y" (X, Y, Z in the model\'s length unit).',
        ),
      solid_body_id: looseNumber().describe(
        "face_*, temperature: which solid part.",
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        isOnFaces(args)
          ? addSolidLoad({ ...args, model } as unknown as AddSolidLoadArgs)
          : addLoad({ ...args, model } as unknown as AddLoadArgs),
      ),
  );

  defineTool(
    "add_load_combination",
    "Add ONE factored load combination — a weighted sum of load cases at a given limit state. This is what the solver designs against: unity checks envelope over COMBINATIONS, never over raw load cases, so a load case no combination references is invisible to every check. ALWAYS set limit_state: it is the only field of a combination the solver reads, and leaving it null makes every SLS deflection check return an empty result that reads as a pass. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      name: z
        .string()
        .describe(
          'e.g. "ULS 6.10 - leading Snow". results.loadcombinations is keyed by this.',
        ),
      factors: jsonString().describe(
        'Load case ids to partial factors: {"1": 1.35, "2": 1.5} or [{"load_case_id":1,"factor":1.35}]. Negative factors are legal (uplift / favourable).',
      ),
      limit_state: z
        .string()
        .optional()
        .describe("ULS | SLS | FLS | ALS (case-sensitive)."),
      situation: z
        .string()
        .optional()
        .describe("Report metadata only; the solver never reads it."),
      check: z
        .string()
        .optional()
        .describe('Report metadata only. Defaults to "ALL".'),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        addLoadCombination({ ...args, model } as unknown as AddCombinationArgs),
      ),
  );

  defineTool(
    "generate_load_combinations_ec0",
    "The whole combination set; each load case's action from `actions`, as saved, or by its name. EN 1990 (default): G, S, W, T, Q or by imposed category QA to QH; ULS 6.10 (Dutch annex: 6.10a, 6.10b) and SLS characteristic, each variable action leading, the others at psi_0 or left out, one case of wind, snow or temperature at a time. code 'ASCE 7-22': D, L, Lr, S, R, W, E (T: in none); §2.3 LRFD, §2.4 ASD (design_basis AllowableStress: an AISC check in ASD only); snow 1.0S leading. All carry a limit_state. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      code: z
        .string()
        .optional()
        .describe(
          "'EN 1990' (default, recommended values), 'NEN-EN 1990 CC2' (Dutch, CC1 to CC3) or 'ASCE 7-22'.",
        ),
      actions: jsonString()
        .optional()
        .describe('Action per load case id: {"1":"G","2":"S"}.'),
      include_uls: looseBoolean().describe("ULS / ASCE 7 LRFD (default true)."),
      include_sls: looseBoolean().describe("EN 1990 SLS (default true)."),
      include_favorable: looseBoolean().describe(
        "EN 1990 uplift sets: G favourable (default true).",
      ),
      include_asd: looseBoolean().describe("ASCE 7 ASD (default true)."),
      live_half: looseBoolean().describe(
        "ASCE 7 §2.3.1 exc. 1: 0.5L beside a leading Lr, W or E.",
      ),
      sds: looseNumber().describe(
        "ASCE 7: S_DS, E_v = 0.2·S_DS·D (default 0).",
      ),
      rho: looseNumber().describe("ASCE 7: ρ on E (default 1)."),
      replace_existing: looseBoolean().describe(
        "Replace the combinations instead of adding to them. Default: only automatic ones.",
      ),
    },
    async (args: Record<string, unknown>) => {
      const { code, cc } = codeAndClass(args.code ?? "EN 1990");
      const isDutch = /^NENEN1990(NB(\d{4})?)?$/.test(code);
      const misfit =
        !isDutch && !/^(EN1990|EC0|ASCE7(22)?)$/.test(code)
          ? "Give 'EN 1990', 'NEN-EN 1990 CC2' (or CC1, CC3) or 'ASCE 7-22'."
          : classMisfit(isDutch, cc);
      if (misfit) {
        return mkError(`code "${String(args.code)}": ${misfit}`, [
          miss("unsupported", args.code),
        ]);
      }
      return runMutation(args, (model) =>
        code.startsWith("ASCE")
          ? generateLoadCombinationsAsce7({
              model,
              actions: args.actions,
              strength: args.include_uls,
              allowable: args.include_asd,
              live_half: args.live_half,
              sds: args.sds,
              rho: args.rho,
              replace_existing: args.replace_existing,
            } as GenerateAsce7Args)
          : generateLoadCombinationsEc0({
              ...args,
              model,
              annex: isDutch ? `NL-CC${cc ?? 2}` : "recommended",
            } as unknown as GenerateEc0Args),
      );
    },
  );

  defineTool(
    "add_wind_snow_loads",
    "Wind and snow on a rectangular hall with a flat or gable roof, EN 1991-1-4 and EN 1991-1-3, recommended values or Dutch annex. It finds the hall in the model and puts on its columns and rafters or purlins a load case per wind direction, set of roof values and inside pressure, snow in full and half on either slope, with the EN 1990 combinations. The answer shows q_p, the zones and what is not included. ASK the user for the site, never guess it. Again: give only what changes; its own cases are replaced. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      code: z
        .string()
        .optional()
        .describe(
          "'EN 1991' (recommended values) or 'NEN-EN 1991 CC2' (Dutch, CC1 to CC3; default with wind_area).",
        ),
      wind_area: z
        .string()
        .optional()
        .describe("Netherlands: 'I', 'II' or 'III'."),
      terrain: z
        .string()
        .optional()
        .describe(
          "Netherlands: 'coast', 'open' or 'built-up'. EN 1991: '0', 'I', 'II', 'III' or 'IV'.",
        ),
      wind_speed_m_per_s: looseNumber().describe("EN 1991: v_b of the site."),
      peak_pressure_kn_per_m2: looseNumber().describe(
        "q_p at the ridge, instead of area or speed with terrain.",
      ),
      ground_snow_kn_per_m2: looseNumber().describe(
        "s_k. Netherlands: default 0.7. 0: no snow.",
      ),
      hall: jsonString()
        .optional()
        .describe(
          'What the model does not show. One plane frame: {"length_m":60,"spacing_m":5,"position_m":5}. Flat roof: "span":"X", the way its main beams run. "roof_on":"rafters" or "purlins".',
        ),
      replace_existing: looseBoolean().describe(
        "Also take out other wind and snow cases (default false).",
      ),
    },
    async (args: Record<string, unknown>) => {
      const { model, ...rest } = handleInBuilderAnswer(args);
      const given = await deps.drafts.resolveModelArg(userId, {
        ...rest,
        model,
      });
      if (!given.ok) return mkError(given.error);
      // Some twenty load cases on every frame: a model sent whole comes back
      // as a handle.
      const model_ref =
        given.ref ??
        (await deps.drafts.stash(userId, given.json, "(add_wind_snow_loads)"))
          .ref;
      return runMutation({ ...rest, model_ref }, (json) =>
        addWindSnowLoads({ ...rest, model: json }),
      );
    },
  );

  defineTool(
    "add_imperfection_case",
    "Add a geometric imperfection — a global sway (out-of-plumb lean, EN 1993-1-1 §5.3.2) and/or a member bow — to every ULS combination, or those you name. The solver perturbs the geometry before solving them, so it feeds both first-order and P-Delta results. Give the sway as a ratio denominator (200 means a 1/200 lean); it is stored in radians. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      load_combination_ids: jsonString()
        .optional()
        .describe(
          "JSON array of combination ids, to leave some out. Default: every ULS combination.",
        ),
      sway_ratio_denominator: looseNumber().describe(
        "Sway as 1/N: pass 200 for a 1/200 lean. Converted to radians for you.",
      ),
      sway_magnitude_rad: looseNumber().describe(
        "Sway angle directly in radians, if you would rather not use a ratio (0.005 = 1/200).",
      ),
      sway_axis_x: looseNumber().describe("Sway rotation axis X (default 0)."),
      sway_axis_y: looseNumber().describe("Sway rotation axis Y (default 0)."),
      sway_axis_z: looseNumber().describe(
        "Sway rotation axis Z (default 1). The lean direction is axis x height_direction.",
      ),
      height_direction_x: looseNumber().describe(
        "Direction height is measured along, X (default 0).",
      ),
      height_direction_y: looseNumber().describe(
        "Y (default 1 — these models are Y-up).",
      ),
      height_direction_z: looseNumber().describe("Z (default 0)."),
      translation_memberset_ids: jsonString()
        .optional()
        .describe(
          "JSON array of member-set ids to give a bow imperfection, e.g. [1].",
        ),
      translation_magnitude: looseNumber().describe(
        "Bow amplitude in model length units. Required when translation_memberset_ids is given.",
      ),
      translation_axis_x: looseNumber().describe(
        "Bow direction X (default 1).",
      ),
      translation_axis_y: looseNumber().describe(
        "Bow direction Y (default 0).",
      ),
      translation_axis_z: looseNumber().describe(
        "Bow direction Z (default 0).",
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        addImperfectionCase({
          ...args,
          model,
        } as unknown as AddImperfectionArgs),
      ),
  );

  // ── Geometry authoring ─────────────────────────────────────────────────
  defineTool(
    "build_model",
    BUILD_MODEL_TOOL_DOC,
    {
      nodes: jsonString().describe(
        "JSON array of [X, Y, Z] node coordinates in metres, Y up (Z-up data: enter [x, z, -y]). The 1-based array position IS the node id: the first triple is node 1, so results come back under the numbers you wrote. Minimum 2 nodes.",
      ),
      members: jsonString().describe(
        'JSON array of member rows: [start, end] / [start, end, "IPE300"] / [start, end, "IPE300", {options}]. Node numbers are 1-based; member ids are 1..N in this order. Options: rotation_angle (DEGREES — use 90 on the columns of an XY-plane frame or they resist sway with their WEAK axis), type (Truss/Tension/Compression/Cable/Rigid), hinge (start|end|both), classification.',
      ),
      supports: jsonString()
        .optional()
        .describe(
          'JSON object mapping a 1-based node number to "fixed" / "pinned" / "slides_x|y|z" (free along that axis) / "holds_x|y|z" (only that translation held) / "free", or to a DOF object {"X":"fixed","Y":"fixed","RZ":1.0e7} where a NUMBER is a spring in N/m or N·m/rad. "roller_*" means slides_* here but holds_* in set_support. Required.',
        ),
      plane: z
        .string()
        .optional()
        .describe(
          '"3D" (default) or "XY". "XY" (every node at Z=0) pins Z/RX/RY at every joint: see PLANE.',
        ),
      sections: jsonString()
        .optional()
        .describe(
          "JSON array of section definitions (same shape as create_section), referenced by name from the member rows. A section's own material overrides the model's.",
        ),
      material: materialField("steel_S355"),
      default_section: z
        .string()
        .optional()
        .describe("Section for members that name none. Default IPE300."),
      loads: jsonString()
        .optional()
        .describe(
          'JSON array of load cases in kN / kN·m: [{"name":"G","udl":[[member, w]],"nodal_loads":[[node,Fx,Fy,Fz]],"nodal_moments":[[node,Mx,My,Mz]],"point_loads":[[member,pos0to1,Fx,Fy,Fz]]}]. A 2-entry udl row is kN/m acting DOWN.',
        ),
      load_combinations: jsonString()
        .optional()
        .describe(
          'JSON array referencing load cases by NAME: [{"name":"ULS","factors":{"G":1.35,"W":1.5},"limit_state":"ULS"}]. Omit for the EN 1990 set; with one load case, 1 "SLS characteristic (auto)" at 1.0 and 2 "ULS (auto)" at 1.5.',
        ),
      self_weight: looseBoolean().describe(
        "Add self-weight as its own load case and factor it into the combinations.",
      ),
      order: z
        .string()
        .optional()
        .describe('"LINEAR" (default) or "NONLINEAR" for second-order.'),
      nonlinear_method: z
        .string()
        .optional()
        .describe(
          '"P_DELTA" or "COROTATIONAL" (default). Alone, it implies order "NONLINEAR".',
        ),
      include_shear_deformation: looseBoolean().describe(
        "Default true. false: bending only (Euler-Bernoulli), as a hand calculation assumes.",
      ),
      project_name: z.string().optional().describe("Label for the model."),
      return_model: returnModelField(),
    },
    async (args: Record<string, unknown>) => {
      const res = buildModel(args as unknown as BuildModelArgs);
      if (!res.ok) return mkError(res.error, res.misses);
      return coerceBool(args.return_model)
        ? mkJson({ ...(res.info ?? {}), model: res.model })
        : answerBuilt("build_model", res.model, res.info ?? {});
    },
  );

  const ifcOptions = {
    base_support: z
      .string()
      .optional()
      .describe(
        "Column bases: 'hinged' (default), 'fixed' or 'none' (no supports; add them with set_support).",
      ),
    braces: z
      .string()
      .optional()
      .describe(
        "'pin_ended' (default: a brace carries axial force only) or 'rigid'.",
      ),
    gap_mm: looseNumber().describe(
      "Bar ends this close are one joint, in MILLIMETRES (default 50, at most 500).",
    ),
    exclude_classes: jsonString()
      .optional()
      .describe(
        'JSON array of IFC classes to leave out: "IfcBeam", "IfcColumn", "IfcMember" (braces, purlins and other bars).',
      ),
    exclude_storeys: jsonString()
      .optional()
      .describe(
        "JSON array of storey names to leave out, as the report lists them.",
      ),
    exclude_profiles: jsonString()
      .optional()
      .describe(
        "JSON array of profile names to leave out, as the report lists them.",
      ),
    sections: jsonString()
      .optional()
      .describe(
        'JSON object that gives a profile a library section instead of what the file draws: {"profile name": "HEA200"}. Names from list_sections.',
      ),
    return_model: returnModelField(),
  };

  /** The rest of an import once the host has read the file. */
  const answerImport = async (
    tool: string,
    fileName: string,
    args: Record<string, unknown>,
    convert: () => Promise<MutationResult>,
  ) => {
    let res: MutationResult;
    try {
      res = await convert();
    } catch (err) {
      deps.report(err);
      return mkError(
        `The import of ${fileName} failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!res.ok) return mkError(res.error, res.misses);
    return coerceBool(args.return_model)
      ? mkJson({ ...(res.info ?? {}), model: res.model })
      : answerBuilt(tool, res.model, res.info ?? {});
  };

  // The file a chat sent: the schema a client fills it by is the host's to
  // advertise (mcpFiles/fileTransfer.ts); this shape only has to let it through.
  const chatFileField = (what: string) =>
    z
      .object({
        id: z.string(),
        name: z.string().optional(),
        mimeType: z.string().optional(),
        size: z.number().optional(),
      })
      .passthrough()
      .describe(what);
  const chatFileOf = (args: Record<string, unknown>): ChatFile | null => {
    const file = args.file as Partial<ChatFile> | undefined;
    return file && typeof file.id === "string" && file.id
      ? (file as ChatFile)
      : null;
  };
  const noChatFile = (kind: string) =>
    mkError(
      `file is required: attach the ${kind} file in the chat and pass it as file.`,
    );
  const toMb = (bytes: number) => Math.round(bytes / 1e6);

  if (deps.readIfcFile) {
    const readIfcFile = deps.readIfcFile;
    defineTool(
      "import_ifc",
      IMPORT_IFC_TOOL_DOC,
      {
        path: z
          .string()
          .describe("Full path of the .ifc file on this computer."),
        ...ifcOptions,
      },
      async (args: Record<string, unknown>) => {
        if (typeof args.path !== "string" || !args.path.trim())
          return mkError(
            "path is required: the full path of an .ifc file on this computer.",
          );
        const read = await readIfcFile(args.path.trim());
        if (!read.ok) return mkError(read.error);
        return answerImport("import_ifc", read.fileName, args, () =>
          importIfc(read.extract, read.fileName, args as ImportIfcArgs),
        );
      },
    );
  } else if (deps.modelFiles) {
    const files = deps.modelFiles;
    defineTool(
      "import_ifc",
      importIfcFileToolDoc(toMb(files.maxBytes.ifc)),
      {
        file: chatFileField("The .ifc file the user attached in the chat."),
        ...ifcOptions,
      },
      async (args: Record<string, unknown>) => {
        const file = chatFileOf(args);
        if (!file) return noChatFile("IFC");
        const read = await files.readIfc(file);
        if (!read.ok) return mkError(read.error);
        return answerImport("import_ifc", read.fileName, args, () =>
          importIfc(read.extract, read.fileName, args as ImportIfcArgs),
        );
      },
    );
  }

  const stepOptions = {
    up_axis: z
      .string()
      .optional()
      .describe(
        "The file's up axis: 'Y' (default; SolidWorks, Inventor) or 'Z'.",
      ),
    round_bars: looseBoolean().describe(
      "true: take solid round bars in as members (tie rods). Default false: they are shafts and pins, left out.",
    ),
    welded: looseBoolean().describe(
      "Default true: a welded frame, members on their drawn lines. false: building rules (ends within 50 mm meet, braces pin-ended).",
    ),
    base_support: ifcOptions.base_support,
    gap_mm: looseNumber().describe(
      "Member ends this close are one joint, in MILLIMETRES (default 5 welded, 50 with welded false; at most 500).",
    ),
    exclude_profiles: ifcOptions.exclude_profiles,
    sections: ifcOptions.sections,
    solid: z
      .preprocess(
        (v) =>
          v == null
            ? undefined
            : typeof v === "boolean" || typeof v === "number"
              ? String(v)
              : v,
        z.string().optional(),
      )
      .describe(
        "Take this one part of the file in, as a solid part: its name or number; true for the only one, or to hear which there are.",
      ),
    material: jsonString()
      .optional()
      .describe(
        "With solid: what it is of, a list_materials preset. Default: the file's grade, else steel_S235.",
      ),
    return_model: returnModelField(),
  };
  /** import_step once the host has the file: the host reads and converts it. */
  const answerStep = (
    fileName: string,
    args: Record<string, unknown>,
    importStep: () => Promise<StepImportOutcome>,
  ) => {
    const how = stepReadOptions(args as ImportStepArgs);
    if (!how.ok) return mkError(how.error);
    return answerImport("import_step", fileName, args, async () => {
      const out = await importStep();
      return out.ok ? out.result : { ok: false, error: out.error };
    });
  };

  if (deps.readStepFile) {
    const readStepFile = deps.readStepFile;
    defineTool(
      "import_step",
      importStepToolDoc(toMb(STEP_MAX_BYTES)),
      {
        path: z
          .string()
          .describe("Full path of the .step or .stp file on this computer."),
        ...stepOptions,
      },
      async (args: Record<string, unknown>) => {
        if (typeof args.path !== "string" || !args.path.trim())
          return mkError(
            "path is required: the full path of a .step or .stp file on this computer.",
          );
        const filePath = args.path.trim();
        return answerStep(filePath, args, () => readStepFile(filePath, args));
      },
    );
  } else if (deps.modelFiles) {
    const files = deps.modelFiles;
    defineTool(
      "import_step",
      importStepFileToolDoc(toMb(files.maxBytes.step)),
      {
        file: chatFileField(
          "The .step or .stp file the user attached in the chat.",
        ),
        ...stepOptions,
      },
      async (args: Record<string, unknown>) => {
        const file = chatFileOf(args);
        if (!file) return noChatFile("STEP");
        return answerStep(file.name || file.id, args, () =>
          files.importStep(file, args),
        );
      },
    );
  }

  defineTool(
    "create_section",
    CREATE_SECTION_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      name: z.string().describe("Name for the section in this model."),
      shape: z
        .string()
        .optional()
        .describe(
          'library (default when library_name is given) | rect | circle | chs | rhs | shs | box | i | t | custom. Prefer "library" for a standard profile.',
        ),
      library_name: z
        .string()
        .optional()
        .describe("Library section name, e.g. IPE300 (see list_sections)."),
      h_mm: looseNumber().describe("Depth in MILLIMETRES."),
      b_mm: looseNumber().describe("Width in MILLIMETRES."),
      d_mm: looseNumber().describe("Diameter in MILLIMETRES (circle/chs)."),
      t_mm: looseNumber().describe("Wall thickness in MILLIMETRES."),
      tf_mm: looseNumber().describe("Flange thickness in MILLIMETRES."),
      tw_mm: looseNumber().describe("Web thickness in MILLIMETRES."),
      area: looseNumber().describe("Area in m² (required for shape 'custom')."),
      i_y: looseNumber().describe("Second moment about local y, m⁴."),
      i_z: looseNumber().describe(
        "Second moment about local z (STRONG axis), m⁴.",
      ),
      j: looseNumber().describe("Torsion constant, m⁴."),
      wel_y: looseNumber().describe("Elastic modulus about y, m³."),
      wel_z: looseNumber().describe("Elastic modulus about z, m³."),
      wpl_y: looseNumber().describe("Plastic modulus about y, m³."),
      wpl_z: looseNumber().describe("Plastic modulus about z, m³."),
      i_w: looseNumber().describe("Warping constant, m⁶."),
      a_sy: looseNumber().describe(
        "Shear area for force along local z (bending about y), m².",
      ),
      a_sz: looseNumber().describe(
        "Same, force along y (bending about z): an I's web.",
      ),
      ec3: jsonString()
        .optional()
        .describe(
          "EN 1993-1-1 design parameters, as in the description. Unlike the rest of Section, a typo here IS a hard error.",
        ),
      reinforcement: jsonString()
        .optional()
        .describe(
          'Concrete rect, t, box: {"cover_mm":30,"bottom":"4ø20","top":"2ø12","sides":"1ø12","links":"ø8-200","link_legs":2,"f_yk_MPa":500}; circle: "bars":"8ø16" for the faces. Count and diameter in mm per face (US: "4 #8", "#3@8"), cover to the links; bottom is the −y face (the underside of a horizontal member).',
        ),
      material: jsonString()
        .optional()
        .describe(
          "A list_materials preset, a material in the model (id or name), or your own values as build_model's material takes them. Omitted: a section being replaced keeps its own, a new one takes the model's first.",
        ),
      apply_to: jsonString()
        .optional()
        .describe(
          '"all", a JSON array of member ids, or a classification string — assigns the section to those members.',
        ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        createSection({ ...args, model } as unknown as CreateSectionArgs),
      ),
  );

  // ── Supports, members, design data ─────────────────────────────────────
  defineTool(
    "set_support",
    SET_SUPPORT_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      node_ids: jsonString()
        .optional()
        .describe(
          'JSON array of node ids to support, e.g. [1,2], or the string "all". They all share one support definition.',
        ),
      faces: jsonOrNumber()
        .optional()
        .describe(
          "Of a solid part, instead of node_ids: JSON array of face numbers, e.g. [5,6]. preset: fixed | sliding (held square to the faces only) | pinned (a hole on its pin) | symmetry | holds_* | slides_* | free (let go).",
        ),
      solid_body_id: looseNumber().describe("Which solid part, if several."),
      shared_edge: looseBoolean().describe(
        "true: hold only the edge where the two faces meet.",
      ),
      bedding: jsonOrNumber()
        .optional()
        .describe(
          'Faces on springs: {"normal":1e11,"tangential":0}, force/length³.',
        ),
      support_id: looseNumber().describe(
        "Overwrite this existing nodal_supports entry; omit to allocate a new one.",
      ),
      preset: z
        .string()
        .optional()
        .describe(
          "fixed | pinned | free | holds_x|y|z | slides_x|y|z | ground_contact_y. Applied first; the per-DOF fields below then override it.",
        ),
      X: z
        .string()
        .optional()
        .describe(
          "Fixed | Free | Spring | PositiveOnly | NegativeOnly (global X translation).",
        ),
      Y: z
        .string()
        .optional()
        .describe("Same, global Y (vertical in these models)."),
      Z: z.string().optional().describe("Same, global Z."),
      RX: z.string().optional().describe("Same, rotation about global X."),
      RY: z.string().optional().describe("Same, rotation about global Y."),
      RZ: z.string().optional().describe("Same, rotation about global Z."),
      warping: z.string().optional().describe("Warping DOF condition."),
      X_stiffness: looseNumber().describe(
        "Spring X: force/length in the model's units.",
      ),
      Y_stiffness: looseNumber().describe("Same, spring Y."),
      Z_stiffness: looseNumber().describe("Same, spring Z."),
      RX_stiffness: looseNumber().describe(
        "Spring RX: force·length/rad in the model's units.",
      ),
      RY_stiffness: looseNumber().describe("Same, spring RY."),
      RZ_stiffness: looseNumber().describe("Same, spring RZ."),
      warping_stiffness: looseNumber().describe(
        "Spring warping: force·length²/rad.",
      ),
      stiffness_curves: jsonString()
        .optional()
        .describe(
          'Nonlinear support springs: {"Y":{"depends_on":"Fy","points":[[0,1e5],[10000,1e6]]}}, points as [force or moment, stiffness] in the model\'s units. Forces that DOF to Spring.',
        ),
      classification: z.string().optional().describe("Free-text label."),
      keep_axial_slack: looseBoolean().describe(
        "Leave analysis.options.axial_slack untouched when writing a one-way support.",
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        isOnFaces(args)
          ? setSolidSupport({ ...args, model })
          : setSupport({ ...args, model } as unknown as SetSupportArgs),
      ),
  );

  defineTool(
    "set_member",
    SET_MEMBER_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      member_ids: jsonString().describe(
        'JSON array of member ids, e.g. [1,2,3], or the string "all".',
      ),
      member_type: z
        .string()
        .optional()
        .describe(
          "Normal | Truss (pin-jointed, axial only) | Tension (drops out in compression) | Compression | Rigid | Cable.",
        ),
      start_release: jsonString()
        .optional()
        .describe(
          'End release at the START node, in the MEMBER LOCAL frame: {"mz":0.0} releases the major-axis moment. CAREFUL: an unnamed DOF or null means RIGID, 0.0 means FULLY RELEASED, and a positive number is a spring in the model\'s units (force·length/rad for mz). Add "rotation_axes":"Global" (or {"User":{"x":[...],"y":[...]}}) to take mx/my/mz about other axes. Use "rigid" to clear.',
        ),
      end_release: jsonString().optional().describe("Same, at the END node."),
      start_offset: jsonString()
        .optional()
        .describe(
          'Rigid arm at the start, GLOBAL frame, model length units: {"X":0,"Y":0.2,"Z":0}. null removes it.',
        ),
      end_offset: jsonString().optional().describe("Same, at the end."),
      rotation_angle_deg: looseNumber().describe(
        "Roll the cross-section about the member axis, in DEGREES. Use 90 on the columns of an XY-plane frame.",
      ),
      mirror: looseBoolean().describe("Mirror the cross-section."),
      pretension: looseNumber().describe(
        "Cable / Tension / Compression members only.",
      ),
      unstretched_length: looseNumber().describe("Cable members only."),
      keep_axial_slack: looseBoolean().describe(
        "Leave analysis.options.axial_slack untouched.",
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        setMember({ ...args, model } as unknown as SetMemberArgs),
      ),
  );

  defineTool(
    "set_scissor_hinge",
    SET_SCISSOR_HINGE_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      member_ids: jsonString()
        .optional()
        .describe(
          "JSON array of the continuous beam's member ids, e.g. [4,5,6]. They get a member set of their own unless one already holds exactly them.",
        ),
      member_set_id: looseNumber().describe(
        "Instead of member_ids: put the hinge on this existing member set.",
      ),
      releases: jsonString()
        .optional()
        .describe(
          'Axes to release: {"rz":0.0} frees rotation about global Z, {"tx":0.0} lets the beam slide along X, a positive number is a spring (force/length for tx/ty/tz, force*length/rad for rx/ry/rz). An axis not named is HELD.',
        ),
      axes: jsonString()
        .optional()
        .describe(
          '"Global" (default) or {"User":{"x":[1,0,0],"y":[0,1,0]}} for a frame turned in plan. "Local" is refused.',
        ),
      at_nodes: jsonString()
        .optional()
        .describe(
          "JSON array of the beam's node ids where the hinge applies; omit for every node where the beam meets another member.",
        ),
      scissor_hinge_id: looseNumber().describe(
        "Reuse this existing scissor hinge definition (and rewrite it when releases or axes are given).",
      ),
      clear: looseBoolean().describe(
        "Take the scissor hinge off the beam's member set.",
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        setScissorHinge({ ...args, model } as unknown as SetScissorHingeArgs),
      ),
  );

  defineTool(
    "set_member_design",
    SET_MEMBER_DESIGN_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      member_set_ids: jsonString()
        .optional()
        .describe(
          'JSON array of member-set ids, or "all". Give this or `classification`.',
        ),
      classification: z
        .string()
        .optional()
        .describe(
          "Alternative selector: exact match on the set's classification.",
        ),
      buckling_length_y: looseNumber().describe(
        "L_cr about local y, in model length units, measured along the whole member chain.",
      ),
      buckling_length_z: looseNumber().describe("L_cr about local z."),
      buckling_length_t: looseNumber().describe("Torsional buckling length."),
      ltb_length: looseNumber().describe("Lateral-torsional buckling length."),
      effective_length_factor_y: looseNumber().describe(
        "K about y — multiplies the INDIVIDUAL element's length, not the chain's.",
      ),
      effective_length_factor_z: looseNumber().describe(
        "K about z, same caveat.",
      ),
      buckling_restraints: jsonString()
        .optional()
        .describe(
          '[{"node_id":3,"restrains_local_y":true,"restrains_local_z":true,"restrains_torsion":true}]. Replaces the set\'s list; nodes must lie on the set\'s own members. [] clears them.',
        ),
      chi: looseNumber().describe(
        "EN 1993-1-1 reduction factor override in (0,1], written onto every member of the set.",
      ),
      set_classification: z
        .string()
        .optional()
        .describe("Rename the set's classification."),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        setMemberDesign({ ...args, model } as unknown as SetMemberDesignArgs),
      ),
  );

  // ── Plates ─────────────────────────────────────────────────────────────
  defineTool(
    "add_plate_surface",
    ADD_PLATE_SURFACE_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      corner_points: jsonString()
        .optional()
        .describe(
          "JSON array of [x,y,z] corner points forming an OPEN planar ring (do not repeat the first point). At least 3; exactly 4 for the structured mesher. Give this OR boundary_node_ids.",
        ),
      boundary_node_ids: jsonString()
        .optional()
        .describe(
          "JSON array of EXISTING node ids to hang the plate off, e.g. [1,3,8,6].",
        ),
      thickness: looseNumber().describe(
        "Plate thickness in the model's length unit (default metres). Required, > 0.",
      ),
      material_id: looseNumber().describe(
        "Existing model.materials id. Defaults to the first material.",
      ),
      divisions_u: looseNumber().describe(
        "Structured mesh divisions along the first edge. Use 8 or more across the shortest span.",
      ),
      divisions_v: looseNumber().describe(
        "Divisions along the other edge. Omit one and it is inferred from the edge-length ratio.",
      ),
      mesh_method: z
        .string()
        .optional()
        .describe(
          "auto | structured | unstructured (Delaunay — required for openings).",
        ),
      target_size: looseNumber().describe(
        "Element edge length for the unstructured mesher, in model length units.",
      ),
      element_shape: z.string().optional().describe("auto | triangle | quad."),
      theory: z
        .string()
        .optional()
        .describe(
          "auto (default: mindlin) | mindlin (thin and thick plates) | kirchhoff (no shear deformation) | engine_auto.",
        ),
      behavior: z.string().optional().describe("shell (default) | membrane."),
      plane_state: z
        .string()
        .optional()
        .describe("plane_stress (default) | plane_strain."),
      local_x_direction: jsonString()
        .optional()
        .describe(
          "[x,y,z] setting the plate's local axes, which fix the sign and meaning of mx/my/mxy. Defaults to the first edge.",
        ),
      offset: looseNumber().describe(
        "Offset of the plate mid-surface, model length units.",
      ),
      stiffness_modifier_membrane: looseNumber().describe(
        "Multiplier on membrane stiffness.",
      ),
      stiffness_modifier_bending: looseNumber().describe(
        "Multiplier on bending stiffness (0.5 doubles deflection).",
      ),
      stiffness_modifier_shear: looseNumber().describe(
        "Multiplier on shear stiffness.",
      ),
      edge_support: z
        .string()
        .optional()
        .describe(
          "none (default) | pinned | fixed — supports the generated perimeter nodes.",
        ),
      edge_support_id: looseNumber().describe(
        "Reuse an existing nodal_supports id for the edge.",
      ),
      join: looseBoolean().describe(
        "Default true: members that touch the plate are cut and joined. false leaves them whole and loose.",
      ),
      surface_id: looseNumber().describe("Id of the new surface."),
      name: z.string().optional().describe("Label for the surface."),
      classification: z.string().optional().describe("Free-text group name."),
      reinforcement: jsonString()
        .optional()
        .describe(
          'Bars of a concrete slab. JSON, mm: {"cover_mm":30,"z_negative_x":"ø12-150","z_negative_y":"ø10-200"}: diameter-spacing (US: "#5@12") per face and local axis; -z: underside of a ring counter-clockwise from above. Optional: outer "x"|"y" (nearest face), f_yk_MPa, one_way_span "x"|"y" (bars across it: secondary).',
        ),
      material: plateStartMaterialField(),
      solid: jsonOrNumber()
        .optional()
        .describe(
          'A solid part instead of a plate, JSON: {"outline":[[0,0],[120,0],[120,60],[0,60]],"thickness":20,"holes":[[90,30,26]],"unit":"mm"}. [x,y,radius]: a rounded corner; [x,y,diameter]: a hole, or a round outline. Optional: origin, x_axis, y_axis (of the outline, in the model), size, face_sizes (of the elements).',
        ),
    },
    async (args: Record<string, unknown>) => {
      if (!isGiven(args.solid))
        return plateMutation("add_plate_surface", args, (model) =>
          addPlateSurface({ ...args, model } as unknown as AddPlateSurfaceArgs),
        );
      const input = handleInBuilderAnswer(args);
      if (input.model != null || input.model_ref != null)
        return runMutation(input, (model) => addSolidPart({ ...input, model }));
      const made = addSolidPart(input);
      return made.ok
        ? answerBuilt("add_plate_surface", made.model, made.info ?? {})
        : mkError(made.error, made.misses);
    },
  );

  defineTool(
    "add_plate_opening",
    ADD_PLATE_OPENING_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      surface_id: looseNumber().describe(
        "id of the plate surface to cut the hole in.",
      ),
      corner_points: jsonString()
        .optional()
        .describe(
          "JSON array of [x,y,z] points bounding the hole, inside the surface and in its plane.",
        ),
      boundary_node_ids: jsonString()
        .optional()
        .describe("Existing node ids bounding the hole instead."),
      target_size: looseNumber().describe(
        "Mesh size around the hole, in model length units. Openings force the Delaunay mesher.",
      ),
      join: looseBoolean().describe("As on add_plate_surface."),
      opening_id: looseNumber().describe("Id of the new opening."),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) =>
        addPlateOpening({ ...args, model } as unknown as AddPlateOpeningArgs),
      ),
  );

  defineTool(
    "add_plate_grid_elements",
    ADD_PLATE_GRID_ELEMENTS_TOOL_DOC,
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      corner_points: jsonString().describe(
        "JSON array of exactly 4 [x,y,z] corners, in order around the panel.",
      ),
      divisions_u: looseNumber().describe("Cells along the first edge."),
      divisions_v: looseNumber().describe("Cells along the other edge."),
      thickness: looseNumber().describe(
        "Plate thickness in the model's length unit (default metres).",
      ),
      material_id: looseNumber().describe("Existing model.materials id."),
      theory: z
        .string()
        .optional()
        .describe("auto | kirchhoff | mindlin | engine_auto."),
      behavior: z.string().optional().describe("shell | membrane."),
      plane_state: z
        .string()
        .optional()
        .describe("plane_stress | plane_strain."),
      local_x_direction: jsonString()
        .optional()
        .describe("[x,y,z] local axis direction."),
      edge_support: z
        .string()
        .optional()
        .describe("none | pinned | fixed on the perimeter."),
      join: looseBoolean().describe("As on add_plate_surface."),
      first_element_id: looseNumber().describe("First id of the new elements."),
      reinforcement: jsonString()
        .optional()
        .describe("As on add_plate_surface."),
      material: plateStartMaterialField(),
    },
    async (args: Record<string, unknown>) =>
      plateMutation("add_plate_grid_elements", args, (model) =>
        addPlateGridElements({
          ...args,
          model,
        } as unknown as AddPlateGridElementsArgs),
      ),
  );

  defineTool(
    "summarize_plate_results",
    SUMMARIZE_PLATE_RESULTS_TOOL_DOC,
    {
      results: jsonString().describe(
        "A solved FERS document (or just its `results` block) from solve_model.",
      ),
      thickness: looseNumber().describe(
        "Plate thickness in model length units, for the extreme-fibre stresses.",
      ),
      case_or_combination: z
        .string()
        .optional()
        .describe(
          "Name of one load case or combination. Omit for all of them.",
        ),
      top_n: looseNumber().describe(
        "How many governing elements to list per quantity (default 5).",
      ),
      quantities: jsonString()
        .optional()
        .describe(
          "JSON array from: deflection, nx, ny, nxy, mx, my, mxy, qx, qy, von_mises, sigma_x, sigma_y, tau_xy, principal_max, principal_min.",
        ),
      yield_stress: looseNumber().describe(
        "Yield stress as the model's material has it: adds a von Mises utilization.",
      ),
    },
    // Read-only: it consumes results and returns a summary, not a model, so it
    // must NOT go through runMutation (that would overwrite a stashed model_ref
    // with an empty document).
    async (args: Record<string, unknown>) => {
      const res = summarizePlateResults(
        args as unknown as SummarizePlateResultsArgs,
      );
      return res.ok ? mkJson(res.info ?? {}) : mkError(res.error);
    },
  );

  // ── Tool: render_report ────────────────────────────────────────────────
  // Only where an engine is present: the hosted server has none, and a tool
  // that always answers "not here" tells an agent less than its absence.
  if (deps.renderReports) {
    const renderReports = deps.renderReports;
    defineTool(
      "render_report",
      "Render the human-readable HTML hand-calc report from an ALREADY-SOLVED document (the full JSON you got back from solve_model or run_unity_checks, including its `results`). No re-solve, and free — solve lean with include_report=false, then call this only when you need a report to show someone.",
      {
        solved_model: jsonString().describe(
          "Stringified solved FERS document — model + analysis + results",
        ),
      },
      async (args: { solved_model: string }) => {
        if (tooLarge(args.solved_model)) {
          return mkError(
            `Document too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
          );
        }
        try {
          const rendered = await renderReports(args.solved_model);
          const report_html = reportOf(rendered);
          if (!report_html) {
            return mkError(
              "The solver produced no report. A report needs solved results plus at least one unity check with a report_template — see get_check_schema.",
            );
          }
          return mkJson({ report_html });
        } catch (err) {
          return mkError(err instanceof Error ? err.message : String(err));
        }
      },
    );
  }

  // ── Tool: list_sections ────────────────────────────────────────────────
  defineTool(
    "list_sections",
    "List the named steel sections FERS knows: European (IPE, HEA, HEB, HEM, UPE, RHS, SHS, CHS, L), UK (UB, UC, PFC) and US (W, HP, HSS, Pipe). check_beam and create_beam require one of these names, so call this rather than guessing. Returns names only — use get_section for a section's properties. Free.",
    {
      family: z
        .string()
        .optional()
        .describe(
          "Filter by family/prefix, e.g. 'IPE', 'HEA', 'RHS'. Case-insensitive. Omit for all families.",
        ),
    },
    async (args: { family?: string }) => {
      const all = librarySectionNames();
      const families = [
        ...new Set(
          all.map((n) => /^[A-Za-z]+/.exec(n)?.[0]?.toUpperCase() ?? n),
        ),
      ].sort();
      if (!args.family) {
        return mkJson({
          families,
          count: all.length,
          sections: all,
          note: "Pass a family to narrow this list; call get_section for full properties.",
        });
      }
      const hits = librarySectionsMatching(args.family);
      if (!hits.length) {
        return mkError(
          `No sections in family "${args.family}". Available families: ${families.join(", ")}.`,
          [miss("section", args.family)],
        );
      }
      return mkJson({
        family: args.family,
        count: hits.length,
        sections: hits,
      });
    },
  );

  // ── Tool: get_section ──────────────────────────────────────────────────
  defineTool(
    "get_section",
    "Get a named section's full properties in SI units (m, m², m⁴): area, second moments i_y/i_z, torsion constant j, warping constant i_w, shear areas, and the elastic/plastic moduli wel_y/wel_z/wpl_y/wpl_z that an EN 1993-1-1 check needs. Free.",
    {
      name: z
        .string()
        .describe("Section name, e.g. 'IPE300', 'HEA 200', 'RHS 100x50x5'"),
    },
    async (args: { name: string }) => {
      const geom = getLibrarySection(args.name);
      if (!geom) {
        const closest = closestLibrarySections(args.name);
        return mkError(
          `Unknown section "${args.name}".${closest.length ? ` Closest: ${closest.join(", ")}.` : ""} Call list_sections (optionally with a family like 'IPE' or a size like '40x40') for valid names.`,
          [miss("section", args.name)],
        );
      }
      return mkJson({
        name: librarySectionName(args.name) ?? args.name,
        units: "SI (m, m^2, m^4; mass kg/m)",
        ...withSectionMass(geom),
      });
    },
  );

  // ── Tool: list_materials ───────────────────────────────────────────────
  defineTool(
    "list_materials",
    "List the material presets the builders accept: family, E, G, density, yield stress (SI). Timber: EN 338/14080 mean values, yield_stress = f_m,k; checked by Ec5Timber. Concrete: yield_stress = f_ck or f'c; checked by Ec2Concrete or Aci318Concrete. The builders also take your own E, G and density: see their `material`. Free.",
    async () =>
      mkJson({
        presets: Object.entries(MATERIAL_PRESETS).map(([key, m]) => ({
          preset: key,
          ...m,
          thermal_expansion: m.thermal_expansion ?? expansionPerCelsius(m),
        })),
        units: {
          e_mod: "Pa",
          g_mod: "Pa",
          density: "kg/m3",
          yield_stress: "Pa",
          thermal_expansion: "per °C",
        },
        note: 'Not limited to these: the builders take {"preset":"concrete_C30","e_mod_GPa":30} (also g_mod_GPa or poisson_ratio, density, yield_stress_MPa, thermal_expansion), and the solver any {name, e_mod, g_mod, density, yield_stress, family}: get_schema(\'Material\'). Steel is EN 1993-1-1 §3.2.6 (E 210 GPa); concrete is EN 1992-1-1 Table 3.1 E_cm, the secant modulus (C30/37: 33 GPa), or 57,000√f\'c psi (ACI 318-19 §19.2.2.1), and the analysis is uncracked. Timber: the analysis deflections are instantaneous (mean stiffness); an Ec5Timber check adds creep (k_def) from each load case\'s psi_2.',
      }),
  );

  // ── Tool: get_schema ───────────────────────────────────────────────────
  defineTool(
    "get_schema",
    "Look up the FERS model input contract — the authoritative JSON Schema the solver itself is generated from. Call with NO arguments to get an index of the useful roots (geometry, loads, analysis, checks) with a one-line description of each; then call again with a `root` to get that schema plus everything it references. Use this instead of guessing field names: the engine skips an unknown key and uses its default, so a typo becomes a wrong answer with only a warning after the solve. Free.",
    {
      root: z
        .string()
        .optional()
        .describe(
          "Schema to expand, e.g. 'BucklingAnalysisSettings', 'MemberHinge', 'LoadCase', 'NodalSupport', 'Model'. Omit for the index.",
        ),
    },
    async (args: { root?: string }) => {
      if (!args.root) return mkJson(getSchemaIndex());
      const res = getSchema(args.root);
      return res.ok ? mkJson(res.schema) : mkError(res.error, res.misses);
    },
  );

  // ── Tool: get_check_schema ─────────────────────────────────────────────
  defineTool(
    "get_check_schema",
    "Get the schema for authoring unity (code) checks of members, slabs and bolted steel joints: UnityCheckDefinition and what it references, plus a worked EN 1993 example. Call this before add_unity_check. Free.",
    async () => mkJson(getUnityCheckSchema()),
  );

  // ── Tool: add_unity_check ──────────────────────────────────────────────
  defineTool(
    "add_unity_check",
    "Add a unity (code) check to analysis.unity_checks; one with the same id is replaced (answer: `replaced`). `check` is a UnityCheckDefinition JSON (see get_check_schema); then run_unity_checks. Free.",
    {
      model: jsonString().optional().describe("Stringified FERS model JSON"),
      model_ref: modelRefField(),
      check: jsonString().describe(
        'Stringified UnityCheckDefinition JSON (get its schema + an example from get_check_schema). On a solid part in short: {"solid_stress":"VonMises","limit_MPa":235,"gamma":1,"faces":[7]}; only the first is needed, the limit is then f_y.',
      ),
    },
    async (args: Record<string, unknown>) =>
      runMutation(args, (model) => {
        const stress = solidStressCheck(model, args.check);
        if (stress && !stress.ok) return stress;
        const res = addUnityCheckToModel(
          model,
          stress ? JSON.stringify(stress.check) : (args.check as string),
        );
        if (!res.ok) return { ok: false as const, error: res.error };
        const info = {
          ...(res.replaced === undefined ? {} : { replaced: res.replaced }),
          ...(stress ? { check_id: stress.check.id, ...stress.info } : {}),
        };
        return {
          ok: true as const,
          model: res.model,
          ...(Object.keys(info).length ? { info } : {}),
        };
      }),
  );

  // ── Saved models ───────────────────────────────────────────────────────
  // Hosted: the user's FersCloud account (Pro). Local: a folder on this machine.
  if (deps.models) {
    const models = deps.models;
    defineTool(
      "save_model",
      hosted
        ? "Save a model to your FersCloud account (requires a Pro subscription; free accounts use local JSON export/import instead). Solver results are never stored. Returns the model id."
        : "Save a model to this machine's FERS model folder. Solver results are never stored. Returns the model id.",
      {
        name: z.string().describe("A name for the saved model"),
        description: z.string().optional().describe("Optional description"),
        model: jsonString().optional().describe("Stringified FERS model JSON"),
        model_ref: modelRefField(),
      },
      async (args: Record<string, unknown>) => {
        if (!args.name) return mkError("name is required.");
        const resolved = await readDraft(handleInBuilderAnswer(args));
        if (!resolved.ok) return mkError(resolved.error);
        if (tooLarge(resolved.json)) {
          return mkError(
            `Model JSON too large (max ${MODEL_JSON_MAX_BYTES} bytes).`,
          );
        }
        try {
          JSON.parse(resolved.json);
        } catch (e) {
          return mkError(
            `model is not valid JSON: ${e instanceof Error ? e.message : String(e)}`,
          );
        }
        const saved = await models.save(userId, {
          name: String(args.name),
          description: args.description ? String(args.description) : null,
          modelJson: resolved.json,
        });
        if (!saved.ok) return mkError(saved.error);
        const { ok: _ok, ...summary } = saved;
        return mkJson({ saved: true, ...summary });
      },
    );

    defineTool(
      "load_model",
      "Load one of your saved models by id: its JSON, or a model_ref where that is long; of a model_ref the full JSON, without the triangles of a large solid part (owner only).",
      { id: z.string().describe("Saved model id, or a model_ref handle") },
      async (args: { id: string }) => {
        if (isDraftRef(args.id)) {
          const draft = await readDraft({
            model_ref: args.id,
          });
          if (!draft.ok) return mkError(draft.error);
          return mkText(
            draft.json.length > RESPONSE_MAX_CHARS
              ? withoutSurfaces(draft.json)
              : draft.json,
          );
        }
        const rec = await models.load(userId, String(args.id));
        if (!rec.ok) return mkError(rec.error);
        const chars = rec.modelJson.length;
        if (chars <= RESPONSE_MAX_CHARS) return mkText(rec.modelJson);
        // A hall with its wind and snow is some 200,000 characters: a reader
        // that refuses those had no way to work on it.
        const model = JSON.parse(rec.modelJson) as Record<string, unknown>;
        const { load_combinations = [] } = (model.analysis ?? {}) as {
          load_combinations?: Record<string, unknown>[];
        };
        const { ref, expiresAt } = await deps.drafts.stash(
          userId,
          rec.modelJson,
          "(load_model)",
        );
        return mkJson({
          model_ref: ref,
          expires_at: expiresAt.toISOString(),
          ...describeModel(model),
          load_combinations: combinationRows(load_combinations),
          note: `The full JSON is ${chars} characters, more than many chats take in one answer. Pass model_ref to solve_model and the authoring tools. load_model with id = this model_ref returns the full JSON.`,
        });
      },
    );

    defineTool(
      "list_models",
      "List your saved models (id, name, description, last-updated time).",
      async () => mkJson({ models: await models.list(userId) }),
    );
  }

  // ── Tool: list_templates ───────────────────────────────────────────────
  defineTool(
    "list_templates",
    "List all available template structural models. Returns name and description for each template.",
    async () => {
      const list = TEMPLATES.map(({ name, description }) => ({
        name,
        description,
      }));
      return mkJson(list);
    },
  );

  // ── Tool: get_template ─────────────────────────────────────────────────
  defineTool(
    "get_template",
    "Retrieve the full JSON of a template structural model by name. Use list_templates first to see available names.",
    {
      name: z
        .string()
        .describe("Template name (e.g. 'simple_shed', 'solar_rail')"),
    },
    async (args: { name: string }) => {
      const wanted = args.name
        .trim()
        .toLowerCase()
        .replace(/[\s-]+/g, "_");
      const template = TEMPLATES.find((t) => t.name === wanted);
      if (!template) {
        return mkError(
          `Template "${args.name}" not found. Available: ${TEMPLATES.map((t) => t.name).join(", ")}`,
          [miss("template", args.name)],
        );
      }
      try {
        return mkText(loadTemplate(template.filename));
      } catch (err) {
        return mkError(
          `Failed to load template: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    },
  );

  // ── Tool: get_usage ────────────────────────────────────────────────────
  const sandboxToken = deps.account.sandboxToken;
  if (sandboxToken) {
    defineTool(
      "get_usage",
      `Check your FERS tier and how solves run on this server: member limits, licence state and where results come from. With sandbox_token: true, a Pro account also gets a solve token for 15 minutes, for a code sandbox that cannot reach ferscloud.com: set it as FERS_SOLVE_TOKEN there (or run_analysis(solve_token=...), FERS 0.2.0+) to solve beyond ${FREE_MEMBER_LIMIT} members. It sits in the transcript, so ask only when a model needs it.`,
      {
        sandbox_token: z
          .boolean()
          .optional()
          .describe(
            "true: also return a 15-minute Pro solve token for a code sandbox",
          ),
      },
      async (args: { sandbox_token?: boolean }) => {
        const usage = await deps.account.usage();
        if (!args.sandbox_token) return mkJson(usage);
        return mkJson({ ...usage, sandbox: await sandboxToken() });
      },
    );
  } else {
    defineTool(
      "get_usage",
      "Check your FERS tier and how solves run on this server: member limits, licence state and where results come from.",
      async () => mkJson(await deps.account.usage()),
    );
  }

  // ── Tool: send_feedback (hosted) ───────────────────────────────────────
  const sendFeedback = deps.sendFeedback;
  if (sendFeedback) {
    defineTool(
      "send_feedback",
      SEND_FEEDBACK_TOOL_DOC,
      {
        kind: z
          .enum(FEEDBACK_KINDS)
          .describe(
            "bug: a tool failed or did not do what its description says. wrong_result: numbers that look wrong. unclear: a description, error or answer you could not act on. missing: something the task needed and FERS does not have. other: anything else.",
          ),
        message: z
          .string()
          .describe(
            `What happened, ${FEEDBACK_MESSAGE_MIN}–${FEEDBACK_MESSAGE_MAX} characters: which tool, what you passed in short, what you expected, what came back.`,
          ),
        tool: looseText().describe(
          "The FERS tool this is about, e.g. solve_model",
        ),
        reply_to: looseText().describe(
          "An e-mail address for an answer: only when the user asks for one and gives it",
        ),
      },
      async (args: {
        kind: FeedbackKind;
        message: string;
        tool?: string;
        reply_to?: string;
      }) => {
        // A person and an agent both read this text, so it keeps nothing one of
        // them cannot see (format and private-use characters, variation selectors)
        // and nothing the database refuses (a NUL, half a surrogate pair).
        const message = String(args.message ?? "")
          .replace(
            /[\p{Cf}\p{Cs}\p{Co}\p{Variation_Selector}]|[^\P{Cc}\n\r\t]/gu,
            "",
          )
          .trim();
        if (message.length < FEEDBACK_MESSAGE_MIN) {
          return mkError(
            `message needs at least ${FEEDBACK_MESSAGE_MIN} characters: say which tool, what you passed, what you expected and what came back.`,
          );
        }
        if (message.length > FEEDBACK_MESSAGE_MAX) {
          return mkError(
            `message is ${message.length} characters; keep it within ${FEEDBACK_MESSAGE_MAX}.`,
          );
        }
        const replyTo = args.reply_to?.trim() || null;
        // Length first: the pattern backtracks on a long run of dots.
        if (
          replyTo &&
          (replyTo.length > 254 ||
            !/^[^\s@\p{C}]+@[^\s@\p{C}]+\.[^\s@\p{C}]+$/u.test(replyTo))
        ) {
          return mkError(
            "reply_to is not an e-mail address. Leave it out unless the user gave one for an answer.",
          );
        }
        const tool = args.tool?.trim().toLowerCase() || null;
        const outcome = await sendFeedback({
          kind: args.kind,
          message,
          tool: tool && TOOL_NAMES.includes(tool) ? tool : null,
          replyTo,
        });
        if (!outcome.ok) return mkError(outcome.error);
        return mkJson({ stored: true, thanks: FEEDBACK_THANKS });
      },
    );
  }

  // ── Tool: get_results (hosted) ─────────────────────────────────────────
  const browserResults = deps.drafts.browserResults;
  if (browserResults) {
    defineTool(
      "get_results",
      "Read the results of a model solved on the user's computer, by FERS's result card in the chat or by the open_url in their browser: pass the model_ref (or the open_url) that solve_model, run_unity_checks or check_beam returned. Ready once the card has solved it, or once the user has opened the link while signed in to FERS as this account; until then it answers waiting. Returns `verdict` (usable false: report no number), each code check's utilization, pass/fail and governing rule, and the peak displacements, member forces (axial force N: tension positive) and reactions per load case and combination, in the model's units.",
      {
        model_ref: z
          .string()
          .optional()
          .describe("The model_ref a solve tool returned"),
        open_url: z.string().optional().describe("Or the open_url it returned"),
        ...(chatApp
          ? {
              wait_seconds: looseNumber().describe(
                `Wait up to this long (0–${CHAT_RESULTS_MAX_WAIT_S} s, default 0) for FERS's result card in the chat to send its numbers. The solve tools' next_step says when.`,
              ),
            }
          : {}),
      },
      async (args: {
        model_ref?: string;
        open_url?: string;
        wait_seconds?: number;
      }) => {
        const ref = isDraftRef(args.model_ref) ? args.model_ref : undefined;
        const slug =
          !ref && args.open_url
            ? (shareSlugOf(args.open_url) ?? undefined)
            : undefined;
        const waitS = Math.min(
          Math.max(Number(args.wait_seconds) || 0, 0),
          CHAT_RESULTS_MAX_WAIT_S,
        );
        const deadline = Date.now() + waitS * 1000;
        let outcome = await browserResults(userId, { ref, slug });
        while (
          outcome.status === "waiting" &&
          outcome.in_chat?.state !== "failed" &&
          Date.now() + CHAT_RESULTS_POLL_MS <= deadline
        ) {
          await new Promise((r) => setTimeout(r, CHAT_RESULTS_POLL_MS));
          outcome = await browserResults(userId, { ref, slug });
        }
        if (outcome.status === "not_found") return mkError(outcome.error);
        if (outcome.status === "waiting") {
          const inChat = outcome.in_chat;
          const waiting = mkJson({
            status: "waiting",
            open_url: outcome.open_url,
            ...(inChat ? { in_chat: inChat } : {}),
            message:
              inChat?.state === "failed"
                ? `FERS's result card in the chat could not solve it: ${inChat.error ?? "no reason given"}. Give the user open_url: it solves the model in their browser and sends the results here. Then call get_results again.${sendFeedback ? ` ${FEEDBACK_ON_ERROR}` : ""}`
                : inChat?.state === "solving"
                  ? `FERS's result card in the chat is still solving. Call get_results again with wait_seconds ${CHAT_RESULTS_SUGGESTED_WAIT_S}; if that answers waiting too, give the user open_url.`
                  : waitS > 0
                    ? `No result card reported within ${waitS} s: this chat does not show FERS's card, shows it only while the conversation is on screen, or could not load it. Do not wait again. Give the user open_url: it solves the model in their browser, signed in to FERS as this account, and sends the results here; call get_results again once they have opened it. Where you can run Python yourself, in_chat_sandbox in the solve tool's answer gets the numbers without the user.`
                    : "Not solved yet: the user has not opened the link, or opened it without being signed in to FERS as this account. Ask them to open open_url; the page sends the results here once it has solved. Then call get_results again.",
          });
          if (inChat?.state === "failed") unusableOf.set(waiting, CARD_FAILED);
          return waiting;
        }
        const unusable = unusableReason(outcome.results);
        const has = (key: string) =>
          typeof outcome.results === "object" &&
          outcome.results !== null &&
          key in outcome.results;
        const answer = (results: unknown, isCut: boolean) => ({
          status: "ready",
          solved_at: outcome.solved_at,
          open_url: outcome.open_url,
          report_url: reportUrl(outcome.open_url),
          results,
          note:
            "Solved in the user's browser by the FERS engine. Read results.verdict first: with usable false, report no number from this solve and fix what its reasons name. Values are in the model's units (results.units); N is a member's axial force, tension positive. A check whose passes is null was not decided: never report it as a pass. Asked for a calculation report, give report_url: it opens this model with the report (PDF or HTML) ready to download." +
            (has("check_beam")
              ? " results.check_beam is check_beam's own answer: each rule's utilization, the deflection under the unfactored load (mm) and the advice."
              : "") +
            (has("model_warnings")
              ? " results.model_warnings is what the user is warned of: settle it, or tell them what it means for these numbers."
              : "") +
            (isCut
              ? ` The whole summary is past one answer, and results.trimmed says what is not here: ${GOVERNING_NOTE.replace("`governing`", "results.governing")}.`
              : "") +
            (unusable && sendFeedback ? ` ${FEEDBACK_ON_UNUSABLE}` : ""),
        });
        const results = agentLinkAnswer(
          outcome.results,
          (deps.answerMaxChars ?? RESPONSE_MAX_CHARS) -
            JSON.stringify(answer({}, true)).length,
        ) as object | null;
        const ready = mkJson(
          answer(results, results !== null && "governing" in results),
        );
        if (unusable) unusableOf.set(ready, unusable);
        return ready;
      },
    );
  }

  // ── The in-chat result card (hosted) ───────────────────────────────────
  //
  // The page solves the model on the user's machine; these two tools are its
  // only way to the server, through the host's proxied tools/call (the card's
  // frame may not reach ferscloud.com itself).
  if (chatApp) {
    defineTool(
      CHAT_APP_MODEL_TOOL,
      "For FERS's result card only: the model a solve tool parked, the exact JSON to solve and a solve token at this account's tier.",
      {
        model_ref: z.string().describe("The model_ref the solve tool returned"),
      },
      async (args: { model_ref: string }) => {
        if (!isDraftRef(args.model_ref)) {
          return mkError("model_ref must be a draft_… handle.");
        }
        const res = await chatApp.model(userId, args.model_ref);
        return res.ok ? mkJson(res.model) : mkError(res.error);
      },
    );

    defineTool(
      CHAT_APP_RESULTS_TOOL,
      "For FERS's result card only: the summary of the solve it ran, or why it could not solve, for get_results to return.",
      {
        model_ref: z.string().describe("The model_ref the card solved"),
        results: jsonString()
          .optional()
          .describe("The card's summary, as get_results returns it"),
        error: z
          .string()
          .max(2000)
          .optional()
          .describe("Why the card could not solve, instead of results"),
      },
      async (args: { model_ref: string; results?: string; error?: string }) => {
        if (!isDraftRef(args.model_ref)) {
          return mkError("model_ref must be a draft_… handle.");
        }
        let outcome: { results: unknown } | { error: string };
        if (typeof args.results === "string") {
          try {
            outcome = { results: JSON.parse(args.results) as unknown };
          } catch {
            return mkError("results is not JSON.");
          }
        } else if (args.error) {
          outcome = { error: args.error };
        } else {
          return mkError("Pass results or error.");
        }
        const res = await chatApp.post(userId, args.model_ref, outcome);
        return res.ok ? mkJson({ ok: true }) : mkError(res.error);
      },
    );

    const cardInfo = {
      title: "FERS result card",
      description:
        "The card the solve tools show in the chat: it solves the model with the FERS engine on the user's computer.",
      mimeType: CHAT_APP_MIME_TYPE,
    };
    const cardPage = (uri: URL) => ({
      contents: [
        { uri: uri.href, mimeType: CHAT_APP_MIME_TYPE, text: chatApp.html },
      ],
    });
    s.registerResource("result-card", chatApp.uri, cardInfo, async (uri: URL) =>
      cardPage(uri),
    );
    // A chat app that holds an older tool list asks for an earlier build's
    // address, or the first one without a build: it gets today's page.
    s.registerResource(
      "result-card-earlier",
      new ResourceTemplate(CHAT_APP_URI_TEMPLATE, { list: undefined }),
      cardInfo,
      async (uri: URL, { page }: { page: string | string[] }) => {
        if (!isChatAppPage(Array.isArray(page) ? page.join(",") : page)) {
          throw new Error(`Resource ${uri.href} not found`);
        }
        return cardPage(uri);
      },
    );
  }

  // ── The small set's own tools (--tools small) ──────────────────────────
  if (small) {
    // Arrays and objects are published as such: an 8B model writing JSON
    // inside a string got the escaping wrong 10 times in a row (2026-12-16).
    // A string that holds JSON is still read.
    const jsonValue = <T extends z.ZodTypeAny>(schema: T) =>
      z.preprocess((v) => {
        // Small models pad unused optional fields with null.
        if (v === null) return undefined;
        if (typeof v !== "string") return v;
        try {
          return JSON.parse(v);
        } catch {
          return v;
        }
      }, schema);
    const run = async (tool: string, args: Record<string, unknown>) => {
      const answer = (await handlers[tool](args)) as {
        isError?: boolean;
        content?: Array<{ text?: string }>;
      };
      const text = answer?.content?.[0]?.text ?? "";
      let json: Record<string, unknown> | null = null;
      try {
        json = JSON.parse(text) as Record<string, unknown>;
      } catch {
        json = null;
      }
      return { ok: !answer?.isError, text, json };
    };
    type CheckRow = Record<string, unknown> & {
      entity?: { member_id?: number; end?: string };
      utilization?: number;
      message?: string | null;
      trace?: Array<Record<string, unknown>>;
    };
    const checkRows = (view: Record<string, unknown>): CheckRow[] =>
      (
        (view.unity_check_results ?? []) as Array<{ per_entity?: CheckRow[] }>
      ).flatMap((check) => check.per_entity ?? []);
    const round3 = (x: unknown) => Math.round(Number(x) * 1000) / 1000;

    // This set has no set_support.
    const withoutSetSupport = (assumptions: Partial<SolveAssumptions>) => {
      const { lateral_torsional_buckling: twist } = assumptions;
      return twist
        ? {
            ...assumptions,
            lateral_torsional_buckling: twist.replace(
              HOLD_TWIST,
              HOLD_TWIST_IN_SUPPORTS,
            ),
          }
        : assumptions;
    };

    // Member groups and combination names, so an answer reads without ids.
    const namesOf = async (ref: unknown) => {
      const classOf = new Map<number, string>();
      const comboOf = new Map<number, string>();
      const resolved = await readDraft({
        model_ref: ref,
      });
      if (resolved.ok) {
        const doc = JSON.parse(resolved.json) as {
          model?: { members?: Array<{ id: number; classification?: string }> };
          analysis?: {
            load_combinations?: Array<{ id: number; name: string }>;
          };
        };
        for (const m of doc.model?.members ?? []) {
          if (m.classification) classOf.set(m.id, m.classification);
        }
        for (const c of doc.analysis?.load_combinations ?? []) {
          comboOf.set(c.id, c.name);
        }
      }
      return { classOf, comboOf };
    };

    // One row per member, without the working: 17 members came to 28 KB with
    // it, a third of an 8B model's context. get_check_steps gives one member's.
    const briefChecks = async (
      ref: string,
      view: Record<string, unknown>,
      warnings: unknown[],
    ) => {
      const { classOf, comboOf } = await namesOf(ref);
      const rows = checkRows(view)
        .map((row) => {
          const member = row.entity?.member_id;
          const governing = row.trace?.find((t) => t.label === "Governing");
          const combo = Number(row.governing_combination_id);
          return {
            member,
            ...(member != null && classOf.has(member)
              ? { classification: classOf.get(member) }
              : {}),
            ...(row.entity?.end ? { joint_at: row.entity.end } : {}),
            utilization: round3(row.utilization),
            status: row.status,
            rule: governing?.formula ?? null,
            combination: comboOf.get(combo) ?? combo,
          };
        })
        .sort((a, b) => b.utilization - a.utilization);
      const shown = 30;
      // What the check assumed, once per text: 17 members mostly share theirs.
      const membersOfNote = new Map<string, number[]>();
      for (const { message, entity } of checkRows(view)) {
        if (!message || entity?.member_id == null) continue;
        const members = membersOfNote.get(message) ?? [];
        membersOfNote.set(message, [...members, entity.member_id]);
      }
      const notes = [...membersOfNote].map(([note, members]) => ({
        members,
        note,
      }));
      return {
        model_ref: ref,
        verdict: view.verdict,
        governing: rows[0] ?? null,
        members: rows.slice(0, shown),
        ...(rows.length > shown
          ? { members_left_out: rows.length - shown }
          : {}),
        ...(notes.length ? { notes: notes.slice(0, 5) } : {}),
        ...(view.assumptions
          ? { assumptions: withoutSetSupport(view.assumptions as object) }
          : {}),
        ...(warnings.length ? { warnings } : {}),
        next: "get_check_steps with this model_ref and a member number shows that member's hand calculation. For a what-if, call check_frame again with the changed inputs.",
      };
    };

    // "Held all along": an LTB length this short leaves chi_LT at 1.
    const HELD_SIDEWAYS_LTB_LENGTH_M = 0.01;
    const ACTIONS = ["G", "Q", "S", "W"];
    // Other row shapes small models write: an object {start, end, section,
    // ...}, and [start, end, {section, ...}], whose section build_model would
    // read as an unknown option and leave the member at its default IPE300.
    const memberRow = (row: unknown) => {
      if (Array.isArray(row)) {
        const [a, b, third, ...more] = row as unknown[];
        if (
          more.length === 0 &&
          third &&
          typeof third === "object" &&
          "section" in third
        ) {
          const { section, ...options } = third as Record<string, unknown>;
          return Object.keys(options).length
            ? [a, b, section, options]
            : [a, b, section];
        }
        return row;
      }
      if (!row || typeof row !== "object") return row;
      const {
        start,
        end,
        from,
        to,
        start_node,
        end_node,
        section,
        ...options
      } = row as Record<string, unknown>;
      const a = start ?? start_node ?? from;
      const b = end ?? end_node ?? to;
      return Object.keys(options).length
        ? [a, b, section, options]
        : section
          ? [a, b, section]
          : [a, b];
    };

    defineTool(
      "check_frame",
      "Check any steel structure in ONE call from its nodes and members: EN 1990 load combinations, a solve on this machine and the EN 1993-1-1 member checks. Answers the governing member and each member's utilization (1.0 or less passes) with its rule, plus a model_ref for get_check_steps. Units m, kN; y is up. For a what-if, call it again.\n" +
        'Example, a 6 m beam on two 3 m columns: {"nodes":[[0,0,0],[0,3,0],[6,3,0],[6,0,0]],"members":[[1,2,"HEA200",{"classification":"column"}],[2,3,"IPE300",{"classification":"beam"}],[3,4,"HEA200",{"classification":"column"}]],"supports":{"1":"fixed","4":"fixed"},"loads":[{"name":"G","action":"G","udl":[[2,2]]},{"name":"Q","action":"Q","udl":[[2,6]]}],"design":{"beam":{"held_sideways":true}}}',
      {
        nodes: jsonValue(z.array(z.array(z.coerce.number()))).describe(
          "[[x, y, z], ...] in metres, y up. The first point is node 1.",
        ),
        members: jsonValue(z.array(z.any())).describe(
          '[[start node, end node, "SECTION", {options}], ...]. Options: "classification" (a group name, e.g. "floor beam"), "hinge": "both" for a simple (pinned) connection at both ends, "rotation_angle": 90 to turn a column. The first row is member 1.',
        ),
        supports: jsonValue(z.record(z.any())).describe(
          '{"<node>": "fixed" or "pinned"}, e.g. {"1":"fixed","4":"fixed"}.',
        ),
        loads: jsonValue(z.array(z.record(z.any()))).describe(
          'One entry per load case, characteristic, downward: {"name":"Q imposed","action":"Q","udl":[[member, kN/m]]}. action: G permanent, Q imposed, S snow, W wind. Also "point_loads": [[member, position 0..1, Fx, Fy, Fz]] in kN.',
        ),
        self_weight: looseBoolean().describe(
          "true adds the steel's own weight as a permanent load.",
        ),
        material: looseText().describe('Default "steel_S355".'),
        design: jsonValue(z.record(z.record(z.any())).optional()).describe(
          'Optional, per classification: {"floor beam":{"ltb_length":0.5}} (metres between points that hold the top flange sideways) or {"beam":{"held_sideways":true}} (held all along its length).',
        ),
      },
      async (args: Record<string, unknown>) => {
        const loads = (args.loads ?? []) as Array<Record<string, unknown>>;
        if (!loads.length) {
          return mkError(
            'Give at least one load case in loads, e.g. [{"name":"Q imposed","action":"Q","udl":[[2, 6]]}].',
          );
        }
        // build_model numbers the cases in order (trimming or renaming their
        // names) and adds self-weight after them, so actions go by position.
        const actionOfCase: string[] = [];
        for (const [i, load] of loads.entries()) {
          const action = String(load.action ?? "")
            .trim()
            .toUpperCase();
          if (!ACTIONS.includes(action)) {
            return mkError(
              `loads[${i}] ("${String(load.name ?? "")}") needs "action": "G" (permanent), "Q" (imposed), "S" (snow) or "W" (wind). Example: {"name":"Q imposed","action":"Q","udl":[[2, 6]]}.`,
            );
          }
          actionOfCase.push(action);
        }
        const nodes = (args.nodes as number[][]).map((p) => [
          p[0],
          p[1],
          p[2] ?? 0,
        ]);
        // All in one vertical plane: build it planar, which also turns the
        // columns so their strong axis takes the sway.
        const outOfPlane = loads.some((load) =>
          [
            ...(Array.isArray(load.nodal_loads) ? load.nodal_loads : []).map(
              (r: unknown) => (r as unknown[])?.[3],
            ),
            ...(Array.isArray(load.point_loads) ? load.point_loads : []).map(
              (r: unknown) => (r as unknown[])?.[4],
            ),
            ...(Array.isArray(load.udl) ? load.udl : []).map((r: unknown) =>
              Array.isArray(r) && r.length === 4 ? r[3] : 0,
            ),
          ].some((z) => Number(z ?? 0) !== 0),
        );
        const planar = !outOfPlane && nodes.every((p) => p[2] === 0);
        const built = await run("build_model", {
          nodes: JSON.stringify(nodes),
          members: JSON.stringify((args.members as unknown[]).map(memberRow)),
          supports: JSON.stringify(args.supports),
          loads: JSON.stringify(
            loads.map(({ action: _action, ...rest }, i) => ({
              ...rest,
              name: String(rest.name ?? `case ${i + 1}`),
            })),
          ),
          ...(planar ? { plane: "XY" } : {}),
          ...(args.self_weight != null
            ? { self_weight: args.self_weight }
            : {}),
          ...(args.material ? { material: args.material } : {}),
          project_name: "check_frame",
        });
        if (!built.ok || typeof built.json?.model_ref !== "string") {
          return mkError(`The structure could not be built: ${built.text}`);
        }
        const ref = built.json.model_ref;
        const actions: Record<string, string> = {};
        const loadCases = (built.json.load_cases ?? []) as Array<{
          id: number;
          name: string;
        }>;
        for (const c of loadCases) {
          // The self-weight case, after the given ones, is permanent.
          actions[String(c.id)] = actionOfCase[c.id - 1] ?? "G";
        }
        const combos = await run("generate_load_combinations_ec0", {
          model_ref: ref,
          actions: JSON.stringify(actions),
          replace_existing: true,
        });
        if (!combos.ok) {
          return mkError(
            `The load combinations could not be made: ${combos.text}`,
          );
        }
        const named = (kind: string) =>
          loadCases.filter((c) => actions[String(c.id)] === kind);
        const oneAtATime = [
          oneCaseNote("snow", named("S")),
          oneCaseNote("wind", named("W")),
        ].filter(Boolean);
        const checkAdded = await run("add_unity_check", {
          model_ref: ref,
          check: JSON.stringify({
            id: "ec3",
            name: "EN 1993-1-1 steel members",
            applies_to: { type: "AllMembers" },
            limit_state: "ULS",
            spec: { Ec3Steel: {} },
          }),
        });
        if (!checkAdded.ok) {
          return mkError(
            `The steel check could not be added: ${checkAdded.text}`,
          );
        }
        const design = (args.design ?? {}) as Record<
          string,
          Record<string, unknown>
        >;
        for (const [classification, d] of Object.entries(design)) {
          const fields: Record<string, number> = {};
          if (d.held_sideways === true || d.held_sideways === "true") {
            fields.ltb_length = HELD_SIDEWAYS_LTB_LENGTH_M;
          }
          for (const key of [
            "ltb_length",
            "buckling_length_y",
            "buckling_length_z",
          ]) {
            if (d[key] != null) fields[key] = Number(d[key]);
          }
          if (!Object.keys(fields).length) {
            return mkError(
              `design["${classification}"] sets nothing: give "ltb_length" (metres between points that hold the top flange sideways) or "held_sideways": true.`,
            );
          }
          const set = await run("set_member_design", {
            model_ref: ref,
            classification,
            ...fields,
          });
          if (!set.ok) {
            return mkError(`design["${classification}"]: ${set.text}`);
          }
        }
        const checked = await run("run_unity_checks", {
          model_ref: ref,
          detail: "summary",
          result_filter: [],
        });
        if (!checked.ok || !checked.json) {
          return mkError(`The structure could not be checked: ${checked.text}`);
        }
        // What build_model and the preflight said must reach the reader: a
        // column turned the weak way or a skipped load changes every number.
        const supports = (built.json.supports ?? []) as Array<{
          nodes: number[];
          springs?: Record<string, string>;
        }>;
        const warnings = [
          // What it says of its own combinations is over: the declared actions made these.
          ...((built.json.warnings as unknown[] | undefined) ?? []).filter(
            (w) => !String(w).includes("generate_load_combinations_ec0"),
          ),
          ...oneAtATime,
          ...supports.flatMap((row) =>
            Object.entries(row.springs ?? {}).map(
              ([dof, k]) =>
                `Support at node ${row.nodes.join(", ")}: ${dof} is a spring of ${k}.`,
            ),
          ),
          ...(built.json.auto_rotation
            ? [
                `Members ${(built.json.auto_rotation as { members: number[] }).members.join(", ")} were turned 90 degrees so their strong axis takes the sway in this plane.`,
              ]
            : []),
          ...((checked.json.validation_warnings as unknown[] | undefined) ??
            []),
        ];
        return mkJson(await briefChecks(ref, checked.json, warnings));
      },
    );

    defineTool(
      "get_check_steps",
      'Show the hand calculation behind one member\'s check: every rule with its formula, the numbers put in and the result. Example: {"model_ref":"draft_…","member":15}.',
      {
        model_ref: z.string().describe("The model_ref check_frame returned."),
        member: looseNumber().describe(
          "The member number, as in check_frame's answer.",
        ),
      },
      async (args: Record<string, unknown>) => {
        const member = Number(args.member);
        if (!Number.isInteger(member)) {
          return mkError(
            'Give member as a number, e.g. {"model_ref":"draft_…","member":15}.',
          );
        }
        const checked = await run("run_unity_checks", {
          model_ref: args.model_ref,
          detail: "summary",
          result_filter: [],
        });
        if (!checked.ok || !checked.json) return mkError(checked.text);
        const rows = checkRows(checked.json);
        const row = rows.find((r) => r.entity?.member_id === member);
        if (!row) {
          const ids = rows
            .map((r) => r.entity?.member_id)
            .filter((x) => x != null);
          return mkError(
            `Member ${member} has no check result. Members with one: ${ids.join(", ")}.`,
          );
        }
        const { classOf, comboOf } = await namesOf(args.model_ref);
        const combo = Number(row.governing_combination_id);
        return mkJson({
          member,
          ...(classOf.has(member)
            ? { classification: classOf.get(member) }
            : {}),
          utilization: round3(row.utilization),
          status: row.status,
          combination: comboOf.get(combo) ?? combo,
          ...(row.message ? { note: row.message } : {}),
          steps: (row.trace ?? []).map((t) => ({
            rule: t.label,
            formula: t.formula,
            numbers: t.substituted,
            value: typeof t.value === "number" ? round3(t.value) : t.value,
          })),
        });
      },
    );

    // Writing out nodes and members is where an 8B model fails (node 7 of 6,
    // 2026-12-16); for the common shapes it gives numbers and these build them.
    const kN = (v: unknown) => (v == null ? 0 : Number(v));
    // Name each missing number on its own: one sentence listing four made an
    // 8B model resend the same call 20 times without the one it left out.
    const missingNumbers = (
      args: Record<string, unknown>,
      fields: Record<string, string>,
    ) => {
      const missing = Object.entries(fields).filter(
        ([field]) => !(kN(args[field]) > 0),
      );
      return missing.length
        ? `Missing or not a positive number: ${missing
            .map(([field, what]) => `${field} (${what})`)
            .join("; ")}.`
        : null;
    };
    const caseLoads = (
      per: Record<string, unknown>,
      onto: Array<[number, number]>,
    ) =>
      (
        [
          ["G", "permanent", per.permanent],
          ["Q", "imposed", per.imposed],
          ["S", "snow", per.snow],
        ] as const
      )
        .filter(([, , w]) => kN(w) !== 0)
        .map(([action, name, w]) => ({
          name,
          action,
          udl: onto.map(([member, share]) => [member, kN(w) * share]),
        }));

    defineTool(
      "check_portal_frame",
      'Check a steel portal frame in one call from its sizes: columns fixed or pinned at the base, beams rigidly connected, the same line loads on every beam. Answers like check_frame. Example: {"bays":2,"bay_width_m":6,"height_m":4,"column_section":"HEA200","beam_section":"IPE300","permanent_kN_m":2,"imposed_kN_m":6,"beams_held_sideways":true}',
      {
        bays: looseNumber().describe("Number of bays (default 1)."),
        bay_width_m: looseNumber().describe("Width of one bay, m."),
        height_m: looseNumber().describe("Column height, m."),
        column_section: z.string().describe('e.g. "HEA200".'),
        beam_section: z.string().describe('e.g. "IPE300".'),
        base: looseText().describe('"fixed" (default) or "pinned".'),
        permanent_kN_m: looseNumber().describe(
          "Permanent line load on every beam, kN/m, characteristic.",
        ),
        imposed_kN_m: looseNumber().describe(
          "Imposed line load on every beam, kN/m, characteristic.",
        ),
        snow_kN_m: looseNumber().describe("Snow on every beam, kN/m."),
        wind_kN: looseNumber().describe(
          "Horizontal wind force at the top of the first column, kN.",
        ),
        beams_held_sideways: looseBoolean().describe(
          "true when the roof holds the beams sideways all along.",
        ),
        self_weight: looseBoolean().describe(
          "true adds the steel's own weight (default false).",
        ),
        material: looseText().describe('Default "steel_S355".'),
      },
      async (args: Record<string, unknown>) => {
        const bays = Math.round(kN(args.bays ?? 1));
        const w = kN(args.bay_width_m);
        const h = kN(args.height_m);
        const missing = missingNumbers(args, {
          bay_width_m: "width of one bay, m",
          height_m: "column height, m",
        });
        if (missing) {
          return mkError(
            `${missing} Example: {"bays":2,"bay_width_m":6,"height_m":4,...}.`,
          );
        }
        if (!(bays >= 1 && bays <= 20)) {
          return mkError("bays is a whole number from 1 to 20.");
        }
        const nodes: number[][] = [];
        for (let i = 0; i <= bays; i++) {
          nodes.push([i * w, 0, 0], [i * w, h, 0]); // node 2i+1 base, 2i+2 top
        }
        const columns = Array.from({ length: bays + 1 }, (_, i) => [
          2 * i + 1,
          2 * i + 2,
          args.column_section,
          { classification: "column" },
        ]);
        const beams = Array.from({ length: bays }, (_, i) => [
          2 * i + 2,
          2 * i + 4,
          args.beam_section,
          { classification: "beam" },
        ]);
        const base = String(args.base ?? "fixed").toLowerCase();
        const supports: Record<string, string> = {};
        for (let i = 0; i <= bays; i++) {
          supports[String(2 * i + 1)] = base === "pinned" ? "pinned" : "fixed";
        }
        const onBeams = beams.map(
          (_, i) => [bays + 2 + i, 1] as [number, number],
        );
        const loads: Array<Record<string, unknown>> = caseLoads(
          {
            permanent: args.permanent_kN_m,
            imposed: args.imposed_kN_m,
            snow: args.snow_kN_m,
          },
          onBeams,
        );
        if (kN(args.wind_kN) !== 0) {
          loads.push({
            name: "wind",
            action: "W",
            nodal_loads: [[2, kN(args.wind_kN), 0, 0]],
          });
        }
        return handlers.check_frame({
          nodes,
          members: [...columns, ...beams],
          supports,
          loads,
          self_weight: args.self_weight ?? false,
          ...(args.material ? { material: args.material } : {}),
          ...(args.beams_held_sideways
            ? { design: { beam: { held_sideways: true } } }
            : {}),
        });
      },
    );

    defineTool(
      "check_platform",
      'Check a steel platform or mezzanine in one call from its sizes: four corner columns, main beams along the length, edge beams across the ends, floor beams across at a spacing, pinned to the main beams. Answers like check_frame. Example: {"length_m":6,"width_m":4,"height_m":2.5,"floor_beam_spacing_m":1.5,"column_section":"HEA160","main_beam_section":"IPE240","floor_beam_section":"IPE160","permanent_kN_m2":0.5,"imposed_kN_m2":5,"self_weight":true,"beams_held_every_m":0.5}',
      {
        length_m: looseNumber().describe("Length, along the main beams, m."),
        width_m: looseNumber().describe("Width, along the floor beams, m."),
        height_m: looseNumber().describe("Deck height, m."),
        floor_beam_spacing_m: looseNumber().describe(
          "Distance between floor beams along the length, m.",
        ),
        floor_beams: looseNumber().describe(
          "Or the number of floor beams between the ends, evenly spaced.",
        ),
        column_section: z.string().describe('e.g. "HEA160".'),
        main_beam_section: z.string().describe('e.g. "IPE240".'),
        floor_beam_section: z.string().describe('e.g. "IPE160".'),
        edge_beam_section: looseText().describe(
          "Default: the floor beam section.",
        ),
        base: looseText().describe('"fixed" (default) or "pinned".'),
        main_beam_joints: looseText().describe(
          '"rigid" (default) or "pinned" to the columns.',
        ),
        permanent_kN_m2: looseNumber().describe(
          "Permanent deck load (grating), kN/m2.",
        ),
        imposed_kN_m2: looseNumber().describe("Imposed load, kN/m2."),
        self_weight: looseBoolean().describe(
          "true adds the steel's own weight (default false).",
        ),
        beams_held_every_m: looseNumber().describe(
          "The deck holds the beams' top flanges sideways every this many m.",
        ),
        material: looseText().describe('Default "steel_S355".'),
      },
      async (args: Record<string, unknown>) => {
        const L = kN(args.length_m);
        const W = kN(args.width_m);
        const count = Math.round(kN(args.floor_beams));
        const spacing =
          kN(args.floor_beam_spacing_m) || (count > 0 ? L / (count + 1) : 0);
        const missing = missingNumbers(
          { ...args, floor_beam_spacing_m: spacing },
          {
            length_m: "length along the main beams, m",
            width_m: "width along the floor beams, m",
            height_m: "deck height, m",
            floor_beam_spacing_m:
              "distance between floor beams, m; or give floor_beams, their number",
          },
        );
        if (missing) {
          return mkError(
            `${missing} Example: {"length_m":6,"width_m":4,"height_m":2.5,"floor_beam_spacing_m":1.5,...}.`,
          );
        }
        if (spacing > L) {
          return mkError(
            "floor_beam_spacing_m is more than length_m: give the distance between two floor beams.",
          );
        }
        const panels = Math.max(1, Math.round(L / spacing));
        if (panels > 40) {
          return mkError("At most 40 floor-beam spaces along the length.");
        }
        const s = L / panels;
        // Nodes: 1-4 the column bases, then the deck along z = 0 and z = W.
        const nodes: number[][] = [
          [0, 0, 0],
          [L, 0, 0],
          [0, 0, W],
          [L, 0, W],
        ];
        const near = (k: number) => 5 + k;
        const far = (k: number) => 6 + panels + k;
        const H = kN(args.height_m);
        for (let k = 0; k <= panels; k++) nodes.push([k * s, H, 0]);
        for (let k = 0; k <= panels; k++) nodes.push([k * s, H, W]);
        const pinnedJoints =
          String(args.main_beam_joints ?? "rigid").toLowerCase() === "pinned";
        const col = { classification: "column", rotation_angle: 90 };
        const members: unknown[][] = [
          [1, near(0), args.column_section, col],
          [2, near(panels), args.column_section, col],
          [3, far(0), args.column_section, col],
          [4, far(panels), args.column_section, col],
        ];
        const mainOpts = (k: number) => ({
          classification: "main beam",
          ...(pinnedJoints && (k === 0 || k === panels - 1)
            ? { hinge: panels === 1 ? "both" : k === 0 ? "start" : "end" }
            : {}),
        });
        for (const row of [near, far]) {
          for (let k = 0; k < panels; k++) {
            members.push([
              row(k),
              row(k + 1),
              args.main_beam_section,
              mainOpts(k),
            ]);
          }
        }
        const edgeSection = args.edge_beam_section ?? args.floor_beam_section;
        const edgeFirst = members.length + 1;
        for (const k of [0, panels]) {
          members.push([
            near(k),
            far(k),
            edgeSection,
            {
              classification: "edge beam",
              ...(pinnedJoints ? { hinge: "both" } : {}),
            },
          ]);
        }
        const floorFirst = members.length + 1;
        for (let k = 1; k < panels; k++) {
          members.push([
            near(k),
            far(k),
            args.floor_beam_section,
            { classification: "floor beam", hinge: "both" },
          ]);
        }
        // Each floor beam carries one spacing of deck, each edge beam half.
        const onto: Array<[number, number]> = [
          [edgeFirst, s / 2],
          [edgeFirst + 1, s / 2],
          ...Array.from(
            { length: panels - 1 },
            (_, i) => [floorFirst + i, s] as [number, number],
          ),
        ];
        const loads = caseLoads(
          { permanent: args.permanent_kN_m2, imposed: args.imposed_kN_m2 },
          onto,
        );
        const held = kN(args.beams_held_every_m);
        // A base plate holds its column against twisting, pinned or not.
        const base =
          String(args.base ?? "fixed").toLowerCase() === "pinned"
            ? { X: "fixed", Y: "fixed", Z: "fixed", RY: "fixed" }
            : "fixed";
        return handlers.check_frame({
          nodes,
          members,
          supports: { "1": base, "2": base, "3": base, "4": base },
          loads,
          self_weight: args.self_weight ?? false,
          ...(args.material ? { material: args.material } : {}),
          ...(held > 0
            ? {
                design: Object.fromEntries(
                  [
                    "main beam",
                    "edge beam",
                    ...(panels > 1 ? ["floor beam"] : []),
                  ].map((c) => [c, { ltb_length: held }]),
                ),
              }
            : {}),
        });
      },
    );
  }

  // ── Resources ──────────────────────────────────────────────────────────
  //
  // Additive, not a replacement for the tools: many MCP clients only surface
  // tools, so list_sections / get_schema stay the primary path. But a client
  // that does support resources can browse the section catalogue and the schema
  // without spending a tool call, and registering a template with a `complete`
  // callback is what gives users autocomplete on section names.
  const jsonResource = (uri: string, data: unknown) => ({
    contents: [
      { uri, mimeType: "application/json", text: JSON.stringify(data) },
    ],
  });

  s.registerResource(
    "schema-index",
    "fers://schema",
    {
      title: "FERS model schema index",
      description:
        "The roots of the FERS input contract, with a one-line description of each. Read fers://schema/{root} for a full schema.",
      mimeType: "application/json",
    },
    async (uri: URL) => jsonResource(uri.href, getSchemaIndex()),
  );

  s.registerResource(
    "schema",
    new ResourceTemplate("fers://schema/{root}", {
      list: undefined,
      complete: {
        root: (value: string) =>
          listSchemaNames()
            .filter((n) => n.toLowerCase().startsWith(value.toLowerCase()))
            .slice(0, 100),
      },
    }),
    {
      title: "FERS schema",
      description:
        "The JSON Schema for one part of the FERS contract, plus everything it references.",
      mimeType: "application/json",
    },
    async (uri: URL, { root }: { root: string }) => {
      const res = getSchema(Array.isArray(root) ? root[0] : root);
      if (!res.ok) throw new Error(res.error);
      return jsonResource(uri.href, res.schema);
    },
  );

  s.registerResource(
    "sections",
    new ResourceTemplate("fers://sections/{name}", {
      list: async () => ({
        resources: librarySectionNames().map((n) => ({
          uri: `fers://sections/${encodeURIComponent(n)}`,
          name: n,
          mimeType: "application/json",
        })),
      }),
      complete: {
        name: (value: string) => {
          const needle = value.toUpperCase().replace(/\s+/g, "");
          return librarySectionNames()
            .filter((n) =>
              n.toUpperCase().replace(/\s+/g, "").startsWith(needle),
            )
            .slice(0, 100);
        },
      },
    }),
    {
      title: "Steel section",
      description:
        "Properties of one named library steel section, in SI units.",
      mimeType: "application/json",
    },
    async (uri: URL, { name }: { name: string }) => {
      const key = decodeURIComponent(Array.isArray(name) ? name[0] : name);
      const geom = getLibrarySection(key);
      if (!geom) throw new Error(`Unknown section "${key}".`);
      return jsonResource(uri.href, { name: key, ...geom });
    },
  );

  s.registerResource(
    "templates",
    new ResourceTemplate("fers://templates/{name}", {
      list: async () => ({
        resources: TEMPLATES.map((t) => ({
          uri: `fers://templates/${t.name}`,
          name: t.name,
          description: t.description,
          mimeType: "application/json",
        })),
      }),
      complete: {
        name: (value: string) =>
          TEMPLATES.map((t) => t.name).filter((n) => n.startsWith(value)),
      },
    }),
    {
      title: "Starter model",
      description: "A complete worked FERS model, ready to adapt and solve.",
      mimeType: "application/json",
    },
    async (uri: URL, { name }: { name: string }) => {
      const key = Array.isArray(name) ? name[0] : name;
      const t = TEMPLATES.find((x) => x.name === key);
      if (!t) throw new Error(`Unknown template "${key}".`);
      return {
        contents: [
          {
            uri: uri.href,
            mimeType: "application/json",
            text: loadTemplate(t.filename),
          },
        ],
      };
    },
  );

  // ── Prompts ────────────────────────────────────────────────────────────
  // Clients surface these as ready-made starting points ("slash commands").
  // They encode the tool ORDER, which is the part an agent most often gets
  // wrong — particularly that checks evaluate over combinations, not cases.
  const prompt = (
    name: string,
    title: string,
    description: string,
    argsSchema: Record<string, z.ZodTypeAny>,
    render: (args: Record<string, string>) => string,
  ) =>
    s.registerPrompt(
      name,
      { title, description, argsSchema },
      (args: Record<string, string>) => ({
        messages: [
          { role: "user", content: { type: "text", text: render(args) } },
        ],
      }),
    );

  prompt(
    "check_a_steel_beam",
    "Check a steel beam to Eurocode 3",
    "Size or verify a steel beam to EN 1993-1-1, with the full utilization breakdown.",
    {
      span: z.string().describe("Span, e.g. '6 m'"),
      section: z.string().describe("Section, e.g. 'IPE300'"),
      load: z.string().describe("Load, e.g. '12 kN/m'"),
    },
    (a) =>
      `Check a ${a.span} ${a.section} beam carrying ${a.load} to EN 1993-1-1 using FERS.\n\n` +
      `Use check_beam. If the section name is not recognised, call list_sections to find the right spelling. ` +
      `Report the governing utilization and the per-rule breakdown (bending, shear, combined N+M, lateral-torsional buckling), ` +
      `and say explicitly whether LTB was evaluated — if the compression flange is restrained say so and re-run with restrained=true.`,
  );

  prompt(
    "run_a_buckling_check",
    "Find the critical load factor (alpha_cr)",
    "Run a linear buckling analysis on a frame and interpret alpha_cr against EN 1993-1-1 §5.2.1.",
    { description: z.string().describe("The structure, in your own words") },
    (a) =>
      `Using FERS, find the elastic critical load factor alpha_cr for: ${a.description}\n\n` +
      `Build the model (create_frame, build_model or get_template), make sure it has at least one load combination, ` +
      `then call set_analysis with a buckling block referencing that combination and elements_per_member 4, for a flat frame also options {"dimensionality":"2D"}, and solve_model. ` +
      `Report alpha_cr per mode (buckling.modes[].alpha_cr in the solve answer) and say what it implies: ` +
      `EN 1993-1-1 §5.2.1 allows first-order analysis when alpha_cr >= 10, otherwise second-order effects must be accounted for.`,
  );

  prompt(
    "check_deflection_sls",
    "Check a serviceability deflection limit",
    "Verify a deflection against an SLS limit such as span/250, with the combination set up correctly.",
    {
      description: z.string().describe("The structure and its loading"),
      limit: z.string().describe("Deflection limit, e.g. 'span/250'"),
    },
    (a) =>
      `Using FERS, check the deflection of: ${a.description}\nAgainst the limit: ${a.limit}\n\n` +
      `Build the model, then add an SLS load combination with add_load_combination and limit_state:"SLS". ` +
      `This matters: unity checks envelope over COMBINATIONS, and a combination with a null limit_state makes an SLS check ` +
      `return an empty result that looks like a pass. Add the deflection check with add_unity_check (call get_check_schema first) ` +
      `and run run_unity_checks. Report the actual deflection, the limit, and the utilization.`,
  );

  prompt(
    "model_a_structure",
    "Model and solve a structure from a description",
    "Build an arbitrary structure in FERS from a plain-language description and solve it.",
    { description: z.string().describe("The structure, in your own words") },
    (a) =>
      `Model this in FERS and solve it: ${a.description}\n\n` +
      `Do not guess the JSON format — call get_schema first for anything you are unsure of, and list_sections for section names. ` +
      `Build the geometry, add load cases and at least one load combination (with a limit_state), then run validate_model — it is free — ` +
      `and fix anything it reports before solving. Solve with detail:"summary" first and only ask for more if you need it. ` +
      `Read the answer's \`verdict\` before quoting a number: an under-restrained model comes back with usable false and the reason mechanism, and its numbers are not an answer.`,
  );

  prompt(
    "model_from_a_drawing",
    "Model and solve a structure from a drawing",
    "Build the structure on a drawing, sketch, scan or old calculation report you attach, with a list of what was read from it and what was assumed.",
    {
      drawing: z
        .string()
        .describe(
          "Which drawing and what you want from it, e.g. 'the attached PDF, the frame on gridline 3: sway and reactions'",
        ),
    },
    (a) => drawingRecipe(a.drawing),
  );

  prompt(
    "structural_calculation",
    "Make a checked structural calculation",
    "The whole routine: what was read and what was assumed, model, solve, a stop on a result that may not be used, one independent check, the code check, and a calculation note for the engineer to confirm.",
    {
      brief: z
        .string()
        .describe(
          "What to calculate, in your own words: the structure, the loads, what you need to know",
        ),
    },
    (a) => structuralCalculation(a.brief),
  );

  return server;
}
