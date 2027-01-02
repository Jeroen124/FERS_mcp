// What agents call an argument when no word of it matches, and the tool that
// takes what this one does not.

import {
  CHECK_BEAM_ALIASES,
  CREATE_BEAM_ALIASES,
  type AliasTable,
} from "~/lib/beamParamAliases";

import { key, read } from "./argumentNames";
import {
  AXIAL,
  MOMENT,
  UNBRACED,
  number,
  supportOf,
  word,
  type Args,
} from "./beamElsewhere";

export interface Note {
  says: string;
  /** The way there, by the tool it needs: the first that the server lists. */
  ways?: Record<string, string>;
  /** The tool leaves it out, so 0 and false ask for what it does. */
  leftOut?: true;
}
/** The arguments, or the note, that a name stands for. */
export type Meant = string | Note;
type Row = [said: string, meant: Meant | ((args: Args, name: string) => Meant)];

const LOADS =
  "dead_load permanent_load live_load imposed_load variable_load snow_load";
const NOT_STEEL = /timber|wood|glulam|concrete|^(gl|c)\s?\d/i;
const OWN_WEIGHT = "self_weight include_self_weight own_weight";
/** A case that no combination holds is solved, and then missing from the check. */
const OTHER_LOADS =
  "on the model_ref it answers with: add_load_case, add_load, generate_load_combinations_ec0.";

const NO_LOAD =
  " Without a load across it, give it udl 0: its default is 10 kN/m.";

const ownWeight = (says: string, leftOut?: true): Row => [
  OWN_WEIGHT,
  {
    says,
    ways: {
      set_analysis:
        "set_analysis sets it: options enable_self_weight and self_weight_load_case_id.",
    },
    leftOut,
  },
];
const NEW_MODEL: Row = [
  "model model_ref",
  {
    says: "it starts a new model every time.",
    ways: {
      add_load: "add_load, set_support and the like change the one you have.",
    },
  },
];
const MODEL_PARTS: Row = [
  "nodes members sections supports loads load_cases load_combinations",
  "model",
];
const BASE: Row = [
  "supports support base_support base_fixity column_base",
  "base",
];
const ONE_STOREY: Row = ["storeys levels", { says: "it has one storey." }];
/** With more than one of them a total is not the size of one. */
const ofEach =
  (field: string, count: string, what: string) =>
  (args: Args): Meant =>
    number(args[count]) > 1
      ? {
          says: `\`${field}\` is the ${what}, in m, and this frame has ${number(args[count])} ${count}.`,
        }
      : field;
/** The part of a force or a moment along one axis, as add_load takes it. */
const along = (axis: string): Row => [
  `f${axis} force_${axis} m${axis} moment_${axis}`,
  (args, name) => {
    if (args.magnitude != null) return `direction_${axis}`;
    const size = number(args[name]);
    return {
      says: `a load is a magnitude and a direction: here ${
        Number.isFinite(size) && !read(name).unit
          ? `magnitude ${Math.abs(size)}`
          : "its size in the model's own units, by default N and m,"
      } with direction_${axis} ${size < 0 ? -1 : 1}.`,
      leftOut: true,
    };
  },
];
const EC3_ONLY: Row = [
  "standard norm code design_code design_method",
  { says: "it checks to EN 1993-1-1." },
];

const fromAliases = (table: AliasTable): Row[] =>
  Object.entries(table).map(([canonical, said]) => [said.join(" "), canonical]);

export const ANY_TOOL = "*";

