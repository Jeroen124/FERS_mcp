// What a tool was asked for and does not have: a section size, a material
// grade, a template, a schema, a field name. The hosted server counts these
// (agentMiss.ts) so the misses show what to add.
//
// A value is kept only when it fits its kind's grammar; anything else counts as
// "(other)". The grammar is there because a section or material name is also
// where a user's own label ends up ("Smith B1", "Kerkstraat 12", "Villa 12"),
// and a label is not ours to keep. A character filter cannot tell the two
// apart, so a word of four letters or more must be one of the words below.

export const MISS_KINDS = [
  "section",
  "material",
  "template",
  "schema",
  "unknown_field",
  "unsupported",
] as const;
export type MissKind = (typeof MISS_KINDS)[number];

export interface Miss {
  kind: MissKind;
  value: string;
}

export const OTHER_MISS = "(other)";

const MAX_LENGTH = 60;

// Left out on purpose: "beam", "column" and the like, which make a label
// ("beam b1") look like a designation.
const DESIGNATION_WORDS = new Set(
  (
    "steel stainless carbon mild aluminium aluminum alloy concrete reinforced " +
    "prestressed timber wood glulam softwood hardwood plywood bamboo masonry " +
    "brick glass composite plastic titanium copper brass bronze cast iron " +
    "grade class astm aisi cfrp gfrp hdpe en din bs iso jis csa aw " +
    "pipe tube tubular angle channel flat round square rectangular rect " +
    "circular hollow solid plate sheet strip rail cable rope wire strand tee " +
    "zed sigma omega section profile castellated cellular welded rolled cold " +
    "formed hot heavy light wide flange narrow equal unequal universal " +
    "parallel taper tapered heaa ipea ipeo ipev ismb ismc"
  ).split(" "),
);

const TEMPLATE_WORDS = new Set([
  ...DESIGNATION_WORDS,
  ...(
    "beam column frame truss portal shed tower bridge warehouse hall building " +
    "house garage carport canopy roof floor slab wall rack racking shelf " +
    "mezzanine platform stair staircase balcony pergola greenhouse scaffold " +
    "mast pole gantry crane tank silo foundation footing pile grid grillage " +
    "arch dome lattice space plane simple simply supported continuous " +
    "cantilever propped fixed pinned braced bracing unbraced sway pitched " +
    "gable mono duo multi single double two three four storey story bay span " +
    "level joist purlin girder rafter lintel deck solar panel wind snow " +
    "seismic load example demo basic warren pratt howe fink vierendeel king " +
    "queen post bowstring scissor"
  ).split(" "),
]);

/**
 * Letters in runs of at most three ("ipe", "ub", "gl") or from the word list,
 * with no more than two unlisted runs: "ipe 331", "ub 457x191x67", "c30/37",
 * "glulam gl24h". What still fits and is no designation is two short tokens
 * and a number ("col 1").
 */
function fits(v: string, words: ReadonlySet<string>): boolean {
  // Five digits in a row is a phone number or an account, not a dimension.
  if (/\d{5}/.test(v) || !/[a-z]/.test(v)) return false;
  const unlisted = (v.match(/[a-z]+/g) ?? []).filter(
    (w) => !words.has(w) && w !== "x",
  );
  if (unlisted.length > 2 || unlisted.some((w) => w.length > 3)) return false;
  // Without a digit, short runs spell a name ("de wit"); one alone is a family.
  return /\d/.test(v) || unlisted.length <= 1;
}

const isDesignation = (v: string) =>
  /^[a-z0-9][a-z0-9 _.,/*-]*$/.test(v) && fits(v, DESIGNATION_WORDS);

const GRAMMAR: Record<MissKind, (v: string) => boolean> = {
  section: isDesignation,
  material: isDesignation,
  template: (v) =>
    v.length <= 40 &&
    /^[a-z0-9]+(?:[ _-][a-z0-9]+){0,2}$/.test(v) &&
    fits(v, TEMPLATE_WORDS),
  schema: (v) =>
    v.length <= 40 && /^[a-z][a-z0-9]*(?:_[a-z0-9]+){0,2}$/.test(v),
  unknown_field: (v) => /^[a-z_][a-z0-9_]*(?:\.[a-z_][a-z0-9_]*)?$/.test(v),
  // An option value: one token, as an enum value is ("thermal", "roller_x").
  unsupported: (v) =>
    v.length <= 24 &&
    !/\d{5}/.test(v) &&
    /^[a-z0-9]+(?:[_-][a-z0-9]+)?$/.test(v),
};

const normalize = (raw: string) =>
  raw.trim().toLowerCase().replace(/\s+/g, " ");

export function cleanMiss(kind: MissKind, raw: unknown): string {
  if (typeof raw !== "string") return OTHER_MISS;
  const v = normalize(raw);
  if (!v || v.length > MAX_LENGTH) return OTHER_MISS;
  return GRAMMAR[kind](v) ? v : OTHER_MISS;
}

export const miss = (kind: MissKind, raw: unknown): Miss => ({
  kind,
  value: cleanMiss(kind, raw),
});

/**
 * A parameter that takes one of a few values and got another: "kind=thermal".
 * The parameter's name is ours, so it is kept even when the value is not.
 */
export const missedOption = (param: string, raw: unknown): Miss => ({
  kind: "unsupported",
  value: `${param}=${cleanMiss("unsupported", raw)}`,
});

/** A thrown error that also says what was missed, for the builders that throw. */
export class MissError extends Error {
  readonly misses: Miss[];
  constructor(message: string, misses: Miss[]) {
    super(message);
    this.name = "MissError";
    this.misses = misses;
  }
}
