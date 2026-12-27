/**
 * EN 1990 (Eurocode 0) load-combination generator.
 *
 * All partial and ψ factors are the EN 1990 Annex A1 *recommended values*
 * (i.e. the CEN-default National Annex):
 *   γ_G = 1.35 unfavorable / 1.00 favorable, γ_Q = 1.50,
 *   ψ0 = 0.7 imposed loads (categories A–D), ψ0 = 0.5 snow (sites ≤ 1000 m
 *   above sea level), ψ0 = 0.6 wind and temperature (EN 1990 Table A1.1 / A1.2(B)).
 * National Annexes may override these — generated factors stay editable in
 * the Load Combinations table.
 *
 * ULS uses expression 6.10 (not the 6.10a/6.10b alternative); SLS uses the
 * characteristic combination (6.14b). Every variable load case takes a turn
 * as the leading action Q_k,1 (γ_Q · 1.0); the remaining variable cases enter
 * as accompanying actions (γ_Q · ψ0). Of the wind cases a combination holds one:
 * "Wind +X" and "Wind -X" together would cancel. Of the temperature cases it holds
 * one or none: heat pushes on one member and relieves the next.
 */
import type { LoadCombination, LoadCaseFactor, LoadDuration } from "~/types";
import { freeName } from "./resultNames";

export type ActionType = "G" | "Q" | "S" | "W" | "T";
type VariableActionType = Exclude<ActionType, "G">;
type VariableCase = GeneratorLoadCase & { actionType: VariableActionType };

export interface GeneratorLoadCase {
  id: number;
  name: string;
  actionType: ActionType;
}

export interface Ec0Options {
  /** Emit ULS 6.10 combinations. Default true. */
  includeUls?: boolean;
  /** Emit SLS characteristic (6.14b) combinations. Default true. */
  includeSls?: boolean;
  /** Emit γ_G = 1.00 (favorable-permanent) ULS variants, relevant when the
      permanent action stabilises (e.g. wind uplift). Default true. */
  includeFavorable?: boolean;
  /** id of the first generated combination. Default 1. */
  startId?: number;
  /** Names the model has already: these combinations are added to its own. */
  takenNames?: string[];
}

export const GAMMA_G_UNFAVORABLE = 1.35;
export const GAMMA_G_FAVORABLE = 1.0;
export const GAMMA_Q = 1.5;
export const PSI0: Record<VariableActionType, number> = {
  Q: 0.7,
  S: 0.5,
  W: 0.6,
  T: 0.6,
};

/**
 * What the timber check (EN 1995-1-1) reads from a load case: its load-duration
 * class (Table 2.2's examples; for temperature DIN EN 1995-1-1/NA) and ψ2 (EN 1990
 * Table A1.1: imposed categories A/B, snow at sites up to 1000 m, wind,
 * temperature). A permanent action is fully quasi-permanent.
 */
export const TIMBER_ACTION_DEFAULTS: Record<
  ActionType,
  { load_duration: LoadDuration; psi_2: number }
> = {
  G: { load_duration: "Permanent", psi_2: 1.0 },
  Q: { load_duration: "MediumTerm", psi_2: 0.3 },
  S: { load_duration: "ShortTerm", psi_2: 0 },
  W: { load_duration: "ShortTerm", psi_2: 0 },
  T: { load_duration: "MediumTerm", psi_2: 0 },
};

/** Fills a case's duration and ψ2 from its action type; a value already set stays. */
export function withTimberDefaults<
  C extends {
    id: number;
    load_duration?: LoadDuration | null;
    psi_2?: number | null;
  },
