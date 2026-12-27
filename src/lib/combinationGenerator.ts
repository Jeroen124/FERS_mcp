/**
 * EN 1990 (Eurocode 0) load-combination generator.
 *
 * Factors are the *recommended values* of EN 1990 Annex A1 (Tables A1.1 and
 * A1.2(B)) with expression 6.10, or those of the Dutch annex (NEN-EN 1990/NB:2019,
 * tables NB.2, NB.4 and NB.5) with 6.10a and 6.10b. Other National Annexes may
 * override these — generated factors stay editable in the Load Combinations
 * table. SLS uses the characteristic combination (6.14b).
 *
 * Every variable action takes a turn as the leading one (γ_Q · 1.0), with each of
 * the others beside it (γ_Q · ψ0) and left out by itself: γ_Q is 0 where a load is
 * favorable (Table A1.2(B)), and which one is differs from member to member. With
 * nothing left out a column under a mezzanine read 21 % low, with all of them left
 * out at once still 6 %.
 *
 * Several cases of one action:
 *  - imposed loads of one category are one free action (EN 1991-1-1 §6.2.1), so
 *    they act in every pattern, each at full value where the action leads;
 *  - of the snow, the wind and the temperature cases a combination holds one:
 *    "Wind +X" and "Wind -X" together would cancel, two arrangements of the snow
 *    would add up.
 */
import type { LoadCombination, LoadCaseFactor, LoadDuration } from "~/types";
import { freeName } from "./resultNames";

const IMPOSED_CATEGORIES = ["A", "B", "C", "D", "E", "F", "G", "H"] as const;
/** An imposed load, "Q", or one of a category of EN 1991-1-1: "QE" is storage. */
export type ImposedType = "Q" | `Q${(typeof IMPOSED_CATEGORIES)[number]}`;
export const IMPOSED_TYPES: ImposedType[] = [
  "Q",
  ...IMPOSED_CATEGORIES.map((c) => `Q${c}` as const),
];

export type ActionType = "G" | "S" | "W" | "T" | ImposedType;
type VariableActionType = Exclude<ActionType, "G">;
type VariableCase = GeneratorLoadCase & { actionType: VariableActionType };

export const isImposed = (kind: ActionType): kind is ImposedType =>
  kind.startsWith("Q");

export interface GeneratorLoadCase {
  id: number;
  name: string;
  actionType: ActionType;
}

/** Whose factors: EN 1990's recommended values, or the Dutch annex by consequence class. */
export const EC0_ANNEXES = [
  "recommended",
  "NL-CC1",
  "NL-CC2",
  "NL-CC3",
] as const;
export type Ec0Annex = (typeof EC0_ANNEXES)[number];

export interface Ec0Options {
  /** Default the recommended values. */
  annex?: Ec0Annex;
  /** Emit ULS combinations. Default true. */
  includeUls?: boolean;
  /** Emit SLS characteristic (6.14b) combinations. Default true. */
  includeSls?: boolean;
  /** Emit favorable-permanent (γ_G = 1.00, Dutch 0.90) ULS variants, relevant
      when the permanent action stabilises (e.g. wind uplift). Default true. */
  includeFavorable?: boolean;
  /** id of the first generated combination. Default 1. */
  startId?: number;
  /** Names the model has already: these combinations are added to its own. */
  takenNames?: string[];
}

interface Ec0Factors {
  /** γ_G beside a leading action: 6.10, or 6.10b where there is a `gammaGa`. */
  gammaG: number;
  /** γ_G of 6.10a, where every variable action is at ψ0. */
  gammaGa?: number;
  gammaGFavorable: number;
  gammaQ: number;
  psi0: Record<VariableActionType, number>;
}

const dutch = (
  gammaGa: number,
  gammaG: number,
  gammaQ: number,
): Ec0Factors => ({
  gammaGa,
  gammaG,
  gammaGFavorable: 0.9,
  gammaQ,
  psi0: {
    Q: 0.7, // the highest but for storage: a saved case keeps no category
    QA: 0.4,
    QB: 0.5,
    QC: 0.6, // stairs and escape routes; 0.4 elsewhere
    QD: 0.4,
    QE: 1,
    QF: 0.7,
    QG: 0.7,
    QH: 0,
    S: 0,
    W: 0,
    T: 0,
  },
});

