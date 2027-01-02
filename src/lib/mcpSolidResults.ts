// What an answer says of the solid bodies: where each stress and the displacement is greatest, how
// far to trust it, and what each support gives. Never the values at the thousands of places.

import {
  quiet,
  quietReaction,
  SOLID_STRESSES,
  solidPeaks,
  solidResultsOf,
  type SolidStress,
} from "~/lib/solid/results";
import { classifySolverError } from "~/lib/solverErrors";
import type {
  Results,
  ResultsBundle,
  SolidBody,
  SolidMeshResult,
  SolidPeak,
  SolidResult,
} from "~/types";

export interface PlacedPeak {
  value: number;
  mesh_error?: number;
  at: number[];
  /** Left out inside the body. */
  faces?: number[];
  /** The body has no place without a sharp one beside it. */
  at_a_sharp_place?: true;
  /** How many times the default size the elements there are, where that is far too large. */
  elements_times_default?: number;
}

const COMPONENTS = ["fx", "fy", "fz", "mx", "my", "mz"] as const;

type Reaction = { on_faces?: number[]; at: number[] } & Partial<
  Record<(typeof COMPONENTS)[number], number>
>;

export type SolidDigest = Record<SolidStress | "displacement", PlacedPeak> & {
  at_sharp_places?: Partial<Record<SolidStress, PlacedPeak>>;
  reactions?: Record<string, Reaction>;
};

export interface SolidSetDigest {
  counts: { solid_bodies: number };
  solid_bodies: Record<string, SolidDigest>;
  more_solid_bodies?: number;
  reaction_sum?: Record<"fx" | "fy" | "fz", number>;
}

export const areOfSolids = (results: unknown): boolean =>
  !!(results as Partial<ResultsBundle> | null | undefined)?.solid_meshes
    ?.length;

const digits = (v: number, many: number) => Number(v.toPrecision(many)) + 0;

function spanOf(points: readonly (readonly number[])[]): number {
  if (!points.length) return 1;
  const sides = [0, 1, 2].map((k) => {
    let [low, high] = [Infinity, -Infinity];
    for (const point of points) {
      low = Math.min(low, point[k]!);
      high = Math.max(high, point[k]!);
    }
    return high - low;
  });
  return Math.hypot(...sides);
}

const placed = (peak: SolidPeak, span: number): PlacedPeak => {
  const decimals = Math.min(12, Math.max(0, 5 - Math.floor(Math.log10(span))));
  const { X, Y, Z } = peak.location;
  return {
    value: digits(peak.value, 4),
    ...(peak.mesh_error != null
      ? { mesh_error: digits(peak.mesh_error, 2) }
      : {}),
    at: [X, Y, Z].map((v) => Number(v.toFixed(decimals)) + 0),
    ...(peak.faces.length ? { faces: peak.faces } : {}),
  };
};

/** Above this the engine calls elements too large as such: `LARGE` in its solid_solve.rs. */
const LARGE = 1.5;

function timesDefault(
  mesh: SolidMeshResult | undefined,
  asked: SolidBody["mesh"],
  faces: readonly number[],
): number | null {
  if (!mesh) return null;
  const own = (asked?.face_sizes ?? []).filter((row) =>
    row.faces.some((face) => faces.includes(face)),
  );
  const size = Math.min(mesh.size, ...own.map((row) => row.size));
  const times = size / mesh.default_size;
  return times > LARGE ? digits(times, 2) : null;
}

/** The bodies with an extreme among them, then those with the greatest von Mises stress. */
function chosen(bodies: SolidResult[], most: number): SolidResult[] {
  if (bodies.length <= most) return bodies;
  const value = (key: SolidStress | "displacement") => (body: SolidResult) =>
    Math.abs(
      (key === "displacement" ? body.displacement : solidPeaks(body)[key])
        .value,
    );
  const first = [...SOLID_STRESSES, "displacement" as const].map((key) =>
    bodies.reduce((a, b) => (value(key)(b) > value(key)(a) ? b : a)),
  );
  const rest = [...bodies].sort(
    (a, b) => value("von_mises")(b) - value("von_mises")(a),
  );
  const kept = new Set(first);
  for (const body of rest) if (kept.size < most) kept.add(body);
  return bodies.filter((body) => kept.has(body));
}

