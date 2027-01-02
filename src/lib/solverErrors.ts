import {
  FREE_MEMBER_LIMIT,
  isFreeLimit,
  limitOfError,
  type OverLimit,
} from "~/lib/limits";
import type { SolveFailure } from "~/lib/solveFailures";
import type { SolidFaceSize } from "~/types";

/**
 * Shared classification of solver failures into actionable, human messages.
 * Single source for the main editor, the read-only viewers and the free 2D
 * calculator, so a solver panic or validation error never surfaces as a raw
 * engine string in one place while another shows a friendly one.
 */

export type SolverErrorKind =
  | "limit"
  | "input"
  | "solve"
  | "trap"
  | "timeout"
  | "stale-deploy";

/** Larger elements with which a solid stays within a limit, in the model's length unit. */
export interface SolidFits {
  body: number;
  size: number;
  /** Where its faces have sizes of their own that have to grow as well. */
  faceSizes: SolidFaceSize[];
  /** How many elements there are then. */
  elements: number;
}

/** One rewritten validation problem: English default plus its i18next key. */
export interface SolverErrorHint {
  key: string;
  text: string;
}

export interface ClassifiedSolverError {
  kind: SolverErrorKind;
  /** Human message in English, safe to show as-is in a snackbar. */
  message: string;
  /**
   * i18next key for `message`, or null when the text is dynamic (raw engine or
   * solver-client wording) and can only be shown verbatim. This module is pure
   * (no React), so components render
   * `key ? t(key, message, messageParams) : message` — calling i18next.t()
   * here would freeze the text to whichever language loaded first.
   */
  messageKey: string | null;
  /** Interpolation values for `messageKey`. */
  messageParams?: Record<string, string | number>;
  /**
   * Individual validation problems behind an "input problems" message, each
   * translatable on its own. Components join `t(h.key, h.text)` with "; " and
   * pass the result as the `problems` interpolation value.
   */
  hints?: SolverErrorHint[];
  /**
   * True when the failure was a WASM trap (engine panic): the instance is
   * poisoned and the caller must resetSolver() before the next attempt.
   */
  fatalTrap: boolean;
  /**
   * On a "limit" error: the limit hit is the free tier's, so a paid plan
   * lifts it. False when a paid plan ran into its own limit, where offering
   * the plan the user already has helps nobody.
   */
  upgradeHelps?: boolean;
  /** On a limit of solid elements, with `fits` where a size stays within it. */
  solids?: { fits?: SolidFits };
}

/** Rewrites of common engine validation lines into actionable instructions. */
const VALIDATION_REWRITES: Array<{
  test: RegExp;
  rewrite: string;
  key: string;
}> = [
  {
    test: /references missing nodal support/i,
    key: "solverError.hint.missingNodalSupport",
    rewrite:
      "a node references a support that no longer exists — open Structure → Nodes and re-assign or clear its Nodal Support",
  },
  {
    test: /solid body [^;]*? references missing material/i,
    key: "solverError.hint.solidMaterial",
    rewrite:
      "a solid has a material that no longer exists — choose its material under Structure → Solids",
  },
  {
    test: /(?<!solid body [^;]*?)references missing (section|material)/i,
    key: "solverError.hint.missingSectionOrMaterial",
    rewrite:
      "a member references a section or material that no longer exists — check Structure → Members and Sections",
  },
  {
    test: /references missing node/i,
    key: "solverError.hint.missingNode",
    rewrite:
      "a member references a node that no longer exists — check Structure → Members",
  },
];

/**
 * What engine 0.2.158 refuses of a seismic analysis: most of it in a model that
 * names no `directions`, as an imported file may. The named groups are the
 * values in the text.
 */
