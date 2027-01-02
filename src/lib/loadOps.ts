/**
 * Load identity + pure edit/delete operations shared by the viewport glyphs,
 * the context menu, and the edit dialog. A `LoadRef` uniquely identifies one
 * applied load by its kind, id, and owning load case.
 */
import type FERS from "~/types/extendedFERS";
import type { LoadCase } from "~/types";
import { getLoadCases, withAnalysis } from "./modelTree";

export type LoadKind =
  | "nodal-load"
  | "nodal-moment"
  | "member-point-load"
  | "member-point-moment"
  | "distributed"
  | "surface"
  | "solid";

export interface LoadRef<Kind extends LoadKind = LoadKind> {
  kind: Kind;
  id: number;
  loadCaseId: number;
}

type ArrayKey =
  | "nodal_loads"
  | "nodal_moments"
  | "member_point_loads"
  | "member_point_moments"
  | "distributed_loads"
  | "surface_loads"
  | "solid_loads";

export interface LoadKindMeta {
  arrayKey: ArrayKey;
  /** English default for the load-kind name shown in menus and dialogs. */
  label: string;
  /**
   * i18next key for `label`. This module is pure (no React), so consumers
   * render it as `t(meta.labelKey, meta.label)` — calling i18next.t() here at
   * module scope would freeze the text to whichever language loaded first.
   */
  labelKey: string;
  /** Workspace table key under the "loading" category. Undefined = no table. */
  tableKey?: string;
}

export const LOAD_KIND_META: Record<LoadKind, LoadKindMeta> = {
  "nodal-load": {
    arrayKey: "nodal_loads",
    label: "Point Load",
    labelKey: "loads.kind.nodalLoad",
    tableKey: "nodalloads",
  },
  // Nodal moments have no dedicated workspace table — edit via the dialog only.
  "nodal-moment": {
    arrayKey: "nodal_moments",
    label: "Moment",
    labelKey: "loads.kind.nodalMoment",
  },
  "member-point-load": {
    arrayKey: "member_point_loads",
    label: "Member Point Load",
    labelKey: "loads.kind.memberPointLoad",
    tableKey: "memberpointloads",
  },
  "member-point-moment": {
    arrayKey: "member_point_moments",
    label: "Member Point Moment",
    labelKey: "loads.kind.memberPointMoment",
    tableKey: "memberpointmoments",
  },
  distributed: {
    arrayKey: "distributed_loads",
    label: "Distributed Load",
    labelKey: "loads.kind.distributed",
    tableKey: "distributedloads",
  },
  surface: {
    arrayKey: "surface_loads",
    label: "Surface Load",
    labelKey: "loads.kind.surface",
    tableKey: "surfaceloads",
  },
  solid: {
    arrayKey: "solid_loads",
    label: "Load on a Face",
    labelKey: "loads.kind.solid",
    tableKey: "solidloads",
  },
};

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyLoad = { id: number } & Record<string, any>;

function loadArray(lc: LoadCase, key: ArrayKey): AnyLoad[] {
  return (lc as unknown as Record<string, AnyLoad[] | undefined>)[key] ?? [];
}

/** The raw load object for a ref, or undefined if it no longer exists. */
export function getLoad(data: FERS, ref: LoadRef): AnyLoad | undefined {
  const lc = getLoadCases(data).find((c) => c.id === ref.loadCaseId);
  if (!lc) return undefined;
  return loadArray(lc, LOAD_KIND_META[ref.kind].arrayKey).find(
    (x) => x.id === ref.id,
  );
}

/** Merge `patch` into the referenced load. */
export function updateLoad(
  data: FERS,
  ref: LoadRef,
  patch: Record<string, unknown>,
): FERS {
  const key = LOAD_KIND_META[ref.kind].arrayKey;
  return withAnalysis(data, {
    load_cases: getLoadCases(data).map((lc) =>
      lc.id !== ref.loadCaseId
        ? lc
        : {
            ...lc,
            [key]: loadArray(lc, key).map((x) =>
              x.id === ref.id ? { ...x, ...patch } : x,
            ),
          },
    ),
  });
}

/**
 * A line load with a new start size. The end follows while the two are equal,
 * so one number typed on a new load (0 at both ends) is not a triangle.
 */
export function withStartSize<
  T extends { magnitude: number; end_magnitude: number },
>(load: T, magnitude: number): T {
  return load.end_magnitude === load.magnitude
    ? { ...load, magnitude, end_magnitude: magnitude }
    : { ...load, magnitude };
}

/** Remove the referenced load from its load case. */
export function deleteLoad(data: FERS, ref: LoadRef): FERS {
  const key = LOAD_KIND_META[ref.kind].arrayKey;
  return withAnalysis(data, {
    load_cases: getLoadCases(data).map((lc) =>
      lc.id !== ref.loadCaseId
        ? lc
        : { ...lc, [key]: loadArray(lc, key).filter((x) => x.id !== ref.id) },
    ),
  });
}

export function loadRefEquals(a: LoadRef | null, b: LoadRef | null): boolean {
  return (
    !!a &&
    !!b &&
    a.kind === b.kind &&
    a.id === b.id &&
    a.loadCaseId === b.loadCaseId
  );
}
