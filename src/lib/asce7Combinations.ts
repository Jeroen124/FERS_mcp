/**
 * ASCE 7-22 load combinations: §2.3 strength design (LRFD) and §2.4 allowable
 * stress design (ASD), from the action of each load case.
 *
 * Cases of one action add up within a combination where the standard has one
 * load (D, L), and stand on their own where it chooses one of several (each
 * roof load Lr, S or R; each wind case W; each seismic case E, both ways round).
 *
 * The same table lives in FERS_core (`fers_core/loads/asce7.py`); both are
 * tested against one file, `__tests__/fixtures/asce7_22_combinations.json`.
 */
import type { LoadCombination, LoadCaseFactor } from "~/types";

export type AsceAction =
  | "Dead"
  | "Live"
  | "RoofLive"
  | "Snow"
  | "Rain"
  | "Wind"
  | "Seismic";

export const ASCE_ACTIONS: AsceAction[] = [
  "Dead",
  "Live",
  "RoofLive",
  "Snow",
  "Rain",
  "Wind",
  "Seismic",
];
const ROOF: AsceAction[] = ["RoofLive", "Snow", "Rain"];

export type DesignBasis = "Strength" | "AllowableStress";

interface Row {
  equation: string;
  dead: number;
  live?: number;
  /** Factors on Lr, S and R, of which one is taken. */
  roof?: [number, number, number];
  /** The roof load leads: the row exists only where the model has one. */
  roofLeads?: boolean;
  wind?: number;
  seismic?: number;
  /** E_v on D, per unit S_DS. */
  ev?: number;
  snowWithSeismic?: number;
  /** §2.3.1 exception 1 (§2.3.6 beside E) may lower this row's 1.0·L to 0.5·L. */
  liveReducible?: boolean;
}

/** §2.3.1 and §2.3.6. Snow is a strength-level load in ASCE 7-22. */
export const STRENGTH_ROWS: Row[] = [
  { equation: "1.4D", dead: 1.4 },
  {
    equation: "1.2D + 1.6L + (0.5Lr or 0.3S or 0.5R)",
    dead: 1.2,
    live: 1.6,
    roof: [0.5, 0.3, 0.5],
  },
  {
    equation: "1.2D + (1.6Lr or 1.0S or 1.6R) + L",
    dead: 1.2,
    live: 1.0,
    roof: [1.6, 1.0, 1.6],
    roofLeads: true,
    liveReducible: true,
  },
  {
    equation: "1.2D + (1.6Lr or 1.0S or 1.6R) + 0.5W",
    dead: 1.2,
    roof: [1.6, 1.0, 1.6],
    roofLeads: true,
    wind: 0.5,
  },
  {
    equation: "1.2D + 1.0W + L + (0.5Lr or 0.3S or 0.5R)",
    dead: 1.2,
    live: 1.0,
    roof: [0.5, 0.3, 0.5],
    wind: 1.0,
    liveReducible: true,
  },
  { equation: "0.9D + 1.0W", dead: 0.9, wind: 1.0 },
  {
    equation: "1.2D + Ev + Eh + L + 0.15S",
    dead: 1.2,
    live: 1.0,
    seismic: 1.0,
    ev: 0.2,
    snowWithSeismic: 0.15,
    liveReducible: true,
  },
  { equation: "0.9D - Ev + Eh", dead: 0.9, seismic: 1.0, ev: -0.2 },
];

