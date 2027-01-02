// src/lib/mcp-modelBuilders.ts
// ─────────────────────────────────────────────────────────────────────────────
// Pure generators that emit solver-ready FERS model JSON (schema_version 1) for
// the create_beam / create_frame MCP tools. Cross-sections are solid rectangles
// with analytically-computed properties (area, i_y, i_z, J), and every field
// matches the cloud model schema, so the output is valid and immediately
// solvable. Cross-sections are named library sections (from the exported steel
// library) or solid rectangles. All lengths are metres, forces newtons, moduli
// pascals (SI base).
// ─────────────────────────────────────────────────────────────────────────────

import { miss, MissError, type Miss } from "./mcp-core/miss";
import { resolveMaterialValue } from "./beamParamAliases";
import {
  classInName,
  onlyGuessed,
  ownKind,
  strengthInName,
  type OwnValues,
  type Strength,
} from "./ownMaterial";
import { idRanges } from "./idRanges";
import { SOLID_BAR_CURVES } from "./section/ec3Classification";
import { reinforcementOfLayout } from "./section/reinforcement";
import { usBarInches } from "./section/usBars";
import { getSteelSection, type SteelSectionGeometry } from "./steelSections";
import { libraryProfile } from "./section/profile";
import { isSteelLike } from "./materialFamily";
import type {
  LoadDuration,
  MaterialFamily,
  SectionReinforcement,
} from "~/types";
import type FERS from "~/types/extendedFERS";
import { describeSolids } from "./solidWords";
import { solveAssumptions } from "./solveAssumptions";
import { expansionPerCelsius } from "./thermalExpansion";

export type MaterialPreset =
  | "steel_S235"
  | "steel_S275"
  | "steel_S355"
  | "steel_S460"
  | "steel_A992"
  | "steel_A572_50"
  | "steel_A36"
  | "steel_A500C_rect"
  | "steel_A500C_round"
  | "steel_A53B"
  | "aluminium_6061"
  | "concrete_C20"
  | "concrete_C25"
  | "concrete_C30"
  | "concrete_C35"
  | "concrete_C40"
  | "concrete_C45"
  | "concrete_C50"
  | "concrete_3000psi"
  | "concrete_4000psi"
  | "concrete_5000psi"
  | "concrete_6000psi"
  | "concrete_8000psi"
  | "timber_C16"
  | "timber_C24"
  | "glulam_GL24h"
  | "glulam_GL28h";

interface MaterialProps {
  name: string;
  e_mod: number;
  g_mod: number;
  density: number;
  yield_stress: number;
  /** F_u, which the AISC 360 check's tension rupture reads. */
  ultimate_stress?: number;
  family: MaterialFamily;
  /** Per °C, where it is not the usual one of the family. */
  thermal_expansion?: number;
  /** EN 338 / EN 14080 class: the strengths the EN 1995 check reads. */
  timber?: { strength_class: string };
  /** For the EN 1992 check its Table 3.1 class or f_ck, for the ACI 318 one its f'c. */
  concrete?: { strength_class?: string; f_ck?: number; fc_prime?: number };
}

const PSI = 6894.757293168361;

/** Normal-weight concrete by f'c: E_c = 57,000·√f'c (ACI 318-19 §19.2.2.1), G = E_c/2.4, 150 lb/ft³ with its bars. */
const psiConcrete = (psi: number): MaterialProps => {
  const e_mod = 57_000 * Math.sqrt(psi) * PSI;
  return {
    name: `Concrete ${psi} psi`,
    e_mod,
    g_mod: e_mod / 2.4,
    density: 150 * 16.018463373960138,
    yield_stress: psi * PSI,
    family: "Concrete",
    concrete: { fc_prime: psi * PSI },
  };
};

const MATERIALS: Record<MaterialPreset, MaterialProps> = {
  steel_S235: {
    name: "Steel S235",
    e_mod: 210e9,
    g_mod: 81e9,
    density: 7850,
    yield_stress: 235e6,
    family: "Steel",
  },
  steel_S275: {
    name: "Steel S275",
    e_mod: 210e9,
    g_mod: 81e9,
    density: 7850,
    yield_stress: 275e6,
    family: "Steel",
  },
  steel_S355: {
    name: "Steel S355",
    e_mod: 210e9,
    g_mod: 81e9,
    density: 7850,
    yield_stress: 355e6,
    family: "Steel",
  },
  steel_S460: {
    name: "Steel S460",
    e_mod: 210e9,
    g_mod: 81e9,
    density: 7850,
    yield_stress: 460e6,
    family: "Steel",
  },
  // ASTM grades as AISC 360 takes them: E = 29,000 ksi, G = 11,200 ksi,
  // 490 lb/ft³, in SI like every preset.
  steel_A992: {
    name: "Steel A992",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 3.447379e8,
    ultimate_stress: 4.481592e8,
    family: "Steel",
  },
  steel_A572_50: {
    name: "Steel A572 Gr 50",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 3.447379e8,
    ultimate_stress: 4.481592e8,
    family: "Steel",
  },
  steel_A36: {
    name: "Steel A36",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 2.482113e8,
    ultimate_stress: 3.998959e8,
    family: "Steel",
  },
  steel_A500C_rect: {
    name: "Steel A500 Gr C (rect HSS)",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 3.447379e8,
    ultimate_stress: 4.27475e8,
    family: "Steel",
  },
  steel_A500C_round: {
    name: "Steel A500 Gr C (round HSS)",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 3.447379e8,
    ultimate_stress: 4.27475e8,
    family: "Steel",
  },
  steel_A53B: {
    name: "Steel A53 Gr B",
    e_mod: 1.99948e11,
    g_mod: 7.722128e10,
    density: 7849.05,
    yield_stress: 2.413165e8,
    ultimate_stress: 4.136854e8,
    family: "Steel",
  },
  aluminium_6061: {
    name: "Aluminium 6061-T6",
    e_mod: 69e9,
    g_mod: 26e9,
    density: 2700,
    yield_stress: 240e6,
    family: "Aluminium",
  },
  // EN 1992-1-1 Table 3.1: E_cm, the secant modulus, G at ν = 0.2, and f_ck as
  // the yield stress. A task that gives 30 GPa passes it as
  // {"preset":"concrete_C30","e_mod_GPa":30}.
  concrete_C20: {
    name: "Concrete C20/25",
    e_mod: 30e9,
    g_mod: 12.5e9,
    density: 2500,
    yield_stress: 20e6,
    family: "Concrete",
    concrete: { strength_class: "C20/25" },
  },
  concrete_C25: {
    name: "Concrete C25/30",
    e_mod: 31e9,
    g_mod: 12.92e9,
    density: 2500,
    yield_stress: 25e6,
    family: "Concrete",
    concrete: { strength_class: "C25/30" },
  },
  concrete_C30: {
    name: "Concrete C30/37",
    e_mod: 33e9,
    g_mod: 13.75e9,
    density: 2500,
    yield_stress: 30e6,
    family: "Concrete",
    concrete: { strength_class: "C30/37" },
  },
  concrete_C35: {
    name: "Concrete C35/45",
    e_mod: 34e9,
    g_mod: 14.17e9,
    density: 2500,
    yield_stress: 35e6,
    family: "Concrete",
    concrete: { strength_class: "C35/45" },
  },
  concrete_C40: {
    name: "Concrete C40/50",
    e_mod: 35e9,
    g_mod: 14.58e9,
    density: 2500,
    yield_stress: 40e6,
    family: "Concrete",
    concrete: { strength_class: "C40/50" },
  },
  concrete_C45: {
    name: "Concrete C45/55",
    e_mod: 36e9,
    g_mod: 15e9,
    density: 2500,
    yield_stress: 45e6,
    family: "Concrete",
    concrete: { strength_class: "C45/55" },
  },
  concrete_C50: {
    name: "Concrete C50/60",
    e_mod: 37e9,
    g_mod: 15.42e9,
    density: 2500,
    yield_stress: 50e6,
    family: "Concrete",
    concrete: { strength_class: "C50/60" },
  },
  concrete_3000psi: psiConcrete(3000),
  concrete_4000psi: psiConcrete(4000),
  concrete_5000psi: psiConcrete(5000),
  concrete_6000psi: psiConcrete(6000),
  concrete_8000psi: psiConcrete(8000),
  // EN 338 / EN 14080 mean stiffness and density. yield_stress is f_m,k, the
  // characteristic bending strength: no built-in check reads it, and the steel
  // check reports a timber member NotChecked.
  timber_C16: {
    name: "Timber C16",
    e_mod: 8.0e9,
    g_mod: 0.5e9,
    density: 370,
    yield_stress: 16e6,
    family: "Timber",
    timber: { strength_class: "C16" },
  },
  timber_C24: {
    name: "Timber C24",
    e_mod: 11.0e9,
    g_mod: 0.69e9,
    density: 420,
    yield_stress: 24e6,
    family: "Timber",
    timber: { strength_class: "C24" },
  },
  glulam_GL24h: {
    name: "Glulam GL24h",
    e_mod: 11.5e9,
    g_mod: 0.65e9,
    density: 420,
    yield_stress: 24e6,
    family: "Timber",
    timber: { strength_class: "GL24h" },
  },
  glulam_GL28h: {
    name: "Glulam GL28h",
    e_mod: 12.6e9,
    g_mod: 0.65e9,
    density: 460,
    yield_stress: 28e6,
    family: "Timber",
    timber: { strength_class: "GL28h" },
  },
};

export function isMaterialPreset(x: string): x is MaterialPreset {
  return x in MATERIALS;
}

/** The named material presets the builders accept, for library/discovery tools. */
export const MATERIAL_PRESETS: Readonly<Record<MaterialPreset, MaterialProps>> =
  MATERIALS;

/** A material of the caller's own values, in SI units. */
export interface CustomMaterial extends MaterialProps {
  /** The preset that filled in the rest, if one did. */
  preset?: MaterialPreset;
}

export type MaterialChoice = MaterialPreset | CustomMaterial;

/** What the next material of a model starts from: this one's preset, or this one. */
export const startOf = (choice: MaterialChoice): MaterialChoice =>
  typeof choice === "string" ? choice : (choice.preset ?? choice);

const propsOf = (choice: MaterialChoice): MaterialProps =>
  typeof choice === "string"
    ? (MATERIALS[choice] ?? MATERIALS.steel_S235)
    : choice;

/** f'c in psi of a US concrete named by it: "4000 psi", "f'c = 4.5 ksi", "concrete_5000psi". */
export function fcPsiOf(text: string): number | null {
  const m =
    /^(?:concrete)?[\s_,:-]*(?:f\s*['’′]?\s*c['’′]?)?[\s_=:]*(\d{1,2}(?:[.,]\d{1,2})?|\d{4,5}|\d{1,2},\d{3})[\s_-]*(psi|ksi)(?:\s+concrete)?$/i.exec(
      text.trim(),
    );
  if (!m) return null;
  const ksi = m[2]!.toLowerCase() === "ksi";
  const psi = ksi
    ? Math.round(Number(m[1]!.replace(",", ".")) * 1000)
    : Number(m[1]!.replace(",", ""));
  return psi >= 2000 && psi <= 20000 ? psi : null;
}

