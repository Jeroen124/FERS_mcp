import { getPressureScaleFactor } from "~/utils/unit-conversion-functions";

const MODEL_UNITS = ["Pa", "kPa", "MPa", "GPa", "psi", "ksi"];
/** In GPa. The last two are no unit of a model, but handbooks give E in them. */
const GPA_PER_UNIT: Record<string, number> = {
  ...Object.fromEntries(
    MODEL_UNITS.map((u) => [u, getPressureScaleFactor(u) / 1e9]),
  ),
  "kN/cm²": 0.01,
  "kgf/cm²": 98066.5e-9,
};

/** "Betonstahl", "S355J2", "SS400", "St 52-3", "Fe360", "B500B", "1.4301", "A992". */
export const STEEL_NAME =
  /steel|staal|stahl|stål|\bstal\b|acier|acero|acciaio|acél|\baço\b|\b(S[SMN]?|Q|Fe) ?\d{3}|\bB?St ?\d{2}|\bB ?[45]\d{2}|\b1\.[04]\d{3}\b|\bA ?(36|53|5\d\d|606|653|709|792|913|992|10\d\d)\b/i;
/** Also "Stahlbeton", "C25/30 with S500", "Kerto S 300x45", "Steel, rigid". */
export const NOT_STEEL_NAME =
  /beton(?!st)|béton|concret|hormig|calcestruzzo|\bC\d{2,3}\/\d{2,3}|timber|wood|kerto|lvl|rigid|stiff(?!en)|dummy/i;

const digits = (v: number) => Number(v.toPrecision(4));

interface MaterialLike {
  id?: unknown;
  name?: unknown;
  e_mod?: unknown;
  family?: unknown;
  timber?: unknown;
  concrete?: unknown;
}

export function modulusInGPa(
  m: MaterialLike,
  pressureUnit: unknown,
): number | null {
  const unit = String(pressureUnit ?? "Pa");
  const e = m.e_mod;
  if (!MODEL_UNITS.some((u) => u === unit || u.toLowerCase() === unit))
    return null;
  return typeof e === "number" && e > 0
    ? (e * getPressureScaleFactor(unit)) / 1e9
    : null;
}

/** By its family; without one by its name, or else by its E. */
export function isSteel(m: MaterialLike, pressureUnit: unknown): boolean {
  if (m.family != null) return m.family === "Steel";
  if (m.timber != null || m.concrete != null) return false;
  const name = typeof m.name === "string" ? m.name : "";
  if (STEEL_NAME.test(name) && !NOT_STEEL_NAME.test(name)) return true;
  const gpa = modulusInGPa(m, pressureUnit);
  return gpa == null || gpa >= 150;
}

/**
 * What is odd about the E of a steel, or null. The engine takes any number, so
 * a steel in the wrong unit solves without a word. Python and older models set
 * no family: there its name counts, or an E over 1000 GPa that is a steel's in
 * another unit.
 */
export function steelModulusProblem(
  m: MaterialLike | null | undefined,
  pressureUnit: unknown,
): string | null {
  const gpa = m ? modulusInGPa(m, pressureUnit) : null;
  if (!m || gpa == null) return null;
  const unit = String(pressureUnit ?? "Pa");
  const e = m.e_mod as number;

  // Rope, strand and steel up to 600 °C are in here; the closest slip between
  // two units of a model is a factor of 6.9.
  if (gpa >= 50 && gpa <= 800) return null;

  const name = typeof m.name === "string" ? m.name : "";
  const other = m.family ?? m.timber ?? m.concrete;
  if (m.family !== "Steel" && (other != null || NOT_STEEL_NAME.test(name)))
    return null;
  const steel = m.family === "Steel" || STEEL_NAME.test(name);

  const label = name ? `"${name}"` : `Material ${String(m.id)}`;
  const here = `${label}: E ${e} is ${digits(gpa)} GPa in this model's pressureUnit (${unit})`;
  const meant = Object.entries(GPA_PER_UNIT).find(
    ([, per]) => e * per >= 190 && e * per <= 215,
  );
  if (meant && (steel || gpa > 1000))
    return `${here}; in ${meant[0]} it would be ${digits(e * meant[1])} GPa, as steel has. If that was meant, correct the number or settings.unit_settings: the solver takes both as they are.`;
  if (steel)
    return `${here}, and steel has about 200 GPa. Fine if meant (steel in a fire, a stiff dummy); if not, correct it: the solver takes it as it is.`;
  return null;
}
