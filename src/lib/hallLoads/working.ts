// What the wind and snow of a hall were made from, for a reader to check: the zones
// with their sizes and coefficients. In metres; ±x are each other's mirror, as are ±z.

import { FRICTION, snowShape, type LoadAnnex } from "~/lib/hallLoads/codes";
import { stretches, type Hall, type Range } from "~/lib/hallLoads/hall";
import {
  assumedPostSpacing,
  dragged,
  roofSets,
  roofZones,
  strips,
  wallZones,
  type Way,
  type WindSite,
} from "~/lib/hallLoads/loads";
import { idRanges } from "~/lib/idRanges";
import { getMemberSets } from "~/lib/modelTree";
import type { FERS } from "~/types";

export interface ShownZone {
  zone: string;
  /** Behind the edge the wind meets, along the wall or over the roof. */
  from: number;
  to: number;
  /** One for each roof set, else the one there is. */
  cpe: number[];
}

export interface WindWorking {
  /** The global axis it blows along. */
  axis: "X" | "Y" | "Z";
  e: number;
  heightToDepth: number;
  D: number;
  E: number;
  sides: ShownZone[];
  /** F and G share the first strip: F are its corners, this wide. */
  corner: number;
  roof: ShownZone[];
  /** Drag starts this far behind the windward edge. */
  dragFrom: number | null;
}

export function windWorking(hall: Hall, annex: LoadAnnex): WindWorking[] {
  return ([0, 2] as const).map((axis) => {
    const way: Way = { axis, to: 1 };
    const { e, heightToDepth, facing, along } = wallZones(hall, annex, way);
    const sets = roofSets(hall, way).map((set) =>
      roofZones(hall, annex, way, set),
    );
    const [run, across] =
      axis === 0 ? (["s", "z"] as const) : (["z", "s"] as const);
    const corners = sets[0]!.filter(({ zone }) => zone === "F");
    // Both corners are F: one row.
    const roof = sets[0]!
      .map((zone, i) => ({
        zone: zone.zone,
        from: zone[run][0],
        to: zone[run][1],
        cpe: sets.map((set) => set[i]!.cpe),
      }))
      .filter((z, i, all) => all.findIndex((o) => o.zone === z.zone) === i);
    return {
      axis: axis === 0 ? hall.axes.across : hall.axes.along,
      e,
      heightToDepth,
      D: facing.D,
      E: facing.E,
      sides: along.map(({ zone, cpe, v }) => ({
        zone,
        from: v[0],
        to: v[1],
        cpe: [cpe],
      })),
      corner: corners.length
        ? corners[0]![across][1] - corners[0]![across][0]
        : 0,
      roof,
      dragFrom: dragged(hall, way),
    };
  });
}

export const snowWorking = (hall: Hall, groundSnow: number) => ({
  shape: snowShape(hall.pitch),
  /** N per m² on plan. */
  onRoof: snowShape(hall.pitch) * groundSnow,
});

/**
 * Whether the rafters' check counts on a length given for lateral-torsional
 * buckling. Suction puts the lower flange in compression, and purlins hold the upper.
 */
export function givesFlangeLength(model: FERS, { frames }: Hall): boolean {
  const rafters = new Set(
    frames.flatMap(({ pieces }) => pieces.map((p) => p.member)),
  );
  return getMemberSets(model).some(
    (set) =>
      set.ltb_length != null && set.member_ids?.some((id) => rafters.has(id)),
  );
}

/** The loaded area c_pe,10 stands for, §7.2.1. A part of the structure with less has c_pe up to c_pe,1. */
const WHOLE_STRUCTURE = 10;

/** The least roof a purlin carries [m²], where that is less than c_pe,10 is meant for. */
export function smallPurlin(hall: Hall): number | null {
  if (hall.roofOn !== "purlins") return null;
  const bays = hall.frames
    .slice(1)
    .map((f, i): Range => [hall.frames[i]!.at, f.at]);
  const areas = stretches(hall.roof, hall.length).flatMap(({ span, there }) => {
    const lengths = bays
      .filter(([from, to]) => from < span[1] && span[0] < to)
      .map(([from, to]) => to - from);
    return strips(there, hall.overRoof).map(
      ([low, high]) => (high - low) * Math.min(hall.length, ...lengths),
    );
  });
  const area = Math.min(...areas);
  return area < WHOLE_STRUCTURE - 0.01 ? area : null;
}

