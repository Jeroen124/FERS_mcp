// check_beam has no axial force, end moment or unbraced length of its own; other
// tools do. The answer gives one way for the whole call: a way for each of them
// would leave the others out.

import {
  CHECK_BEAM_ALIASES,
  coerceBool,
  resolveBeamParams,
  resolveEnumValue,
} from "~/lib/beamParamAliases";

import { key, read } from "./argumentNames";

export type Args = Record<string, unknown>;

export const AXIAL =
  "N n_ed axial axial_force axial_compression axial_tension normal_force compression compression_force tension tension_force";
export const MOMENT = "M m_ed my_ed moment end_moment";
export const UNBRACED = "ltb_length unbraced_length restraint_spacing";

type Part = "axial" | "moment" | "unbraced";
// Each with its units, to kN, kNm and m.
const PARTS: [Part, names: string, to: Record<string, number>][] = [
  ["axial", AXIAL, { "": 1, kn: 1, n: 1e-3 }],
  ["moment", MOMENT, { "": 1, knm: 1, "kn m": 1, nm: 1e-3, "n m": 1e-3 }],
  ["unbraced", UNBRACED, { "": 1, m: 1, cm: 1e-2, mm: 1e-3 }],
];
const PART_OF = new Map(
  PARTS.flatMap(([part, names, to]) =>
    names.split(" ").map((name) => [key(name), { part, to }] as const),
  ),
);

/** As the tools read it: "300" is 300, "1,500" and "200 kN" are no number. */
export const number = (value: unknown) =>
  typeof value === "number" || typeof value === "string" ? Number(value) : NaN;
export const word = (value: unknown) =>
  typeof value === "string" ? value : "";
const round = (value: number) => Number(value.toPrecision(12));

const SUPPORTS = ["simply_supported", "cantilever", "fixed"];
/** Undefined when it is none of the three. */
export function supportOf({ support }: Args): string | undefined {
  if (support != null && typeof support !== "string") return undefined;
  const asked = resolveEnumValue(support, SUPPORTS, "support");
  return asked.ok ? (asked.value ?? SUPPORTS[0]) : undefined;
}

/** check_beam's own rule: an ASTM grade is checked to AISC. */
const isEc3 = ({ code, material }: Args) =>
  !/aisc/i.test(word(code)) && (!material || /s\s?\d{3}/i.test(word(material)));

/** In kN and m. */
interface Beam {
  span_m: number;
  support: string;
  section: string;
  material: unknown;
  udl: number;
  dead_load: number;
  point_load: number;
  point_position: number;
  uls_factor: number;
  /** Negative in compression. */
  axial: number;
  moment: number;
  unbraced: number;
  held: boolean;
}

// Held along the beam, an end would take the axial force itself.
const FREE_ALONG = {
  Y: "fixed",
  Z: "fixed",
  RX: "fixed",
  RY: "fixed",
  RZ: "fixed",
};

/** One check_frame call, to send as it stands. */
function asFrame(beam: Beam): string {
  const { span_m, support, udl, point_load, axial, moment } = beam;
  const twice = 2 * span_m;
  // check_frame holds every node of a structure that is flat in x and y
  // sideways. Along z the tip of a cantilever is free, as check_beam has it.
  const alongZ = support === "cantilever";
  const factor = beam.uls_factor === 1.35 ? 1.35 : 1.5;
  const design = {
    ...(beam.held && { held_sideways: true }),
    ...(beam.unbraced && { ltb_length: beam.unbraced }),
    // The EN 1993 check takes a member's own length, a cantilever's too.
    ...(axial &&
      alongZ && { buckling_length_y: twice, buckling_length_z: twice }),
  };
  const call = {
    nodes: [[0, 0, 0], alongZ ? [0, 0, span_m] : [span_m, 0, 0]],
    members: [[1, 2, beam.section, { classification: "beam" }]],
    supports: alongZ
      ? { 1: "fixed" }
      : support === "fixed"
        ? { 1: "fixed", 2: axial ? FREE_ALONG : "fixed" }
        : { 1: "pinned", 2: "slides_x" },
    // Its own default is S355.
    material: beam.material ?? "steel_S235",
    loads: [
      {
        name: "beam",
        action: factor === 1.35 ? "G" : "Q",
        ...(udl && { udl: [[1, udl]] }),
        ...(point_load && {
          point_loads: [[1, beam.point_position, 0, -point_load, 0]],
        }),
        ...(axial && {
          nodal_loads: [alongZ ? [2, 0, 0, axial] : [2, axial, 0, 0]],
        }),
        ...(moment && {
          nodal_moments: [alongZ ? [2, moment, 0, 0] : [2, 0, 0, -moment]],
        }),
      },
    ],
    ...(Object.keys(design).length && { design: { beam: design } }),
  };
  return [
    `To check this beam, call check_frame with ${JSON.stringify(call)}.`,
    `Its loads are characteristic: ${factor} goes on them${beam.uls_factor === factor ? "" : `, not ${beam.uls_factor}`}.`,
    axial &&
      `nodal_loads is node, Fx, Fy, Fz in kN, here ${Math.abs(axial)} kN of ${axial < 0 ? "compression" : "tension"}.`,
    axial &&
      (alongZ
        ? "A cantilever buckles over twice its span."
        : "That end stays free along x, or its support takes the force."),
    moment &&
      `nodal_moments is node, Mx, My, Mz in kNm, here ${moment} kNm hogging at the last node.`,
    alongZ && "It runs along z, so that its tip is not held sideways.",
  ]
    .filter(Boolean)
    .join(" ");
}

