// A profile from a BIM file → a section of the model.
//
// A catalogue section is used only when the file's name AND its outline agree
// with the catalogue: a name alone is not trusted, because a file can call a
// welded girder "HEA200" or draw the profile turned a quarter.
//
// Channels, angles and other one-sided shapes always take their properties
// from the file's own outline. A catalogue section has one fixed hand, and a
// BIM model places such a profile either way round; computing from the outline
// as drawn keeps the hand right in both the analysis and the 3D view.

import { computeFull } from "~/lib/section/computeSection";
import { toSectionPatch, type SectionPatch } from "~/lib/section/toSection";
import {
  squareCornerTube,
  type SteelSectionGeometry,
} from "~/lib/sectionNames";
import type { ShapeCommand } from "~/types";

import { areaAndCentroid, secondMoments } from "./profileGeometry";
import { isDoublySymmetricFamily, sectionNameCandidates } from "./profileNames";
import type { IfcProfile, SectionSource } from "./types";

export type CatalogueLookup = (
  name: string,
) => { name: string; geometry: SteelSectionGeometry } | null;

export interface ResolvedSection {
  source: SectionSource;
  name: string;
  sizeDiffers: boolean;
  /** The catalogue's numbers, for "catalogue" and "override". */
  geometry: SteelSectionGeometry | null;
  /**
   * Numbers computed from the outline, and that outline in section axes. Its
   * `profile` is for steel alone.
   */
  patch: SectionPatch | null;
  commands: ShapeCommand[] | null;
  /** The catalogue's buckling curves, carried onto an outline section of the same name. */
  ec3: SteelSectionGeometry["ec3"] | null;
  /** Largest outside size [m] and the larger second moment [m⁴]: what the joint rules rank by. */
  size: number;
  stiffness: number;
}

const close = (a: number, b: number, rel: number) =>
  Math.abs(a - b) <= rel * Math.max(Math.abs(a), Math.abs(b));

/** Does the catalogue section have the size and the stiffness of the outline in the file? */
function agrees(profile: IfcProfile, g: SteelSectionGeometry): boolean {
  if (g.h == null || g.b == null) return false;
  const tol = (v: number) => Math.max(0.002, 0.01 * v);
  if (Math.abs(g.h - profile.h) > tol(profile.h)) return false;
  if (Math.abs(g.b - profile.b) > tol(profile.b)) return false;
  const { area } = areaAndCentroid(profile.loops);
  const { ixx, iyy } = secondMoments(profile.loops);
  // Looser than the size: many files draw rolled sections without fillets.
  return (
    close(area, g.area, 0.06) &&
    close(ixx, g.i_z, 0.08) &&
    close(iyy, g.i_y, 0.08)
  );
}

const computed = new WeakMap<
  IfcProfile,
  { patch: SectionPatch; commands: ShapeCommand[] } | null
>();

function fromOutline(profile: IfcProfile) {
  const known = computed.get(profile);
  if (known !== undefined) return known;
  // Profile X × Y points along the member and so does section y × z, with
  // section y on profile Y (the depth): that puts section z on −X.
  const commands: ShapeCommand[] = [];
  for (const loop of profile.loops) {
    loop.forEach((p, i) =>
      commands.push({
        command: i === 0 ? "moveTo" : "lineTo",
        y: p[1],
        z: -p[0],
      }),
    );
    commands.push({ command: "closePath" });
  }
  let out: { patch: SectionPatch; commands: ShapeCommand[] } | null = null;
  try {
    const patch = toSectionPatch(computeFull(commands).props, commands);
    if (patch.area > 0 && patch.j > 0) out = { patch, commands };
  } catch {
    out = null;
  }
  computed.set(profile, out);
  return out;
}

const mm = (v: number) => Math.round(v * 1000);

export function resolveSection(
  profile: IfcProfile,
  lookup: CatalogueLookup,
  override?: string,
): ResolvedSection {
  const size = Math.max(profile.h, profile.b);
  const fromCatalogue = (
    source: SectionSource,
    hit: { name: string; geometry: SteelSectionGeometry },
  ): ResolvedSection => ({
    source,
    name: hit.name,
    sizeDiffers: false,
    geometry: hit.geometry,
    patch: null,
    commands: null,
    ec3: null,
    size,
    stiffness: Math.max(hit.geometry.i_y, hit.geometry.i_z),
  });

  const picked = override ? lookup(override) : null;
  if (picked) return fromCatalogue("override", picked);

  let name = profile.name;
  let sizeDiffers = false;
  let ec3: SteelSectionGeometry["ec3"] | null = null;
  for (const candidate of sectionNameCandidates(profile.name)) {
    const hit = lookup(candidate);
    if (!hit) continue;
    // Many files draw a tube without its corner radii.
    const square = squareCornerTube(hit.name);
    if (
      !agrees(profile, hit.geometry) &&
      !(square && agrees(profile, { ...hit.geometry, ...square }))
    ) {
      sizeDiffers = true;
      continue;
    }
    if (isDoublySymmetricFamily(hit.name))
      return fromCatalogue("catalogue", hit);
    name = hit.name;
    ec3 = hit.geometry.ec3 ?? null;
    sizeDiffers = false;
    break;
  }

  const outline = fromOutline(profile);
  const drawn = `${mm(profile.h)}x${mm(profile.b)}`;
  // A catalogue name on numbers that are not the catalogue's would be read as
  // that section later, so the drawn size goes into the name.
  if (sizeDiffers) name = `${name} (${drawn})`;
  return {
    source: outline ? "outline" : "unmatched",
    name: name || profile.label || `${profile.kind} ${drawn}`,
    sizeDiffers,
    geometry: null,
    patch: outline?.patch ?? null,
    commands: outline?.commands ?? null,
    ec3,
    size,
    stiffness: outline ? Math.max(outline.patch.i_y, outline.patch.i_z) : 0,
  };
}
