// Puts the wind and snow of a hall into a model: the load cases, the EN 1990
// combinations with them, and a record of what was asked, from which the next
// time starts and by which it knows its own cases.

import {
  EN_TO_ACTION,
  en1990KindOf,
  isKindUnknown,
} from "~/lib/asce7Combinations";
import {
  generateEc0Combinations,
  withTimberDefaults,
  type ActionType,
  type Ec0Annex,
} from "~/lib/combinationGenerator";
import {
  followCombinations,
  type MovedReference,
} from "~/lib/combinationReferences";
import { annexIn, ownCombinations } from "~/lib/generatedCombinations";
import {
  hallLoads,
  toLoadCases,
  type HallLoads,
  type HallLoadsInput,
} from "~/lib/hallLoads/model";
import {
  windSnowOf,
  withWindSnow,
  type WindSnowRecord,
} from "~/lib/hallLoads/record";
import { loadsIn } from "~/lib/hallLoads/since";
import {
  getLoadCases,
  getLoadCombinations,
  withAnalysis,
} from "~/lib/modelTree";
import { freeName } from "~/lib/resultNames";
import type { Analysis, LoadCase, LoadCombination } from "~/types";
import type FERS from "~/types/extendedFERS";

export type Kinds = Record<number, ActionType>;

export interface HowToApply {
  /** Take out the wind and snow cases that were made some other way as well. */
  replaceOthers: boolean;
  /**
   * Whose EN 1990 combinations to make, in place of those FERS made before; null
   * leaves the list as it is.
   */
  combinations: Ec0Annex | null;
  /** What somebody says that cases are of which nothing else tells it. */
  kinds?: Kinds;
}

export interface AppliedHallLoads extends HallLoads {
  data: FERS;
  made: LoadCase[];
  /** No longer in the model: cases of other making, and made ones that are not made again. */
  gone: LoadCase[];
  /** They would have gone, but something else names them. */
  held: { loadCase: LoadCase; by: "combination" | "setting" }[];
  /** Wind and snow cases of other making that stay beside the new ones. */
  others: LoadCase[];
  /** Combinations FERS did not make: they stay. */
  own: LoadCombination[];
  /** What cases count as in the combinations of which nothing said it. */
  taken: { loadCase: LoadCase; kind: ActionType }[];
  moved: MovedReference[];
}

/** The load cases that settings name by id: the self-weight, a mass, a buckling run, a stiffness. */
function namedCases(analysis: Analysis): Set<number> {
  const refs = [
    analysis.buckling?.reference,
    ...(analysis.buckling?.references ?? []),
    analysis.modal?.stiffness_reference,
    analysis.seismic?.stiffness_reference,
    analysis.time_history?.stiffness_reference,
    analysis.time_history?.static_load,
  ].flatMap((ref) => (ref && "LoadCase" in ref ? [ref.LoadCase] : []));
  const masses = [
    ...(analysis.seismic?.mass_sources ?? []),
    ...(analysis.time_history?.mass_sources ?? []),
  ].map((source) => source.load_case_id);
  return new Set([...refs, ...masses, ...selfWeightCase(analysis)]);
}

const selfWeightCase = ({ options }: Analysis): number[] =>
  options?.enable_self_weight && options.self_weight_load_case_id != null
    ? [options.self_weight_load_case_id]
    : [];

/** The cases of which nothing says what they are; the one with the self-weight in it is permanent. */
export function untoldCases(
  data: FERS,
): { loadCase: LoadCase; kind: ActionType | null }[] {
  const permanent = selfWeightCase(data.analysis);
  return getLoadCases(data)
    .filter(isKindUnknown)
    .map((loadCase) => ({
      loadCase,
      kind: permanent.includes(loadCase.id) ? "G" : null,
    }));
}

/** The model with what somebody says its cases are, kept in them for the next time. */
export function withKinds(data: FERS, kinds: Kinds): FERS {
  return withAnalysis(data, {
    load_cases: getLoadCases(data).map((c) => {
      const kind = kinds[c.id];
      return kind
        ? withTimberDefaults(
            [{ ...c, action: EN_TO_ACTION[kind] }],
            () => kind,
            () => en1990KindOf(c),
          )[0]!
        : c;
    }),
  });
}

const isEmpty = (c: LoadCase) => loadsIn(c) === 0;

/** The model's wind and snow cases: those of the record and empty ones, and those of other making. */
export function windAndSnowCases(data: FERS, input: HallLoadsInput) {
  const record = windSnowOf(data);
  const cases = getLoadCases(data);
  const made = [input.wind && "W", input.groundSnow && "S"];
  const ofAKind = cases.filter((c) => made.includes(en1990KindOf(c)));
  const own = cases.filter(
    (c) =>
      record?.load_cases.some((r) => r.id === c.id && r.name === c.name) ||
      (isEmpty(c) && ofAKind.includes(c)),
  );
  const others = ofAKind.filter((c) => !own.includes(c));
  return { own, others };
}

/**
 * The wind and snow that `source` has a record of, made on a model that was built
 * anew. Throws a HallError where the new one is no hall for them.
 */
export function hallLoadsAgain(source: FERS | null, onto: FERS): FERS {
  const record = windSnowOf(source);
  if (!source || (!record?.wind && !record?.ground_snow)) return onto;
  const { annex, wind, ground_snow: groundSnow, hall: options } = record;
  return applyHallLoads(
    onto,
    { annex, wind, groundSnow, options },
    {
      replaceOthers: true,
      combinations:
        annexIn(getLoadCases(source), getLoadCombinations(source)) ??
        record.combinations ??
        (annex === "NL" ? "NL-CC2" : "recommended"),
    },
  ).data;
}

