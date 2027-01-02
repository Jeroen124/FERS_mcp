// src/lib/resultVerdict.ts
//
// May the numbers of a solve be reported? One rule for every reader of a
// solve: the connector's answers, the share card, the Studio assistant.
//
// It follows the `fers` command's exit codes (FERS_core cli.py: 4 do not use,
// 6 a check fails, 5 nothing decided), and differs in two places until the
// command follows: a check that read nothing or reads zero is undecided here,
// and a load case that fails alone does not stop a model with one-way parts.
//
// Pure, no imports: the share page and the in-chat card load this file.

type Rec = Record<string, unknown>;

/**
 * The Studio keeps its quick-check limits in a unity check that selects no
 * member (DesignChecks.tsx). It is no code check: no reader counts it.
 */
export const QUICK_CHECKS_CARRIER_ID = "__fers_quick_checks__";

export const isQuickChecksCarrier = (check: unknown): boolean =>
  typeof check === "object" &&
  check !== null &&
  (check as Rec).check_id === QUICK_CHECKS_CARRIER_ID;

/** The solver writes a demand against no capacity as the largest number there is. */
export const isEndless = (utilization: number): boolean =>
  utilization >= Number.MAX_VALUE;

export type VerdictCode =
  | "mechanism"
  | "solver_errors"
  | "not_converged"
  | "solve_failed"
  | "input_not_used"
  | "load_case_alone"
  | "load_case_not_combined"
  | "check_fails"
  | "no_limit_state"
  | "no_design_basis"
  | "check_undecided";

export interface VerdictReason {
  code: VerdictCode;
  message: string;
  /** The load cases, combinations and seismic results it is about. */
  in?: string[];
}

export interface ResultVerdict {
  /** false: no number of this solve may be reported. */
  usable: boolean;
  /** The code checks together. "none": the model has no check. */
  checks: "pass" | "fail" | "undecided" | "none";
  reasons: VerdictReason[];
  next?: string;
}

export interface VerdictContext {
  /** Names of the model's load combinations that carry no limit_state. */
  combinationsWithoutLimitState?: string[];
  /** The limit states its combinations do carry. */
  combinationLimitStates?: string[];
  /** A support or member works in one direction only (lift-off, tension-only). */
  oneWay?: boolean;
  /**
   * Ids of the load cases that some combination takes with a factor other than
   * 0. Ids, not names: the engine stores a repeated name as "W (2)", in array
   * order, so a name can point at the other case.
   */
  combinedLoadCaseIds?: string[];
  /** Names of the loaded cases that no combination lists. */
  loadCasesNotCombined?: string[];
  /** Names of the combinations a check leaves out for want of a limit_state. */
  combinationsLeftOut?: string[];
  /** The same for want of a design_basis. */
  combinationsWithoutBasis?: string[];
  /** Analysis settings that never reached the engine (shareSolveJson.ts). */
  inputNotUsed?: string[];
}

// Their results leave out part of what was asked for (cli.py _UNTRUSTWORTHY_WARNINGS).
const UNTRUSTWORTHY_WARNINGS = new Set([
  "self_weight_not_in_combinations",
  "ignored_input_fields",
]);

const WHY_NOT_CONVERGED = new Set([
  "second_order_residual_floor",
  "active_set_frozen",
  "support_secant_not_settled",
]);

// A set that has no equilibrium by itself. With one-way supports or members
// that is no fault when it happens to a load case alone: uplift on a support
// that only takes compression. Its combinations decide.
const ALONE_CODES = new Set<VerdictCode>([
  "mechanism",
  "solve_failed",
  "not_converged",
]);

const ONE_WAY_SUPPORT = new Set(["positiveonly", "negativeonly"]);
const ONE_WAY_MEMBER = new Set([
  "tension",
  "tensiononly",
  "compression",
  "compressiononly",
  "cable",
]);

const IN_MAX_LABELS = 8;

const NOT_USABLE_NEXT =
  "Report no number from this solve. Fix what `reasons` names and solve again. If the cause is the structure itself (it is unstable under that load), report that finding instead of numbers.";

const rec = (x: unknown): Rec =>
  x && typeof x === "object" && !Array.isArray(x) ? (x as Rec) : {};