/** §2.4.1 and §2.4.5. Snow, a strength-level load, takes 0.7. */
export const ALLOWABLE_ROWS: Row[] = [
  { equation: "D", dead: 1.0 },
  { equation: "D + L", dead: 1.0, live: 1.0 },
  {
    equation: "D + (Lr or 0.7S or R)",
    dead: 1.0,
    roof: [1.0, 0.7, 1.0],
    roofLeads: true,
  },
  {
    equation: "D + 0.75L + 0.75(Lr or 0.7S or R)",
    dead: 1.0,
    live: 0.75,
    roof: [0.75, 0.525, 0.75],
  },
  { equation: "D + 0.6W", dead: 1.0, wind: 0.6 },
  {
    equation: "D + 0.75L + 0.75(0.6W) + 0.75(Lr or 0.7S or R)",
    dead: 1.0,
    live: 0.75,
    roof: [0.75, 0.525, 0.75],
    wind: 0.45,
  },
  { equation: "0.6D + 0.6W", dead: 0.6, wind: 0.6 },
  { equation: "D + 0.7Ev + 0.7Eh", dead: 1.0, seismic: 0.7, ev: 0.14 },
  {
    equation: "D + 0.525Ev + 0.525Eh + 0.75L + 0.525S",
    dead: 1.0,
    live: 0.75,
    seismic: 0.525,
    ev: 0.105,
    snowWithSeismic: 0.525,
  },
  {
    equation: "0.6D - 0.7Ev + 0.7Eh",
    dead: 0.6,
    seismic: 0.7,
    ev: -0.14,
  },
];

export interface Asce7Options {
  /** §2.3 (LRFD) combinations, as ULS. Default true. */
  strength?: boolean;
  /** §2.4 (ASD) combinations, as ULS with design basis AllowableStress. Default true. */
  allowable?: boolean;
  /** §2.3.1 exception 1 (§2.3.6 beside E): 0.5·L beside a leading roof, wind or seismic load
      where L_o ≤ 100 psf, outside garages and places of public assembly. */
  liveHalf?: boolean;
  /** S_DS, for E_v = 0.2·S_DS·D. Default 0. */
  sds?: number;
  /** Redundancy factor ρ on Q_E. Default 1. */
  rho?: number;
  /** id of the first generated combination. Default 1. */
  startId?: number;
}

export interface Asce7Case {
  id: number;
  action: AsceAction | null | undefined;
}

/** One generated combination before it becomes a model's: as FERS_core gives it. */
export interface Asce7Raw {
  name: string;
  designBasis: DesignBasis;
  factors: Array<[number, number]>;
}

export function asce7Raw(
  cases: Asce7Case[],
  opts: Asce7Options = {},
): Asce7Raw[] {
  const {
    strength = true,
    allowable = true,
    liveHalf = false,
    sds = 0,
    rho = 1,
  } = opts;
  if (sds < 0) throw new Error(`sds must be zero or more; got ${sds}`);
  if (rho <= 0) throw new Error(`rho must be greater than zero; got ${rho}`);
  const by = new Map<AsceAction, number[]>(ASCE_ACTIONS.map((a) => [a, []]));
  for (const c of cases) {
    if (!c.action) continue;
    const list = by.get(c.action);
    if (!list)
      throw new Error(`load case ${c.id} has action ${String(c.action)}`);
    list.push(c.id);
  }
  if (by.get("Dead")!.length === 0)
    throw new Error("ASCE 7 combinations need a load case with action Dead");
  const out: Asce7Raw[] = [];
  if (strength)
    out.push(...expand(STRENGTH_ROWS, by, "Strength", liveHalf, sds, rho));
  if (allowable)
    out.push(...expand(ALLOWABLE_ROWS, by, "AllowableStress", false, sds, rho));
  return unique(out);
}

