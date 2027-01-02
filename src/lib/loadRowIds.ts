import type FERS from "~/types/extendedFERS";

export const LOAD_KEYS = [
  "nodal_loads",
  "distributed_loads",
  "member_point_loads",
  "member_point_moments",
  "surface_loads",
  "temperature_loads",
  "solid_loads",
] as const;
export type LoadKey = (typeof LOAD_KEYS)[number];

const rowIds = new WeakMap<object, number>();
let lastRowId = 0;

export const newRowId = () => ++lastRowId;

/**
 * The number a load has in its table, which it keeps through an edit, an undo
 * and a move to another case. Its place changes with the case, and its `id` may
 * be there twice: the connector numbers the loads of every case from 1.
 */
export function rowIdOf(load: object): number {
  const known = rowIds.get(load);
  if (known !== undefined) return known;
  const rowId = newRowId();
  rowIds.set(load, rowId);
  return rowId;
}

/** The load that takes the place of the one with this row. */
export function inRow<T extends object>(load: T, rowId: number): T {
  rowIds.set(load, rowId);
  return load;
}

/** For a model that is read anew: the loads that are in both keep their rows. */
export function keepLoadRows(before: FERS | null, next: FERS): void {
  const cases = before?.analysis.load_cases ?? [];
  for (const lc of next.analysis.load_cases ?? []) {
    const was = cases.find(({ id }) => id === lc.id);
    for (const key of LOAD_KEYS)
      lc[key]?.forEach((load, i) => {
        const old = was?.[key]?.[i];
        if (old?.id === load.id) inRow(load, rowIdOf(old));
      });
  }
}