/** The id of each new case, and the leaving ones that stay after all. */
function places(
  data: FERS,
  leaving: LoadCase[],
  made: LoadCase[],
  staying: LoadCombination[],
) {
  const inSetting = namedCases(data.analysis);
  const selfWeight = selfWeightCase(data.analysis);
  const inCombination = new Set(
    staying.flatMap((c) =>
      (c.load_case_factors ?? []).map((f) => f.load_case_id),
    ),
  );
  const left = new Set(leaving);
  const heirOf = (is: (old: LoadCase) => boolean) => {
    const old = [...left].find(is);
    if (old) left.delete(old);
    return old;
  };
  const ids = made.map((c) => heirOf((old) => old.name === c.name)?.id);
  // A mass or a stiffness that names the snow goes on naming the snow.
  const snow = made.findIndex((c) => c.action === "Snow");
  const oldSnow =
    snow < 0 || ids[snow] !== undefined
      ? undefined
      : heirOf(
          (old) =>
            en1990KindOf(old) === "S" &&
            inSetting.has(old.id) &&
            !inCombination.has(old.id) &&
            !selfWeight.includes(old.id),
        );
  if (oldSnow) ids[snow] = oldSnow.id;

  const isNamed = (c: LoadCase) =>
    inCombination.has(c.id) || inSetting.has(c.id);
  const free = [...left]
    .filter((c) => !isNamed(c))
    .map((c) => c.id)
    .sort((a, b) => a - b);
  let last = Math.max(0, ...getLoadCases(data).map((c) => c.id));
  return {
    ids: ids.map((id) => id ?? free.shift() ?? ++last),
    held: [...left]
      .filter(isNamed)
      .map((loadCase): AppliedHallLoads["held"][number] => ({
        loadCase,
        by: inCombination.has(loadCase.id) ? "combination" : "setting",
      })),
  };
}

export function applyHallLoads(
  given: FERS,
  input: HallLoadsInput,
  { replaceOthers, combinations, kinds = {} }: HowToApply,
): AppliedHallLoads {
  const taken = (combinations ? untoldCases(given) : []).flatMap(
    ({ loadCase, kind }) =>
      kinds[loadCase.id] ? [] : [{ loadCase, kind: kind ?? ("Q" as const) }],
  );
  const data = combinations
    ? withKinds(given, {
        ...Object.fromEntries(
          taken
            .filter(({ kind }) => kind !== "Q")
            .map(({ loadCase, kind }) => [loadCase.id, kind]),
        ),
        ...kinds,
      })
    : given;

  const loads = hallLoads(data, input);
  const cases = getLoadCases(data);
  const before = getLoadCombinations(data);
  // By what the cases counted as when the combinations were made.
  const own = combinations
    ? ownCombinations(getLoadCases(given), before)
    : before;

  const found = windAndSnowCases(data, input);
  const leaving = [...found.own, ...(replaceOthers ? found.others : [])];
  const others = found.others.filter((c) => !leaving.includes(c));
  const names = new Set(
    cases.filter((c) => !leaving.includes(c)).map((c) => c.name),
  );
  const fresh = toLoadCases(data, loads, 0).map((c) => ({
    ...c,
    name: freeName(c.name, names),
  }));
  const { ids, held } = places(data, leaving, fresh, own);
  const made = fresh.map((c, i) => ({ ...c, id: ids[i]! }));
  const kept = cases.filter(
    (c) => !leaving.includes(c) || held.some((h) => h.loadCase === c),
  );
  const isMadeAgain = (c: LoadCase) =>
    found.own.includes(c) && made.some((m) => m.name === c.name);

  const kindOf = (list: LoadCase[]) => (id: number) =>
    en1990KindOf(list.find((c) => c.id === id)!);
  const all = combinations
    ? withTimberDefaults([...kept, ...made], kindOf([...kept, ...made]))
    : [...kept, ...withTimberDefaults(made, kindOf(made))];
  const after = combinations
    ? withOwn(
        generateEc0Combinations(
          all.map((c) => ({
            id: c.id,
            name: c.name,
            // A saved case keeps no imposed category; the one just chosen counts.
            actionType: (!ids.includes(c.id) && kinds[c.id]) || en1990KindOf(c),
          })),
          { annex: combinations },
        ),
        own,
      )
    : before;
  const { analysis, moved } = combinations
    ? followCombinations(data.analysis, before, after)
    : { analysis: data.analysis, moved: [] };

  const lastMade = combinations ?? windSnowOf(given)?.combinations;
  const record: WindSnowRecord = {
    annex: input.wind?.annex ?? input.annex ?? "EN",
    wind: input.wind,
    ground_snow: input.groundSnow,
    ...(input.options &&
      Object.keys(input.options).length > 0 && { hall: input.options }),
    ...(lastMade && { combinations: lastMade }),
    load_cases: made.map((c) => ({
      id: c.id,
      name: c.name,
      loads: loadsIn(c),
    })),
  };
  return {
    ...loads,
    data: withWindSnow(
      withAnalysis(data, {
        ...analysis,
        load_cases: all,
        load_combinations: after,
      }),
      record,
    ),
    made: ids.map((id) => all.find((c) => c.id === id)!),
    gone: leaving.filter((c) => !kept.includes(c) && !isMadeAgain(c)),
    held,
    others,
    own,
    taken: taken.filter(({ loadCase }) =>
      kept.some((c) => c.id === loadCase.id),
    ),
    moved,
  };
}

/** The made combinations, and behind them those of somebody's own. */
function withOwn(
  made: LoadCombination[],
  own: LoadCombination[],
): LoadCombination[] {
  const names = new Set(made.map((c) => c.name));
  return [
    ...made,
    ...own.map((c, i) => {
      const name = freeName(c.name, names);
      names.add(name);
      return { ...c, id: made.length + 1 + i, name };
    }),
  ];
}
