// import_step's reading and conversion: a STEP file → a model, and the import
// report. The converter and its options are the Studio's STEP import
// (src/workers/step.worker.ts, IfcImportDialog with format "step"). It runs on
// the host's side of McpDeps (readStepFile locally, modelFiles hosted), so the
// STEP reader stays out of the core; the tool's words and argument checks are
// in mcpStepTool.ts.

import { toAnalysisModel } from "~/lib/ifc/toAnalysisModel";
import type { ImportOptions, ImportReport } from "~/lib/ifc/types";
import { describeModel } from "~/lib/mcp-modelBuilders";
import {
  fail,
  leftOut,
  mm,
  notes,
  profileRows,
  resolveOptions,
  sectionLookup,
} from "~/lib/mcpIfc";
import type { MutationResult } from "~/lib/mcpMutations";
import { connectedGroups } from "~/lib/step/groups";
import { BUILDING_RULES, STEP_OPTIONS } from "~/lib/step/importOptions";
import { APPROX } from "~/lib/step/outlineName";
import type { StepExtract } from "~/lib/step/solids";
import type { RejectReason, StepBody, UpAxis } from "~/lib/step/types";

import type { StepImportOutcome } from "~/lib/mcp-core/types";
import { sniff } from "~/lib/mcpFiles/sniff";
import {
  nearbyCatalogueName,
  nearestCatalogueName,
} from "~/lib/step/catalogueMatch";
import { Part21Error } from "~/lib/step/part21";
import {
  extractStep,
  isUnitAssumed,
  loadStep,
  upAxisOf,
  type StepFile,
} from "~/lib/step/readStep";

import { importStepPart, solidInstead, UNIT_ASSUMED } from "./mcpStepSolid";
import {
  asksForSolid,
  precheckSolid,
  stepReadOptions,
  type ImportStepArgs,
} from "./mcpStepTool";

interface StepRead {
  ok: true;
  fileName: string;
  file: StepFile;
  step: StepExtract;
  up: UpAxis;
}
type StepFileOutcome = StepRead | { ok: false; error: string };

const BODY_REASON: Record<
  Exclude<StepBody["verdict"], "member" | "rejected"> | RejectReason,
  string
> = {
  short: "short or flat: a plate, a block or a lug",
  "round-bar":
    "a solid round bar: a shaft or a pin (round_bars: true takes them in)",
  surface: "a curved face other than a cylinder",
  curve: "an edge other than a line or a circle",
  "solid-type": "not a solid with exact faces",
  "not-prismatic": "not one section along a straight line",
  "ends-differ": "its two ends have different sections",
  unreadable: "could not be read",
};

/** Height, and the two sides in plan, of the members as read [m]. */
function sizeOf({ members }: StepExtract["extract"]) {
  const side = (axis: 0 | 1 | 2) => {
    const at = members.flatMap((m) => [m.start[axis], m.end[axis]]);
    return mm(Math.max(...at) - Math.min(...at)) / 1000;
  };
  return { height: side(2), plan: [side(0), side(1)] };
}

function linkedParts(report: ImportReport): string {
  const counts = new Map<string, number>();
  for (const { parts } of report.links)
    for (const p of parts)
      counts.set(p.name, (counts.get(p.name) ?? 0) + p.count);
  const rows = [...counts].map(([name, n]) => `${n} × ${name.slice(0, 40)}`);
  return rows.slice(0, 10).join(", ") + (rows.length > 10 ? ", …" : "");
}

function materialNotes({ materials }: ImportReport): string[] {
  const out: string[] = [];
  const short = (name: string | null) => (name ?? "").slice(0, 40);
  const unnamed = materials.find((m) => !m.name);
  if (unnamed) {
    const bars = materials.reduce((n, m) => n + m.members, 0);
    out.push(
      `The file names no material for ${unnamed.members} of ${bars} bars: ${unnamed.used} is assumed.`,
    );
  }
  const other = materials.filter((m) => m.otherDensity);
  if (other.length)
    out.push(
      `Another material than the file's: ${other.map((m) => `${short(m.name)} (${Math.round(m.otherDensity!)} kg/m³) is read as ${m.used}`).join("; ")}. Weight, stiffness and strength are then wrong: give those members their own material before you use a result.`,
    );
  const graded = materials.filter(
    (m) => m.name && m.assumed && !m.otherDensity,
  );
  if (graded.length)
    out.push(
      `No grade could be read from ${graded.map((m) => `${short(m.name)} (${m.used} is used)`).join(", ")}: the strength is an assumption, and can be too high.`,
    );
  return out;
}

