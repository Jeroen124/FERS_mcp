// What the engine refuses of a solid body and beside one, said before a solve in its own words.

import { idRanges } from "~/lib/idRanges";
import type { V3 } from "~/lib/ifc/types";
import {
  getLoadCases,
  getMaterials,
  getNodes,
  getSolidBodies,
  getUnityChecks,
} from "~/lib/modelTree";
import type { SolidFace } from "~/lib/solid/faces";
import { meetInEdge } from "~/lib/solid/onFaces";
import {
  besideSolids,
  boxOfBodies,
  hasSolids,
  solidFaces,
} from "~/lib/solid/model";
import { add, cross, dot, norm, scale, sub, unit } from "~/lib/step/vector";
import type { SolidBody, SolidLoad, SolidSupport } from "~/types";
import type FERS from "~/types/extendedFERS";

export interface SolidProblem {
  path: string;
  message: string;
}

const MOST_POISSON = 0.49;
const ROUNDING = 1e-6;
/** The smallest element over the length of the body. */
const SMALLEST = 1e-6;
/** The share of a pin's force that may go along the wall of its hole. */
export const ALONG_THE_WALL = 0.1;

export const solidTitle = (body: Pick<SolidBody, "id" | "name">): string =>
  `solid body ${body.id}${body.name ? ` (${body.name})` : ""}`;

/** To four figures or more, as the engine writes a number. */
export function figures(v: number): string {
  if (v === 0) return "0";
  const size = Math.abs(v);
  if (size < 1e-3 || size >= 1e6) return v.toExponential(3).replace("e+", "e");
  const decimals = Math.max(4, 3 - Math.floor(Math.log10(size)));
  return String(Number(v.toFixed(decimals)));
}

// ── What holds a body ────────────────────────────────────────────────────────

const AXES: readonly V3[] = [
  [1, 0, 0],
  [0, 1, 0],
  [0, 0, 1],
];
const NAMES = ["X", "Y", "Z"] as const;

/** A small motion of the whole body: a shift, and a turn about its middle in units of its size. */
type Motion = number[];

const motionAlong = (at: V3, d: V3): Motion => [...d, ...cross(at, d)];
const shiftOf = (m: Motion) => [m[0], m[1], m[2]] as V3;
const turnOf = (m: Motion) => [m[3], m[4], m[5]] as V3;

/** Below this share of a whole hold a motion is free. */
const FREE = 3e-9;

/** The eigenvectors of a symmetric matrix with their values, the least first (Jacobi). */
function mainWays(given: number[][]): { value: number; way: number[] }[] {
  const n = given.length;
  const m = given.map((row) => [...row]);
  const ways = m.map((_, i) => m.map((__, j) => (i === j ? 1 : 0)));
  const isDone = () =>
    m.every((row, i) => row.every((v, j) => i === j || Math.abs(v) < 1e-15));
  for (let round = 0; round < 60 && !isDone(); round++)
    for (let p = 0; p < n; p++)
      for (let q = p + 1; q < n; q++) {
        const angle = 0.5 * Math.atan2(2 * m[p]![q]!, m[q]![q]! - m[p]![p]!);
        const [c, s] = [Math.cos(angle), Math.sin(angle)];
        for (const row of [...m, ...ways]) {
          const [a, b] = [row[p]!, row[q]!];
          row[p] = c * a - s * b;
          row[q] = s * a + c * b;
        }
        for (let k = 0; k < n; k++) {
          const [a, b] = [m[p]![k]!, m[q]![k]!];
          m[p]![k] = c * a - s * b;
          m[q]![k] = s * a + c * b;
        }
      }
  return m
    .map((row, i) => ({ value: row[i]!, way: ways.map((w) => w[i]!) }))
    .sort((a, b) => a.value - b.value);
}

interface Spot {
  at: V3;
  /** Its part of the area of the face. */
  part: number;
  normal: V3;
}

