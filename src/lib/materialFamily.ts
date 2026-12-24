import type { Material } from "~/types";

/**
 * Timber's E/G band (EN 338 C24: 16; steel 2.6). Narrow on purpose: a steel
 * whose G was cut to free its torsion has E/G in the thousands.
 */
const TIMBER_E_OVER_G = [8, 40] as const;

/**
 * The engine's own rule (`Material::is_steel_like`): whether its EN 1993 steel
 * check reads this material. Any other member comes back NotChecked.
 */
type Classified = Pick<Material, "e_mod" | "g_mod" | "family"> &
  Partial<Pick<Material, "timber" | "concrete">>;

function hasTimberEOverG(m: Classified): boolean {
  const r = m.e_mod / m.g_mod;
  return r >= TIMBER_E_OVER_G[0] && r < TIMBER_E_OVER_G[1];
}

export function isSteelLike(m: Classified): boolean {
  if (m.family != null) return m.family === "Steel";
  return m.timber == null && m.concrete == null && !hasTimberEOverG(m);
}

export function isTimber(m: Classified) {
  if (m.family != null) return m.family === "Timber";
  return m.timber != null || hasTimberEOverG(m);
}

/**
 * Why the engine refuses a material in a plate, if it does: an isotropic plate
 * reads ν = E/2G − 1 back out of it, and no material has a timber's.
 */
export function plateMaterialProblem(
  m: Pick<Material, "id" | "name" | "e_mod" | "g_mod" | "orthotropic_plate">,
): string | undefined {
  if (m.orthotropic_plate || !(m.e_mod > 0 && m.g_mod > 0)) return undefined;
  const nu = m.e_mod / (2 * m.g_mod) - 1;
  if (nu > -1 && nu < 0.5) return undefined;
  const digits = (v: number) => Number(v.toPrecision(3));
  return `Material ${m.id} "${m.name}" has E/G ${digits(m.e_mod / m.g_mod)}, for a plate a Poisson's ratio E/2G - 1 of ${digits(nu)}, and the solver takes only one between -1 and 0.5. Timber and CLT are not isotropic: in the model's JSON, give this material orthotropic_plate {"e_x":…,"e_y":…,"g_xy":…,"nu_xy":…}, x along the plate's local x, in the unit of its e_mod. Or as if isotropic: a G of E/2.4, or "poisson_ratio":0.2 where a tool takes the material.`;
}

/**
 * The engine's `Material::is_concrete_like`: whether its concrete checks
 * read this material. Concrete's E/G is steel's, so only the family or a `concrete`
 * block tells them apart.
 */
export function isConcrete(m: Pick<Material, "family" | "concrete">) {
  if (m.family != null) return m.family === "Concrete";
  return m.concrete != null;
}
