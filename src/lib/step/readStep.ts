// A STEP file's text → the IFC converter's input, plus every solid with what
// became of it. Runs in the STEP worker; no WASM, no CAD kernel.

import type { IfcProfile } from "~/lib/ifc/types";

import {
  compose,
  IDENTITY,
  placedSolids,
  type Entities,
  type Frame,
  type PlacedSolid,
} from "./assembly";
import { bodyPoints, readBody } from "./brep";
import { parsePart21 } from "./part21";
import { solidsToExtract, type StepExtract } from "./solids";

import type { UpAxis } from "./types";

export type { UpAxis };

/** File Y up → extract Z up: a quarter turn about X. */
const Y_UP: Frame = { o: [0, 0, 0], x: [1, 0, 0], y: [0, 0, 1], z: [0, -1, 0] };

export interface ReadStepOptions {
  /**
   * Which file axis points up. Without it, the way the file's program draws,
   * else Y, as SolidWorks and Inventor parts do.
   */
  up?: UpAxis;
  /** The catalogue section with the outline's numbers, if any. */
  match?: (profile: IfcProfile) => string | null;
  /** The catalogue section nearest the outline: a name to read it by. */
  near?: (profile: IfcProfile) => string | null;
  /** Take solid round bars in as members (tie rods), not as shafts and pins. */
  roundBars?: boolean;
}

/**
 * The up axis of a program that always draws the same way, by the name it signs
 * the header with; null for any other. Claude's 3D Builds signs as ShapeKit.
 */
export const writerUpAxis = (text: string): UpAxis | null =>
  /\bShapeKit\b/.test(text.slice(0, 4096)) ? "Z" : null;

export interface StepFile {
  /** See writerUpAxis. */
  writerUp: UpAxis | null;
  ents: Entities;
  solids: PlacedSolid[];
}

/** Parses the text once; `extractStep` can then be asked again with another up axis. */
export function loadStep(text: string): StepFile {
  const ents = parsePart21(text);
  return { writerUp: writerUpAxis(text), ents, solids: placedSolids(ents) };
}

/** The file does not say which unit it is drawn in, and is read as millimetres. */
export const isUnitAssumed = (file: StepFile): boolean =>
  file.solids.some((s) => s.unitAssumed);

export const upAxisOf = (file: StepFile, asked?: UpAxis): UpAxis =>
  asked ?? file.writerUp ?? "Y";

export function extractStep(file: StepFile, o: ReadStepOptions): StepExtract {
  const top = upAxisOf(file, o.up) === "Y" ? Y_UP : IDENTITY;
  const solids = file.solids.map((s) => {
    const frame = compose(top, s.frame);
    return {
      name: s.name,
      material: s.material,
      read: readBody(file.ents, s.id, frame, s.scale),
      points: () => bodyPoints(file.ents, s.id, frame, s.scale),
      corners: () => bodyPoints(file.ents, s.id, frame, s.scale, false),
    };
  });
  // Geometry is in metres from here on.
  return solidsToExtract(solids, {
    scale: 1,
    match: o.match,
    near: o.near,
    roundBars: o.roundBars,
  });
}

export const readStep = (text: string, o: ReadStepOptions): StepExtract =>
  extractStep(loadStep(text), o);
