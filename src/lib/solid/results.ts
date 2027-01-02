// What a solve says of the solid bodies, as the 3D view, the tables and the connector read it.

import type {
  NodeForces,
  ResultsBundle,
  Results,
  SolidMeshResult,
  SolidPeak,
  SolidResult,
  SolidStressPeaks,
} from "~/types";

export const SOLID_STRESSES = [
  "von_mises",
  "principal_max",
  "principal_min",
] as const satisfies readonly (keyof SolidStressPeaks)[];
export const SOLID_COMPONENTS = ["xx", "yy", "zz", "xy", "yz", "zx"] as const;

export type SolidStress = (typeof SOLID_STRESSES)[number];
export type SolidComponent = (typeof SOLID_COMPONENTS)[number];
export type SolidQuantity = SolidStress | SolidComponent | "displacement";

export const isSolidPeak = (q: SolidQuantity): q is SolidStress =>
  (SOLID_STRESSES as readonly string[]).includes(q);

/** Tension above zero and compression below it. */
export const isSignedOnSolid = (q: SolidQuantity): boolean =>
  q !== "von_mises" && q !== "displacement";

export const solidMeshOf = (
  results: Pick<ResultsBundle, "solid_meshes"> | null | undefined,
  body: number,
): SolidMeshResult | undefined =>
  results?.solid_meshes?.find((mesh) => mesh.solid_body_id === body);

export const solidResultsOf = (
  set: Pick<Results, "solid_results"> | null | undefined,
): SolidResult[] => Object.values(set?.solid_results ?? {});

/** The greatest that says something: away from sharp places, where one of them is greatest. */
export const solidPeaks = (of: {
  peaks: SolidStressPeaks;
  peaks_elsewhere?: SolidStressPeaks | null;
}): SolidStressPeaks => of.peaks_elsewhere ?? of.peaks;

/** Whether `b` counts more than `a`: the least of σ3, the greatest of the others. */
const counts = (stress: SolidStress, a: SolidPeak, b: SolidPeak): boolean =>
  stress === "principal_min" ? b.value < a.value : b.value > a.value;

function greatestOf(rows: readonly SolidStressPeaks[]): SolidStressPeaks {
  const [first, ...others] = rows;
  const most = { ...first! };
  for (const other of others)
    for (const stress of SOLID_STRESSES)
      if (counts(stress, most[stress], other[stress]))
        most[stress] = other[stress];
  return most;
}

export interface SetOfSolids {
  type: "loadcase" | "loadcombination";
  /** The set's key in the results bundle. */
  id: string;
  /** The greatest von Mises stress there. */
  stress: number;
}

/** For each body the load case or combination that stresses it most. */
export function worstSets(
  bundle: Pick<ResultsBundle, "loadcases" | "loadcombinations">,
): Map<number, SetOfSolids> {
  const worst = new Map<number, SetOfSolids>();
  const take = (
    type: SetOfSolids["type"],
    sets: Record<string, Results> | undefined,
  ) => {
    for (const [id, set] of Object.entries(sets ?? {}))
      for (const result of solidResultsOf(set)) {
        const stress = solidPeaks(result).von_mises.value;
        const known = worst.get(result.solid_body_id);
        if (!known || stress > known.stress)
          worst.set(result.solid_body_id, { type, id, stress });
      }
  };
  take("loadcase", bundle.loadcases);
  take("loadcombination", bundle.loadcombinations);
  return worst;
}

type Peaks = Pick<SolidResult, "peaks" | "peaks_elsewhere">;

const envelopeOfPeaks = (rows: readonly Peaks[]): Peaks => ({
  peaks: greatestOf(rows.map(({ peaks }) => peaks)),
  ...(rows.some((row) => row.peaks_elsewhere) && {
    peaks_elsewhere: greatestOf(rows.map(solidPeaks)),
  }),
});

/** A force too small to matter beside the others, whose size is `size`: what an uneven mesh leaves. */
export const quiet = (value: number, size: number): number =>
  Math.abs(value) < 1e-5 * size ? 0 : value;

const FORCES = ["fx", "fy", "fz"] as const;
const MOMENTS = ["mx", "my", "mz"] as const;

/** What a support does, without that noise. `size`: the diagonal of the body. */
export function quietReaction(forces: NodeForces, size: number): NodeForces {
  const force = Math.hypot(...FORCES.map((key) => forces[key]));
  const moment = Math.hypot(...MOMENTS.map((key) => forces[key]));
  const quieted = { ...forces };
  for (const key of FORCES) quieted[key] = quiet(forces[key], force);
  for (const key of MOMENTS)
    quieted[key] = quiet(forces[key], moment + force * size);
  return quieted;
}

