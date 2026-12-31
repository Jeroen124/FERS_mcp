/**
 * Material presets for the beam tool. Values are SI (Pa, kg/m³).
 *
 * `fy` is listed only where comparing an elastic bending stress with it means
 * something to a reader — the metals. A timber or masonry "strength" depends on
 * load duration, service class and partial factors the tool does not ask for,
 * so quoting a ratio against one would look like a check it is not.
 *
 * There is deliberately no concrete preset: a gross-section Euler–Bernoulli
 * deflection of a reinforced concrete cantilever ignores cracking and creep
 * and can be several times too small.
 */
import { unitSet, type Units } from "./beamUnits";

export type MaterialFamily = "steel" | "aluminium" | "timber";

export interface MaterialPreset {
  id: string;
  name: string;
  family: MaterialFamily;
  /** Young's modulus [Pa]. */
  E: number;
  /** Shear modulus [Pa]. Timber's is about E/16, not the metals' E/2.6. */
  G: number;
  /** Density [kg/m³], for self-weight. */
  density: number;
  /** Yield strength [Pa], metals only. */
  fy?: number;
  /** Characteristic bending strength f_m,k [Pa], EN 338 / EN 14080 timber only. */
  fmk?: number;
  /** EN 338 / EN 14080 class, from which FERS's timber check reads every strength. */
  strengthClass?: string;
  /** Which unit system lists it first. */
  system: "SI" | "US";
}

const KSI = 6.894757293168361e6; // Pa
const PCF = 16.018463373960138; // kg/m³ per lb/ft³

export const MATERIALS: readonly MaterialPreset[] = [
  {
    id: "S235",
    name: "Steel S235",
    family: "steel",
    E: 210e9,
    G: 81e9,
    density: 7850,
    fy: 235e6,
    system: "SI",
  },
  {
    id: "S275",
    name: "Steel S275",
    family: "steel",
    E: 210e9,
    G: 81e9,
    density: 7850,
    fy: 275e6,
    system: "SI",
  },
  {
    id: "S355",
    name: "Steel S355",
    family: "steel",
    E: 210e9,
    G: 81e9,
    density: 7850,
    fy: 355e6,
    system: "SI",
  },
  {
    id: "A992",
    name: "Steel ASTM A992",
    family: "steel",
    E: 29000 * KSI,
    G: 11200 * KSI,
    density: 490 * PCF,
    fy: 50 * KSI,
    system: "US",
  },
  {
    id: "A36",
    name: "Steel ASTM A36",
    family: "steel",
    E: 29000 * KSI,
    G: 11200 * KSI,
    density: 490 * PCF,
    fy: 36 * KSI,
    system: "US",
  },
  {
    id: "AL6061",
    name: "Aluminium 6061-T6",
    family: "aluminium",
    E: 68.9e9,
    G: 26e9,
    density: 2700,
    fy: 240e6,
    system: "SI",
  },
  // EN 338 / EN 14080 mean stiffness and mean density.
  {
    id: "C24",
    name: "Timber C24",
    family: "timber",
    E: 11e9,
    G: 0.69e9,
    density: 420,
    fmk: 24e6,
    strengthClass: "C24",
    system: "SI",
  },
  {
    id: "GL24h",
    name: "Glulam GL24h",
    family: "timber",
    E: 11.5e9,
    G: 0.65e9,
    density: 420,
    fmk: 24e6,
    strengthClass: "GL24h",
    system: "SI",
  },
  // NDS reference E; ~35 lb/ft³ is the usual dead-load figure for DF-L. NDS
  // lists no G: E/16 is the usual timber ratio.
  {
    id: "DFL2",
    name: "Douglas Fir-Larch No.2",
    family: "timber",
    E: 1600 * 1000 * 6894.757293168361,
    G: (1600 * 1000 * 6894.757293168361) / 16,
    density: 35 * PCF,
    system: "US",
  },
];

export const CUSTOM_MATERIAL = "custom";

/** Custom values are in DISPLAY units: E in GPa/ksi, density kg/m³ or lb/ft³, fy MPa/ksi(psi). */
export type MaterialChoice =
  | { preset: string }
  | { preset: typeof CUSTOM_MATERIAL; E: number; density: number; fy?: number };

export interface ResolvedMaterial {
  id: string;
  name: string;
  family: MaterialFamily | "custom";
  E: number;
  /** Absent for a custom material: the export takes a metal's E/2.6. */
  G?: number;
  density: number;
  fy?: number;
  fmk?: number;
  strengthClass?: string;
}

const ENGINE_FAMILY = {
  steel: "Steel",
  aluminium: "Aluminium",
  timber: "Timber",
} as const;

/**
 * The material as FERS reads it, for "Open in FERS". A timber member carries
 * its family, so the steel check reports it NotChecked instead of judging it as
 * S235, and f_m,k where a metal has fy.
 */
export function engineMaterial(m: ResolvedMaterial) {
  return {
    name: m.name,
    e_mod: m.E,
    g_mod: m.G ?? m.E / 2.6,
    density: m.density,
    yield_stress: m.family === "timber" ? (m.fmk ?? 0) : (m.fy ?? 235e6),
    ...(m.family === "custom" ? {} : { family: ENGINE_FAMILY[m.family] }),
    ...(m.strengthClass ? { timber: { strength_class: m.strengthClass } } : {}),
  };
}

export function findMaterial(id: string): MaterialPreset | undefined {
  return MATERIALS.find((m) => m.id === id);
}

export function resolveMaterial(
  choice: MaterialChoice,
  units: Units,
): ResolvedMaterial | null {
  if (choice.preset !== CUSTOM_MATERIAL) {
    const m = findMaterial(choice.preset);
    return m ? { ...m } : null;
  }
  const c = choice as Extract<MaterialChoice, { E: number }>;
  const us = unitSet(units);
  const E = c.E * us.modulus.factor;
  const density = c.density * us.density.factor;
  if (!(E > 0) || !(density >= 0)) return null;
  const fy = c.fy != null && c.fy > 0 ? c.fy * us.stress.factor : undefined;
  return {
    id: CUSTOM_MATERIAL,
    name: "Custom",
    family: "custom",
    E,
    density,
    fy,
  };
}

/** Presets in the order a visitor in this unit system would look for them. */
export function materialsFor(system: "SI" | "US"): MaterialPreset[] {
  return [...MATERIALS].sort(
    (a, b) => Number(b.system === system) - Number(a.system === system),
  );
}
