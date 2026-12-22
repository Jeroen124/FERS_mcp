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
  /** Which file axis points up. SolidWorks and Inventor parts draw Y up. */
  up: UpAxis;
  /** The catalogue section with the outline's numbers, if any. */
  match?: (profile: IfcProfile) => string | null;
  /** The catalogue section nearest the outline: a name to read it by. */
  near?: (profile: IfcProfile) => string | null;
  /** Take solid round bars in as members (tie rods), not as shafts and pins. */
  roundBars?: boolean;
}

export interface StepFile {
  ents: Entities;
  solids: PlacedSolid[];
}

/** Parses the text once; `extractStep` can then be asked again with another up axis. */
export function loadStep(text: string): StepFile {
  const ents = parsePart21(text);
  return { ents, solids: placedSolids(ents) };
}

export function extractStep(file: StepFile, o: ReadStepOptions): StepExtract {
  const top = o.up === "Y" ? Y_UP : IDENTITY;
  const solids = file.solids.map((s) => {
    const frame = compose(top, s.frame);
    return {
      name: s.name,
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