// A later row wins over an earlier one.
export const SAID: Record<string, Row[]> = {
  // After the tool's own rows and arguments.
  [ANY_TOOL]: [
    ownWeight("that is an analysis option."),
    [
      "order second_order p_delta nonlinear analysis_type",
      {
        says: "that is an analysis option.",
        ways: {
          set_analysis:
            'set_analysis sets it, in options: order "NONLINEAR" or "LINEAR".',
        },
      },
    ],
  ],
  create_frame: [
    ["span bay_length bay_spacing", "bay_width_m"],
    ["width length L", ofEach("bay_width_m", "bays", "width of one bay")],
    ["column_length", "storey_height_m"],
    [
      "height h eaves_height",
      ofEach("storey_height_m", "storeys", "height of one storey"),
    ],
    ["column_height", "storey_height_m column_height_mm"],
    ["levels", "storeys"],
    [
      "gravity_load distributed_load uniform_load line_load q w",
      "roof_udl_kn_per_m",
    ],
    BASE,
    [
      "section column_section beam_section columns beams",
      {
        says: "it draws rectangular sections from their sizes.",
        ways: {
          create_section:
            "For library sections call create_section, with name, library_name and apply_to, on the model_ref it answers with.",
        },
      },
    ],
    [
      `${LOADS} floor_load beam_load point_load nodal_load axial_load`,
      {
        says: "it takes one UDL on the top beams and one lateral force.",
        ways: { add_load: `Put other loads ${OTHER_LOADS}` },
        leftOut: true,
      },
    ],
    ownWeight("it leaves the members' own weight out.", true),
    NEW_MODEL,
  ],
  create_beam: [
    ...fromAliases(CREATE_BEAM_ALIASES),
    ["L", "span_m"],
    ["load total_load", "udl point_load"],
    ["uniform_load distributed_load line_load q w", "udl"],
    ["point_load concentrated_load P F", "point_load"],
    [
      AXIAL,
      (args) => ({
        says: "it loads a beam across its axis only.",
        ways: {
          add_load:
            "Put it on the model_ref it answers with: add_load kind 'nodal_force' on its last node, magnitude in N (direction_x -1 compresses it)" +
            // The EN 1993 check takes a member's own length.
            (supportOf(args) === "simply_supported"
              ? "."
              : ", and for a cantilever set_member_design with twice its span as buckling_length_y and buckling_length_z.") +
            NO_LOAD,
        },
        leftOut: true,
      }),
    ],
    [
      MOMENT,
      {
        says:
          "put it on the model_ref it answers with: add_load kind 'nodal_moment' on its last node, magnitude in Nm (direction_z -1 is hogging)." +
          NO_LOAD,
        leftOut: true,
      },
    ],
    [
      LOADS,
      {
        says: "it takes one load, `udl` or `point_load`.",
        ways: { add_load: `Put others ${OTHER_LOADS}` },
        leftOut: true,
      },
    ],
    ownWeight("it leaves the beam's own weight out.", true),
    NEW_MODEL,
  ],
  check_beam: [
    ...fromAliases(CHECK_BEAM_ALIASES),
    ["L", "span_m"],
    ["load total_load load_type", "udl point_load"],
    ["live_load imposed_load variable_load snow_load q w", "udl"],
    ["P F", "point_load"],
    [
      "dead_load permanent_load dead_udl",
      (args) =>
        !NOT_STEEL.test(word(args.material))
          ? {
              says: "a steel beam takes one load: add it to `udl`, in kN/m.",
              leftOut: true,
            }
          : "dead_load",
    ],
    ["height width size", "section"],
    ["standard norm design_code design_method", "code"],
    ["gamma_g gamma_q gamma_f", "uls_factor"],
    ["restraint ltb_restrained compression_flange_restrained", "restrained"],
    [
      OWN_WEIGHT,
      {
        says: "it leaves the beam's own weight out: add that to the load.",
        leftOut: true,
      },
    ],
    [
      AXIAL,
      { says: "it checks a beam without an axial force.", leftOut: true },
    ],
    [
      MOMENT,
      (args) => ({
        says:
          supportOf(args) === "fixed"
            ? "a fixed end takes a moment itself, so leave it out."
            : "it takes loads, not a moment.",
        leftOut: true,
      }),
    ],
    [
      UNBRACED,
      {
        says: "it takes the span as the length for lateral-torsional buckling, or none with `restrained`.",
      },
    ],
    [
      "buckling_length",
      {
        says: "for lateral-torsional buckling it takes the span, or none with `restrained`; say `ltb_length` for another length there.",
      },
    ],
  ],
  build_model: [
    ["load_cases loadcases", "loads"],
    ["elements beams bars columns hinges", "members"],
    ["points", "nodes"],
    ["restraints boundary_conditions", "supports"],
    ["second_order analysis_type", "order"],
    ["p_delta", "nonlinear_method"],
    [
      "plates slabs surfaces",
      {
        says: "it builds members only.",
        ways: {
          add_plate_surface:
            "add_plate_surface puts a plate on the model_ref it answers with.",
        },
      },
    ],
    [
      "checks unity_checks",
      {
        says: "a check goes on the model_ref it answers with: add_unity_check.",
      },
    ],
    NEW_MODEL,
  ],
  set_analysis: [
    [
      "second_order p_delta analysis_type include_shear_deformation warping include_warping",
      "options",
    ],
    ["method", "options seismic"],
    [
      "ground_motions ground_motion accelerogram accelerograms transient",
      "time_history",
    ],
    ["mesh mesh_size element_size size face_sizes", "solid_mesh"],
  ],
  add_load_case: [
    [
      "action category type",
      {
        says: "a case has a name only.",
        ways: {
          generate_load_combinations_ec0:
            "generate_load_combinations_ec0 takes each case's action, in `actions`.",
        },
      },
    ],
  ],
  add_load: [
    ["type load_type", "kind"],
    [
      "load value intensity load_value pressure start_load start_value start_magnitude q w",
      "magnitude",
    ],
    ["end_load end_value end_intensity", "end_magnitude"],
    ["start_position", "start_frac"],
    ["end_position", "end_frac"],
    ["fraction x distance distance_from_start", "position"],
    ["plate plate_id plate_surface plate_surface_id slab", "surface_id"],
    [
      "delta_t dt temperature temperature_change temperature_difference delta_temperature",
      "magnitude",
    ],
    ["gradient temperature_gradient", "delta_t_y delta_t_z delta_t_formula"],
    ["member_set set_id", "member_set_id"],
    ["face face_id face_ids hole holes", "faces"],
    ["body body_id solid solid_id", "solid_body_id"],
    [
      "point application_point",
      ({ kind }) => (/member_point/i.test(String(kind)) ? "position" : "at"),
    ],
    along("x"),
    along("y"),
    along("z"),
  ],
  add_load_combination: [["loads load_cases load_case_factors", "factors"]],
  add_wind_snow_loads: [
    ["annex national_annex country standard consequence_class cc", "code"],
    ["area zone region wind_zone wind_region", "wind_area"],
    ["terrain_category category roughness exposure", "terrain"],
    [
      "wind_speed wind_velocity basic_wind_velocity speed v_b v_b0 vb",
      "wind_speed_m_per_s",
    ],
    ["wind_pressure velocity_pressure q_p qp", "peak_pressure_kn_per_m2"],
    [
      "snow snow_load snow_zone ground_snow_load characteristic_snow s_k sk",
      "ground_snow_kn_per_m2",
    ],
    [
      "length length_m spacing spacing_m frame_spacing bay_spacing position position_m span roof_on",
      {
        says: 'it goes inside `hall`: {"length_m":60,"spacing_m":5}, for what the model does not show.',
      },
    ],
    [
      "width height eaves_height ridge_height pitch roof_pitch",
      { says: "it reads the sizes of the hall from the model." },
    ],
    [
      "direction wind_direction directions",
      { says: "it makes a load case for the wind each way." },
    ],
    [
      "cpi c_pi internal_pressure openings",
      {
        says: "it takes an inside pressure of +0.2 and of -0.3, each in load cases of its own.",
      },
    ],
  ],
  add_imperfection_case: [
    ["sway_ratio", "sway_ratio_denominator sway_magnitude_rad"],
    [
      "direction direction_x direction_y direction_z",
      {
        says: "a sway turns about `sway_axis_x`, `sway_axis_y`, `sway_axis_z`; a bow goes along `translation_axis_x`, `translation_axis_y`, `translation_axis_z`.",
      },
    ],
  ],
  set_support: [
    ["support type support_type kind fixity condition", "preset"],
    ["fx", "X"],
    ["fy", "Y"],
    ["fz", "Z"],
    ["mx", "RX"],
    ["my", "RY"],
    ["mz", "RZ"],
    ["hold", "preset"],
    ["face face_id face_ids hole holes", "faces"],
    ["edge", "shared_edge"],
    ["body body_id solid solid_id", "solid_body_id"],
  ],
  set_member: [
    [
      "section material",
      { says: "create_section gives members theirs, with apply_to." },
    ],
  ],
  set_member_design: [
    ["unbraced_length", "ltb_length"],
    ["effective_length", "buckling_length_y buckling_length_z"],
    ["effective_length_y", "buckling_length_y"],
    ["effective_length_z", "buckling_length_z"],
    [
      "members member_ids",
      {
        says: "it works on member sets, by `member_set_ids` (a set has an id of its own) or `classification`.",
      },
    ],
  ],
  create_section: [
    ["type section_type", "shape"],
    ["section", "library_name"],
    ["height", "h_mm"],
    ["width", "b_mm"],
    ["diameter", "d_mm"],
    ["thickness wall_thickness", "t_mm"],
    ["A cross_section_area", "area"],
    // Many tables call the strong axis y; here it is z, as the two say.
    ["Iy Iz Iyy Izz", "i_y i_z"],
    ["flange_thickness", "tf_mm"],
    ["web_thickness", "tw_mm"],
    ["members member_ids", "apply_to"],
  ],
  add_unity_check: [
    [
      "id name applies_to spec kind code members member_ids",
      { says: "a check's own fields go inside `check`." },
    ],
    [
      "solid_stress limit limit_MPa gamma faces measure",
      {
        says: 'it goes inside `check`: {"solid_stress":"VonMises","limit_MPa":235}.',
      },
    ],
  ],
  generate_load_combinations_ec0: [
    [
      "standard norm design_code annex national_annex consequence_class",
      "code",
    ],
    ["category categories load_cases", "actions"],
    [
      "psi psi_0 psi_1 psi_2",
      {
        says: "it takes no psi of its own: each case's follows from its action, in `actions`.",
      },
    ],
  ],
  solve_model: [["load_combination", "combinations"]],
  validate_model: [MODEL_PARTS],
  stash_model: [MODEL_PARTS],
  run_unity_checks: [
    [
      "code standard check checks unity_checks",
      {
        says: "it runs the checks the model has.",
        ways: { add_unity_check: "add_unity_check puts one in." },
      },
    ],
  ],
  add_plate_surface: [
    ["mesh_size element_size", "target_size divisions_u"],
    ["outline holes part solid_part", "solid"],
  ],
  import_ifc: [
    ["file path file_path filename file_name", "path file"],
    ["tolerance", "gap_mm"],
  ],
  import_step: [
    ["file path file_path filename file_name", "path file"],
    ["tolerance", "gap_mm"],
    ["part part_name part_number body as_solid", "solid"],
    ["grade", "material"],
  ],
  check_frame: [
    [`load_cases ${LOADS} wind_load point_load`, "loads"],
    ["section sections beams columns", "members"],
    EC3_ONLY,
  ],
  check_portal_frame: [
    ["span", "bay_width_m"],
    ["width", ofEach("bay_width_m", "bays", "width of one bay")],
    ["column_height storey_height eaves_height", "height_m"],
    ["load roof_load", "permanent_kN_m imposed_kN_m snow_kN_m"],
    ["dead_load", "permanent_kN_m"],
    ["live_load", "imposed_kN_m"],
    BASE,
    ONE_STOREY,
    EC3_ONLY,
  ],
  check_platform: [
    ["dead_load", "permanent_kN_m2"],
    ["load live_load", "imposed_kN_m2"],
    ["beam beam_section", "main_beam_section floor_beam_section"],
    BASE,
    ONE_STOREY,
    EC3_ONLY,
  ],
};

const said = new Map(
  Object.entries(SAID).map(([tool, rows]) => [
    tool,
    new Map(
      rows.flatMap(([names, meant]) =>
        names
          .split(" ")
          .filter(Boolean)
          .map((name) => [key(name), meant] as const),
      ),
    ),
  ]),
);

export function meantBy(
  tool: string,
  name: string,
  args: Args,
): Meant | undefined {
  const meant = said.get(tool)?.get(key(name));
  return typeof meant === "function" ? meant(args, name) : meant;
}
