// EN 1991-1-4 wind and EN 1991-1-3 snow, as far as a hall of one flat or gable
// roof needs them. SI: m, m/s, N/m². "NL" is NEN-EN 1991-1-4/NB:2019+C1:2020 and
// NEN-EN 1991-1-3/NB, "EN" the values EN 1991 recommends.

export type LoadAnnex = "NL" | "EN";

interface Terrain {
  z0: number;
  zMin: number;
}

/** Table 4.1. */
export const EN_TERRAINS = {
  "0": { z0: 0.003, zMin: 1 },
  I: { z0: 0.01, zMin: 1 },
  II: { z0: 0.05, zMin: 2 },
  III: { z0: 0.3, zMin: 5 },
  IV: { z0: 1, zMin: 10 },
} as const satisfies Record<string, Terrain>;

/** Table NB.3. */
export const NL_TERRAINS = {
  coast: { z0: 0.005, zMin: 1 },
  open: { z0: 0.2, zMin: 4 },
  "built-up": { z0: 0.5, zMin: 7 },
} as const satisfies Record<string, Terrain>;

/** Table NB.1: v_b,0. */
export const NL_WIND_SPEEDS = { I: 29.5, II: 27, III: 24.5 } as const;

/** s_k of the whole of the Netherlands. */
export const NL_GROUND_SNOW = 700;

/** What a site in Europe can have; km/h or kg/m² by mistake falls outside. */
export const SPEEDS = [10, 60] as const;
export const HIGHEST_PRESSURE = 5000;
export const MOST_GROUND_SNOW = 20000;

export type EnTerrain = keyof typeof EN_TERRAINS;
export type NlTerrain = keyof typeof NL_TERRAINS;
export type NlWindArea = keyof typeof NL_WIND_SPEEDS;

const AIR_DENSITY = 1.25;

export interface PeakPressure {
  /** The height it is read at: not below the terrain's z_min. */
  z: number;
  kr: number;
  cr: number;
  meanSpeed: number;
  turbulence: number;
  /** q_p(z). */
  pressure: number;
}

/** §4.3 to §4.5, on flat land (c_o = 1). `speed` is v_b. */
export function peakPressure(
  speed: number,
  { z0, zMin }: Terrain,
  height: number,
): PeakPressure {
  const z = Math.max(height, zMin);
  const kr = 0.19 * (z0 / 0.05) ** 0.07;
  const log = Math.log(z / z0);
  const cr = kr * log;
  const meanSpeed = cr * speed;
  const turbulence = 1 / log;
  return {
    z,
    kr,
    cr,
    meanSpeed,
    turbulence,
    pressure: (1 + 7 * turbulence) * 0.5 * AIR_DENSITY * meanSpeed ** 2,
  };
}

/** Straight between two rows, the first and the last row beyond them. */
function read(rows: readonly (readonly number[])[], at: number): number[] {
  const next = rows.findIndex(([x]) => x! >= at);
  if (next === 0) return rows[0]!.slice(1);
  if (next < 0) return rows.at(-1)!.slice(1);
  const [low, high] = [rows[next - 1]!, rows[next]!];
  const share = (at - low[0]!) / (high[0]! - low[0]!);
  return low.slice(1).map((v, i) => v + share * (high[i + 1]! - v));
}

/** c_pe,10 of the walls the wind blows along: zones A, B and C. */
export const SIDE_WALL = { A: -1.2, B: -0.8, C: -0.5 };

// h/d, D, E: Table 7.1 and Table NB.6.
const WINDWARD_LEEWARD = {
  EN: [
    [0.25, 0.7, -0.3],
    [1, 0.8, -0.5],
    [5, 0.8, -0.7],
  ],
  NL: [
    [1, 0.8, -0.5],
    [5, 0.8, -0.7],
  ],
};

export function windwardLeeward(annex: LoadAnnex, heightToDepth: number) {
  const [D, E] = read(WINDWARD_LEEWARD[annex], heightToDepth);
  return { D: D!, E: E! };
}

/** Below this pitch [degrees] a roof is a flat one, Table 7.2. */
export const FLAT_BELOW = 5;
export const STEEPEST_ROOF = 45;

/** Table 7.2, sharp eaves. Zone I is taken with either sign. */
export const FLAT_ROOF = { F: -1.8, G: -1.2, H: -0.7, I: [-0.2, 0.2] as const };

export type RoofZone = "F" | "G" | "H" | "I" | "J";

// Pitch, then F, G, H, I, J: the smallest value of each, then the largest.
// Table 7.4a, the same in Table NB.10. At 5° zone I has the one value, −0.6.
const GABLE_ACROSS = [
  [5, -1.7, -1.2, -0.6, -0.6, -0.6, 0, 0, 0, -0.6, 0.2],
  [15, -0.9, -0.8, -0.3, -0.4, -1.0, 0.2, 0.2, 0.2, 0, 0],
  [30, -0.5, -0.5, -0.2, -0.4, -0.5, 0.7, 0.7, 0.4, 0, 0],
  [45, 0, 0, 0, -0.2, -0.3, 0.7, 0.7, 0.6, 0, 0],
];

/** c_pe,10 with the wind across the ridge: F, G, H on the windward slope, J, I behind it. */
export function gableAcross(
  pitch: number,
): Record<"smallest" | "largest", Record<RoofZone, number>> {
  const row = read(GABLE_ACROSS, pitch);
  const five = (from: number) => ({
    F: row[from]!,
    G: row[from + 1]!,
    H: row[from + 2]!,
    I: row[from + 3]!,
    J: row[from + 4]!,
  });
  return { smallest: five(0), largest: five(5) };
}

// Pitch, F, G, H, I: Table 7.4b, the same in Table NB.11.
const GABLE_ALONG = [
  [5, -1.6, -1.3, -0.7, -0.6],
  [15, -1.3, -1.3, -0.6, -0.5],
  [30, -1.1, -1.4, -0.8, -0.5],
  [45, -1.1, -1.4, -0.9, -0.5],
];

/** c_pe,10 with the wind along the ridge. */
export function gableAlong(pitch: number) {
  const [F, G, H, I] = read(GABLE_ALONG, pitch);
  return { F: F!, G: G!, H: H!, I: I! };
}

/** §7.2.9 (6), where the openings are not known: both are to be taken. */
export const INSIDE_PRESSURES = [0.2, -0.3] as const;

/** Table 7.10, ribbed or folded sheeting: the roughest surface there is. */
export const FRICTION = 0.04;

/** EN 1991-1-3 Table 5.2. */
export const snowShape = (pitch: number): number =>
  pitch <= 30 ? 0.8 : Math.max(0, (0.8 * (60 - pitch)) / 30);