export const WIND_RULES: Record<LoadAnnex, string> = {
  NL: "NEN-EN 1991-1-4/NB:2019+C1:2020",
  EN: "EN 1991-1-4, recommended values",
};
export const SNOW_RULES: Record<LoadAnnex, string> = {
  NL: "NEN-EN 1991-1-3/NB",
  EN: "EN 1991-1-3",
};

export const siteText = (wind: WindSite): string =>
  "area" in wind
    ? `area ${wind.area}, ${wind.terrain}`
    : "terrain" in wind
      ? `terrain ${wind.terrain}`
      : "q_p as given";

const membersText = (ids: string) =>
  `${/\D/.test(ids) ? "members" : "member"} ${ids}`;

/** What the hall has that gets no load, or a load it does not have itself. */
export function readingOf({ single, ends, unloaded }: Hall) {
  return {
    withoutPosts: !single && ends.some((posts) => posts.length <= 2),
    /** Uprights in a wall that do not run from the ground to the roof. */
    shortPosts: idRanges(unloaded.posts),
    outside: idRanges(unloaded.outside),
    rails: unloaded.rails.length > 0,
    purlins: unloaded.purlins.length > 0,
  };
}

/** Above it snow slides off, EN 1991-1-3 Table 5.2. */
const SNOW_STAYS = 30;
export const snowSlides = (hall: Hall) => hall.pitch > SNOW_STAYS + 0.01;

/** What the loads rest on that the model or the user did not say. */
export function assumed(
  hall: Hall,
  annex: LoadAnnex,
  { wind, groundSnow }: { wind: WindSite | null; groundSnow: number | null },
): string[] {
  const round = (v: number) => Number(v.toFixed(2));
  const seen = readingOf(hall);
  const small = wind && smallPurlin(hall);
  return [
    "The hall is measured between the centre lines of its outer columns, from their lowest foot to the centre line of the roof, and is closed on all sides.",
    wind &&
      "c_s·c_d, c_dir, c_season and c_o are 1 (up to 15 m high, on flat land).",
    wind &&
      "The openings are not known, so inside pressure c_pi +0.2 and -0.3 act in turn (§7.2.9 (6)).",
    wind &&
      "The factor 0.85 for windward and leeward pressure that do not peak together (§7.2.2 (3)) is not used: on the safe side.",
    small &&
      `The purlins get c_pe,10, the values for 10 m² of roof and more. One of them carries ${round(small)} m²: for its own check §7.2.1 gives more suction near the edges and the ridge.`,
    groundSnow &&
      annex === "EN" &&
      "C_e and C_t are 1 (EN 1991-1-3 §5.2). On a sheltered site C_e is 1.2.",
    groundSnow &&
      snowSlides(hall) &&
      "The snow can slide off. With snow guards or a parapet at the eaves mu_1 is at least 0.8 (EN 1991-1-3 §5.3.3 (2)).",
    seen.purlins &&
      "The loads on the roof go onto the rafters. The beams along the roof get none of them.",
    wind &&
      seen.rails &&
      "The wind on the walls goes straight onto the columns and the posts. Rails get none of it.",
    wind &&
      seen.withoutPosts &&
      `An end wall has no posts from the ground to the roof in this model: its wind goes to the roof and to the ground as if posts stood in it every ${round(assumedPostSpacing(hall))} m.`,
    wind &&
      seen.shortPosts &&
      `No wind on uprights in a wall that do not run from the ground to the roof (${membersText(seen.shortPosts)}): those beside them carry it.`,
    seen.outside &&
      `No load on what sticks out past the walls or above the roof (${membersText(seen.outside)}).`,
    hall.single &&
      `This is one plane frame at ${round(hall.frames[0]!.at)} m from the end: it carries the hall from ${round(hall.single.from)} to ${round(hall.single.to)} m.`,
    wind &&
      hall.single &&
      "Wind on the end walls and drag along the ridge are not on it.",
  ].filter((s): s is string => !!s);
}

export const NOT_INCLUDED =
  "Wind on a parapet or under a roof that sticks out, snow drifting against a higher building, a parapet or in a valley, exceptional snow, hills and cliffs, higher buildings close by, an opening that dominates the inside pressure, water ponding on a flat roof.";

/** For a reader of the checks: purlins hold the upper flange of a rafter only. */
export const LOWER_FLANGE =
  "Suction puts the lower flange of the rafters in compression: the ltb_length their member sets give has to hold for that flange as well.";

export { FRICTION };