function bodiesLeftOut(bodies: StepBody[]) {
  const counts = new Map<string, number>();
  for (const b of bodies) {
    if (b.verdict === "member") continue;
    const why =
      BODY_REASON[
        b.verdict === "rejected" ? (b.reason ?? "unreadable") : b.verdict
      ];
    counts.set(why, (counts.get(why) ?? 0) + 1);
  }
  return [...counts].map(([why, count]) => ({ count, what: "parts", why }));
}

async function importStep(
  { file, step, fileName, up }: StepRead,
  args: ImportStepArgs,
): Promise<MutationResult> {
  const welded = !(args.welded === false || args.welded === "false");
  const defaults: ImportOptions = welded
    ? STEP_OPTIONS
    : { ...STEP_OPTIONS, ...BUILDING_RULES };
  const extract = step.extract;
  const resolved = resolveOptions(
    extract,
    {
      base_support: args.base_support,
      gap_mm: args.gap_mm,
      exclude_profiles: args.exclude_profiles,
      sections: args.sections,
    },
    defaults,
  );
  if (!resolved.ok) return fail(resolved.error, resolved.misses);
  const options: ImportOptions = { ...defaults, ...resolved.options };

  const found = await sectionLookup(extract, resolved.picked);
  if (!found.ok) return found.failure;

  const { model, report } = toAnalysisModel(
    extract,
    options,
    found.lookup,
    fileName.replace(/\.(step|stp)$/i, ""),
  );
  // The solids that are not members are in `bodies`, with the reason: the
  // extract's own skipped list counts the same ones again, without it.
  const left = [
    ...bodiesLeftOut(step.bodies),
    ...leftOut({ ...report, skipped: [] }, options.minLength),
  ];

  if (report.members === 0) {
    const why = left.length
      ? ` Left out: ${left.map((r) => `${r.count} × ${r.what} (${r.why})`).join(", ")}.`
      : "";
    return fail(
      `No straight members came out of ${fileName}, so there is no model of a frame.${why}${solidInstead(step.bodies)}`,
    );
  }

  const groups = connectedGroups(step, model, report);
  const loose = groups.filter((g) => !g.held).length;
  const size = sizeOf(extract);
  const assumedMaterials = report.materials
    .filter((m) => m.assumed)
    .map((m) => ({ in_file: m.name, used: m.used, bars: m.members }));
  const stepNotes = [
    ...(isUnitAssumed(file) ? [UNIT_ASSUMED] : []),
    ...materialNotes(report),
    ...notes(report, options, "exclude_profiles brings"),
  ];
  if (!args.up_axis)
    stepNotes.unshift(
      `${up} is taken as up${up === "Z" ? ", as 3D Builds draws" : ""}: the frame stands ${size.height} m tall on ${size.plan.join(" × ")} m. If it lies on its side, import again with up_axis '${up === "Z" ? "Y" : "Z"}'.`,
    );
  if (loose)
    stepNotes.push(
      `${loose} of ${groups.length} welded groups have no support, directly or through rigid links: the model is a mechanism until they are connected (build_model or set_support).${welded ? " A frame drawn on centre lines whose members do not touch, such as a building, joins with welded false." : ""}`,
    );
  if (step.bodies.some(({ verdict }) => verdict !== "member"))
    stepNotes.push(
      "A part that was left out can be calculated by itself as a solid part, for its stresses: import_step again with solid true lists them.",
    );
  if (report.profiles.some((p) => p.sectionName?.startsWith(APPROX)))
    stepNotes.push(
      `${APPROX} names the size a section is nearest to, to read it by. Its numbers are those of the drawn outline, not of a library section.`,
    );
  if (report.links.length)
    stepNotes.push(
      `Rigid links stand in for parts that join welded groups: ${linkedParts(report)}. Where one turns, release the link's end with set_member. Where one carries load itself, such as a shelf board, put a member in the link's place.`,
    );

  return {
    ok: true,
    model,
    info: {
      file: fileName,
      format: "STEP",
      units: "m, N",
      ...describeModel(model),
      import: {
        members: report.members,
        nodes: report.nodes,
        supports: report.supports,
        solids_in_file: step.bodies.length,
        assumed: {
          up_axis: up,
          height_m: size.height,
          joints: welded
            ? "welded: on the drawn lines, joined where members touch"
            : "building rules: ends this close meet, braces reach their joints",
          column_bases:
            options.baseSupport === "none"
              ? "no supports"
              : options.baseSupport,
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
          ...(step.contactMoved
            ? {
                ends_moved_to_contact: step.contactMoved,
                largest_contact_move_mm: mm(step.contactMove),
              }
            : {}),
          ...(report.offsetEnds
            ? {
                rigid_offsets: report.offsetEnds,
                largest_offset_mm: mm(report.largestOffset),
              }
            : {}),
        },
        left_out: left,
        ...(groups.length > 1
          ? {
              welded_groups: groups.length,
              groups_without_support: loose,
              rigid_links: report.links.length,
            }
          : {}),
        ...profileRows(report),
        notes: stepNotes,
      },
    },
  };
}

