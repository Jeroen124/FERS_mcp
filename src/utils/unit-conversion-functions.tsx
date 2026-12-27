// SI-per-unit scale factors. Each returns how many SI base units one of the
// given unit represents, so a value can be normalised to SI by multiplying.
// They serve a model's stored units (unit_settings) and the display units
// alike; the engine reads the US ones since 0.2.137.

import { FT, IN, KIP, LB_MASS, LBF } from "~/lib/calculator-beam/beamUnits";

export function getLengthScaleFactor(
  lengthUnit: string | undefined | null,
): number {
  switch (lengthUnit) {
    case "m":
      return 1.0;
    case "cm":
      return 0.01;
    case "mm":
      return 0.001;
    case "ft":
      return FT;
    case "in":
      return IN;
    default:
      // An absent length unit means meters — the engine's default for missing
      // unit settings (unitsettings.rs::default_length_unit). Falling back to
      // mm here would render values 1000× off from what was solved. Display
      // preferences that want mm must pass "mm" explicitly.
      if (lengthUnit) {
        console.warn(
          `Unknown length unit "${lengthUnit}" — assuming meters (engine default).`,
        );
      }
      return 1.0;
  }
}

/** Newtons per unit. */
export function getForceScaleFactor(
  forceUnit: string | undefined | null,
): number {
  switch (forceUnit) {
    case "kN":
    case "kn":
      return 1000;
    case "kip":
      return KIP;
    case "lbf":
      return LBF;
    case "N":
    default:
      return 1;
  }
}

/** Pascals per unit. */
export function getPressureScaleFactor(
  pressureUnit: string | undefined | null,
): number {
  switch (pressureUnit) {
    case "GPa":
    case "gpa":
      return 1e9;
    case "MPa":
    case "mpa":
    case "N/mm2":
      return 1e6;
    case "kPa":
    case "kpa":
      return 1000;
    case "ksi":
      return KIP / (IN * IN);
    case "psi":
      return LBF / (IN * IN);
    case "Pa":
    default:
      return 1;
  }
}

/** (kg/m³) per unit. */
export function getDensityScaleFactor(
  densityUnit: string | undefined | null,
): number {
  switch (densityUnit) {
    case "t/m3":
      return 1000;
    case "kg/mm3":
      return 1e9;
    case "lb/ft3":
      return LB_MASS / (FT * FT * FT);
    case "kg/m3":
    default:
      return 1;
  }
}

/** Kelvin per degree, of a difference in temperature. */
export function getTemperatureScaleFactor(
  temperatureUnit: string | undefined | null,
): number {
  return temperatureUnit === "fahrenheit" ? 5 / 9 : 1;
}