function spotsOf(
  body: SolidBody,
  face: SolidFace,
  triangles: readonly SolidBody["triangles"][number][],
): Spot[] {
  const point = (i: number) => body.points[i] as unknown as V3;
  return triangles.flatMap((triangle) => {
    const corners = triangle.map(point) as [V3, V3, V3];
    const across = cross(
      sub(corners[1], corners[0]),
      sub(corners[2], corners[0]),
    );
    const part = norm(across) / 6 / face.area;
    // The triangles of a round wall lie flat on it: by their own normals it would hold a body
    // that turns or slides along it.
    if (face.kind === "round")
      return corners.map((at) => {
        const out = sub(at, face.centre);
        return {
          at,
          part,
          normal: unit(sub(out, scale(face.axis!, dot(out, face.axis!)))),
        };
      });
    return corners.map((at, k) => ({
      at: scale(add(at, corners[(k + 1) % 3]!), 0.5),
      part,
      normal: face.normal ?? unit(across),
    }));
  });
}

const squareTo = (n: V3): V3[] => {
  const one = unit(
    cross(
      n,
      AXES.reduce((a, b) =>
        Math.abs(dot(b, n)) < Math.abs(dot(a, n)) ? b : a,
      ),
    ),
  );
  return [one, cross(n, one)];
};

/** The directions that a support holds at a place with this normal. */
function heldBy({ hold }: SolidSupport, normal: V3): V3[] {
  switch (hold.kind) {
    case "Fixed":
      return [...AXES];
    case "Axes":
      return AXES.filter((_, k) => hold[NAMES[k]!]);
    case "Springs":
      return [
        ...(hold.normal > 0 ? [normal] : []),
        ...((hold.tangential ?? 0) > 0 ? squareTo(normal) : []),
      ];
    default:
      return [normal];
  }
}

const bySurface = ({ hold }: SolidSupport): boolean =>
  hold.kind !== "Fixed" && hold.kind !== "Axes";

/**
 * The motions that the supports leave free, or null where that hangs on a face that is neither
 * flat nor round: the engine reads the shape of such a wall.
 */
function freeMotions(
  body: SolidBody,
): { free: Motion[]; middle: V3; size: number } | null {
  const [low, high] = boxOfBodies([body]) as [V3, V3];
  const middle = scale(add(low, high), 0.5);
  const size = norm(sub(high, low)) / 2;
  const faces = new Map(solidFaces(body).map((face) => [face.face, face]));
  const trianglesOn = new Map<number, SolidBody["triangles"]>();
  body.triangles.forEach((triangle, i) => {
    const face = body.triangle_faces[i]!;
    const own = trianglesOn.get(face);
    if (own) own.push(triangle);
    else trianglesOn.set(face, [triangle]);
  });
  const grip = NAMES.concat(NAMES).map(() => Array<number>(6).fill(0));
  const hold = (at: V3, d: V3, part: number) => {
    const m = motionAlong(scale(sub(at, middle), 1 / size), d);
    m.forEach((a, i) => m.forEach((b, j) => (grip[i]![j]! += part * a * b)));
  };
  for (const support of body.supports ?? []) {
    const on = support.faces.flatMap((face) => faces.get(face) ?? []);
    if (support.shared_edge) {
      const seen = new Map<number, Set<number>>();
      body.triangles.forEach((triangle, i) => {
        const face = body.triangle_faces[i]!;
        if (!support.faces.includes(face)) return;
        for (const p of triangle)
          seen.set(p, (seen.get(p) ?? new Set()).add(face));
      });
      const edge = [...seen].filter(([, of]) => of.size > 1);
      for (const [p] of edge)
        for (const d of heldBy(support, [0, 0, 0]))
          hold(body.points[p] as unknown as V3, d, 1 / edge.length);
      continue;
    }
    if (bySurface(support) && on.some(({ kind }) => kind === "bent"))
      return null;
    for (const face of on)
      for (const { at, part, normal } of spotsOf(
        body,
        face,
        trianglesOn.get(face.face) ?? [],
      ))
        for (const d of heldBy(support, normal)) hold(at, d, part);
  }
  return {
    free: mainWays(grip)
      .filter(({ value }) => value < FREE)
      .map(({ way }) => way),
    middle,
    size,
  };
}

/** Undefined where only the engine can tell. */
export function isHeld(body: SolidBody): boolean | undefined {
  const found = freeMotions(body);
  return found ? found.free.length === 0 : undefined;
}

const directionText = (d: V3): string => {
  const u = unit(d);
  const most = u.reduce((a, b) => (Math.abs(b) > Math.abs(a) ? b : a));
  return u
    .map((v) => (Math.round(100 * v * Math.sign(most)) / 100 + 0).toFixed(2))
    .join(", ");
};