/** The same beam from create_beam on, whose model is in N and m. */
function inSteps(beam: Beam): string {
  const { span_m, support, axial, moment } = beam;
  const loads = [beam.udl, beam.dead_load, beam.point_load].filter(Boolean);
  const end = `its node at x = ${span_m}`;
  const lengths = [
    beam.held && "ltb_length 0.01, as it is held sideways",
    beam.unbraced && `ltb_length ${beam.unbraced}`,
    axial &&
      support === "cantilever" &&
      `buckling_length_y and buckling_length_z ${2 * span_m}, twice its span`,
  ].filter(Boolean);
  const steps = [
    loads.length
      ? "create_beam"
      : "create_beam with udl 0, not its own 10 kN/m",
    loads.length > 1 && "add_load for what it does not take beside one load",
    support === "fixed" &&
      `set_support 'fixed' on both ends${axial ? `, with X 'Free' on ${end} or that support takes the force` : ""}`,
    axial &&
      `add_load kind 'nodal_force' on ${end}, magnitude ${round(Math.abs(axial) * 1000)}, direction_x ${Math.sign(axial)}`,
    moment &&
      `add_load kind 'nodal_moment' on ${end}, magnitude ${round(moment * 1000)}, direction_z -1 for hogging`,
    lengths.length && `set_member_design ${lengths.join(", ")}`,
    "add_unity_check",
    "run_unity_checks",
  ].filter(Boolean);
  return `To check this beam: ${steps.join("; ")}. That model is in N and m, and its ULS combination puts 1.5 on every load${beam.uls_factor === 1.5 ? "" : `, not ${beam.uls_factor}`}.`;
}

/** How to check the beam of a refused check_beam call after all, or "". */
export function checkedElsewhere(
  args: Args,
  unknown: ReadonlySet<string>,
  listed: ReadonlyMap<string, ReadonlyMap<string, string>>,
): string {
  const own = listed.get("check_beam")!;
  const way = listed.has("create_beam")
    ? inSteps
    : listed.has("check_frame") && asFrame;
  if (!way) return "";

  const given = Object.fromEntries(
    Object.entries(args).filter(([name]) => own.has(name) || unknown.has(name)),
  );
  const resolved = resolveBeamParams(given, CHECK_BEAM_ALIASES);
  const beam = resolved.ok ? resolved.params : given;
  if (way === asFrame && !isEc3(beam)) return "";

  const support = supportOf(beam);
  const parts = new Map<Part, { name: string; size: number }>();
  let others = false;
  for (const name of Object.keys(beam)) {
    if (own.has(name)) continue;
    const found = PART_OF.get(key(name));
    // A fixed end takes a moment itself.
    const idle = found?.part === "moment" && support === "fixed";
    if (!found || idle || parts.has(found.part)) {
      others = true;
      continue;
    }
    const size =
      Math.abs(number(beam[name])) * (found.to[read(name).unit] ?? NaN);
    parts.set(found.part, { name, size: round(size) });
  }
  if (!parts.size) return "";

  const size = (field: string, none: number) =>
    beam[field] == null || beam[field] === "" ? none : number(beam[field]);
  const sizes = {
    span_m: size("span_m", NaN),
    udl: size("udl", 0),
    dead_load: size("dead_load", 0),
    point_load: size("point_load", 0),
    point_position: size("point_position", support === "cantilever" ? 1 : 0.5),
    uls_factor: size("uls_factor", 1.5),
  };
  const unread = [
    ...Object.entries(sizes),
    ...[...parts.values()].map(({ name, size }) => [name, size] as const),
  ]
    .filter(([, value]) => !Number.isFinite(value))
    .map(([name]) => `\`${name}\``);
  const first = [
    others && "correct the other names",
    unread.length &&
      `give ${unread.join(" and ")} as a plain number, in kN and m`,
    !word(beam.section) && "give its `section`",
    !support && "make `support` 'simply_supported', 'cantilever' or 'fixed'",
  ].filter(Boolean);
  if (!resolved.ok || !support || first.length) {
    const kept = [...parts.values()].map(({ name }) => `\`${name}\``);
    return `${resolved.ok ? `First ${first.join("; ")}.` : resolved.error} Then send this call again with ${kept.join(" and ")} still in it: the answer gives the way to check this beam.`;
  }

  const axial = parts.get("axial");
  const unbraced = parts.get("unbraced")?.size;
  return way({
    ...sizes,
    support,
    section: word(beam.section),
    material: beam.material,
    axial: axial ? axial.size * (/tens/i.test(axial.name) ? 1 : -1) : 0,
    moment: parts.get("moment")?.size ?? 0,
    unbraced: unbraced ?? 0,
    // A length of its own says more than `restrained`, and 0 is the same.
    held:
      unbraced == null ? coerceBool(beam.restrained) === true : unbraced === 0,
  });
}
