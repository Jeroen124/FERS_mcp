// What a solid body is, for one who does not see it: its size, its mass and a line for each face.

import { idRanges } from "~/lib/idRanges";
import type { V3 } from "~/lib/ifc/types";
import { getMaterials, getSolidBodies } from "~/lib/modelTree";
import { metresPerModelLength } from "~/lib/section/modelUnits";
import type { SolidFace } from "~/lib/solid/faces";
import { boxOfBodies, solidFaces, solidMass } from "~/lib/solid/model";
import { distance, dot } from "~/lib/step/vector";
import type { SolidBody, SolidHold } from "~/types";
import type FERS from "~/types/extendedFERS";
import { getLengthScaleFactor } from "~/utils/unit-conversion-functions";

/** A part of hundreds of faces is mostly roundings: its holes and its largest faces come first. */
const ROWS = 50;
const ALL_ROWS = 400;

export interface FaceRow {
  /** More than one where a hole comes in halves. */
  faces: number[];
  kind: "hole" | "flat" | "round" | "curved";
  area: number;
  text: string;
}

const plain = (v: number, decimals: number) => Number(v.toFixed(decimals)) + 0;

/** The decimals that tell places on this body apart. */
function decimalsOf(body: SolidBody): number {
  const box = boxOfBodies([body]);
  const long = box ? Math.hypot(...box[1].map((v, k) => v - box[0][k]!)) : 1;
  return Math.min(12, Math.max(0, 5 - Math.floor(Math.log10(long))));
}

export function placeText(body: SolidBody, at: readonly number[]): string {
  const decimals = decimalsOf(body);
  return `(${at.map((v) => plain(v, decimals)).join(", ")})`;
}

/** "-Z", or "(0.71, 0, -0.71)" askew. */
export function wayText(way: readonly number[], signed = true): string {
  const axis = way.findIndex((v) => Math.abs(v) > 1 - 1e-6);
  if (axis < 0) return `(${way.map((v) => plain(v, 3)).join(", ")})`;
  const sign = way[axis]! < 0 ? "-" : "+";
  return `${signed ? sign : ""}${"XYZ"[axis]}`;
}

const isOneWall = (a: SolidFace, b: SolidFace): boolean =>
  a.hole === b.hole &&
  Math.abs(a.radius! - b.radius!) < 1e-3 * a.radius! &&
  Math.abs(dot(a.axis!, b.axis!)) > 0.9999 &&
  distance(a.centre, b.centre) < 0.01 * a.radius!;

/** How far each round face goes along its axis. */
function lengthsOf(body: SolidBody): Map<number, number> {
  const ends = new Map<number, { axis: V3; low: number; high: number }>();
  for (const { face, axis } of solidFaces(body))
    if (axis) ends.set(face, { axis, low: Infinity, high: -Infinity });
  body.triangles.forEach((triangle, i) => {
    const own = ends.get(body.triangle_faces[i]!);
    if (!own) return;
    for (const p of triangle) {
      const at = dot(body.points[p] as unknown as V3, own.axis);
      own.low = Math.min(own.low, at);
      own.high = Math.max(own.high, at);
    }
  });
  return new Map([...ends].map(([face, { low, high }]) => [face, high - low]));
}

export function faceRows(body: SolidBody): FaceRow[] {
  const walls: SolidFace[][] = [];
  for (const face of solidFaces(body)) {
    const own =
      face.kind === "round"
        ? walls.find(([one]) => one!.kind === "round" && isOneWall(one!, face))
        : undefined;
    if (own) own.push(face);
    else walls.push([face]);
  }
  const lengths = lengthsOf(body);
  const decimals = decimalsOf(body);
  const size = (v: number) => plain(v, decimals);
  return walls.map((wall) => {
    const [face] = wall as [SolidFace];
    const faces = wall.map((one) => one.face);
    const area = wall.reduce((sum, one) => sum + one.area, 0);
    const at = placeText(body, face.centre);
    const covers = `area ${Number(area.toPrecision(3))}`;
    const row = (kind: FaceRow["kind"], what: string): FaceRow => ({
      faces,
      kind,
      area,
      text: `${faces.join(",")}: ${kind}${what}`,
    });
    if (face.kind === "flat")
      return row(
        "flat",
        `, faces ${wayText(face.normal!)}, at ${at}, ${covers}`,
      );
    if (face.kind === "bent") return row("curved", `, at ${at}, ${covers}`);
    const along = `${size(lengths.get(face.face)!)} long, axis ${wayText(face.axis!, false)} through ${at}`;
    return face.hole
      ? row("hole", `, diameter ${size(2 * face.radius!)}, ${along}`)
      : row("round", `, radius ${size(face.radius!)}, ${along}`);
  });
}

