// src/lib/engineEnumAliases.ts
// ─────────────────────────────────────────────────────────────────────────────
// Older enum spellings the engine still reads, and the schema's spelling of each.
//
// The Rust enums accept these through `#[serde(alias = …)]`, which utoipa leaves
// out of the generated OpenAPI. The validator must accept exactly these and no
// more: a looser match ("ignore case and underscores") passed `RIGID_MEMBER`,
// which the engine refuses. Keyed by the OpenAPI component name.
// `engineEnumAliases.test.ts` checks every entry against the pinned engine.
// FERS_core keeps the same table in `fers_core/settings/engine_aliases.py`.
// ─────────────────────────────────────────────────────────────────────────────

export const ENGINE_ENUM_ALIASES: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  AnalysisOrder: {
    Linear: "LINEAR",
    linear: "LINEAR",
    Nonlinear: "NONLINEAR",
    nonlinear: "NONLINEAR",
  },
  RigidStrategy: {
    Linear_MPC: "LinearMpc",
    linear_mpc: "LinearMpc",
    Rigid_Member: "RigidMember",
    rigid_member: "RigidMember",
  },
  NonlinearMethod: {
    P_Delta: "P_DELTA",
    p_delta: "P_DELTA",
    PDelta: "P_DELTA",
    pdelta: "P_DELTA",
    Corotational: "COROTATIONAL",
    corotational: "COROTATIONAL",
    COROT: "COROTATIONAL",
    corot: "COROTATIONAL",
  },
  PdeltaFormulation: {
    Consistent: "CONSISTENT",
    consistent: "CONSISTENT",
    Simplified: "SIMPLIFIED",
    simplified: "SIMPLIFIED",
    commercial: "SIMPLIFIED",
  },
  PdeltaMode: {
    Full: "FULL",
    full: "FULL",
    InPlaneOnly: "IN_PLANE_ONLY",
    in_plane_only: "IN_PLANE_ONLY",
    commercial: "IN_PLANE_ONLY",
  },
  Dimensionality: { "2d": "2D", "3d": "3D" },
  MassFormulation: {
    Consistent: "CONSISTENT",
    consistent: "CONSISTENT",
    Lumped: "LUMPED",
    lumped: "LUMPED",
  },
  SeismicMethod: {
    ModalResponseSpectrum: "MODAL_RESPONSE_SPECTRUM",
    mrsa: "MODAL_RESPONSE_SPECTRUM",
    MRSA: "MODAL_RESPONSE_SPECTRUM",
    LateralForce: "LATERAL_FORCE",
    lateral_force: "LATERAL_FORCE",
    Both: "BOTH",
    both: "BOTH",
  },
  SpectrumType: {
    Type1: "TYPE1",
    type1: "TYPE1",
    "1": "TYPE1",
    Type2: "TYPE2",
    type2: "TYPE2",
    "2": "TYPE2",
  },
  ModalCombination: { Cqc: "CQC", cqc: "CQC", Srss: "SRSS", srss: "SRSS" },
  DirectionalCombination: {
    Srss: "SRSS",
    srss: "SRSS",
    Percent30: "PERCENT30",
    percent_30: "PERCENT30",
    "100_30": "PERCENT30",
  },
  GroundMotionCombination: {
    Envelope: "ENVELOPE",
    envelope: "ENVELOPE",
    Mean: "MEAN",
    mean: "MEAN",
  },
  ForceUnit: { n: "N", kn: "kN" },
  PressureUnit: { pa: "Pa", kpa: "kPa", mpa: "MPa", gpa: "GPa" },
  SupportConditionType: {
    StiffnessCurve: "Spring",
    "Positive-only": "PositiveOnly",
    "Negative-only": "NegativeOnly",
  },
  LoadAxes: {
    Global: "global",
    GLOBAL: "global",
    Local: "local",
    LOCAL: "local",
  },
};

/** The settings of a seismic analysis and a time history that take a name. */
const NAMED_SETTINGS: Readonly<Record<string, string>> = {
  method: "SeismicMethod",
  modal_combination: "ModalCombination",
  directional_combination: "DirectionalCombination",
  spectrum_type: "SpectrumType",
  mass_formulation: "MassFormulation",
  combination: "GroundMotionCombination",
};

/** `settings` with those names, at any depth, as the schema and so a form's options spell them. */
export function inSchemaSpelling<T>(settings: T): T {
  if (!settings || typeof settings !== "object") return settings;
  if (Array.isArray(settings)) {
    // An accelerogram has thousands of plain numbers.
    return typeof settings[0] === "object"
      ? (settings.map(inSchemaSpelling) as T)
      : settings;
  }
  return Object.fromEntries(
    Object.entries(settings).map(([key, value]: [string, unknown]) => {
      const aliases = ENGINE_ENUM_ALIASES[NAMED_SETTINGS[key] ?? ""];
      return [
        key,
        typeof value === "string"
          ? (aliases?.[value] ?? value)
          : inSchemaSpelling(value),
      ];
    }),
  ) as T;
}

const setKey = (values: readonly unknown[]) =>
  values.map(String).sort().join("\u0000");

/**
 * Find an enum's aliases from the allowed values an ajv `enum` error reports,
 * since the error names the values, not the component. Each set is unique.
 */
export function aliasesForAllowedValues(
  schemas: Record<string, unknown> | undefined,
): (
  allowed: readonly unknown[],
) => Readonly<Record<string, string>> | undefined {
  const bySet = new Map<string, Readonly<Record<string, string>>>();
  for (const [name, aliases] of Object.entries(ENGINE_ENUM_ALIASES)) {
    const values = (schemas?.[name] as { enum?: unknown[] } | undefined)?.enum;
    if (Array.isArray(values)) bySet.set(setKey(values), aliases);
  }
  return (allowed) => bySet.get(setKey(allowed));
}
