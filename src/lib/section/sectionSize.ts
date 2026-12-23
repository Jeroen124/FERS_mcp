import { isTimber } from "~/lib/materialFamily";
import {
  isSteel,
  modulusInGPa,
  NOT_STEEL_NAME,
  STEEL_NAME,
} from "~/lib/steelModulus";
import type { Material } from "~/types";
import { getDensityScaleFactor } from "~/utils/unit-conversion-functions";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Doc = Record<string, any>;

/**
 * A section, in m, that needs no h and b to be believed: a bridge deck. An
 * IPE300 in inches has a radius of gyration of 4.9; no depth of 3 m gives that.
 */
const UNBOXED = { h: 3, b: 12 };
/**
 * [as a rule, at most]: the area of a section in m², at most without its box;
 * the thickness of a plate in m. As a rule: no rolled steel is over 0.18 m², and
 * a W6X9, a 2x4, a column of 10 x 10 in, a plate of 1/4 in and a slab of 4 in
 * are over it when a model in feet has them in inches. At most: 1 m² of steel is
 * 8 t/m, and the thickest raft is some 6 m. A small section in cm or inches looks
 * like a concrete deck, so only concrete may have the area of one.
 */
const LIMITS = {
  metal: { area: [0.2, 1], plate: [0.075, 1] },
  timber: { area: [0.4, 1], plate: [0.5, 7.5] },
  other: { area: [9, 20], plate: [1.2, 7.5] },
  // Of what may be concrete too: a note as the one, refused as the other.
  maybeMetal: { area: [0.2, 20], plate: [0.075, 7.5] },
  maybeTimber: { area: [0.4, 20], plate: [0.5, 7.5] },
} as const;

/**
 * By its E first: until 2026-12-22 a material of the caller's own values had the
 * family of the tool's preset (steel, concrete for a plate, or the model's
 * first), and that one's density where none was given. A metal's E gives the
 * note; it takes a second fact to refuse. The widest without a material.
 */
function limitsOf(mat: Doc | undefined, units?: Doc) {
  if (!mat) return LIMITS.other;
  const gpa = modulusInGPa(mat, units?.pressureUnit) ?? 0;
  const density = mat.density * getDensityScaleFactor(units?.densityUnit);
  const name = typeof mat.name === "string" ? mat.name : "";
  const notSteel = NOT_STEEL_NAME.test(name);

  // Steel's density beside another E is the tool's.
  const told = density >= 100 && density < 7000;
  const steel =
    gpa >= 180 &&
    gpa <= 220 &&
    (density >= 7000 || (!told && STEEL_NAME.test(name)));
  const aluminium =
    gpa >= 60 && gpa <= 80 && density >= 2650 && mat.family === "Aluminium";
  if (steel || aluminium) return notSteel ? LIMITS.maybeMetal : LIMITS.metal;

  if (gpa <= 25) {
    const byItsG = isTimber({ ...mat, family: null } as Material);
    // Light concrete weighs as little, but has not its G.
    const light = density >= 200 && (byItsG || mat.family !== "Concrete");
    const wood = light || mat.family === "Timber" || mat.timber != null;
    if (wood && !(density >= 1300)) return LIMITS.timber;
    // Cracked concrete may have a timber's E and G.
    if (!told && byItsG) return LIMITS.maybeTimber;
  }
  // Under 0.3 GPa it is in another unit; over 220 it is a stiff dummy's.
  const metal =
    gpa >= 0.3 && gpa <= 220
      ? gpa >= 60
      : !told && isSteel(mat, units?.pressureUnit);
  return metal && !notSteel ? LIMITS.maybeMetal : LIMITS.other;
}

/** i_y + i_z of a solid round bar: no other shape of this area has as little. */
export const roundBar = (area: number) => area ** 2 / (2 * Math.PI);

/** The thickness of a plate of this material in m, as a rule and at most. */
export const plateThickness = (mat: Doc | undefined, units?: Doc) =>
  limitsOf(mat, units).plate;

interface TooLarge {
  field: string;
  value: number;
  most: number;
}

