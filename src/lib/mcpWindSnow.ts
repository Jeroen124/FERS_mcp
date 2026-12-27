// add_wind_snow_loads: the site as an agent gives it, the wind and snow of the hall
// put into the model (lib/hallLoads), and the working to check them by.

import type { Ec0Annex } from "~/lib/combinationGenerator";
import { annexIn, ownCombinations } from "~/lib/generatedCombinations";
import { applyHallLoads, type AppliedHallLoads } from "~/lib/hallLoads/apply";
import {
  EN_TERRAINS,
  FRICTION,
  HIGHEST_PRESSURE,
  MOST_GROUND_SNOW,
  NL_GROUND_SNOW,
  NL_WIND_SPEEDS,
  snowShape,
  SPEEDS,
  type EnTerrain,
  type LoadAnnex,
  type NlTerrain,
  type NlWindArea,
} from "~/lib/hallLoads/codes";
import {
  HallError,
  type Hall,
  type HallOptions,
  type HallProblem,
} from "~/lib/hallLoads/hall";
import type { WindSite } from "~/lib/hallLoads/loads";
import { sumOnModel } from "~/lib/hallLoads/model";
import { windSnowOf, type WindSnowRecord } from "~/lib/hallLoads/record";
import { sinceMade } from "~/lib/hallLoads/since";
import {
  assumed,
  givesFlangeLength,
  LOWER_FLANGE,
  NOT_INCLUDED,
  siteText,
  SNOW_RULES,
  WIND_RULES,
  windWorking,
  type ShownZone,
} from "~/lib/hallLoads/working";
import { idRanges } from "~/lib/idRanges";
import { missedOption } from "~/lib/mcp-core/miss";
import {
  classMisfit,
  codeAndClass,
  codeOf,
  coerceNumber,
  fail,
  factorsNote,
  longListNote,
  makeAgain,
  movedNote,
  parseJsonArg,
  parseModel,
  type MutationResult,
} from "~/lib/mcpMutations";
import { getLoadCases, getLoadCombinations } from "~/lib/modelTree";
import type FERS from "~/types/extendedFERS";

export interface WindSnowArgs {
  model: unknown;
  code?: unknown;
  wind_area?: unknown;
  terrain?: unknown;
  wind_speed_m_per_s?: unknown;
  peak_pressure_kn_per_m2?: unknown;
  ground_snow_kn_per_m2?: unknown;
  hall?: unknown;
  replace_existing?: unknown;
}

type Refused = Extract<MutationResult, { ok: false }>;
const refuse = (error: string, option?: string, given?: unknown): Refused =>
  fail(error, option ? [missedOption(option, given)] : undefined) as Refused;
const refused = (v: unknown): v is Refused =>
  typeof v === "object" && v !== null && (v as Refused).ok === false;

const ASK =
  "Ask the user for the site. The Netherlands: wind_area I, II or III and terrain coast, open or built-up. Elsewhere, from the national annex: wind_speed_m_per_s (v_b) with terrain 0, I, II, III or IV, and ground_snow_kn_per_m2 (s_k).";

const isGiven = (v: unknown) => v != null && v !== "";
/** "Area II", "terrain category 2" and "built up" as the tables spell them. */
const bare = (v: unknown): string =>
  String(v)
    .toLowerCase()
    .replace(/\b(wind|area|zone|region|terrain|category|cat)\b\.?/g, "")
    .replace(/[\s_-]+/g, "");
const ROMAN: Record<string, string> = {
  "1": "I",
  "2": "II",
  "3": "III",
  "4": "IV",
};
const roman = (v: unknown) => ROMAN[bare(v)] ?? bare(v).toUpperCase();
const DUTCH_TERRAIN: Record<string, NlTerrain> = {
  coast: "coast",
  coastal: "coast",
  sea: "coast",
  kust: "coast",
  open: "open",
  undeveloped: "open",
  rural: "open",
  onbebouwd: "open",
  builtup: "built-up",
  urban: "built-up",
  bebouwd: "built-up",
};

interface Rules {
  annex: LoadAnnex;
  combinations: Ec0Annex;
  /** Nothing said the consequence class. */
  isClassTaken: boolean;
}