const SEISMIC_REFUSALS: Array<{ test: RegExp; key: string }> = [
  {
    test: /directions is left out, and nothing bears out which axes are horizontal/,
    key: "solverError.seismicWhichWayUp",
  },
  {
    test: /directions is left out, and .*lies along no global axis/,
    key: "solverError.seismicGravityAslant",
  },
  {
    test: /directions is left out, and nothing in the model can move along \[(?<axes>[XYZ, ]+)\]/,
    key: "solverError.seismicNothingMoves",
  },
  {
    test: /directions is left out, and Z has another spectrum than (?<other>[XY])/,
    key: "solverError.seismicSpectrumZ",
  },
  {
    test: /seismic mass source of load case (?<loadCase>\d+) has psi = (?<factor>-[\d.]+)/,
    key: "solverError.seismicNegativeFactor",
  },
];

/** What a time history is refused for most, in the same way. */
const TIME_HISTORY_REFUSALS: Array<{ test: RegExp; key: string }> = [
  {
    test: /The model has no mass to shake/,
    key: "solverError.timeHistoryNoMass",
  },
  {
    test: /no mass of the model can move along (?<axis>[XYZ])\b/,
    key: "solverError.timeHistoryNothingMoves",
  },
  {
    test: /The model has cables \(members (?<members>[^)]+)\)/,
    key: "solverError.timeHistoryCables",
  },
  {
    test: /has a point load between its ends: member\(s\) (?<members>.+?)\. With no bending/,
    key: "solverError.timeHistoryTrussLoad",
  },
  {
    test: /The structure does not stand under analysis\.time_history\./,
    key: "solverError.timeHistoryPastBuckling",
  },
  {
    test: /the ground motions do not all shake the model along the same axes/,
    key: "solverError.timeHistoryMeanAxes",
  },
  {
    test: /ground_motions, number (?<number>\d+), has none of x, y and z/,
    key: "solverError.timeHistoryStillMotion",
  },
  {
    test: /time_history\.damping is a ratio, .*: (?<value>\S+) is not from/,
    key: "solverError.timeHistoryDamping",
  },
];

/** What a solid body is refused for most, in the same way. */
const SOLID_REFUSALS: Array<{ test: RegExp; key: string }> = [
  {
    test: /supports of solid body (?<id>\d+).* do not hold it: it can still slide in every direction/,
    key: "solverError.solidLoose",
  },
  {
    test: /supports of solid body (?<id>\d+).* do not hold it: it can still slide along (?<way>.+)/,
    key: "solverError.solidSlides",
  },
  {
    test: /supports of solid body (?<id>\d+).* do not hold it: it can still turn/,
    key: "solverError.solidTurns",
  },
  {
    test: /a model with solid bodies takes no members/,
    key: "solverError.solidWithMembers",
  },
  {
    test: /a model with solid bodies takes no plates/,
    key: "solverError.solidWithPlates",
  },
  {
    test: /solid body (?<a>\d+)\b.* and solid body (?<b>\d+)\b.* meet at/,
    key: "solverError.solidsMeet",
  },
  {
    test: /analysis\.\w+ does not take solid bodies/,
    key: "solverError.solidAnalysis",
  },
  {
    test: /a pin presses square to the wall of its hole, and (?<part>\d+) % of its force/,
    key: "solverError.solidPinAslant",
  },
  {
    test: /The equations of solid body (?<id>\d+).* take (?<memory>[\d.]+) GB of memory/,
    key: "solverError.solidMemory",
  },
];

/** "0.009 on face 8, 0.004 on faces 3 and 4": a number of the next size is no face. */
const SIZE_ON_FACES = /(\S+) on faces? ((?:\d+(?![\d.e]| on )(?:, | and )?)+)/g;

function sizesThatFit(message: string): SolidFits | undefined {
  const [, body, size, onFaces = "", elements] =
    /solid body (\d+).*\. At size (\S+?)(?:, and (.+),)? there are (\d+)/.exec(
      message,
    ) ?? [];
  if (!body) return undefined;
  return {
    body: Number(body),
    size: Number(size),
    faceSizes: [...onFaces.matchAll(SIZE_ON_FACES)].map(([, at, faces]) => ({
      faces: faces!.match(/\d+/g)!.map(Number),
      size: Number(at),
    })),
    elements: Number(elements),
  };
}