const largest = (a: number, b: number) => (Math.abs(b) > Math.abs(a) ? b : a);

/**
 * The greatest of every body over several result sets. It has no values at the points: those of
 * each set are read where they are drawn (useSolidColours).
 */
export function envelopeOfSolids(
  sets: readonly Pick<Results, "solid_results">[],
): Record<string, SolidResult> {
  const bodies = new Map<number, SolidResult[]>();
  for (const result of sets.flatMap(solidResultsOf)) {
    const own = bodies.get(result.solid_body_id);
    if (own) own.push(result);
    else bodies.set(result.solid_body_id, [result]);
  }
  const envelope: Record<string, SolidResult> = {};
  for (const [id, results] of bodies) {
    const first = results[0]!;
    envelope[String(id)] = {
      solid_body_id: id,
      ...envelopeOfPeaks(results),
      displacement: results
        .map(({ displacement }) => displacement)
        .reduce((a, b) => (b.value > a.value ? b : a)),
      face_peaks: first.face_peaks.map(({ face }) => ({
        face,
        ...envelopeOfPeaks(
          results.flatMap(
            (one) => one.face_peaks.find((row) => row.face === face) ?? [],
          ),
        ),
      })),
      reactions: first.reactions.map((reaction) => {
        const same = results.flatMap(
          (one) =>
            one.reactions.find((r) => r.support_id === reaction.support_id) ??
            [],
        );
        const nodal_forces = { ...reaction.nodal_forces };
        for (const { nodal_forces: other } of same)
          for (const key of [...FORCES, ...MOMENTS])
            nodal_forces[key] = largest(nodal_forces[key], other[key]);
        return { ...reaction, nodal_forces };
      }),
    };
  }
  return envelope;
}

export interface PeaksOnFaces {
  peaks: SolidStressPeaks;
  /** A stress without a limit was left out: it stands at a sharp edge or the rim of a support. */
  sharp: boolean;
}

/** The greatest stresses on some faces, over several results of one body. */
export function peaksOnFaces(
  results: readonly SolidResult[],
  faces: readonly number[],
): PeaksOnFaces | null {
  const rows = results
    .flatMap((result) => result.face_peaks)
    .filter(({ face }) => faces.includes(face));
  if (rows.length === 0) return null;
  const peaks = greatestOf(rows.map(solidPeaks));
  return { peaks, sharp: rows.some((row) => !!row.peaks_elsewhere) };
}

/** The same of a whole body, its inside included. */
export function peaksOfBody(
  results: readonly SolidResult[],
): PeaksOnFaces | null {
  if (results.length === 0) return null;
  const most = envelopeOfPeaks(results);
  return { peaks: solidPeaks(most), sharp: !!most.peaks_elsewhere };
}

/** How far the farthest point of each face moves; empty where the solve kept no points. */
export function movesOfFaces(
  mesh: SolidMeshResult | undefined,
  results: readonly SolidResult[],
): Map<number, number> {
  const most = new Map<number, number>();
  if (!mesh || results.some(({ displacements }) => !displacements?.length))
    return most;
  for (const { displacements } of results) {
    const moves = displacements!.map(([x, y, z]) => Math.hypot(x!, y!, z!));
    mesh.triangles.forEach((triangle, i) => {
      const face = mesh.triangle_faces[i]!;
      for (const point of triangle)
        most.set(face, Math.max(most.get(face) ?? 0, moves[point]!));
    });
  }
  return most;
}

/** The same of several faces together; null where the solve kept no points. */
export function moveOfFaces(
  mesh: SolidMeshResult | undefined,
  results: readonly SolidResult[],
  faces: readonly number[],
): number | null {
  const moves = movesOfFaces(mesh, results);
  const own = faces.flatMap((face) => moves.get(face) ?? []);
  return own.length > 0 ? Math.max(...own) : null;
}

function vonMises(s: readonly number[]): number {
  const [xx, yy, zz, xy, yz, zx] = s as [
    number,
    number,
    number,
    number,
    number,
    number,
  ];
  const apart = (xx - yy) ** 2 + (yy - zz) ** 2 + (zz - xx) ** 2;
  return Math.sqrt(apart / 2 + 3 * (xy ** 2 + yz ** 2 + zx ** 2));
}

