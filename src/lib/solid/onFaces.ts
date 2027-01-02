// What a click on faces of a solid body leads to: how they are held, what loads them, and the
// ways a load on them can go.

import type { V3 } from "~/lib/ifc/types";
import { EN_TO_ACTION } from "~/lib/asce7Combinations";
import { bendingAxis, downAxis } from "~/lib/gravityDirection";
import { deleteLoad, type LoadRef } from "~/lib/loadOps";
import { getLoadCases, withAnalysis } from "~/lib/modelTree";
import { freeName } from "~/lib/resultNames";
import { dot, norm, scale, sub, unit } from "~/lib/step/vector";
import type {
  LoadCase,
  SolidBody,
  SolidHold,
  SolidLoad,
  SolidLoadKind,
  SolidSupport,
} from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  boxOfBodies,
  changeSolidBody,
  putSolidLoad,
  solidBody,
  solidFaces,
  solidLoads,
  type FacesOfBody,
} from "./model";
import { middleOf } from "./spots";

export const areSameFaces = (
  a: readonly number[],
  b: readonly number[],
): boolean => a.length === b.length && a.every((face) => b.includes(face));

/** The faces that a text names, "7, 8"; null where the body does not have them. */
export function readFaces(text: string, body: SolidBody): number[] | null {
  const known = new Set(solidFaces(body).map(({ face }) => face));
  const typed = text.split(/[\s,;]+/).filter(Boolean);
  const faces = [...new Set(typed.map(Number))];
  return faces.length > 0 && faces.every((face) => known.has(face))
    ? faces
    : null;
}

/** What each kind of support starts as. */
export const HOLDS: Record<SolidHold["kind"], SolidHold> = {
  Fixed: { kind: "Fixed" },
  Sliding: { kind: "Sliding" },
  Symmetry: { kind: "Symmetry" },
  Axes: { kind: "Axes", X: true, Y: true, Z: true },
  Springs: { kind: "Springs", normal: 0, tangential: 0 },
};

/** The kinds that these faces can have, or the edge between them; the solver refuses the others. */
export function holdsFor(
  body: SolidBody,
  faces: readonly number[],
  isEdge: boolean,
): SolidHold["kind"][] {
  const areFlat = solidFaces(body)
    .filter(({ face }) => faces.includes(face))
    .every(({ kind }) => kind === "flat");
  return (Object.keys(HOLDS) as SolidHold["kind"][]).filter((kind) =>
    kind === "Symmetry" ? areFlat && !isEdge : kind !== "Sliding" || !isEdge,
  );
}

/** What holds just these faces, or all of them among others. */
export function supportOn(
  body: SolidBody,
  faces: readonly number[],
): SolidSupport | undefined {
  const supports = body.supports ?? [];
  return (
    supports.find((support) => areSameFaces(support.faces, faces)) ??
    supports.find(
      (support) =>
        !support.shared_edge &&
        faces.every((face) => support.faces.includes(face)),
    )
  );
}

const wordsOf = (hold: SolidHold | null): string =>
  JSON.stringify(
    hold?.kind === "Axes"
      ? [!!hold.X, !!hold.Y, !!hold.Z]
      : hold?.kind === "Springs"
        ? [hold.normal, hold.tangential ?? 0]
        : hold?.kind,
  ) ?? "";

/** How these faces are held: null for free, undefined where they are not all held alike. */
export function holdOf(
  body: SolidBody,
  faces: readonly number[],
): SolidHold | null | undefined {
  const together = supportOn(body, faces);
  if (together) return together.hold;
  const each = faces.map((face) => supportOn(body, [face])?.hold ?? null);
  const words = new Set(each.map(wordsOf));
  return words.size === 1 ? each[0] : undefined;
}

/**
 * Holds these faces, or with `sharedEdge` only the edge between them; no hold lets them go. What
 * held them before, with others or without, holds the others from now on.
 */
