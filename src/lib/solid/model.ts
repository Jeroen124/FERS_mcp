// Solid bodies in a model document: reading them, and every edit on them. The ids of supports
// start again in each body, those of loads in each load case.

import type {
  LoadCase,
  SolidBody,
  SolidHold,
  SolidLoad,
  SolidSupport,
} from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  getLoadCases,
  getMaterials,
  getMembers,
  getNodalSupports,
  getNodes,
  getPlateElements,
  getPlateSurfaces,
  getSolidBodies,
  getUnityChecks,
  withAnalysis,
  withModel,
} from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import type { SolidFits } from "~/lib/solverErrors";
import { getDensityScaleFactor } from "~/utils/unit-conversion-functions";
import { facesOf, volumeOf, type SolidFace } from "./faces";
import type { ClosedSurface } from "./outline";

export type NewSolidBody = Omit<SolidBody, "id">;

type Surface = Pick<SolidBody, "points" | "triangles" | "triangle_faces">;

/** The surface of an outline or a STEP file in the words of the model. */
export const surfaceOf = ({
  points,
  triangles,
  triangleFaces,
}: ClosedSurface): Surface => ({
  points,
  triangles,
  triangle_faces: triangleFaces,
});

/** Faces of one body: what a click in the 3D view picks, and a support or a load names. */
export interface FacesOfBody {
  body: number;
  faces: number[];
}

/** `whole`: the body itself was picked, which has all its faces. */
export interface PickedFaces extends FacesOfBody {
  whole?: true;
}

export const hasSolids = (data: Partial<FERS>): boolean =>
  !!data.model?.solid_bodies?.length;

export const solidBody = (data: FERS, id: number): SolidBody | undefined =>
  getSolidBodies(data).find((body) => body.id === id);

export const solidLoads = (loadCase: LoadCase | null | undefined) =>
  loadCase?.solid_loads ?? [];

// Every edit of a body is a new object, so what is worked out of one stays right.
const known = new WeakMap<
  SolidBody["triangles"],
  { points: SolidBody["points"]; faces: SolidFace[]; volume: number }
>();

function shapeOf(body: Surface) {
  let shape = known.get(body.triangles);
  if (shape?.points !== body.points) {
    shape = {
      points: body.points,
      faces: facesOf(body),
      volume: volumeOf(body),
    };
    known.set(body.triangles, shape);
  }
  return shape;
}

/** What the faces of a body are, by their numbers. */
export const solidFaces = (body: Surface): SolidFace[] => shapeOf(body).faces;

export const wholeSolid = (body: SolidBody): PickedFaces => ({
  body: body.id,
  faces: solidFaces(body).map(({ face }) => face),
  whole: true,
});

/** In the model's length unit, cubed. */
export const solidVolume = (body: Surface): number => shapeOf(body).volume;

/** In kg; null where the body has no material. */
export function solidMass(data: FERS, body: SolidBody): number | null {
  const material = getMaterials(data).find(({ id }) => id === body.material);
  if (!material) return null;
  const density =
    material.density *
    getDensityScaleFactor(data.settings?.unit_settings?.densityUnit);
  return solidVolume(body) * metresPerModelLength(data) ** 3 * density;
}

/** The size of the elements that the solver takes by itself: `plain_size` in its divide.rs. */
export function defaultSize(body: Surface): number {
  const volume = solidVolume(body);
  const area = solidFaces(body).reduce((sum, face) => sum + face.area, 0);
  return Number(
    Math.min(0.3 * Math.cbrt(volume), (4 * volume) / area).toPrecision(2),
  );
}

/** The outside of a body that the solver divides by itself has no more places than this. */
const MOST_PLACES = 40_000;

/** About how many places on its outside a solve gives results at. */
export function placesOnOutside(body: SolidBody): number {
  const faces = solidFaces(body);
  const own = faces.map(({ face }) => sizeAtFace(body, face));
  const plain = body.mesh?.size ?? defaultSize(body);
  // Triangles with sides of h would give 4.6 per h². With the smaller ones at bends and sharp
  // edges it was 21 in the middle of 316 CAD parts, and below 60 in nine of ten.
  const places = faces.reduce(
    (sum, face, i) => sum + (21 * face.area) / (own[i] ?? plain) ** 2,
    0,
  );
  const isPlain = body.mesh?.size == null && own.every((one) => one == null);
  return isPlain ? Math.min(places, MOST_PLACES) : places;
}

type Box = [low: number[], high: number[]];

const around = (boxes: Iterable<Box>): Box => {
  const low = [Infinity, Infinity, Infinity];
  const high = [-Infinity, -Infinity, -Infinity];
  for (const [from, to] of boxes)
    for (let k = 0; k < 3; k++) {
      low[k] = Math.min(low[k]!, from[k]!);
      high[k] = Math.max(high[k]!, to[k]!);
    }
  return [low, high];
};