/**
 * How a body can still move as a whole; null when its supports hold it, or when only the engine
 * can tell.
 */
export function stillMoves(body: SolidBody): string | null {
  const found = freeMotions(body);
  if (!found?.free.length) return null;
  const { free, middle, size } = found;
  const slides = NAMES.filter(
    (_, axis) => Math.hypot(...free.map((m) => m[axis]!)) > 0.999,
  );
  const say: string[] = [];
  if (slides.length === 3) say.push("slide in every direction");
  else if (slides.length) say.push(`slide along ${slides.join(" and ")}`);
  // Of the others what is square to those slides, or a turn is told with a slide in it.
  const others = free
    .map((m) => m.map((v, i) => (slides.includes(NAMES[i]!) ? 0 : v)))
    .filter((m) => Math.hypot(...m) > 0.01);
  const least = others.reduce<Motion | null>(
    (a, b) => (a && norm(turnOf(a)) <= norm(turnOf(b)) ? a : b),
    null,
  );
  if (least) {
    const [shift, turn] = [shiftOf(least), turnOf(least)];
    if (norm(turn) < 0.01) say.push(`slide along (${directionText(shift)})`);
    else {
      const through = add(
        middle,
        scale(cross(turn, shift), size / dot(turn, turn)),
      )
        .map((v) => figures(Math.abs(v) < 1e-3 * size ? 0 : v))
        .join(", ");
      say.push(
        free.length - slides.length === 3
          ? slides.length
            ? "turn every way"
            : `turn every way about (${through})`
          : `turn about the line along (${directionText(turn)}) through (${through})`,
      );
    }
  }
  return `it can still ${say.join(" and ")}`;
}

// ── What a support, a load and a size need ───────────────────────────────────

const listed = (faces: number[]) =>
  faces.slice(0, 20).join(", ") + (faces.length > 20 ? ", ..." : "");

/** Why `faces` cannot be those that `what` means. */
export function notItsFaces(
  body: SolidBody,
  faces: readonly number[],
  what: string,
): string | null {
  if (!faces.length) return `${what} names no faces`;
  const known = new Set(solidFaces(body).map(({ face }) => face));
  const missing = faces.filter((face) => !known.has(face));
  return missing.length
    ? `${what} names a face that ${solidTitle(body)} does not have, ${listed(missing)}: it has ${known.size > 20 ? idRanges([...known]) : listed([...known])}`
    : null;
}

export function supportProblem(
  body: SolidBody,
  support: SolidSupport,
): string | null {
  const what = `support ${support.id} of ${solidTitle(body)}`;
  const { hold, faces } = support;
  const astray = notItsFaces(body, faces, what);
  if (astray) return astray;
  if (support.shared_edge) {
    if (hold.kind !== "Axes" && hold.kind !== "Fixed")
      return `${what} holds an edge (shared_edge), and an edge has no direction square to it: use Axes or Fixed`;
    if (faces.length === 2 && !meetInEdge(body, faces))
      return `${what} holds the edge that its faces share (shared_edge), and they share none`;
  }
  if (hold.kind === "Axes" && !hold.X && !hold.Y && !hold.Z)
    return `${what} holds along no axis: set X, Y or Z to true`;
  if (hold.kind === "Springs") {
    const [normal, tangential] = [hold.normal, hold.tangential ?? 0];
    if (!(normal >= 0 && tangential >= 0 && normal + tangential > 0))
      return `${what} has springs with normal = ${normal} and tangential = ${tangential}: neither is below zero, and one of them is above it`;
  }
  if (hold.kind === "Symmetry") {
    const bent = solidFaces(body).find(
      ({ face, kind }) => faces.includes(face) && kind !== "flat",
    );
    if (bent)
      return `${what} is a Symmetry on face ${bent.face}, which is not flat: a plane of symmetry is`;
  }
  return null;
}

const loadName = (load: SolidLoad, caseId: number) =>
  `solid load ${load.id} (case ${caseId})`;