/** `which`: these faces, or all of them; without it the ones to know. */
export function describeFaces(
  body: SolidBody,
  which?: readonly number[] | "all",
): { faces: string[]; more_faces?: string } {
  const rows = faceRows(body);
  const asked = Array.isArray(which)
    ? rows.filter(({ faces }) => faces.some((face) => which.includes(face)))
    : rows;
  const most = which ? ALL_ROWS : ROWS;
  if (asked.length <= most) return { faces: asked.map(({ text }) => text) };
  const rank = { hole: 0, flat: 1, round: 2, curved: 2 };
  const first = new Set(
    [...asked]
      .sort((a, b) => rank[a.kind] - rank[b.kind] || b.area - a.area)
      .slice(0, most),
  );
  const rest = asked.filter((row) => !first.has(row));
  const counts = (["hole", "flat", "round", "curved"] as const).flatMap(
    (kind) => {
      const many = rest.filter((row) => row.kind === kind).length;
      return many ? [`${many} ${kind}`] : [];
    },
  );
  return {
    faces: asked.filter((row) => first.has(row)).map(({ text }) => text),
    more_faces: `${rest.length} smaller ones are left out (${counts.join(", ")}), of the faces ${idRanges(rest.flatMap(({ faces }) => faces))}: validate_model lists those named in its \`faces\``,
  };
}

/** Its sides along X, Y and Z: "120 x 60 x 20 mm". */
export function sizeText(data: FERS, body: SolidBody): string {
  const box = boxOfBodies([body]);
  if (!box) return "nothing";
  const inch = /^(in|ft)$/.test(
    data.settings?.unit_settings?.lengthUnit ?? "m",
  );
  const factor =
    metresPerModelLength(data) / getLengthScaleFactor(inch ? "in" : "mm");
  return `${box[1]
    .map((v, k) => Number(((v - box[0][k]!) * factor).toPrecision(4)))
    .join(" x ")} ${inch ? "in" : "mm"}`;
}

export const facesText = (faces: readonly number[]): string =>
  `${faces.length > 1 ? "faces" : "face"} ${idRanges(faces)}`;

export function holdWords(hold: SolidHold): string {
  switch (hold.kind) {
    case "Fixed":
      return "fixed";
    case "Sliding":
      return "held square to the faces only (sliding)";
    case "Symmetry":
      return "a plane of symmetry";
    case "Axes":
      return `held along ${(["X", "Y", "Z"] as const)
        .filter((axis) => hold[axis])
        .join(" and ")}`;
    case "Springs":
      return `on springs, normal ${hold.normal} and tangential ${hold.tangential ?? 0}`;
  }
}

/** One body, with what holds it and how fine it is divided where that was chosen. */
export function describeSolid(
  data: FERS,
  body: SolidBody,
  which?: readonly number[] | "all",
): Record<string, unknown> {
  const { mesh, supports } = body;
  const material = getMaterials(data).find(({ id }) => id === body.material);
  const mass = solidMass(data, body);
  return {
    solid_body_id: body.id,
    ...(body.name ? { name: body.name } : {}),
    material: material?.name ?? null,
    size: sizeText(data, body),
    ...(mass != null ? { mass_kg: Number(mass.toPrecision(4)) } : {}),
    ...(mesh?.size != null || mesh?.face_sizes?.length ? { mesh } : {}),
    ...(supports?.length
      ? {
          supports: supports.map(
            ({ id, faces, hold, shared_edge }) =>
              `${id}: ${shared_edge ? "the edge between " : ""}${facesText(faces)}, ${holdWords(hold)}`,
          ),
        }
      : {}),
    lengths_in: data.settings?.unit_settings?.lengthUnit ?? "m",
    ...describeFaces(body, which),
  };
}

const BODIES = 5;

export function describeSolids(data: FERS): Record<string, unknown> {
  const bodies = getSolidBodies(data);
  return bodies.length
    ? {
        solid_bodies: bodies
          .slice(0, BODIES)
          .map((body) => describeSolid(data, body)),
        ...(bodies.length > BODIES
          ? { more_solid_bodies: bodies.length - BODIES }
          : {}),
      }
    : {};
}
