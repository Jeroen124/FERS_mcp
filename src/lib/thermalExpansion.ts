/**
 * Coefficients of linear thermal expansion per °C, which a temperature load
 * reads from the material: EN 1991-1-5 Table C.1 (timber: along the grain), and
 * for the ASTM steels the 6.5e-6 per °F of AISC. `MaterialLibrary` of FERS_core
 * has the same.
 */
const EXPANSION: Record<string, number> = {
  Steel: 12e-6,
  Aluminium: 24e-6,
  Concrete: 10e-6,
  Timber: 5e-6,
};

const STAINLESS =
  /stainless|inox|\brvs\b|\b1\.4\d{3}\b|\b(aisi|ss)\s?3\d\dl?\b/i;

/** The usual one of a material, `e_mod` in Pa; undefined for a family that has none. */
export function expansionPerCelsius(m: {
  family?: string | null;
  name: string;
  e_mod: number;
}): number | undefined {
  if (m.family === "Steel" && STAINLESS.test(m.name)) return 16e-6;
  // 29,000 ksi: an ASTM grade.
  if (m.family === "Steel" && Math.abs(m.e_mod / 1e9 - 199.95) < 0.1)
    return 11.7e-6;
  return EXPANSION[m.family ?? ""];
}