function readStepBytes(
  bytes: Uint8Array,
  fileName: string,
  read: { up?: UpAxis; roundBars: boolean },
): StepFileOutcome {
  const kind = sniff(bytes);
  if (kind === "ifc")
    return {
      ok: false,
      error: `${fileName} is an IFC file, not STEP: use import_ifc.`,
    };
  if (kind === "other")
    return {
      ok: false,
      error: /\.x_[tb]$/i.test(fileName)
        ? "FERS cannot read Parasolid files. In SolidWorks choose File → Save As → STEP AP214 (*.step) and use that file."
        : `${fileName} could not be read as STEP (ISO 10303-21, .step or .stp).`,
    };
  try {
    // Part 21 is ASCII; names may carry Latin-1 or UTF-8.
    const text = new TextDecoder("utf-8").decode(bytes);
    const file = loadStep(text);
    const up = upAxisOf(file, read.up);
    return {
      ok: true,
      fileName,
      up,
      file,
      step: extractStep(file, {
        up,
        match: nearestCatalogueName,
        near: nearbyCatalogueName,
        roundBars: read.roundBars,
      }),
    };
  } catch (err) {
    return {
      ok: false,
      error:
        err instanceof Part21Error
          ? `${fileName} could not be read as STEP (ISO 10303-21, .step or .stp).`
          : `${fileName} could not be read: the STEP import stopped on it. The Studio's File → Import STEP shows what it reads.`,
    };
  }
}

/**
 * import_step on either host: a STEP file's bytes, read and converted. The
 * host only gets the bytes (a chat's upload, a file on the user's disk).
 */
export async function importStepFile(
  bytes: Uint8Array,
  fileName: string,
  args: Record<string, unknown>,
): Promise<StepImportOutcome> {
  const how = stepReadOptions(args as ImportStepArgs);
  if (!how.ok) return how;
  const astray = precheckSolid(args as ImportStepArgs);
  if (astray) return { ok: false, error: astray };
  const read = readStepBytes(bytes, fileName, how);
  if (!read.ok) return read;
  if (asksForSolid(args as ImportStepArgs))
    return {
      ok: true,
      fileName: read.fileName,
      result: importStepPart(
        read.file,
        read.step.bodies,
        read.fileName,
        read.up,
        args as ImportStepArgs,
      ),
    };
  return {
    ok: true,
    fileName: read.fileName,
    result: await importStep(read, args as ImportStepArgs),
  };
}
