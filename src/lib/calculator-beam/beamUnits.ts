/**
 * Display units for the beam tool, and the one number formatter it renders with.
 *
 * Everything the tool stores is in the units the visitor typed (so a typed "10"
 * stays exactly 10); everything it solves is SI. These factors are the bridge,
 * as `SI value = display value × factor`.
 *
 * Determinism matters more than usual here: the tool is server-rendered and then
 * hydrated, so the server (V8 in Node) and the browser (V8, JavaScriptCore,
 * SpiderMonkey) must print byte-identical text. `toFixed` is exactly specified,
 * and `+ − × ÷` are correctly rounded everywhere; `Math.pow`, `Math.log10` and
 * `toLocaleString` are not. Hence the hand-multiplied factors and the hand-made
 * digit grouping below.
 */

export type UnitSystem = "SI" | "US";
/**
 * kN or N in SI, with kgf and tf for the metric-technical practice still usual
 * in Latin America and parts of Asia; kip or lb in the US, where residential
 * loads are quoted in lb.
 */
export type ForceUnit = "kN" | "N" | "kgf" | "tf" | "kip" | "lbf";
/**
 * Span and load positions. Distributed loads, moments and the root spring
 * follow it (N with mm gives N/mm and N·mm), and in SI so do the section
 * properties and E — a mechanical engineer working in N·mm reads mm⁴ and MPa.
 */
export type LengthUnit = "m" | "mm" | "ft" | "in";

export interface Units {
  system: UnitSystem;
  force: ForceUnit;
  length: LengthUnit;
}

export const IN = 0.0254; // m, exact
export const FT = 0.3048; // m, exact
export const LBF = 4.4482216152605; // N, exact (lb × standard gravity)
export const KIP = 1000 * LBF;
export const LB_MASS = 0.45359237; // kg, exact
/** Standard gravity, exact by definition of the kilogram-force. Not BEAM_GRAVITY. */
const G0 = 9.80665;

/** Standard gravity for self-weight. Equals calculator2d GRAVITY_MS2, which the engine is fed. */
export const BEAM_GRAVITY = 9.81;

export const SI_UNITS: Units = { system: "SI", force: "kN", length: "m" };
export const US_UNITS: Units = { system: "US", force: "kip", length: "ft" };

/** The combinations offered, per system, in menu order. */
export const UNIT_CHOICES: Record<UnitSystem, readonly Units[]> = {
  SI: [
    SI_UNITS,
    { system: "SI", force: "N", length: "mm" },
    { system: "SI", force: "tf", length: "m" },
    { system: "SI", force: "kgf", length: "m" },
  ],
  US: [
    US_UNITS,
    { system: "US", force: "lbf", length: "ft" },
    { system: "US", force: "kip", length: "in" },
    { system: "US", force: "lbf", length: "in" },
  ],
};

/** "kN, m", "lb, in" — the menu label of a combination. */
export function unitChoiceLabel(u: Units): string {
  const s = unitSet(u);
  return `${s.force.label}, ${s.length.label}`;
}

/** Coerce any force/length pair into one the system offers. */
export function normalizeUnits(
  system: UnitSystem,
  force?: string,
  length?: string,
): Units {
  if (system === "SI")
    return {
      system,
      force: force === "N" || force === "kgf" || force === "tf" ? force : "kN",
      length: length === "mm" ? "mm" : "m",
    };
  return {
    system,
    force: force === "lbf" ? "lbf" : "kip",
    length: length === "in" ? "in" : "ft",
  };
}

export interface UnitDef {
  label: string;
  /** SI value = display value × factor. */
  factor: number;
}

export interface UnitSet {
  length: UnitDef; // span and load positions
  dim: UnitDef; // cross-section dimensions
  force: UnitDef;
  line: UnitDef; // distributed load
  moment: UnitDef;
  modulus: UnitDef;
  stress: UnitDef;
  inertia: UnitDef;
  modulusW: UnitDef; // section modulus
  area: UnitDef;
  deflection: UnitDef;
  density: UnitDef;
  rotSpring: UnitDef;
  temperature: UnitDef; // a change, so without the 32 of °F
  expansion: UnitDef;
}

/**
 * The unit set for a system. Force-derived units follow the chosen force unit,
 * except E, which US practice quotes in ksi whatever the load unit is.
 */
