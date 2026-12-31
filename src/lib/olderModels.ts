/**
 * What FERS wrote in a model itself and has corrected since, corrected in the
 * stored model too when it is opened or solved. Values of someone's own stay
 * where they can be told apart, and a buckling curve never gets milder. A model
 * saved
 *
 *   before 5 October 2026    has sections of the library without buckling curves,
 *                            for which the solver takes b;
 *   before 9 October 2026    has angles without their product of inertia, which
 *                            the solver takes as symmetric sections;
 *   before 15 December 2026  has EN tubes with square corners, 1 to 11 % too stiff;
 *   before 28 December 2026  has S420 and S450 on the curves of S460, and an I
 *                            of plates made in Studio on those of a rolled one;
 *   before 31 December 2026  has tubes and angles on their column curve in
 *                            lateral-torsional buckling (EN 1993-1-1 Table 6.4
 *                            has d), and start beams and beams of the
 *                            calculators whose ends could not turn sideways.
 */
import { freedCalculatorBeam } from "~/lib/calculator-beam/beamFeModel";
import { isSteelLike } from "~/lib/materialFamily";
import { getMaterials } from "~/lib/modelTree";
import { sameNumbers } from "~/lib/section/catalogueOutline";
import {
  bucklingCurves,
  lacksBucklingCurves,
  PROFILE_KIND,
  type BucklingCurve,
  type Fabrication,
} from "~/lib/section/ec3Classification";
import { libraryGeometryPatch } from "~/lib/section/libraryPatch";
import { metresPerModelLength, yieldStressSI } from "~/lib/section/modelUnits";
import { currentDimensions } from "~/lib/section/sectionEdit";
import { squareCornerTube } from "~/lib/sectionNames";
import { withFreeEnds } from "~/lib/startModels";
import { getSteelSection, steelSectionName } from "~/lib/steelSections";
import type { Section } from "~/types";
import type FERS from "~/types/extendedFERS";

const CURVES = ["A0", "A", "B", "C", "D"] as const;
type Curves = [BucklingCurve, BucklingCurve, BucklingCurve];

/** With the solver's own b where a curve is missing. */
function curvesOf({ ec3 }: Pick<Section, "ec3">): Curves | null {
  const curves = [
    ec3?.buckling_curve_y ?? "B",
    ec3?.buckling_curve_z ?? "B",
    ec3?.buckling_curve_lt ?? "B",
  ] as Curves;
  return curves.every((c) => CURVES.includes(c)) ? curves : null;
}

const same = (a: Curves, b: Curves) => a.every((c, i) => c === b[i]);

const sterner = (a: Curves, b: Curves) =>
  a.map((c, i) =>
    CURVES.indexOf(c) < CURVES.indexOf(b[i]!) ? b[i] : c,
  ) as Curves;

const withCurves = (section: Section, [y, z, lt]: Curves): Section => ({
  ...section,
  ec3: {
    ...section.ec3,
    buckling_curve_y: y,
    buckling_curve_z: z,
    buckling_curve_lt: lt,
  },
});

const hasNumbersOf = (
  section: Section,
  shape: Pick<Section, "area" | "i_y" | "i_z"> | null,
  model: FERS,
) =>
  shape != null &&
  sameNumbers(section, shape, metresPerModelLength(model), 1e-3);

/** A tube or angle of the EN library with the numbers it had there before. */
function asInLibrary(section: Section, model: FERS): Section {
  const name = steelSectionName(section.name ?? "");
  if (!name || !/^([RS]HS|L) /.test(name)) return section;
  // Made from its dimensions: a tube with square corners may be one of plates.
  if (section.shape_path != null || section.profile) return section;
  const library = getSteelSection(name)!;
  const symmetric = library.i_yz != null && section.i_yz == null;
  if (
    !hasNumbersOf(section, squareCornerTube(name), model) &&
    !(symmetric && hasNumbersOf(section, library, model))
  )
    return section;
  const { ec3, ...numbers } = libraryGeometryPatch(name, model)!;
  const now = { ...section, ...numbers, ec3: { ...section.ec3, ...ec3 } };
  const saved = curvesOf(section);
  return saved ? withCurves(now, sterner(curvesOf(now)!, saved)) : now;
}

/** What a buckling curve hangs on, in metres. */
function shapeOf(section: Section, model: FERS) {
  const m = metresPerModelLength(model);
  const { profile, h, b } = section;
  const size = {
    h: h ? h * m : undefined,
    b: b ? b * m : undefined,
    t_f: profile?.t_f ? profile.t_f * m : undefined,
    welded: Boolean(profile?.welded),
  };
  if (profile) return { kind: PROFILE_KIND[profile.kind], ...size };
  const dims = currentDimensions(model, section);
  if (dims) return { ...dims, welded: dims.kind === "i" && !dims.r };
  // The American catalogue is not here, and an angle read from a file has an
  // outline of short straight pieces.
  if (/^HSS/i.test(section.name)) return { kind: "rhs", ...size };
  // The flanges make the weak axis of a W: 2·t_f·b³/12.
  if (/^(W|HP)\d/i.test(section.name) && b)
    return {
      kind: "i",
      ...size,
      t_f: ((6 * Math.min(section.i_y, section.i_z)) / b ** 3) * m,
    };
  return section.i_yz ? { kind: "angle", ...size } : null;
}