interface SectionSize {
  /** Whether the section gives both sides of the box it fits in. */
  boxed: boolean;
  /** What a section may be at most without that box. */
  unboxed: string;
  /** Each number no section of this size can have, and the most it may be. */
  over: TooLarge[];
  /** Whether they do fit with i_y and i_z the other way round: the unit is right. */
  swapped: boolean;
  /** The area as a rule in m², where this one is over it, box or no box. */
  largeOver?: number;
  /** Whether i_y + i_z is under a round bar's: a stand-in, or two units. */
  underRoundBar: boolean;
}

function tooLarge(
  si: Doc,
  area: number,
  largest: number,
  ownH?: number,
  ownB?: number,
): TooLarge[] {
  const { i_y, i_z } = si;
  const h = ownH ?? UNBOXED.h;
  const b = ownB ?? UNBOXED.b;
  const size = Math.min(area, largest);
  // Ten times I / (side / 2): a cracked I may stand beside gross moduli. With no
  // side to go by, five times √(A·I), which no modulus is over.
  const modulus = (i: number, own?: number) =>
    own ? (20 * i) / own : 5 * Math.sqrt(area * i);
  const w_y = modulus(i_y, ownB);
  const w_z = modulus(i_z, ownH);
  const shear = 1.25 * area;
  const most: Record<string, number> = {
    area: largest,
    // No radius of gyration is over half the side; 20 % to spare. About z twice
    // that: a composite beam may give the steel's area beside the whole I.
    i_y: 0.3 * size * b ** 2,
    i_z: size * h ** 2,
    // J is never over I_y + I_z; either may be a dummy's.
    j: Math.min(0.3 * size * (h ** 2 + b ** 2), 100 * (i_y + i_z)),
    // An I has at most a quarter of i_y·h²; the library stays under a tenth.
    i_w: Math.max(i_y * h ** 2, i_z * b ** 2),
    wel_y: w_y,
    wpl_y: w_y,
    wel_y_eff: w_y,
    wel_z: w_z,
    wpl_z: w_z,
    wel_z_eff: w_z,
    a_sy: shear,
    a_sz: shear,
    a_eff: shear,
    a_v_y: shear,
    a_v_z: shear,
    z_j: Math.min(Math.max(h, b), 5 * Math.sqrt(Math.max(i_y, i_z) / area)),
  };
  const given: Doc = { ...si.ec3, ...si };
  return Object.entries(most)
    .filter(
      ([field, max]) =>
        typeof given[field] === "number" && Math.abs(given[field]) > max,
    )
    .map(([field, max]) => ({ field, value: given[field], most: max }));
}

/**
 * Finds a section whose numbers are not in SI: read as m², m³, m⁴ and m⁶ they
 * make it far too stiff or too strong, which solves and passes its checks. The
 * box it fits in tells, if that is in a unit of its own; without a box no number
 * in feet shows.
 */
export function sectionSize(
  si: Doc,
  mat: Doc | undefined,
  units?: Doc,
): SectionSize {
  const size = (v: unknown) => (typeof v === "number" && v > 0 ? v : undefined);
  const [area, i_y, i_z, h, b] = [si.area, si.i_y, si.i_z, si.h, si.b].map(
    size,
  );
  const limits = limitsOf(mat, units);
  const [usual, unboxedArea] = limits.area;
  const boxed = h !== undefined && b !== undefined;
  // Concrete and timber transformed to themselves count their steel n times.
  const room = limits === LIMITS.metal ? 1.05 : 10;
  const largest = boxed ? room * h * b : unboxedArea;
  const over = area ? tooLarge(si, area, largest, h, b) : [];
  const [deep, wide] = [h ?? UNBOXED.h, b ?? UNBOXED.b].map((side) =>
    Number(side.toPrecision(3)),
  );
  return {
    boxed,
    unboxed: `${deep} m deep, ${wide} m wide or ${unboxedArea} m²`,
    over,
    swapped:
      !!over.length &&
      si.i_y > si.i_z &&
      !tooLarge(si, area!, largest, b, h).length,
    ...(area && area > usual ? { largeOver: usual } : {}),
    // A truss bar often has a stand-in for its inertia; few are over 0.05 m².
    underRoundBar:
      !!(area && i_y && i_z) &&
      area > 0.05 &&
      i_y + i_z < roundBar(area) / room,
  };
}