function overSolidLimit(
  message: string,
  hit: OverLimit,
): ClassifiedSolverError {
  const upgradeHelps = isFreeLimit(hit);
  const fits = sizesThatFit(message);
  const shown = (n: number) => n.toLocaleString("en-US");
  const [count, limit] = [shown(hit.count), shown(hit.max)];
  const over = {
    kind: "limit",
    fatalTrap: false,
    upgradeHelps,
    solids: { fits },
  } as const;
  if (fits)
    return {
      ...over,
      messageKey: upgradeHelps
        ? "solverError.limitSolids"
        : "solverError.limitPlanSolids",
      messageParams: { count, limit },
      message: upgradeHelps
        ? `At this size there are about ${count} elements, and the free tier calculates up to ${limit}. Larger elements fit, with stresses that are less exact.`
        : `At this size there are about ${count} elements, and your plan calculates up to ${limit}. Use larger elements, or contact us about a larger plan.`,
    };
  if (/the bodies before it have/.test(message))
    return {
      ...over,
      messageKey: "solverError.limitSolidsTogether",
      messageParams: { count, limit },
      message: `Together the solids have about ${count} elements, and the limit is ${limit}. Each solid is calculated by itself, so put them in models of their own: the results stay the same.`,
    };
  const least = /It takes about (\d+) elements at least/.exec(message)?.[1];
  const most = shown(Number(least ?? hit.count));
  return {
    ...over,
    messageKey: "solverError.limitSolidsLeast",
    messageParams: { least: most, limit },
    message: `However large its elements are, this solid takes about ${most} of them, and the limit is ${limit}. Small roundings and holes take the most: leave out those that carry no load.`,
  };
}

/**
 * `model.nodes`: the solved model's node count, named in an out-of-memory
 * message. Leave it out when the engine meshes plate surfaces, which adds
 * nodes the document does not hold.
 */