/** The preset of an f'c, or 4,000 psi's with the values of another strength. */
export function psiConcreteChoice(psi: number): MaterialChoice {
  const key = `concrete_${psi}psi`;
  if (key in MATERIALS) return key as MaterialPreset;
  return { preset: "concrete_4000psi", ...psiConcrete(psi) };
}

export function material(id: number, choice: MaterialChoice) {
  const m = propsOf(choice);
  const expansion = m.thermal_expansion ?? expansionPerCelsius(m);
  return {
    id,
    name: m.name,
    e_mod: m.e_mod,
    g_mod: m.g_mod,
    density: m.density,
    yield_stress: m.yield_stress,
    family: m.family,
    ...(expansion ? { thermal_expansion: expansion } : {}),
    ...(m.timber ? { timber: m.timber } : {}),
    ...(m.concrete ? { concrete: m.concrete } : {}),
  };
}

const OTHER_MATERIAL_NOTE =
  'No design check reads it: by its name and values it is no steel, concrete, timber or aluminium. If it is one, name the preset it starts from: {"preset":"concrete_C30","e_mod_GPa":30}. A density or G you left out comes from the tool\'s default material.';

/** What a builder's answer says of each material: its numbers to hold against the task's. */
export function materialRows(materials: Array<Record<string, unknown>>) {
  const digits = (v: number) => Number(v.toPrecision(6));
  const gpa = (pa: unknown) => digits(Number(pa) / 1e9);
  const mpa = (pa: unknown) => digits(Number(pa) / 1e6);
  return materials.map((m) => {
    const { timber, concrete } = m as Partial<MaterialProps>;
    const strength_class = (concrete ?? timber)?.strength_class;
    return {
      id: m.id,
      name: m.name,
      family: m.family,
      e_mod_GPa: gpa(m.e_mod),
      g_mod_GPa: gpa(m.g_mod),
      density: m.density,
      ...(strength_class ? { strength_class } : {}),
      ...(concrete?.f_ck ? { f_ck_MPa: mpa(concrete.f_ck) } : {}),
      ...(concrete?.fc_prime ? { fc_prime_MPa: mpa(concrete.fc_prime) } : {}),
      ...(m.family === "Steel"
        ? { yield_stress_MPa: mpa(m.yield_stress) }
        : {}),
      ...(m.thermal_expansion !==
      expansionPerCelsius(m as unknown as MaterialProps)
        ? { thermal_expansion: m.thermal_expansion }
        : {}),
      ...(m.family === "Other" ? { note: OTHER_MATERIAL_NOTE } : {}),
    };
  });
}

const MATERIAL_KEYS = [
  "preset",
  "e_mod_GPa",
  "g_mod_GPa",
  "poisson_ratio",
  "density",
  "yield_stress_MPa",
  "thermal_expansion",
  "name",
];

export type MaterialArg =
  | { ok: true; value?: MaterialChoice }
  | { ok: false; error: string; misses: Miss[] };

/** What fills in the numbers a family of its own leaves out. */
const FILLED_FROM = {
  Steel: "steel_S235",
  Aluminium: "aluminium_6061",
  Concrete: "concrete_C30",
  Timber: "timber_C24",
} as const satisfies Partial<Record<MaterialFamily, MaterialPreset>>;

/** The preset a grade or a class stands for: "S275", "Concrete C30/37". */
function presetCalled(name = ""): MaterialPreset | undefined {
  // The aliases skip what is no letter or digit: "C30混凝土", "c=45".
  if (!/\d/.test(name) || /[^ -~]|=/.test(name)) return undefined;
  const res = resolveMaterialValue(name, Object.keys(MATERIALS));
  return res.ok ? (res.value as MaterialPreset) : undefined;
}

/** Where the check of a concrete or a timber reads its strength. */
const blockAt = (
  { family, concrete }: Pick<MaterialProps, "family" | "concrete">,
  { grade, mpa }: Strength,
) =>
  family === "Concrete" && (grade || mpa)
    ? {
        concrete: grade
          ? { strength_class: grade }
          : { [concrete?.fc_prime ? "fc_prime" : "f_ck"]: mpa! * 1e6 },
      }
    : family === "Timber" && grade
      ? { timber: { strength_class: grade } }
      : {};

/** The preset the caller names, at the grade its name gives if that is lower. */
function presetAt(preset: MaterialPreset, name: string): MaterialChoice {
  const p = MATERIALS[preset];
  const said = strengthInName(name, p.family);
  const fy = (said.mpa ?? Infinity) * 1e6;
  return said.doubtful || fy >= p.yield_stress
    ? preset
    : { ...p, yield_stress: fy, ...blockAt(p, said) };
}

/** The blocks the checks read, at the caller's own strength: f_ck, f'c or f_m,k. */
function strengthBlocks(p: MaterialProps, fy: number) {
  const { timber, concrete } = p;
  // Over 120 MPa it is that of the bars.
  if (fy !== p.yield_stress && fy <= 120e6) {
    const mpa = Number((fy / 1e6).toPrecision(6));
    const grade = timber?.strength_class.replace(/\d+/, `${mpa}`);
    return blockAt(p, { grade, mpa });
  }
  return { ...(timber ? { timber } : {}), ...(concrete ? { concrete } : {}) };
}

/**
 * What an own material without a preset starts from: the preset its name gives,
 * or the tool's own where it can be of that kind. Any other gets its family and
 * the strength its name gives, if any; null where nothing tells its E. Until
 * 2026-12-22 all started from the tool's preset, so own concrete, timber and
 * "S235" passed a steel check as S355.
 */
function startFor(own: OwnValues, tool: MaterialChoice): MaterialChoice | null {
  const model = propsOf(tool);
  const kind = ownKind(own, model.family);
  if (!kind) return null;
  const { family, grade, mpa = Infinity } = kind;
  const strength = mpa * 1e6;
  const steel = family === "Steel";
  const same = family === model.family;
  const base =
    same || family === "Other" ? model : MATERIALS[FILLED_FROM[family]];
  const known = same || steel ? base.yield_stress : 0;
  // What is not sure may lower the tool's own, and never raise it. Where the
  // tool has none, the check takes a class from the name itself.
  const taken = classInName(own.name, family);
  // The "c40" of "Concrete XC4 c40" is its cover.
  const cover = family === "Concrete" && /\bc\d/.test(own.name);
  const sure =
    !kind.doubtful || (!!taken && taken === grade && !kind.beside && !cover);
  const read =
    kind.exact || (known ? strength < known : sure && mpa < Infinity);

  const named = [read ? grade : "", own.name]
    .map(presetCalled)
    .find((preset) => preset && MATERIALS[preset].family === family);
  if (named) return named;
  // A concrete tool takes a slab or a wall without a question, and a section
  // may name the model's own material.
  if (
    same &&
    family !== "Concrete" &&
    own.name !== model.name &&
    onlyGuessed(own, family)
  )
    return null;
  if (same && (!read || strength === known)) return tool;
  // All steels, and all alloys, have nearly one E.
  if (own.e === undefined && !(read && (steel || family === "Aluminium")))
    return null;
  if (steel && !read) return FILLED_FROM.Steel;
  return {
    name: own.name || "Own material",
    e_mod: base.e_mod,
    g_mod: base.g_mod,
    density: base.density,
    yield_stress: read ? strength : 0,
    family,
    ...blockAt({ family }, read ? kind : taken ? { grade: "unknown" } : {}),
  };
}

/**
 * `material` as the builders take it: a preset name ("S355" too), or an object
 * (or its JSON) giving a preset its own E, G, density or yield stress. An
 * object without a `preset` starts from `fallback` if it can be of that kind
 * (`startFor`). E alone keeps the Poisson ratio of what it starts from, so G
 * follows it. In the eval of 2026-12-13 agents could only name a preset and
 * rescaled 210 GPa results by hand, sometimes the wrong way.
 */
export function resolveMaterialArg(
  value: unknown,
  fallback: MaterialChoice,
): MaterialArg {
  if (value == null || value === "") return { ok: true };
  const fail = (error: string): MaterialArg => ({
    ok: false,
    error,
    misses: [miss("material", value)],
  });
  let spec: unknown = value;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{")) {
      const psi = fcPsiOf(text);
      if (psi != null) return { ok: true, value: psiConcreteChoice(psi) };
      const res = resolveMaterialValue(text, Object.keys(MATERIALS));
      if (res.ok) return { ok: true, value: res.value as MaterialPreset };
      return {
        ...res,
        error: `${res.error} Or a preset with your own values: {"preset":"steel_S235","e_mod_GPa":206}.`,
      };
    }
    try {
      spec = JSON.parse(text);
    } catch {
      return fail(`material is neither a preset name nor valid JSON: ${text}`);
    }
  }
  if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
    return fail(
      `material must be a preset name or an object such as {"preset":"steel_S235","e_mod_GPa":206}; got ${JSON.stringify(spec)}.`,
    );
  }
  const obj = spec as Record<string, unknown>;
  const unknown = Object.keys(obj).filter((k) => !MATERIAL_KEYS.includes(k));
  if (unknown.length) {
    return fail(
      `material: unknown key(s) ${unknown.map((k) => `"${k}"`).join(", ")}. A material object takes ${MATERIAL_KEYS.join(", ")}.`,
    );
  }

  if (obj.name != null && typeof obj.name !== "string") {
    return fail("material.name must be a string.");
  }
  const ownName = typeof obj.name === "string" ? obj.name.trim() : "";
  let start: MaterialChoice | null = null;
  if (obj.preset != null && obj.preset !== "") {
    const res = resolveMaterialValue(obj.preset, Object.keys(MATERIALS));
    if (!res.ok) return { ...res, misses: [miss("material", obj.preset)] };
    start = presetAt(res.value as MaterialPreset, ownName);
  }

  // A number past the range is almost always the wrong unit: 206000 is MPa.
  const numbers: Record<string, number | undefined> = {};
  const ranges: Record<string, [number, number, string]> = {
    e_mod_GPa: [0, 1500, "GPa (steel 210, concrete C30/37 33)"],
    g_mod_GPa: [0, 1500, "GPa (steel 81)"],
    poisson_ratio: [-1, 0.5, "a ratio (steel 0.3)"],
    density: [-1e-9, 25000, "kg/m3 (steel 7850)"],
    yield_stress_MPa: [0, 5000, "MPa (S355: 355)"],
    thermal_expansion: [0, 0.001, "per °C (steel 0.000012)"],
  };
  for (const [key, [lo, hi, unit]] of Object.entries(ranges)) {
    const raw = obj[key];
    if (raw == null || raw === "") continue;
    const n = typeof raw === "string" ? Number(raw) : raw;
    if (typeof n !== "number" || !Number.isFinite(n) || n <= lo || n > hi) {
      return fail(
        `material.${key} is in ${unit}: ${JSON.stringify(raw)} is out of range.`,
      );
    }
    numbers[key] = n;
  }
  if (numbers.g_mod_GPa !== undefined && numbers.poisson_ratio !== undefined) {
    return fail("material: give g_mod_GPa or poisson_ratio, not both.");
  }

  start ??= startFor(
    {
      name: ownName,
      e: numbers.e_mod_GPa,
      density: numbers.density,
      fy: numbers.yield_stress_MPa,
    },
    fallback,
  );
  if (!start) {
    return fail(
      `material: its name, density or yield stress does not say it is ${propsOf(fallback).name}, which would fill in its E here. Give e_mod_GPa too, or the preset it starts from: {"preset":"concrete_C30","density":2400}.`,
    );
  }
  const p = propsOf(start);
  const preset = typeof start === "string" ? start : undefined;
  const e = numbers.e_mod_GPa !== undefined ? numbers.e_mod_GPa * 1e9 : p.e_mod;
  const gFromE = p.g_mod * (e / p.e_mod);
  const g =
    numbers.g_mod_GPa !== undefined
      ? numbers.g_mod_GPa * 1e9
      : numbers.poisson_ratio !== undefined
        ? e / (2 * (1 + numbers.poisson_ratio))
        : gFromE;
  const density = numbers.density ?? p.density;
  const given = numbers.yield_stress_MPa;
  // 37 beside C30/37 is its cube strength, and so is 40 beside "M40".
  const cylinder =
    p.family !== "Concrete" || given === undefined
      ? undefined
      : (strengthInName(ownName, "Concrete").cylinders?.get(given) ??
        (given === Number(p.concrete?.strength_class?.split("/")[1])
          ? p.yield_stress / 1e6
          : undefined));
  const fy = given === undefined ? p.yield_stress : (cylinder ?? given) * 1e6;
  const alpha = numbers.thermal_expansion ?? p.thermal_expansion;

  const gpa = (pa: number) => `${Number((pa / 1e9).toPrecision(4))} GPa`;
  const changed = [
    ...(e !== p.e_mod ? [`E ${gpa(e)}`] : []),
    ...(g !== gFromE ? [`G ${gpa(g)}`] : []),
    ...(density !== p.density ? [`${density} kg/m3`] : []),
    ...(fy !== p.yield_stress ? [`fy ${fy / 1e6} MPa`] : []),
    ...(alpha !== p.thermal_expansion ? [`α ${alpha}/°C`] : []),
  ];
  if (!changed.length && !ownName) return { ok: true, value: start };
  return {
    ok: true,
    value: {
      ...(preset ? { preset } : {}),
      name: ownName || `${p.name} (${changed.join(", ")})`,
      e_mod: e,
      g_mod: g,
      density,
      yield_stress: fy,
      family: p.family,
      ...(alpha ? { thermal_expansion: alpha } : {}),
      ...strengthBlocks(p, fy),
    },
  };
}

