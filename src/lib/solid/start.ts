// A model document around one solid body, in metres and newtons.

import type { ResolvedMaterial } from "~/lib/ifc/materials";
import {
  loadCase,
  modelExtras,
  type MATERIAL_PRESETS,
} from "~/lib/mcp-modelBuilders";
import { PERMANENT_CASE_NAME } from "~/lib/selfWeight";
import { expansionPerCelsius } from "~/lib/thermalExpansion";
import type { NewSolidBody } from "./model";

type PresetMaterial = (typeof MATERIAL_PRESETS)[keyof typeof MATERIAL_PRESETS];

/**
 * The solver takes a solid's material as alike in every direction, which timber is not: its shear
 * modulus lies between a third and a half of its modulus of elasticity.
 */
export const isAlikeAllWays = ({
  e_mod,
  g_mod,
}: {
  e_mod: number;
  g_mod: number;
}): boolean => g_mod > (e_mod / 3) * 0.999 && g_mod < (e_mod / 2) * 1.001;

/** Without its supports and loads: a click on a face gives it those. */
export function solidModel(
  projectName: string,
  body: Omit<NewSolidBody, "material">,
  material: PresetMaterial | ResolvedMaterial,
): Record<string, unknown> {
  const { assumed: _, ...own } = material as ResolvedMaterial;
  return {
    schema_version: 1,
    settings: {
      unit_settings: {
        system: "metric",
        lengthUnit: "m",
        forceUnit: "N",
        densityUnit: "kg/m3",
        weightUnit: "kg",
        pressureUnit: "Pa",
        temperatureUnit: "celsius",
      },
      general_info: { project_name: projectName, author: "", version: "1.0" },
    },
    model: {
      nodes: [],
      members: [],
      member_sets: [],
      materials: [
        { id: 1, ...own, thermal_expansion: expansionPerCelsius(material) },
      ],
      sections: [],
      nodal_supports: [],
      ...modelExtras(),
      solid_bodies: [{ id: 1, ...body, material: 1 }],
    },
    analysis: {
      options: {
        dimensionality: "3D",
        order: "LINEAR",
        solve_loadcases: true,
        tolerance: 1e-6,
        rigid_strategy: "LinearMpc",
        enable_self_weight: true,
        self_weight_load_case_id: 1,
      },
      load_cases: [loadCase(1, PERMANENT_CASE_NAME)],
      load_combinations: [],
      imperfection_cases: [],
      unity_checks: [],
    },
  };
}
