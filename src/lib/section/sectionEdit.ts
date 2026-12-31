/**
 * Model operations behind "Edit dimensions" and "My sections".
 *
 * A section built from dimensions is an ordinary `Section` plus a `shape_path`
 * holding its outline: the schema's one place for an outline, which the solver
 * accepts and the viewer extrudes. Its dimensions are read back off that
 * outline (`dimensionsFromOutline`), so the model needs no field of its own.
 *
 * An `OutlineSection` is SI; what goes into the model is in the model's own
 * units (`modelUnits.ts`), as `libraryGeometryPatch` writes it.
 */

import {
  getMaterials,
  getMembers,
  getSections,
  getShapePaths,
  withModel,
} from "~/lib/modelTree";
import { usualSteel, withMaterial, withMetal } from "~/lib/materialGrades";
import { withFirstSection } from "~/lib/modelAddOps";
import { isSteelLike } from "~/lib/materialFamily";
import { steelSectionName } from "~/lib/steelSections";
import type { FERS, Section, ShapeCommand, ShapePath } from "~/types";

import type { FullProps } from "./computeSection";
import { dimensionsFromOutline } from "./dimensionsFromOutline";
import {
  commandsToModelUnits,
  commandsToSI,
  metresPerModelLength,
  sectionToModelUnits,
  yieldStressSI,
} from "./modelUnits";
import {
  outlineMake,
  sectionEc3,
  type Ec3Block,
  type Fabrication,
} from "./ec3Classification";
import { outlineProfile } from "./outlineProfile";
import { statedShape } from "./statedShape";
import {
  catalogueDimensions,
  TEMPLATES,
  type SectionDimensions,
  type TemplateParam,
} from "./templates";
import { toSectionPatch } from "./toSection";

export interface OutlineSection {
  name: string;
  /** SI metres. */
  commands: ShapeCommand[];
  /** SI, including the warping half: the solver needs `j`. */
  props: FullProps;
  dims: SectionDimensions;
}

const nextId = (items: { id: number }[]) =>
  items.length ? Math.max(...items.map((i) => i.id)) + 1 : 1;

export function membersUsing(
  data: FERS,
  sectionId: number,
  besides?: ReadonlySet<number>,
): number {
  return getMembers(data).filter(
    (m) => m.section === sectionId && !besides?.has(m.id),
  ).length;
}

/**
 * How a tube or a box was made, which its sizes do not say and its curves depend
 * on. A curve it has shows it, else the corners of its own outline, as when it is
 * read from a file. Undefined where nothing does, and for any other shape.
 */
export function tubeMake(
  data: FERS,
  section: Section,
): Fabrication | undefined {
  const path = getShapePaths(data).find((p) => p.id === section.shape_path);
  const profile =
    section.profile ?? (path ? outlineProfile(path.shape_commands) : null);
  if (profile?.kind !== "RectHollow" && profile?.kind !== "RoundHollow")
    return undefined;
  if (profile.welded) return "welded";
  const curve = section.ec3?.buckling_curve_y;
  if (curve === "B") return "welded";
  if (curve) return curve === "C" ? "cold_formed" : "hot_finished";
  return path && profile.kind === "RectHollow"
    ? outlineMake(profile)
    : undefined;
}

/** The dimensions "Edit dimensions" opens with, or null when there are none. */
export function currentDimensions(
  data: FERS,
  section: Section,
): SectionDimensions | null {
  let dims: SectionDimensions | null;
  if (section.shape_path != null) {
    const path = getShapePaths(data).find((p) => p.id === section.shape_path);
    dims = path
      ? dimensionsFromOutline(commandsToSI(path.shape_commands, data))
      : null;
  } else {
    const canonical = steelSectionName(section.name ?? "");
    if (canonical) return catalogueDimensions(canonical);
    dims = statedShape(section, metresPerModelLength(data))?.dims ?? null;
  }
  return dims && tubeMake(data, section) === "cold_formed"
    ? { ...dims, fabrication: "cold_formed" }
    : dims;
}

/** True when two dimension sets build the same outline (to 1 µm). */
export function sameDimensions(
  a: SectionDimensions,
  b: SectionDimensions,
): boolean {
  if (a.kind !== b.kind) return false;
  const value = (d: SectionDimensions, p: TemplateParam) => {
    const dims = d as unknown as Record<string, number | undefined>;
    return dims[p.key] ?? p.auto?.(dims) ?? 0;
  };
  return TEMPLATES[a.kind].params.every(
    (p) => Math.abs(value(a, p) - value(b, p)) < 1e-6,
  );
}

// W18X50, HSS8X4X1/4, Pipe6STD: only the connector has the American catalogue.
const AMERICAN = /^((W|HP|HSS)\d\S*X\S+|PIPE\d\S*)$/i;

/** "IPE300" → "IPE300 (edited)": an edited catalogue section is no longer that section. */
export function editedName(name: string): string {
  const canonical =
    steelSectionName(name) ?? (AMERICAN.test(name) ? name : null);
  return canonical ? `${canonical} (edited)` : name;
}

/**
 * What the steel checks read of a section; nothing of it for another material.
 *
 * Buckling curves always. The class only without a `profile`: the solver finds
 * it from the plates, for the stresses at hand, but takes one that is given
 * first. The class here is the one under uniform compression, on the safe side
 * for a beam, since without either the solver assumes class 1: unsafe for a
 * flange someone just made 3 mm thick.
 */