/**
 * create_frame's `material`: one material, or {"columns": …, "beams": …} for
 * each its own.
 */
export function resolveFrameMaterialArg(
  value: unknown,
  fallback: MaterialChoice,
):
  | { ok: true; columns?: MaterialChoice; beams?: MaterialChoice }
  | { ok: false; error: string; misses: Miss[] } {
  let spec = value;
  if (typeof value === "string" && value.trim().startsWith("{")) {
    try {
      spec = JSON.parse(value);
    } catch {
      // resolveMaterialArg says so.
    }
  }
  const keys =
    spec && typeof spec === "object" && !Array.isArray(spec)
      ? Object.keys(spec)
      : [];
  if (!keys.length || !keys.every((k) => k === "columns" || k === "beams")) {
    const one = resolveMaterialArg(value, fallback);
    return one.ok ? { ok: true, columns: one.value, beams: one.value } : one;
  }
  const parts = spec as { columns?: unknown; beams?: unknown };
  const columns = resolveMaterialArg(parts.columns, fallback);
  if (!columns.ok) return columns;
  const beams = resolveMaterialArg(parts.beams, fallback);
  if (!beams.ok) return beams;
  return { ok: true, columns: columns.value, beams: beams.value };
}

/**
 * Solid-rectangle section, SI units. `h` = depth (local y), `b` = width (local
 * z). i_z (strong axis, h > b) = b·h³/12; i_y = h·b³/12. J uses Roark's
 * closed-form for a rectangle (matches FERS's own square benchmark to 3 sig-figs).
 */
export function rectangleSection(
  id: number,
  materialId: number,
  h: number,
  b: number,
  steel = false,
) {
  const area = h * b;
  const i_z = (b * h ** 3) / 12;
  const i_y = (h * b ** 3) / 12;
  const a = Math.max(h, b);
  const c = Math.min(h, b);
  const j =
    a * c ** 3 * (1 / 3 - 0.21 * (c / a) * (1 - c ** 4 / (12 * a ** 4)));
  return {
    id,
    name: `Rect ${Math.round(h * 1000)}x${Math.round(b * 1000)} mm`,
    material: materialId,
    h,
    b,
    i_y,
    i_z,
    j,
    area,
    // Without its moduli a check leaves bending out, and compression alone passes.
    wel_y: (h * b ** 2) / 6,
    wel_z: (b * h ** 2) / 6,
    wpl_y: (h * b ** 2) / 4,
    wpl_z: (b * h ** 2) / 4,
    ...(steel
      ? { profile: { kind: "SolidRect" }, ec3: { ...SOLID_BAR_CURVES } }
      : {}),
    shape_path: null,
  };
}

/**
 * Resolves a library name to its geometry. The builders default to the EN + UK
 * index the client also has; the API routes pass ~/lib/librarySections, which
 * also knows the US shapes but must not reach a client bundle.
 */
export type SectionResolver = (name: string) => SteelSectionGeometry | null;

/**
 * A named library section, carrying EVERY property the library holds.
 *
 * The EC3 moduli are not optional decoration: with `wel_y`/`wpl_y` absent the
 * solver cannot pick a section modulus, falls back to cross-section class 3,
 * and then silently SKIPS the lateral-torsional-buckling check, the §6.3.3
 * combined N+M interaction, and bending about z — leaving only axial and shear,
 * which reads as a clean pass. So every builder that resolves a named section
 * must emit this same block; that is why there is one helper rather than a copy
 * in each builder.
 */
export function namedSection(
  id: number,
  materialId: number,
  name: string,
  geom: SteelSectionGeometry,
) {
  const profile = libraryProfile(
    name,
    geom as Parameters<typeof libraryProfile>[1],
  );
  return {
    id,
    name,
    material: materialId,
    h: geom.h ?? null,
    b: geom.b ?? null,
    i_y: geom.i_y,
    i_z: geom.i_z,
    j: geom.j,
    area: geom.area,
    shape_path: null,
    i_w: geom.i_w ?? null,
    a_sy: geom.a_sy ?? null,
    a_sz: geom.a_sz ?? null,
    wel_y: geom.wel_y ?? null,
    wel_z: geom.wel_z ?? null,
    wpl_y: geom.wpl_y ?? null,
    wpl_z: geom.wpl_z ?? null,
    y_s: geom.y_s ?? null,
    z_s: geom.z_s ?? null,
    wagner_coeff: geom.wagner_coeff ?? null,
    // An angle's principal axes: without them the solver takes the centroidal
    // i_y/i_z as principal.
    i_yz: geom.i_yz ?? null,
    principal_axis_angle: geom.principal_axis_angle ?? null,
    // Buckling curves: without them the solver takes b for every axis.
    ...(geom.ec3 ? { ec3: geom.ec3 } : {}),
    // Plate thicknesses: the EN 1993-1-1 and AISC 360 checks classify from them.
    ...(profile ? { profile } : {}),
  };
}

export type Dof = "Fixed" | "Free";
function cond(type: Dof) {
  return { condition_type: type, stiffness: null };
}

/** A nodal support with all six directions written out, for a 3D model. */
export function support(
  id: number,
  translations: [Dof, Dof, Dof],
  rotations: [Dof, Dof, Dof],
) {
  return {
    id,
    classification: null,
    X: cond(translations[0]),
    Y: cond(translations[1]),
    Z: cond(translations[2]),
    RX: cond(rotations[0]),
    RY: cond(rotations[1]),
    RZ: cond(rotations[2]),
    warping_condition: null,
  };
}

export function loadCase(
  id: number,
  name: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id,
    name,
    nodal_loads: [],
    nodal_moments: [],
    distributed_loads: [],
    surface_loads: [],
    member_point_loads: [],
    member_point_moments: [],
    plate_pressures: [],
    ...extra,
  };
}

/**
 * A nodal support. In-plane DOFs (X, Y, RZ) are set from the args; Z and the
 * twist RX of a beam along X are Fixed. RY is the twist of a frame's column,
 * which its foot holds, and the sideways turn of a beam's end, which nothing
 * holds. The nodes between supports may leave the plane, which an angle
 * section's principal axes need.
 */
function nodalSupport(id: number, x: Dof, y: Dof, rz: Dof, ry: Dof = "Fixed") {
  return {
    id,
    classification: null,
    X: cond(x),
    Y: cond(y),
    Z: cond("Fixed"),
    RX: cond("Fixed"),
    RY: cond(ry),
    RZ: cond(rz),
    warping_condition: null,
  };
}

/**
 * The pin and the roller under a beam. `restrained`: what holds the flange
 * along the beam holds its ends from turning sideways too.
 */
function pinAndRoller(restrained = false) {
  const ry = restrained ? "Fixed" : "Free";
  return [
    nodalSupport(1, "Fixed", "Fixed", "Free", ry),
    nodalSupport(2, "Free", "Fixed", "Free", ry),
  ];
}

/**
 * The EN 1993-1-1 member check the EC3 calculator and Studio's start models
 * share: every member, under the ULS combinations, γ_M0 = γ_M1 = 1.0, with
 * the §6.3.3 interaction by Annex B. `ltb` off is a beam whose compression
 * flange is held along its length. `c1` replaces the critical moment the solver
 * would take from the member's own moment diagram.
 */
export function ec3MemberCheck(
  ltb = true,
  c1?: number,
  height?: { z_g: number; c2: number },
) {
  return {
    id: "ec3",
    name: "EN 1993-1-1 member check",
    applies_to: { type: "AllMembers" },
    spec: {
      Ec3Steel: {
        gamma_m0: 1.0,
        gamma_m1: 1.0,
        include_buckling: true,
        include_ltb: ltb,
        interaction_method: "AnnexB",
        ...(c1 != null ? { c1 } : {}),
        ...(height ?? {}),
      },
    },
    limit_state: "ULS",
  };
}

export function memberRecord(
  id: number,
  startNode: number,
  endNode: number,
  sectionId: number,
) {
  return {
    id,
    start_node_id: startNode,
    end_node_id: endNode,
    start_offset: null,
    end_offset: null,
    section: sectionId,
    rotation_angle: 0,
    mirror: false,
    start_hinge: null,
    end_hinge: null,
    classification: "",
    weight: 0,
    chi: null,
    reference_member: null,
    reference_node: null,
    member_type: "Normal",
    pretension: null,
    unstretched_length: null,
  };
}

