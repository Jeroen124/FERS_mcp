// import_step with `solid`: one part of the file, whatever its shape, as a solid body. On the
// host's side, as mcpStep.ts.

import { resolveMaterial } from "~/lib/ifc/materials";
import type { Miss } from "~/lib/mcp-core/miss";
import { mm } from "~/lib/mcpIfc";
import { fail, type MutationResult } from "~/lib/mcpMutations";
import {
  materialOfSolid,
  newSolidInfo,
  solidDocument,
  type SolidMaterial,
} from "~/lib/mcpSolids";
import { boxOfBodies, surfaceOf } from "~/lib/solid/model";
import { isAlikeAllWays } from "~/lib/solid/start";
import { NoOutside } from "~/lib/step/outside";
import type { StepFile } from "~/lib/step/readStep";
import { partOf, type StepPart } from "~/lib/step/solidPart";
import { partName } from "~/lib/step/solids";
import type { StepBody, UpAxis } from "~/lib/step/types";
import { expansionPerCelsius } from "~/lib/thermalExpansion";

import type { ImportStepArgs } from "./mcpStepTool";

/** Bodies of one name and one size are one row, as the bolts of a joint. */
interface PartRow {
  /** Of the first of them in the file, from 1. */
  number: number;
  name: string;
  /** What the file calls the part, where `name` is the file's own. */
  called?: string;
  /** Largest first [m]. */
  size: number[];
  count: number;
  isMember: boolean;
}

function partRows(bodies: readonly StepBody[]): PartRow[] {
  const rows = new Map<string, PartRow>();
  bodies.forEach(({ name: given, verdict, length, h, b }, i) => {
    const name = partName(given).trim();
    const size = [length, h, b]
      .filter((v): v is number => v != null)
      .sort((p, q) => q - p);
    const key = name
      ? [name, verdict, ...size.map((v) => v.toPrecision(5))].join("|")
      : `${i}`;
    const row = rows.get(key);
    if (row) row.count += 1;
    else
      rows.set(key, {
        number: i + 1,
        name,
        size,
        count: 1,
        isMember: verdict === "member",
      });
  });
  // Tubes and beams last: they come in as members.
  const all = [...rows.values()];
  return [
    ...all.filter(({ isMember }) => !isMember),
    ...all.filter(({ isMember }) => isMember),
  ];
}

const MOST_PARTS = 20;

function partsText(rows: readonly PartRow[]): string {
  const named = rows
    .slice(0, MOST_PARTS)
    .map(({ number, name, size, count }) => {
      const facts = [
        ...(size.length ? [`${size.map(mm).join(" × ")} mm`] : []),
        ...(count > 1 ? [`${count} of them`] : []),
      ];
      return `${number}${name ? ` "${name.slice(0, 60)}"` : ""}${facts.length ? ` (${facts.join(", ")})` : ""}`;
    });
  return `${named.join("; ")}${rows.length > MOST_PARTS ? `; and ${rows.length - MOST_PARTS} more` : ""}`;
}

/** What an agent can do with a file that has no members. */
export function solidInstead(bodies: readonly StepBody[]): string {
  const rows = partRows(bodies);
  if (!rows.length) return "";
  return rows.length === 1
    ? " It can come in as a solid part instead, for its stresses: import_step again with solid true."
    : ` One of its parts can come in as a solid part instead, for its stresses: import_step again with solid, the number or name of the part: ${partsText(rows)}.`;
}

const plain = (name: string) =>
  partName(name).trim().toLowerCase().replace(/\s+/g, " ");

type Chosen =
  | { ok: true; index: number; row: PartRow }
  | { ok: false; error: string };

/** The part that `asked` names, from the number and the name the file has for it. */
function chosenPart(rows: readonly PartRow[], asked: unknown): Chosen {
  const said = String(asked).trim();
  const byNumber = (number: number): Chosen | null => {
    const row = rows.find((one) => one.number === number);
    return row ? { ok: true, index: number - 1, row } : null;
  };
  if (said === "true")
    return rows.length === 1
      ? byNumber(rows[0]!.number)!
      : {
          ok: false,
          error: `The file has ${rows.length} different parts. Say in solid which one, by its number or name: ${partsText(rows)}.`,
        };
  const name = plain(said);
  const isCalled = (test: (own: string) => boolean) =>
    rows.filter((row) =>
      [row.name, row.called].some((own) => own && test(plain(own))),
    );
  const called = [
    isCalled((own) => own === name),
    isCalled((own) => own.includes(name)),
  ].find((some) => some.length);
  if (called?.length === 1) return byNumber(called[0]!.number)!;
  if (called)
    return {
      ok: false,
      error: `${called.length} parts of the file are called ${JSON.stringify(said)}. Give the number of the one you mean: ${partsText(called)}.`,
    };
  return (
    (/^\d+$/.test(said) ? byNumber(Number(said)) : null) ?? {
      ok: false,
      error: `The file has no part ${JSON.stringify(said)}. Its parts: ${partsText(rows)}.`,
    }
  );
}