export function holdFaces(
  data: FERS,
  { body: id, faces }: FacesOfBody,
  hold: SolidHold | null,
  sharedEdge = false,
): FERS {
  const body = solidBody(data, id);
  if (!body) return data;
  const supports = body.supports ?? [];
  const own = supports.find((support) => areSameFaces(support.faces, faces));
  const made: SolidSupport | null = hold && {
    id: own?.id ?? Math.max(0, ...supports.map((support) => support.id)) + 1,
    faces: [...faces],
    hold,
    ...(sharedEdge && { shared_edge: true }),
  };
  const next = supports.flatMap((support) => {
    if (support === own) return made ? [made] : [];
    // The edge between two faces may be held beside the faces themselves.
    return sharedEdge ? [support] : letGo(support, faces);
  });
  return changeSolidBody(data, id, {
    supports: made && !own ? [...next, made] : next,
  });
}

/** A support without these faces, and none where it has no others. */
function letGo(
  support: SolidSupport,
  faces: readonly number[],
): SolidSupport[] {
  if (support.shared_edge) return [support];
  const rest = support.faces.filter((face) => !faces.includes(face));
  if (rest.length === support.faces.length) return [support];
  return rest.length ? [{ ...support, faces: rest }] : [];
}

/** Changes one support, which keeps its number and its place among the others. */
export function changeSupport(
  data: FERS,
  bodyId: number,
  id: number,
  patch: Partial<Omit<SolidSupport, "id">>,
): FERS {
  const body = solidBody(data, bodyId);
  const own = body?.supports?.find((support) => support.id === id);
  if (!body?.supports || !own) return data;
  const { faces, hold, shared_edge } = { ...own, ...patch };
  const isEdge = !!shared_edge && meetInEdge(body, faces);
  const made: SolidSupport = {
    id,
    faces,
    hold: isEdge ? holdOfEdge(hold) : hold,
    ...(isEdge && { shared_edge: true }),
  };
  return changeSolidBody(data, bodyId, {
    supports: body.supports.flatMap((support) => {
      if (support === own) return [made];
      return isEdge ? [support] : letGo(support, faces);
    }),
  });
}

/** An edge is held as its faces were, but it has no surface to slide along. */
export const holdOfEdge = (hold: SolidHold): SolidHold =>
  hold.kind === "Sliding" || hold.kind === "Symmetry" ? HOLDS.Fixed : hold;

/** Whether two faces meet, so that the edge between them can be held by itself. */
export function meetInEdge(body: SolidBody, faces: readonly number[]): boolean {
  if (faces.length !== 2) return false;
  const [one, other] = faces.map(
    (face) =>
      new Set(
        body.triangles.flatMap(([a, b, c], i) =>
          body.triangle_faces[i] === face
            ? [`${a}-${b}`, `${b}-${c}`, `${c}-${a}`]
            : [],
        ),
      ),
  );
  // Two triangles pass the side that they share in opposite ways.
  return [...one!].some((side) =>
    other!.has(side.split("-").reverse().join("-")),
  );
}

export interface PlacedLoad {
  ref: LoadRef;
  loadCase: LoadCase;
  load: SolidLoad;
}

/** Every load that one of these faces has, in all load cases. */
export const loadsOn = (
  data: FERS,
  { body, faces }: FacesOfBody,
): PlacedLoad[] =>
  getLoadCases(data).flatMap((loadCase) =>
    solidLoads(loadCase)
      .filter(
        (load) =>
          load.solid_body_id === body &&
          load.faces.some((face) => faces.includes(face)),
      )
      .map((load) => ({
        ref: { kind: "solid" as const, id: load.id, loadCaseId: loadCase.id },
        loadCase,
        load,
      })),
  );

const NEW_CASE = "Q - Load";

export const newSolidCaseName = (data: FERS): string =>
  freeName(NEW_CASE, new Set(getLoadCases(data).map(({ name }) => name)));

const LISTS = [
  "nodal_loads",
  "nodal_moments",
  "distributed_loads",
  "surface_loads",
  "member_point_loads",
  "member_point_moments",
  "plate_pressures",
  "temperature_loads",
  "solid_loads",
] as const satisfies readonly (keyof LoadCase)[];

/**
 * The load case that a new load on a face goes into, or null for a new one: the one on screen,
 * else the first. Not one that is there for the own weight alone, which counts otherwise.
 */
