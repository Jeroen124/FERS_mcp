// src/lib/beamParamAliases.ts
// Forgiving parameter names and values for the beam tools (MCP
// check_beam/create_beam and their REST twins). LLM callers guess names like
// `span` or `load_kN_per_m` and values like "S355"; instead of failing (or
// worse, silently substituting a default), map common aliases onto the
// canonical parameters and reject ambiguous or unrecognized values with an
// explanatory error. Keys of every canonical param in a table are matched
// case-insensitively; unrecognized keys pass through untouched (so e.g.
// `idempotency_key` survives).
//
// Over MCP only aliases declared in the tool's Zod shape reach the handler
// (mcp-core/unknownArguments.ts refuses the rest, naming the parameter this
// table gives) — declare the curated set there and keep this table as the
// single place that resolves them. REST bodies are not
// stripped, so REST callers get the full table. Error messages that list
// aliases must list only the aliases usable on that transport (see
// requiredParamError).

import { miss, missedOption, type Miss } from "./mcp-core/miss";

export type AliasTable = Readonly<Record<string, readonly string[]>>;

export const CHECK_BEAM_ALIASES: AliasTable = {
  span_m: ["span", "length", "beam_length", "span_length"],
  section: ["section_name", "profile"],
  material: ["steel_grade", "grade"],
  support: [],
  udl: ["load_kn_per_m", "uniform_load", "distributed_load", "line_load"],
  point_load: ["point_load_kn", "concentrated_load"],
  point_position: [
    "point_position_frac",
    "load_position",
    "load_position_frac",
    "position_frac",
  ],
  uls_factor: ["load_factor"],
  restrained: ["laterally_restrained", "lateral_restraint"],
  dead_load: ["permanent_load", "dead_udl"],
  load_duration: ["duration", "load_duration_class"],
  psi_2: ["psi2"],
  bottom_bars: ["bottom_reinforcement", "tension_bars", "bottom"],
  top_bars: ["top_reinforcement", "compression_bars", "top"],
  links: ["stirrups", "shear_links"],
  cover: ["cover_mm", "concrete_cover"],
};

// Load-name vocabulary for create_beam: distributed-load names and point-load
// names both target the single `load_kn` magnitude; normalizeCreateBeamParams
// infers/validates `load_type` from which name was used so a point load can't
// silently become a UDL (or vice versa).
const CREATE_UDL_KEYS = new Set([
  "udl",
  "load_kn_per_m",
  "uniform_load",
  "distributed_load",
  "line_load",
]);
const CREATE_POINT_KEYS = new Set([
  "point_load",
  "point_load_kn",
  "concentrated_load",
]);

export const CREATE_BEAM_ALIASES: AliasTable = {
  span_m: ["span", "length", "beam_length", "span_length"],
  section: ["section_name", "profile"],
  material: ["steel_grade", "grade"],
  support: [],
  load_type: [],
  load_kn: ["load", ...CREATE_UDL_KEYS, ...CREATE_POINT_KEYS],
  load_position_frac: ["load_position", "position_frac", "point_position"],
  height_mm: ["depth_mm", "h_mm"],
  width_mm: ["b_mm"],
};

export type AliasResolution =
  | { ok: true; params: Record<string, unknown> }
  | { ok: false; error: string };

// Conflict comparison: String() would collapse any two objects to
// "[object Object]", silently deduplicating genuinely different values.
const valueKey = (v: unknown): string =>
  typeof v === "object" && v !== null ? JSON.stringify(v) : String(v);

/**
 * Map raw caller params onto canonical names: keys are lowercased, aliases
 * resolve via `table`, null/undefined values are ignored, and unrecognized
 * keys pass through unchanged. Two keys resolving to the same canonical param
 * with distinct values (6 vs "6" is fine) is a hard error — silently picking
 * one would be dangerous for engineering inputs.
 */
export function resolveBeamParams(
  raw: Record<string, unknown>,
  table: AliasTable,
): AliasResolution {
  const toCanonical: Record<string, string> = {};
  for (const [canonical, aliases] of Object.entries(table)) {
    toCanonical[canonical.toLowerCase()] = canonical;
    for (const a of aliases) toCanonical[a] = canonical;
  }

  const params: Record<string, unknown> = {};
  const sources: Record<string, { key: string; value: unknown }> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value == null) continue;
    const canonical = toCanonical[key.toLowerCase()];
    if (!canonical) {
      params[key] = value;
      continue;
    }
    const prev = sources[canonical];
    if (prev && valueKey(prev.value) !== valueKey(value)) {
      return {
        ok: false,
        error: `Conflicting values for ${canonical}: received ${prev.key}=${valueKey(
          prev.value,
        )} and ${key}=${valueKey(value)}. Provide only one (${canonical} preferred).`,
      };
    }
    // On equal duplicates prefer the canonically-named key's value.
    if (!prev || key.toLowerCase() === canonical.toLowerCase()) {
      sources[canonical] = { key, value };
      params[canonical] = value;
    }
  }
  return { ok: true, params };
}