const SOLID_CONVENTION =
  "solid_bodies: per body the greatest of each stress, tension positive (principal_min: the least), and the greatest displacement, as a length in its own direction; each with its place `at`, the `faces` there (none: inside the body) and mesh_error, about how far it may be off, up or down, because the elements there are large (set_analysis solid_mesh makes them smaller). A reaction is what the support gives the body: a force, and a moment about `at`.";
const LARGE_CONVENTION =
  " elements_times_default: the elements there are that many times the default size. Then the stress can be 10 to 30 % too low, which mesh_error does not see: make them smaller before you judge the part.";
const SHARP_CONVENTION =
  " at_sharp_places: greater, but at a corner without a rounding or at the rim of a support, where the stress has no limit and only grows as the elements get smaller. Do not judge the part by it.";

export interface SolidReader {
  /** One result set; undefined where it has no solids. */
  read: (
    set: Record<string, unknown>,
    withReactions: boolean,
  ) => SolidSetDigest | undefined;
  /** Beside the sets, once. */
  meshes: {
    solid_body_id: number;
    elements: number;
    nodes: number;
    size: number;
  }[];
  convention: (digests: readonly SolidSetDigest[]) => string;
}

/** Null for a solve without solid bodies. `sets`: how many result sets the answer has. */
export function solidReaderOf(
  solved: Record<string, unknown>,
  results: Record<string, unknown>,
  sets: number,
): SolidReader | null {
  const meshes = (results as Partial<ResultsBundle>).solid_meshes ?? [];
  if (!meshes.length) return null;
  const bodies = (solved.model as { solid_bodies?: SolidBody[] } | undefined)
    ?.solid_bodies;
  const meshOf = new Map(meshes.map((mesh) => [mesh.solid_body_id, mesh]));
  const spans = new Map(
    meshes.map((mesh) => [mesh.solid_body_id, spanOf(mesh.points)]),
  );
  const most = Math.max(4, Math.floor(40 / Math.max(1, sets)));

  const reactionsOf = (body: SolidResult, span: number) => {
    const supports = bodies?.find(
      ({ id }) => id === body.solid_body_id,
    )?.supports;
    return Object.fromEntries(
      body.reactions.map(({ support_id, location, nodal_forces }) => {
        const forces = quietReaction(nodal_forces, span);
        const faces = supports?.find(({ id }) => id === support_id)?.faces;
        const { at } = placed({ value: 0, location, faces: [] }, span);
        return [
          String(support_id),
          {
            ...(faces ? { on_faces: faces } : {}),
            at,
            ...Object.fromEntries(
              COMPONENTS.map((key) => [key, digits(forces[key], 6)]).filter(
                ([, v]) => v !== 0,
              ),
            ),
          } as Reaction,
        ];
      }),
    );
  };

  const digestOf = (body: SolidResult, withReactions: boolean): SolidDigest => {
    const span = spans.get(body.solid_body_id) ?? 1;
    const peaks = solidPeaks(body);
    const sharp = SOLID_STRESSES.filter(
      (stress) => body.peaks_elsewhere && body.peaks[stress].singular,
    );
    const mesh = meshOf.get(body.solid_body_id);
    const asked = bodies?.find(({ id }) => id === body.solid_body_id)?.mesh;
    const stresses = Object.fromEntries(
      SOLID_STRESSES.map((stress) => {
        const peak = peaks[stress];
        const times = peak.singular
          ? null
          : timesDefault(mesh, asked, peak.faces);
        return [
          stress,
          {
            ...placed(peak, span),
            ...(peak.singular ? { at_a_sharp_place: true } : {}),
            ...(times ? { elements_times_default: times } : {}),
          },
        ];
      }),
    ) as Record<SolidStress, PlacedPeak>;
    return {
      ...stresses,
      ...(sharp.length
        ? {
            at_sharp_places: Object.fromEntries(
              sharp.map((stress) => [stress, placed(body.peaks[stress], span)]),
            ),
          }
        : {}),
      displacement: placed(body.displacement, span),
      ...(withReactions && body.reactions.length
        ? { reactions: reactionsOf(body, span) }
        : {}),
    };
  };

  return {
    read: (set, withReactions) => {
      const all = solidResultsOf(set as unknown as Results);
      if (!all.length) return undefined;
      const kept = chosen(all, most);
      const held = all.flatMap((body) => body.reactions);
      const total = (key: "fx" | "fy" | "fz") =>
        held.reduce((sum, { nodal_forces }) => sum + nodal_forces[key], 0);
      const size = Math.max(
        0,
        ...held.map(({ nodal_forces: { fx, fy, fz } }) =>
          Math.hypot(fx, fy, fz),
        ),
      );
      const sum = (key: "fx" | "fy" | "fz") =>
        digits(quiet(total(key), size), 6);
      return {
        counts: { solid_bodies: all.length },
        solid_bodies: Object.fromEntries(
          kept.map((body) => [
            String(body.solid_body_id),
            digestOf(body, withReactions),
          ]),
        ),
        ...(kept.length < all.length
          ? { more_solid_bodies: all.length - kept.length }
          : {}),
        ...(held.length
          ? { reaction_sum: { fx: sum("fx"), fy: sum("fy"), fz: sum("fz") } }
          : {}),
      };
    },
    meshes: meshes.map((mesh) => ({
      solid_body_id: mesh.solid_body_id,
      elements: mesh.element_count,
      nodes: mesh.node_count,
      size: digits(mesh.size, 4),
    })),
    convention: (digests) => {
      const all = digests.flatMap((digest) =>
        Object.values(digest.solid_bodies),
      );
      const isLarge = all.some((body) =>
        SOLID_STRESSES.some((stress) => body[stress].elements_times_default),
      );
      return [
        SOLID_CONVENTION,
        isLarge ? LARGE_CONVENTION : "",
        all.some((body) => body.at_sharp_places) ? SHARP_CONVENTION : "",
      ].join("");
    },
  };
}