export function classifySolverError(
  err: unknown,
  model?: { nodes?: number },
): ClassifiedSolverError {
  const code = (err as { code?: string })?.code ?? "";
  const message = err instanceof Error ? err.message : String(err ?? "");
  const lower = message.toLowerCase();

  const fatalTrap =
    lower.includes("unreachable") ||
    lower.includes("runtimeerror") ||
    lower.includes("recursion") ||
    lower.includes("memory access") ||
    lower.includes("out of bounds");

  // The engine trapped for want of memory (wasmSolver's codingMemoryTraps). It
  // is the model's size, so the generic trap's support hint would mislead.
  if (code === "OutOfMemory") {
    const advice =
      "It is too large to calculate in the browser: use a coarser mesh or fewer nodes, then calculate again.";
    if (model?.nodes) {
      return {
        kind: "trap",
        fatalTrap: true,
        messageKey: "solverError.outOfMemoryNodes",
        // A number: the translations format it for their own locale.
        messageParams: { nodes: model.nodes },
        message: `The solver ran out of memory on this model (${model.nodes.toLocaleString("en-US")} nodes) and was reset. ${advice}`,
      };
    }
    return {
      kind: "trap",
      fatalTrap: true,
      messageKey: "solverError.outOfMemory",
      message: `The solver ran out of memory on this model and was reset. ${advice}`,
    };
  }

  // Solve watchdog fired: the worker was still grinding and has been torn
  // down (fatalTrap → the caller re-initialises a fresh one).
  if (code === "Timeout") {
    return {
      kind: "timeout",
      fatalTrap: true,
      // A supplied message carries the concrete watchdog budget (solverClient)
      // and is dynamic — only the generic fallback is translatable.
      messageKey: message ? null : "solverError.timeout",
      message:
        message ||
        "The calculation took too long and was stopped. Try a first-order run, fewer load combinations, or a smaller model.",
    };
  }

  // The chunk/WASM assets for this build were pruned by a newer deployment —
  // an open tab can no longer lazy-load the solver. Only a reload helps.
  if (
    code === "StaleDeployment" ||
    /chunkloaderror|loading chunk|failed to fetch dynamically imported module|importing a module script failed/i.test(
      lower,
    )
  ) {
    return {
      kind: "stale-deploy",
      fatalTrap: false,
      messageKey: "solverError.staleDeploy",
      message:
        "A new version of FERS Cloud was deployed while this tab was open. Reload the page to continue — your model is kept.",
    };
  }

  // solverClient gave up waiting for the solver. As above, it says nothing of
  // the model and a reload is what helps.
  if (code === "NotLoaded") {
    return {
      kind: "stale-deploy",
      fatalTrap: false,
      messageKey: "solverError.notLoaded",
      message:
        "The solver did not load. Check your internet connection and reload the page — your model is kept.",
    };
  }

  if (code === "LimitExceeded" || /exceeds allowed maximum/i.test(message)) {
    // The engine names the limit it applied ("... exceeds allowed maximum of
    // 10000"), which is the plan the solve really ran on.
    const hit = limitOfError(message);
    const limit = hit?.max ?? FREE_MEMBER_LIMIT;
    if (hit?.of === "solid elements") return overSolidLimit(message, hit);
    const plates = hit?.of === "plate elements";
    if (limit > FREE_MEMBER_LIMIT) {
      const shown = limit.toLocaleString("en-US");
      return {
        kind: "limit",
        fatalTrap: false,
        upgradeHelps: false,
        messageKey: plates
          ? "solverError.limitPlanPlates"
          : "solverError.limitPlan",
        messageParams: { limit: shown },
        message: plates
          ? `This model exceeds your plan's limit of ${shown} plate elements. Use a coarser mesh, or contact us about a larger plan.`
          : `This model exceeds your plan's limit of ${shown} members. Contact us about a larger plan.`,
      };
    }
    return {
      kind: "limit",
      fatalTrap: false,
      upgradeHelps: true,
      messageKey: plates ? "solverError.limitPlates" : "solverError.limit",
      messageParams: { limit },
      message: plates
        ? `This model exceeds the free-tier limit of ${limit} plate elements. Use a coarser mesh, or upgrade.`
        : `This model exceeds the free-tier limit of ${limit} members.`,
    };
  }

  if (code === "InvalidJson") {
    return {
      kind: "input",
      fatalTrap: false,
      messageKey: "solverError.invalidJson",
      message:
        "The model could not be read — check your supports and loads, then try again.",
    };
  }

  // Engine 0.2.59 refuses a solve whose connector linearization never settles, and
  // names the connector rather than only the load step. That name is the whole
  // value of the message — a model can have dozens of hinges and the fix is always
  // to one diagram — so it is lifted out and kept, and the rest is replaced with
  // what it means.
  const connector = /connector on member (\d+) \((start|end), (m[xyz])\)/i.exec(
    message,
  );
  if (connector) {
    const [, member, end, axis] = connector;
    return {
      kind: "input",
      fatalTrap: false,
      messageKey: "solverError.hingeNotSettled",
      messageParams: { member, end, axis },
      message:
        `The moment-rotation connector on member ${member} (${end}, ${axis}) has no ` +
        `equilibrium at this load — its stiffness keeps moving between iterations, so ` +
        `there is no state the structure can hold. A steep first segment followed by a ` +
        `near-flat plateau is the usual cause; check that diagram, or reduce the load.`,
    };
  }

  // Engine 0.2.153 refuses a seismic analysis when none of the load in its mass
  // sources acts along gravity: a model drawn with Z up that says nothing of it.
  // `message` also reaches AI agents, who set the field in the model; the
  // translated text names the editor's setting instead.
  if (/no seismic mass source has a net load along/i.test(message)) {
    return {
      kind: "input",
      fatalTrap: false,
      messageKey: "solverError.seismicMassOffGravity",
      message:
        "No load of the seismic mass sources acts along the gravity direction, so none of it would count as mass. In a model drawn with Z up, set analysis.options.gravity_direction to [0, 0, -1] (in the editor: Calculation settings, Gravity direction, Z up). A load that is no weight does not belong in a mass source.",
    };
  }

  // `message` stays the engine's: it names the fields of the model and what to
  // give, for the AI agents it reaches.
  for (const { test, key } of [
    ...SEISMIC_REFUSALS,
    ...TIME_HISTORY_REFUSALS,
    ...SOLID_REFUSALS,
  ]) {
    const found = test.exec(message);
    if (!found) continue;
    return {
      kind: "input",
      fatalTrap: false,
      messageKey: key,
      messageParams: {
        ...found.groups,
        // "X and Z": that word is English in every language.
        ...(found.groups?.way && {
          way: found.groups.way.replace(" and ", ", "),
        }),
      },
      message,
    };
  }

  // Whatever else stops a time history is said with the node or the member it is
  // at, which the text for an unstable structure further down would lose.
  if (/^Time-history analysis error: /.test(message) && !fatalTrap) {
    return { kind: "solve", fatalTrap: false, messageKey: null, message };
  }

  if (/validation failed/i.test(message)) {
    const hints: SolverErrorHint[] = Array.from(
      new Map(
        VALIDATION_REWRITES.filter((r) => r.test.test(message)).map((r) => [
          r.rewrite,
          { key: r.key, text: r.rewrite },
        ]),
      ).values(),
    );
    if (hints.length === 0) {
      // Unrecognized validation detail — keep the engine's list, it names the
      // offending entities (and is not translatable).
      return {
        kind: "input",
        fatalTrap: false,
        messageKey: null,
        message,
      };
    }
    const problems = hints.map((h) => h.text).join("; ");
    return {
      kind: "input",
      fatalTrap: false,
      messageKey: "solverError.inputProblems",
      messageParams: { problems },
      hints,
      message: `The model has input problems: ${problems}.`,
    };
  }

  if (/singular|unstable|positive.definite/i.test(message)) {
    const modal = /modal|eigen/i.test(message);
    return modal
      ? {
          kind: "solve",
          fatalTrap: false,
          messageKey: "solverError.unstableModal",
          message:
            "Modal analysis couldn't run — the structure looks unstable or insufficiently supported (its stiffness matrix is not positive definite). Check the supports and that every part is connected.",
        }
      : {
          kind: "solve",
          fatalTrap: false,
          messageKey: "solverError.unstable",
          message:
            "The structure couldn't be solved — it looks unstable or insufficiently supported. Check the supports and that every part is connected.",
        };
  }

  if (fatalTrap) {
    return {
      kind: "trap",
      fatalTrap: true,
      messageKey: "solverError.trap",
      message:
        "The solver hit an unexpected error on this model and was reset. Make sure every part is connected to a support, then calculate again.",
    };
  }

  return {
    kind: "solve",
    fatalTrap: false,
    // A raw engine message is dynamic; only the generic fallback is keyed.
    messageKey: message ? null : "solverError.failed",
    message: message || "Calculation failed.",
  };
}

