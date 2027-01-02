// What the authoring tools do with a solid body: a part drawn from its outline, its holds, its
// loads, the size of its elements and its check on stress.

import { checkOfFormula } from "~/lib/checkFormula";
import { readIdRuns } from "~/lib/idRanges";
import type { ResolvedMaterial } from "~/lib/ifc/materials";
import type { V3 } from "~/lib/ifc/types";
import {
  material,
  materialRows,
  resolveMaterialArg,
  settings,
} from "~/lib/mcp-modelBuilders";
import type { Miss } from "~/lib/mcp-core/miss";
import { missedOption } from "~/lib/mcp-core/miss";
import {
  analysisOf,
  automaticCombinations,
  coerceNumber,
  combinationRows,
  fail,
  kindFollower,
  listOf,
  loadCaseOf,
  nextId,
  openLoadCase,
  parseJsonArg,
  parseModel,
  REQUIRED_OPTION_DEFAULTS,
  type MutationResult,
} from "~/lib/mcpMutations";
import {
  getLoadCases,
  getLoadCombinations,
  getMaterials,
  getSolidBodies,
} from "~/lib/modelTree";
import {
  materialToModelUnits,
  metresPerModelLength,
  stressToSI,
} from "~/lib/section/modelUnits";
import { permanentLoadCaseId } from "~/lib/selfWeight";
import {
  addSolidBody,
  boxOfBodies,
  changeSolidBody,
  hasSolids,
  isBare,
  putSolidSupport,
  sizeAtFaces,
  sizeOfBody,
  solidBody,
  solidFaces,
  surfaceOf,
  type NewSolidBody,
} from "~/lib/solid/model";
import {
  areSameFaces,
  caseForSolidLoad,
  holdFaces,
  isHole,
  newSolidCaseName,
} from "~/lib/solid/onFaces";
import {
  drawnOut,
  OutlineProblem,
  placed,
  type ClosedSurface,
  type Ring,
} from "~/lib/solid/outline";
import { middleOf } from "~/lib/solid/spots";
import { isAlikeAllWays, solidModel } from "~/lib/solid/start";
import {
  besideProblems,
  checkProblems,
  isHeld,
  loadProblem,
  materialProblem,
  noSolidBeside,
  notItsFaces,
  sizeProblem,
  solidTitle,
  stillMoves,
  supportProblem,
} from "~/lib/solidProblems";
import {
  describeSolid,
  faceRows,
  facesText,
  holdWords,
  placeText,
  sizeText,
  wayText,
} from "~/lib/solidWords";
import { forceAndLength } from "~/lib/springUnits";
import { cross, dot, norm, sub, unit } from "~/lib/step/vector";
import type { SolidBody, SolidHold, SolidLoadKind } from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  getForceScaleFactor,
  getLengthScaleFactor,
} from "~/utils/unit-conversion-functions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

class Refused extends Error {
  constructor(
    message: string,
    readonly misses?: Miss[],
  ) {
    super(message);
  }
}

function refuse(message: string, misses?: Miss[]): never {
  throw new Refused(message, misses);
}

/** What `change` makes of the model; a refusal within it is the answer. */
function changed(
  modelJson: unknown,
  change: (data: FERS) => { data: FERS; info: Record<string, unknown> },
): MutationResult {
  const parsed = parseModel(modelJson);
  if (!parsed.ok) return parsed;
  return answered(() => change(parsed.model as FERS));
}

function answered(
  make: () => { data: FERS; info: Record<string, unknown> },
): MutationResult {
  try {
    const { data, info } = make();
    return { ok: true, model: data as unknown as Doc, info };
  } catch (error) {
    if (error instanceof Refused) return fail(error.message, error.misses);
    throw error;
  }
}

const isDoc = (v: unknown): v is Doc =>
  !!v && typeof v === "object" && !Array.isArray(v);

/** LLM clients pad what they do not use: with null, "", false, [] or {}. */
export const isGiven = (v: unknown): boolean =>
  typeof v === "string"
    ? !/^\s*(\[\s*\]|\{\s*\}|null|false)?\s*$/i.test(v)
    : typeof v === "object" && v !== null
      ? Object.keys(v).length > 0
      : v != null && v !== false;

const isTrue = (v: unknown): boolean => v === true || v === "true";

const short = (v: number): number => Number(v.toPrecision(6));

/** Undefined where it is not given; what cannot be read is refused, or a default would stand in for it. */
function numberOf(raw: unknown, what: string): number | undefined {
  if (!isGiven(raw)) return undefined;
  return (
    coerceNumber(raw) ??
    refuse(`${what} is a number; got ${JSON.stringify(raw)}.`)
  );
}

function readJson(raw: unknown, what: string): unknown {
  const read = parseJsonArg(raw, what);
  return read.ok ? read.value : refuse(read.error);
}

function readObject(
  raw: unknown,
  what: string,
  fields: readonly string[],
  also: Record<string, string> = {},
): Doc {
  const value = readJson(raw, what);
  if (!isDoc(value))
    refuse(`${what} must be a JSON object, of ${fields.join(", ")}.`);
  const read: Doc = {};
  const unknown: string[] = [];
  for (const [key, own] of Object.entries(value as Doc)) {
    if (own !== false && !isGiven(own)) continue;
    const name = also[key] ?? key;
    if (fields.includes(name)) read[name] ??= own;
    else unknown.push(key);
  }
  if (unknown.length)
    refuse(
      `${what}: unknown field(s) ${unknown.join(", ")}. It takes ${fields.join(", ")}.`,
    );
  return read;
}

function placeOf(raw: unknown, what: string): V3 {
  const value = readJson(raw, what);
  const given: unknown[] = Array.isArray(value)
    ? value
    : isDoc(value)
      ? ["X", "Y", "Z"].map(
          (axis) => (value[axis] ?? value[axis.toLowerCase()]) as unknown,
        )
      : [];
  const at = given.map((v) => coerceNumber(v) ?? NaN);
  if (at.length !== 3 || !at.every(Number.isFinite))
    refuse(`${what} is [x, y, z]; got ${JSON.stringify(value)}.`);
  return at as V3;
}

/** What a tool put into a model of solids that the solver refuses there; null when it is fine. */
export function refusedOnSolids(before: string, after: Doc): string | null {
  const now = after as unknown as FERS;
  if (!hasSolids(now)) return null;
  const problemsOf = (data: FERS) => [
    ...besideProblems(data),
    ...checkProblems(data),
  ];
  const found = problemsOf(now);
  if (!found.length) return null;
  const was = new Set(
    problemsOf(JSON.parse(before) as FERS).map(({ message }) => message),
  );
  const message = found.find((one) => !was.has(one.message))?.message;
  return message
    ? `${message[0]!.toUpperCase()}${message.slice(1)}. The model is as it was.`
    : null;
}

export interface OnSolidArgs {
  solid_body_id?: unknown;
  faces?: unknown;
}