/** The greatest and the least principal stress. */
export function principalStresses(s: readonly number[]): [number, number] {
  const mean = (s[0]! + s[1]! + s[2]!) / 3;
  const [a, b, c] = [s[0]! - mean, s[1]! - mean, s[2]! - mean];
  const [xy, yz, zx] = [s[3]!, s[4]!, s[5]!];
  const size = Math.sqrt(
    (a * a + b * b + c * c + 2 * (xy * xy + yz * yz + zx * zx)) / 6,
  );
  if (!(size > 0)) return [mean, mean];
  const det =
    a * (b * c - yz * yz) - xy * (xy * c - yz * zx) + zx * (xy * yz - b * zx);
  const angle = Math.acos(Math.min(1, Math.max(-1, det / (2 * size ** 3)))) / 3;
  return [
    mean + 2 * size * Math.cos(angle),
    mean + 2 * size * Math.cos(angle + (2 * Math.PI) / 3),
  ];
}

const VALUE: Record<
  Exclude<SolidQuantity, "displacement">,
  (s: readonly number[]) => number
> = {
  von_mises: vonMises,
  principal_max: (s) => principalStresses(s)[0],
  principal_min: (s) => principalStresses(s)[1],
  xx: (s) => s[0]!,
  yy: (s) => s[1]!,
  zz: (s) => s[2]!,
  xy: (s) => s[3]!,
  yz: (s) => s[4]!,
  zx: (s) => s[5]!,
};

/** A value at every point of the mesh; null where the solve kept the peaks only. */
export function solidField(
  result: SolidResult,
  quantity: SolidQuantity,
): Float32Array | null {
  const rows =
    quantity === "displacement" ? result.displacements : result.stresses;
  if (!rows?.length) return null;
  return Float32Array.from(
    rows,
    quantity === "displacement"
      ? ([x, y, z]) => Math.hypot(x!, y!, z!)
      : VALUE[quantity],
  );
}

/** Of several results, at every point the one that counts: the farthest from nothing. */
export function envelopeOfFields(
  fields: readonly Float32Array[],
  quantity: SolidQuantity,
): Float32Array | null {
  const [first, ...others] = fields;
  if (!first || others.some(({ length }) => length !== first.length))
    return null;
  const counts =
    quantity === "principal_min"
      ? (a: number, b: number) => a < b
      : (SOLID_COMPONENTS as readonly string[]).includes(quantity)
        ? (a: number, b: number) => Math.abs(a) > Math.abs(b)
        : (a: number, b: number) => a > b;
  const most = Float32Array.from(first);
  for (const field of others)
    field.forEach((value, i) => {
      if (counts(value, most[i]!)) most[i] = value;
    });
  return most;
}

/**
 * The ends of the colours. A sharp place does not set them: its stress only says how small
 * the elements are there.
 */
export function solidFieldRange(
  mesh: Pick<SolidMeshResult, "singular_points">,
  values: Float32Array,
  quantity: SolidQuantity,
): { min: number; max: number } {
  const sharp = new Set(
    quantity === "displacement" ? [] : mesh.singular_points,
  );
  let [min, max] = [Infinity, -Infinity];
  const take = (value: number) => {
    min = Math.min(min, value);
    max = Math.max(max, value);
  };
  values.forEach((value, i) => sharp.has(i) || take(value));
  if (min > max) values.forEach(take);
  if (min > max) return { min: 0, max: 0 };
  return isSignedOnSolid(quantity) ? { min, max } : { min: 0, max };
}

/** Where a quantity is greatest, and how far to trust it. */
export function solidPeak(
  mesh: SolidMeshResult | undefined,
  result: SolidResult,
  quantity: SolidQuantity,
): SolidPeak | null {
  if (quantity === "displacement") return result.displacement;
  if (isSolidPeak(quantity)) return solidPeaks(result)[quantity];
  const values = solidField(result, quantity);
  if (!mesh || !values) return null;
  const sharp = new Set(mesh.singular_points);
  let at = -1;
  values.forEach((value, i) => {
    if (sharp.has(i) && sharp.size < values.length) return;
    if (at < 0 || Math.abs(value) > Math.abs(values[at]!)) at = i;
  });
  if (at < 0) return null;
  const [X, Y, Z] = mesh.points[at] as number[];
  const faces = new Set<number>();
  mesh.triangles.forEach((triangle, i) => {
    if (triangle.includes(at)) faces.add(mesh.triangle_faces[i]!);
  });
  return {
    value: values[at]!,
    location: { X: X!, Y: Y!, Z: Z! },
    faces: [...faces].sort((a, b) => a - b),
  };
}