export const EC0_FACTORS: Record<Ec0Annex, Ec0Factors> = {
  recommended: {
    gammaG: 1.35,
    gammaGFavorable: 1,
    gammaQ: 1.5,
    psi0: {
      Q: 0.7,
      QA: 0.7,
      QB: 0.7,
      QC: 0.7,
      QD: 0.7,
      QE: 1,
      QF: 0.7,
      QG: 0.7,
      QH: 0,
      S: 0.5, // sites up to 1000 m above sea level
      W: 0.6,
      T: 0.6,
    },
  },
  "NL-CC1": dutch(1.2, 1.1, 1.35),
  "NL-CC2": dutch(1.35, 1.2, 1.5),
  "NL-CC3": dutch(1.5, 1.3, 1.65),
};

/** γ_G and γ_Q of each equation, by what the names of its combinations open with. */
function equationsOf({
  gammaG,
  gammaGa,
  gammaGFavorable,
  gammaQ,
}: Ec0Factors): Record<string, { G: number[]; Q: number; leads: boolean }> {
  const leading = { G: [gammaG, gammaGFavorable], Q: gammaQ, leads: true };
  return {
    "SLS characteristic": { G: [1], Q: 1, leads: true },
    ...(gammaGa
      ? {
          "ULS 6.10a": { G: [gammaGa], Q: gammaQ, leads: false },
          "ULS 6.10b": leading,
        }
      : { "ULS 6.10": leading }),
  };
}

/**
 * Whether this generator made a combination by an annex, now or in an earlier version.
 * Once its name or a factor was changed it is somebody's own.
 */
export function isMadeBy(
  annex: Ec0Annex,
  {
    name,
    limit_state,
    load_case_factors,
  }: Pick<LoadCombination, "name" | "limit_state" | "load_case_factors">,
  kindOf: (loadCaseId: number) => ActionType | undefined,
): boolean {
  const factors = EC0_FACTORS[annex];
  const [equation = ""] = name.split(" — ");
  const row = equationsOf(factors)[equation];
  if (!row || !equation.startsWith(`${limit_state} `)) return false;
  return load_case_factors.every(({ load_case_id, factor }) => {
    const kind = kindOf(load_case_id);
    if (!kind) return false;
    if (kind === "G") return row.G.includes(factor);
    // An imposed case that is saved keeps no category, so any of their ψ0.
    const kinds = isImposed(kind) ? IMPOSED_TYPES : [kind];
    return (
      (row.leads && factor === row.Q) ||
      kinds.some((k) => factor === round(row.Q * factors.psi0[k]))
    );
  });
}

/**
 * What the timber check (EN 1995-1-1) reads from a load case: its load-duration
 * class (Table 2.2's examples; for temperature DIN EN 1995-1-1/NA) and ψ2 (EN 1990
 * Table A1.1; a plain "Q" as categories A/B, snow at sites up to 1000 m). A
 * permanent action is fully quasi-permanent.
 */
export const TIMBER_ACTION_DEFAULTS: Record<
  ActionType,
  { load_duration: LoadDuration; psi_2: number }
> = {
  G: { load_duration: "Permanent", psi_2: 1.0 },
  Q: { load_duration: "MediumTerm", psi_2: 0.3 },
  QA: { load_duration: "MediumTerm", psi_2: 0.3 },
  QB: { load_duration: "MediumTerm", psi_2: 0.3 },
  QC: { load_duration: "MediumTerm", psi_2: 0.6 },
  QD: { load_duration: "MediumTerm", psi_2: 0.6 },
  QE: { load_duration: "LongTerm", psi_2: 0.8 },
  QF: { load_duration: "MediumTerm", psi_2: 0.6 },
  QG: { load_duration: "MediumTerm", psi_2: 0.3 },
  QH: { load_duration: "MediumTerm", psi_2: 0 },
  S: { load_duration: "ShortTerm", psi_2: 0 },
  W: { load_duration: "ShortTerm", psi_2: 0 },
  T: { load_duration: "MediumTerm", psi_2: 0 },
};

/** What a saved case does not say is its imposed category: any of these ψ2 came with one. */
const IMPOSED_PSI2 = IMPOSED_TYPES.map((t) => TIMBER_ACTION_DEFAULTS[t].psi_2);

/**
 * Fills a case's duration and ψ2 from its action type. A value already set stays,
 * unless it is what the kind the case came with (`cameAs`) had given it. Storage
 * always takes its own ψ2, by which a saved case is known as storage.
 */
