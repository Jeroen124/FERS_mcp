// import_ifc's reach into this machine: a path in, the file's bars out. The
// parser (web-ifc) is a dependency of the published package, installed beside
// the bundle rather than inside it: it finds its .wasm next to its own entry.
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { loadWebIfcNode } from "~/lib/ifc/loadWebIfcNode";
import { readIfc, type IfcSource } from "~/lib/ifc/readIfc";
import { IFC_MAX_BYTES } from "~/lib/limits";
import type { IfcFileOutcome } from "~/lib/mcp-core/types";

export async function readIfcFile(given: string): Promise<IfcFileOutcome> {
  const file = path.resolve(given.replace(/^~(?=$|[\\/])/, () => os.homedir()));
  const fileName = path.basename(file);

  let size: number;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile())
      return { ok: false, error: `${file} is a folder, not an IFC file.` };
    size = stat.size;
  } catch {
    return {
      ok: false,
      error: `No file at ${file}. Give the full path of an .ifc file on this computer.`,
    };
  }
  if (size > IFC_MAX_BYTES)
    return {
      ok: false,
      error: `${fileName} is larger than ${Math.round(IFC_MAX_BYTES / 1e6)} MB, the most the import reads.`,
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

  let parser: IfcSource;
  try {
    parser = await loadWebIfcNode();
  } catch (err) {
    console.error("[fers-mcp] the IFC reader did not load:", err);
    return {
      ok: false,
      error:
        "The IFC reader (the web-ifc package) could not be loaded on this machine. Reinstalling @ferscloud/fers-mcp puts it back.",
    };
  }
  try {
    return { ok: true, fileName, extract: readIfc(parser, bytes) };
  } catch {
    // Not the parser's own message: it can quote the file, and this may be any file.
    return {
      ok: false,
      error: `${fileName} could not be read as IFC. The import reads IFC2x3 and IFC4 files (.ifc).`,
    };
  }
}