const list = (x: unknown): unknown[] => (Array.isArray(x) ? x : []);
const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;
const ENTITY_NOUN: Record<string, string> = {
  member_id: "member",
  memberset_id: "member set",
  plate_element_id: "plate element",
  plate_surface_id: "plate surface",
  node_id: "node",
  solid_body_id: "solid body",
};
// The engine reads enum values in any case and with or without separators.
const flat = (x: unknown) =>
  String(x ?? "")
    .toLowerCase()
    .replace(/[^a-z]/g, "");
const capped = (labels: string[]) =>
  labels.length > IN_MAX_LABELS
    ? [
        ...labels.slice(0, IN_MAX_LABELS),
        `and ${labels.length - IN_MAX_LABELS} more`,
      ]
    : labels;

// An old engine wrote a message as a bare string.
const messageOf = (m: unknown): { code: string; message: string } =>
  typeof m === "string"
    ? { code: "", message: m }
    : {
        code: String(rec(m).code ?? ""),
        message: String(rec(m).message ?? ""),
      };

/**
 * The load cases that carry a load, the self-weight too, and stand in none of
 * the model's combinations, so in none of its checks. A factor of 0 is a
 * choice. Empty for a model without combinations.
 */
export function loadCasesNotCombined(
  doc: unknown,
): { index: number; id: unknown; name: string }[] {
  const analysis = rec(rec(doc).analysis);
  const combinations = list(analysis.load_combinations).map(rec);
  if (combinations.length === 0) return [];
  const listed = new Set(
    combinations.flatMap((c) =>
      list(c.load_case_factors).map((f) => String(rec(f).load_case_id)),
    ),
  );
  const options = rec(analysis.options);
  const heavy = options.enable_self_weight === true;
  return list(analysis.load_cases).flatMap((raw, index) => {
    const c = rec(raw);
    const loaded =
      (heavy && c.id === options.self_weight_load_case_id) ||
      Object.values(c).some((v) => Array.isArray(v) && v.length > 0);
    return loaded && !listed.has(String(c.id))
      ? [{ index, id: c.id, name: String(c.name ?? c.id ?? "?") }]
      : [];
  });
}

const isGeneric = (check: Rec) => "Generic" in rec(check.spec);
const isAsd = (check: Rec) =>
  flat(rec(rec(check.spec).Aisc360Steel).design_method) === "asd";

/** What a combination lacks, for which some of the checks that ask for it leave it out. */
function lacksFor(
  c: Rec,
  checks: Rec[],
): "limit_state" | "design_basis" | null {
  // One that reads a limit state reads no other combination. The Studio's
  // quick checks each read one.
  const readsOne = (check: Rec) =>
    check.limit_state != null || check.id === QUICK_CHECKS_CARRIER_ID;
  if (c.limit_state == null && checks.some(readsOne)) return "limit_state";
  const state = flat(c.limit_state);
  if (c.design_basis != null || state === "sls" || state === "fls") return null;
  // Without a basis it is for strength design, which AISC 360 in ASD does not read.
  const codes = checks.filter(
    (check) =>
      !isGeneric(check) &&
      (check.limit_state == null || flat(check.limit_state) === state),
  );
  return codes.length > 0 && codes.every(isAsd) ? "design_basis" : null;
}

/** The load combinations that checks leave out for what they do not say. */
export function combinationsLeftOut(doc: unknown): {
  index: number;
  id: unknown;
  name: string;
  lacks: "limit_state" | "design_basis";
}[] {
  const analysis = rec(rec(doc).analysis);
  const checks = list(analysis.unity_checks).map(rec);
  return list(analysis.load_combinations).flatMap((raw, index) => {
    const c = rec(raw);
    const asking = checks.filter((check) => {
      const ids = list(check.load_combination_ids).map(String);
      return ids.length === 0 || ids.includes(String(c.id));
    });
    const lacks = lacksFor(c, asking);
    return lacks
      ? [{ index, id: c.id, name: String(c.name ?? c.id ?? "?"), lacks }]
      : [];
  });
}

