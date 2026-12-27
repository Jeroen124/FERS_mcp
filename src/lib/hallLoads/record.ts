// The choices behind a model's wind and snow loads, kept at the root of its JSON:
// the next time starts from them, and knows by them which load cases are its own.

import { EC0_ANNEXES, type Ec0Annex } from "~/lib/combinationGenerator";
import {
  EN_TERRAINS,
  NL_TERRAINS,
  NL_WIND_SPEEDS,
  type LoadAnnex,
} from "~/lib/hallLoads/codes";
import type { HallOptions } from "~/lib/hallLoads/hall";
import type { WindSite } from "~/lib/hallLoads/loads";
import { WIND_SNOW_KEY } from "~/lib/recordKeys";

/** m, m/s and N/m² in every model. */
export interface WindSnowRecord {
  annex: LoadAnnex;
  wind: WindSite | null;
  /** s_k. */
  ground_snow: number | null;
  hall?: HallOptions;
  /** Whose EN 1990 combinations were made with them, the last time they were. */
  combinations?: Ec0Annex;
  /** What it made, and how many loads each held. One renamed since is the user's own. */
  load_cases: { id: number; name: string; loads: number }[];
}

type Raw = Record<string, unknown>;
const raw = (v: unknown): Raw =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Raw) : {};
const positive = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v > 0;
const keyOf = <T extends object>(table: T, key: unknown): key is keyof T =>
  typeof key === "string" && Object.hasOwn(table, key);

function windOf({
  annex,
  area,
  terrain,
  speed,
  pressure,
}: Raw): WindSite | null {
  if (annex !== "NL" && annex !== "EN") return null;
  if (positive(pressure)) return { annex, pressure };
  if (annex === "NL")
    return keyOf(NL_WIND_SPEEDS, area) && keyOf(NL_TERRAINS, terrain)
      ? { annex, area, terrain }
      : null;
  return positive(speed) && keyOf(EN_TERRAINS, terrain)
    ? { annex, speed, terrain }
    : null;
}

function hallOf({ span, roofOn, length, spacing, position }: Raw): HallOptions {
  return {
    ...((span === "X" || span === "Y" || span === "Z") && { span }),
    ...((roofOn === "rafters" || roofOn === "purlins") && { roofOn }),
    ...(positive(length) && { length }),
    ...(positive(spacing) && { spacing }),
    ...((positive(position) || position === 0) && { position }),
  };
}

/** `target` with the record, if there is one. */
export function withWindSnow<T extends object>(
  target: T,
  record: WindSnowRecord | null,
): T {
  return record ? { ...target, [WIND_SNOW_KEY]: record } : target;
}

/** The record a model carries, as far as it can be read: it is a file's text. */
export function windSnowOf(doc: unknown): WindSnowRecord | null {
  const given = raw(doc)[WIND_SNOW_KEY];
  if (!given || typeof given !== "object") return null;
  const { annex, wind, ground_snow, hall, combinations, load_cases } =
    raw(given);
  const options = hallOf(raw(hall));
  const site = windOf(raw(wind));
  const made = EC0_ANNEXES.find((a) => a === combinations);
  return {
    annex: site?.annex ?? (annex === "NL" ? "NL" : "EN"),
    wind: site,
    ground_snow: positive(ground_snow) ? ground_snow : null,
    ...(Object.keys(options).length > 0 && { hall: options }),
    ...(made && { combinations: made }),
    load_cases: (Array.isArray(load_cases) ? load_cases : [])
      .map(raw)
      .flatMap(({ id, name, loads }) =>
        typeof id === "number" && typeof name === "string"
          ? [{ id, name, loads: Number(loads) || 0 }]
          : [],
      ),
  };
}