/** Whose rules: the wind and snow's, and the combinations' that go with them. */
function rulesOf(
  args: WindSnowArgs,
  record: WindSnowRecord | null,
  listed: Ec0Annex | null,
): Rules | Refused {
  const { code, cc } = isGiven(args.code)
    ? codeAndClass(args.code)
    : { code: "", cc: undefined };
  const isDutch = /^(NEN|NL|DUTCH|NETHERLANDS|NEDERLAND)/.test(code)
    ? true
    : /^(EN199[01]|EC[01]|EUROCODE)/.test(code)
      ? false
      : code
        ? null
        : isGiven(args.wind_area) || bare(args.terrain) in DUTCH_TERRAIN
          ? true
          : isGiven(args.wind_speed_m_per_s)
            ? false
            : record
              ? record.annex === "NL"
              : Boolean(listed?.startsWith("NL"));
  if (isDutch === null)
    return refuse(
      `code "${String(args.code)}": give 'EN 1991' (the recommended values) or 'NEN-EN 1991 CC2' (the Dutch annex, CC1 to CC3). For another country in Europe take 'EN 1991' with v_b or q_p and s_k from its annex. ASCE 7 is not here: give those loads with add_load.`,
      "code",
      args.code,
    );
  const misfit = classMisfit(isDutch, cc);
  if (misfit)
    return refuse(`code "${String(args.code)}": ${misfit}`, "code", args.code);
  if (!isDutch)
    return { annex: "EN", combinations: "recommended", isClassTaken: false };
  const last = [listed, record?.combinations].find((a) => a?.startsWith("NL"));
  return {
    annex: "NL",
    combinations: cc ? (`NL-CC${cc}` as Ec0Annex) : (last ?? "NL-CC2"),
    isClassTaken: !cc && !last,
  };
}

function windOf(
  args: WindSnowArgs,
  annex: LoadAnnex,
  record: WindSnowRecord | null,
): WindSite | null | Refused {
  const before = record?.wind;
  const last = before?.annex === annex ? before : null;
  const { wind_area: area, terrain, wind_speed_m_per_s: speed } = args;
  if (isGiven(args.peak_pressure_kn_per_m2)) {
    const q = coerceNumber(args.peak_pressure_kn_per_m2);
    if (q === undefined || !(q > 0) || q * 1000 > HIGHEST_PRESSURE)
      return refuse(
        "peak_pressure_kn_per_m2 is q_p at the height of the ridge in kN/m²: 0.4 to 1.6 for a hall in most of Europe.",
      );
    return { annex, pressure: q * 1000 };
  }
  if (!isGiven(area) && !isGiven(terrain) && !isGiven(speed)) {
    if (!before || last) return last;
    return "pressure" in before
      ? { ...before, annex }
      : refuse(
          `The wind of before is by ${WIND_RULES[before.annex]} (${siteText(before)}). ${ASK}`,
        );
  }

  if (annex === "NL") {
    if (isGiven(speed))
      return refuse(
        "wind_speed_m_per_s: in the Dutch annex the speed comes from wind_area (I 29.5, II 27, III 24.5 m/s). Give that, or code 'EN 1991' with terrain 0 to IV.",
      );
    const old = last && "area" in last ? last : null;
    const inArea = isGiven(area) ? roman(area) : old?.area;
    const over = isGiven(terrain) ? DUTCH_TERRAIN[bare(terrain)] : old?.terrain;
    if (!inArea || !(inArea in NL_WIND_SPEEDS))
      return refuse(
        `wind_area: I (around the IJsselmeer, the Wadden and the north of North Holland), II (the rest of the coast provinces, Groningen, Friesland and Flevoland) or III (the rest)${inArea ? `, not "${String(area)}"` : ""}.`,
        inArea && "wind_area",
        area,
      );
    if (!over)
      return refuse(
        `terrain in the Dutch annex: "coast" (open water close by), "open" or "built-up"${isGiven(terrain) ? `, not "${String(terrain)}"` : ""}. In doubt between two, the more open one is on the safe side.`,
        isGiven(terrain) ? "terrain" : undefined,
        terrain,
      );
    if (inArea === "III" && over === "coast")
      return refuse(
        "The Dutch annex has no coast in wind area III: take terrain open.",
      );
    return { annex, area: inArea as NlWindArea, terrain: over };
  }

  if (isGiven(area))
    return refuse(
      "wind_area is one of the Dutch annex: leave code out, or give 'NEN-EN 1991 CC2'. With 'EN 1991' give wind_speed_m_per_s and terrain 0, I, II, III or IV.",
    );
  const old = last && "speed" in last ? last : null;
  const v = isGiven(speed) ? coerceNumber(speed) : old?.speed;
  const over = isGiven(terrain) ? roman(terrain) : old?.terrain;
  if (v === undefined || !(v >= SPEEDS[0]) || v > SPEEDS[1])
    return refuse(
      "wind_speed_m_per_s is the basic wind velocity v_b of the site's national annex: the 10-minute mean in m/s (20 to 40 in most of Europe; km/h divided by 3.6).",
    );
  if (!over || !(over in EN_TERRAINS))
    return refuse(
      `terrain in EN 1991-1-4: 0 (sea or open coast), I (lakes, flat land without obstacles), II (low vegetation, scattered obstacles), III (villages, suburbs, forest) or IV (city, buildings over 15 m high on average)${isGiven(terrain) ? `, not "${String(terrain)}"` : ""}. In doubt between two, the more open one is on the safe side.`,
      isGiven(terrain) ? "terrain" : undefined,
      terrain,
    );
  return { annex, speed: v, terrain: over as EnTerrain };
}

