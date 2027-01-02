import type { Material } from "~/types";
import type FERS from "~/types/extendedFERS";
import { MATERIAL_PRESETS, type MaterialPreset } from "./mcp-modelBuilders";
import { getMaterials, withModel } from "./modelTree";
import { materialToModelUnits } from "./section/modelUnits";
import { normalizeSectionName } from "./sectionNames";
import { isSteel, NOT_STEEL_NAME } from "./steelModulus";
import { expansionPerCelsius } from "./thermalExpansion";

interface Grade {
  key: MaterialPreset;
  label: string;
}

export const STEEL_GRADES: Grade[] = [
  { key: "steel_S235", label: "S235" },
  { key: "steel_S275", label: "S275" },
  { key: "steel_S355", label: "S355" },
  { key: "steel_S460", label: "S460" },
  { key: "steel_A992", label: "A992" },
  { key: "steel_A572_50", label: "A572 Gr 50" },
  { key: "steel_A36", label: "A36" },
  { key: "steel_A500C_rect", label: "A500 Gr C (rect HSS)" },
  { key: "steel_A500C_round", label: "A500 Gr C (round HSS)" },
  { key: "steel_A53B", label: "A53 Gr B" },
];

export const TIMBER_GRADES: Grade[] = [
  { key: "timber_C16", label: "C16" },
  { key: "timber_C24", label: "C24" },
  { key: "glulam_GL24h", label: "GL24h" },
  { key: "glulam_GL28h", label: "GL28h" },
];

export const CONCRETE_GRADES: Grade[] = [
  { key: "concrete_C20", label: "C20/25" },
  { key: "concrete_C25", label: "C25/30" },
  { key: "concrete_C30", label: "C30/37" },
  { key: "concrete_C35", label: "C35/45" },
  { key: "concrete_C40", label: "C40/50" },
  { key: "concrete_C45", label: "C45/55" },
  { key: "concrete_C50", label: "C50/60" },
  { key: "concrete_3000psi", label: "3000 psi" },
  { key: "concrete_4000psi", label: "4000 psi" },
  { key: "concrete_5000psi", label: "5000 psi" },
  { key: "concrete_6000psi", label: "6000 psi" },
  { key: "concrete_8000psi", label: "8000 psi" },
];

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

const close = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.max(Math.abs(a), Math.abs(b));

/** The grade that a material has the values of. */
export function gradeOf(m: Material, data: FERS): MaterialPreset | undefined {
  return [...STEEL_GRADES, ...TIMBER_GRADES, ...CONCRETE_GRADES].find(
    ({ key }) => {
      const v = gradeValues(key, data);
      return (
        close(m.e_mod, v.e_mod) &&
        close(m.g_mod, v.g_mod) &&
        close(m.density, v.density) &&
        close(m.yield_stress, v.yield_stress)
      );
    },
  )?.key;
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

/** The material of this grade: the one that the model has, or a new one. */
export function materialOfGrade(
  data: FERS,
  grade: MaterialPreset,
): WithMaterial {
  const own = getMaterials(data).find((m) => gradeOf(m, data) === grade);
  return own ? { data, materialId: own.id } : add(grade, data);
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
