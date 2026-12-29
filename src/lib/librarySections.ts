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
import { aliasSectionKey, squareTubeKey } from "~/lib/sectionNames";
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

const lookupKey = (key: string) => squareTubeKey(aliasSectionKey(key));

/**
 * The names of a family, or else those with this size in them ("40x40"). A size starts
 * where the text does: "6x4" does not find HSS16X4.
 */
export function librarySectionsMatching(text: string): string[] {
  const names = librarySectionNames().map((name) => ({
    name,
    key: normalizeSectionName(name),
  }));
  const typed = normalizeSectionName(text);
  if (!typed) return [];
  for (const key of [typed, lookupKey(typed)]) {
    const inside = new RegExp(
      (/^\d/.test(key) ? "(?<![\\d./])" : "") +
        key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
    );
    const family = names.filter((n) => n.key.startsWith(key));
    const hits = family.length
      ? family
      : names.filter((n) => inside.test(n.key));
    if (hits.length) return hits.map((n) => n.name);
  }
  return [];
}

/** Up to five names that hold this one, or that share the longest start with it. */
export function closestLibrarySections(name: string): string[] {
  let found = librarySectionsMatching(name);
  let start = lookupKey(normalizeSectionName(name));
  while (!found.length && /\d/.test(start)) {
    found = librarySectionNames().filter((n) =>
      normalizeSectionName(n).startsWith(start),
    );
    start = start.slice(0, -1);
  }
  return found.sort((a, b) => a.length - b.length).slice(0, 5);
}
