// A surface load by what it is: that sets its direction, what its size is given per,
// and the load case it goes into.

import {
  en1990KindOf,
  EN_TO_ACTION,
  isKindUnknown,
  isWithoutEn1990Kind,
} from "~/lib/asce7Combinations";
import { isImposed, type ActionType } from "~/lib/combinationGenerator";
import { dot, scale, type Vec3 } from "~/lib/geometry";
import { downOf } from "~/lib/gravityDirection";
import type { LoadRef } from "~/lib/loadOps";
import { getLoadCases, getNodes, withAnalysis } from "~/lib/modelTree";
import { freeName } from "~/lib/resultNames";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import { PERMANENT_CASE_NAME } from "~/lib/selfWeight";
import type { LoadCase, SurfaceLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  carriedBy,
  upOf,
  waysToCarry,
  type Bearing,
  type Trouble,
  type Way,
} from "./carriers";
import {
  flatten,
  heightOver,
  overlapOf,
  planeOf,
  reachOf,
  signedArea,
} from "./plane";

export const SURFACE_KINDS = ["weight", "snow", "floor", "wind"] as const;
export type SurfaceKind = (typeof SURFACE_KINDS)[number];

const CASE: Record<SurfaceKind, { action: ActionType; name: string }> = {
  weight: { action: "G", name: PERMANENT_CASE_NAME },
  snow: { action: "S", name: "S - Snow" },
  floor: { action: "Q", name: "Q - Floor load" },
  wind: { action: "W", name: "W - Wind" },
};

/** What the loads of a case are; null where the case does not say, or is of another sort. */
export function surfaceKindOf(loadCase: LoadCase): SurfaceKind | null {
  if (isKindUnknown(loadCase) || isWithoutEn1990Kind(loadCase)) return null;
  const action = en1990KindOf(loadCase);
  if (isImposed(action)) return "floor";
  return SURFACE_KINDS.find((kind) => CASE[kind].action === action) ?? null;
}

/** Snow and floor loads are given per area of ground, weight and wind per area of the surface. */
export const isPerGround = (kind: SurfaceKind | null): boolean =>
  kind === "snow" || kind === "floor";

export const goesIn = (kind: SurfaceKind, loadCase: LoadCase): boolean =>
  isKindUnknown(loadCase) || surfaceKindOf(loadCase) === kind;

/** The load case a surface load of this kind goes into, or null for a new one. */
export function caseForSurface(
  data: FERS,
  kind: SurfaceKind,
  onScreen?: number,
): LoadCase | null {
  const cases = getLoadCases(data);
  const shown = cases.find(({ id }) => id === onScreen);
  if (shown && goesIn(kind, shown)) return shown;
  return cases.find((lc) => surfaceKindOf(lc) === kind) ?? null;
}

/** The name a new case for this kind gets. */
export const newCaseName = (data: FERS, kind: SurfaceKind): string =>
  freeName(
    CASE[kind].name,
    new Set(getLoadCases(data).map(({ name }) => name)),
  );

const newId = (all: { id: number }[]) =>
  all.reduce((last, { id }) => Math.max(last, id), 0) + 1;

function withNewCase(
  data: FERS,
  kind: SurfaceKind,
): { data: FERS; id: number } {
  const cases = getLoadCases(data);
  const id = newId(cases);
  const made: LoadCase = {
    id,
    name: newCaseName(data, kind),
    action: EN_TO_ACTION[CASE[kind].action],
    distributed_loads: [],
    nodal_loads: [],
    nodal_moments: [],
    surface_loads: [],
    member_point_loads: [],
    member_point_moments: [],
    plate_pressures: [],
  };
  return { data: withAnalysis(data, { load_cases: [...cases, made] }), id };
}

/** The cosine of the slope of a surface: the ground under it over its own area. */
export function levelOf(data: FERS, corners: Vec3[]): number {
  const plane = planeOf(corners);
  return plane ? Math.abs(dot(plane.normal, upOf(data))) : 0;
}

const rounded = (value: number, digits: number) =>
  Number(value.toPrecision(digits));
export const toArray = ({ X, Y, Z }: Vec3): number[] => [X, Y, Z];

const isDown = (data: FERS, [X = 0, Y = 0, Z = 0]: number[]): boolean =>
  dot({ X, Y, Z }, downOf(data.analysis?.options?.gravity_direction)) >
  (1 - 1e-6) * Math.hypot(X, Y, Z);

/** Whether a load of the model has its size per area of ground. */
export const isPutOnGround = (
  data: FERS,
  loadCase: LoadCase,
  { direction }: Pick<SurfaceLoad, "direction">,
): boolean =>
  isPerGround(surfaceKindOf(loadCase)) && isDown(data, direction.map(Number));