export function analysisOptions(
  order: "LINEAR" | "NONLINEAR" = "LINEAR",
  includeShearDeformation = true,
) {
  return {
    solve_loadcases: true,
    tolerance: 1e-6,
    max_iterations: 100,
    // Not "2D": since engine 0.2.140 that holds every node out of plane, which
    // bends an angle about its legs instead of its principal axes and pins flat
    // whatever the authoring tools add later. The supports hold out of plane.
    dimensionality: "3D",
    order,
    nonlinear_method: "COROTATIONAL",
    rigid_strategy: "LinearMpc",
    axial_slack: 0,
    enable_self_weight: false,
    // On, as in the engine, the Python package and Studio: off here, the same
    // IPE300 continuous beam gave M_B 52.50 kN·m over MCP and 51.82 over Python.
    include_shear_deformation: includeShearDeformation,
    include_warping: false,
    include_shear_center_coupling: false,
  };
}

/**
 * The ULS factor of the automatic combination (create_beam, create_frame,
 * build_model with one load case) and check_beam's default. It goes on
 * EVERY load case, so it is EN 1990's imposed-load factor γ_Q = 1.5: for loads that
 * act the same way never below the code, if conservative for permanent load. It was
 * γ_G = 1.35 until 2026-11-26, low for any variable load.
 */
export const AUTO_ULS_FACTOR = 1.5;

/**
 * Roll of a vertical member in an XY-plane model. FERS takes a member's local
 * frame from global Y, so at roll 0 a column resists sway along global X with its
 * WEAK axis (13.8× too flexible for an IPE300); 90° turns its strong axis into
 * the plane.
 */
export const XY_PLANE_COLUMN_ROTATION_DEG = 90;

const AUTO_SLS_NAME = "SLS characteristic (auto)";
const AUTO_ULS_NAME = `ULS (auto, ${AUTO_ULS_FACTOR} × every load case)`;

/**
 * The factor every load case has in a combination `defaultCombinations` made, or
 * null: another combination, or one whose factors were changed since.
 */
export function autoCombinationFactor(
  combination: {
    name?: unknown;
    load_case_factors?: { load_case_id?: unknown; factor?: unknown }[];
  },
  loadCaseIds: number[],
): number | null {
  // Up to 2.173.0 a model with several winds had the two for each: ", with Wind +X".
  const [name] = String(combination.name ?? "").split(", with ");
  const factor =
    name === AUTO_SLS_NAME
      ? 1
      : name === AUTO_ULS_NAME
        ? AUTO_ULS_FACTOR
        : null;
  const given = combination.load_case_factors ?? [];
  const untouched = loadCaseIds.every((id) =>
    given.some((f) => f.load_case_id === id && f.factor === factor),
  );
  return untouched ? factor : null;
}

/**
 * The combinations a builder adds when the caller names none, each carrying the
 * limit_state the solver selects on (a null one makes every scoped unity check
 * evaluate nothing and read as a pass). The characteristic one stays id 1, so
 * reading "combination 1" still gives unfactored results; ULS checks get a
 * factored combination instead of a characteristic one labelled ULS. With a second,
 * variable case a model gets another set: `automaticCombinations` in mcpMutations.ts.
 */
export function defaultCombinations(loadCaseIds: number[] = [1]) {
  const factors = (factor: number) =>
    loadCaseIds.map((load_case_id) => ({ load_case_id, factor }));
  return [
    {
      id: 1,
      name: AUTO_SLS_NAME,
      load_case_factors: factors(1.0),
      situation: "Characteristic",
      check: "ALL",
      limit_state: "SLS",
    },
    {
      id: 2,
      name: AUTO_ULS_NAME,
      load_case_factors: factors(AUTO_ULS_FACTOR),
      situation: "Persistent",
      check: "ALL",
      limit_state: "ULS",
    },
  ];
}

export function modelExtras() {
  return {
    member_hinges: [],
    shape_paths: [],
    plate_surfaces: [],
    plate_elements: [],
    workspace: { work_axes: [], work_planes: [], entity_groups: [] },
  };
}

export function settings(projectName: string) {
  return {
    unit_settings: {
      system: "metric",
      lengthUnit: "m",
      forceUnit: "N",
      densityUnit: "kg/m3",
      pressureUnit: "Pa",
    },
    general_info: {
      project_name: projectName,
      author: "FERS MCP",
      version: "1.0",
    },
  };
}

// Above this a listing would be most of the document again; the counts remain.
const DESCRIBE_LIST_LIMIT = 60;
const DESCRIBE_IDS_MAX_CHARS = 1000;

/**
 * What an agent needs of a model it holds only by handle: the ids that later
 * tool calls and the results are keyed by. The document is ten times this.
 */
export function describeModel(
  model: Record<string, unknown>,
): Record<string, unknown> {
  const list = (x: unknown) =>
    Array.isArray(x) ? (x as Array<Record<string, unknown>>) : [];
  const m = (model.model ?? {}) as Record<string, unknown>;
  const a = (model.analysis ?? {}) as Record<string, unknown>;
  const nodes = list(m.nodes);
  const members = list(m.members);
  const coord = (v: unknown) => Number(Number(v).toFixed(6));
  const listed =
    nodes.length <= DESCRIBE_LIST_LIMIT &&
    members.length <= DESCRIBE_LIST_LIMIT;
  const sections = list(m.sections);
  // Which members are the columns: set_member and the checks go by member id.
  const membersOf = (section: unknown) => {
    const ids = members
      .filter((mb) => mb.section === section)
      .map((mb) => mb.id as number);
    const ranges = idRanges(ids);
    return ranges.length <= DESCRIBE_IDS_MAX_CHARS
      ? { member_ids: ranges }
      : { member_count: ids.length };
  };
  const frame = () => ({
    node_count: nodes.length,
    member_count: members.length,
    ...(listed
      ? {
          nodes_id_x_y_z: nodes.map((n) => [
            n.id,
            coord(n.X),
            coord(n.Y),
            coord(n.Z),
          ]),
          members_id_start_end: members.map((mb) => [
            mb.id,
            mb.start_node_id,
            mb.end_node_id,
          ]),
        }
      : {}),
    supported_nodes: nodes
      .filter((n) => n.nodal_support != null)
      .map((n) => n.id),
    sections: sections.map((s) => ({
      id: s.id,
      name: s.name,
      ...(list(m.materials).length > 1 ? { material: s.material } : {}),
      ...(sections.length > 1 ? membersOf(s.id) : {}),
    })),
  });
  const solids = describeSolids(model as unknown as FERS);
  return {
    ...(nodes.length || !list(m.solid_bodies).length ? frame() : {}),
    ...solids,
    materials: materialRows(list(m.materials)),
    load_cases: list(a.load_cases).map((c) => ({ id: c.id, name: c.name })),
    load_combinations: list(a.load_combinations).map((c) => ({
      id: c.id,
      name: c.name,
      limit_state: c.limit_state,
    })),
    assumptions: solveAssumptions(model),
  };
}

/**
 * Mass of the members, area × length between the joints × density [kg], or
 * null when the model is not in metres and kg/m³. Asked for by hand, agents
 * got it wrong two times in five (kit bench, 2026-12-13).
 */
export function memberMassKg(model: Record<string, unknown>): number | null {
  const list = (x: unknown) =>
    Array.isArray(x) ? (x as Array<Record<string, unknown>>) : [];
  const units = ((model.settings ?? {}) as Record<string, unknown>)
    .unit_settings as Record<string, unknown> | undefined;
  if (units?.lengthUnit !== "m" || units?.densityUnit !== "kg/m3") return null;
  const m = (model.model ?? {}) as Record<string, unknown>;
  const byId = (rows: Array<Record<string, unknown>>) =>
    new Map(rows.map((row) => [row.id, row]));
  const nodes = byId(list(m.nodes));
  const sections = byId(list(m.sections));
  const materials = byId(list(m.materials));
  let mass = 0;
  for (const member of list(m.members)) {
    if (member.member_type === "Rigid") continue;
    const a = nodes.get(member.start_node_id);
    const b = nodes.get(member.end_node_id);
    const section = sections.get(member.section);
    const density = Number(materials.get(section?.material)?.density);
    const area = Number(section?.area);
    if (!a || !b || !(area > 0) || !(density > 0)) continue;
    const length = Math.hypot(
      Number(b.X) - Number(a.X),
      Number(b.Y) - Number(a.Y),
      Number(b.Z) - Number(a.Z),
    );
    mass += area * length * density;
  }
  return Number(mass.toFixed(1));
}

// ── create_beam ──────────────────────────────────────────────────────────────

export interface BeamParams {
  span_m: number;
  support?: "simply_supported" | "cantilever";
  height_mm?: number;
  width_mm?: number;
  sectionName?: string; // library section name, e.g. "IPE300"; overrides height/width
  material?: MaterialChoice;
  loadType?: "udl" | "point";
  loadKn?: number; // udl: kN/m ; point: kN (downward, −Y)
  positionFrac?: number; // point load position 0..1 along the span
  nElements?: number;
  includeShearDeformation?: boolean;
}

