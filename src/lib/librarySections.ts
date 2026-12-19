// src/lib/librarySections.ts
// Server-side section lookup: the EN + UK index plus the US catalogue (W, HP,
// HSS, pipe). Import it only from pages/api/* and the modules only they use —
// the US data is half a megabyte that no client bundle should carry, which is
// why ~/lib/steelSections (shipped to the 3D editor and the calculators) stays
// EN + UK and the builders take a resolver instead of importing this.

import {
  getSteelSection,
  normalizeSectionName,
  steelSectionName,
  steelSectionNames,
  type SteelSectionGeometry,
} from "~/lib/steelSections";
import { usSectionEntries } from "~/lib/usSteelSections";

const US = new Map(usSectionEntries().map((e) => [e.key, e]));

/** EN, UK or US geometry for a name, or null. Spelling-insensitive like getSteelSection. */
export function getLibrarySection(name: string): SteelSectionGeometry | null {
  if (!name) return null;
  return (
    getSteelSection(name) ??
    US.get(normalizeSectionName(name))?.geometry ??
    null
  );
}

/**
 * The geometry with a `mass` in kg/m, as the section answers' units line promises:
 * the datasheet's where the catalogue has one (UK, US), else area × 7850 kg/m³, the
 * steel presets' density (EN rows carry none).
 */
export function withSectionMass(
  geom: SteelSectionGeometry,
): SteelSectionGeometry {
  return geom.mass != null
    ? geom
    : { ...geom, mass: Math.round(geom.area * 7850 * 10) / 10 };
}

/** The catalogue's own spelling of a name, or null if unknown. */
export function librarySectionName(name: string): string | null {
  if (!name) return null;
  return (
    steelSectionName(name) ?? US.get(normalizeSectionName(name))?.name ?? null
  );
}

/** Every library name, EN and UK first (their order is unchanged), then US. */
export function librarySectionNames(): string[] {
  return [...steelSectionNames(), ...usSectionEntries().map((e) => e.name)];
}