export function caseForSolidLoad(
  data: FERS,
  onScreen?: number,
): LoadCase | null {
  const options = data.analysis?.options;
  const isWeightAlone = (loadCase: LoadCase) =>
    !!options?.enable_self_weight &&
    options.self_weight_load_case_id === loadCase.id &&
    LISTS.every((list) => !loadCase[list]?.length);
  const open = getLoadCases(data).filter((lc) => !isWeightAlone(lc));
  return open.find(({ id }) => id === onScreen) ?? open[0] ?? null;
}

export function withSolidCase(data: FERS): { data: FERS; id: number } {
  const cases = getLoadCases(data);
  const id = Math.max(0, ...cases.map((lc) => lc.id)) + 1;
  const made: LoadCase = {
    id,
    name: newSolidCaseName(data),
    action: EN_TO_ACTION.Q,
    solid_loads: [],
  };
  return { data: withAnalysis(data, { load_cases: [...cases, made] }), id };
}

/** A new load of size 0, for its owner to type; `caseId` null makes a load case for it. */
export function loadFaces(
  data: FERS,
  { body: id, faces }: FacesOfBody,
  kind: SolidLoadKind["kind"],
  caseId: number | null,
): { data: FERS; ref: LoadRef } | null {
  const body = solidBody(data, id);
  if (!body) return null;
  const into = caseId == null ? withSolidCase(data) : { data, id: caseId };
  const direction = wayOfNewLoad(data, body, faces, kind);
  const load: SolidLoadKind =
    kind === "Pressure"
      ? { kind, magnitude: 0 }
      : { kind, magnitude: 0, direction };
  const next = putSolidLoad(into.data, into.id, {
    solid_body_id: id,
    faces: [...faces],
    load,
  });
  const made = getLoadCases(next).find((lc) => lc.id === into.id);
  const last = solidLoads(made).at(-1);
  return last
    ? {
        data: next,
        ref: { kind: "solid", id: last.id, loadCaseId: into.id },
      }
    : null;
}

/** To another load case, where it gets a number of its own; null makes one for it. */
export function moveSolidLoad(
  data: FERS,
  ref: LoadRef,
  caseId: number | null,
): { data: FERS; ref: LoadRef } {
  const from = getLoadCases(data).find(({ id }) => id === ref.loadCaseId);
  const load = solidLoads(from).find(({ id }) => id === ref.id);
  if (!load || caseId === ref.loadCaseId) return { data, ref };
  const into = caseId == null ? withSolidCase(data) : { data, id: caseId };
  const next = putSolidLoad(deleteLoad(into.data, ref), into.id, load);
  const made = getLoadCases(next).find((lc) => lc.id === into.id);
  return {
    data: next,
    ref: {
      kind: "solid",
      id: solidLoads(made).at(-1)!.id,
      loadCaseId: into.id,
    },
  };
}

const AXES: readonly { name: string; way: V3 }[] = [
  { name: "+X", way: [1, 0, 0] },
  { name: "−X", way: [-1, 0, 0] },
  { name: "+Y", way: [0, 1, 0] },
  { name: "−Y", way: [0, -1, 0] },
  { name: "+Z", way: [0, 0, 1] },
  { name: "−Z", way: [0, 0, -1] },
];

export const isAlong = (a: V3, b: V3): boolean =>
  dot(unit(a), unit(b)) > 1 - 1e-6;

export interface WayToGo {
  way: V3;
  /** "+X", for a way along a global axis. */
  axis?: string;
  /** Seen with gravity, and from the face. */
  is?: ("down" | "up" | "into" | "out")[];
}

/**
 * The ways to choose from for a load on these faces: along the global axes, and into and out of a
 * flat face that stands askew. A pin gets those that its hole can take.
 */