/**
 * Why a calculation failed, from a fixed list, for the counts. "solve" alone
 * mixes an unstable model with raw engine text, and the engine's text itself
 * is not a bounded key.
 */
export function solveFailureReason(e: ClassifiedSolverError): SolveFailure {
  if (e.kind !== "solve") return e.kind;
  if (e.messageKey === "solverError.unstable") return "unstable";
  if (e.messageKey === "solverError.unstableModal") return "modal-unstable";
  return "engine";
}

/** Umami keeps event properties up to 500 characters; a cause fits in far fewer. */
const FAILURE_DETAIL_MAX = 120;

/**
 * What the visitor was shown, for the analytics event: the message key when the
 * failure was rewritten, else the engine's own wording with numbers as "#" and
 * quoted names as "…". That keeps ids and typed names out, and counts the same
 * failure on another member as one.
 */
export function solveFailureDetail(e: ClassifiedSolverError): string {
  if (e.messageKey) {
    return [e.messageKey, ...(e.hints ?? []).map((h) => h.key)].join(" ");
  }
  return e.message
    .replace(/(^|[\s(:,=])(['"`])[^'"`\n]*\2(?=$|[\s).,:;])/g, "$1…")
    .replace(/\d+(?:[.,]\d+)*(?:e[-+]?\d+)?/gi, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, FAILURE_DETAIL_MAX);
}
