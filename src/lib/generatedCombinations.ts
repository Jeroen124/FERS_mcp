// Which of a model's combinations FERS made itself and nobody changed since: those
// may be made again, the ones that somebody wrote stay.

import { en1990KindOf } from "~/lib/asce7Combinations";
import {
  EC0_ANNEXES,
  isMadeBy,
  type Ec0Annex,
} from "~/lib/combinationGenerator";
import { autoCombinationFactor } from "~/lib/mcp-modelBuilders";
import type { LoadCase, LoadCombination } from "~/types";

/** A start model's: ULS 1.35G + 1.5Q and SLS characteristic G + Q (EN 1990, eq. 6.10). */
export function startCombinations(variable: string) {
  return [
    {
      id: 1,
      name: `ULS: 1.35G + 1.5${variable}`,
      load_case_factors: [
        { load_case_id: 1, factor: 1.35 },
        { load_case_id: 2, factor: 1.5 },
      ],
      situation: "Persistent",
      check: "ALL",
      limit_state: "ULS",
    },
    {
      id: 2,
      name: `SLS: G + ${variable}`,
      load_case_factors: [
        { load_case_id: 1, factor: 1 },
        { load_case_id: 2, factor: 1 },
      ],
      situation: "Characteristic",
      check: "ALL",
      limit_state: "SLS",
    },
  ];
}

const content = (c: {
  name: string;
  limit_state?: string | null;
  load_case_factors: { load_case_id: number; factor: number }[];
}): string =>
  JSON.stringify([
    c.name,
    c.limit_state,
    c.load_case_factors.map((f) => [f.load_case_id, f.factor]),
  ]);
const OF_A_START = new Set(["S", "Q"].flatMap(startCombinations).map(content));

const kindIn = (cases: LoadCase[]) => {
  const kinds = new Map(cases.map((c) => [c.id, en1990KindOf(c)]));
  return (id: number) => kinds.get(id);
};
/** A model an agent wrote may lack either. */
const whole = (c: LoadCombination): LoadCombination => ({
  ...c,
  name: c.name ?? "",
  load_case_factors: c.load_case_factors ?? [],
});

/** The ones somebody wrote, or changed since FERS made them. */
export function ownCombinations(
  cases: LoadCase[],
  combinations: LoadCombination[],
): LoadCombination[] {
  const kindOf = kindIn(cases);
  const isOfABuilder = (c: LoadCombination) =>
    autoCombinationFactor(
      c,
      c.load_case_factors.map((f) => f.load_case_id),
    ) !== null;
  return combinations.filter((given) => {
    const c = whole(given);
    return (
      !OF_A_START.has(content(c)) &&
      !isOfABuilder(c) &&
      !EC0_ANNEXES.some((annex) => isMadeBy(annex, c, kindOf))
    );
  });
}

/** Whose factors most of the ULS combinations have that FERS made; null where it made none. */
export function annexIn(
  cases: LoadCase[],
  combinations: LoadCombination[],
): Ec0Annex | null {
  const kindOf = kindIn(cases);
  const uls = combinations.map(whole).filter((c) => c.limit_state === "ULS");
  const [most] = EC0_ANNEXES.map((annex) => ({
    annex,
    count: uls.filter((c) => isMadeBy(annex, c, kindOf)).length,
  })).sort((a, b) => b.count - a.count);
  return most!.count ? most!.annex : null;
}