export function waysFor(
  data: FERS,
  body: SolidBody,
  faces: readonly number[],
  kind: SolidLoadKind["kind"],
): WayToGo[] {
  const down = downAxis(data.analysis?.options?.gravity_direction);
  const normal = middleOf(body, faces)?.normal;
  const out = normal && norm(normal) > 1 - 1e-6 ? unit(normal) : null;
  const into = out && scale(out, -1);
  const isTold = (way: V3) => {
    const is: WayToGo["is"] = [];
    if (kind !== "Moment") {
      if (isAlong(way, down)) is.push("down");
      if (isAlong(way, scale(down, -1))) is.push("up");
    }
    if (out && isAlong(way, out)) is.push("out");
    if (into && isAlong(way, into)) is.push("into");
    return is;
  };
  const ways: WayToGo[] = AXES.map(({ name, way }) => ({
    way,
    axis: name,
    is: isTold(way),
  }));
  if (into && out && !ways.some(({ way }) => isAlong(way, into)))
    ways.push({ way: into, is: ["into"] }, { way: out, is: ["out"] });
  const hole = kind === "Pin" ? holeOf(body, faces)?.axis : undefined;
  const open = hole
    ? ways.filter(({ way }) => Math.abs(dot(way, hole)) < 1e-6)
    : ways;
  const rank = ({ is }: WayToGo) =>
    is?.includes("down") ? 0 : is?.includes("up") ? 1 : 2;
  return open.sort((a, b) => rank(a) - rank(b));
}

const holeOf = (body: SolidBody, faces: readonly number[]) =>
  solidFaces(body).find(
    (face) => face.kind === "round" && faces.includes(face.face),
  );

/** Whether a pin fits: every face is a part of the wall of one hole. */
export const isHole = (body: SolidBody, faces: readonly number[]): boolean => {
  const known = solidFaces(body).filter(({ face }) => faces.includes(face));
  return known.length > 0 && known.every((face) => face.hole);
};

/** The loads that can stand on these faces. */
export const loadKindsFor = (
  body: SolidBody,
  faces: readonly number[],
): SolidLoadKind["kind"][] => [
  ...(isHole(body, faces) ? (["Pin"] as const) : []),
  "Force",
  "Pressure",
  "Moment",
];

/** The load as another kind; a force stays as large where a pin gives it, or gave it. */
export function loadOfKind(
  data: FERS,
  body: SolidBody,
  load: SolidLoad,
  kind: SolidLoadKind["kind"],
): SolidLoad {
  const was = load.load;
  if (was.kind === kind) return load;
  const isForce = [was.kind, kind].every((k) => k === "Force" || k === "Pin");
  const magnitude = isForce ? was.magnitude : 0;
  if (kind === "Pressure") return { ...load, load: { kind, magnitude } };
  const direction =
    was.kind === "Pin" && kind === "Force"
      ? was.direction
      : wayOfNewLoad(data, body, load.faces, kind);
  return { ...load, load: { kind, magnitude, direction } };
}

/** Over the cosine of 45°: nearer to this axis than to the other one. */
const NEARER = 0.7072;

/**
 * A pin pulls away from what holds the body, a moment turns about the hole it is on, and any
 * other load goes down.
 */
function wayOfNewLoad(
  data: FERS,
  body: SolidBody,
  faces: readonly number[],
  kind: SolidLoadKind["kind"],
): number[] {
  const gravity = data.analysis?.options?.gravity_direction;
  const hole = holeOf(body, faces);
  if (kind === "Moment")
    return hole?.axis ? [...hole.axis] : bendingAxis(gravity);
  if (kind === "Pin" && hole?.axis) {
    const ways = waysFor(data, body, faces, kind).map(({ way }) => way);
    const held = (body.supports ?? []).flatMap((support) => support.faces);
    const from = held.length ? middleOf(body, held) : null;
    const pull = from ? sub(hole.centre, from.at) : ([0, 0, 0] as V3);
    const across = sub(pull, scale(hole.axis, dot(pull, hole.axis)));
    if (norm(across) > 1e-3 * hole.radius!) {
      const away = unit(across);
      return [...(ways.find((way) => dot(way, away) > NEARER) ?? away)];
    }
    if (ways[0]) return [...ways[0]];
  }
  return downAxis(gravity);
}

/** Where a force acts when it is first given a place: in the middle, without the noise of rounding. */
export function placeOnFaces(
  body: SolidBody,
  faces: readonly number[],
): number[] | null {
  const middle = middleOf(body, faces);
  const box = boxOfBodies([body]);
  if (!middle || !box) return null;
  const size = Math.hypot(...box[1].map((v, k) => v - box[0][k]!));
  const digits = 5 - Math.floor(Math.log10(size));
  return middle.at.map((v) => Number(v.toFixed(Math.max(0, digits))) + 0);
}