function snowOf(
  args: WindSnowArgs,
  annex: LoadAnnex,
  record: WindSnowRecord | null,
): number | null | Refused {
  if (!isGiven(args.ground_snow_kn_per_m2)) {
    const before = record?.ground_snow;
    if (record && (record.annex === annex || !before)) return before ?? null;
    if (annex === "NL") return NL_GROUND_SNOW;
    return before
      ? refuse(
          `ground_snow_kn_per_m2: the ${r(before / 1000)} of before is by the Dutch annex. Give s_k of the site from its national annex, or 0 for no snow.`,
        )
      : null;
  }
  const s = coerceNumber(args.ground_snow_kn_per_m2);
  if (s === undefined || s < 0 || s * 1000 > MOST_GROUND_SNOW)
    return refuse(
      "ground_snow_kn_per_m2 is s_k, the snow on the ground, in kN/m² (0.7 in the Netherlands); 0 for none.",
    );
  return s > 0 ? s * 1000 : null;
}

const HALL_KEYS = "length_m, spacing_m, position_m, span, roof_on";

function hallOf(json: unknown): HallOptions | Refused {
  const parsed = parseJsonArg(json, "hall");
  if (!parsed.ok) return refuse(parsed.error);
  const options: HallOptions = {};
  if (parsed.value == null) return options;
  if (typeof parsed.value !== "object" || Array.isArray(parsed.value))
    return refuse(`hall is an object with ${HALL_KEYS}.`);
  for (const [key, value] of Object.entries(parsed.value)) {
    if (!isGiven(value)) continue;
    const size = coerceNumber(value);
    if (key === "length_m" || key === "spacing_m" || key === "position_m") {
      if (size === undefined || size < 0 || (!size && key !== "position_m"))
        return refuse(`hall.${key} is a length in metres.`);
      options[
        key === "length_m"
          ? "length"
          : key === "spacing_m"
            ? "spacing"
            : "position"
      ] = size;
    } else if (key === "span") {
      const axis = String(value).toUpperCase();
      if (axis !== "X" && axis !== "Y" && axis !== "Z")
        return refuse(
          'hall.span is the global axis the roof beams run along: "X", "Y" or "Z".',
        );
      options.span = axis;
    } else if (key === "roof_on") {
      if (value !== "rafters" && value !== "purlins")
        return refuse('hall.roof_on is "rafters" or "purlins".');
      options.roofOn = value;
    } else return refuse(`hall has no "${key}": it takes ${HALL_KEYS}.`);
  }
  return options;
}

const HINT: Partial<Record<HallProblem, string>> = {
  "needs-length": ' In hall: {"length_m":60,"spacing_m":5}.',
  "which-way": ' In hall: {"span":"X"}.',
  "no-hall": " For another shape give the loads with add_load.",
};

const r = (v: number, digits = 2) => Number(v.toFixed(digits)) || 0;
const signed = (v: number) => `${r(v) > 0 ? "+" : ""}${r(v)}`;

function zonesText(hall: Hall, annex: LoadAnnex): string[] {
  const zone = ({ zone, cpe, to }: ShownZone) =>
    `${zone} ${cpe.map(signed).join(", ")} to ${r(to)} m`;
  return windWorking(hall, annex).map((w) =>
    [
      `±${w.axis}: e ${r(w.e)} m, h/d ${r(w.heightToDepth)}. Walls: D ${signed(w.D)}, E ${signed(w.E)}; ${w.sides.map(zone).join(", ")}.`,
      `Roof${(w.roof[0]?.cpe.length ?? 1) > 1 ? ` (values of roof ${w.roof[0]!.cpe.map((_, i) => i + 1).join(", ")})` : ""}: ${w.roof.map(zone).join("; ")}; F is the outer ${r(w.corner)} m at each end of that strip, G the rest.`,
      w.dragFrom !== null &&
        `Drag c_fr ${FRICTION} from ${r(w.dragFrom)} m behind the windward edge.`,
    ]
      .filter(Boolean)
      .join(" "),
  );
}

