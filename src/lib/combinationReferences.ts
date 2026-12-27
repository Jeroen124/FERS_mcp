// An imperfection, a check, a requested result, a buckling run and a stiffness
// reference name load combinations by id. A list that is made again gives those ids
// to other combinations: a sway on [1, 2] stayed on two sets without snow or wind,
// and a frame at 1.04 read 0.97 (2026-12-27). So they follow.

import type { Analysis, LoadCombination } from "~/types";
import type { BucklingRef } from "~/lib/bucklingReferences";

type Combination = Pick<
  LoadCombination,
  "id" | "limit_state" | "load_case_factors"
>;

export interface MovedReference {
  what: string;
  was: number[];
  now: number[];
  /** The new list has the same combinations; if not, these stand for them. */
  same: boolean;
  /** It names one combination and not a list: the most similar one stands for it. */
  single?: true;
}

const factorsOf = (c: Combination) =>
  new Map(
    (c.load_case_factors ?? [])
      .filter((f) => f.factor)
      .map((f) => [f.load_case_id, f.factor]),
  );

/** How far the factors of two combinations are apart, squared. */
function apart(a: Combination, b: Combination): number {
  const [x, y] = [factorsOf(a), factorsOf(b)];
  return [...new Set([...x.keys(), ...y.keys()])].reduce(
    (sum, id) => sum + ((x.get(id) ?? 0) - (y.get(id) ?? 0)) ** 2,
    0,
  );
}

const SAME = 1e-9;
const stateOf = (c: Combination) => c.limit_state ?? null;

export function followCombinations(
  analysis: Analysis,
  before: Combination[],
  after: Combination[],
): { analysis: Analysis; moved: MovedReference[] } {
  const moved: MovedReference[] = [];
  const inState = (c: Combination) => {
    const some = after.filter((n) => stateOf(n) === stateOf(c));
    return some.length ? some : after;
  };
  const nearest = (c: Combination): Combination =>
    inState(c).reduce((best, n) => (apart(c, n) < apart(c, best) ? n : best));
  const isSame = (c: Combination, n: Combination) =>
    apart(c, n) < SAME && stateOf(c) === stateOf(n);

  /** A list goes to the same ones; where it named all of a limit state, or one is gone, to all of it. */
  const list = (what: string, ids: number[]): number[] => {
    const named = before.filter((c) => ids.includes(c.id));
    if (!named.length) return ids;
    let same = true;
    const now = new Set<Combination>();
    for (const state of new Set(named.map(stateOf))) {
      const some = named.filter((c) => stateOf(c) === state);
      const whole =
        some.length === before.filter((c) => stateOf(c) === state).length;
      const found = some.map(nearest);
      const kept = some.every((c, i) => isSame(c, found[i]!));
      for (const c of whole || !kept ? inState(some[0]!) : found) now.add(c);
      if (!whole && !kept) same = false;
    }
    const next = after.filter((c) => now.has(c)).map((c) => c.id);
    if (!same || next.join() !== ids.join())
      moved.push({ what, was: ids, now: next, same });
    return next;
  };

  const refs = (what: string, given: BucklingRef[]): BucklingRef[] => {
    const [was, now]: [number[], number[]] = [[], []];
    let same = true;
    const next = given.map((ref) => {
      if (!("LoadCombination" in ref)) return ref;
      const old = before.find((c) => c.id === ref.LoadCombination);
      if (!old) return ref;
      const to = nearest(old);
      was.push(old.id);
      now.push(to.id);
      if (!isSame(old, to)) same = false;
      return { LoadCombination: to.id };
    });
    if (!same || was.join() !== now.join())
      moved.push({ what, was, now: [...new Set(now)], same, single: true });
    return next.filter(
      (r, i) =>
        !("LoadCombination" in r) ||
        next.findIndex(
          (o) =>
            "LoadCombination" in o && o.LoadCombination === r.LoadCombination,
        ) === i,
    );
  };

  if (!before.length || !after.length) return { analysis, moved };
  const next: Analysis = { ...analysis };
  if (next.imperfection_cases)
    next.imperfection_cases = next.imperfection_cases.map((c) => ({
      ...c,
      load_combinations: list(
        `imperfection ${c.imperfection_case_id}`,
        c.load_combinations ?? [],
      ),
    }));
  if (next.unity_checks)
    next.unity_checks = next.unity_checks.map((c) =>
      c.load_combination_ids?.length
        ? {
            ...c,
            load_combination_ids: list(
              `check "${c.id}"`,
              c.load_combination_ids,
            ),
          }
        : c,
    );
  if (next.options?.result_requests)
    next.options = {
      ...next.options,
      result_requests: next.options.result_requests.map((r, i) =>
        r.load_combination_ids?.length
          ? {
              ...r,
              load_combination_ids: list(
                `result request ${i + 1}`,
                r.load_combination_ids,
              ),
            }
          : r,
      ),
    };
  const block = <B extends object>(
    name: string,
    settings: B,
    fields: (keyof B & string)[],
  ): B => ({
    ...settings,
    ...Object.fromEntries(
      fields
        .filter((field) => settings[field])
        .map((field) => [
          field,
          refs(`${name}.${field}`, [settings[field] as BucklingRef])[0],
        ]),
    ),
  });
  if (next.buckling)
    next.buckling = block("buckling", next.buckling, ["reference"]);
  if (next.modal)
    next.modal = block("modal", next.modal, ["stiffness_reference"]);
  if (next.seismic)
    next.seismic = block("seismic", next.seismic, ["stiffness_reference"]);
  if (next.time_history)
    next.time_history = block("time_history", next.time_history, [
      "stiffness_reference",
      "static_load",
    ]);
  if (next.buckling?.references)
    next.buckling = {
      ...next.buckling,
      references: refs("buckling.references", next.buckling.references),
    };
  return { analysis: next, moved };
}

/** A buckling run or a stiffness is that of one combination: no list can stand for it. */
export const namesOneCombination = (analysis: Analysis): boolean =>
  [
    analysis.buckling?.reference,
    ...(analysis.buckling?.references ?? []),
    analysis.modal?.stiffness_reference,
    analysis.seismic?.stiffness_reference,
    analysis.time_history?.stiffness_reference,
    analysis.time_history?.static_load,
  ].some((ref) => ref && "LoadCombination" in ref);