export function buildBeam(
  p: BeamParams,
  resolve: SectionResolver = getSteelSection,
): Record<string, unknown> {
  const support = p.support ?? "simply_supported";
  const h = (p.height_mm ?? 200) / 1000;
  const b = (p.width_mm ?? 100) / 1000;
  const n = Math.max(2, Math.min(Math.round(p.nElements ?? 8), 100));
  const L = p.span_m;
  const mat: MaterialChoice = p.material ?? "steel_S235";

  // Section: a named library section (IPE300, HEA200, …) or a solid rectangle.
  let beamSection: Record<string, unknown>;
  if (p.sectionName) {
    const geom = resolve(p.sectionName);
    if (!geom) {
      throw new MissError(
        `Unknown section "${p.sectionName}". Use a library name like IPE300, HEA200, "RHS 100x50x5" or "UB 457x191x67" — or omit for a rectangular section.`,
        [miss("section", p.sectionName)],
      );
    }
    beamSection = namedSection(1, 1, p.sectionName, geom);
  } else {
    beamSection = rectangleSection(1, 1, h, b, isSteelLike(material(1, mat)));
  }

  const nodes = [];
  for (let i = 0; i <= n; i++) {
    let supRef: number | null = null;
    if (support === "cantilever") supRef = i === 0 ? 1 : null;
    else supRef = i === 0 ? 1 : i === n ? 2 : null;
    nodes.push({
      id: i + 1,
      X: (L * i) / n,
      Y: 0,
      Z: 0,
      nodal_support: supRef,
    });
  }

  const members = [];
  for (let i = 0; i < n; i++)
    members.push(memberRecord(i + 1, i + 1, i + 2, 1));

  const nodal_supports =
    support === "cantilever"
      ? [nodalSupport(1, "Fixed", "Fixed", "Fixed")]
      : pinAndRoller();

  const loadType = p.loadType ?? "udl";
  const loadKn = p.loadKn ?? 10;
  let member_point_loads: unknown[] = [];
  let distributed_loads: unknown[] = [];
  if (loadType === "udl") {
    const wN = loadKn * 1000; // kN/m → N/m
    distributed_loads = members.map((m, idx) => ({
      id: idx + 1,
      member: m.id,
      magnitude: wN,
      direction: [0, -1, 0],
      start_frac: 0,
      end_frac: 1,
      end_magnitude: wN,
    }));
  } else {
    // Land the load exactly where the caller asked. Snapping to the nearest
    // NODE (as this once did) silently moved it by up to half an element — a
    // load at 0.3 of an 8-element beam became 0.25 — so use a MemberPointLoad
    // with a fractional position on the element that contains it, the same way
    // buildCheckBeam does.
    const pos = Math.min(
      Math.max(p.positionFrac ?? (support === "cantilever" ? 1 : 0.5), 0),
      1,
    );
    const elemIndex = Math.min(Math.floor(pos * n), n - 1);
    const localFrac = pos * n - elemIndex;
    member_point_loads = [
      {
        id: 1,
        member: members[elemIndex].id,
        magnitude: loadKn * 1000,
        direction: [0, -1, 0],
        position: localFrac,
        axes: "global",
      },
    ];
  }

  return {
    schema_version: 1,
    settings: settings(`Beam ${L} m (${support})`),
    model: {
      nodes,
      members,
      member_sets: [
        {
          id: 1,
          classification: "Beam",
          member_ids: members.map((m) => m.id),
          buckling_restraints: [],
        },
      ],
      materials: [material(1, mat)],
      sections: [beamSection],
      nodal_supports,
      ...modelExtras(),
    },
    analysis: {
      options: analysisOptions("LINEAR", p.includeShearDeformation ?? true),
      load_cases: [
        {
          id: 1,
          name:
            loadType === "udl" ? `UDL ${loadKn} kN/m` : `Point ${loadKn} kN`,
          nodal_loads: [],
          nodal_moments: [],
          distributed_loads,
          surface_loads: [],
          member_point_loads,
          member_point_moments: [],
          plate_pressures: [],
        },
      ],
      load_combinations: defaultCombinations([1]),
      imperfection_cases: [],
      unity_checks: [],
    },
  };
}

/**
 * What add_plate_surface / add_plate_grid_elements start from when given no
 * model: one material, an empty load case 1 and the builders' two combinations.
 * Before it, a slab began from create_beam, and the throwaway beam's own load
 * went into the reaction sum (eval 2026-12-21, P01: 290 kN against 280).
 */
export function buildPlateOnlyModel(mat: MaterialChoice) {
  return {
    schema_version: 1,
    settings: settings("Plates"),
    model: {
      nodes: [],
      members: [],
      member_sets: [],
      materials: [material(1, mat)],
      sections: [],
      nodal_supports: [],
      ...modelExtras(),
    },
    analysis: {
      options: analysisOptions("LINEAR"),
      load_cases: [
        {
          id: 1,
          name: "Load",
          nodal_loads: [],
          nodal_moments: [],
          distributed_loads: [],
          surface_loads: [],
          member_point_loads: [],
          member_point_moments: [],
          plate_pressures: [],
        },
      ],
      load_combinations: defaultCombinations([1]),
      imperfection_cases: [],
      unity_checks: [],
    },
  };
}

// ── create_frame (2-D rectangular portal frame) ──────────────────────────────

export interface FrameParams {
  bays?: number;
  storeys?: number;
  bayWidthM?: number;
  storeyHeightM?: number;
  columnHeightMm?: number;
  columnWidthMm?: number;
  beamHeightMm?: number;
  beamWidthMm?: number;
  material?: MaterialChoice;
  /** Each overrides `material` for its own members. */
  columnMaterial?: MaterialChoice;
  beamMaterial?: MaterialChoice;
  base?: "fixed" | "pinned";
  roofUdlKnPerM?: number; // downward gravity UDL on the top-storey beams
  lateralKn?: number; // horizontal (+X) point load at the top-left corner
  includeShearDeformation?: boolean;
}

export function buildFrame(p: FrameParams): Record<string, unknown> {
  const bays = Math.max(1, Math.min(Math.round(p.bays ?? 1), 20));
  const storeys = Math.max(1, Math.min(Math.round(p.storeys ?? 1), 20));
  const bw = p.bayWidthM ?? 5;
  const sh = p.storeyHeightM ?? 3;
  const colH = (p.columnHeightMm ?? 200) / 1000;
  const colB = (p.columnWidthMm ?? 200) / 1000;
  const beamH = (p.beamHeightMm ?? 240) / 1000;
  const beamB = (p.beamWidthMm ?? 120) / 1000;
  const columnMaterial = material(
    1,
    p.columnMaterial ?? p.material ?? "steel_S355",
  );
  const beamMaterial = material(
    2,
    p.beamMaterial ?? p.material ?? "steel_S355",
  );
  const sameMaterial =
    JSON.stringify({ ...beamMaterial, id: 1 }) ===
    JSON.stringify(columnMaterial);
  const materials = sameMaterial
    ? [columnMaterial]
    : [columnMaterial, beamMaterial];
  const base = p.base ?? "fixed";

  const cols = bays + 1; // vertical column lines
  const nodeId = (s: number, j: number) => s * cols + j + 1;

  // Nodes: grid over column lines (j) × storey levels (s).
  const nodes = [];
  for (let s = 0; s <= storeys; s++) {
    for (let j = 0; j < cols; j++) {
      nodes.push({
        id: nodeId(s, j),
        X: j * bw,
        Y: s * sh,
        Z: 0,
        nodal_support: s === 0 ? j + 1 : null, // base nodes get a unique support id
      });
    }
  }

  // Members: columns (section 1) then beams (section 2).
  const members = [];
  const columnIds: number[] = [];
  const beamIds: number[] = [];
  let mid = 1;
  for (let j = 0; j < cols; j++) {
    for (let s = 0; s < storeys; s++) {
      members.push({
        ...memberRecord(mid, nodeId(s, j), nodeId(s + 1, j), 1),
        rotation_angle: XY_PLANE_COLUMN_ROTATION_DEG,
      });
      columnIds.push(mid);
      mid++;
    }
  }
  for (let s = 1; s <= storeys; s++) {
    for (let j = 0; j < bays; j++) {
      members.push(memberRecord(mid, nodeId(s, j), nodeId(s, j + 1), 2));
      beamIds.push(mid);
      mid++;
    }
  }

  const nodal_supports = [];
  for (let j = 0; j < cols; j++) {
    nodal_supports.push(
      base === "fixed"
        ? nodalSupport(j + 1, "Fixed", "Fixed", "Fixed")
        : nodalSupport(j + 1, "Fixed", "Fixed", "Free"),
    );
  }

  // Loads: gravity UDL on the top-storey beams + optional lateral push at roof.
  const roofUdl = p.roofUdlKnPerM ?? 10;
  const wN = roofUdl * 1000;
  const topBeamIds = beamIds.slice(-bays); // beams at the highest level
  const distributed_loads = topBeamIds.map((memberId, idx) => ({
    id: idx + 1,
    member: memberId,
    magnitude: wN,
    direction: [0, -1, 0],
    start_frac: 0,
    end_frac: 1,
    end_magnitude: wN,
  }));
  const nodal_loads = [];
  if (p.lateralKn && p.lateralKn !== 0) {
    nodal_loads.push({
      id: 1,
      node: nodeId(storeys, 0),
      direction: [1, 0, 0],
      magnitude: p.lateralKn * 1000,
      load_type: "force",
    });
  }

  return {
    schema_version: 1,
    settings: settings(`Portal frame ${bays}×${storeys} (${base} base)`),
    model: {
      nodes,
      members,
      member_sets: [
        {
          id: 1,
          classification: "Column",
          member_ids: columnIds,
          buckling_restraints: [],
        },
        {
          id: 2,
          classification: "Beam",
          member_ids: beamIds,
          buckling_restraints: [],
        },
      ],
      materials,
      sections: [
        rectangleSection(1, 1, colH, colB, isSteelLike(columnMaterial)),
        rectangleSection(
          2,
          sameMaterial ? 1 : 2,
          beamH,
          beamB,
          isSteelLike(beamMaterial),
        ),
      ],
      nodal_supports,
      ...modelExtras(),
    },
    analysis: {
      options: analysisOptions("LINEAR", p.includeShearDeformation ?? true),
      load_cases: [
        {
          id: 1,
          name: "Gravity + lateral",
          nodal_loads,
          nodal_moments: [],
          distributed_loads,
          surface_loads: [],
          member_point_loads: [],
          member_point_moments: [],
          plate_pressures: [],
        },
      ],
      load_combinations: defaultCombinations([1]),
      imperfection_cases: [],
      unity_checks: [],
    },
  };
}

// ── check_beam (EN 1993-1-1 / EC3 steel member check) ────────────────────────

/**
 * check_beam's ULS factor when the caller gives none. Its one load is taken as
 * imposed: EN 1990 (6.10) γ_Q = 1.5. It was 1.35 (γ_G) until 2026-11-26, which
 * is low for any load that is not all permanent; an agent reading the result
 * flagged it. A permanent-only load can pass uls_factor 1.35.
 */
export const CHECK_BEAM_ULS_FACTOR = AUTO_ULS_FACTOR;

export interface CheckBeamParams {
  span_m: number;
  section: string; // named library section (required — carries the EC3 moduli + Iw)
  support?: "simply_supported" | "cantilever" | "fixed";
  material?: MaterialPreset;
  udl?: number; // kN/m, downward (−Y)
  point_load?: number; // kN, downward (−Y)
  point_position?: number; // 0..1 along the span
  ulsFactor?: number; // ULS load factor (default CHECK_BEAM_ULS_FACTOR)
  restrained?: boolean; // compression flange continuously restrained → skip LTB
  c1?: number; // LTB moment-gradient factor; default: the solver's own M_cr
  /** Where the load acts: "top_flange", "shear_centre", "bottom_flange" or metres above the shear centre. */
  load_height?: string | number;
  c2?: number; // load-height factor of the M_cr formula; default from CHECK_BEAM_C2
  axial_compression?: number; // kN at end B along the member, compression positive
}

/**
 * C2 of the three-factor M_cr formula (NCCI SN003) for a simply supported span
 * whose ends may warp: 0.454 under a uniform load, 0.553 under one point load
 * at mid-span. An eigenvalue solve with the load height in its energy, on an
 * IPE 300 of 3 to 14 m, gives M_cr within 1 % of the formula with these values
 * (0.630, also published for the point load, is 4 % low on the top flange and
 * 3 % high on the bottom one).
 */
export const CHECK_BEAM_C2 = { udl: 0.454, mid_point: 0.553 } as const;