function windInfo({ hall, site }: AppliedHallLoads, wind: WindSite) {
  const { steps, speed, pressure } = site!;
  return {
    rules: `${WIND_RULES[wind.annex]}, ${siteText(wind)}`,
    ...(steps && {
      v_b_m_per_s: speed,
      z_m: r(steps.z),
      c_r: r(steps.cr, 3),
      v_m_m_per_s: r(steps.meanSpeed),
      I_v: r(steps.turbulence, 3),
    }),
    q_p_kn_per_m2: r(pressure / 1000, 3),
    cpe: zonesText(hall, wind.annex),
    names:
      "Wind +X blows towards +X; roof 1 to 4 are the sets of roof values, cpi the inside pressure.",
  };
}

/** What `hall` said that this hall has no use for. */
function unusedText(said: HallOptions, hall: Hall): string {
  const sizes = [
    said.length != null && "length_m",
    said.spacing != null && "spacing_m",
    said.position != null && "position_m",
  ].filter(Boolean);
  return [
    !hall.single &&
      sizes.length &&
      `Not used, since the model has the whole hall: ${sizes.join(", ")} in hall.`,
    said.roofOn === "purlins" &&
      hall.roofOn === "rafters" &&
      "The roof loads went onto the rafters: not every bay has purlins.",
  ]
    .filter(Boolean)
    .join(" ");
}

const SHOWN = 8;
/** 'load cases 2 "Snow", 3 "Wind"', of many the first. */
function named(list: { id: number; name: string }[]): string {
  const first = list.slice(0, SHOWN).map((c) => `${c.id} "${c.name}"`);
  const more = list.length - first.length;
  return `load case${list.length > 1 ? "s" : ""} ${first.join(", ")}${more ? ` and ${more} more` : ""}`;
}

/** What became of the load cases that were there. */
function casesNotes(
  before: FERS,
  { gone, held, others, taken, data }: AppliedHallLoads,
): string[] {
  const since = sinceMade(before);
  const wasMade = (c: { id: number; name: string }) =>
    since?.record.load_cases.some((l) => l.id === c.id && l.name === c.name);
  const replaced = gone.filter((c) => !wasMade(c));
  const notAgain = gone.filter(wasMade);
  const heldBy = (by: "combination" | "setting") =>
    held.filter((h) => h.by === by).map((h) => h.loadCase);
  const inCombination = heldBy("combination");
  const inSetting = heldBy("setting");
  const changed = (since?.changed ?? []).filter(
    (c) => !held.some((h) => h.loadCase.id === c.id),
  );
  const imposed = taken.filter((c) => c.kind === "Q").map((c) => c.loadCase);
  const permanent = taken.filter((c) => c.kind === "G").map((c) => c.loadCase);
  return [
    imposed.length &&
      `Taken as imposed (Q), since the name does not tell: ${named(imposed)}. If it is another load, call ${makeAgain(data.analysis, `{"${imposed[0]!.id}":"G"}`)}.`,
    permanent.length &&
      `Taken as permanent (G), since the self-weight is in it: ${named(permanent)}.`,
    replaced.length && `These took the place of ${named(replaced)}.`,
    notAgain.length && `Made before and not again: ${named(notAgain)}.`,
    changed.length &&
      `Changed by hand since they were made, which is gone now: ${named(changed)}.`,
    inCombination.length &&
      `Kept, as a combination FERS did not make holds it: ${named(inCombination)}.`,
    inSetting.length &&
      `Kept, as the self-weight, a mass, buckling or a stiffness is set to it: ${named(inSetting)}.`,
    others.length &&
      `Kept beside the new ones, as another alternative in the combinations: ${named(others)}. Call this again with replace_existing true to have the new ones instead.`,
  ].filter((s): s is string => !!s);
}