/** The engine reads a size per area of the surface: from one per area of ground, and back. */
export const perSurface = (onGround: number, level: number): number =>
  rounded(onGround * level, 7);
export const perGround = (stored: number, level: number): number =>
  rounded(stored / level, 6);

export interface SurfacePlan {
  area: number;
  /** cos of the slope. */
  level: number;
  /** Everyone who could carry it; none where a plate does. */
  ways: Bearing[];
  chosen: Bearing | null;
  /** The part of it that would reach nothing, 0 to 1. */
  lost: number;
  trouble: Trouble | "upright" | null;
}

/** What a load on these corners comes to, before it is placed. */
export function planSurfaceLoad(
  data: FERS,
  corners: Vec3[],
  kind: SurfaceKind,
  preferred?: Way | null,
): SurfacePlan {
  const { area, level, offPlates, bearing, trouble } = carriedBy(data, {
    polygon: corners,
  });
  const found = waysToCarry(data, corners);
  // Rods and struts carry a load where there is nothing else for it.
  const ways = found.length === 0 && bearing ? [bearing] : found;
  const chosen = ways.find(({ way }) => way === preferred) ?? ways[0] ?? null;
  const isUpright = isPerGround(kind) && level < 0.05;
  return {
    area,
    level,
    ways,
    chosen,
    lost: offPlates ?? chosen?.lost ?? 0,
    trouble: trouble === null && isUpright ? "upright" : trouble,
  };
}

/** What a load of this size weighs or pushes on the whole surface, less what reaches nothing. */
export const totalOf = (
  { area, level, lost }: SurfacePlan,
  kind: SurfaceKind,
  size: number,
): number => size * area * (isPerGround(kind) ? level : 1) * (1 - lost);

/**
 * The way pressure pushes on a surface: towards the rest of the model, and where
 * that lies on both sides of it away from the eye.
 */
export function pressureOn(
  data: FERS,
  corners: Vec3[],
  away: Vec3 | null,
): Vec3 {
  const plane = planeOf(corners);
  if (!plane) return downOf(data.analysis?.options?.gravity_direction);
  const area = Math.abs(signedArea(corners.map((c) => flatten(plane, c))));
  const tol = reachOf(area, metresPerModelLength(data));
  const heights = getNodes(data).map((node) => heightOver(plane, node));
  const [above, below] = [
    heights.some((h) => h > tol),
    heights.some((h) => h < -tol),
  ];
  if (above !== below) return scale(plane.normal, above ? 1 : -1);
  return away ?? scale(plane.normal, -1);
}

/** The loads a case already has on most of a surface. */
export function alreadyOn(
  data: FERS,
  loadCase: LoadCase | null,
  corners: Vec3[],
): SurfaceLoad[] {
  const plane = planeOf(corners);
  if (!plane || !loadCase) return [];
  const ring = corners.map((c) => flatten(plane, c));
  const area = Math.abs(signedArea(ring));
  const tol = reachOf(area, metresPerModelLength(data));
  return (loadCase.surface_loads ?? []).filter(({ polygon }) => {
    if (polygon.some((c) => Math.abs(heightOver(plane, c)) > tol)) return false;
    const theirs = polygon.map((c) => flatten(plane, c));
    return overlapOf(theirs, ring) > area / 2;
  });
}

export interface SurfacePlacing {
  corners: Vec3[];
  kind: SurfaceKind;
  /** In the model's units: per area of ground where `isPerGround`. */
  size: number;
  /** Null for down. */
  direction?: Vec3 | null;
  /** Along the members that carry it; none where a plate does. */
  along: Vec3 | null;
  /** Null for a new load case. */
  caseId: number | null;
}

export function placeSurfaceLoad(
  data: FERS,
  { corners, kind, size, direction, along, caseId }: SurfacePlacing,
): { data: FERS; ref: LoadRef } {
  const { data: next, id: loadCaseId } =
    caseId === null ? withNewCase(data, kind) : { data, id: caseId };
  const cases = getLoadCases(next);
  const id = newId(cases.flatMap((lc) => lc.surface_loads ?? []));
  const down = downOf(data.analysis?.options?.gravity_direction);
  const load: SurfaceLoad = {
    id,
    polygon: corners.map(({ X, Y, Z }) => ({ X, Y, Z })),
    magnitude: isPerGround(kind)
      ? perSurface(size, levelOf(data, corners))
      : size,
    direction: toArray(direction ?? down),
    ...(along && { distribution_direction: toArray(along) }),
  };
  return {
    data: withAnalysis(next, {
      load_cases: cases.map((lc) =>
        lc.id === loadCaseId
          ? { ...lc, surface_loads: [...(lc.surface_loads ?? []), load] }
          : lc,
      ),
    }),
    ref: { kind: "surface", id, loadCaseId },
  };
}