/** The load height in metres above the shear centre, positive up. */
export function checkBeamLoadHeight(
  height: string | number | undefined,
  depth_m: number | null | undefined,
): number {
  if (height == null || height === "") return 0;
  const n = typeof height === "number" ? height : Number(height);
  if (Number.isFinite(n)) {
    // 150 meant as millimetres would be a load 150 m above the beam. Up to a
    // depth from the shear centre stays open: a load on a rail or a bracket
    // acts above the top flange.
    const limit = depth_m != null && depth_m > 0 ? depth_m : 2;
    if (Math.abs(n) > limit) {
      throw new Error(
        `load_height ${n} m is further from the shear centre than ${depth_m ? `the beam is deep (${depth_m} m)` : "2 m (this section has no depth on record)"}: give metres above the shear centre, e.g. 0.15 for the top flange of a 300 mm deep beam.`,
      );
    }
    return n;
  }
  const word = String(height)
    .toLowerCase()
    .replace(/[^a-z]/g, "");
  if (["shearcentre", "shearcenter", "centre", "center"].includes(word)) {
    return 0;
  }
  const flange = ["topflange", "top"].includes(word)
    ? 1
    : ["bottomflange", "bottom"].includes(word)
      ? -1
      : 0;
  if (flange === 0) {
    throw new Error(
      `load_height "${String(height)}": give "top_flange", "shear_centre", "bottom_flange" or a height in metres above the shear centre.`,
    );
  }
  if (!(depth_m != null && depth_m > 0)) {
    throw new Error(
      `load_height "${String(height)}": this section has no depth on record, so give the height in metres above the shear centre.`,
    );
  }
  return (flange * depth_m) / 2;
}

/**
 * The C2 for a load at `zg`, or null where FERS has no value: another support,
 * or a point load away from mid-span. A uniform load and a mid-span point load
 * together take the C2 that gives the lower M_cr.
 */
export function checkBeamC2(
  p: Pick<CheckBeamParams, "support" | "udl" | "point_load" | "point_position">,
  zg: number,
): number | null {
  if ((p.support ?? "simply_supported") !== "simply_supported") return null;
  const udl = p.udl != null && p.udl !== 0;
  const point = p.point_load != null && p.point_load !== 0;
  if (point && Math.abs((p.point_position ?? 0.5) - 0.5) > 0.01) return null;
  if (udl && point) {
    return zg > 0
      ? Math.max(CHECK_BEAM_C2.udl, CHECK_BEAM_C2.mid_point)
      : Math.min(CHECK_BEAM_C2.udl, CHECK_BEAM_C2.mid_point);
  }
  if (point) return CHECK_BEAM_C2.mid_point;
  if (udl) return CHECK_BEAM_C2.udl;
  return null;
}

export type CheckBeamSupport = NonNullable<CheckBeamParams["support"]>;

/**
 * Buckling lengths as factors of the span, for an axially loaded check beam.
 * Flexural k is the textbook Euler value for the end fixity. Twist takes the
 * same span except at a cantilever's free tip: a "fixed" end holds twist but
 * nothing says it holds warping, so fixed–fixed keeps L_T = L (on the safe
 * side) rather than 0.5 L.
 */
export const CHECK_BEAM_BUCKLING_FACTORS: Record<
  CheckBeamSupport,
  { k: number; k_t: number }
> = {
  simply_supported: { k: 1, k_t: 1 },
  cantilever: { k: 2, k_t: 2 },
  fixed: { k: 0.5, k_t: 1 },
};

/**
 * A single-span beam carrying an EN 1993-1-1 (EC3) steel member check: a ULS load
 * combination (ulsFactor × the load) plus an Ec3Steel unity check over ONE member,
 * so buckling and lateral-torsional-buckling lengths default to the full span;
 * an `axial_compression` sets the buckling lengths from the support instead
 * (CHECK_BEAM_BUCKLING_FACTORS). Solve it (via solveForUser / run_unity_checks)
 * and read the unity-check results for bending, shear, N+M, and LTB
 * utilizations. The section must be a named
 * library section (it carries the wel/wpl moduli + warping constant the check
 * needs). LTB requires the solver at >= 0.2.42 (the major-axis LTB fix);
 * `restrained: true` (continuously restrained compression flange) skips it.
 */
export function buildCheckBeam(
  p: CheckBeamParams,
  resolve: SectionResolver = getSteelSection,
): Record<string, unknown> {
  const geom = resolve(p.section);
  if (!geom) {
    throw new MissError(
      `Unknown section "${p.section}". Use a library name like IPE300, HEA200, "RHS 100x50x5" or "UB 457x191x67".`,
      [miss("section", p.section)],
    );
  }
  if (geom.wpl_z == null || geom.i_w == null) {
    throw new Error(
      `Section "${p.section}" lacks the section moduli / warping constant required for an EC3 check.`,
    );
  }
  const axial = p.axial_compression ?? 0;
  if (p.udl == null && p.point_load == null && axial === 0) {
    throw new Error(
      "Provide a load: `udl` (kN/m; aliases load_kN_per_m, uniform_load) and/or `point_load` (kN).",
    );
  }
  if (p.c1 != null && !(p.c1 > 0)) {
    throw new Error(
      "`c1` must be a positive number (1.0 is a uniform moment).",
    );
  }
  const L = p.span_m;
  const support = p.support ?? "simply_supported";
  const ltb = !(p.restrained ?? false);
  // A load on the top flange lowers M_cr; the engine reads its height only
  // through C2, which it does not tabulate.
  const above = checkBeamLoadHeight(p.load_height, geom.h);
  if (p.c2 != null && (p.load_height == null || p.load_height === "")) {
    throw new Error(
      "`c2` only weighs the load height: give `load_height` with it, or leave `c2` out.",
    );
  }
  let height: { z_g: number; c2: number } | undefined;
  if (ltb && above !== 0) {
    // The engine's z_g is positive where the load lowers M_cr: above the shear
    // centre for a downward load, below it for an uplift.
    const loads = [p.udl, p.point_load].filter(
      (v): v is number => v != null && v !== 0,
    );
    if (loads.some((v) => v > 0) && loads.some((v) => v < 0)) {
      throw new Error(
        "load_height with loads acting both up and down: check each direction in a call of its own.",
      );
    }
    const zg = loads.some((v) => v < 0) ? -above : above;
    const c2 = p.c2 ?? checkBeamC2(p, zg);
    if (c2 == null) {
      throw new Error(
        "A load height needs C2. FERS has it for a simply supported span under a uniform load and/or one point load at mid-span; for this beam give `c2` (NCCI SN003), or leave load_height out for a load at the shear centre.",
      );
    }
    if (!(c2 > 0)) {
      throw new Error(
        "`c2` must be a positive number: with a load height, C2 = 0 would ignore it.",
      );
    }
    height = { z_g: zg, c2 };
  }
  const mat: MaterialPreset = p.material ?? "steel_S235";
  const uls = p.ulsFactor ?? CHECK_BEAM_ULS_FACTOR;

  const section = namedSection(1, 1, p.section, geom);

  // Single member → buckling / LTB length = the full span.
  const nodes: Array<{
    id: number;
    X: number;
    Y: number;
    Z: number;
    nodal_support: number | null;
  }> = [
    { id: 1, X: 0, Y: 0, Z: 0, nodal_support: 1 },
    {
      id: 2,
      X: L,
      Y: 0,
      Z: 0,
      nodal_support: support === "cantilever" ? null : 2,
    },
  ];
  const members = [memberRecord(1, 1, 2, 1)];

  let nodal_supports;
  if (support === "cantilever") {
    nodal_supports = [nodalSupport(1, "Fixed", "Fixed", "Fixed")];
  } else if (support === "fixed") {
    nodal_supports = [
      nodalSupport(1, "Fixed", "Fixed", "Fixed"),
      // Held along the member, end B would take the axial load straight into
      // its own support and leave the member with none.
      nodalSupport(2, axial !== 0 ? "Free" : "Fixed", "Fixed", "Fixed"),
    ];
  } else {
    nodal_supports = pinAndRoller(!ltb);
  }

  let distributed_loads: unknown[] = [];
  let member_point_loads: unknown[] = [];
  if (p.udl != null) {
    const wN = p.udl * 1000;
    distributed_loads = [
      {
        id: 1,
        member: 1,
        magnitude: wN,
        direction: [0, -1, 0],
        start_frac: 0,
        end_frac: 1,
        end_magnitude: wN,
      },
    ];
  }
  if (p.point_load != null) {
    const pos = p.point_position ?? (support === "cantilever" ? 1 : 0.5);
    member_point_loads = [
      {
        id: 1,
        member: 1,
        magnitude: p.point_load * 1000,
        direction: [0, -1, 0],
        position: Math.min(Math.max(pos, 0), 1),
        axes: "global",
      },
    ];
  }

  const nodal_loads: unknown[] = [];
  const bucklingLengths: Record<string, number> = {};
  if (axial !== 0) {
    nodal_loads.push({
      id: 1,
      node: 2,
      direction: [-1, 0, 0],
      magnitude: axial * 1000,
      load_type: "force",
    });
    const { k, k_t } = CHECK_BEAM_BUCKLING_FACTORS[support];
    if (k !== 1) {
      bucklingLengths.effective_length_factor_y = k;
      bucklingLengths.effective_length_factor_z = k;
    }
    // The engine has no twist factor, only a length; without one L_T is the
    // LTB length, which is the span.
    if (k_t !== 1) bucklingLengths.buckling_length_t = k_t * L;
  }

  return {
    schema_version: 1,
    settings: settings(`EC3 check — ${p.section} ${L} m (${support})`),
    model: {
      nodes,
      members,
      member_sets: [
        {
          id: 1,
          classification: "Beam",
          member_ids: [1],
          buckling_restraints: [],
          ...bucklingLengths,
        },
      ],
      materials: [material(1, mat)],
      sections: [section],
      nodal_supports,
      ...modelExtras(),
    },
    analysis: {
      // The peak of the deflected shape is what check_beam reports as the
      // characteristic deflection; without this the engine leaves it out.
      options: {
        ...analysisOptions("LINEAR"),
        include_member_deflected_shape: true,
      },
      load_cases: [
        {
          id: 1,
          name: "Q",
          nodal_loads,
          nodal_moments: [],
          distributed_loads,
          surface_loads: [],
          member_point_loads,
          member_point_moments: [],
          plate_pressures: [],
        },
      ],
      load_combinations: [
        {
          id: 1,
          name: "ULS",
          load_case_factors: [{ load_case_id: 1, factor: uls }],
          situation: "ULS",
          check: "ULS",
          limit_state: "ULS",
        },
      ],
      imperfection_cases: [],
      unity_checks: [ec3MemberCheck(ltb, p.c1, height)],
    },
  };
}

// ── check_beam to AISC 360 ──────────────────────────────────────────────────

/**
 * The steel code a check_beam call asks for: `code` when given, else AISC
 * 360-22 for an ASTM grade and EN 1993-1-1 for the rest.
 */
