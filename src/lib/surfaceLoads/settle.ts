// What an edit of the members does to the surface loads on them.

import { inRow, rowIdOf } from "~/lib/loadRowIds";
import { getLoadCases, getMembers, withAnalysis } from "~/lib/modelTree";
import type { LoadCase, SurfaceLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  alongOf,
  anyUnder,
  carriedBy,
  isOneWay,
  isOnClosest,
  wayNear,
  waysToCarry,
  workLines,
  type Bearing,
  type WorkLine,
} from "./carriers";
import { toArray } from "./place";

const surfaceLoads = (data: FERS): Map<number, SurfaceLoad> =>
  new Map(
    getLoadCases(data)
      .flatMap((lc) => lc.surface_loads ?? [])
      .map((load) => [rowIdOf(load), load]),
  );

/** The members that are in one of two models only, or between other nodes in it. */
function redrawn(a: FERS, b: FERS): WorkLine[] {
  const keyOf = ({ id, nodes }: WorkLine) => [id, ...nodes].join(" ");
  const not = (lines: WorkLine[], others: WorkLine[]) => {
    const there = new Set(others.map(keyOf));
    return lines.filter((line) => !there.has(keyOf(line)));
  };
  const [was, is] = [workLines(a), workLines(b)];
  return [...not(was, is), ...not(is, was)];
}

/**
 * An edited model with its surface loads on the members closest together, where they
 * were on those before: joists that are drawn later take the load of the floor. A
 * load on other members was put there, and stays for as long as they are under it.
 * One that is moved stays where it is as well, also with nobody along it: a hall that
 * is reshaped node by node has its purlins back at the end.
 */
export function settleSurfaceLoads(before: FERS, after: FERS): FERS {
  if (before.model === after.model) return after;
  const was = surfaceLoads(before);
  if (was.size === 0) return after;
  const lines = redrawn(before, after);
  const isRedrawn = ({ polygon }: SurfaceLoad) =>
    lines.length > 0 && anyUnder(after, polygon, lines);

  const nearIn = (data: FERS, load: SurfaceLoad) =>
    wayNear(waysToCarry(data, load.polygon), alongOf(load)!);
  const better = (old: SurfaceLoad, load: SurfaceLoad): Bearing | null => {
    if (!alongOf(load) || !alongOf(old)) return null;
    const { trouble } = carriedBy(after, load);
    const best = () => waysToCarry(after, load.polygon)[0] ?? null;
    if (trouble === "otherWay") {
      const wasSo = carriedBy(before, old).trouble === "otherWay";
      const near = wasSo && nearIn(before, old) ? null : nearIn(after, load);
      return near ?? (!wasSo && isRedrawn(load) ? best() : null);
    }
    const isBesideCloser =
      trouble === null &&
      isRedrawn(load) &&
      isOnClosest(before, old) &&
      !isOnClosest(after, load);
    return isBesideCloser ? best() : null;
  };
  const settle = (load: SurfaceLoad): SurfaceLoad => {
    const old = was.get(rowIdOf(load));
    const to = old && better(old, load);
    return to
      ? inRow(
          { ...load, distribution_direction: toArray(to.direction) },
          rowIdOf(load),
        )
      : load;
  };

  let isSettled = true;
  const cases = getLoadCases(after).map((lc) => {
    const loads = lc.surface_loads?.map(settle);
    if (!loads?.some((load, i) => load !== lc.surface_loads![i])) return lc;
    isSettled = false;
    return { ...lc, surface_loads: loads };
  });
  return isSettled ? after : withAnalysis(after, { load_cases: cases });
}

export interface Elsewhere {
  loadCase: LoadCase;
  load: SurfaceLoad;
  to: Bearing;
  /** Members that carried it and are not in its plane any more. */
  left: number[];
}

/** Along the same way and as far apart, as the pieces of members that were split are. */
const readsTheSame = (from: Bearing, to: Bearing): boolean =>
  isOneWay(from, to) &&
  to.lost <= from.lost + 1e-3 &&
  [0, 1].every((i) => {
    const [was, is] = [from.spacing?.[i] ?? 0, to.spacing?.[i] ?? 0];
    return Math.abs(is - was) <= 0.01 * was;
  });

/** The surface loads that an edit put on other members, or on fewer that are further apart. */
export function surfaceLoadsElsewhere(before: FERS, after: FERS): Elsewhere[] {
  if (before.model === after.model) return [];
  const was = surfaceLoads(before);
  if (was.size === 0) return [];
  const there = new Set(getMembers(after).map(({ id }) => id));
  return getLoadCases(after).flatMap((loadCase) =>
    (loadCase.surface_loads ?? []).flatMap((load): Elsewhere[] => {
      const old = was.get(rowIdOf(load));
      const from = old && carriedBy(before, old).bearing;
      const to = carriedBy(after, load).bearing;
      if (!from || !to) return [];
      const left = from.members.filter((id) => !to.members.includes(id));
      if (left.length === from.members.length)
        return readsTheSame(from, to) ? [] : [{ loadCase, load, to, left: [] }];
      const out = left.filter((id) => there.has(id));
      const isWorse = to.span > 1.01 * from.span || to.lost > from.lost + 1e-3;
      return out.length > 0 && isWorse
        ? [{ loadCase, load, to, left: out }]
        : [];
    }),
  );
}