export function withTimberDefaults<
  C extends {
    id: number;
    load_duration?: LoadDuration | null;
    psi_2?: number | null;
  },
>(
  cases: C[],
  actionOf: (id: number) => ActionType,
  cameAs: (id: number) => ActionType = actionOf,
): C[] {
  return cases.map((c) => {
    const [was, is] = [cameAs(c.id), actionOf(c.id)];
    const old = TIMBER_ACTION_DEFAULTS[was];
    const now = TIMBER_ACTION_DEFAULTS[is];
    const given = (value: number) =>
      value !== old.psi_2 &&
      (was === is ||
        !isImposed(was) ||
        (is !== "QE" && !IMPOSED_PSI2.includes(value)));
    return {
      ...c,
      load_duration:
        c.load_duration == null || c.load_duration === old.load_duration
          ? now.load_duration
          : c.load_duration,
      psi_2: c.psi_2 != null && given(c.psi_2) ? c.psi_2 : now.psi_2,
    };
  });
}

/** 1.5 × 0.7 etc. produce float noise (1.0499999…) — keep factors readable. */
const round = (x: number): number => Math.round(x * 1000) / 1000;

/** Wind, not "window", "winding", "Seilwinde" (a winch) or "Schwinden" (shrinkage). */
export const WIND_WORD =
  /\bwind(?!ow|ing|en|e\b|lass|\W*turbine)|wind\b(?!\W*turbine)/;

/** A temperature, not a "temporary" load or "thermal insulation", which is a weight. */
export const TEMPERATURE_WORD =
  /temp[eé]rat|\bthermal(?!\W*insul)|[δ∆]\s?t(?![a-z])|\btemp\b(?=[\s.]*([-+−]|\d|$))/;