export function loadProblem(
  body: SolidBody,
  { faces, load }: Pick<SolidLoad, "faces" | "load">,
  name: string,
): string | null {
  const astray = notItsFaces(body, faces, name);
  if (astray || load.kind === "Pressure") return astray;
  const direction = load.direction as unknown as V3;
  if (!(norm(direction) > 0)) return `${name} has the direction (0, 0, 0)`;
  if (load.kind !== "Pin" || load.magnitude === 0) return null;
  const walls = solidFaces(body).filter(({ face }) => faces.includes(face));
  const [first] = walls;
  if (!walls.every(({ kind }) => kind === "round")) return null;
  const alike = walls.every(
    ({ axis }) => Math.abs(dot(axis!, first!.axis!)) > 0.999,
  );
  const lost = Math.abs(dot(unit(direction), first!.axis!));
  return alike && lost > ALONG_THE_WALL
    ? `${name} cannot be a Pin: a pin presses square to the wall of its hole, and ${Math.round(100 * lost)} % of its force goes along that wall. Turn its direction square to the hole, and give a Force for what goes along it`
    : null;
}

export function sizeProblem(
  body: SolidBody,
  size: number,
  what: string,
): string | null {
  const [low, high] = boxOfBodies([body]) as [V3, V3];
  const long = norm(sub(high, low));
  if (!(size > 0 && Number.isFinite(size)))
    return `${solidTitle(body)} has a ${what} of ${size}: a size is above zero`;
  return size < SMALLEST * long
    ? `${solidTitle(body)} has a ${what} of ${figures(size)}, and is ${figures(long)} long: no element is smaller than a millionth of that`
    : null;
}

export function materialProblem(
  m: { id: number; e_mod: number; g_mod: number; orthotropic_plate?: unknown },
  body: SolidBody,
): string | null {
  const of = `material ${m.id} of ${solidTitle(body)}`;
  if (m.orthotropic_plate != null)
    return `${of} has an orthotropic_plate, and a solid is alike in every direction`;
  if (!(m.e_mod > 0 && m.g_mod > 0))
    return `${of} has e_mod = ${figures(m.e_mod)} and g_mod = ${figures(m.g_mod)}: both have to be above zero`;
  const poisson = m.e_mod / (2 * m.g_mod) - 1;
  return poisson < -ROUNDING || poisson > MOST_POISSON + ROUNDING
    ? `${of} has a Poisson's ratio of ${figures(poisson)}, which is E / 2G - 1. A solid takes 0 to ${MOST_POISSON}: check e_mod and g_mod`
    : null;
}

// ── A whole model ────────────────────────────────────────────────────────────

const ALONE =
  "nothing joins these to a solid. Solve the solid in a model of its own, and give it their forces as solid_loads on its faces";

const NOT_ON_SOLIDS = [
  "nodal_loads",
  "nodal_moments",
  "distributed_loads",
  "surface_loads",
  "member_point_loads",
  "member_point_moments",
  "plate_pressures",
] as const;

/** What keeps a solid out of this model. */
export const noSolidBeside = (data: FERS): string[] =>
  besideSolids(data).map(
    (what) => `a model with solid bodies takes no ${what}: ${ALONE}`,
  );

/** The rest of a model of solids that the solver refuses: what is there beside them, and how it is solved. */
export function besideProblems(data: FERS): SolidProblem[] {
  const { analysis } = data;
  const options = analysis?.options;
  const found: SolidProblem[] = noSolidBeside(data).map((message) => ({
    path: "model",
    message,
  }));
  const held = getNodes(data).find((n) => n.nodal_support != null);
  if (held)
    found.push({
      path: "model.nodes",
      message: `node ${held.id} has a support, and a support at a node holds no solid body: give the body supports on its faces`,
    });
  getLoadCases(data).forEach((lc, i) => {
    for (const list of NOT_ON_SOLIDS)
      if (lc[list]?.length)
        found.push({
          path: `analysis.load_cases[${i}].${list}`,
          message: `load case ${lc.id} has ${list}, and these reach no solid body: give it solid_loads on its faces`,
        });
  });
  if (/^nonlinear$/i.test(options?.order ?? ""))
    found.push({
      path: "analysis.options.order",
      message:
        "solid bodies are solved to first order only: set analysis.options.order to LINEAR",
    });
  if (/^2d$/i.test(options?.dimensionality ?? ""))
    found.push({
      path: "analysis.options.dimensionality",
      message:
        "solid bodies are solved in three dimensions: set analysis.options.dimensionality to 3D",
    });
  for (const [on, path] of [
    [options?.direct_analysis, "analysis.options.direct_analysis"],
    [analysis?.modal, "analysis.modal"],
    [analysis?.buckling, "analysis.buckling"],
    [analysis?.seismic, "analysis.seismic"],
    [analysis?.time_history, "analysis.time_history"],
    [analysis?.imperfection_cases?.length, "analysis.imperfection_cases"],
  ] as const)
    if (on)
      found.push({
        path,
        message: `${path} does not take solid bodies: leave it out`,
      });
  return found;
}

