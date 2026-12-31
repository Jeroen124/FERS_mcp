import type { Material } from "~/types";
import type FERS from "~/types/extendedFERS";
import { MATERIAL_PRESETS, type MaterialPreset } from "./mcp-modelBuilders";
import { getMaterials, withModel } from "./modelTree";
import { materialToModelUnits } from "./section/modelUnits";
import { normalizeSectionName } from "./sectionNames";
import { isSteel, NOT_STEEL_NAME } from "./steelModulus";
import { expansionPerCelsius } from "./thermalExpansion";

/** A grade (SI) in the model's own pressure and density units. */
export function gradeValues(
  key: MaterialPreset,
  data: FERS,
): Omit<Material, "id"> {
  const p = MATERIAL_PRESETS[key];
  return materialToModelUnits(
    {
      ...p,
      thermal_expansion: expansionPerCelsius(p),
      // F_u of an ASTM grade; an EN grade clears one left from another grade.
      ultimate_stress: p.ultimate_stress ?? null,
      // A steel grade clears a timber or concrete class left from another grade.
      timber: p.timber ?? null,
      concrete: p.concrete ?? null,
    },
    data,
  );
}

/** What a US shape is usually made of (AISC Manual, Table 2-4), and S235 for any other. */
export function usualSteel(section: string): MaterialPreset {
  const key = normalizeSectionName(section);
  if (/^W\d/.test(key)) return "steel_A992";
  if (/^HP\d/.test(key)) return "steel_A572_50";
  if (/^PIPE\d/.test(key)) return "steel_A53B";
  if (!/^HSS\d/.test(key)) return "steel_S235";
  return key.split("X").length > 2 ? "steel_A500C_rect" : "steel_A500C_round";
}

interface WithMaterial {
  data: FERS;
  materialId: number;
}

function add(grade: MaterialPreset, data: FERS): WithMaterial {
  const materials = getMaterials(data);
  const id = Math.max(0, ...materials.map((m) => m.id)) + 1;
  const added = { id, ...gradeValues(grade, data) };
  return {
    data: withModel(data, { materials: [...materials, added] }),
    materialId: id,
  };
}

/** The material a new section starts with: the first, or `grade` in a model without one. */
export function withMaterial(
  data: FERS,
  grade: MaterialPreset = "steel_S235",
): WithMaterial {
  const [first] = getMaterials(data);
  return first ? { data, materialId: first.id } : add(grade, data);
}

function isMetal(m: Material, pressureUnit: unknown): boolean {
  if (m.family != null) return m.family === "Steel" || m.family === "Aluminium";
  const name = m.name ?? "";
  if (/alumin/i.test(name)) return true;
  return !NOT_STEEL_NAME.test(name) && isSteel(m, pressureUnit);
}

/**
 * The material of a profile: `now` or else the first of the model that is a
 * metal, so not the concrete of a slab. `grade` in a model without one.
 */
export function withMetal(
  data: FERS,
  grade: MaterialPreset,
  now?: number | null,
): WithMaterial {
  const unit = data.settings?.unit_settings?.pressureUnit;
  const metals = getMaterials(data).filter((m) => isMetal(m, unit));
  const metal = metals.find(({ id }) => id === now) ?? metals[0];
  return metal ? { data, materialId: metal.id } : add(grade, data);
}