/**
 * create_beam-specific resolution: alias mapping plus load_type inference.
 * A point-load-named key (point_load, concentrated_load) implies
 * load_type "point"; a distributed-load-named key combined with an explicit
 * load_type "point" (or vice versa) is an error rather than a silent
 * reinterpretation of the magnitude's unit (kN/m vs kN).
 */
export function normalizeCreateBeamParams(
  raw: Record<string, unknown>,
): AliasResolution {
  const r = resolveBeamParams(raw, CREATE_BEAM_ALIASES);
  if (!r.ok) return r;
  const usedKeys = Object.entries(raw)
    .filter(([, v]) => v != null)
    .map(([k]) => k.toLowerCase());
  const hasPointName = usedKeys.some((k) => CREATE_POINT_KEYS.has(k));
  const hasUdlName = usedKeys.some((k) => CREATE_UDL_KEYS.has(k));
  // Normalize exactly like resolveEnumValue does, so "udl " or "UDL" can't
  // slip past the conflict check below and get silently overwritten.
  const loadType =
    typeof r.params.load_type === "string"
      ? normalizeEnumString(r.params.load_type)
      : undefined;
  if (hasPointName && hasUdlName) {
    return {
      ok: false,
      error:
        "Both a distributed-load name (udl/uniform_load) and a point-load name (point_load) were given. Provide one load value: `udl` in kN/m or `point_load` in kN.",
    };
  }
  if (hasPointName) {
    if (loadType === "udl") {
      return {
        ok: false,
        error:
          "point_load was given but load_type is 'udl'. Use `udl` (kN/m) for a distributed load, or drop load_type to apply a point load.",
      };
    }
    // Infer only when load_type is absent; an unrecognized explicit value is
    // left in place for the handler's enum validation to reject.
    if (loadType == null) r.params.load_type = "point";
  } else if (hasUdlName && loadType === "point") {
    return {
      ok: false,
      error:
        "A distributed-load parameter (udl/uniform_load/load_kN_per_m, kN/m) was given but load_type is 'point'. Use `point_load` or `load_kn` (kN) for a point load.",
    };
  }
  return r;
}

/**
 * "span_m is required (beam span in metres, > 0). Also accepted: span, …"
 * Pass only the aliases that actually work on the caller's transport: the
 * full table entry for REST, the zod-declared subset for MCP (which refuses
 * the others, so advertising them would send the client into a futile retry).
 */
export function requiredParamError(
  canonical: string,
  aliases: readonly string[],
  hint: string,
): string {
  const also =
    aliases.length > 0 ? ` Also accepted: ${aliases.join(", ")}.` : "";
  return `${canonical} is required (${hint}).${also}`;
}

/**
 * true/"true" → true, false/"false" → false, anything else → undefined.
 * Never use z.coerce.boolean() for this — it coerces "false" to true.
 */
export function coerceBool(v: unknown): boolean | undefined {
  if (v === true || v === "true") return true;
  if (v === false || v === "false") return false;
  return undefined;
}

// ── Value normalization ──────────────────────────────────────────────────────
// Alias-resolving the KEY and then silently discarding an unrecognized VALUE
// (material: "S355" → default steel_S235) would defeat the whole point, so
// values of enum-like params are normalized too, and unrecognized values are
// hard errors that list what is accepted.

const squash = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Shared enum-value normalization: trim, lowercase, spaces/hyphens → "_". */
const normalizeEnumString = (s: string): string =>
  s
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");