/** C on a section FERS gave none: what a caller of create_section wrote. */
const ownCurveC = (section: Section) =>
  section.ec3?.buckling_curve_lt === "C" &&
  section.shape_path == null &&
  !/^HSS/i.test(section.name) &&
  getSteelSection(steelSectionName(section.name) ?? "")?.ec3
    ?.buckling_curve_y !== "C";

function onTodaysCurves(section: Section, fy: number, model: FERS): Section {
  const saved = curvesOf(section);
  if (!saved) return section;
  if (lacksBucklingCurves(section)) {
    const library = getSteelSection(steelSectionName(section.name ?? "") ?? "");
    if (section.shape_path == null && hasNumbersOf(section, library, model))
      return withCurves(section, sterner(curvesOf(library!)!, saved));
    // One of someone's own stays on b: Studio and validate_model name it.
    if (!section.ec3?.buckling_curve_y || !section.ec3.buckling_curve_z)
      return section;
  }
  const shape = shapeOf(section, model);
  if (!shape) return section;
  const of = (make: Fabrication, f = fy) =>
    bucklingCurves(shape.kind, make, f, shape);

  let now = saved;
  const [y, z, lt] = saved;
  if (shape.kind === "i") {
    // Its curve in lateral-torsional buckling was d in the first version.
    const isRolled = (f: number) => {
      const curves = of("hot_rolled", f);
      return y === curves[0] && z === curves[1];
    };
    // Without an outline it is from a chat, where the caller may have called it
    // rolled.
    if (
      (section.shape_path != null && isRolled(fy)) ||
      (fy >= 420e6 && fy <= 450e6 && (y === "A0" || isRolled(460e6)))
    )
      now = of(shape.welded ? "welded" : "hot_rolled");
  } else if (["rhs", "chs", "angle"].includes(shape.kind)) {
    // In lateral-torsional buckling curve a is right for a square and a round
    // tube only, which `of` leaves on it.
    const asColumn = lt === y && lt === z && !ownCurveC(section);
    if (asColumn || lt === "A" || lt === "A0")
      now = of(y === "C" ? "cold_formed" : "hot_finished");
  }
  now = sterner(now, saved);
  return same(saved, now) ? section : withCurves(section, now);
}

export function renewedSection(section: Section, model: FERS): Section {
  if (typeof section?.area !== "number") return section;
  const material = getMaterials(model).find((m) => m.id === section.material);
  if (material && !isSteelLike(material)) return section;
  return onTodaysCurves(
    asInLibrary(section, model),
    yieldStressSI(material, model),
    model,
  );
}

/** A beam or truss FERS made, with ends that can turn sideways as it makes them now. */
export const withEndsOfToday = <M extends object>(stored: M): M =>
  freedCalculatorBeam(withFreeEnds(stored));

export interface Renewed<M> {
  /** The same object where nothing had to change. */
  model: M;
  /** The names of the sections that changed. */
  sections: string[];
  /** Whether the ends of a beam or truss FERS made can turn sideways since. */
  ends: boolean;
}

export function renewed<M extends object>(stored: M): Renewed<M> {
  try {
    return corrected(stored);
  } catch {
    // Not a model that can be solved: its reader says what is wrong with it.
    return { model: stored, sections: [], ends: false };
  }
}

function corrected<M extends object>(stored: M): Renewed<M> {
  const model = withEndsOfToday(stored);
  const doc = model as unknown as FERS;
  const ends = doc?.model !== (stored as unknown as FERS)?.model;
  const sections = doc?.model?.sections;
  const before = Array.isArray(sections) ? sections : [];
  const after = before.map((s) => renewedSection(s, doc));
  const changed = before.some((s, i) => s !== after[i]);
  if (!ends && !changed) return { model, sections: [], ends };
  // Without a Eurocode check nothing has read the curves.
  const checks = doc.analysis?.unity_checks ?? [];
  const readsCurves =
    !checks.length || checks.some((c) => "Ec3Steel" in (c.spec ?? {}));
  const read = (s: Section) =>
    String([s.area, s.i_yz, ...((readsCurves && curvesOf(s)) || [])]);
  const told = before.filter(
    (s, i) => s !== after[i] && read(s) !== read(after[i]!),
  );
  return {
    model: {
      ...model,
      model: { ...doc.model, ...(changed && { sections: after }) },
      // Results belong to the old values.
      ...((ends || told.length > 0) &&
        "results" in model && { results: undefined }),
    },
    sections: told.map((s) => s.name || String(s.id)),
    ends,
  };
}
