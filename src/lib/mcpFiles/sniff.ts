// What a model file's first bytes say it is. IFC and STEP are both ISO 10303-21
// ("Part 21") files; only the schema line tells them apart. Used by the hosted
// connector and the local one alike.

// A header section holds a few lines; some exporters write long descriptions.
const HEADER_BYTES = 65_536;

/**
 * What the first bytes say: a STEP physical file, and whether its schema is
 * IFC. "part21": a STEP physical file whose schema line did not show in the
 * part read; either reader may try it.
 */
export function sniff(bytes: Uint8Array): "ifc" | "step" | "part21" | "other" {
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const head = new TextDecoder("latin1").decode(
    bytes.subarray(bom ? 3 : 0, HEADER_BYTES),
  );
  if (!/^\s*ISO-10303-21\s*;/.test(head)) return "other";
  const schema = /FILE_SCHEMA\s*\(\s*\(\s*'([^']*)'/i.exec(head)?.[1];
  if (schema === undefined) return "part21";
  return /^IFC/i.test(schema.trim()) ? "ifc" : "step";
}