const MATERIAL_VALUE_ALIASES: Readonly<Record<string, string>> = {
  s235: "steel_S235",
  steels235: "steel_S235",
  steel235: "steel_S235",
  s275: "steel_S275",
  steels275: "steel_S275",
  steel275: "steel_S275",
  s355: "steel_S355",
  steels355: "steel_S355",
  steel355: "steel_S355",
  s460: "steel_S460",
  steels460: "steel_S460",
  steel460: "steel_S460",
  // ASTM grades: "A992", "ASTM A992", "A572 Gr 50", "A500 Grade C"
  a992: "steel_A992",
  astma992: "steel_A992",
  steela992: "steel_A992",
  a572: "steel_A572_50",
  a572gr50: "steel_A572_50",
  a572grade50: "steel_A572_50",
  astma572gr50: "steel_A572_50",
  steela572gr50: "steel_A572_50",
  a36: "steel_A36",
  astma36: "steel_A36",
  steela36: "steel_A36",
  a500: "steel_A500C_rect",
  a500c: "steel_A500C_rect",
  a500grc: "steel_A500C_rect",
  a500gradec: "steel_A500C_rect",
  steela500grcrecthss: "steel_A500C_rect",
  a500grcround: "steel_A500C_round",
  steela500grcroundhss: "steel_A500C_round",
  a53: "steel_A53B",
  a53b: "steel_A53B",
  a53grb: "steel_A53B",
  steela53grb: "steel_A53B",
  aluminium6061: "aluminium_6061",
  aluminum6061: "aluminium_6061",
  al6061: "aluminium_6061",
  concretec30: "concrete_C30",
  c30: "concrete_C30",
  // The names list_materials shows: "Aluminium 6061-T6", "Concrete C30/37".
  aluminium6061t6: "aluminium_6061",
  aluminum6061t6: "aluminium_6061",
  concretec3037: "concrete_C30",
  c3037: "concrete_C30",
  concretec20: "concrete_C20",
  c20: "concrete_C20",
  concretec2025: "concrete_C20",
  c2025: "concrete_C20",
  concretec25: "concrete_C25",
  c25: "concrete_C25",
  concretec2530: "concrete_C25",
  c2530: "concrete_C25",
  concretec35: "concrete_C35",
  c35: "concrete_C35",
  concretec3545: "concrete_C35",
  c3545: "concrete_C35",
  concretec40: "concrete_C40",
  c40: "concrete_C40",
  concretec4050: "concrete_C40",
  c4050: "concrete_C40",
  concretec45: "concrete_C45",
  c45: "concrete_C45",
  concretec4555: "concrete_C45",
  c4555: "concrete_C45",
  concretec50: "concrete_C50",
  c50: "concrete_C50",
  concretec5060: "concrete_C50",
  c5060: "concrete_C50",
  "3000psi": "concrete_3000psi",
  "4000psi": "concrete_4000psi",
  "5000psi": "concrete_5000psi",
  "6000psi": "concrete_6000psi",
  "8000psi": "concrete_8000psi",
  c16: "timber_C16",
  timberc16: "timber_C16",
  c24: "timber_C24",
  timberc24: "timber_C24",
  timber: "timber_C24",
  wood: "timber_C24",
  gl24h: "glulam_GL24h",
  glulamgl24h: "glulam_GL24h",
  glulam: "glulam_GL24h",
  gl28h: "glulam_GL28h",
  glulamgl28h: "glulam_GL28h",
};

/** Timber or concrete reaches a tool that checks steel: say so instead of "unknown". */
const isTimberPreset = (key: string): boolean =>
  key.startsWith("timber_") || key.startsWith("glulam_");
const isConcretePreset = (key: string): boolean => key.startsWith("concrete_");

export type ValueResolution =
  | { ok: true; value?: string }
  | { ok: false; error: string; misses: Miss[] };

/** Normalize a material value ("S355", "steel s235") onto an allowed preset. */
export function resolveMaterialValue(
  value: unknown,
  allowed: readonly string[],
): ValueResolution {
  if (value == null || value === "") return { ok: true };
  if (typeof value === "string") {
    const key = squash(value);
    const canonical =
      allowed.find((m) => squash(m) === key) ?? MATERIAL_VALUE_ALIASES[key];
    if (canonical && allowed.includes(canonical)) {
      return { ok: true, value: canonical };
    }
    if (canonical && isTimberPreset(canonical)) {
      return {
        ok: false,
        error: `"${value}" is timber (${canonical}), and this tool checks steel to EN 1993-1-1. For timber, the FERS connector's check_beam checks it to EN 1995-1-1 with a b x h section such as "75x225". Steel accepted here: ${allowed.join(", ")}.`,
        misses: [miss("material", value)],
      };
    }
    if (canonical && isConcretePreset(canonical)) {
      return {
        ok: false,
        error: `"${value}" is concrete (${canonical}), and this tool checks steel to EN 1993-1-1. For reinforced concrete, the FERS connector's check_beam checks it to EN 1992-1-1 with a b x h section such as "300x500" and its bars. Steel accepted here: ${allowed.join(", ")}.`,
        misses: [miss("material", value)],
      };
    }
  }
  return {
    ok: false,
    error: `Unknown material "${String(value)}". Accepted: ${allowed.join(
      ", ",
    )} (shorthand like S235/S355 is recognized).`,
    misses: [miss("material", value)],
  };
}

/** Normalize an enum-like value case-insensitively ("Cantilever", "simply supported"). */
export function resolveEnumValue(
  value: unknown,
  allowed: readonly string[],
  param: string,
): ValueResolution {
  if (value == null || value === "") return { ok: true };
  if (typeof value === "string") {
    const v = normalizeEnumString(value);
    if (allowed.includes(v)) return { ok: true, value: v };
  }
  return {
    ok: false,
    error: `Invalid ${param} "${String(value)}". Accepted: ${allowed.join(", ")}.`,
    misses: [missedOption(param, value)],
  };
}