function bodyOf(data: FERS, id: unknown): SolidBody {
  const bodies = getSolidBodies(data);
  if (!bodies.length)
    refuse(
      "This model has no solid body to have faces. add_plate_surface makes one from an outline, in `solid`.",
    );
  const given = coerceNumber(id);
  // No tool numbers a body 0: it is what a client fills in.
  const asked =
    given === 0 && !bodies.some((one) => one.id === 0) ? undefined : given;
  const body =
    asked === undefined
      ? bodies.length === 1
        ? bodies[0]
        : undefined
      : bodies.find((one) => one.id === asked);
  if (!body)
    refuse(
      `${asked === undefined ? "This model has more than one solid body" : `There is no solid body ${asked}`}: name one in solid_body_id, of ${bodies.map(solidTitle).join(", ")}.`,
    );
  const own = body as SolidBody;
  if (![own.points, own.triangles, own.triangle_faces].every(Array.isArray))
    refuse(
      `${solidTitle(own)} has no points and triangles here: load_model left them out. Pass the model_ref, not this model.`,
    );
  return own;
}

const LISTED = 'validate_model with faces "all" lists them.';

/** Faces as [7, 8], "7, 8" or "3-6". */
function facesOf(body: SolidBody, raw: unknown, what = "faces"): number[] {
  const known = solidFaces(body).map(({ face }) => face);
  if (typeof raw === "string" && !/^\s*\[/.test(raw)) {
    const runs = readIdRuns(raw.replace(/"/g, ""), known);
    if (runs?.ids.length && !runs.unknown.length) return runs.ids;
    if (/^\W*all\W*$/i.test(raw)) return known;
  }
  const value =
    typeof raw === "string" && !/^\s*\[/.test(raw)
      ? raw.split(/[\s,;]+/).filter(Boolean)
      : readJson(raw, what);
  const faces = (Array.isArray(value) ? value : [value]).map(
    (one) => coerceNumber(one) ?? NaN,
  );
  if (!isGiven(value) || !faces.every(Number.isInteger))
    refuse(
      `${what} is a list of the numbers of faces of ${solidTitle(body)}, such as [${known.at(-1)}]${isGiven(raw) ? `; got ${JSON.stringify(raw)}` : ""}. ${LISTED}`,
    );
  const astray = notItsFaces(body, faces, what);
  if (astray) refuse(`${astray}. ${LISTED}`);
  return [...new Set(faces)];
}

/** The rows of the face list that these are in, for an agent to see what it named. */
const rowsWith = (body: SolidBody, faces: readonly number[]) =>
  faceRows(body).filter((row) =>
    row.faces.some((face) => faces.includes(face)),
  );

const MOST_ROWS = 12;

function namedFaces(body: SolidBody, faces: readonly number[]) {
  const rows = rowsWith(body, faces).map(({ text }) => text);
  return rows.length > MOST_ROWS
    ? [...rows.slice(0, MOST_ROWS), `and ${rows.length - MOST_ROWS} more`]
    : rows;
}

// ── A part ───────────────────────────────────────────────────────────────────

const LENGTHS = ["mm", "cm", "m", "in", "ft"];

function metresPer(value: unknown, what: string): number {
  const said = String(value ?? "")
    .trim()
    .toLowerCase();
  return LENGTHS.includes(said)
    ? getLengthScaleFactor(said)
    : refuse(
        `${what} takes the unit of its lengths in \`unit\`: ${LENGTHS.join(", ")}${said ? `; got "${said}"` : ""}.`,
      );
}

const DRAWN = [
  "outline",
  "thickness",
  "unit",
  "holes",
  "origin",
  "x_axis",
  "y_axis",
  "size",
  "face_sizes",
];
const ALSO_DRAWN = {
  corners: "outline",
  points: "outline",
  units: "unit",
  depth: "thickness",
  height: "thickness",
  openings: "holes",
  mesh_size: "size",
  element_size: "size",
};

const isNumbers = (v: unknown): v is number[] =>
  Array.isArray(v) && v.length > 0 && v.every((n) => typeof n === "number");

function ringOf(value: unknown, what: string): Ring {
  if (isNumbers(value) && value.length === 3) return value;
  if (Array.isArray(value) && value.length > 0 && value.every(isNumbers))
    return value;
  return refuse(
    `${what} is a circle [x, y, diameter], or a list of corners [x, y], of which one with a radius is [x, y, radius]; got ${JSON.stringify(value)?.slice(0, 120)}.`,
  );
}

const scaledBy = (v: number, factor: number) =>
  Number((v * factor).toPrecision(12)) + 0;

// The server draws it while its other callers wait.
const MOST_HOLES = 1000;
const MOST_CORNERS = 5000;

function refuseTooMany(outline: Ring, holes: readonly Ring[]) {
  if (holes.length > MOST_HOLES)
    refuse(
      `solid has ${holes.length} holes, and ${MOST_HOLES} is the most that a part is drawn with. Leave out those that carry no load.`,
    );
  const corners = [outline, ...holes].reduce(
    (sum, ring) => sum + (isNumbers(ring) ? 0 : ring.length),
    0,
  );
  if (corners > MOST_CORNERS)
    refuse(
      `solid has ${corners} corners, and ${MOST_CORNERS} is the most that a part is drawn with. A round corner is one corner with a radius, [x, y, radius], and a round hole is [x, y, diameter].`,
    );
}

/** A part as an agent draws it, in the lengths of the model. */
function drawnBody(raw: unknown, data?: FERS): Omit<NewSolidBody, "material"> {
  const drawn = readObject(raw, "solid", DRAWN, ALSO_DRAWN);
  const factor =
    metresPer(drawn.unit, "solid") /
    metresPerModelLength(data ?? { settings: null });
  const holes = isNumbers(drawn.holes) ? [drawn.holes] : (drawn.holes ?? []);
  if (!Array.isArray(holes)) refuse("solid.holes is a list of holes.");
  let surface: ClosedSurface;
  try {
    const outline = ringOf(drawn.outline, "solid.outline");
    const openings = (holes as unknown[]).map((hole, i) =>
      ringOf(hole, `Hole ${i + 1}`),
    );
    refuseTooMany(outline, openings);
    surface = placed(
      drawnOut(
        outline,
        numberOf(drawn.thickness, "solid.thickness") ??
          refuse("solid.thickness is required: how thick the part is."),
        openings,
      ),
      placeOf(drawn.origin ?? [0, 0, 0], "solid.origin"),
      placeOf(drawn.x_axis ?? [1, 0, 0], "solid.x_axis"),
      placeOf(drawn.y_axis ?? [0, 1, 0], "solid.y_axis"),
    );
  } catch (error) {
    if (error instanceof OutlineProblem || !(error instanceof Refused))
      refuse(`solid: ${(error as Error).message}`);
    throw error;
  }
  return {
    ...surfaceOf({
      ...surface,
      points: surface.points.map(
        (point) => point.map((v) => scaledBy(v, factor)) as V3,
      ),
    }),
    ...meshOf(drawn, factor),
  };
}

/** `size` and `face_sizes` of what an agent gives, in the lengths of the model. */
function meshOf(given: Doc, factor: number): Pick<NewSolidBody, "mesh"> {
  const sizeOf = (raw: unknown, what: string) =>
    scaledBy(
      numberOf(raw, what) ?? refuse(`${what} is a length above zero.`),
      factor,
    );
  const rows: unknown = given.face_sizes ?? [];
  if (!Array.isArray(rows) || !rows.every(isDoc))
    refuse('face_sizes is a list such as [{"faces":[8],"size":2}].');
  const face_sizes = (rows as Doc[]).map((row) => ({
    faces: [row.faces].flat().map(Number),
    size: sizeOf(row.size, "The size in face_sizes"),
  }));
  const size = given.size == null ? undefined : sizeOf(given.size, "size");
  return size === undefined && !face_sizes.length
    ? {}
    : { mesh: { ...(size !== undefined && { size }), face_sizes } };
}

function checkMesh(data: FERS, body: SolidBody) {
  const [low, high] = boxOfBodies([body])!;
  const long = Math.hypot(...high.map((v, k) => v - low[k]!));
  const { length } = forceAndLength(data);
  const check = (size: number, what: string) => {
    const problem = sizeProblem(body, size, what);
    if (problem) refuse(`${problem}.`);
    if (size > long)
      refuse(
        `A ${what} of ${short(size)} ${length} is larger than the part itself, ${sizeText(data, body)}: say what it is in with "unit", such as "mm".`,
      );
  };
  if (body.mesh?.size != null) check(body.mesh.size, "size");
  for (const { faces, size } of body.mesh?.face_sizes ?? []) {
    const astray = notItsFaces(body, faces, "face_sizes");
    if (astray) refuse(`${astray}.`);
    check(size, "size in face_sizes");
  }
}

const A_MATERIAL =
  'A solid needs its `material`: a list_materials preset such as "steel_S355", or your own values such as {"preset":"steel_S235","yield_stress_MPa":275}.';

export type SolidMaterial = ReturnType<typeof material>;

/** A material as a tool is given it, where a solid can be of it. */
export function materialOfSolid(
  raw: unknown,
):
  | { ok: true; own: SolidMaterial }
  | { ok: false; error: string; misses?: Miss[] } {
  const res = resolveMaterialArg(raw, "steel_S235");
  if (!res.ok) return res;
  if (!res.value) return { ok: false, error: A_MATERIAL };
  const made = material(1, res.value);
  return isAlikeAllWays(made)
    ? { ok: true, own: made }
    : {
        ok: false,
        error: `${made.name} is not alike in every direction (E / 2G - 1 is ${short(made.e_mod / (2 * made.g_mod) - 1)}, where a solid takes 0 to 0.49), so a solid cannot be of it. Calculate the part as a member or a plate.`,
      };
}

/** A model around one body, whose lengths are in metres. */
export function solidDocument(
  name: string,
  body: Omit<NewSolidBody, "material">,
  own: SolidMaterial,
): FERS {
  const start = solidModel(
    name,
    body,
    own as unknown as ResolvedMaterial,
  ) as Doc;
  return {
    ...start,
    settings: settings(name),
    model: { ...start.model, materials: [own] },
    analysis: {
      ...start.analysis,
      load_combinations: automaticCombinations(start.analysis.load_cases),
    },
  } as unknown as FERS;
}

const ON_A_SOLID =
  "Hold the part by its faces with set_support (faces, preset) and load them with add_load (kind face_force, face_pressure, face_moment or face_pin, with faces). Its own weight goes along -Y.";

/** What a tool answers that made a model of one part. */
export function newSolidInfo(data: FERS): Record<string, unknown> {
  return {
    ...describeSolid(data, getSolidBodies(data)[0]!),
    new_model: {
      materials: materialRows(getMaterials(data) as unknown as Doc[]),
      load_cases: getLoadCases(data).map(({ id, name }) => ({ id, name })),
      load_combinations: getLoadCombinations(data).map(({ id, name }) => ({
        id,
        name,
      })),
    },
    note: ON_A_SOLID,
  };
}

/** The material that a body gets in a model that is there: a new one, or one it has. */
function materialIn(
  data: FERS,
  { material: raw, material_id }: SolidPartArgs,
): { data: FERS; id: number } {
  const materials = getMaterials(data);
  if (isGiven(raw)) {
    const read = materialOfSolid(raw);
    if (!read.ok) refuse(read.error, read.misses);
    const { id: _, ...own } = materialToModelUnits(
      (read as { own: SolidMaterial }).own,
      data,
    );
    const text = JSON.stringify(own);
    const same = materials.find(
      ({ id: __, ...m }) => JSON.stringify(m) === text,
    );
    if (same) return { data, id: same.id };
    const id = nextId(materials);
    return {
      data: {
        ...data,
        model: { ...data.model, materials: [...materials, { id, ...own }] },
      } as FERS,
      id,
    };
  }
  const asked = coerceNumber(material_id);
  const own =
    asked !== undefined
      ? materials.find((m) => m.id === asked)
      : (materials.find((m) => m.id === getSolidBodies(data)[0]?.material) ??
        (materials.length === 1 ? materials[0] : undefined));
  if (!own)
    refuse(
      asked !== undefined
        ? `There is no material ${asked}; the model has ${materials.map((m) => `${m.id} (${m.name})`).join(", ") || "none"}.`
        : A_MATERIAL,
    );
  return { data, id: (own as { id: number }).id };
}

/** A model without anything in it may ask for what no solid takes. */
function readyForSolids(data: FERS): FERS {
  const analysis = structuredClone(data.analysis ?? {}) as Doc;
  for (const block of ["modal", "buckling", "seismic", "time_history"])
    delete analysis[block];
  const cases = listOf(analysis, "load_cases");
  if (!cases.length) openLoadCase(analysis, "G - Permanent");
  analysis.options = {
    ...REQUIRED_OPTION_DEFAULTS,
    ...analysis.options,
    order: "LINEAR",
    dimensionality: "3D",
    enable_self_weight: true,
    self_weight_load_case_id: permanentLoadCaseId(cases as []),
  };
  if (!listOf(analysis, "load_combinations").length)
    analysis.load_combinations = automaticCombinations(cases);
  return { ...data, analysis } as FERS;
}

export interface SolidPartArgs {
  model?: unknown;
  solid?: unknown;
  name?: unknown;
  material?: unknown;
  material_id?: unknown;
}

const PART_ARGS = new Set([
  "model",
  "model_ref",
  "solid",
  "name",
  "material",
  "material_id",
]);
const PLATE_DEFAULTS = /^(auto|none|shell|mindlin|plane_stress|0)$/i;

/** A part from an outline and a thickness: a new model of it, or one more body in `model`. */
export function addSolidPart(args: SolidPartArgs): MutationResult {
  const of = Object.entries(args)
    .filter(
      ([key, value]) =>
        !PART_ARGS.has(key) &&
        isGiven(value) &&
        !PLATE_DEFAULTS.test(String(value)) &&
        !(key.startsWith("stiffness_") && Number(value) === 1),
    )
    .map(([key]) => key);
  if (of.length)
    return fail(
      `With \`solid\` it draws a solid part, which takes no ${of.join(", ")}: ${of.includes("thickness") ? "its thickness goes inside `solid`" : "that is of a plate"}.`,
    );
  const name = typeof args.name === "string" ? args.name.trim() : "";
  const named = (body: Omit<NewSolidBody, "material">) => ({
    ...(name && { name }),
    ...body,
  });
  if (args.model == null)
    return answered(() => {
      const read = isGiven(args.material)
        ? materialOfSolid(args.material)
        : { ok: false as const, error: A_MATERIAL };
      if (!read.ok)
        return refuse(read.error, "misses" in read ? read.misses : []);
      const data = solidDocument(
        name || "Solid part",
        named(drawnBody(args.solid)),
        read.own,
      );
      checkMesh(data, getSolidBodies(data)[0]!);
      return { data, info: newSolidInfo(data) };
    });
  return changed(args.model, (given) => {
    const [beside] = noSolidBeside(given);
    if (beside) refuse(`${beside}. Leave model_ref out to start one.`);
    if (!hasSolids(given) && !isBare(given))
      refuse(
        "This model has nodes, and a solid body stands in a model of its own: leave model_ref out to start one.",
      );
    const open = hasSolids(given) ? given : readyForSolids(given);
    const { data: ready, id: material } = materialIn(open, args);
    const { data, id } = addSolidBody(ready, {
      ...named(drawnBody(args.solid, given)),
      material,
    });
    const body = solidBody(data, id)!;
    const problem = materialProblem(
      getMaterials(data).find((m) => m.id === material)!,
      body,
    );
    if (problem) refuse(`${problem}.`);
    checkMesh(data, body);
    return {
      data,
      info: {
        ...describeSolid(data, body),
        note:
          getSolidBodies(data).length > 1
            ? "Each body is calculated by itself: bodies that touch pass no force to each other."
            : ON_A_SOLID,
      },
    };
  });
}

// ── Holds ────────────────────────────────────────────────────────────────────

const AXES = ["X", "Y", "Z"] as const;
type Axis = (typeof AXES)[number];

const alongOnly = (...held: Axis[]): SolidHold => ({
  kind: "Axes",
  X: held.includes("X"),
  Y: held.includes("Y"),
  Z: held.includes("Z"),
});

const HOLDS: Record<string, SolidHold> = {
  fixed: { kind: "Fixed" },
  clamped: { kind: "Fixed" },
  sliding: { kind: "Sliding" },
  frictionless: { kind: "Sliding" },
  roller: { kind: "Sliding" },
  symmetry: { kind: "Symmetry" },
  ...Object.fromEntries(
    AXES.flatMap((axis) => [
      [`holds_${axis.toLowerCase()}`, alongOnly(axis)],
      [`roller_${axis.toLowerCase()}`, alongOnly(axis)],
      [
        `slides_${axis.toLowerCase()}`,
        alongOnly(...AXES.filter((other) => other !== axis)),
      ],
    ]),
  ),
};

const isSquare = ({ kind }: SolidHold) =>
  kind === "Sliding" || kind === "Symmetry";

const PRESETS =
  "fixed, sliding (held square to the faces only), pinned (a hole on its pin), symmetry, holds_x|y|z, slides_x|y|z, free";

export interface SolidSupportArgs extends OnSolidArgs {
  model: unknown;
  node_ids?: unknown;
  support_id?: unknown;
  preset?: unknown;
  X?: unknown;
  Y?: unknown;
  Z?: unknown;
  RX?: unknown;
  RY?: unknown;
  RZ?: unknown;
  shared_edge?: unknown;
  bedding?: unknown;
  [other: string]: unknown;
}

const isOf = (value: unknown, word: string) =>
  String(value ?? "")
    .trim()
    .toLowerCase() === word;

/** The holds that a call asks for, on the same faces; none lets them go. */
function holdsAsked(
  data: FERS,
  body: SolidBody,
  faces: number[],
  args: SolidSupportArgs,
): SolidHold[] {
  const { force, length } = forceAndLength(data);
  const unit = `${force}/${length}³`;
  for (const [key, value] of Object.entries(args))
    if (isGiven(value) && /_stiffness$|^stiffness_curves$/.test(key))
      refuse(
        `${key} is of a support at a node. A face on springs takes bedding {"normal":…,"tangential":…}, in ${unit}.`,
      );
  if (!isGiven(args.bedding)) return stiffHolds(body, faces, args);

  const given = readObject(args.bedding, "bedding", ["normal", "tangential"]);
  const [normal, tangential] = ["normal", "tangential"].map(
    (way) => numberOf(given[way], `bedding.${way}, in ${unit},`) ?? 0,
  ) as [number, number];
  const isHeldToo = ["preset", ...AXES].some(
    (key) => isGiven(args[key]) && !isOf(args[key], "free"),
  );
  const beside = isHeldToo ? stiffHolds(body, faces, args) : [];
  if (
    beside.some(
      (hold) => hold.kind === "Fixed" || (isSquare(hold) && normal > 0),
    )
  )
    refuse(
      `Bedding gives way, and ${isGiven(args.preset) ? `preset ${String(args.preset)}` : "X, Y and Z Fixed"} holds these faces without any give: leave one of them out. X, Y or Z Fixed, one or two of them, goes with bedding.`,
    );
  return [{ kind: "Springs", normal, tangential }, ...beside];
}

/** Whether a hold square to these faces works along this axis anywhere on them. */
function isSquareAlong(
  body: SolidBody,
  faces: readonly number[],
  axis: Axis,
): boolean {
  const k = AXES.indexOf(axis);
  return solidFaces(body)
    .filter(({ face }) => faces.includes(face))
    .some((face) =>
      face.kind === "flat"
        ? Math.abs(face.normal![k]!) > 1e-6
        : face.kind !== "round" || Math.abs(face.axis![k]!) < 1 - 1e-6,
    );
}

/** The holds without any give. */
function stiffHolds(
  body: SolidBody,
  faces: number[],
  args: SolidSupportArgs,
): SolidHold[] {
  for (const key of ["RX", "RY", "RZ", "warping"])
    if (isGiven(args[key]) && !isOf(args[key], "free"))
      refuse(
        `A face has no ${key} of its own: preset fixed holds a whole face, so that it cannot turn either.`,
      );
  const own = AXES.filter((axis) => {
    const said = args[axis];
    if (!isGiven(said) || isOf(said, "free")) return false;
    return (
      isOf(said, "fixed") ||
      refuse(
        `${axis} is Fixed or Free on the faces of a solid (got ${JSON.stringify(said)}): it has no one-way support, and springs go in bedding.`,
      )
    );
  });
  const freed = AXES.filter((axis) => isOf(args[axis], "free"));
  const preset = String(args.preset ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]/g, "_");
  const edge = isTrue(args.shared_edge);
  const squareHolds = (hold: SolidHold, more: Axis[]): SolidHold[] => {
    const astray = freed.find((axis) => isSquareAlong(body, faces, axis));
    if (astray)
      refuse(
        `${astray} Free does not go with preset ${preset}, which holds ${facesText(faces)} along ${astray} too. Say X, Y or Z Fixed, without a preset, for what is held.`,
      );
    const held = AXES.filter(
      (axis) =>
        own.includes(axis) || (more.includes(axis) && !freed.includes(axis)),
    );
    if (held.length === 3) return [HOLDS.fixed!];
    return [hold, ...(held.length ? [alongOnly(...held)] : [])];
  };

  if (preset === "free" && !own.length) return [];
  if (preset === "pinned" && !edge) {
    if (!isHole(body, faces))
      refuse(
        "pinned is for a hole on its pin. A flat face that is held in X, Y and Z cannot turn either: say fixed. To let the part turn, hold one line of it: the two faces that meet there with shared_edge true.",
      );
    const axis = solidFaces(body).find(({ face }) => face === faces[0])!.axis!;
    const along = AXES[axis.findIndex((v) => Math.abs(v) > 1 - 1e-6)];
    return squareHolds(HOLDS.sliding!, along ? [along] : []);
  }
  const hold =
    preset === "pinned" ? HOLDS.fixed : preset ? HOLDS[preset] : undefined;
  if (preset && preset !== "free" && !hold)
    refuse(
      `preset "${String(args.preset)}" is not one for the faces of a solid. Use one of: ${PRESETS}.`,
      [missedOption("preset", args.preset)],
    );
  if (!hold && !own.length)
    refuse(
      `Say how ${facesText(faces)} ${faces.length > 1 ? "are" : "is"} held: preset ${PRESETS}; or X, Y, Z "Fixed".`,
    );
  if (!hold) return [own.length === 3 ? HOLDS.fixed! : alongOnly(...own)];
  if (isSquare(hold)) return squareHolds(hold, []);
  const held = AXES.filter(
    (axis) =>
      !freed.includes(axis) &&
      (hold.kind === "Fixed" ||
        own.includes(axis) ||
        (hold.kind === "Axes" && !!hold[axis])),
  );
  return [held.length === 3 ? HOLDS.fixed! : alongOnly(...held)];
}

const HOW_TO_HOLD =
  "Hold more faces, or these in more directions: X, Y or Z Fixed goes in the same call with any preset or with bedding.";

/** What held these faces and no longer does, since a call gives all that holds them. */
function replaced(
  before: SolidBody,
  faces: readonly number[],
  holds: readonly SolidHold[],
): string | null {
  const was = (before.supports ?? []).filter(
    (support) =>
      !support.shared_edge &&
      support.faces.some((face) => faces.includes(face)),
  );
  const isSame =
    JSON.stringify(was.map(({ hold }) => hold)) === JSON.stringify(holds);
  if (!was.length || !holds.length || isSame) return null;
  const lost = faces.filter((face) =>
    was.some((support) => support.faces.includes(face)),
  );
  return `This replaces what held ${facesText(lost)} before, ${was.map(({ hold }) => holdWords(hold)).join(", and ")}: give all that holds a face in one call.`;
}

export function setSolidSupport(args: SolidSupportArgs): MutationResult {
  return changed(args.model, (given) => {
    if (isGiven(args.node_ids))
      refuse(
        "node_ids are nodes and faces those of a solid body: give one of them.",
      );
    const body = bodyOf(given, args.solid_body_id);
    const faces = facesOf(body, args.faces);
    const edge = isTrue(args.shared_edge);
    const holds = holdsAsked(given, body, faces, args);
    const asked = coerceNumber(args.support_id);
    if (asked !== undefined && !body.supports?.some(({ id }) => id === asked))
      refuse(
        `${solidTitle(body)} has no support ${asked}: leave support_id out for a new one.`,
      );

    let data = given;
    if (asked !== undefined && holds[0])
      data = putSolidSupport(
        data,
        body.id,
        { faces, hold: holds[0], ...(edge && { shared_edge: true }) },
        asked,
      );
    else
      data = holdFaces(data, { body: body.id, faces }, holds[0] ?? null, edge);
    for (const hold of holds.slice(1))
      data = putSolidSupport(data, body.id, { faces, hold });

    const next = solidBody(data, body.id)!;
    const made = (next.supports ?? []).filter(
      (support) =>
        areSameFaces(support.faces, faces) && !!support.shared_edge === edge,
    );
    for (const support of made) {
      const problem = supportProblem(next, support);
      if (problem) refuse(`${problem}.`);
    }
    const free = next.supports?.length ? stillMoves(next) : "nothing holds it";
    const notes = [
      asked === undefined && !edge && replaced(body, faces, holds),
      free && HOW_TO_HOLD,
    ].filter(Boolean);
    return {
      data,
      info: {
        solid_body_id: body.id,
        ...(holds.length
          ? {
              support_ids: made.map(({ id }) => id),
              holds: `${edge ? "the edge between " : ""}${facesText(faces)}: ${holds.map(holdWords).join(", and ")}`,
            }
          : { let_go: facesText(faces) }),
        faces: namedFaces(body, faces),
        body: free
          ? `not held yet: ${free}`
          : isHeld(next)
            ? "held"
            : "the solver tells whether it is held",
        ...(notes.length && { note: notes.join(" ") }),
      },
    };
  });
}

// ── Loads ────────────────────────────────────────────────────────────────────

const FACE_LOADS: Record<string, SolidLoadKind["kind"]> = {
  face_pressure: "Pressure",
  face_force: "Force",
  face_moment: "Moment",
  face_pin: "Pin",
};
export const FACE_LOAD_KINDS = Object.keys(FACE_LOADS);

const faceLoadOf = (kind: unknown): SolidLoadKind["kind"] | undefined => {
  const said = String(kind ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]/g, "_");
  return FACE_LOADS[said] ?? FACE_LOADS[`face_${said}`];
};

export interface AddSolidLoadArgs extends OnSolidArgs {
  model: unknown;
  load_case_id?: unknown;
  kind: unknown;
  magnitude: unknown;
  direction_x?: unknown;
  direction_y?: unknown;
  direction_z?: unknown;
  at?: unknown;
  [other: string]: unknown;
}

/** Whether a call is about the faces of a solid body. */
export const isOnFaces = (args: Record<string, unknown>): boolean =>
  ["faces", "shared_edge", "bedding", "at"].some((key) => isGiven(args[key])) ||
  /^\W*face_/i.test(String(args.kind ?? "")) ||
  (!!coerceNumber(args.solid_body_id) &&
    !/^\W*temperature/i.test(String(args.kind ?? "")));

/** What no load on a face has; read, it would seem to count. */
const OF_MEMBERS = [
  "node",
  "member",
  "position",
  "start_frac",
  "end_frac",
  "end_magnitude",
  "polygon",
  "axes",
  "distribution_dx",
  "distribution_dy",
  "distribution_dz",
  "continuous",
  "surface_id",
  "plate_element_id",
  "projected",
  "member_set_id",
  "delta_t_y",
  "delta_t_z",
  "delta_t_formula",
];

const NO_PLACE_THERE =
  "`at` is the point where a face_force acts on a solid part. A load on a member takes `position`, the fraction along it (0.5 is its middle), and a load at a node its `node`.";

/** Over the size of the part: a force so far off is more likely in another unit. */
const FAR = 5;
const TOO_FAR = 50;

/** How many times its own size a place lies away from the part. */
function timesAway(body: SolidBody, at: V3): number {
  const [low, high] = boxOfBodies([body])!;
  const off = at.map((v, k) => Math.max(low[k]! - v, 0, v - high[k]!));
  return Math.hypot(...off) / sizeOfBody(body);
}

/** Holes on one line with these: a pin through a fork goes through both of its cheeks. */
function onOneLine(body: SolidBody, faces: readonly number[]): number[] {
  const holes = solidFaces(body).filter(({ hole }) => hole);
  const own = holes.find(({ face }) => faces.includes(face));
  if (!own) return [];
  return holes
    .filter(({ face, axis, centre, radius }) => {
      if (faces.includes(face) || Math.abs(dot(axis!, own.axis!)) < 0.9999)
        return false;
      const off = norm(cross(sub(centre, own.centre), own.axis!));
      return (
        off < 0.01 * own.radius! &&
        Math.abs(radius! - own.radius!) < 0.01 * own.radius!
      );
    })
    .map(({ face }) => face);
}

export function addSolidLoad(args: AddSolidLoadArgs): MutationResult {
  return changed(args.model, (given) => {
    const kind =
      faceLoadOf(args.kind) ??
      (isGiven(args.at) && !isGiven(args.faces)
        ? refuse(NO_PLACE_THERE)
        : refuse(
            `kind "${String(args.kind)}" does not go on the faces of a solid body: use ${FACE_LOAD_KINDS.join(", ")}.`,
            [missedOption("kind", args.kind)],
          ));
    const body = bodyOf(given, args.solid_body_id);
    let faces = facesOf(body, args.faces);
    const astray = OF_MEMBERS.filter((key) => {
      const value = args[key];
      return (
        isGiven(value) &&
        Number(value) !== 0 &&
        !(key === "end_frac" && Number(value) === 1) &&
        !(key === "axes" && isOf(value, "global"))
      );
    });
    if (astray.length) refuse(`A load on faces takes no ${astray.join(", ")}.`);
    const { force, length } = forceAndLength(given);
    let magnitude =
      coerceNumber(args.magnitude) ??
      refuse("magnitude is required and must be a number.");
    let way = (["x", "y", "z"] as const).map(
      (axis) => coerceNumber(args[`direction_${axis}`]) ?? 0,
    ) as V3;
    const isAimed = norm(way) > 0;
    if (isAimed) way = unit(way);
    const middle = middleOf(body, faces)!;
    const area = `${short(middle.area)} ${length}²`;
    const notes: string[] = [];

    if (kind === "Pressure") {
      const isFlat = norm(middle.normal) > 1 - 1e-6;
      const along = isAimed ? dot(way, middle.normal) : -1;
      if (!(isFlat || !isAimed) || Math.abs(along) < 0.999)
        refuse(
          `A pressure goes square into its faces, so it takes no direction: below zero it pulls on them. For a load along ${wayText(way)} use kind "face_force", with the whole force as its magnitude: ${short(Math.abs(magnitude) * middle.area)} ${force} for this pressure on ${area}.`,
        );
      if (along > 0) magnitude = -magnitude;
    } else {
      if (!isAimed)
        refuse(
          `kind "face_${kind.toLowerCase()}" needs a direction (direction_x, direction_y, direction_z)${kind === "Moment" ? ": the axis it turns about, by the right-hand rule" : ""}.`,
        );
      if (magnitude < 0) {
        magnitude = -magnitude;
        way = way.map((v) => 0 - v) as V3;
      }
    }
    if (kind === "Pin") {
      const flat = solidFaces(body).filter(
        (face) => faces.includes(face.face) && face.kind === "flat",
      );
      if (flat.length)
        refuse(
          `A pin presses on the wall of a hole, and ${facesText(flat.map(({ face }) => face))} ${flat.length > 1 ? "are" : "is"} flat: use kind "face_force" there. The holes are ${
            faceRows(body)
              .filter((row) => row.kind === "hole")
              .map((row) => row.faces.join(","))
              .join("; ") || "none"
          }.`,
        );
      const whole = rowsWith(body, faces).flatMap((row) => row.faces);
      if (whole.length > faces.length) {
        faces = whole;
        notes.push(
          `The wall of this hole is in parts, ${facesText(whole)}: the pin presses on all of it.`,
        );
      }
      const other = onOneLine(body, faces);
      if (other.length)
        notes.push(
          `${facesText(other)} ${other.length > 1 ? "are holes" : "is a hole"} on the same line: for one pin through all of them, give one load with every one of these faces.`,
        );
      notes.push(
        "It presses on the half of the wall that it is pushed against, most in the middle. The pin's own diameter and its play are not in it.",
      );
    } else if (kind === "Force" && isHole(body, faces))
      notes.push(
        'This pulls evenly on the whole wall of the hole. A pin or a bolt presses on one side of it: that is kind "face_pin".',
      );
    const at = isGiven(args.at) ? placeOf(args.at, "at") : null;
    if (at && kind !== "Force")
      refuse(
        "`at` is the place where a face_force acts: no other load has one.",
      );
    const away = at ? timesAway(body, at) : 0;
    if (away > TOO_FAR)
      refuse(
        `\`at\` is in ${length}, the length unit of the model: ${JSON.stringify(at)} lies ${short(away * sizeOfBody(body))} ${length} away from a part of ${sizeText(given, body)}. Give it in ${length}. For a moment on the faces use kind "face_moment".`,
      );
    if (away > FAR)
      notes.push(
        `\`at\` lies ${Math.round(away)} times the size of the part away from it: see that it is in ${length}.`,
      );

    const load: SolidLoadKind =
      kind === "Pressure"
        ? { kind, magnitude }
        : { kind, magnitude, direction: way, ...(at && { at }) };
    const problem = loadProblem(body, { faces, load }, "The load");
    if (problem) refuse(`${problem}.`);

    const { data, loadCase, remade } = caseForLoad(given, args.load_case_id);
    const follow = kindFollower(data.analysis as unknown as Doc, loadCase);
    const loads = listOf(loadCase, "solid_loads");
    const id = nextId(loads);
    loads.push({ id, solid_body_id: body.id, faces, load });
    notes.push(...[remade, follow()].filter(Boolean));

    const size = `${short(Math.abs(magnitude))} ${force}`;
    const on = facesText(faces);
    const applied = {
      Pressure: () => {
        const mpa =
          (Math.abs(magnitude) * getForceScaleFactor(force)) /
          getLengthScaleFactor(length) ** 2 /
          1e6;
        return `${size}/${length}² (${short(mpa)} MPa) square ${magnitude < 0 ? "out of" : "into"} ${on}${
          norm(middle.normal) > 1 - 1e-6
            ? `: ${short(Math.abs(magnitude) * middle.area)} ${force} on ${area}`
            : `, area ${area}`
        }`;
      },
      Force: () =>
        `${size} along ${wayText(way)} on ${on}, acting at ${placeText(body, at ?? middle.at)}`,
      Moment: () => `${size}·${length} about ${wayText(way)} on ${on}`,
      Pin: () => `${size} along ${wayText(way)} from a pin in ${on}`,
    }[kind]();
    return {
      data,
      info: {
        load_id: id,
        load_case: { id: loadCase.id as number, name: loadCase.name as string },
        applied,
        faces: namedFaces(body, faces),
        ...(remade && {
          load_combinations: combinationRows(
            listOf(data.analysis as unknown as Doc, "load_combinations"),
          ),
        }),
        ...(notes.length && { note: notes.join(" ") }),
      },
    };
  });
}

/** The case that is named, else the first that is not there for the own weight, else a new one. */
function caseForLoad(
  data: FERS,
  asked: unknown,
): { data: FERS; loadCase: Doc; remade: string } {
  const analysis = analysisOf(data as unknown as Doc);
  if (isGiven(asked)) {
    const found = loadCaseOf(analysis, asked);
    if (!found.ok) refuse(found.error);
    return { data, loadCase: (found as { lc: Doc }).lc, remade: "" };
  }
  const own = caseForSolidLoad(data);
  if (own) return { data, loadCase: own as unknown as Doc, remade: "" };
  const { lc, note } = openLoadCase(analysis, newSolidCaseName(data));
  return { data, loadCase: lc, remade: note };
}

// ── The size of the elements ─────────────────────────────────────────────────

const MESH_FIELDS = ["solid_body_id", "size", "face_sizes", "unit"];

/** After `set_analysis` wrote its own part. */
export function setSolidMesh(model: Doc, raw: unknown): MutationResult {
  return answered(() => {
    let data = model as unknown as FERS;
    const read = readJson(raw, "solid_mesh");
    const given = readObject(read, "solid_mesh", MESH_FIELDS, {
      mesh_size: "size",
      element_size: "size",
      units: "unit",
      body: "solid_body_id",
    });
    const body = bodyOf(data, given.solid_body_id);
    const factor =
      given.unit == null
        ? 1
        : metresPer(given.unit, "solid_mesh") / metresPerModelLength(data);
    // readObject leaves out what is empty, which here gives the choice back to FERS.
    const back = isDoc(read) && "size" in read && read.size === null;
    const clears =
      isDoc(read) &&
      Array.isArray(read.face_sizes) &&
      read.face_sizes.length === 0;
    const mesh = meshOf(given, factor).mesh ?? {};
    data = changeSolidBody(data, body.id, {
      mesh: {
        ...body.mesh,
        ...(mesh.size != null && { size: mesh.size }),
        ...(back && { size: undefined }),
        ...(clears && { face_sizes: [] }),
      },
    });
    for (const { faces, size } of mesh.face_sizes ?? [])
      data = sizeAtFaces(data, { body: body.id, faces }, size);
    const next = solidBody(data, body.id)!;
    checkMesh(data, next);
    return {
      data,
      info: {
        solid_mesh: {
          solid_body_id: body.id,
          size: next.mesh?.size ?? "as FERS chooses",
          face_sizes: next.mesh?.face_sizes ?? [],
          in: forceAndLength(data).length,
        },
      },
    };
  });
}

// ── The check on stress ──────────────────────────────────────────────────────

const STRESS_FIELDS = [
  "solid_stress",
  "limit_MPa",
  "gamma",
  "faces",
  "solid_body_ids",
  "exclude_singularities",
  "limit_state",
  "id",
  "name",
];

const MEASURES = {
  VonMises: "Von Mises stress",
  PrincipalMax: "Greatest principal stress",
  PrincipalMin: "Least principal stress",
} as const;

function measureOf(raw: unknown): keyof typeof MEASURES {
  const said = String(raw)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");
  if (/^(vonmises|mises|equivalent|true|yield)$/.test(said)) return "VonMises";
  if (/^(principalmax|maxprincipal|tension|sigma1|s1)$/.test(said))
    return "PrincipalMax";
  if (/^(principalmin|minprincipal|compression|sigma3|s3)$/.test(said))
    return "PrincipalMin";
  return refuse(
    `solid_stress is one of ${Object.keys(MEASURES).join(", ")}; got ${JSON.stringify(raw)}.`,
  );
}

const SHORT_FORM =
  '{"solid_stress":"VonMises","limit_MPa":235,"gamma":1,"faces":[7]}';

export type StressCheck =
  | { ok: true; check: Doc; info: Record<string, unknown> }
  | { ok: false; error: string; misses?: Miss[] };

/**
 * The Generic check that `{"solid_stress":"VonMises"}` stands for, or null for a check that is
 * written out.
 */
export function solidStressCheck(
  modelJson: unknown,
  checkJson: unknown,
): StressCheck | null {
  const read = parseJsonArg(checkJson, "check");
  if (!read.ok || !isDoc(read.value)) return null;
  const isShort = "solid_stress" in read.value && !("spec" in read.value);
  const parsed = parseModel(modelJson);
  if (!parsed.ok) return isShort ? parsed : null;
  const data = parsed.model as FERS;
  if (!isShort) {
    if (!data.model?.solid_bodies?.length) return null;
    const on = (read.value.applies_to as Doc | undefined)?.type as unknown;
    if ("spec" in read.value && (on === "AllSolids" || on === "SolidBodies"))
      return null;
    return {
      ok: false,
      error: `check ${typeof on === "string" ? `is on ${on}, of which a model of solid parts has none` : "names no stress"}: for a solid part it is ${SHORT_FORM}, of which only solid_stress is needed. get_check_schema has the long form.`,
    };
  }
  try {
    const given = readObject(read.value, "check", STRESS_FIELDS, {
      limit_mpa: "limit_MPa",
      gamma_M0: "gamma",
      solid_body_id: "solid_body_ids",
      ids: "solid_body_ids",
    });
    if (!hasSolids(data)) bodyOf(data, undefined);
    const measure = measureOf(given.solid_stress);
    const ids =
      given.solid_body_ids == null
        ? null
        : [given.solid_body_ids].flat().map((id) => bodyOf(data, id).id);
    const bodies = getSolidBodies(data).filter(
      ({ id }) => ids?.includes(id) ?? true,
    );
    const faces =
      given.faces == null
        ? null
        : facesOf(
            bodyOf(data, ids?.length === 1 ? ids[0] : undefined),
            given.faces,
          );
    const gamma = numberOf(given.gamma, "gamma") ?? 1;
    if (!(gamma > 0)) refuse(`gamma is above zero; got ${given.gamma}.`);
    const limit = numberOf(given.limit_MPa, "limit_MPa");
    const own = getMaterials(data).filter((m) =>
      bodies.some((body) => body.material === m.id),
    );
    const without = own.find((m) => !(m.yield_stress! > 0));
    if (limit === undefined && without)
      refuse(
        `${without.name} has no yield stress to compare with: give the limit in limit_MPa.`,
      );
    if (limit !== undefined && !(limit > 0))
      refuse("limit_MPa is above zero, also for compression.");
    const isExact = given.exclude_singularities === false;
    const isThick = bodies.some((body) => {
      const box = boxOfBodies([body]);
      const least = box ? Math.min(...sub(box[1] as V3, box[0] as V3)) : 0;
      return least * metresPerModelLength(data) > 0.0401;
    });
    const text = (v: number) => `${short(v)} N/mm²`;
    const limits =
      limit !== undefined
        ? text(limit)
        : [
            ...new Set(
              own.map(
                (m) =>
                  `f_y of ${m.name}, ${text(stressToSI(m.yield_stress!, data) / 1e6)}`,
              ),
            ),
          ].join("; ");
    // As Studio writes it: startFormula("solid") in checkFormula.ts.
    const [strength, factor] =
      limit !== undefined ? ["f_lim", "gamma"] : ["f_y", "gamma_M0"];
    const spec = checkOfFormula({
      demand:
        measure === "PrincipalMin"
          ? "max(-sigma, 0)"
          : measure === "PrincipalMax"
            ? "max(sigma, 0)"
            : "sigma",
      capacity: given.gamma == null ? strength! : `${strength} / ${factor}`,
      variables: [
        {
          name: "sigma",
          source: {
            Quantity: {
              SolidStress: {
                measure,
                ...(faces && { faces }),
                exclude_singularities: !isExact,
              },
            },
          },
        },
        {
          name: strength!,
          source: {
            Quantity:
              limit !== undefined
                ? {
                    DimensionedConstant: {
                      value: short(limit * 1e6),
                      dimension: "Stress",
                    },
                  }
                : { Material: { property: "Fy" } },
          },
        },
        ...(given.gamma == null
          ? []
          : [{ name: factor!, source: { Quantity: { Constant: gamma } } }]),
      ],
    });
    const applies_to = ids
      ? { type: "SolidBodies", ids }
      : { type: "AllSolids" };
    const isSame = (one: Doc) =>
      JSON.stringify([one.applies_to, one.spec]) ===
      JSON.stringify([applies_to, spec]);
    const check = {
      id:
        given.id ??
        listOf(analysisOf(parsed.model), "unity_checks").find(isSame)?.id ??
        [
          "solid",
          measure === "VonMises"
            ? "von_mises"
            : measure === "PrincipalMax"
              ? "tension"
              : "compression",
          ...(ids ?? []),
          ...(faces ? ["face", ...faces] : []),
        ].join("_"),
      name:
        given.name ??
        `${MEASURES[measure]}${faces ? ` on ${facesText(faces)}` : ""}`,
      applies_to,
      spec,
      limit_state: given.limit_state ?? "ULS",
    };
    return {
      ok: true,
      check,
      info: {
        compares: `${MEASURES[measure]}${faces ? ` on ${facesText(faces)}` : ""} with ${limits}${given.gamma == null ? "" : ` / ${gamma}`}`,
        ...(isExact
          ? {}
          : {
              sharp_places:
                "left out: at a sharp inner edge and where a support ends the stress has no limit and only grows with smaller elements. exclude_singularities false takes them in.",
            }),
        ...(given.gamma == null && limit === undefined
          ? {
              gamma:
                "1.0 is assumed, as gamma_M0 for steel. Give the one that your code asks for.",
            }
          : {}),
        ...(isThick && limit === undefined
          ? {
              f_y: "as the material has it, at any thickness. EN 1993-1-1 lowers it for steel over 40 mm thick, S355 to 335 N/mm² up to 80 mm: give that in limit_MPa.",
            }
          : {}),
      },
    };
  } catch (error) {
    if (error instanceof Refused)
      return { ok: false, error: error.message, misses: error.misses };
    throw error;
  }
}

// ── A model to read ──────────────────────────────────────────────────────────

/** Without the triangles of its solid parts, half a million characters for a casting. */
export function withoutSurfaces(modelJson: string): string {
  const data = JSON.parse(modelJson) as FERS;
  const bodies = getSolidBodies(data);
  if (!bodies.length) return modelJson;
  return JSON.stringify({
    left_out: `The points and triangles of ${bodies.map(solidTitle).join(", ")}: with them this is ${modelJson.length} characters. It is to read, not to send back: the tools take the model_ref.`,
    ...data,
    model: {
      ...data.model,
      solid_bodies: bodies.map(
        ({ points: _, triangles: __, triangle_faces: ___, ...body }) => body,
      ),
    },
  });
}

// ── A list of faces ──────────────────────────────────────────────────────────

const KINDS = ["hole", "flat", "round", "curved"] as const;

/** The faces that `asked` names: numbers, a kind such as "holes", or "all". */
export function listFaces(
  modelJson: unknown,
  asked: unknown,
  bodyId?: unknown,
): { ok: true; info: Record<string, unknown> } | { ok: false; error: string } {
  const parsed = parseModel(modelJson);
  if (!parsed.ok) return parsed;
  const data = parsed.model as FERS;
  try {
    const body = bodyOf(data, bodyId);
    const word = typeof asked === "string" ? asked.trim().toLowerCase() : "";
    const kind = KINDS.find((one) => word === one || word === `${one}s`);
    const which = kind
      ? faceRows(body)
          .filter((row) => row.kind === kind)
          .flatMap((row) => row.faces)
      : word === "all" || !isGiven(asked)
        ? ("all" as const)
        : facesOf(body, asked);
    return {
      ok: true,
      info: { solid_bodies: [describeSolid(data, body, which)] },
    };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, error: error.message };
    throw error;
  }
}
