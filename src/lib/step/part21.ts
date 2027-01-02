// ISO 10303-21 ("Part 21", the text form of a STEP file): the DATA section as
// records. The reader needs no schema: every entity is its type name and its
// parameter list, and the B-rep reader asks for parameters by position.

export type Param =
  | number
  | string
  | { ref: number }
  | { enum: string }
  /** A typed value such as LENGTH_MEASURE(25.4). */
  | { type: string; args: Param[] }
  | Param[]
  /** $ (unset) */
  | null
  /** * (derived) */
  | "*";

export interface SimpleEntity {
  type: string;
  args: Param[];
}

export interface Entity extends SimpleEntity {
  /**
   * A complex instance, `( A() B(…) C(…) )`, lists its parts in file order;
   * `type` and `args` are then those of the first part. A simple one is its own
   * only part.
   */
  parts: SimpleEntity[];
}

export class Part21Error extends Error {
  constructor(message: string) {
    super(message);
    this.name = "Part21Error";
  }
}

const isRef = (p: Param | undefined): p is { ref: number } =>
  typeof p === "object" && p !== null && !Array.isArray(p) && "ref" in p;
const isEnum = (p: Param | undefined): p is { enum: string } =>
  typeof p === "object" && p !== null && !Array.isArray(p) && "enum" in p;

export const asRef = (p: Param | undefined): number | null =>
  isRef(p) ? p.ref : null;
export const asNumber = (p: Param | undefined): number | null => {
  if (typeof p === "number") return p;
  // A measure written typed: LENGTH_MEASURE(1.) or POSITIVE_LENGTH_MEASURE(…).
  if (p && typeof p === "object" && !Array.isArray(p) && "type" in p)
    return asNumber(p.args[0]);
  return null;
};
export const asString = (p: Param | undefined): string =>
  typeof p === "string" && p !== "*" ? p : "";
export const asEnum = (p: Param | undefined): string | null =>
  isEnum(p) ? p.enum : null;
export const asBool = (p: Param | undefined): boolean => asEnum(p) !== "F";
export const asList = (p: Param | undefined): Param[] =>
  Array.isArray(p) ? p : [];

/** \X2\00E9\X0\ and the other Part 21 escapes, as far as names need them. */
function decodeString(raw: string): string {
  return raw
    .replace(/''/g, "'")
    .replace(/\\X2\\((?:[0-9A-F]{4})+)\\X0\\/gi, (_, hex: string) =>
      String.fromCharCode(
        ...(hex.match(/.{4}/g) ?? []).map((h) => parseInt(h, 16)),
      ),
    )
    .replace(/\\X\\([0-9A-F]{2})/gi, (_, h: string) =>
      String.fromCharCode(parseInt(h, 16)),
    )
    .replace(/\\\\/g, "\\");
}