export function addWindSnowLoads(args: WindSnowArgs): MutationResult {
  const parsed = parseModel(args.model);
  if (!parsed.ok) return parsed;
  const doc = parsed.model;
  if (!doc.model || typeof doc.model !== "object")
    return refuse(
      "This model has no nodes and members yet: build the hall first.",
    );
  const data = { ...doc, analysis: { ...doc.analysis } } as FERS;
  const record = windSnowOf(doc);

  const before = getLoadCombinations(data);
  const listed = annexIn(getLoadCases(data), before);
  const rules = rulesOf(args, record, listed);
  if (refused(rules)) return rules;
  const { annex } = rules;
  const wind = windOf(args, annex, record);
  if (refused(wind)) return wind;
  const groundSnow = snowOf(args, annex, record);
  if (refused(groundSnow)) return groundSnow;
  if (!wind && groundSnow === null) return refuse(`No site given. ${ASK}`);
  const said = hallOf(args.hall);
  if (refused(said)) return said;
  const options = { ...record?.hall, ...said };

  const isMade =
    !before.length ||
    ownCombinations(getLoadCases(data), before).length < before.length;
  let applied: AppliedHallLoads;
  try {
    applied = applyHallLoads(
      data,
      { annex, wind, groundSnow, options },
      {
        replaceOthers:
          args.replace_existing != null &&
          args.replace_existing !== "false" &&
          Boolean(args.replace_existing),
        combinations: isMade ? rules.combinations : null,
      },
    );
  } catch (e) {
    if (!(e instanceof HallError)) throw e;
    return refuse(e.message + (HINT[e.problem] ?? ""));
  }

  const { hall, own, moved } = applied;
  const combinations = getLoadCombinations(applied.data);
  const ids = (state: string) =>
    idRanges(
      combinations.filter((c) => c.limit_state === state).map((c) => c.id),
    );

  const inOwn = applied.made.filter((c) =>
    own.some((o) => o.load_case_factors?.some((f) => f.load_case_id === c.id)),
  );
  const combinationNotes = isMade
    ? [
        rules.isClassTaken &&
          "Consequence class CC2 was taken. For another give code 'NEN-EN 1991 CC1' or 'NEN-EN 1991 CC3'.",
        !isGiven(args.code) &&
          annex === "EN" &&
          listed?.startsWith("NL") &&
          `The combinations were by ${codeOf(listed)} and are by the recommended values now, as the wind and snow are.`,
        own.length &&
          `Behind them stay the ${own.length} that FERS did not make, or that were changed since: ${idRanges(combinations.slice(-own.length).map((c) => c.id))}.`,
        longListNote(combinations.length),
        movedNote(moved),
      ]
    : [
        `The load combinations there are (${before.length}) are not an EN 1990 set of FERS, so they stay${inOwn.length ? `, and of the new cases they hold only ${named(inOwn)}` : " and hold none of the new cases"}. generate_load_combinations_ec0 with code '${codeOf(rules.combinations)}' adds the set; with replace_existing true it also takes those out.`,
      ];
  const note = [
    ...casesNotes(data, applied),
    unusedText(said, hall),
    !wind && `No wind: ${ASK}`,
    groundSnow === null &&
      "No snow: give ground_snow_kn_per_m2 (s_k of the site) if it can fall there.",
    ...combinationNotes,
    wind && givesFlangeLength(data, hall) && LOWER_FLANGE,
  ].filter(Boolean);

  return {
    ok: true,
    model: applied.data as unknown as Record<string, unknown>,
    info: {
      hall: {
        spans_along: hall.axes.across,
        width_m: r(hall.width),
        length_m: r(hall.length),
        eaves_m: r(hall.eaves),
        ridge_m: r(hall.ridge),
        pitch_deg: r(hall.pitch),
        frames_at_m: hall.frames.map((f) => r(f.at)),
        ...(!hall.single && {
          end_wall_columns_at_m: hall.ends.map((wall) =>
            wall.map((l) => r(l.at)),
          ),
        }),
        roof_loads_on: hall.roofOn,
      },
      ...(wind && { wind: windInfo(applied, wind) }),
      ...(groundSnow !== null && {
        snow: {
          rules: SNOW_RULES[annex],
          s_k_kn_per_m2: r(groundSnow / 1000, 3),
          mu_1: r(snowShape(hall.pitch)),
          on_plan_kn_per_m2: r((snowShape(hall.pitch) * groundSnow) / 1000, 3),
        },
      }),
      load_cases: applied.made.map(({ id, name }, i) => ({
        id,
        name,
        sum_kn_xyz: sumOnModel(hall, applied.cases[i]!).map((v) =>
          r(v / 1000, 1),
        ),
      })),
      ...(isMade && {
        combinations: {
          count: combinations.length,
          ULS: ids("ULS"),
          SLS: ids("SLS"),
          factors: factorsNote(rules.combinations),
        },
      }),
      assumed: assumed(hall, annex, { wind, groundSnow }),
      not_included: NOT_INCLUDED,
      ...(note.length > 0 && { note: note.join(" ") }),
    },
  };
}