>(cases: C[], actionOf: (id: number) => ActionType): C[] {
  return cases.map((c) => {
    const d = TIMBER_ACTION_DEFAULTS[actionOf(c.id)];
    return {
      ...c,
      load_duration: c.load_duration ?? d.load_duration,
      psi_2: c.psi_2 ?? d.psi_2,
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

/** The action type a load case's name states, or null where it does not tell. */
export function actionTypeInName(name: string): ActionType | null {
  const n = name.toLowerCase().replace(/_/g, " ");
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
  return /\blive\b|imposed/.test(n) ? "Q" : null;
}

/**
 * Best-effort action-type guess from a load-case name (used as the dialog
 * default; the user confirms). Falls back to imposed (Q).
 */
export const guessActionType = (name: string): ActionType =>
  actionTypeInName(name) ?? "Q";

export function generateEc0Combinations(
  loadCases: GeneratorLoadCase[],
  opts: Ec0Options = {},
): LoadCombination[] {
  const {
    includeUls = true,
    includeSls = true,
    includeFavorable = true,
    startId = 1,
    takenNames = [],
  } = opts;

  const permanent = loadCases.filter((c) => c.actionType === "G");
  const variable = loadCases.filter(
    (c): c is VariableCase => c.actionType !== "G",
  );
  const windCases = variable.filter((c) => c.actionType === "W");
  const temperatures = variable.filter((c) => c.actionType === "T");

  const out: LoadCombination[] = [];
  const usedNames = new Set(takenNames);
  let id = startId;

  const push = (
    name: string,
    limitState: "ULS" | "SLS",
    situation: string,
    factors: LoadCaseFactor[],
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
      load_case_factors: factors,
    });
  };

  const gFactors = (gamma: number): LoadCaseFactor[] =>
    permanent.map((c) => ({ load_case_id: c.id, factor: gamma }));

  const label = (c: GeneratorLoadCase) => c.name || `LC ${c.id}`;

  /**
   * The variable cases that act together with `lead`: once per wind case, without a
   * temperature and once per temperature case.
   */
  const setsLedBy = (
    lead: VariableCase,
  ): { title: string; acting: VariableCase[] }[] => {
    const winds = windCases.includes(lead) ? [lead] : windCases;
    const heats = temperatures.includes(lead)
      ? [lead]
      : [null, ...temperatures];
    return heats.flatMap((heat) =>
      (winds.length ? winds : [null]).map((wind) => {
        const beside = [windCases.length > 1 ? wind : null, heat].filter(
          (c): c is VariableCase => c !== null && c !== lead,
        );
        return {
          title:
            `leading ${label(lead)}` +
            (beside.length ? `, with ${beside.map(label).join(" and ")}` : ""),
          acting: variable.filter(
            (c) =>
              c === wind ||
              c === heat ||
              (c.actionType !== "W" && c.actionType !== "T"),
          ),
        };
      }),
    );
  };

  if (includeUls) {
    if (permanent.length > 0) {
      // 6.10 with no variable actions — governs when variables are favorable
      // (they then enter with γ = 0, i.e. are simply omitted).
      push(
        "ULS 6.10 — permanent only",
        "ULS",
        "Persistent",
        gFactors(GAMMA_G_UNFAVORABLE),
      );
    }
    for (const lead of variable) {
      for (const { title, acting } of setsLedBy(lead)) {
        const variableFactors: LoadCaseFactor[] = acting.map((c) => ({
          load_case_id: c.id,
          factor: c === lead ? GAMMA_Q : round(GAMMA_Q * PSI0[c.actionType]),
        }));
        push(`ULS 6.10 — ${title}`, "ULS", "Persistent", [
          ...gFactors(GAMMA_G_UNFAVORABLE),
          ...variableFactors,
        ]);
        if (includeFavorable && permanent.length > 0) {
          push(`ULS 6.10 — ${title}, G favorable`, "ULS", "Persistent", [
            ...gFactors(GAMMA_G_FAVORABLE),
            ...variableFactors,
          ]);
        }
      }
    }
  }

  if (includeSls) {
    if (permanent.length > 0 && variable.length === 0) {
      push(
        "SLS characteristic — permanent only",
        "SLS",
        "Characteristic",
        gFactors(1.0),
      );
    }
    for (const lead of variable) {
      for (const { title, acting } of setsLedBy(lead)) {
        push(`SLS characteristic — ${title}`, "SLS", "Characteristic", [
          ...gFactors(1.0),
          ...acting.map((c) => ({
            load_case_id: c.id,
            factor: c === lead ? 1.0 : PSI0[c.actionType],
          })),
        ]);
      }
    }
  }

  return out;
}