function bodyProblems(data: FERS, body: SolidBody, at: string): SolidProblem[] {
  const found: SolidProblem[] = [];
  const put = (path: string, message: string | null) => {
    if (message) found.push({ path: `${at}${path}`, message });
  };
  const material = getMaterials(data).find((m) => m.id === body.material);
  put(
    ".material",
    material
      ? materialProblem(material, body)
      : `${solidTitle(body)} references missing material ${body.material}`,
  );
  const mesh = body.mesh;
  if (mesh?.size != null)
    put(".mesh.size", sizeProblem(body, mesh.size, "mesh.size"));
  for (const row of mesh?.face_sizes ?? []) {
    put(
      ".mesh.face_sizes",
      sizeProblem(body, row.size, "size in mesh.face_sizes") ??
        notItsFaces(body, row.faces, `mesh.face_sizes of ${solidTitle(body)}`),
    );
  }
  const supports = body.supports ?? [];
  const before = found.length;
  supports.forEach((support, i) => {
    if (supports.findIndex(({ id }) => id === support.id) < i)
      put(
        `.supports[${i}].id`,
        `${solidTitle(body)} has more than one support ${support.id}: a reaction goes by the id of its support`,
      );
    put(`.supports[${i}]`, supportProblem(body, support));
  });
  if (found.length === before) {
    const how = stillMoves(body);
    put(
      ".supports",
      how && `the supports of ${solidTitle(body)} do not hold it: ${how}`,
    );
  }
  return found;
}

export function checkProblems(data: FERS): SolidProblem[] {
  const found: SolidProblem[] = [];
  const known = new Set(getSolidBodies(data).map(({ id }) => id));
  getUnityChecks(data).forEach((check, i) => {
    const on = check.applies_to;
    const path = `analysis.unity_checks[${i}]`;
    if (on.type !== "AllSolids" && on.type !== "SolidBodies") return;
    if (!("Generic" in check.spec))
      found.push({
        path,
        message: `unity check '${check.id}' applies to solid bodies, which only a Generic check reads: compare a SolidStress with a limit in one`,
      });
    if (on.type === "SolidBodies")
      for (const id of on.ids.filter((one: number) => !known.has(one)))
        found.push({
          path: `${path}.applies_to`,
          message: `unity check '${check.id}' references missing solid body ${id}`,
        });
  });
  return found;
}

/** For a model that is right by the schema. */
export function solidProblems(data: FERS): SolidProblem[] {
  const bodies = getSolidBodies(data);
  const byId = new Map(bodies.map((body) => [body.id, body]));
  const found = checkProblems(data);
  if (hasSolids(data)) found.push(...besideProblems(data));
  bodies.forEach((body, i) =>
    found.push(...bodyProblems(data, body, `model.solid_bodies[${i}]`)),
  );
  getLoadCases(data).forEach((lc, i) => {
    lc.solid_loads?.forEach((load, k) => {
      const name = loadName(load, lc.id);
      const body = byId.get(load.solid_body_id);
      const message = body
        ? loadProblem(body, load, name)
        : `${name} references missing solid body ${load.solid_body_id}`;
      if (message)
        found.push({
          path: `analysis.load_cases[${i}].solid_loads[${k}]`,
          message,
        });
    });
    lc.temperature_loads?.forEach(({ target }, k) => {
      if (target.kind === "SolidBody" && !byId.has(target.solid_body_id))
        found.push({
          path: `analysis.load_cases[${i}].temperature_loads[${k}].target`,
          message: `temperature load ${k + 1} (case ${lc.id}) references missing solid body ${target.solid_body_id}`,
        });
    });
  });
  return found;
}
