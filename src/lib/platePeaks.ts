import { drawnPlates } from "~/lib/drawnPlates";
import {
  cornerForces,
  plateValue,
  type PlateContour,
  type PlateForces,
} from "~/lib/plateStress";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import { forceAndLength } from "~/lib/springUnits";
import type { Results, ResultsBundle } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  getForceScaleFactor,
  getPressureScaleFactor,
} from "~/utils/unit-conversion-functions";

const READ: readonly PlateContour[] = [
  "nx",
  "ny",
  "nxy",
  "mx",
  "my",
  "mxy",
  "von_mises",
];

export interface PlatePeak {
  value: number;
  plate: string;
  /** The corner that it is at. Absent in the middle of the element. */
  node?: number;
}
export type PlatePeaks = Partial<Record<PlateContour, PlatePeak>>;

/**
 * Reads the largest forces per width and the largest von Mises stress in the
 * plates of a result set, and where they are; with `nodes`, at those only. The
 * stress is in the model's pressure unit, the forces in its force and length.
 */
export function platePeaksOn(
  doc: FERS,
  bundle: ResultsBundle | null,
): (res: Results, nodes?: ReadonlySet<string>) => PlatePeaks | undefined {
  const thickness = new Map(
    drawnPlates(doc, bundle).elements.map((el) => [
      String(el.id),
      el.thickness,
    ]),
  );
  const toPressure =
    getForceScaleFactor(forceAndLength(doc).force) /
    metresPerModelLength(doc) ** 2 /
    getPressureScaleFactor(doc.settings?.unit_settings?.pressureUnit ?? "Pa");

  return (res, nodes) => {
    const peaks: PlatePeaks = {};
    const read = (r: PlateForces, plate: string, node?: number) => {
      const t = thickness.get(plate);
      for (const c of READ) {
        const isStress = c === "von_mises";
        if (isStress && t == null) continue;
        const v = plateValue(r, t ?? 1, c) * (isStress ? toPressure : 1);
        if (!(Math.abs(v) > Math.abs(peaks[c]?.value ?? 1e-9))) continue;
        peaks[c] = {
          value: Number(v.toPrecision(6)),
          plate,
          ...(node == null ? {} : { node }),
        };
      }
    };
    for (const [plate, pr] of Object.entries(res.plate_results ?? {})) {
      if (!nodes) read(pr.resultants, plate);
      for (const [node, r] of cornerForces(pr))
        if (!nodes || nodes.has(String(node))) read(r, plate, node);
    }
    return Object.keys(peaks).length ? peaks : undefined;
  };
}
