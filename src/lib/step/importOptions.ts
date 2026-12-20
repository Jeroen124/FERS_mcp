// The converter's options for a STEP file. A machine frame is welded: members
// stay as drawn, joined where the solids touch or within 5 mm, braces rigid,
// short tubes kept. Its welded groups are joined by bolts, pins and bearings
// the import leaves out: rigid members stand in for them, and a group they do
// not reach comes in all the same, to be connected.

import { DEFAULT_IMPORT_OPTIONS, type ImportOptions } from "~/lib/ifc/types";

export const WELDED_FRAME: Partial<ImportOptions> = {
  weldedFrame: true,
  gap: 0.005,
  braceReach: 0,
  braces: "rigid",
  minLength: 0,
};

/** What an IFC import does: close ends meet, braces reach the joints they aim at. */
export const BUILDING_RULES: Partial<ImportOptions> = {
  weldedFrame: false,
  gap: DEFAULT_IMPORT_OPTIONS.gap,
  braceReach: DEFAULT_IMPORT_OPTIONS.braceReach,
  braces: DEFAULT_IMPORT_OPTIONS.braces,
  minLength: DEFAULT_IMPORT_OPTIONS.minLength,
};

export const STEP_OPTIONS: ImportOptions = {
  ...DEFAULT_IMPORT_OPTIONS,
  ...WELDED_FRAME,
  joinThroughParts: true,
  dropUnsupportedParts: false,
};
