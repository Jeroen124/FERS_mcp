// src/lib/solveAssumptions.ts
//
// What a model's numbers rest on, stated in the answers that hand them out. In
// the agent eval of 2026-12-02 and again on 2026-12-08, agents told to "ignore
// shear deformation" built frames from library sections, never opened
// set_analysis, and called FERS's sway (6–7 % above the bending-only reference)
// trustworthy: nothing they read said shear deformation was on.

type Doc = Record<string, unknown>;

export interface SolveAssumptions {
  order: string;
  shear_deformation: string;
  self_weight: string;
}

const SECTION_NAMES_LISTED = 5;

const hasShearArea = (s: Doc) =>
  [s.a_sy, s.a_sz].some((a) => typeof a === "number" && a > 0);

function orderText(options: Doc): string {
  const order = String(options.order ?? "LINEAR").toUpperCase();
  if (order !== "NONLINEAR") {
    return "first order (LINEAR): equilibrium on the undeformed geometry, no P-Delta";
  }
  const method =
    typeof options.nonlinear_method === "string"
      ? options.nonlinear_method.toUpperCase()
      : null;
  return method
    ? `second order (NONLINEAR), ${method}`
    : "second order (NONLINEAR), no nonlinear_method given: the engine uses COROTATIONAL, or P_DELTA once a member hinge is present";
}

function shearText(options: Doc, sections: Doc[]): string {
  if (options.include_shear_deformation === false) {
    return "off: bending only (Euler-Bernoulli), as a hand calculation assumes";
  }
  const withArea = sections.filter(hasShearArea);
  if (!withArea.length) {
    return "on, but no section here has a shear area (a_sy / a_sz), so every member deflects by bending only";
  }
  const which =
    withArea.length === sections.length
      ? "every section"
      : withArea.length <= SECTION_NAMES_LISTED
        ? withArea.map((s) => String(s.name ?? s.id)).join(", ")
        : `${withArea.length} of ${sections.length} sections`;
  return `on for ${which}: members deflect by shear as well as bending, so deflections and sway come out above a bending-only (Euler-Bernoulli) hand calculation. set_analysis options {"include_shear_deformation": false} leaves it out`;
}

function selfWeightText(options: Doc): string {
  if (options.enable_self_weight !== true) {
    return "off: only the loads you applied";
  }
  const caseId = options.self_weight_load_case_id;
  return caseId == null
    ? "on, in a load case of its own"
    : `on, in load case ${String(caseId)}`;
}

/**
 * The three choices that move a frame's numbers most without the caller seeing
 * them in the geometry. Undefined for a document without analysis.options (a
 * results block alone, as the browser posts back).
 */
export function solveAssumptions(doc: unknown): SolveAssumptions | undefined {
  if (!doc || typeof doc !== "object") return undefined;
  const d = doc as Doc;
  const options = (d.analysis as Doc | undefined)?.options;
  if (!options || typeof options !== "object" || Array.isArray(options)) {
    return undefined;
  }
  const sections = (d.model as Doc | undefined)?.sections;
  return {
    order: orderText(options as Doc),
    shear_deformation: shearText(
      options as Doc,
      Array.isArray(sections) ? (sections as Doc[]) : [],
    ),
    self_weight: selfWeightText(options as Doc),
  };
}

/** solveAssumptions over model JSON text; undefined when it does not parse. */
export function solveAssumptionsOfJson(
  modelJson: string,
): SolveAssumptions | undefined {
  try {
    return solveAssumptions(JSON.parse(modelJson));
  } catch {
    return undefined;
  }
}