/** Why a part is not taken in: the words of the Studio's STEP import. */
function noOutsideText({ reason, face, what }: NoOutside): string {
  switch (reason) {
    case "open":
      return "The faces of this part do not close around it, so FERS cannot tell its inside from its outside. Save it as a solid, not as surfaces, in your CAD program.";
    case "crosses":
      return `Face ${face} of this part crosses itself or another face, so FERS cannot tell the inside of the part from its outside.`;
    case "several":
      return "This part is more than one body. Join them into one, or save them as parts of their own, in your CAD program.";
    case "unknown":
      return `Face ${face} of this part has a shape that FERS cannot read: ${what}.`;
    case "empty":
      return "This part has no volume.";
    case "fine":
      return "This part has more small details than FERS can handle, such as threads, engraved text or hundreds of holes. Leave them out in your CAD program and import it again.";
    case "unreadable":
      return `Face ${face} of this part could not be read.`;
  }
}

/** Said on both routes of the import. */
export const UNIT_ASSUMED =
  "The file does not say which unit it is drawn in: millimetres are taken. Check the size before you report a number.";

const FALLBACK = "steel_S235";
/** Over the density of the grade: beyond this the file means another material. */
const OTHER_DENSITY = 0.25;

/** The material asked for, else the grade that the file gives, else steel. */
function materialFor(
  asked: unknown,
  inFile: StepPart["material"],
):
  | { ok: true; own: SolidMaterial; notes: string[]; assumed?: string }
  | { ok: false; error: string; misses?: Miss[] } {
  const isAsked = asked != null && asked !== "";
  const grade = inFile ? resolveMaterial(inFile.name) : null;
  const notes: string[] = [];
  let own: SolidMaterial;
  let assumed: string | undefined;
  if (!isAsked && grade && !grade.assumed && isAlikeAllWays(grade)) {
    const { assumed: _, ...values } = grade;
    own = {
      id: 1,
      ...values,
      thermal_expansion: expansionPerCelsius(values),
    } as SolidMaterial;
  } else {
    const read = materialOfSolid(isAsked ? asked : FALLBACK);
    if (!read.ok) return read;
    own = read.own;
    if (!isAsked) {
      assumed = `${own.name}, assumed`;
      notes.push(
        `${inFile ? `The file calls the material ${JSON.stringify(inFile.name.slice(0, 60))}, and no grade could be read from that` : "The file names no material for this part"}: ${own.name} is assumed. Give the one it is of in material.`,
      );
    }
  }
  if (
    inFile?.density &&
    Math.abs(own.density / inFile.density - 1) > OTHER_DENSITY
  )
    notes.push(
      `The file gives this part ${Math.round(inFile.density)} kg/m³, and ${own.name} has ${Math.round(own.density)}: import again with the material that it is made of.`,
    );
  return { ok: true, own, notes, assumed };
}

export function importStepPart(
  file: StepFile,
  bodies: readonly StepBody[],
  fileName: string,
  up: UpAxis,
  args: ImportStepArgs,
): MutationResult {
  const isAlone = bodies.length === 1;
  // In a file of one part its name is often that of the program that wrote it.
  const ofFile = fileName.replace(/\.(step|stp)$/i, "");
  const rows = partRows(bodies).map((row) =>
    isAlone ? { ...row, name: ofFile, called: row.name } : row,
  );
  if (!rows.length) return fail(`${fileName} has no solid body in it.`);
  const chosen = chosenPart(rows, args.solid);
  if (!chosen.ok) return fail(chosen.error);
  const { index, row } = chosen;

  let part: StepPart;
  try {
    part = partOf(file, index, up);
  } catch (error) {
    if (!(error instanceof NoOutside)) throw error;
    const others = rows.filter((one) => one !== row);
    return fail(
      `${row.name ? `${JSON.stringify(row.name)}: ` : ""}${noOutsideText(error)}${others.length ? ` The other parts of the file: ${partsText(others)}.` : ""}`,
    );
  }
  const material = materialFor(args.material, part.material);
  if (!material.ok) return fail(material.error, material.misses);

  const name = row.name || ofFile;
  const data = solidDocument(name, { name, ...surfaceOf(part) }, material.own);
  const [low, high] = boxOfBodies([part])!;
  const notes = [
    ...(file.solids[index]!.unitAssumed ? [UNIT_ASSUMED] : []),
    ...(args.up_axis
      ? []
      : [
          `${up} is taken as up: the part stands ${mm(high[1] - low[1])} mm tall. If it lies on its side, import again with up_axis '${up === "Z" ? "Y" : "Z"}'.`,
        ]),
    ...material.notes,
    ...(isAlone
      ? []
      : [
          "The part is calculated by itself: parts that touch pass no force to each other in FERS. To calculate them together, join them into one body in your CAD program.",
        ]),
    ...(part.moved
      ? [
          "The file has the part far from its origin; the model has it at the origin.",
        ]
      : []),
  ];
  const info = newSolidInfo(data);
  return {
    ok: true,
    model: data as unknown as Record<string, unknown>,
    info: {
      file: fileName,
      format: "STEP",
      units: "m, N",
      ...info,
      import: {
        part: { number: index + 1, ...(row.name && { name: row.name }) },
        parts_in_file: bodies.length,
        up_axis: up,
        material: material.assumed ?? material.own.name,
        ...(notes.length && { notes }),
      },
    },
  };
}
