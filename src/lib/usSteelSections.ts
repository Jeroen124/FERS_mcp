/**
 * The US section catalogue, exported from FERS_core (scripts/export_sections.py)
 * like the EN and UK catalogues: British Steel's ASTM W and HP shapes, and the
 * AISC shapes British Steel does not roll (more W and HP, HSS, pipe). Each row's
 * `source` says whose values it carries.
 *
 * Deliberately separate from ~/lib/steelSections, which ships to every page with
 * a section: a client imports this one dynamically, so its data costs nothing
 * until someone opens the US tab or types a US name.
 */
import data from "~/data/steel_sections_us.json";
import {
  normalizeSectionName,
  sectionFamily,
  type SteelSectionGeometry,
} from "~/lib/sectionNames";

export interface UsSectionGeometry extends SteelSectionGeometry {
  source?: "british_steel" | "aisc";
  /** Nominal weight, lb/ft, as tabulated. */
  w_lbft?: number;
  /** Marked "*" on the datasheet: a weight outside ASTM A6, still rolled. */
  non_astm_weight?: boolean;
  /** The metric designation, e.g. "W 250 x 145 x 32.7" or "W1100X499". */
  metric_designation?: string;
}

export interface UsSectionEntry {
  name: string;
  family: string;
  key: string;
  /** normalizeSectionName(metric_designation), so "W250X145" finds W10X22. */
  metricKey: string;
  geometry: UsSectionGeometry;
}

const SECTIONS = (
  data as unknown as {
    sections: Record<string, UsSectionGeometry & { family?: string }>;
  }
).sections;

const ENTRIES: readonly UsSectionEntry[] = Object.entries(SECTIONS).map(
  ([name, g]) => ({
    name,
    family: g.family ?? sectionFamily(name),
    key: normalizeSectionName(name),
    metricKey: normalizeSectionName(g.metric_designation ?? ""),
    geometry: g,
  }),
);

/** Display order — the shapes a US engineer reaches for first. */
export const US_FAMILY_ORDER = ["W", "HP", "HSS", "HSSR", "PIPE"];
export const US_FAMILY_LABEL: Record<string, string> = {
  W: "W",
  HP: "HP",
  HSS: "HSS",
  HSSR: "HSS round",
  PIPE: "Pipe",
};

export function usSectionEntries(): readonly UsSectionEntry[] {
  return ENTRIES;
}

/** A US section by name, whatever its spacing and case. */
export function usSection(name: string): UsSectionEntry | null {
  const key = normalizeSectionName(name);
  return ENTRIES.find((e) => e.key === key) ?? null;
}

export function usSectionFamilies(): { family: string; count: number }[] {
  const counts = new Map<string, number>();
  for (const e of ENTRIES)
    counts.set(e.family, (counts.get(e.family) ?? 0) + 1);
  return [...counts.entries()]
    .map(([family, count]) => ({ family, count }))
    .sort(
      (a, b) =>
        (US_FAMILY_ORDER.indexOf(a.family) + 1 || 99) -
        (US_FAMILY_ORDER.indexOf(b.family) + 1 || 99),
    );
}

/** Same rules as searchSteelSections: substring, AND across tokens, depth order. */
export function searchUsSections(
  query: string,
  opts: { family?: string | null } = {},
): UsSectionEntry[] {
  const tokens = query
    .split(/\s+/)
    .map((t) => normalizeSectionName(t))
    .filter(Boolean);
  const out = ENTRIES.filter(
    (e) =>
      (!opts.family || e.family === opts.family) &&
      (tokens.every((t) => e.key.includes(t)) ||
        tokens.every((t) => e.metricKey.includes(t))),
  );
  const q = normalizeSectionName(query);
  const rank = (e: UsSectionEntry) =>
    !q ? 3 : e.key === q ? 0 : e.key.startsWith(q) ? 1 : 2;
  return out.sort(
    (a, b) =>
      rank(a) - rank(b) ||
      (US_FAMILY_ORDER.indexOf(a.family) + 1 || 99) -
        (US_FAMILY_ORDER.indexOf(b.family) + 1 || 99) ||
      (a.geometry.h ?? 0) - (b.geometry.h ?? 0) ||
      (a.geometry.w_lbft ?? 0) - (b.geometry.w_lbft ?? 0),
  );
}
