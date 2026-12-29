// import_step's words and its argument checks: what the core needs to list the
// tool and refuse a bad call before the host reads anything. The reading and
// conversion are mcpStep.ts, on the host's side.

import { IMPORT_ASSUMED, precheckImportOptions } from "~/lib/mcpIfc";
import type { UpAxis } from "~/lib/step/types";

const STEP_WHAT =
  "(AP203, AP214 or AP242, as SolidWorks, Inventor, Fusion or another CAD program exports a weldment or a machine frame)";

const STEP_RETURNS =
  "Returns a model_ref handle for solve_model and the authoring tools, with an import report: members, nodes, supports, what was assumed, moved and left out, and the welded groups. It builds the model only: solve_model calculates it. Parasolid (.x_t), IFC (use import_ifc) and drawings are not STEP.";

const STEP_READ_ASSUMED = `READ: straight solids of one section (tubes, beams, angles, channels, flats) become members, with the section from the end face's exact outline, matched to the library where the size agrees. Plates, lugs, bolts, curved and tapered parts are left out and counted. Units become m and N, the model is moved to the origin.

ASSUMED, unless the options say otherwise: Y is up in the file, or Z in one from Claude's 3D Builds (else set up_axis); welded joints: members stay on their drawn lines, joined where they touch or within 5 mm, with rigid offsets where axes miss; the lowest ends hinged; parts the import leaves out that join two welded groups become rigid links. ${IMPORT_ASSUMED}`;

/** The local server's import_step: a file on this computer. */
export const importStepToolDoc = (maxMb: number) =>
  `Read a STEP file ${STEP_WHAT} from this computer and turn it into a FERS model. The file is read on this machine, up to ${maxMb} MB, and sent nowhere. ${STEP_RETURNS}

${STEP_READ_ASSUMED}`;

/** The hosted server's import_step: the file comes from the chat, not from a path. */
export const importStepFileToolDoc = (maxMb: number) =>
  `Turn a STEP file the user attached in this chat ${STEP_WHAT} into a FERS model. Pass the attached file as \`file\`; the chat sends it to FERS (ferscloud.com), which reads it and deletes it. Files up to ${maxMb} MB. ${STEP_RETURNS}

${STEP_READ_ASSUMED}`;

export interface ImportStepArgs {
  up_axis?: unknown;
  round_bars?: unknown;
  welded?: unknown;
  base_support?: unknown;
  gap_mm?: unknown;
  exclude_profiles?: unknown;
  sections?: unknown;
}

/** The read options, which the host needs before it reads the file. */
export function stepReadOptions(
  args: ImportStepArgs,
):
  | { ok: true; up?: UpAxis; roundBars: boolean }
  | { ok: false; error: string } {
  const raw =
    typeof args.up_axis === "string" ? args.up_axis.trim().toUpperCase() : "";
  if (raw && raw !== "Y" && raw !== "Z")
    return {
      ok: false,
      error: `up_axis must be "Y" (SolidWorks, Inventor) or "Z"; got "${String(args.up_axis)}".`,
    };
  return {
    ok: true,
    up: raw === "Y" || raw === "Z" ? raw : undefined,
    roundBars: args.round_bars === true || args.round_bars === "true",
  };
}

const isFlag = (v: unknown) =>
  v == null ||
  v === "" ||
  typeof v === "boolean" ||
  v === "true" ||
  v === "false";

/** As precheckImportOptions, for import_step's own options. */
export function precheckStepOptions(args: ImportStepArgs): string | null {
  const how = stepReadOptions(args);
  if (!how.ok) return how.error;
  for (const field of ["welded", "round_bars"] as const)
    if (!isFlag(args[field])) return `${field} must be true or false.`;
  return precheckImportOptions({
    base_support: args.base_support,
    gap_mm: args.gap_mm,
    exclude_profiles: args.exclude_profiles,
    sections: args.sections,
  });
}
