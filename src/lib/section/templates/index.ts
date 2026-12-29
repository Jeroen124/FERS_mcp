/**
 * The parametric template registry: what the creator's form is driven by, and
 * the bridge from a picked catalogue name to a real outline.
 *
 * `SECTION_DIMENSIONS` (generated) carries the EN dimensions the shipped
 * `steel_sections.json` deliberately omits — that file stores computed
 * properties only, which is why a library section currently renders in 3D as a
 * plain h×b box: there is no outline to extrude.
 */

import {
  SECTION_DIMENSIONS,
  type SectionDimensions,
  type SectionKind,
} from "~/data/sectionDimensions";
import type { ShapeCommand } from "~/types";

import { normalizeSectionName } from "~/lib/sectionNames";

import {
  createAngleProfile,
  createChannelProfile,
  createChsProfile,
  createIProfile,
  createRectProfile,
  createRhsProfile,
  createRoundProfile,
  createTeeProfile,
} from "./profiles";

export interface TemplateParam {
  key: string;
  label: string;
  /** Millimetres — what the form shows. Converted once, at build time. */
  defaultMm: number;
  minMm: number;
  optional?: boolean;
  /**
   * Left blank, the value follows from the others (any one length unit), and
   * the dimensions leave it out: an RHS's inner radius is then r_out − t.
   */
  auto?: (dims: Readonly<Record<string, number | undefined>>) => number;
}

export interface TemplateDef {
  kind: SectionKind;
  label: string;
  /** Short note on orientation, so the user knows which way h and b run. */
  hint: string;
  params: TemplateParam[];
}

const MM = (
  key: string,
  label: string,
  defaultMm: number,
  minMm = 0.1,
  optional = false,
) => ({ key, label, defaultMm, minMm, optional }) as TemplateParam;

export const TEMPLATES: Record<SectionKind, TemplateDef> = {
  i: {
    kind: "i",
    label: "I / H section",
    hint: "Depth h runs along y; width b along z. Root radius r = 0 gives a welded plate girder.",
    params: [
      MM("h", "Depth h", 300),
      MM("b", "Width b", 150),
      MM("t_w", "Web thickness tw", 7.1),
      MM("t_f", "Flange thickness tf", 10.7),
      MM("r", "Root radius r", 15, 0, true),
    ],
  },
  channel: {
    kind: "channel",
    label: "Channel (U)",
    hint: "Open side faces +z, web on the left.",
    params: [
      MM("h", "Depth h", 200),
      MM("b", "Width b", 80),
      MM("t_w", "Web thickness tw", 6),
      MM("t_f", "Flange thickness tf", 11),
      MM("r", "Root radius r", 12, 0, true),
    ],
  },
  chs: {
    kind: "chs",
    label: "Circular hollow",
    hint: "Outside diameter and wall thickness.",
    params: [
      MM("d", "Outside diameter d", 168.3),
      MM("t", "Wall thickness t", 5),
    ],
  },
  rhs: {
    kind: "rhs",
    label: "Rectangular / square hollow",
    hint: "Set h = b for a square hollow section.",
    params: [
      MM("h", "Depth h", 200),
      MM("b", "Width b", 100),
      MM("t", "Wall thickness t", 8),
      MM("r_out", "Outer corner radius", 0, 0, true),
      { ...MM("r_in", "Inner corner radius", 0, 0, true), auto: innerRadius },
    ],
  },
  angle: {
    kind: "angle",
    label: "Angle (L)",
    hint: "Vertical leg h along y, horizontal leg b along z. Centred on the centroid.",
    params: [
      MM("h", "Leg h", 100),
      MM("b", "Leg b", 100),
      MM("t", "Thickness t", 10),
      MM("r_root", "Root radius", 12, 0, true),
    ],
  },
  rect: {
    kind: "rect",
    label: "Solid rectangle",
    hint: "Depth h along y, width b along z: a timber joist or glulam beam, or a steel flat bar.",
    params: [MM("h", "Depth h", 225), MM("b", "Width b", 75)],
  },
  round: {
    kind: "round",
    label: "Solid circle",
    hint: "A round concrete column or pile, a timber pole or a steel bar.",
    params: [MM("d", "Diameter d", 400)],
  },
  tee: {
    kind: "tee",
    label: "T-section",
    hint: "Flange at the top (+y): a concrete floor beam with its strip of slab, or a steel T. For concrete, b is the effective width of the flange.",
    params: [
      MM("h", "Depth h", 500),
      MM("b", "Flange width b", 1000),
      MM("t_f", "Flange thickness", 150),
      MM("t_w", "Web width", 300),
    ],
  },
};

/** An RHS's inner corner radius: r_in, or left out, the concentric r_out − t. */
export function innerRadius(dims: {
  r_in?: number;
  r_out?: number;
  t?: number;
}): number {
  return dims.r_in ?? Math.max(0, (dims.r_out ?? 0) - (dims.t ?? 0));
}

/** Builds an outline from SI-metre dimensions. */
export function buildFromDimensions(dim: SectionDimensions): ShapeCommand[] {
  switch (dim.kind) {
    case "i":
      return createIProfile({
        h: dim.h!,
        b: dim.b!,
        t_w: dim.t_w!,
        t_f: dim.t_f!,
        r: dim.r ?? 0,
      });
    case "channel":
      return createChannelProfile({
        h: dim.h!,
        b: dim.b!,
        t_w: dim.t_w!,
        t_f: dim.t_f!,
        r: dim.r ?? 0,
      });
    case "chs":
      return createChsProfile({ d: dim.d!, t: dim.t! });
    case "rhs":
      return createRhsProfile({
        h: dim.h!,
        b: dim.b!,
        t: dim.t!,
        r_out: dim.r_out ?? 0,
        r_in: dim.r_in,
      });
    case "angle":
      return createAngleProfile({
        h: dim.h!,
        b: dim.b!,
        t: dim.t!,
        r_root: dim.r_root ?? 0,
        r_toe: dim.r_toe ?? 0,
      });
    case "rect":
      return createRectProfile({ h: dim.h!, b: dim.b! });
    case "round":
      return createRoundProfile({ d: dim.d! });
    case "tee":
      return createTeeProfile({
        h: dim.h!,
        b: dim.b!,
        t_f: dim.t_f!,
        t_w: dim.t_w!,
      });
    default:
      throw new Error(`Unknown section kind: ${String(dim.kind)}`);
  }
}

const DIM_INDEX: Map<string, SectionDimensions> = new Map(
  Object.entries(SECTION_DIMENSIONS).map(([name, dim]) => [
    normalizeSectionName(name),
    dim,
  ]),
);

/**
 * Catalogue dimensions for a section name, tolerant of the library's
 * inconsistent spacing (`IPE400` vs `CHS 114.3x3.6`) via the same
 * normalisation the picker uses.
 */
export function catalogueDimensions(name: string): SectionDimensions | null {
  return DIM_INDEX.get(normalizeSectionName(name)) ?? null;
}

/** Outline for a catalogue section, or null if it has no known dimensions. */
export function buildFromCatalogueName(name: string): ShapeCommand[] | null {
  const dim = catalogueDimensions(name);
  return dim ? buildFromDimensions(dim) : null;
}

export { SECTION_DIMENSIONS };
export type { SectionDimensions, SectionKind };