// Asked for with every face of a body, and a casting has thousands.
const boxes = new WeakMap<SolidBody["points"], Box>();

/** The lowest and the highest corner of the box around the bodies. */
export function boxOfBodies(
  bodies: readonly Pick<SolidBody, "points">[],
): Box | null {
  const box = around(
    bodies.map(({ points }) => {
      let own = boxes.get(points);
      if (!own) {
        own = around((points as number[][]).map((at): Box => [at, at]));
        boxes.set(points, own);
      }
      return own;
    }),
  );
  return box.flat().every(Number.isFinite) ? box : null;
}

/** The diagonal of that box. */
export function sizeOfBody(body: Pick<SolidBody, "points">): number {
  const box = boxOfBodies([body]);
  return box ? Math.hypot(...box[1].map((v, k) => v - box[0][k]!)) : 0;
}

export interface Place {
  X: number;
  Y: number;
  Z: number;
}

/** The corners of the box around each body: what the view is framed on, as on nodes. */
export const cornersOfBodies = (
  bodies: readonly Pick<SolidBody, "points">[],
): Place[] =>
  bodies.flatMap((body) => {
    const box = boxOfBodies([body]);
    return box
      ? Array.from({ length: 8 }, (_, i) => ({
          X: box[i & 1]![0]!,
          Y: box[(i >> 1) & 1]![1]!,
          Z: box[(i >> 2) & 1]![2]!,
        }))
      : [];
  });

/**
 * How many times larger than life the 3D view draws what lies between these places: its camera,
 * lines and texts are made for frames of metres, and a lug is a hand wide.
 */
export function magnified(
  places: readonly Place[],
  metresPerUnit: number,
): number {
  const diagonal =
    metresPerUnit *
    sizeOfBody({ points: places.map(({ X, Y, Z }) => [X, Y, Z]) });
  return diagonal > 0
    ? 10 ** Math.max(0, Math.ceil(Math.log10(3 / diagonal)))
    : 1;
}

/** What the 3D view frames of a model. */
export const placesOf = (data: FERS): Place[] => [
  ...getNodes(data),
  ...cornersOfBodies(getSolidBodies(data)),
];

/** How many times larger than life the 3D view draws this model: only one with a solid is. */
export const magnificationOf = (data: FERS): number =>
  hasSolids(data) ? magnified(placesOf(data), metresPerModelLength(data)) : 1;

/** What the solver refuses beside a solid body, of what this model has. */
export function besideSolids(data: FERS): ("members" | "plates")[] {
  const found: ("members" | "plates")[] = [];
  if (getMembers(data).length) found.push("members");
  if (getPlateSurfaces(data).length || getPlateElements(data).length)
    found.push("plates");
  return found;
}

/** A model of solids and nothing else: it has no nodes, members or sections to show. */
export const isOfSolids = (data: FERS): boolean =>
  hasSolids(data) &&
  getNodes(data).length === 0 &&
  besideSolids(data).length === 0;

/** Whether every solid has a support; that it cannot slide or turn is for the solver to say. */
export const areHeld = (data: FERS): boolean =>
  getSolidBodies(data).every((body) => !!body.supports?.length);

/** Whether something other than its own weight loads a solid. */
export const areLoaded = (data: FERS): boolean =>
  getLoadCases(data).some(
    (lc) => solidLoads(lc).length > 0 || !!lc.temperature_loads?.length,
  );

/** A model that holds nothing a solid would have to replace. */
export const isBare = (data: FERS): boolean =>
  getNodes(data).length === 0 &&
  getNodalSupports(data).length === 0 &&
  besideSolids(data).length === 0 &&
  !hasSolids(data);

const nextId = (rows: readonly { id: number }[]): number =>
  rows.reduce((most, { id }) => Math.max(most, id), 0) + 1;

export function addSolidBody(
  data: FERS,
  body: NewSolidBody,
): { data: FERS; id: number } {
  const bodies = getSolidBodies(data);
  const id = nextId(bodies);
  return {
    data: withModel(data, { solid_bodies: [...bodies, { ...body, id }] }),
    id,
  };
}

export const changeSolidBody = (
  data: FERS,
  id: number,
  patch: Partial<NewSolidBody>,
): FERS =>
  withModel(data, {
    solid_bodies: getSolidBodies(data).map((body) =>
      body.id === id ? { ...body, ...patch } : body,
    ),
  });

