import { SeismicDirection } from "~/types";

export const GRAVITY_Y_UP = [0, -1, 0];
export const GRAVITY_Z_UP = [0, 0, -1];

export const AXES = [
  SeismicDirection.X,
  SeismicDirection.Y,
  SeismicDirection.Z,
] as const;

/** Gravity leaned by up to about 11° stands for a model out of plumb. */
const LEAN = 0.2;

/** The engine reads no direction as Y up, and refuses other than three numbers. */
function gravityVector(direction: unknown): number[] | null {
  if (direction === undefined || direction === null) return GRAVITY_Y_UP;
  return Array.isArray(direction) &&
    direction.length === 3 &&
    direction.every(Number.isFinite)
    ? (direction as number[])
    : null;
}

function strongestAxis(vector: number[]): number {
  const size = vector.map(Math.abs);
  let strongest = 1;
  size.forEach((s, i) => {
    if (s > size[strongest]!) strongest = i;
  });
  return strongest;
}

/** The global axis gravity acts along, or null where it acts along none. */
export function verticalAxis(direction: unknown): SeismicDirection | null {
  const vector = gravityVector(direction);
  if (!vector) return null;
  const axis = strongestAxis(vector);
  const along = Math.abs(vector[axis]!);
  const aside = vector.filter((_, i) => i !== axis).map(Math.abs);
  return along > 0 && aside.every((a) => a <= LEAN * along)
    ? AXES[axis]!
    : null;
}

/** Up along the global axis nearest to it, one long. */
export function upAxis(direction: unknown): Record<SeismicDirection, number> {
  const vector = gravityVector(direction) ?? GRAVITY_Y_UP;
  const axis = strongestAxis(vector);
  const at = (i: number) => (i !== axis ? 0 : vector[i]! > 0 ? -1 : 1);
  return { X: at(0), Y: at(1), Z: at(2) };
}

type Triple = [number, number, number];

/** The way a new load points: down along the global axis nearest to gravity. */
export function downAxis(direction: unknown): Triple {
  const up = upAxis(direction);
  return AXES.map((axis) => (up[axis] === 0 ? 0 : -up[axis])) as Triple;
}

/** What a new moment turns about: Z with Y up, and Y with Z up. */
export function bendingAxis(direction: unknown): Triple {
  const [, axis] = horizontalAxes(direction);
  return AXES.map((a) => (a === axis ? 1 : 0)) as Triple;
}

/** Down, one long. A direction the engine refuses is read as Y up. */
export function downOf(direction: unknown): Record<SeismicDirection, number> {
  const vector = gravityVector(direction);
  const length = Math.hypot(...(vector ?? []));
  const [X, Y, Z] =
    vector && length > 0 ? vector.map((c) => c / length) : GRAVITY_Y_UP;
  return { X: X!, Y: Y!, Z: Z! };
}

/** The two global axes gravity acts along the least. */
export function horizontalAxes(direction: unknown): SeismicDirection[] {
  const vertical = strongestAxis(gravityVector(direction) ?? GRAVITY_Y_UP);
  return AXES.filter((_, i) => i !== vertical);
}

/**
 * The axis square to the plane of a 2D model: the engine holds every node along
 * it. This is the engine's own rule, with its tolerance: nodes on one line along
 * X or Y are read as the X-Y plane, and on one line along Z nothing is held.
 */
export function heldAxis(
  nodes: readonly { X?: number; Y?: number; Z?: number }[],
): SeismicDirection | null {
  if (nodes.length < 2) return null;
  const extents = AXES.map((axis) => {
    let low = Infinity;
    let high = -Infinity;
    for (const node of nodes) {
      low = Math.min(low, node[axis] ?? 0);
      high = Math.max(high, node[axis] ?? 0);
    }
    return high - low;
  });
  const flat = AXES.filter(
    (_, i) => extents[i]! <= 1e-9 * Math.max(1, ...extents),
  );
  if (flat.includes(SeismicDirection.Z)) return SeismicDirection.Z;
  return flat.length === 1 ? flat[0]! : null;
}

/** Whether two directions are the same to the engine, which reads no length. */
export function sameGravityDirection(a: unknown, b: unknown): boolean {
  const [one, other] = [a, b].map((direction) => {
    const vector = gravityVector(direction);
    const length = Math.hypot(...(vector ?? []));
    return length > 0 ? vector!.map((c) => c / length) : vector;
  });
  if (!one || !other) return JSON.stringify(a) === JSON.stringify(b);
  return one.every((c, i) => Math.abs(c - other[i]!) <= 1e-6);
}