type Placed = PlacedPeak & { in: string; solid_body_id: number };

/** Each greatest over a digest's result sets and their bodies, with where it is. */
export function governingSolids(
  sets: readonly (readonly [name: string, set: Record<string, unknown>])[],
): Partial<Record<SolidStress | "displacement", Placed>> {
  const best: Partial<Record<SolidStress | "displacement", Placed>> = {};
  for (const [name, set] of sets) {
    const { solid_bodies = {} } = set as Partial<SolidSetDigest>;
    for (const [id, body] of Object.entries(solid_bodies))
      for (const key of [...SOLID_STRESSES, "displacement" as const]) {
        const { value, ...where } = body[key];
        const before = best[key]?.value;
        const counts = key === "principal_min" ? -1 : 1;
        if (before === undefined || counts * value > counts * before)
          best[key] = { value, in: name, solid_body_id: Number(id), ...where };
      }
  }
  return best;
}

/** Every reaction of a digest's result sets; null where one of them left bodies out. */
export function digestedReactions(
  sets: readonly (readonly [name: string, set: Record<string, unknown>])[],
):
  | {
      in: string;
      solid_body_id: number;
      support_id: number;
      component: string;
      value: number;
    }[]
  | null {
  if (sets.some(([, set]) => set.more_solid_bodies)) return null;
  return sets.flatMap(([name, set]) =>
    Object.entries((set as Partial<SolidSetDigest>).solid_bodies ?? {}).flatMap(
      ([body, { reactions }]) =>
        Object.entries(reactions ?? {}).flatMap(([support, forces]) =>
          COMPONENTS.flatMap((component) => {
            const value = forces[component];
            return value === undefined
              ? []
              : [
                  {
                    in: name,
                    solid_body_id: Number(body),
                    support_id: Number(support),
                    component,
                    value,
                  },
                ];
          }),
        ),
    ),
  );
}

