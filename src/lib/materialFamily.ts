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
 * The engine's `Material::is_concrete_like`: whether its EN 1992 check reads
 * this material. Concrete's E/G is steel's, so only the family or a `concrete`
 * block tells them apart.
 */
export function isConcrete(m: Pick<Material, "family" | "concrete">) {
  if (m.family != null) return m.family === "Concrete";
  return m.concrete != null;
}