/** With larger elements, as the solver named them when it had too many. */
export const withSizesThatFit = (
  data: FERS,
  { body, size, faceSizes }: SolidFits,
): FERS =>
  changeSolidBody(data, body, {
    mesh: {
      face_sizes: faceSizes.length
        ? faceSizes
        : (solidBody(data, body)?.mesh?.face_sizes ?? []),
      size,
    },
  });

/** Without the body, its loads and what names it by its id. */
export function removeSolidBody(data: FERS, id: number): FERS {
  const without = withModel(data, {
    solid_bodies: getSolidBodies(data).filter((body) => body.id !== id),
  });
  const heats = (target: { kind?: unknown; solid_body_id?: unknown }) =>
    target.kind === "SolidBody" && target.solid_body_id === id;
  return withAnalysis(without, {
    load_cases: getLoadCases(data).map((lc) => {
      if (!lc.solid_loads?.length && !lc.temperature_loads?.length) return lc;
      return {
        ...lc,
        ...(lc.solid_loads && {
          solid_loads: lc.solid_loads.filter((l) => l.solid_body_id !== id),
        }),
        ...(lc.temperature_loads && {
          temperature_loads: lc.temperature_loads.filter(
            (l) => !heats(l.target),
          ),
        }),
      };
    }),
    unity_checks: getUnityChecks(data).flatMap((check) => {
      const on = check.applies_to;
      if (on?.type !== "SolidBodies") return [check];
      const ids = on.ids.filter((one: number) => one !== id);
      return ids.length ? [{ ...check, applies_to: { ...on, ids } }] : [];
    }),
  });
}

const changeSupports = (
  data: FERS,
  bodyId: number,
  change: (supports: SolidSupport[]) => SolidSupport[],
): FERS => {
  const body = solidBody(data, bodyId);
  return body
    ? changeSolidBody(data, bodyId, { supports: change(body.supports ?? []) })
    : data;
};

/** `id` of the support to replace; without one it is a new support. */
export const putSolidSupport = (
  data: FERS,
  bodyId: number,
  support: { faces: number[]; hold: SolidHold; shared_edge?: boolean },
  id?: number,
): FERS =>
  changeSupports(data, bodyId, (supports) =>
    id == null
      ? [...supports, { ...support, id: nextId(supports) }]
      : supports.map((s) => (s.id === id ? { ...support, id } : s)),
  );

export const removeSolidSupport = (
  data: FERS,
  bodyId: number,
  id: number,
): FERS =>
  changeSupports(data, bodyId, (supports) =>
    supports.filter((s) => s.id !== id),
  );

const changeLoads = (
  data: FERS,
  loadCaseId: number,
  change: (loads: SolidLoad[]) => SolidLoad[],
): FERS =>
  withAnalysis(data, {
    load_cases: getLoadCases(data).map((lc) =>
      lc.id === loadCaseId
        ? { ...lc, solid_loads: change(solidLoads(lc)) }
        : lc,
    ),
  });

/** `id` of the load to replace; without one it is a new load. */
export const putSolidLoad = (
  data: FERS,
  loadCaseId: number,
  load: Omit<SolidLoad, "id">,
  id?: number,
): FERS =>
  changeLoads(data, loadCaseId, (loads) =>
    id == null
      ? [...loads, { ...load, id: nextId(loads) }]
      : loads.map((l) => (l.id === id ? { ...load, id } : l)),
  );

export const removeSolidLoad = (
  data: FERS,
  loadCaseId: number,
  id: number,
): FERS =>
  changeLoads(data, loadCaseId, (loads) => loads.filter((l) => l.id !== id));

/** The size of the elements at a face, where it has one of its own. */
export const sizeAtFace = (body: SolidBody, face: number): number | undefined =>
  body.mesh?.face_sizes?.find(({ faces }) => faces.includes(face))?.size;

/** Smaller elements at `faces`; without a size they get that of the body again. */
export function sizeAtFaces(
  data: FERS,
  { body: bodyId, faces }: FacesOfBody,
  size: number | null,
): FERS {
  const body = solidBody(data, bodyId);
  if (!body) return data;
  const rest = (body.mesh?.face_sizes ?? [])
    .map((at) => ({
      ...at,
      faces: at.faces.filter((face) => !faces.includes(face)),
    }))
    .filter((at) => at.faces.length > 0);
  const alike = rest.find((at) => at.size === size);
  const face_sizes =
    size == null
      ? rest
      : alike
        ? rest.map((at) =>
            at === alike ? { ...at, faces: [...at.faces, ...faces] } : at,
          )
        : [...rest, { faces, size }];
  return changeSolidBody(data, bodyId, { mesh: { ...body.mesh, face_sizes } });
}

export const onFace = <T extends { faces: number[] }>(
  rows: readonly T[] | null | undefined,
  face: number,
): T[] => (rows ?? []).filter(({ faces }) => faces.includes(face));