/** Per body the greatest von Mises stress on each face, of the faces where it is greatest. */
export function stressOnFaces(
  set: Record<string, unknown>,
  most: number,
): Record<string, unknown> | undefined {
  const bodies = solidResultsOf(set as unknown as Results);
  if (!bodies.length) return undefined;
  return Object.fromEntries(
    bodies.map((body) => {
      const rows = body.face_peaks
        .map((row) => ({
          face: row.face,
          value: solidPeaks(row).von_mises.value,
        }))
        .sort((a, b) => b.value - a.value);
      return [
        String(body.solid_body_id),
        {
          von_mises_on_faces: Object.fromEntries(
            rows
              .slice(0, most)
              .map(({ face, value }) => [face, digits(value, 4)]),
          ),
          ...(rows.length > most
            ? { faces_with_less: rows.length - most }
            : {}),
        },
      ];
    }),
  );
}

/**
 * `results` as render_report still reads them, without the mesh of each body and its values there:
 * half a megabyte at the elements of the Free tier.
 */
export function withoutSolidPlaces(
  results: Record<string, unknown>,
): Record<string, unknown> {
  const { solid_meshes, loadcases, loadcombinations } =
    results as Partial<ResultsBundle>;
  if (!solid_meshes?.length) return results;
  const lean = (sets: Record<string, Results> | undefined) =>
    Object.fromEntries(
      Object.entries(sets ?? {}).map(([name, set]) => [
        name,
        set.solid_results
          ? { ...set, solid_results: withoutSolidFields(set.solid_results) }
          : set,
      ]),
    );
  return {
    ...results,
    solid_meshes: solid_meshes.map(({ singular_points: _, ...mesh }) => ({
      ...mesh,
      points: [],
      triangles: [],
      triangle_faces: [],
    })),
    loadcases: lean(loadcases),
    loadcombinations: lean(loadcombinations),
  };
}

/** How far to trust a stress, which the solver says of every result set. */
const ON_STRESS = /^solid_(mesh_coarse|bend_in_pieces|peak_at_edge)$/;

/**
 * Which warnings of the solver an answer repeats: of those on a body's stresses the one from the
 * result set that stresses it most, and none on a sharp place, which at_sharp_places has.
 */
export function readWarnings(sets: readonly Record<string, unknown>[]) {
  const most = new Map<
    number,
    { set: Record<string, unknown>; stress: number }
  >();
  for (const set of sets)
    for (const body of solidResultsOf(set as unknown as Results)) {
      const stress = solidPeaks(body).von_mises.value;
      if (stress > (most.get(body.solid_body_id)?.stress ?? -1))
        most.set(body.solid_body_id, { set, stress });
    }
  return (
    set: Record<string, unknown>,
    code: string,
    message: string,
  ): boolean => {
    if (code === "solid_peak_singular") return false;
    const body = ON_STRESS.test(code) && /solid body (\d+)/.exec(message)?.[1];
    return !body || (most.get(Number(body))?.set ?? set) === set;
  };
}

/** For an agent, from the engine's refusal of too many solid elements: the call that brings them down. */
export function wayToFit(refusal: string): string | null {
  const fits = classifySolverError(new Error(refusal)).solids?.fits;
  const apart = /the bodies before it have/.test(refusal)
    ? "Each body is calculated by itself: in models of their own they have the same results."
    : null;
  if (fits) {
    const { body, size, faceSizes, elements } = fits;
    const call = JSON.stringify({
      solid_body_id: body,
      size,
      ...(faceSizes.length && { face_sizes: faceSizes }),
    });
    return `Within it: set_analysis solid_mesh ${call}, about ${elements} elements. Its stresses are then less exact: each has a mesh_error, and well above the default size they can be 10 to 30 % too low.${apart ? ` ${apart}` : ""}`;
  }
  return /It takes about \d+ elements at least/.test(refusal)
    ? `No element size brings it down that far${apart ? `. ${apart}` : ": the part has too many small faces. Leave out the small roundings and holes that carry no load."}`
    : null;
}

/** A solved document's results without the values at every place of the solids. */
export function withoutSolidFields(
  solids: NonNullable<Results["solid_results"]>,
): NonNullable<Results["solid_results"]> {
  return Object.fromEntries(
    Object.entries(solids).map(([id, body]) => [
      id,
      { ...body, displacements: [], stresses: [] },
    ]),
  );
}
