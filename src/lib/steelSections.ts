// src/lib/steelSections.ts
// Named steel-section geometry, exported from the FERS_core Python section
// library (the single source) by `scripts/export_sections.py`: the European
// catalogue (IPE/HEA/HEB/HEM/UPE/RHS/SHS/CHS/L) and British Steel's UB/UC/PFC.
// Lets the TS builders offer named sections without a Python round-trip.
// SI units (m, m², m⁴).
//
// The US catalogue (W/HP) lives in ~/lib/usSteelSections and stays out of this
// index: it is picker-only and loads as its own chunk.

import enData from "~/data/steel_sections.json";
import ukData from "~/data/steel_sections_uk.json";
import {
  aliasSectionKey,
  normalizeSectionName,
  sectionFamily,
  squareTubeKey,
  type CatalogId,
  type SteelSectionGeometry,
} from "~/lib/sectionNames";

export {
  aliasSectionKey,
  isEc3Capable,
  isSymmetricSection,
  normalizeSectionName,
  sectionFamily,
  strongAxisInertia,
  weakAxisInertia,
  type CatalogId,
  type SteelSectionGeometry,
} from "~/lib/sectionNames";

/** The catalogues this index holds. */
export type LibraryCatalog = Exclude<CatalogId, "us">;

type SectionTable = Record<string, SteelSectionGeometry>;

const TABLES: [LibraryCatalog, SectionTable][] = [
  ["en", (enData as unknown as { sections: SectionTable }).sections],
  ["uk", (ukData as unknown as { sections: SectionTable }).sections],
];

export interface SteelSectionEntry {
  name: string;
  family: string;
  catalog: LibraryCatalog;
  /** normalizeSectionName(name), precomputed. */
  key: string;
  geometry: SteelSectionGeometry;
}

const ENTRIES: readonly SteelSectionEntry[] = TABLES.flatMap(
  ([catalog, sections]) =>
    Object.entries(sections).map(([name, geometry]) => ({
      name,
      family: sectionFamily(name),
      catalog,
      key: normalizeSectionName(name),
      geometry,
    })),
);

const INDEX = new Map<string, SteelSectionEntry>(
  ENTRIES.map((e) => [e.key, e]),
);

function findEntry(name: string): SteelSectionEntry | null {
  if (!name) return null;
  const key = normalizeSectionName(name);
  return (
    INDEX.get(key) ??
    INDEX.get(aliasSectionKey(key)) ??
    INDEX.get(squareTubeKey(key)) ??
    null
  );
}

/**
 * Look up a named section's geometry, or null if unknown. Case, spacing, "×"
 * and the UKB/UKC/UKPFC trade names do not matter ("ukb 457 x 191 x 67").
 */
export function getSteelSection(name: string): SteelSectionGeometry | null {
  return findEntry(name)?.geometry ?? null;
}

/** The catalogue's own spelling of a name, or null if unknown. */
export function steelSectionName(name: string): string | null {
  return findEntry(name)?.name ?? null;
}

/** Which catalogue a name belongs to, or null if unknown. */
export function steelSectionCatalog(name: string): LibraryCatalog | null {
  return findEntry(name)?.catalog ?? null;
}

/** Section names (as originally spelled), optionally from one catalogue. */
export function steelSectionNames(catalog?: LibraryCatalog): string[] {
  return ENTRIES.filter((e) => !catalog || e.catalog === catalog).map(
    (e) => e.name,
  );
}

export function steelSectionEntries(): readonly SteelSectionEntry[] {
  return ENTRIES;
}

/**
 * Families with counts, alphabetical. The order is part of the public
 * `GET /api/sdk/sections` and MCP `list_sections` responses — do not reorder
 * here; callers that want a different display order sort their own copy.
 */
export function sectionFamilies(
  catalog?: LibraryCatalog,
): { family: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of ENTRIES) {
    if (catalog && e.catalog !== catalog) continue;
    counts.set(e.family, (counts.get(e.family) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([family, count]) => ({ family, count }))
    .sort((a, b) => a.family.localeCompare(b.family));
}

export interface SectionSearchOptions {
  catalog?: LibraryCatalog | null;
  family?: string | null;
  filter?: (entry: SteelSectionEntry) => boolean;
  limit?: number;
}

/**
 * Substring search, AND across whitespace-separated tokens.
 *
 * Deliberately not fuzzy: these are a few hundred short designations that
 * engineers know exactly, so substring is both faster and more predictable than
 * a ranked fuzzy match that can bury `IPE300` under `IPE300`-adjacent noise.
 */
export function searchSteelSections(
  query: string,
  opts: SectionSearchOptions = {},
): SteelSectionEntry[] {
  const { catalog, family, filter, limit } = opts;
  const tokens = query
    .split(/\s+/)
    .map((t) => aliasSectionKey(normalizeSectionName(t)))
    .filter(Boolean);

  const out: SteelSectionEntry[] = [];
  for (const e of ENTRIES) {
    if (catalog && e.catalog !== catalog) continue;
    if (family && e.family !== family) continue;
    if (filter && !filter(e)) continue;
    if (tokens.length > 0 && !tokens.every((t) => e.key.includes(t))) continue;
    out.push(e);
  }

  const q = aliasSectionKey(normalizeSectionName(query));
  const rank = (e: SteelSectionEntry) => {
    if (!q) return 3;
    if (e.key === q) return 0;
    if (e.key.startsWith(q)) return 1;
    return 2;
  };
  // Depth ascending within a rank: sorting by name puts "CHS 114.3" before
  // "CHS 21.3", which is not how anyone reads a section table.
  out.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      a.family.localeCompare(b.family) ||
      (a.geometry.h ?? 0) - (b.geometry.h ?? 0) ||
      a.name.localeCompare(b.name),
  );
  return limit != null ? out.slice(0, limit) : out;
}
