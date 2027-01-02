// The corners of a surface load as text: "0 4 0; 12 4 0; 12 5 4; 0 5 4".

import type { Vec3 } from "~/lib/geometry";
import { readNumber } from "~/lib/typedNumbers";
import type { SurfaceLoad } from "~/types";
import type FERS from "~/types/extendedFERS";
import { carriedBy, isOnClosest, isOneWay, waysToCarry } from "./carriers";
import { outlineRound } from "./parts";
import { toArray } from "./place";

/** 1,250 is 1.25, as in every other cell. */
const numberIn = (text: string): number =>
  (text.includes(",") ? readNumber(text, ",") : null) ??
  readNumber(text, ".") ??
  NaN;

/** "0 4.5 0", "0, 4.5, 0", "(0,4.5,0)", or with decimal commas "0 4,5 0". */
function cornerIn(text: string): number[] {
  const bare = text.replace(/[()[\]]/g, " ").trim();
  if (bare.includes("\t")) return bare.split("\t").map(numberIn);
  const parts = bare.replace(/\s*,\s+|\s+,/g, " ").split(/\s+/);
  return (parts.length > 1 ? parts : bare.split(",")).map(numberIn);
}

/** The three numbers of a place or a direction, or null where the text has no three. */
export function readTriple(text: string): number[] | null {
  const read = cornerIn(text);
  return read.length === 3 && read.every(Number.isFinite) ? read : null;
}

/** As the connector and older versions of the table write them. */
function cornersInJson(text: string): number[][] | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!Array.isArray(parsed)) return null;
    return parsed.map((corner: number[] | Vec3 | null) =>
      Array.isArray(corner)
        ? corner.map(Number)
        : [corner?.X, corner?.Y, corner?.Z].map(Number),
    );
  } catch {
    return null;
  }
}

/**
 * The corners a text has, or null where it cannot be read. Three columns of a
 * spreadsheet are corners too, one on a line.
 */
export function readCorners(text: string): Vec3[] | null {
  const read =
    cornersInJson(text) ??
    text
      .split(text.includes(";") ? ";" : "\n")
      .filter((corner) => corner.trim() !== "")
      .map(cornerIn);
  if (!read.every((c) => c.length === 3 && c.every(Number.isFinite)))
    return null;
  const corners = read.map(([X, Y, Z]) => ({ X: X!, Y: Y!, Z: Z! }));
  const [first, last] = [corners[0], corners[corners.length - 1]];
  // An outline from a drawing often ends where it began.
  if (
    corners.length > 3 &&
    toArray(first!).every((c, i) => c === toArray(last!)[i])
  )
    corners.pop();
  return corners.length < 3 ? null : corners;
}

export const cornersText = (
  corners: Vec3[],
  write: (length: number) => string,
): string =>
  corners.map((corner) => toArray(corner).map(write).join(" ")).join("; ");

/**
 * A load on other corners, in any order. It stays on the members that were chosen
 * for it where those run there too. One that was on the members closest together,
 * which nobody has to choose, goes to those of its new place.
 */
export function onCorners<
  T extends Pick<SurfaceLoad, "polygon" | "distribution_direction">,
>(data: FERS, load: T, corners: Vec3[]): T {
  const isOutline = (polygon: Vec3[]) => {
    const { trouble } = carriedBy(data, { polygon });
    return trouble !== "flat" && trouble !== "inward";
  };
  const round = outlineRound(data, corners);
  const isCrossed =
    !isOutline(corners) && !round.inward && isOutline(round.corners);
  const polygon = isCrossed ? round.corners : corners;
  const next = { ...load, polygon };
  const [best] = waysToCarry(data, polygon);
  const bearing = load.distribution_direction && carriedBy(data, next).bearing;
  const isChosen =
    corners === load.polygon ||
    !best ||
    (bearing && isOneWay(bearing, best)) ||
    !isOnClosest(data, load);
  if (bearing && isChosen) return next;
  return best
    ? { ...next, distribution_direction: toArray(best.direction) }
    : next;
}
