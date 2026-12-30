/**
 * Sections and materials between SI and a model's own units.
 *
 * A model stores its numbers in its `settings.unit_settings` (absent: m, N,
 * Pa, kg/m³); the catalogue, the section creator, My sections and the material
 * presets are SI. Writing SI into a model stored in mm made its I 10¹² too
 * small; 210e9 Pa written into a model in ksi made its steel 6.9 million times
 * too stiff.
 */

import {
  getDensityScaleFactor,
  getForceScaleFactor,
  getLengthScaleFactor,
  getPressureScaleFactor,
  getTemperatureScaleFactor,
} from "~/utils/unit-conversion-functions";
import { PLATE_LAYERS } from "~/lib/plateReinforcement";
import type {
  Material,
  PlateReinforcement,
  Section,
  ShapeCommand,
  UnitSettings,
} from "~/types";

type Ec3Block = NonNullable<Section["ec3"]>;
type ProfileBlock = NonNullable<Section["profile"]>;
type ReinforcementBlock = NonNullable<Section["reinforcement"]>;

/** A model, for its units alone. */
type WithUnits =
  | { settings?: { unit_settings?: UnitSettings | null } | null }
  | null
  | undefined;

/** The power of length each field carries. */
const SECTION_POWER: Partial<Record<keyof Section, number>> = {
  h: 1,
  b: 1,
  y_s: 1,
  z_s: 1,
  centroid_y: 1,
  centroid_z: 1,
  area: 2,
  a_sy: 2,
  a_sz: 2,
  // (I_y + I_z)/A + y_s² + z_s²
  wagner_coeff: 2,
  wel_y: 3,
  wel_z: 3,
  wpl_y: 3,
  wpl_z: 3,
  i_y: 4,
  i_z: 4,
  j: 4,
  i_yz: 4,
  i_w: 6,
};

const EC3_POWER: Partial<Record<keyof Ec3Block, number>> = {
  z_j: 1,
  a_eff: 2,
  a_v_y: 2,
  a_v_z: 2,
  wel_y_eff: 3,
  wel_z_eff: 3,
};

const PROFILE_POWER: Partial<Record<keyof ProfileBlock, number>> = {
  t_f: 1,
  t_w: 1,
  r: 1,
  k_des: 1,
};

/** The fields of a material that are stresses. */
const MATERIAL_STRESS: Partial<Record<keyof Material, number>> = {
  e_mod: 1,
  g_mod: 1,
  yield_stress: 1,
  ultimate_stress: 1,
};

/** Whether a number means the same in both, whatever each calls its system. */
export function sameUnits(
  a: UnitSettings | null | undefined,
  b: UnitSettings | null | undefined,
): boolean {
  const scales = (units: UnitSettings | null | undefined) => [
    getLengthScaleFactor(units?.lengthUnit),
    getForceScaleFactor(units?.forceUnit),
    getPressureScaleFactor(units?.pressureUnit),
    getDensityScaleFactor(units?.densityUnit),
    getTemperatureScaleFactor(units?.temperatureUnit),
  ];
  const others = scales(b);
  return scales(a).every((scale, i) => scale === others[i]);
}

/** Metres per stored length unit of the model. */
export function metresPerModelLength(data: WithUnits): number {
  return getLengthScaleFactor(data?.settings?.unit_settings?.lengthUnit ?? "m");
}

function scaled<T extends object>(
  values: T,
  powers: Partial<Record<keyof T, number>>,
  factor: (power: number) => number,
): T {
  const out = { ...values } as Record<string, unknown>;
  for (const [key, power] of Object.entries(powers) as [string, number][]) {
    const v = out[key];
    const f = factor(power);
    if (f !== 1 && typeof v === "number" && Number.isFinite(v))
      out[key] = Number((v * f).toPrecision(12));
  }
  return out as T;
}

function reinforcementScaled(
  si: ReinforcementBlock,
  length: (power: number) => number,
  stress: number,
): ReinforcementBlock {
  const out = scaled(si, { f_yk: 1 }, () => stress);
  if (si.bars)
    out.bars = si.bars.map((bar) =>
      scaled(bar, { y: 1, z: 1, diameter: 1 }, length),
    );
  if (si.links)
    out.links = scaled(si.links, { diameter: 1, spacing: 1 }, length);
  return out;
}

