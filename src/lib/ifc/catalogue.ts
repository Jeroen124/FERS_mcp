// The section catalogue as the IFC converter asks for it: a name in, the
// catalogue's own spelling and numbers out. Importing this pulls in the EN and
// UK tables, so it belongs in the IFC chunk only.

import {
  normalizeSectionName,
  type SteelSectionGeometry,
} from "~/lib/sectionNames";
import { getSteelSection, steelSectionName } from "~/lib/steelSections";

import type { CatalogueLookup } from "./sections";
import type { IfcExtract } from "./types";

type Hit = { name: string; geometry: SteelSectionGeometry };

/** EN and UK sections, plus any extra table (the US one, loaded on demand). */
export function catalogueLookup(
  extra?: (name: string) => Hit | null,
): CatalogueLookup {
  return (name) => {
    const canonical = steelSectionName(name);
    const geometry = canonical ? getSteelSection(canonical) : null;
    if (canonical && geometry) return { name: canonical, geometry };
    return extra?.(name) ?? null;
  };
}

/** Does any profile carry a US designation (W12X26, HSS6X4X1/4, …)? */
export const namesUsSections = (extract: IfcExtract): boolean =>
  Object.values(extract.profiles).some((p) =>
    /^\s*(W|HP|HSS|PIPE)\s*\d/i.test(p.name),
  );

/** The US table, by its own names and by their metric designations. Large: import() it only when asked for. */
export async function usCatalogue(): Promise<(name: string) => Hit | null> {
  const { usSectionEntries } = await import("~/lib/usSteelSections");
  const byKey = new Map<string, Hit>();
  for (const e of usSectionEntries()) {
    const hit = { name: e.name, geometry: e.geometry };
    byKey.set(e.key, hit);
    if (e.metricKey) byKey.set(e.metricKey, hit);
  }
  return (name) => byKey.get(normalizeSectionName(name)) ?? null;
}
