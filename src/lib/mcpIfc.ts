// import_ifc: the bars a host read from an IFC file → a model, and what the
// import assumed, moved and left out. The converter is the one behind the
// Studio's import window (src/workers/ifc.worker.ts); the file itself is read
// by the host (McpDeps.readIfcFile), so nothing here touches a disk or a parser.

import { resolveEnumValue } from "~/lib/beamParamAliases";
import {
  catalogueLookup,
  namesUsSections,
  usCatalogue,
} from "~/lib/ifc/catalogue";
import type { CatalogueLookup } from "~/lib/ifc/sections";
import { toAnalysisModel } from "~/lib/ifc/toAnalysisModel";
import {
  DEFAULT_IMPORT_OPTIONS,
  type IfcExtract,
  type IfcMemberClass,
  type ImportOptions,
  type ImportReport,
  type SkipReason,
} from "~/lib/ifc/types";
import { FREE_MEMBER_LIMIT, PRO_MEMBER_LIMIT } from "~/lib/limits";
import { miss, type Miss } from "~/lib/mcp-core/miss";
import { describeModel } from "~/lib/mcp-modelBuilders";
import { parseJsonArg, type MutationResult } from "~/lib/mcpMutations";

const IFC_READ = `READ: IfcBeam, IfcColumn and IfcMember drawn as a straight profile; bar ends that meet become nodes. Slabs, walls, plates, fasteners, meshes, curved and tapered bars are left out and counted. A profile is matched to a library section by name and size, or computed from its outline. Units become m and N, Y is up (IFC's Z), the model is moved to the origin.`;

export const IMPORT_ASSUMED = `Self weight is the only load: load case 1, in combination 1 (SLS, 1.0) and 2 (ULS, 1.5); add others with add_load_case and add_load. Read \`import.notes\` before solving. Free.`;

export const IMPORT_IFC_TOOL_DOC = `Read an IFC file (IFC2x3 or IFC4, as a BIM program such as Tekla Structures or Revit exports it) from this computer and turn its beams, columns and braces into a FERS model. Returns a model_ref handle for solve_model and the authoring tools, with the ids it built and an import report: members, nodes, supports, what was assumed, what was moved and what was left out, each with its reason. It builds the model only: solve_model calculates it.

${IFC_READ}

ASSUMED, unless the options say otherwise: column bases hinged, joints rigid, braces pin-ended (axial force only); a material name with no grade in it gets one the report names. ${IMPORT_ASSUMED}`;

/** The hosted server's import_ifc: the file comes from the chat, not from a path. */
export const importIfcFileToolDoc = (maxMb: number) =>
  `Turn an IFC file the user attached in this chat (IFC2x3 or IFC4, as a BIM program such as Tekla Structures or Revit exports it) into a FERS model: its beams, columns and braces. Pass the attached file as \`file\`; the chat sends it to FERS (ferscloud.com), which reads it and deletes it. Files up to ${maxMb} MB. Returns a model_ref handle for solve_model and the authoring tools, with the ids it built and an import report: members, nodes, supports, what was assumed, what was moved and what was left out, each with its reason. It builds the model only: solve_model calculates it. A drawing (PDF or picture) is not a model file: read it yourself and build the model with build_model (prompt model_from_a_drawing).

${IFC_READ}

ASSUMED, unless the options say otherwise: column bases hinged, joints rigid, braces pin-ended (axial force only); a material name with no grade in it gets one the report names. ${IMPORT_ASSUMED}`;

export interface ImportIfcArgs {
  base_support?: unknown;
  braces?: unknown;
  gap_mm?: unknown;
  exclude_classes?: unknown;
  exclude_storeys?: unknown;
  exclude_profiles?: unknown;
  sections?: unknown;
}

// The import window's own bound on the joint tolerance.
const MAX_GAP_MM = 500;
// As describeModel: past this a list costs more context than it saves calls.
const PROFILE_LIST_LIMIT = 60;

const CLASSES: IfcMemberClass[] = ["IfcBeam", "IfcColumn", "IfcMember"];