function statedKind(n: string): ActionType | null {
  // A name that opens with its EN 1990 symbol says it outright: "G grating",
  // "Gk1", "Q imposed", "S - Snow". "SW" and "Gravel" do not match.
  const symbol = /^([gqsw])(?:k?\d*)(?=$|[\s_:(-])/.exec(n);
  if (symbol) return symbol[1].toUpperCase() as ActionType;
  if (/self[\s-]?weight|dead|permanent|eigen[\s-]?gewicht|\bs?dl\b/.test(n))
    return "G";
  if (/snow|sneeuw/.test(n)) return "S";
  if (WIND_WORD.test(n)) return "W";
  if (
    TEMPERATURE_WORD.test(n) ||
    /^tk?\d*(?=$|[\s_:(+−-])(?!\W*(beam|section|slab|stub))/.test(n)
  )
    return "T";
  // The self-weight case build_model adds; beside "wind" it is a direction.
  if (/\bsw\b/.test(n)) return "G";
  return /\blive\b|imposed|\bll\b/.test(n) ? "Q" : null;
}

/** The action type a load case's name states, or null where it does not tell. */
export function actionTypeInName(name: string): ActionType | null {
  const n = name.toLowerCase().replace(/_/g, " ").trim();
  // "Dead + live" says two: taken for the first, the live load would get 1.35.
  const stated = n
    .split(/[+&]|\s(?:and|en|und|et)\s/)
    .flatMap((part) => statedKind(part.trim()) ?? []);
  return new Set(stated).size > 1 ? null : statedKind(n);
}

/**
 * Best-effort action-type guess from a load-case name (used as the dialog
 * default; the user confirms). Falls back to imposed (Q).
 */
export const guessActionType = (name: string): ActionType =>
  actionTypeInName(name) ?? "Q";

const label = (c: GeneratorLoadCase) => c.name || `LC ${c.id}`;

/** "A", "A and B", "A, B and C". */
const listed = (names: string[]): string =>
  names.length < 2
    ? names.join("")
    : `${names.slice(0, -1).join(", ")} and ${names[names.length - 1]}`;

/** Every way to take one or more of `cases`, all of them first. */
const patterns = <T>(cases: T[]): T[][] =>
  cases
    .reduceRight<
      T[][]
    >((rest, c) => [...rest.map((some) => [c, ...some]), ...rest], [[]])
    .slice(0, -1);

/** Every row with one entry of each list. */
const rowsOf = <T>(lists: T[][]): T[][] =>
  lists.reduce<T[][]>(
    (rows, list) => rows.flatMap((row) => list.map((x) => [...row, x])),
    [[]],
  );

interface VariableAction {
  kind: VariableActionType;
  cases: VariableCase[];
  /** The cases that can act at one time where the action leads ... */
  leading: VariableCase[][];
  /** ... and beside another action, where none is one of them. */
  beside: VariableCase[][];
}

/**
 * How several imposed cases of one category act: in "every" pattern; "alone", each by
 * itself and all of them; or "together", as "alone" but beside another leading load
 * all of them or none.
 */
export type Patterns = "every" | "alone" | "together";

function variableActions(
  variable: VariableCase[],
  imposed: Patterns,
): VariableAction[] {
  return [...new Set(variable.map((c) => c.actionType))].map((kind) => {
    const cases = variable.filter((c) => c.actionType === kind);
    const single = cases.map((c) => [c]);
    if (kind === "T")
      return { kind, cases, leading: single, beside: [[], ...single] };
    if (!isImposed(kind))
      return { kind, cases, leading: single, beside: [...single, []] };
    const leading =
      imposed === "every"
        ? patterns(cases)
        : cases.length > 1
          ? [cases, ...single]
          : single;
    return {
      kind,
      cases,
      leading,
      beside: [...(imposed === "together" ? [cases] : leading), []],
    };
  });
}

type Acting = [VariableAction, VariableCase[]];

/**
 * ", with Wind +X, without Snow": what stands beside the lead, where that is a choice.
 * A temperature is named where it acts and not where it does not, so a set keeps its
 * name when the model gets one.
 */
function besideText(row: Acting[]): string {
  const on: string[] = [];
  const off: string[] = [];
  for (const [{ kind, cases }, acting] of row) {
    if (kind === "T") on.push(...acting.map(label));
    else if (isImposed(kind) || cases.length === 1)
      off.push(...cases.filter((c) => !acting.includes(c)).map(label));
    else if (acting.length) on.push(...acting.map(label));
    else off.push(kind === "S" ? "snow" : "wind");
  }
  return (
    (on.length ? `, with ${listed(on)}` : "") +
    (off.length ? `, without ${listed(off)}` : "")
  );
}

interface VariableSet {
  title: string;
  leading: VariableCase[];
  beside: VariableCase[];
}

const othersBeside = (
  lead: VariableAction,
  actions: VariableAction[],
  { psi0 }: Ec0Factors,
): VariableAction[] =>
  actions.filter(
    (a) =>
      a !== lead &&
      psi0[a.kind] > 0 &&
      // An imposed load on a roof needs no snow or wind beside it (EN 1991-1-1 §3.3.2).
      !(lead.kind === "QH" && (a.kind === "S" || a.kind === "W")),
  );

/** How many `variableSets` would make: three categories of six cases, over a million. */
const countSets = (actions: VariableAction[], factors: Ec0Factors): number =>
  actions.reduce(
    (sum, lead) =>
      sum +
      othersBeside(lead, actions, factors).reduce(
        (n, a) => n * a.beside.length,
        lead.leading.length,
      ),
    0,
  );

function variableSets(
  actions: VariableAction[],
  factors: Ec0Factors,
): VariableSet[] {
  return actions.flatMap((lead) => {
    const others = othersBeside(lead, actions, factors);
    return lead.leading.flatMap((leading) =>
      rowsOf(others.map((a) => a.beside)).map((row) => {
        const beside: Acting[] = row.map((acting, i) => [others[i], acting]);
        return {
          title:
            `leading ${listed(leading.map(label))}` +
            besideText(
              isImposed(lead.kind) ? [[lead, leading], ...beside] : beside,
            ),
          leading,
          beside: row.flat(),
        };
      }),
    );
  });
}

// A set makes three combinations, and a steel check takes some 5 ms per member in each.
const MAX_SETS = { every: 66, alone: 132 };
const MAX_CASES_IN_PATTERNS = 6;

function actionsOf(loadCases: GeneratorLoadCase[], factors: Ec0Factors) {
  const variable = loadCases.filter(
    (c): c is VariableCase => c.actionType !== "G",
  );
  const of = (imposed: Patterns) => ({
    actions: variableActions(variable, imposed),
    imposed,
  });
  // Of two cases "alone" is every pattern there is.
  const many = of("alone").actions.filter(
    (a) => isImposed(a.kind) && a.cases.length > 2,
  );
  const fits = ({ actions }: { actions: VariableAction[] }, most: number) =>
    countSets(actions, factors) <= most;
  if (!many.length) return { ...of("every"), many: [] };
  const chosen =
    (many.every((a) => a.cases.length <= MAX_CASES_IN_PATTERNS) &&
      [of("every")].find((o) => fits(o, MAX_SETS.every))) ||
    [of("alone")].find((o) => fits(o, MAX_SETS.alone)) ||
    of("together");
  return { ...chosen, many: many.flatMap((a) => a.cases) };
}

/**
 * How the imposed cases act of which there are three or more in one category, and
 * which these are: every pattern of them can make too many combinations.
 */
export function imposedPatterns(
  loadCases: GeneratorLoadCase[],
  annex: Ec0Annex = "recommended",
): { patterns: Patterns; cases: GeneratorLoadCase[] } {
  const { imposed, many } = actionsOf(loadCases, EC0_FACTORS[annex]);
  return { patterns: imposed, cases: imposed === "every" ? [] : many };
}

export function generateEc0Combinations(
  loadCases: GeneratorLoadCase[],
  opts: Ec0Options = {},
): LoadCombination[] {
  const {
    annex = "recommended",
    includeUls = true,
    includeSls = true,
    includeFavorable = true,
    startId = 1,
    takenNames = [],
  } = opts;
  const factors = EC0_FACTORS[annex];
  const { gammaG, gammaGa, gammaGFavorable, gammaQ, psi0 } = factors;

  const permanent = loadCases.filter((c) => c.actionType === "G");
  const { actions } = actionsOf(loadCases, factors);
  const sets = variableSets(actions, factors);

  const out: LoadCombination[] = [];
  const usedNames = new Set(takenNames);
  let id = startId;

  const push = (
    name: string,
    limitState: "ULS" | "SLS",
    situation: string,
    load_case_factors: LoadCaseFactor[],
  ) => {
    // Guarantee unique combination names even when load-case names collide.
    const unique = freeName(name, usedNames);
    usedNames.add(unique);
    out.push({
      id: id++,
      name: unique,
      check: "ALL",
      situation,
      limit_state: limitState,
      load_case_factors,
    });
  };

  const gFactors = (gamma: number): LoadCaseFactor[] =>
    permanent.map((c) => ({ load_case_id: c.id, factor: gamma }));
  const atPsi0 = (cases: VariableCase[], gamma: number): LoadCaseFactor[] =>
    cases.map((c) => ({
      load_case_id: c.id,
      factor: round(gamma * psi0[c.actionType]),
    }));
  const actingIn = (set: VariableSet, gamma: number): LoadCaseFactor[] => [
    ...set.leading.map((c) => ({ load_case_id: c.id, factor: gamma })),
    ...atPsi0(set.beside, gamma),
  ];

  if (includeUls) {
    if (permanent.length > 0) {
      push(
        `ULS ${gammaGa ? "6.10a" : "6.10"} — permanent only`,
        "ULS",
        "Persistent",
        gFactors(gammaGa ?? gammaG),
      );
    }
    if (gammaGa && permanent.length > 0) {
      const accompanying = actions.filter((a) => psi0[a.kind] > 0);
      for (const row of rowsOf(accompanying.map((a) => a.beside))) {
        const acting = row.flat();
        if (!acting.length) continue;
        const left = accompanying.flatMap((a, i) =>
          a.cases.filter((c) => !row[i].includes(c)),
        );
        push(
          `ULS 6.10a — permanent with ${listed(acting.map(label))}` +
            (left.length ? `, without ${listed(left.map(label))}` : ""),
          "ULS",
          "Persistent",
          [...gFactors(gammaGa), ...atPsi0(acting, gammaQ)],
        );
      }
    }
    for (const set of sets) {
      const name = `ULS ${gammaGa ? "6.10b" : "6.10"} — ${set.title}`;
      const acting = actingIn(set, gammaQ);
      push(name, "ULS", "Persistent", [...gFactors(gammaG), ...acting]);
      if (includeFavorable && permanent.length > 0) {
        push(`${name}, G favorable`, "ULS", "Persistent", [
          ...gFactors(gammaGFavorable),
          ...acting,
        ]);
      }
    }
  }

  if (includeSls) {
    if (permanent.length > 0) {
      push(
        "SLS characteristic — permanent only",
        "SLS",
        "Characteristic",
        gFactors(1.0),
      );
    }
    for (const set of sets) {
      push(`SLS characteristic — ${set.title}`, "SLS", "Characteristic", [
        ...gFactors(1.0),
        ...actingIn(set, 1.0),
      ]);
    }
  }

  return out;
}
