// src/lib/bucklingRuns.ts
// One buckling run per reference load. The engine fills `buckling_runs` only
// when the settings resolve to more than one reference, and then
// `results.buckling` holds the first run that succeeded — not necessarily
// run 0 — so the UI reads runs through here rather than `.buckling` directly.

import type { BucklingResults, ResultsBundle } from "~/types";
import type { BucklingRef } from "~/lib/bucklingReferences";

export interface BucklingRunView {
  reference: BucklingRef | null;
  results: BucklingResults | null;
  /** Set when this reference failed; the other runs still stand. */
  error: string | null;
}

type BundleLike = Pick<ResultsBundle, "buckling" | "buckling_runs"> | null;

export function bucklingRunsOf(bundle: BundleLike): BucklingRunView[] {
  const runs = bundle?.buckling_runs;
  if (runs && runs.length > 0) {
    return runs.map((r) => ({
      reference: r.reference,
      results: r.results ?? null,
      error: r.error ?? null,
    }));
  }
  const single = bundle?.buckling;
  return single
    ? [{ reference: single.reference ?? null, results: single, error: null }]
    : [];
}

/**
 * The run shown first: the first that succeeded, which is the one
 * `results.buckling` carries (a copy, not the same object, once parsed).
 */
export function defaultBucklingRun(bundle: BundleLike): number {
  const ok = bucklingRunsOf(bundle).findIndex((r) => r.results !== null);
  return ok >= 0 ? ok : 0;
}

export function activeBuckling(
  bundle: BundleLike,
  runIndex: number,
): BucklingResults | null {
  const runs = bucklingRunsOf(bundle);
  return runs[runIndex]?.results ?? null;
}

export interface NamedLoads {
  loadCases: ReadonlyArray<{ id: number; name?: string | null }>;
  combinations: ReadonlyArray<{ id: number; name?: string | null }>;
}

/** "LC 1 — G" / "CO 2 — ULS 2", as the settings dialog names them. */
export function bucklingRunLabel(
  ref: BucklingRef | null,
  loads: NamedLoads,
): string {
  if (!ref) return "—";
  const [prefix, id, list] =
    "LoadCase" in ref
      ? ["LC", ref.LoadCase, loads.loadCases]
      : ["CO", ref.LoadCombination, loads.combinations];
  const name = list.find((l) => l.id === id)?.name;
  return `${prefix} ${id}${name ? ` — ${name}` : ""}`;
}

/** A load case or combination's result set, as ResultsContext keys it. */
export interface ResultSetKey {
  type: "loadcase" | "loadcombination";
  id: string;
}

type ResultSets = Pick<ResultsBundle, "loadcases" | "loadcombinations"> | null;

/**
 * The result set a buckling run was made for: α_cr is the factor on that
 * load, so the run's modes belong with it. A result set says which load it is
 * (`result_type`); one saved before it did is found by the model's name for
 * the load. Null when the bundle holds no result set for the reference.
 */
export function runResultKey(
  bundle: ResultSets,
  ref: BucklingRef | null,
  loads: NamedLoads,
): ResultSetKey | null {
  if (!bundle || !ref) return null;
  const isCase = "LoadCase" in ref;
  const id = isCase ? ref.LoadCase : ref.LoadCombination;
  const type = isCase ? "loadcase" : "loadcombination";
  const tag = isCase ? "Loadcase" : "Loadcombination";
  const entries = Object.entries(
    (isCase ? bundle.loadcases : bundle.loadcombinations) ?? {},
  );
  const says = (r: (typeof entries)[number][1]) =>
    (r?.result_type as Record<string, number> | undefined)?.[tag];
  const byType = entries.find(([, r]) => says(r) === id);
  if (byType) return { type, id: byType[0] };
  const name = (isCase ? loads.loadCases : loads.combinations).find(
    (l) => l.id === id,
  )?.name;
  if (!name) return null;
  const byName = entries.find(
    ([key, r]) => says(r) == null && (r?.name === name || key === name),
  );
  return byName ? { type, id: byName[0] } : null;
}

export interface RunsByResult {
  /** The run made for this result set, if any. */
  of: (type: ResultSetKey["type"], id: string) => number | undefined;
}

/** Which run belongs to which result set of the bundle. */
export function runsByResult(
  bundle: (ResultSets & BundleLike) | null,
  loads: NamedLoads,
): RunsByResult {
  const byKey = new Map<string, number>();
  bucklingRunsOf(bundle).forEach((run, index) => {
    const key = runResultKey(bundle, run.reference, loads);
    const at = key && `${key.type}\u0000${key.id}`;
    // The first run made for a load is the one that load brings along.
    if (at != null && !byKey.has(at)) byKey.set(at, index);
  });
  return { of: (type, id) => byKey.get(`${type}\u0000${id}`) };
}