/** SI section fields (m, m², m⁴ …) as the model stores them. */
export function sectionToModelUnits<T extends Partial<Section>>(
  si: T,
  data: WithUnits,
): T {
  const m = metresPerModelLength(data);
  const factor = (power: number) => 1 / m ** power;
  const out = scaled(
    si,
    SECTION_POWER as Partial<Record<keyof T, number>>,
    factor,
  );
  if (si.ec3) out.ec3 = scaled(si.ec3, EC3_POWER, factor);
  if (si.profile) out.profile = scaled(si.profile, PROFILE_POWER, factor);
  if (si.reinforcement)
    out.reinforcement = reinforcementScaled(
      si.reinforcement,
      factor,
      1 / stressToSI(1, data),
    );
  return out;
}

/** The numbers of a section as the model stores it, in SI. */
export function sectionToSI<T extends Partial<Section>>(
  stored: T,
  data: WithUnits,
): T {
  const m = metresPerModelLength(data);
  const factor = (power: number) => m ** power;
  const out = scaled(
    stored,
    SECTION_POWER as Partial<Record<keyof T, number>>,
    factor,
  );
  if (stored.ec3) out.ec3 = scaled(stored.ec3, EC3_POWER, factor);
  return out;
}

/** The bars of a slab (m, Pa) as the model stores them. */
export function plateReinforcementToModelUnits(
  si: PlateReinforcement,
  data: WithUnits,
): PlateReinforcement {
  const length = 1 / metresPerModelLength(data);
  const out = scaled(si, { f_yk: 1 }, () => 1 / stressToSI(1, data));
  for (const key of PLATE_LAYERS) {
    const layer = si[key];
    if (layer)
      out[key] = scaled(
        layer,
        { diameter: 1, spacing: 1, axis_distance: 1 },
        () => length,
      );
  }
  return out;
}

/**
 * A material (Pa, kg/m³, per °C) as the model stores it. Its timber or concrete
 * block names a strength class, which has no unit, or gives f_ck or f'c.
 */
export function materialToModelUnits<T extends Partial<Material>>(
  si: T,
  data: WithUnits,
): T {
  const { densityUnit, temperatureUnit } = data?.settings?.unit_settings ?? {};
  const stress = () => 1 / stressToSI(1, data);
  const stresses = scaled(
    si,
    MATERIAL_STRESS as Partial<Record<keyof T, number>>,
    stress,
  );
  if (si.concrete)
    stresses.concrete = scaled(si.concrete, { f_ck: 1, fc_prime: 1 }, stress);
  const expansion = scaled(
    stresses,
    { thermal_expansion: 1 } as Partial<Record<keyof T, number>>,
    () => getTemperatureScaleFactor(temperatureUnit),
  );
  return scaled(
    expansion,
    { density: 1 } as Partial<Record<keyof T, number>>,
    () => 1 / getDensityScaleFactor(densityUnit),
  );
}

function commandsScaled(
  commands: ShapeCommand[],
  factor: number,
): ShapeCommand[] {
  if (factor === 1) return commands;
  const lengths = ["y", "z", "r", "center_y", "center_z"] as const;
  return commands.map((c) => {
    const out = { ...c };
    for (const k of lengths) {
      const v = c[k];
      if (typeof v === "number") out[k] = Number((v * factor).toPrecision(12));
    }
    return out;
  });
}

/** An SI outline (metres) in the model's length unit; angles stay as they are. */
export function commandsToModelUnits(
  commands: ShapeCommand[],
  data: WithUnits,
): ShapeCommand[] {
  return commandsScaled(commands, 1 / metresPerModelLength(data));
}

/** A model's stored outline back in metres. */
export function commandsToSI(
  commands: ShapeCommand[],
  data: WithUnits,
): ShapeCommand[] {
  return commandsScaled(commands, metresPerModelLength(data));
}

/** A stress the model stores (its pressure unit) in Pa. */
export function stressToSI(value: number, data: WithUnits): number {
  return (
    value *
    getPressureScaleFactor(data?.settings?.unit_settings?.pressureUnit ?? "Pa")
  );
}

/** The f_y [Pa] of a steel the model stores; S235's when it gives none. */
export function yieldStressSI(
  steel: Partial<Pick<Material, "yield_stress">> | undefined,
  data: WithUnits,
): number {
  const stored = steel?.yield_stress;
  return stored && stored > 0 ? stressToSI(stored, data) : 235e6;
}