/** What `resultVerdict` needs from the model that was solved: the parsed document, or its JSON. */
export function verdictContextOf(model: unknown): VerdictContext {
  let doc = model;
  if (typeof model === "string") {
    try {
      doc = JSON.parse(model);
    } catch {
      return {};
    }
  }
  const combinations = list(rec(rec(doc).analysis).load_combinations).map(rec);
  const structure = rec(rec(doc).model);
  const members = [
    ...list(structure.members),
    ...list(structure.member_sets).flatMap((set) => list(rec(set).members)),
  ].map(rec);
  const oneWay =
    list(structure.nodal_supports).some((support) =>
      Object.values(rec(support)).some((condition) =>
        ONE_WAY_SUPPORT.has(flat(rec(condition).condition_type)),
      ),
    ) || members.some((m) => ONE_WAY_MEMBER.has(flat(m.member_type)));
  const combinedLoadCaseIds = [
    ...new Set(
      combinations.flatMap((c) =>
        list(c.load_case_factors)
          .map(rec)
          .filter((f) => f.load_case_id != null && Number(f.factor) !== 0)
          .map((f) => String(f.load_case_id)),
      ),
    ),
  ];
  const leftOut = combinationsLeftOut(doc);
  const lacking = (what: string) =>
    leftOut.filter((c) => c.lacks === what).map((c) => c.name);
  return {
    combinedLoadCaseIds,
    loadCasesNotCombined: loadCasesNotCombined(doc).map((c) => c.name),
    combinationsLeftOut: lacking("limit_state"),
    combinationsWithoutBasis: lacking("design_basis"),
    combinationsWithoutLimitState: combinations
      .filter((c) => c.limit_state == null)
      .map((c) => String(c.name ?? c.id ?? "?")),
    combinationLimitStates: [
      ...new Set(
        combinations
          .filter((c) => c.limit_state != null)
          .map((c) => String(c.limit_state)),
      ),
    ],
    oneWay,
  };
}

/** The engine's message without the notes behind it, which say how the rest was read. */
export const withoutNotes = (message: string): string =>
  message.replace(/\.; .*/, ".");

const REASONS_NAMED = 3;

/** What a check left out, by the engine's reason for it: the commonest first. */
export function notChecked(
  perEntity: unknown,
): { count: number; reason: string | null }[] {
  const left = list(perEntity)
    .map(rec)
    .filter((e) => e.status === "NotChecked");
  const counts = new Map<string, number>();
  for (const { message } of left) {
    if (typeof message !== "string" || !message) continue;
    const reason = withoutNotes(message);
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  }
  const named = [...counts]
    .map(([reason, count]) => ({ count, reason }))
    .sort((a, b) => b.count - a.count)
    .slice(0, REASONS_NAMED);
  const rest = left.length - named.reduce((sum, { count }) => sum + count, 0);
  return rest > 0 ? [...named, { count: rest, reason: null }] : named;
}

const withoutPrefix = (reason: string) =>
  reason.replace(/^not checked:\s*/i, "");

/** "3 not checked: … 2 not checked: …" */
export const notCheckedText = (left: ReturnType<typeof notChecked>): string =>
  left
    .map(({ count, reason }) =>
      reason
        ? `${count} not checked: ${withoutPrefix(reason)}`
        : `${count}${left.length > 1 ? " more" : ""} not checked.`,
    )
    .join(" ");

/**
 * Why one check does not pass; null when it does. `membersLeftOut: false`
 * reads the check for the members it does cover.
 */