export function steelCheckCode(
  code: unknown,
  designMethod: unknown,
  material: string | undefined,
):
  | { ok: true; aisc: boolean; method: "LRFD" | "ASD" }
  | { ok: false; field: "code" | "design_method"; error: string } {
  const codeText = String(code ?? "")
    .replace(/[\s-]/g, "")
    .toUpperCase();
  const parts = /^(EC3|EN19931(?:1)?|AISC(?:360(?:22)?)?(LRFD|ASD)?)$/.exec(
    codeText,
  );
  if (codeText && !parts) {
    return {
      ok: false,
      field: "code",
      error: `code "${String(code)}": give 'EC3', 'AISC 360-22' or 'AISC 360-22 ASD'.`,
    };
  }
  // "AISC 360-22 ASD" carries its method; design_method is REST's own field.
  const method = String(parts?.[2] ?? designMethod ?? "LRFD").toUpperCase();
  if (method !== "LRFD" && method !== "ASD") {
    return {
      ok: false,
      field: "design_method",
      error: `design_method "${String(designMethod)}": give 'LRFD' or 'ASD'.`,
    };
  }
  const astm = material != null && /^steel_A\d/.test(material);
  return {
    ok: true,
    aisc: codeText ? codeText.startsWith("AISC") : astm,
    method,
  };
}

/**
 * A check_beam model turned to AISC 360-22: one ASCE 7 combination (LRFD 1.6 or
 * ASD 1.0 on the load given, unless a factor is given) and the AISC check, with
 * the frame braced since one span on its supports does not sway.
 */
export function asAiscCheckBeam(
  model: Record<string, unknown>,
  opts: {
    method: "LRFD" | "ASD";
    ulsFactor?: number;
    restrained: boolean;
    cb?: number;
  },
): Record<string, unknown> {
  const analysis = model.analysis as Record<string, unknown>;
  const asd = opts.method === "ASD";
  analysis.load_combinations = [
    {
      id: 1,
      name: asd ? "ASD" : "LRFD",
      load_case_factors: [
        { load_case_id: 1, factor: opts.ulsFactor ?? (asd ? 1.0 : 1.6) },
      ],
      situation: asd ? "ASCE 7-22 §2.4" : "ASCE 7-22 §2.3",
      check: "ULS",
      limit_state: "ULS",
      ...(asd ? { design_basis: "AllowableStress" } : {}),
    },
  ];
  analysis.unity_checks = [
    {
      id: "aisc360",
      name: `AISC 360-22 member check (${opts.method})`,
      applies_to: { type: "AllMembers" },
      spec: {
        Aisc360Steel: {
          design_method: asd ? "Asd" : "Lrfd",
          stability_method: "DirectAnalysis",
          braced_frame: true,
          include_buckling: true,
          include_ltb: !opts.restrained,
          ...(opts.cb != null ? { cb: opts.cb } : {}),
        },
      },
    },
  ];
  return model;
}

// ── check_beam for timber ────────────────────────────────────────────────────

/** "75x225", "C24 75 x 225": b x h in mm, the larger taken as the depth. */
export function timberSize(
  section: string,
): { b_mm: number; h_mm: number } | null {
  const m = /(\d+(?:\.\d+)?)\s*[x×*]\s*(\d+(?:\.\d+)?)/i.exec(section);
  if (!m) return null;
  const [a, c] = [Number(m[1]), Number(m[2])];
  if (!(a > 0 && c > 0)) return null;
  return { b_mm: Math.min(a, c), h_mm: Math.max(a, c) };
}

export function isTimberPreset(key: string): boolean {
  return MATERIALS[key as MaterialPreset]?.family === "Timber";
}

export interface CheckTimberBeamParams {
  span_m: number;
  b_mm: number;
  h_mm: number;
  support?: CheckBeamSupport;
  material: MaterialPreset;
  /** kN/m, variable: its duration is `loadDuration`. */
  udl?: number;
  point_load?: number;
  point_position?: number;
  /** kN/m, permanent: include the self-weight in it. */
  dead_load?: number;
  serviceClass?: number;
  loadDuration?: LoadDuration;
  psi2?: number;
  ulsFactor?: number;
  restrained?: boolean;
}

/** ψ2 when none is given: EN 1990 Table A1.1, imposed categories A/B or snow/wind. */
function defaultPsi2(d: LoadDuration): number {
  if (d === "Permanent") return 1;
  if (d === "ShortTerm" || d === "Instantaneous") return 0;
  return 0.3;
}

/**
 * What check_beam's two rectangle checks (timber, concrete) share: one span
 * along X, a permanent case G (dead_load) and a variable case Q (udl,
 * point_load) with its ψ2, ULS (6.10) and the SLS characteristic combination.
 * `duration` is timber's: without it the cases carry no load-duration class.
 * `asce7`: D and L with their actions, 1.2D + 1.6L, 1.4D and D + L instead.
 */
function gqBeam(p: {
  span_m: number;
  support: CheckBeamSupport;
  udl?: number;
  point_load?: number;
  point_position?: number;
  dead_load?: number;
  ulsFactor?: number;
  psi2: number;
  duration: LoadDuration | null;
  restrained?: boolean;
  asce7?: boolean;
}) {
  const hasQ = p.udl != null || p.point_load != null;
  const hasG = p.dead_load != null && p.dead_load !== 0;
  if (!hasQ && !hasG) {
    throw new Error(
      "Provide a load: `udl` (kN/m) and/or `point_load` (kN), variable; `dead_load` (kN/m), permanent.",
    );
  }
  const L = p.span_m;
  const uls = p.ulsFactor ?? (p.asce7 ? 1.6 : CHECK_BEAM_ULS_FACTOR);
  const nodes = [
    { id: 1, X: 0, Y: 0, Z: 0, nodal_support: 1 },
    {
      id: 2,
      X: L,
      Y: 0,
      Z: 0,
      nodal_support: p.support === "cantilever" ? null : 2,
    },
  ];
  const nodal_supports =
    p.support === "cantilever"
      ? [nodalSupport(1, "Fixed", "Fixed", "Fixed")]
      : p.support === "fixed"
        ? [
            nodalSupport(1, "Fixed", "Fixed", "Fixed"),
            nodalSupport(2, "Fixed", "Fixed", "Fixed"),
          ]
        : pinAndRoller(p.restrained);

  const emptyCase = (id: number, name: string) => ({
    id,
    name,
    nodal_loads: [],
    nodal_moments: [],
    distributed_loads: [] as unknown[],
    surface_loads: [],
    member_point_loads: [] as unknown[],
    member_point_moments: [],
    plate_pressures: [],
  });
  const udl = (id: number, kNm: number) => ({
    id,
    member: 1,
    magnitude: kNm * 1000,
    direction: [0, -1, 0],
    start_frac: 0,
    end_frac: 1,
    end_magnitude: kNm * 1000,
  });

  const load_cases: Record<string, unknown>[] = [];
  if (hasG) {
    load_cases.push({
      ...emptyCase(1, p.asce7 ? "D" : "G"),
      distributed_loads: [udl(1, p.dead_load!)],
      ...(p.asce7 ? { action: "Dead" } : {}),
      ...(p.duration ? { load_duration: "Permanent" } : {}),
      psi_2: 1,
    });
  }
  if (hasQ) {
    const q = emptyCase(2, p.asce7 ? "L" : "Q");
    if (p.udl != null) q.distributed_loads = [udl(2, p.udl)];
    if (p.point_load != null) {
      const pos = p.point_position ?? (p.support === "cantilever" ? 1 : 0.5);
      q.member_point_loads = [
        {
          id: 1,
          member: 1,
          magnitude: p.point_load * 1000,
          direction: [0, -1, 0],
          position: Math.min(Math.max(pos, 0), 1),
          axes: "global",
        },
      ];
    }
    load_cases.push({
      ...q,
      ...(p.asce7 ? { action: "Live" } : {}),
      ...(p.duration ? { load_duration: p.duration } : {}),
      psi_2: p.psi2,
    });
  }

  const asceSituation = { ULS: "ASCE 7-22 §2.3", SLS: "Service" };
  const combo = (
    id: number,
    name: string,
    ls: "ULS" | "SLS",
    f: [number, number][],
  ) => ({
    id,
    name,
    load_case_factors: f.map(([load_case_id, factor]) => ({
      load_case_id,
      factor,
    })),
    situation: p.asce7
      ? asceSituation[ls]
      : ls === "ULS"
        ? "Persistent"
        : "Characteristic",
    check: ls,
    limit_state: ls,
  });
  const G = (gamma: number): [number, number][] => (hasG ? [[1, gamma]] : []);
  const Q = (gamma: number): [number, number][] => (hasQ ? [[2, gamma]] : []);
  if (p.asce7) {
    const load_combinations = [
      hasQ
        ? combo(1, hasG ? `1.2D + ${uls}L` : `${uls}L`, "ULS", [
            ...G(1.2),
            ...Q(uls),
          ])
        : combo(1, "1.4D", "ULS", G(1.4)),
      ...(hasG && hasQ ? [combo(2, "1.4D", "ULS", G(1.4))] : []),
      combo(3, hasG && hasQ ? "D + L" : hasG ? "D" : "L", "SLS", [
        ...G(1),
        ...Q(1),
      ]),
    ];
    return { nodes, nodal_supports, load_cases, load_combinations };
  }
  const load_combinations = [
    combo(1, hasG && hasQ ? `ULS 1.35G + ${uls}Q` : "ULS", "ULS", [
      ...G(1.35),
      ...Q(uls),
    ]),
    // Timber: permanent alone has the lowest k_mod, so it can govern a heavy dead load.
    ...(hasG && hasQ ? [combo(2, "ULS 1.35G", "ULS", G(1.35))] : []),
    combo(3, "SLS characteristic", "SLS", [...G(1), ...Q(1)]),
  ];

  return { nodes, nodal_supports, load_cases, load_combinations };
}

/**
 * check_beam for timber: a solid rectangle in an EN 338 / EN 14080 grade,
 * a permanent case G (dead_load) and a variable case Q (udl, point_load) with
 * their durations and ψ2, ULS (6.10) and SLS characteristic combinations, and
 * two EN 1995-1-1 checks: one over ULS (§6.1–6.3), one over SLS (deflection),
 * so both breakdowns come back.
 */