const REASON: Record<SkipReason, string> = {
  "not-linear": "not a bar",
  "not-frame": "a stair or curtain-wall part",
  "no-geometry": "no shape",
  "no-extrusion": "a mesh or a curved bar, not a straight profile",
  tapered: "tapered",
  "skewed-extrusion": "profile swept at an angle",
  "unsupported-profile": "profile could not be read",
  "unsupported-placement": "position could not be read",
};

const SOURCE = {
  catalogue: "library",
  outline: "outline in the file",
  override: "picked",
  unmatched: "not read",
} as const;

export const fail = (error: string, misses?: Miss[]): MutationResult => ({
  ok: false,
  error,
  ...(misses?.length ? { misses } : {}),
});

export const mm = (metres: number) => Math.round(metres * 1000);
const squash = (s: string) => s.toLowerCase().replace(/\s+/g, "");

/** What a profile is called in the answer and in the options: the file's name, or its shape and size. */
const profileLabel = (p: {
  name: string;
  kind: string;
  h: number;
  b: number;
}) => p.name.trim() || `${p.kind} ${mm(p.h)}x${mm(p.b)}`;

/** A JSON array of strings; one bare word counts as a list of one. */
function stringList(
  raw: unknown,
  what: string,
): { ok: true; value: string[] } | { ok: false; error: string } {
  if (raw == null || raw === "") return { ok: true, value: [] };
  const bare = typeof raw === "string" && !/^\s*[[{"]/.test(raw);
  const parsed = bare
    ? { ok: true as const, value: [raw] }
    : parseJsonArg(raw, what);
  if (!parsed.ok) return parsed;
  const list = typeof parsed.value === "string" ? [parsed.value] : parsed.value;
  if (!Array.isArray(list) || list.some((v) => typeof v !== "string"))
    return { ok: false, error: `${what} must be a JSON array of strings.` };
  return { ok: true, value: (list as string[]).map((v) => v.trim()) };
}

/**
 * The options a call can get wrong before the file is read, checked before a
 * chat sends the file: a typo should not cost an upload. The names a file
 * holds (storeys, profiles) are checked once it is read.
 */
export function precheckImportOptions(args: ImportIfcArgs): string | null {
  const given = (v: unknown) => (typeof v === "string" ? v.trim() : v);
  for (const [field, allowed] of [
    ["base_support", ["hinged", "pinned", "fixed", "none"]],
    ["braces", ["pin_ended", "pinned", "truss", "rigid"]],
  ] as const) {
    const r = resolveEnumValue(
      given(args[field]),
      allowed as readonly string[],
      field,
    );
    if (!r.ok) return r.error;
  }
  if (args.gap_mm != null && args.gap_mm !== "") {
    const value = Number(args.gap_mm);
    if (!Number.isFinite(value) || value < 0 || value > MAX_GAP_MM)
      return `gap_mm must be between 0 and ${MAX_GAP_MM} (millimetres); got "${String(args.gap_mm)}".`;
  }
  const classes = stringList(args.exclude_classes, "exclude_classes");
  if (!classes.ok) return classes.error;
  for (const name of classes.value) {
    const key = squash(name).replace(/^ifc/, "");
    if (!CLASSES.some((c) => c.slice(3).toLowerCase() === key))
      return `Unknown class "${name}" in exclude_classes. Accepted: ${CLASSES.join(", ")}.`;
  }
  for (const field of ["exclude_storeys", "exclude_profiles"] as const) {
    const list = stringList(args[field], field);
    if (!list.ok) return list.error;
  }
  const sections = parseJsonArg(args.sections, "sections");
  if (!sections.ok) return sections.error;
  const map = sections.value ?? {};
  if (
    typeof map !== "object" ||
    Array.isArray(map) ||
    Object.values(map).some((v) => typeof v !== "string" || !v.trim())
  )
    return 'sections must be a JSON object of profile name → library section name, e.g. {"HE200A": "HEA200"}.';
  return null;
}

export function resolveOptions(
  extract: IfcExtract,
  args: ImportIfcArgs,
  defaults: ImportOptions = DEFAULT_IMPORT_OPTIONS,
):
  | { ok: true; options: Partial<ImportOptions>; picked: string[] }
  | { ok: false; error: string; misses?: Miss[] } {
  const given = (v: unknown) => (typeof v === "string" ? v.trim() : v);

  const base = resolveEnumValue(
    given(args.base_support),
    ["hinged", "pinned", "fixed", "none"],
    "base_support",
  );
  if (!base.ok) return base;
  const braces = resolveEnumValue(
    given(args.braces),
    ["pin_ended", "pinned", "truss", "rigid"],
    "braces",
  );
  if (!braces.ok) return braces;

  let gap = defaults.gap;
  if (args.gap_mm != null && args.gap_mm !== "") {
    const value = Number(args.gap_mm);
    if (!Number.isFinite(value) || value < 0 || value > MAX_GAP_MM)
      return {
        ok: false,
        error: `gap_mm must be between 0 and ${MAX_GAP_MM} (millimetres); got "${String(args.gap_mm)}".`,
      };
    gap = value / 1000;
  }

  const classes = stringList(args.exclude_classes, "exclude_classes");
  if (!classes.ok) return classes;
  const excludeClasses: IfcMemberClass[] = [];
  for (const name of classes.value) {
    const key = squash(name).replace(/^ifc/, "");
    const hit = CLASSES.find((c) => c.slice(3).toLowerCase() === key);
    if (!hit)
      return {
        ok: false,
        error: `Unknown class "${name}" in exclude_classes. Accepted: ${CLASSES.join(", ")}.`,
      };
    excludeClasses.push(hit);
  }

  const storeys = stringList(args.exclude_storeys, "exclude_storeys");
  if (!storeys.ok) return storeys;
  const inFile = [...new Set(extract.members.flatMap((m) => m.storey ?? []))];
  const excludeStoreys: string[] = [];
  for (const name of storeys.value) {
    const hit = inFile.find((s) => squash(s) === squash(name));
    if (hit === undefined)
      return {
        ok: false,
        error: `No storey "${name}" in this file. Its storeys: ${inFile.join(", ") || "none"}.`,
      };
    excludeStoreys.push(hit);
  }

  const profiles = Object.values(extract.profiles);
  const keysOf = (name: string): string[] =>
    profiles
      .filter((p) => p.key === name || squash(profileLabel(p)) === squash(name))
      .map((p) => p.key);
  const noProfile = (name: string, option: string) =>
    `No profile "${name}" in this file (${option}). Its profiles: ${[...new Set(profiles.map(profileLabel))].join(", ") || "none"}.`;

  const excluded = stringList(args.exclude_profiles, "exclude_profiles");
  if (!excluded.ok) return excluded;
  const excludeProfiles: string[] = [];
  for (const name of excluded.value) {
    const keys = keysOf(name);
    if (!keys.length)
      return { ok: false, error: noProfile(name, "exclude_profiles") };
    excludeProfiles.push(...keys);
  }

  const sections = parseJsonArg(args.sections, "sections");
  if (!sections.ok) return sections;
  const map = sections.value ?? {};
  if (typeof map !== "object" || Array.isArray(map))
    return {
      ok: false,
      error:
        'sections must be a JSON object of profile name → library section name, e.g. {"HE200A": "HEA200"}.',
    };
  const profileOverrides: Record<string, string> = {};
  for (const [name, section] of Object.entries(map)) {
    const keys = keysOf(name.trim());
    if (!keys.length) return { ok: false, error: noProfile(name, "sections") };
    if (typeof section !== "string" || !section.trim())
      return {
        ok: false,
        error: `sections["${name}"] must be a library section name (see list_sections).`,
      };
    for (const key of keys) profileOverrides[key] = section.trim();
  }

  return {
    ok: true,
    options: {
      gap,
      baseSupport:
        base.value === "pinned"
          ? "hinged"
          : ((base.value as ImportOptions["baseSupport"] | undefined) ??
            defaults.baseSupport),
      braces:
        braces.value === "rigid"
          ? "rigid"
          : braces.value
            ? "truss"
            : defaults.braces,
      excludeClasses,
      excludeStoreys,
      excludeProfiles,
      profileOverrides,
    },
    picked: [...new Set(Object.values(profileOverrides))],
  };
}

export function leftOut(report: ImportReport, minLength: number) {
  const rows: { count: number; what: string; why: string }[] =
    report.skipped.map((s) => ({
      count: s.count,
      what: s.ifcClass,
      why: REASON[s.reason],
    }));
  const bars = (count: number, why: string, what = "bars") => {
    if (count) rows.push({ count, what, why });
  };
  bars(report.tooShort, `shorter than ${mm(minLength)} mm, taken as fittings`);
  bars(report.duplicates, "drawn twice, read once");
  bars(
    report.withoutSection,
    "their profile was left out or could not be read",
  );
  if (report.unsupportedDropped)
    bars(report.unsupported, "in a part that no support holds");
  bars(report.looseBraces, "pin-ended with a loose end", "braces");
  return rows;
}

export function notes(
  report: ImportReport,
  options: ImportOptions,
  filters = "exclude_classes, exclude_storeys and exclude_profiles bring",
): string[] {
  const out: string[] = [];
  if (report.skipped.some((s) => /^Ifc(Slab|Wall)/.test(s.ifcClass)))
    out.push(
      "Slabs and walls are not read. Where they keep the structure stable, the model has nothing in their place.",
    );
  if (report.supportsInLine)
    out.push(
      "All supports of a part lie on one line: on hinged bases that part can turn about the line, and a sideways load then gives singular_model. base_support 'fixed' or a support added with set_support holds it.",
    );
  if (options.baseSupport === "none")
    out.push(
      "The model has no supports: add them with set_support before solving.",
    );
  if (report.raisedSupports)
    out.push(
      `Supports above the lowest level: ${report.raisedSupports}. A column that starts on a slab, a wall or a beam that was not read is held there instead.`,
    );
  if (report.builtUp)
    out.push(
      `Bars drawn as two or more parallel parts, such as a double angle: ${report.builtUp}. Only the longest part is read, so their section is too small: give them their full section (create_section, set_member) before solving. Their names in the file: ${report.builtUpNames.slice(0, 20).join(", ")}${report.builtUpNames.length > 20 ? ", …" : ""}.`,
    );
  if (report.profiles.some((p) => p.sizeDiffers))
    out.push(
      "A profile marked size_differs has a library name with another size than the file draws, so the outline in the file is used.",
    );
  const assumed = report.profiles
    .filter((p) => p.assumedCurve)
    .map((p) => `${p.sectionName}: ${p.assumedCurve}`);
  if (assumed.length)
    out.push(
      `An outline does not say how a steel section was made, which sets its EN 1993-1-1 buckling curve. Assumed: ${assumed.slice(0, 20).join(", ")}${assumed.length > 20 ? ", …" : ""}. A tube is a (a0 in S460) hot-finished, b welded from plates, c cold-formed. An I without root radii is taken as welded: b/c, or c/d with flanges over 40 mm. Where one is wrong, write the section again under its name with create_section, from the library or with the curves in ec3.`,
    );
  if (report.hasStructuralAnalysisModel)
    out.push(
      "The file also holds an analysis model. This version reads the physical model only.",
    );
  if (report.members > FREE_MEMBER_LIMIT)
    out.push(
      `${report.members} members: the Free tier solves up to ${FREE_MEMBER_LIMIT}, Pro up to ${PRO_MEMBER_LIMIT} (get_usage shows the tier in force). ${filters} the count down.`,
    );
  return out;
}

export function profileRows(report: ImportReport) {
  const row = (p: ImportReport["profiles"][number]) => ({
    profile: profileLabel(p),
    size_mm: [mm(p.h), mm(p.b)],
    bars: p.members,
    section: p.sectionName,
    from: SOURCE[p.source],
    ...(p.sizeDiffers ? { size_differs: true } : {}),
  });
  if (report.profiles.length <= PROFILE_LIST_LIMIT)
    return { profiles: report.profiles.map(row) };
  // The ones that need a look first, then the most used.
  const flagged = (p: ImportReport["profiles"][number]) =>
    p.source === "unmatched" || p.sizeDiffers;
  const sorted = [...report.profiles].sort(
    (a, b) => Number(flagged(b)) - Number(flagged(a)) || b.members - a.members,
  );
  return {
    profiles: sorted.slice(0, PROFILE_LIST_LIMIT).map(row),
    profiles_not_listed: sorted.length - PROFILE_LIST_LIMIT,
  };
}

/** The section library, with the US table when the file or the picks name it. */
export async function sectionLookup(
  extract: IfcExtract,
  picked: string[],
): Promise<
  { ok: true; lookup: CatalogueLookup } | { ok: false; failure: MutationResult }
> {
  // The US table is large and most files name none of it: load it when asked for.
  let lookup = catalogueLookup(
    namesUsSections(extract) ? await usCatalogue() : undefined,
  );
  if (picked.some((name) => !lookup(name)))
    lookup = catalogueLookup(await usCatalogue());
  const unknown = picked.filter((name) => !lookup(name));
  if (unknown.length)
    return {
      ok: false,
      failure: fail(
        `Unknown section ${unknown.map((n) => `"${n}"`).join(", ")} in sections. Call list_sections (optionally with a family like 'IPE') for valid names.`,
        unknown.map((n) => miss("section", n)),
      ),
    };
  return { ok: true, lookup };
}

export async function importIfc(
  extract: IfcExtract,
  fileName: string,
  args: ImportIfcArgs,
): Promise<MutationResult> {
  const resolved = resolveOptions(extract, args);
  if (!resolved.ok) return fail(resolved.error, resolved.misses);
  const options: ImportOptions = {
    ...DEFAULT_IMPORT_OPTIONS,
    ...resolved.options,
  };

  const found = await sectionLookup(extract, resolved.picked);
  if (!found.ok) return found.failure;
  const lookup = found.lookup;

  const { model, report } = toAnalysisModel(
    extract,
    options,
    lookup,
    fileName.replace(/\.ifc$/i, ""),
  );
  const left = leftOut(report, options.minLength);

  if (report.members === 0) {
    const why = left.length
      ? ` Left out: ${left.map((r) => `${r.count} × ${r.what} (${r.why})`).join(", ")}.`
      : "";
    return fail(
      `No beams, columns or members with a straight profile came out of ${fileName}, so there is no model.${why}`,
    );
  }

  const assumedMaterials = report.materials
    .filter((m) => m.assumed)
    .map((m) => ({ in_file: m.name, used: m.used, bars: m.members }));
  const [dx, dy, dz] = report.originShift;

  return {
    ok: true,
    model,
    info: {
      file: fileName,
      ifc_schema: report.schema,
      units: "m, N",
      ...describeModel(model),
      import: {
        members: report.members,
        nodes: report.nodes,
        supports: report.supports,
        columns: report.columns,
        beams: report.beams,
        braces: report.braces,
        bars_in_file: report.found,
        assumed: {
          column_bases:
            options.baseSupport === "none"
              ? "no supports"
              : options.baseSupport,
          joints: "rigid",
          braces:
            options.braces === "truss"
              ? "pin-ended (axial force only)"
              : "rigid ends",
          joint_gap_mm: mm(options.gap),
          loads:
            "self weight only: load case 1, an SLS combination at 1.0 and a ULS combination at 1.5",
          ...(assumedMaterials.length
            ? { material_grades: assumedMaterials }
            : {}),
        },
        moved: {
          member_ends_to_joints: report.movedEnds,
          largest_move_mm: mm(report.largestMove),
          ...(dx || dy || dz
            ? { origin_shift_m: report.originShift.map((v) => mm(v) / 1000) }
            : {}),
        },
        left_out: left,
        ...profileRows(report),
        ...(report.storeys.length > 1 ? { storeys: report.storeys } : {}),
        notes: notes(report, options),
      },
    },
  };
}