function checkReason(
  raw: unknown,
  context: VerdictContext,
  membersLeftOut = true,
): VerdictReason | null {
  const c = rec(raw);
  const gov = rec(c.governing);
  const label = String(c.check_id ?? c.name ?? "check");
  const util = c.max_utilization ?? gov.utilization;
  const status = c.status ?? gov.status;
  if ((typeof util === "number" && util > 1) || status === "Red") {
    return {
      code: "check_fails",
      message:
        typeof util !== "number"
          ? `${label} is Red`
          : isEndless(util)
            ? `${label}: utilization without an end${gov.capacity === 0 ? ", for the capacity is 0" : ""}`
            : `${label}: utilization ${util.toFixed(3)}`,
    };
  }
  const undecided = (message: string): VerdictReason => ({
    code: "check_undecided",
    message: `${label} ${message}`,
  });
  if (status === "Indeterminate") return undecided("is Indeterminate");
  const unsolved = list(c.unsolved_combination_ids).length;
  if (unsolved) {
    return undecided(`left ${count(unsolved, "combination")} unsolved`);
  }
  const skipped = list(c.per_entity)
    .map(rec)
    .filter((e) => e.status === "NotChecked");
  // The engine says why itself: "Not checked: a cantilever. Its … deflection is not checked yet."
  // A check that evaluated nothing says it on the check (engine 0.2.144).
  const said = [c.message, gov.message, skipped[0]?.message].find(
    (m): m is string => typeof m === "string" && m !== "",
  );
  const why = said && withoutPrefix(withoutNotes(said));
  // A check that selected nothing has an empty trace: NotChecked with the
  // engine's reason since 0.2.144, Green at utilization 0 before.
  const evaluated = list(gov.trace)
    .map(rec)
    .some((s) => typeof s.value === "number" && s.label !== "Governing");
  const loose = context.combinationsWithoutLimitState ?? [];
  const own = typeof c.limit_state === "string" ? c.limit_state : null;
  // Whether a combination of the check's own limit state exists at all. An
  // engine that does not name the check's limit state leaves it open.
  const none =
    !evaluated &&
    (own === null
      ? !("limit_state" in c) && loose.length > 0
      : context.combinationLimitStates !== undefined &&
        !context.combinationLimitStates.some((s) => flat(s) === flat(own)));
  // Combinations without a limit_state are the cause the user can set right,
  // so they come before the engine's own reason.
  if (none && loose.length) {
    const shown = loose.slice(0, IN_MAX_LABELS).join(", ");
    const more =
      loose.length > IN_MAX_LABELS
        ? ` and ${loose.length - IN_MAX_LABELS} more`
        : "";
    return {
      code: "no_limit_state",
      message: `${label} evaluated no rule: ${count(loose.length, "load combination")} ${loose.length === 1 ? "carries" : "carry"} no limit_state (${shown}${more}), and a check reads only the combinations of its own limit state${own ? ` (${own})` : ""}. Set limit_state on each combination.`,
    };
  }
  if (status === "NotChecked") {
    return undecided(
      why
        ? `is not checked: ${why}`
        : "checked nothing: its code does not cover this model",
    );
  }
  if (membersLeftOut && skipped.length) {
    const kinds = new Set(
      skipped.map((e) =>
        Object.keys(ENTITY_NOUN).find((key) => key in rec(e.entity)),
      ),
    );
    const noun =
      kinds.size === 1
        ? (ENTITY_NOUN[[...kinds][0] ?? ""] ?? "member")
        : "part";
    // Not `said`: that can be the note of a member that it did check.
    const left = notChecked(skipped);
    const one = withoutPrefix(left[0]!.reason ?? "");
    const reasons =
      left.length > 1 ? `. ${notCheckedText(left)}` : one && `: ${one}`;
    return undecided(`did not check ${count(skipped.length, noun)}${reasons}`);
  }
  if (!evaluated) {
    if (none) {
      return undecided(
        `evaluated no rule: it reads ${own} combinations and the model has none`,
      );
    }
    return undecided(
      "evaluated no rule: nothing it selects was loaded or solved",
    );
  }
  // The example check once read My on a beam that bends about z: Green at 0.
  if (util === 0) {
    return undecided(
      "reads zero everywhere (utilization 0), so it has checked no demand: see that it reads the force component that carries the load (bending about the strong axis is Mz) and that its combinations are loaded",
    );
  }
  return null;
}

/**
 * One check's own answer for a summary: null when it decides nothing. Members
 * it left out do not undo the rest: the summary counts them beside it.
 */
export function checkPasses(
  raw: unknown,
  context: VerdictContext = {},
): boolean | null {
  const reason = checkReason(raw, context, false);
  if (reason === null) return true;
  return reason.code === "check_fails" ? false : null;
}

/**
 * Whether a solve's numbers may be reported, and what its code checks decide
 * together. `results` is the solver's `results` block.
 */
