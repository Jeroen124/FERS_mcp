// import_step's reach into this machine: a path in, the converted model out.
// FERS's own STEP reader is plain script, bundled with the server.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { STEP_MAX_BYTES } from "~/lib/limits";
import type { StepImportOutcome } from "~/lib/mcp-core/types";
import { importStepFile } from "~/lib/mcpStep";

export async function readStepFile(
  given: string,
  args: Record<string, unknown>,
): Promise<StepImportOutcome> {
  const file = path.resolve(given.replace(/^~(?=$|[\\/])/, () => os.homedir()));
  const fileName = path.basename(file);

  let size: number;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile())
      return { ok: false, error: `${file} is a folder, not a STEP file.` };
    size = stat.size;
  } catch {
    return {
      ok: false,
      error: `No file at ${file}. Give the full path of a .step or .stp file on this computer.`,
    };
  }
  if (size > STEP_MAX_BYTES)
    return {
      ok: false,
      error: `${fileName} is larger than ${Math.round(STEP_MAX_BYTES / 1e6)} MB, the most the import reads.`,
    };

  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(file);
  } catch (err) {
    return {
      ok: false,
      error: `${file} could not be opened: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return importStepFile(bytes, fileName, args);
}
