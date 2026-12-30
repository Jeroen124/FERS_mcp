// Who carries a surface load, and why the solver refuses one, in words for an agent:
// it sees no roof light up, and not what a browser's solve says.

import { idRanges } from "~/lib/idRanges";
import type FERS from "~/types/extendedFERS";
import {
  carriedBy,
  nameOf,
  runsBothWays,
  waysOf,
  type Bearing,
  type Trouble,
} from "./carriers";
import { toArray } from "./place";

export const REFUSED: Record<Trouble, string> = {
  flat: "its corners do not outline one flat surface",
  inward:
    "its outline has an inward corner, and a surface load is convex: use two",
  nobody: "no member or plate lies in it",
  otherWay: "no member in it runs along its distribution_direction",
};

const NAMES = {
  purlins: "purlins",
  rafters: "rafters",
  rails: "wall rails",
  columns: "columns",
  slanting: "slanting members",
  X: "members along X",
  Y: "members along Y",
  Z: "members along Z",
};

/** "purlins (members 21–25), 2.06 m apart" */
export function carriersText(
  data: FERS,
  { way, members, spacing }: Bearing,
): string {
  const [near, far] = (spacing ?? []).map((s) => Number(s.toPrecision(3)));
  const apart = near === far ? far : `${near}–${far}`;
  const unit = data.settings?.unit_settings?.lengthUnit ?? "m";
  return `${NAMES[nameOf(way)]} (members ${idRanges(members)})${
    spacing ? `, ${apart} ${unit} apart` : ""
  }`;
}

/** The direction of the members that carry, short enough to be given back. */
export const directionText = ({ direction }: Bearing): string =>
  toArray(direction)
    .map((c) => String(Number(c.toFixed(4))))
    .join(", ");

interface Problem {
  path: string;
  message: string;
  severity: "error" | "warning";
}

export function surfaceLoadProblems(data: FERS): Problem[] {
  return (data.analysis?.load_cases ?? []).flatMap((lc, i) =>
    (lc.surface_loads ?? []).flatMap((load, j): Problem[] => {
      const path = `analysis.load_cases[${i}].surface_loads[${j}]`;
      const { trouble } = carriedBy(data, load);
      const puts = (way: Bearing) =>
        `[${directionText(way)}] puts it on the ${carriersText(data, way)}.`;
      if (trouble) {
        const [way] = trouble === "otherWay" ? waysOf(data, load).ways : [];
        const message = `the solver refuses this surface load: ${REFUSED[trouble]}`;
        return [
          {
            path,
            message: way ? `${message}. ${puts(way)}` : message,
            severity: "error",
          },
        ];
      }
      if (load.distribution_direction) return [];
      const { own, ways } = waysOf(data, load);
      const other = ways.find((bearing) => bearing !== own);
      if (!own || !other || !runsBothWays(ways)) return [];
      return [
        {
          path: `${path}.distribution_direction`,
          message: `not given, and members run both ways here. The solver puts the load on the ${carriersText(data, own)}. ${puts(other)}`,
          severity: "warning",
        },
      ];
    }),
  );
}