export function resultVerdict(
  results: unknown,
  context: VerdictContext = {},
): ResultVerdict {
  const r = rec(results);
  // `caseIds` follows `in`: the load case id of each label, null for a combination.
  const found = new Map<
    string,
    VerdictReason & { in: string[]; caseIds: (string | null)[] }
  >();
  const add = (
    key: string,
    code: VerdictCode,
    message: string,
    label: string,
    caseId: string | null = null,
  ) => {
    const seen = found.get(key);
    if (seen) {
      seen.in.push(label);
      seen.caseIds.push(caseId);
    } else found.set(key, { code, message, in: [label], caseIds: [caseId] });
  };
  const addErrors = (set: Rec, label: string, caseId: string | null = null) => {
    const errors = list(rec(set.errors_and_warnings).errors).map(messageOf);
    for (const e of errors) {
      if (e.code === "singular_model") {
        add("mechanism", "mechanism", e.message, label, caseId);
      } else {
        add(
          `error ${e.code}`,
          "solver_errors",
          e.code ? `${e.code}: ${e.message}` : e.message,
          label,
          caseId,
        );
      }
    }
    return errors.length;
  };

  const sets: [label: string, set: Rec, caseId: string | null][] = [
    ...Object.entries(rec(r.loadcases)).map(
      ([name, set]): [string, Rec, string | null] => {
        const id = rec(rec(set).result_type).Loadcase;
        return [`load case ${name}`, rec(set), id == null ? null : String(id)];
      },
    ),
    ...Object.entries(rec(r.loadcombinations)).map(
      ([name, set]): [string, Rec, null] => [
        `combination ${name}`,
        rec(set),
        null,
      ],
    ),
  ];
  for (const [label, set, caseId] of sets) {
    const errors = addErrors(set, label, caseId);
    const warnings = list(rec(set.errors_and_warnings).warnings).map(messageOf);
    for (const w of warnings) {
      if (UNTRUSTWORTHY_WARNINGS.has(w.code)) {
        add(
          `warning ${w.code}`,
          "input_not_used",
          `${w.code}: ${w.message}`,
          label,
          caseId,
        );
      }
    }
    // A set with an error says why itself; converged:false then repeats it.
    if (errors === 0 && rec(set.solver_diagnostics).converged === false) {
      const why = warnings.find((w) => WHY_NOT_CONVERGED.has(w.code));
      add(
        "not_converged",
        "not_converged",
        why
          ? `${why.code}: ${why.message}`
          : "The iteration stopped before it reached equilibrium.",
        label,
        caseId,
      );
    }
  }
  // An earthquake can fail where every load case is sound. Its sets say
  // converged: false whatever happens, so only their errors count.
  const seismic = rec(r.seismic);
  for (const method of [
    seismic.lateral_force,
    seismic.modal_response_spectrum,
  ]) {
    const { per_direction, combined } = rec(method);
    for (const set of [
      ...list(per_direction).map((d) => rec(d).combined),
      combined,
    ]) {
      addErrors(rec(set), String(rec(set).name ?? "earthquake"));
    }
  }
  // A failed load case or combination has no result set to carry its error.
  for (const f of list(r.load_case_failures).map(rec)) {
    add(
      "solve_failed",
      "solve_failed",
      String(f.error ?? "The solve failed."),
      `load case ${String(f.name ?? f.load_case_id ?? "?")}`,
      f.load_case_id == null ? null : String(f.load_case_id),
    );
  }
  for (const f of list(r.solve_failures).map(rec)) {
    add(
      "solve_failed",
      "solve_failed",
      String(f.error ?? "The solve failed."),
      `combination ${String(f.name ?? f.combination_id ?? "?")}`,
    );
  }

  const lost = context.inputNotUsed ?? [];
  if (lost.length) {
    found.set("input lost", {
      code: "input_not_used",
      message: `ignored_input_fields: the solve did not read ${count(lost.length, "field")} of the model: ${capped(lost).join(", ")}. A misspelled field takes its default, so the model solved may not be the one meant. Check the spelling against the schema.`,
      in: [],
      caseIds: [],
    });
  }

  const troubled = [...found.values()];
  // Only a case the combinations stand with: one in none of them (a sideways
  // push added after the combinations) may be the mechanism it looks like.
  const combined = new Set(context.combinedLoadCaseIds ?? []);
  const alone =
    context.oneWay === true &&
    troubled.length > 0 &&
    Object.keys(rec(r.loadcombinations)).length > 0 &&
    troubled.every(
      (t) =>
        ALONE_CODES.has(t.code) &&
        t.caseIds.every((id) => id != null && combined.has(id)),
    );
  const usable = troubled.length === 0 || alone;
  const reasons: VerdictReason[] = alone
    ? [
        {
          code: "load_case_alone",
          message: `On their own these load cases have no equilibrium. The model has supports or members that work in one direction only, where that can be right: uplift alone lifts a support that only takes compression. Every combination solved: report numbers from the combinations, none from these load cases. The solver said: ${troubled[0]!.message}`,
          in: capped([...new Set(troubled.flatMap((t) => t.in))]),
        },
      ]
    : troubled.map(({ in: labels, caseIds: _ids, ...reason }) =>
        labels.length ? { ...reason, in: capped(labels) } : reason,
      );

  const unity = list(r.unity_check_results).filter(
    (c) => !isQuickChecksCarrier(c),
  );
  const checkReasons = unity
    .map((c) => checkReason(c, context))
    .filter((x): x is VerdictReason => x !== null);
  const left = context.loadCasesNotCombined ?? [];
  if (usable && left.length) {
    checkReasons.push({
      code: "load_case_not_combined",
      message: `No load combination includes ${left.length === 1 ? "this load case" : "these load cases"}, so every combination and every check leaves out ${left.length === 1 ? "its" : "their"} loads. Add ${left.length === 1 ? "it" : "them"} to the combinations and solve again, or list ${left.length === 1 ? "it" : "them"} with factor 0 to leave ${left.length === 1 ? "it" : "them"} out on purpose.`,
      in: capped(left.map((name) => `load case ${name}`)),
    });
  }
  // A check that read nothing at all for it has named them itself.
  const loose = context.combinationsLeftOut ?? [];
  if (
    usable &&
    loose.length &&
    !checkReasons.some((c) => c.code === "no_limit_state")
  ) {
    const one = loose.length === 1;
    checkReasons.push({
      code: "no_limit_state",
      message: `${one ? "This load combination carries" : "These load combinations carry"} no limit_state, and a check reads only the combinations of its own limit state, so the checks leave ${one ? "it" : "them"} out. Set limit_state on ${one ? "it" : "each"} and solve again.`,
      in: capped(loose.map((name) => `combination ${name}`)),
    });
  }
  const unread = context.combinationsWithoutBasis ?? [];
  if (
    usable &&
    unread.length &&
    !checkReasons.some((c) => c.message.includes("design_basis"))
  ) {
    const one = unread.length === 1;
    checkReasons.push({
      code: "no_design_basis",
      message: `${one ? "This load combination carries" : "These load combinations carry"} no design_basis, and AISC 360 in ASD reads only combinations with AllowableStress, so the check leaves ${one ? "it" : "them"} out. Set design_basis on ${one ? "it" : "each"} and solve again.`,
      in: capped(unread.map((name) => `combination ${name}`)),
    });
  }
  // The order of the `fers` command: do not use, then fails, then undecided.
  const checks: ResultVerdict["checks"] =
    unity.length === 0
      ? "none"
      : !usable
        ? "undecided"
        : checkReasons.some((c) => c.code === "check_fails")
          ? "fail"
          : checkReasons.length
            ? "undecided"
            : "pass";
  // The checks of a solve that may not be used say nothing yet.
  if (usable) reasons.push(...checkReasons);

  const next = !usable
    ? NOT_USABLE_NEXT
    : checks === "undecided"
      ? "Not every check is decided: report no overall pass, and say which checks `reasons` leaves open. Where the cause can be fixed, fix it and run the checks again."
      : undefined;
  return { usable, checks, reasons, ...(next ? { next } : {}) };
}

/**
 * The verdict of a solve the engine refused as a whole (it threw, so there is
 * no `results` block to read). `message` is the solver's error, as shown.
 */
export function failedSolveVerdict(
  message: string,
  hasChecks: boolean,
): ResultVerdict {
  return {
    usable: false,
    checks: hasChecks ? "undecided" : "none",
    reasons: [{ code: "solve_failed", message }],
    next: NOT_USABLE_NEXT,
  };
}