export function unitSet(u: Units): UnitSet {
  if (u.system === "SI") {
    const mm = u.length === "mm";
    const [fLabel, F] =
      u.force === "N"
        ? ["N", 1]
        : u.force === "kgf"
          ? ["kgf", G0]
          : u.force === "tf"
            ? ["tf", 1e3 * G0]
            : ["kN", 1e3];
    // Where loads are in kgf or tf, stresses and E are in kgf/cm².
    const technical = u.force === "kgf" || u.force === "tf";
    const kgfPerCm2 = { label: "kgf/cm²", factor: G0 * 1e4 };
    const Lf = mm ? 1e-3 : 1;
    const lLabel = mm ? "mm" : "m";
    return {
      length: { label: lLabel, factor: Lf },
      dim: { label: "mm", factor: 1e-3 },
      force: { label: fLabel, factor: F },
      line: { label: `${fLabel}/${lLabel}`, factor: F / Lf },
      moment: { label: `${fLabel}·${lLabel}`, factor: F * Lf },
      modulus: technical
        ? kgfPerCm2
        : mm
          ? { label: "MPa", factor: 1e6 }
          : { label: "GPa", factor: 1e9 },
      stress: technical ? kgfPerCm2 : { label: "MPa", factor: 1e6 },
      inertia: mm
        ? { label: "mm⁴", factor: 1e-12 }
        : { label: "cm⁴", factor: 1e-8 },
      modulusW: mm
        ? { label: "mm³", factor: 1e-9 }
        : { label: "cm³", factor: 1e-6 },
      area: mm
        ? { label: "mm²", factor: 1e-6 }
        : { label: "cm²", factor: 1e-4 },
      deflection: { label: "mm", factor: 1e-3 },
      density: { label: "kg/m³", factor: 1 },
      rotSpring: { label: `${fLabel}·${lLabel}/rad`, factor: F * Lf },
      temperature: { label: "°C", factor: 1 },
      expansion: { label: "10⁻⁶/°C", factor: 1e-6 },
    };
  }
  const kip = u.force !== "lbf";
  const F = kip ? KIP : LBF;
  const fLabel = kip ? "kip" : "lb";
  const Lf = u.length === "in" ? IN : FT;
  const lLabel = u.length === "in" ? "in" : "ft";
  return {
    length: { label: lLabel, factor: Lf },
    dim: { label: "in", factor: IN },
    force: { label: fLabel, factor: F },
    line: { label: `${fLabel}/${lLabel}`, factor: F / Lf },
    moment: { label: `${fLabel}·${lLabel}`, factor: F * Lf },
    modulus: { label: "ksi", factor: KIP / (IN * IN) },
    stress: {
      label: kip ? "ksi" : "psi",
      factor: F / (IN * IN),
    },
    inertia: { label: "in⁴", factor: IN * IN * IN * IN },
    modulusW: { label: "in³", factor: IN * IN * IN },
    area: { label: "in²", factor: IN * IN },
    deflection: { label: "in", factor: IN },
    density: { label: "lb/ft³", factor: LB_MASS / (FT * FT * FT) },
    rotSpring: { label: `${fLabel}·${lLabel}/rad`, factor: F * Lf },
    temperature: { label: "°F", factor: 5 / 9 },
    expansion: { label: "10⁻⁶/°F", factor: 1.8e-6 },
  };
}

export type Quantity = keyof UnitSet;

export const toSI = (u: Units, q: Quantity, value: number): number =>
  value * unitSet(u)[q].factor;

export const fromSI = (u: Units, q: Quantity, valueSI: number): number =>
  valueSI / unitSet(u)[q].factor;

/** lb/ft of a section's weight, from SI area and density. AISC tables quote this. */
export const LB_PER_FT_PER_KG_PER_M = FT / LB_MASS;

// ── formatting ────────────────────────────────────────────────────────────────

/** "12345.6" → "12,345.6"; keeps a leading "-". */
function group(fixed: string): string {
  const neg = fixed.startsWith("-");
  const body = neg ? fixed.slice(1) : fixed;
  const [int, frac] = body.split(".");
  let out = "";
  for (let i = 0; i < int.length; i++) {
    if (i > 0 && (int.length - i) % 3 === 0) out += ",";
    out += int[i];
  }
  return (neg ? "-" : "") + out + (frac !== undefined ? `.${frac}` : "");
}

/** Decimal exponent of |v| (|v| > 0), by repeated ×/÷ 10 — never log10. */
function decimalExponent(abs: number): number {
  if (!(abs > 0) || !Number.isFinite(abs)) return 0;
  let e = 0;
  let x = abs;
  while (x >= 10) {
    x /= 10;
    e++;
  }
  while (x < 1) {
    x *= 10;
    e--;
  }
  return e;
}

/**
 * `sig` significant figures, grouped thousands, no exponent notation, no
 * negative zero. Large numbers keep all their integer digits ("12,500").
 */
export function formatNumber(value: number, sig = 3): string {
  if (!Number.isFinite(value)) return "—";
  if (value === 0) return "0";
  const e = decimalExponent(Math.abs(value));
  const decimals = Math.max(0, Math.min(12, sig - 1 - e));
  let fixed = value.toFixed(decimals);
  // 9.99996 at 4 s.f. rounds up to "10.000" — five figures. Rounding into the
  // next decade costs one decimal. (A value that rounded to zero has no
  // exponent: decimalExponent(0) would never return.)
  const rounded = Math.abs(Number(fixed));
  if (decimals > 0 && rounded > 0 && decimalExponent(rounded) > e) {
    fixed = value.toFixed(decimals - 1);
  }
  // A value that rounds to zero at this precision must not print as "-0.00".
  return group(/^-0(\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed);
}

/**
 * Like formatNumber, without trailing zeros: echoes an INPUT ("5 kN", "2.5 m")
 * rather than reporting a result to a stated precision ("5.00 kN").
 */
export function formatTrim(value: number, sig = 4): string {
  const s = formatNumber(value, sig);
  return s.includes(".") ? s.replace(/\.?0+$/, "") : s;
}

/** Fixed decimals, grouped — for inputs echoed back and for tick labels. */
export function formatFixed(value: number, decimals: number): string {
  if (!Number.isFinite(value)) return "—";
  const fixed = value.toFixed(decimals);
  return group(/^-0(\.0+)?$/.test(fixed) ? fixed.slice(1) : fixed);
}

/** A value with its unit label, e.g. "12.5 kN·m". */
export function formatQty(
  u: Units,
  q: Quantity,
  valueSI: number,
  sig = 3,
): string {
  return `${formatNumber(fromSI(u, q, valueSI), sig)} ${unitSet(u)[q].label}`;
}

/** Round a converted input so a unit switch does not leave 17-digit fields. */
export function roundForInput(value: number, sig = 4): number {
  if (!Number.isFinite(value) || value === 0) return value;
  const e = decimalExponent(Math.abs(value));
  const decimals = Math.max(0, Math.min(12, sig - 1 - e));
  return Number(value.toFixed(decimals));
}