/** Where the records begin: a name or a remark in the header can say DATA as well. */
function startOfData(text: string): number {
  const opens = /\s*(?:\([^;]{0,300}?\)\s*)?;/y;
  // A loose apostrophe in a name turns what is in names around: then without that.
  for (const word of [/\bDATA\b|'|\/\*/g, /\bDATA\b|\/\*/g, /\bDATA\b/g])
    for (let found; (found = word.exec(text)); ) {
      if (found[0] !== "DATA") {
        const close = found[0] === "'" ? "'" : "*/";
        const end = text.indexOf(close, word.lastIndex);
        if (end < 0) break;
        word.lastIndex = end + close.length;
        continue;
      }
      opens.lastIndex = word.lastIndex;
      if (opens.test(text)) return opens.lastIndex;
    }
  throw new Part21Error("no DATA section");
}

/**
 * Every record of the DATA section, by id. Throws a Part21Error when the text
 * is not a Part 21 file at all; a single record it cannot read is skipped.
 */
export function parsePart21(text: string): Map<number, Entity> {
  if (!/^\s*ISO-10303-21\s*;/.test(text))
    throw new Part21Error("not an ISO-10303-21 file");

  const out = new Map<number, Entity>();
  const n = text.length;
  let i = startOfData(text);
  const lineEnd = /;\r?\n/g;

  const skipSpace = () => {
    for (;;) {
      const c = text.charCodeAt(i);
      if (c === 32 || c === 10 || c === 13 || c === 9) i++;
      else if (c === 47 && text.charCodeAt(i + 1) === 42) {
        const end = text.indexOf("*/", i + 2);
        i = end < 0 ? n : end + 2;
      } else return;
    }
  };
  const fail = (what: string): never => {
    throw new Part21Error(`${what} at offset ${i}`);
  };

  const readKeyword = () => {
    const start = i;
    while (i < n && /[A-Za-z0-9_!]/.test(text[i]!)) i++;
    return text.slice(start, i).toUpperCase();
  };

  const readParam = (): Param => {
    skipSpace();
    const c = text[i];
    if (c === "#") {
      i++;
      const start = i;
      while (i < n && text.charCodeAt(i) >= 48 && text.charCodeAt(i) <= 57) i++;
      return { ref: Number(text.slice(start, i)) };
    }
    if (c === "'") {
      let j = i + 1;
      for (;;) {
        j = text.indexOf("'", j);
        if (j < 0) fail("open string");
        if (text[j + 1] === "'") j += 2;
        else break;
      }
      const s = decodeString(text.slice(i + 1, j));
      i = j + 1;
      return s;
    }
    if (c === "(") return readList();
    if (c === "$") {
      i++;
      return null;
    }
    if (c === "*") {
      i++;
      return "*";
    }
    if (c === ".") {
      const end = text.indexOf(".", i + 1);
      if (end < 0) fail("open enumeration");
      const e = text.slice(i + 1, end).toUpperCase();
      i = end + 1;
      return { enum: e };
    }
    if (c === '"') {
      // Binary: not used by geometry, kept as its hex text.
      const end = text.indexOf('"', i + 1);
      if (end < 0) fail("open binary");
      const s = text.slice(i + 1, end);
      i = end + 1;
      return s;
    }
    if (c && /[A-Za-z]/.test(c)) {
      const type = readKeyword();
      skipSpace();
      if (text[i] !== "(") fail(`typed parameter ${type} without (`);
      return { type, args: readList() };
    }
    const start = i;
    while (i < n && /[0-9eE+\-.]/.test(text[i]!)) i++;
    if (start === i) fail(`unexpected '${c ?? "end of file"}'`);
    const v = Number(text.slice(start, i));
    if (Number.isNaN(v)) fail(`bad number ${text.slice(start, i)}`);
    return v;
  };

  const readList = (): Param[] => {
    // At "(".
    i++;
    const items: Param[] = [];
    skipSpace();
    if (text[i] === ")") {
      i++;
      return items;
    }
    for (;;) {
      items.push(readParam());
      skipSpace();
      if (text[i] === ",") i++;
      else if (text[i] === ")") {
        i++;
        return items;
      } else fail("expected , or )");
    }
  };

  const readSimple = (): SimpleEntity => {
    skipSpace();
    const type = readKeyword();
    if (!type) fail("expected an entity name");
    skipSpace();
    if (text[i] !== "(") fail(`${type} without (`);
    return { type, args: readList() };
  };

  for (;;) {
    skipSpace();
    if (i >= n) break;
    if (text.startsWith("ENDSEC", i)) break;
    if (text[i] !== "#") fail("expected #id");
    i++;
    const start = i;
    while (i < n && /[0-9]/.test(text[i]!)) i++;
    const id = Number(text.slice(start, i));
    skipSpace();
    if (text[i] !== "=") fail("expected =");
    i++;
    skipSpace();
    const recordStart = i;
    try {
      let parts: SimpleEntity[];
      if (text[i] === "(") {
        i++;
        parts = [];
        skipSpace();
        while (text[i] !== ")") {
          parts.push(readSimple());
          skipSpace();
        }
        i++;
      } else parts = [readSimple()];
      skipSpace();
      if (text[i] !== ";") fail("expected ;");
      i++;
      out.set(id, { ...parts[0]!, parts });
    } catch (e) {
      // One record the reader does not understand must not lose the file.
      lineEnd.lastIndex = recordStart;
      const end = lineEnd.exec(text);
      if (!end) throw e;
      i = end.index + 1;
    }
  }
  return out;
}

/** The named part of a complex instance, or the entity itself when that is its type. */
export function part(
  entity: Entity | undefined,
  type: string,
): SimpleEntity | null {
  return entity?.parts.find((p) => p.type === type) ?? null;
}