function steelFields(
  data: FERS,
  materialId: number,
  s: OutlineSection,
  profile: Section["profile"],
): { ec3: Ec3Block | null; profile: Section["profile"] } {
  const material = getMaterials(data).find((m) => m.id === materialId);
  if (material && !isSteelLike(material)) return { ec3: null, profile: null };
  const fy = yieldStressSI(material, data);
  const { ec3 } = sectionEc3(s.dims, fy, s.props.area, {
    classifyFor: profile ? undefined : "compression",
    fabrication: profile?.welded ? "welded" : s.dims.fabrication,
  });
  return { ec3, profile };
}

function sectionFields(
  data: FERS,
  base: Section,
  s: OutlineSection,
  pathId: number,
): Section {
  const patch = toSectionPatch(s.props, s.commands);
  const made = patch.profile;
  // The form does not ask how a box was made: one of plates stays one, until
  // it gets the round corners of a tube.
  const ofPlates =
    made?.kind === "RectHollow" && !made.r && tubeMake(data, base) === "welded";
  const { ec3, profile } = steelFields(
    data,
    base.material,
    s,
    ofPlates ? { ...made, welded: true } : made,
  );
  const si = { ...patch, ec3: ec3 as Section["ec3"], profile };
  return {
    ...base,
    ...sectionToModelUnits(si, data),
    name: s.name,
    shape_path: pathId,
  };
}

/**
 * Rebuilds a section from new dimensions. With `only` those members get a copy
 * and every other member keeps the original.
 */
export function applySectionEdit(
  data: FERS,
  sectionId: number,
  edit: OutlineSection,
  only?: ReadonlySet<number>,
): { data: FERS; sectionId: number } {
  const sections = getSections(data);
  const paths = getShapePaths(data);
  const base = sections.find((s) => s.id === sectionId);
  if (!base) throw new Error(`Section ${sectionId} does not exist.`);

  const id = only ? nextId(sections) : base.id;
  // Overwrite the section's own outline in place unless another section shares it.
  const ownPath =
    !only &&
    base.shape_path != null &&
    paths.some((p) => p.id === base.shape_path) &&
    sections.filter((s) => s.shape_path === base.shape_path).length === 1
      ? base.shape_path
      : null;
  const pathId = ownPath ?? nextId(paths);
  const path: ShapePath = {
    id: pathId,
    name: edit.name,
    shape_commands: commandsToModelUnits(edit.commands, data),
  };
  const section = { ...sectionFields(data, base, edit, pathId), id };

  return {
    data: withModel(data, {
      sections: only
        ? [...sections, section]
        : sections.map((s) => (s.id === id ? section : s)),
      shape_paths:
        ownPath != null
          ? paths.map((p) => (p.id === pathId ? path : p))
          : [...paths, path],
      ...(only && {
        members: getMembers(data).map((m) =>
          only.has(m.id) ? { ...m, section: id } : m,
        ),
      }),
    }),
    sectionId: id,
  };
}

/** Shapes that concrete and timber come in as well. */
const ANY_MATERIAL = ["rect", "round", "tee"];

/** Adds a section built from an outline, e.g. one picked from My sections. */
export function addOutlineSection(
  data: FERS,
  s: OutlineSection,
): { data: FERS; sectionId: number } {
  const sections = getSections(data);
  const paths = getShapePaths(data);
  const id = nextId(sections);
  const pathId = nextId(paths);
  const choose = ANY_MATERIAL.includes(s.dims.kind) ? withMaterial : withMetal;
  const { data: made, materialId } = choose(data, usualSteel(s.name));
  const base: Section = {
    id,
    name: s.name,
    material: materialId,
    area: 0,
    i_y: 0,
    i_z: 0,
    j: 0,
  };
  return {
    data: withFirstSection(
      data,
      withModel(made, {
        sections: [...sections, sectionFields(made, base, s, pathId)],
        shape_paths: [
          ...paths,
          {
            id: pathId,
            name: s.name,
            shape_commands: commandsToModelUnits(s.commands, data),
          },
        ],
      }),
    ),
    sectionId: id,
  };
}

/**
 * `addOutlineSection`, unless the model already holds a section of that name
 * with the same dimensions: picking a saved section for a second member must
 * not leave two copies that can drift apart.
 */
export function ensureOutlineSection(
  data: FERS,
  s: OutlineSection,
): { data: FERS; sectionId: number; reused: boolean } {
  const twin = getSections(data).find((sec) => {
    if (sec.name !== s.name || sec.shape_path == null) return false;
    const dims = currentDimensions(data, sec);
    return dims != null && sameDimensions(dims, s.dims);
  });
  if (twin) return { data, sectionId: twin.id, reused: true };
  return { ...addOutlineSection(data, s), reused: false };
}

/**
 * Turns a dimension-built section back into one whose numbers are typed by
 * hand: the numbers stay, the outline goes. The 3D view then draws the shape
 * its plates give, or the h×b box where there is none that fits.
 */
export function detachOutline(data: FERS, sectionId: number): FERS {
  const sections = getSections(data);
  const target = sections.find((s) => s.id === sectionId);
  if (target?.shape_path == null) return data;
  const pathId = target.shape_path;
  const stillUsed = sections.some(
    (s) => s.id !== sectionId && s.shape_path === pathId,
  );
  return withModel(data, {
    sections: sections.map((s) =>
      s.id === sectionId ? { ...s, shape_path: null } : s,
    ),
    ...(!stillUsed && {
      shape_paths: getShapePaths(data).filter((p) => p.id !== pathId),
    }),
  });
}