function expand(
  rows: Row[],
  by: Map<AsceAction, number[]>,
  basis: DesignBasis,
  liveHalf: boolean,
  sds: number,
  rho: number,
): Asce7Raw[] {
  const tag = basis === "Strength" ? "LRFD" : "ASD";
  const roofs: Array<[number, number]> = [];
  ROOF.forEach((a, kind) => by.get(a)!.forEach((id) => roofs.push([kind, id])));
  const winds = by.get("Wind")!;
  const quakes = by.get("Seismic")!;
  const snowCases = by.get("Snow")!;
  const out: Asce7Raw[] = [];
  for (const row of rows) {
    if (
      (row.wind && winds.length === 0) ||
      (row.seismic && quakes.length === 0)
    )
      continue;
    // Every companion load also not acting (§2.3.1, §2.4.1): the roof load,
    // L and, beside E, S.
    let roofOptions: Array<[number, number] | null>;
    if (!row.roof) roofOptions = [null];
    else if (row.roofLeads) {
      if (roofs.length === 0) continue;
      roofOptions = [...roofs];
    } else roofOptions = roofs.length > 0 ? [...roofs, null] : [null];
    const windOptions: Array<number | null> = row.wind ? [...winds] : [null];
    const quakeOptions: Array<[number, number] | null> = row.seismic
      ? quakes.flatMap((id) => [
          [id, 1] as [number, number],
          [id, -1] as [number, number],
        ])
      : [null];
    const snowOptions: Array<number | null> =
      row.seismic && row.snowWithSeismic
        ? snowCases.length > 0
          ? [...snowCases, null]
          : [null]
        : [null];
    const fullLive = liveHalf && row.liveReducible ? 0.5 : (row.live ?? 0);
    const liveCases = by.get("Live")!;
    const lives = fullLive && liveCases.length > 0 ? [fullLive, 0] : [fullLive];
    const dead = row.dead + (row.ev ?? 0) * sds;
    for (const live of lives)
      for (const roof of roofOptions)
        for (const wind of windOptions)
          for (const quake of quakeOptions)
            for (const snow of snowOptions) {
              const factors = new Map<number, number>();
              const add = (id: number, f: number) => {
                if (f !== 0) factors.set(id, (factors.get(id) ?? 0) + f);
              };
              by.get("Dead")!.forEach((id) => add(id, dead));
              by.get("Live")!.forEach((id) => add(id, live));
              const parts: string[] = [];
              if (roof && row.roof) {
                const [kind, id] = roof;
                add(id, row.roof[kind]);
                parts.push(`${ROOF[kind]} ${id}`);
              }
              if (wind !== null) {
                add(wind, row.wind!);
                parts.push(`Wind ${wind}`);
              }
              if (quake) {
                const [id, sign] = quake;
                add(id, sign * row.seismic! * rho);
                parts.push(`${sign > 0 ? "+" : "-"}Seismic ${id}`);
              }
              if (snow !== null) {
                add(snow, row.snowWithSeismic!);
                parts.push(`Snow ${snow}`);
              }
              if (row.live && liveCases.length > 0 && live === 0)
                parts.push("without L");
              if (
                row.roof &&
                !row.roofLeads &&
                roofs.length > 0 &&
                roof === null
              )
                parts.push("without Lr, S or R");
              if (
                row.seismic &&
                row.snowWithSeismic &&
                snowCases.length > 0 &&
                snow === null
              )
                parts.push("without S");
              let name = `${tag} ${row.equation}`;
              if (parts.length > 0) name += ` (${parts.join(", ")})`;
              out.push({
                name,
                designBasis: basis,
                factors: [...factors.entries()],
              });
            }
  }
  return out;
}

/** Drops a combination whose factors repeat an earlier one of the same basis. */
function unique(combos: Asce7Raw[]): Asce7Raw[] {
  const seen = new Set<string>();
  return combos.filter((c) => {
    const key =
      c.designBasis +
      JSON.stringify(
        [...c.factors]
          .sort((a, b) => a[0] - b[0])
          .map(([id, f]) => [id, Math.round(f * 1e12) / 1e12]),
      );
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** 1.2 + 0.2·S_DS etc. produce float noise: keep factors readable. */
const round = (x: number): number => Math.round(x * 1e6) / 1e6;

/** The combinations as a model holds them: ULS, with their design basis. */
export function generateAsce7Combinations(
  cases: Asce7Case[],
  opts: Asce7Options = {},
): LoadCombination[] {
  let id = opts.startId ?? 1;
  return asce7Raw(cases, opts).map((c) => {
    const load_case_factors: LoadCaseFactor[] = c.factors.map(
      ([load_case_id, f]) => ({
        load_case_id,
        factor: round(f),
      }),
    );
    return {
      id: id++,
      name: c.name,
      check: "ALL",
      situation:
        c.designBasis === "Strength" ? "ASCE 7-22 §2.3" : "ASCE 7-22 §2.4",
      limit_state: "ULS",
      design_basis: c.designBasis,
      load_case_factors,
    } as LoadCombination;
  });
}
