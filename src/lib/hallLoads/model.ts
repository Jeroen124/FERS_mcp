// Brings the wind and snow of a hall into a model as load cases, in its own units.

import type { LoadAnnex } from "~/lib/hallLoads/codes";
import {
  HallError,
  findHall,
  type Hall,
  type HallOptions,
  type Vec,
} from "~/lib/hallLoads/hall";
import {
  siteOf,
  snowCases,
  windCases,
  type HallCase,
  type WindSite,
} from "~/lib/hallLoads/loads";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import type { DistributedLoad, FERS, LoadCase, NodalLoad } from "~/types";
import { getForceScaleFactor } from "~/utils/unit-conversion-functions";

export interface HallLoadsInput {
  wind: WindSite | null;
  /** s_k, N/m²; null for no snow. */
  groundSnow: number | null;
  /** Whose rules, where there is no wind to say it. */
  annex?: LoadAnnex;
  options?: HallOptions;
}

export interface HallLoads {
  hall: Hall;
  site: ReturnType<typeof siteOf> | null;
  cases: HallCase[];
}

export function hallLoads(model: FERS, input: HallLoadsInput): HallLoads {
  const hall = findHall(model, input.options);
  const site = input.wind && siteOf(hall, input.wind);
  return {
    hall,
    site,
    cases: [
      ...(input.groundSnow ? snowCases(hall, input.groundSnow) : []),
      ...(site ? windCases(hall, input.wind!.annex, site.pressure) : []),
    ],
  };
}

const AXES = ["X", "Y", "Z"] as const;
const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const tidy = (v: number) => Number(v.toPrecision(7));

/** From the hall's own axes to the model's. */
export function toModelAxes({ axes }: Hall, [x, y, z]: Vec): Vec {
  const on = { [axes.across]: x, [axes.up]: y * axes.upward, [axes.along]: z };
  return AXES.map((axis) => on[axis] ?? 0) as Vec;
}

/** What a case puts on the model, N on its X, Y and Z. */
export const sumOnModel = (hall: Hall, { total, ground }: HallCase): Vec =>
  toModelAxes(hall, total.map((v, i) => v - ground[i]!) as Vec);

export function toLoadCases(
  model: FERS,
  { hall, cases }: HallLoads,
  firstId: number,
): LoadCase[] {
  const newton = getForceScaleFactor(model.settings?.unit_settings?.forceUnit);
  const perLength = newton / metresPerModelLength(model);
  const direction = (v: Vec): Vec => {
    const length = Math.hypot(...v);
    return toModelAxes(hall, v).map((c) =>
      Number((c / length).toFixed(9)),
    ) as Vec;
  };
  return cases.map(({ name, action, members, nodes }, i) => ({
    id: firstId + i,
    name,
    action,
    distributed_loads: members.map((part, row): DistributedLoad => {
      const sum = part.start.map((v, k) => v + part.end[k]!) as Vec;
      const unit = sum.map((v) => v / Math.hypot(...sum)) as Vec;
      return {
        id: row + 1,
        member: part.member,
        magnitude: tidy(dot(part.start, unit) / perLength),
        end_magnitude: tidy(dot(part.end, unit) / perLength),
        direction: direction(sum),
        start_frac: part.from,
        end_frac: part.to,
      };
    }),
    nodal_loads: nodes.map(
      ({ node, force }, row): NodalLoad => ({
        id: row + 1,
        node,
        magnitude: tidy(Math.hypot(...force) / newton),
        direction: direction(force),
        load_type: "force",
      }),
    ),
    nodal_moments: [],
    surface_loads: [],
    member_point_loads: [],
    member_point_moments: [],
    plate_pressures: [],
  }));
}

export { HallError };