export function buildCheckTimberBeam(
  p: CheckTimberBeamParams,
): Record<string, unknown> {
  const sc = p.serviceClass ?? 1;
  if (![1, 2, 3].includes(sc)) {
    throw new Error("`service_class` is 1, 2 or 3 (EN 1995-1-1 §2.3.1.3).");
  }
  const L = p.span_m;
  const support = p.support ?? "simply_supported";
  const duration = p.loadDuration ?? "MediumTerm";
  const psi2 = p.psi2 ?? defaultPsi2(duration);
  const b = p.b_mm / 1000;
  const h = p.h_mm / 1000;
  const section = {
    ...rectangleSection(1, 1, h, b),
    name: `${p.b_mm}x${p.h_mm}`,
  };
  const { nodes, nodal_supports, load_cases, load_combinations } = gqBeam({
    ...p,
    support,
    psi2,
    duration,
  });

  const check = (id: string, ls: "ULS" | "SLS") => ({
    id,
    name: `EN 1995-1-1 ${ls}`,
    applies_to: { type: "AllMembers" },
    spec: {
      Ec5Timber: {
        service_class: sc,
        include_buckling: true,
        include_ltb: !(p.restrained ?? false),
      },
    },
    limit_state: ls,
  });

  return {
    schema_version: 1,
    settings: settings(`EC5 check — ${section.name} ${L} m (${support})`),
    model: {
      nodes,
      members: [memberRecord(1, 1, 2, 1)],
      member_sets: [
        {
          id: 1,
          classification: "Beam",
          member_ids: [1],
          buckling_restraints: [],
        },
      ],
      materials: [material(1, p.material)],
      sections: [section],
      nodal_supports,
      ...modelExtras(),
    },
    analysis: {
      options: {
        ...analysisOptions("LINEAR"),
        include_member_deflected_shape: true,
      },
      load_cases,
      load_combinations,
      imperfection_cases: [],
      unity_checks: [check("ec5", "ULS"), check("ec5_sls", "SLS")],
    },
  };
}

// ── check_beam for reinforced concrete ───────────────────────────────────────

export function isConcretePreset(key: string): boolean {
  return MATERIALS[key as MaterialPreset]?.family === "Concrete";
}

export interface BarCount {
  count: number;
  dia_mm: number;
}

const usBarMm = (size: string): number | null => {
  const inches = usBarInches(Number(size));
  return inches == null ? null : Number((inches * 25.4).toPrecision(12));
};

/** "4 No. 8" is four #8 bars in the US and four 8 mm bars in the UK. */
const isAmbiguousBar = (text: string) => {
  const no = /\bno\.?\s*(\d+)\b(?!\s*mm)/i.exec(text);
  return no != null && usBarInches(Number(no[1])) != null;
};

/** "4ø20", "4H20", "4 x 20 mm", or US sizes "4 #8": a number of bars and their diameter in mm. */
export function parseBars(text: string): BarCount | null {
  if (text.includes("#")) {
    const us = /^\D*(\d+)\D*#\s*(\d+)\s*(?:bars?)?\s*$/i.exec(text);
    const dia_mm = us && usBarMm(us[2]!);
    return us && dia_mm && Number(us[1]) > 0
      ? { count: Number(us[1]), dia_mm }
      : null;
  }
  if (isAmbiguousBar(text)) return null;
  const m = /^\D*(\d+)\D+(\d+(?:\.\d+)?)\s*(?:mm)?\s*$/i.exec(text);
  if (!m) return null;
  const [count, dia_mm] = [Number(m[1]), Number(m[2])];
  return count > 0 && dia_mm > 0 ? { count, dia_mm } : null;
}

/** "ø8-200", "H8@200", "8/200 mm", or US "#3@8" with the spacing in inches: diameter and spacing in mm. */
export function parseLinks(
  text: string,
): { dia_mm: number; spacing_mm: number } | null {
  if (text.includes("#")) {
    const us =
      /^\D*#\s*(\d+)\D+(\d+(?:\.\d+)?)\s*(in\.?|inch(?:es)?|["″”]|mm)?\s*(?:o\.?\s*c\.?)?\s*$/i.exec(
        text,
      );
    const dia_mm = us && usBarMm(us[1]!);
    const spacing = Number(us?.[2]);
    // "#3@200" says no unit, and 200 in is no spacing.
    if (!us || !dia_mm || !(spacing > 0) || (!us[3] && spacing > 60))
      return null;
    const inches = us[3]?.toLowerCase() !== "mm";
    const spacing_mm = inches
      ? Number((spacing * 25.4).toPrecision(12))
      : spacing;
    return { dia_mm, spacing_mm };
  }
  if (isAmbiguousBar(text)) return null;
  const m = /^\D*(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)\s*(?:mm)?\s*$/i.exec(text);
  if (!m) return null;
  const [dia_mm, spacing_mm] = [Number(m[1]), Number(m[2])];
  return dia_mm > 0 && spacing_mm > 0 ? { dia_mm, spacing_mm } : null;
}

export const CHECK_CONCRETE_COVER_MM = 30;
/** 1.5 in: ACI 318-19 Table 20.5.1.3.1, beams not exposed to weather. */
export const CHECK_ACI_COVER_MM = 38.1;

export type ConcreteSize = {
  b_mm: number;
  h_mm: number;
  /** "300x500" or "12x20 in", as the section is named. */
  label: string;
};

/** "300x500" in mm or "12x20 in": width x depth, in the order given. */
export function concreteSize(
  section: string,
): ({ ok: true } & ConcreteSize) | { ok: false; error: string } {
  const unit = String.raw`(inch(?:es)?|in|["″”]|mm|cm|m)?\.?`;
  const m = new RegExp(
    String.raw`(\d+(?:\.\d+)?)\s*${unit}\s*[x×*]\s*(\d+(?:\.\d+)?)\s*${unit}(?:\s|$|,|\))`,
    "i",
  ).exec(section);
  const [b, h] = [Number(m?.[1]), Number(m?.[3])];
  if (!m || !(b > 0 && h > 0)) {
    return {
      ok: false,
      error: `For concrete, give section as width x depth, "300x500" in mm or "12x20 in"; got "${section}".`,
    };
  }
  const unitName = (m[4] ?? m[2])?.toLowerCase();
  if (!unitName && Math.max(b, h) < 100) {
    return {
      ok: false,
      error: `section "${section}" is too small for mm: say the unit, as in "12x20 in" or "30x50 cm".`,
    };
  }
  const metric = { mm: 1, cm: 10, m: 1000 }[unitName ?? "mm"];
  const mm = (v: number) => Number((v * (metric ?? 25.4)).toPrecision(12));
  return {
    ok: true,
    b_mm: mm(b),
    h_mm: mm(h),
    label: metric ? `${mm(b)}x${mm(h)}` : `${b}x${h} in`,
  };
}

/**
 * The code a concrete check_beam is asked for: `code` when given, else ACI
 * 318-19 for a concrete named by its f'c and EN 1992-1-1 for a class.
 */
export function concreteCheckCode(
  code: unknown,
  byFc: boolean,
): { ok: true; aci: boolean } | { ok: false; error: string } {
  const text = String(code ?? "")
    .replace(/[\s_-]/g, "")
    .toUpperCase();
  if (text && !/^(EC2|EN1992(11)?|ACI(318(19)?)?)$/.test(text)) {
    return {
      ok: false,
      error: `code "${String(code)}": for concrete, give 'EC2' (EN 1992-1-1) or 'ACI 318-19'.`,
    };
  }
  const aci = text ? text.startsWith("ACI") : byFc;
  if (!aci && byFc) {
    return {
      ok: false,
      error: `EN 1992-1-1 reads a strength class: give material as "C30/37" for it, or code 'ACI 318-19' for a concrete by its f'c.`,
    };
  }
  return { ok: true, aci };
}

export interface CheckConcreteBeamParams {
  span_m: number;
  b_mm: number;
  h_mm: number;
  support?: CheckBeamSupport;
  material: MaterialChoice;
  /** EC2 unless true. */
  aci?: boolean;
  /** The section's name: `${b_mm}x${h_mm}` when left out. */
  label?: string;
  /** kN/m, variable. */
  udl?: number;
  point_load?: number;
  point_position?: number;
  /** kN/m, permanent: include the self-weight in it. */
  dead_load?: number;
  psi2?: number;
  ulsFactor?: number;
  /** mm, to the links, or to the bars where there are none. */
  cover_mm?: number;
  /** At the underside. */
  bottom?: BarCount;
  top?: BarCount;
  links?: { dia_mm: number; spacing_mm: number; legs?: number };
}

/**
 * check_beam for reinforced concrete: a solid rectangle with its bars and
 * links, the cases and combinations of `gqBeam`, and two checks to EN 1992-1-1
 * or ACI 318-19: one over ULS (bending, shear, detailing), one over SLS
 * (stresses, cracks, deflection). Without bars the checks answer with the
 * reinforcement the loads ask for.
 */
export function buildCheckConcreteBeam(
  p: CheckConcreteBeamParams,
): Record<string, unknown> {
  const L = p.span_m;
  const support = p.support ?? "simply_supported";
  const b = p.b_mm / 1000;
  const h = p.h_mm / 1000;
  const face = (f: BarCount | undefined) =>
    f ? { count: f.count, diameter: f.dia_mm / 1000 } : null;

  let reinforcement: SectionReinforcement | undefined;
  if (p.bottom || p.top || p.links) {
    const r = reinforcementOfLayout(h, b, {
      cover:
        (p.cover_mm ?? (p.aci ? CHECK_ACI_COVER_MM : CHECK_CONCRETE_COVER_MM)) /
        1000,
      bottom: face(p.bottom),
      top: face(p.top),
      links: p.links
        ? {
            diameter: p.links.dia_mm / 1000,
            spacing: p.links.spacing_mm / 1000,
            legsY: p.links.legs ?? 2,
            legsZ: 2,
          }
        : null,
    });
    if ("error" in r) {
      throw new Error(
        `The cover, the links and the bars leave no ${r.error === "noWidth" ? "width" : "depth"} in a ${p.label?.endsWith(" in") ? p.label : `${p.b_mm}x${p.h_mm} mm`} section.`,
      );
    }
    reinforcement = r;
  }
  const section = {
    ...rectangleSection(1, 1, h, b),
    name: p.label ?? `${p.b_mm}x${p.h_mm}`,
    ...(reinforcement ? { reinforcement } : {}),
  };
  const { nodes, nodal_supports, load_cases, load_combinations } = gqBeam({
    ...p,
    support,
    psi2: p.psi2 ?? 0.3,
    duration: null,
    asce7: p.aci,
  });

  const check = (id: string, ls: "ULS" | "SLS") => ({
    id,
    name: `${p.aci ? "ACI 318-19" : "EN 1992-1-1"} ${ls}`,
    applies_to: { type: "AllMembers" },
    spec: p.aci
      ? { Aci318Concrete: { member_role: "Beam" } }
      : { Ec2Concrete: { member_role: "Beam" } },
    limit_state: ls,
  });

  return {
    schema_version: 1,
    settings: settings(
      `${p.aci ? "ACI 318" : "EC2"} check — ${section.name} ${L} m (${support})`,
    ),
    model: {
      nodes,
      members: [memberRecord(1, 1, 2, 1)],
      member_sets: [
        {
          id: 1,
          classification: "Beam",
          member_ids: [1],
          buckling_restraints: [],
        },
      ],
      materials: [material(1, p.material)],
      sections: [section],
      nodal_supports,
      ...modelExtras(),
    },
    analysis: {
      options: {
        ...analysisOptions("LINEAR"),
        include_member_deflected_shape: true,
      },
      load_cases,
      load_combinations,
      imperfection_cases: [],
      unity_checks: p.aci
        ? [check("aci318", "ULS"), check("aci318_sls", "SLS")]
        : [check("ec2", "ULS"), check("ec2_sls", "SLS")],
    },
  };
}
