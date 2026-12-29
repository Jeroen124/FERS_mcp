/** One worked joint of each kind for `spec.Ec3Joint.joint`, in metres and pascals. */
export const JOINT_EXAMPLES = {
  how: 'A joint is a unity check on member ends. Add it with add_unity_check: {"id":"corner","name":"Corner","limit_state":"ULS","applies_to":{"type":"MemberEnds","ends":[{"member_id":2,"end":"start"}]},"spec":{"Ec3Joint":{"joint":<one of the joints below>}}}. "start" is the member\'s start_node_id. One design serves every end in the list. supporting_member names the column or beam that carries the end where more than one line of members crosses there.',
  needs:
    "I sections with a profile (library sections carry it). A steel without ultimate_stress gets the least f_u of its grade, and the check says so. The solve does not read the joint: an end plate or a base plate gives its S_j,ini in the trace, and set_member can put a spring in the hinge there (S_j,ini/2 on a column, /3 for a splice or a base).",
  verdicts:
    "A force that the joint is not made for, or a part EN 1993-1-8 does not cover, reads NotChecked with the reason: report that, never a pass. A base plate with anchors in tension always does: how they hold in the concrete is EN 1992-4, which this check does not have.",
  joints: {
    EndPlate: {
      for: "A beam or rafter that passes a moment to a column flange, or to the same plate on the next beam (connects_to EndPlate: splice, ridge). row_levels count down from the top flange, negative above it.",
      example: {
        EndPlate: {
          bolts: { diameter: 0.02, grade: "8.8" },
          row_levels: [-0.045, 0.06, 0.245],
          gauge: 0.09,
          plate_width: 0.165,
          plate_thickness: 0.02,
          extension_top: 0.09,
          flange_weld_throat: 0.006,
          web_weld_throat: 0.004,
          connects_to: "ColumnFlange",
          haunch: {
            depth: 0.2,
            length: 0.5,
            flange_thickness: 0.0107,
            web_thickness: 0.0071,
          },
          column_stiffeners: { thickness: 0.01 },
        },
      },
    },
    ShearPlate: {
      for: "A fin plate: a hinged beam bolted by its web to a plate welded on the support. Give the member a hinge there. An axial force above 1 % of N_pl,Rd in the beam reads NotChecked, also for AngleCleats.",
      example: {
        ShearPlate: {
          bolts: { diameter: 0.02, grade: "8.8" },
          rows: 3,
          row_pitch: 0.07,
          plate_height: 0.22,
          plate_width: 0.09,
          plate_thickness: 0.01,
          plate_edge_distance: 0.04,
          beam_end_distance: 0.04,
          weld_throat: 0.006,
        },
      },
    },
    AngleCleats: {
      for: "A hinged beam with an angle on each side of its web, bolted to web and support.",
      example: {
        AngleCleats: {
          bolts: { diameter: 0.02, grade: "8.8" },
          rows: 3,
          row_pitch: 0.07,
          cleat_height: 0.22,
          cleat_thickness: 0.01,
          leg_on_beam: 0.09,
          leg_on_support: 0.09,
          gauge_on_beam: 0.05,
          gauge_on_support: 0.05,
          beam_end_distance: 0.04,
        },
      },
    },
    Gusset: {
      for: "A brace bolted to a gusset plate: brace_end AngleLeg for an angle by one leg, Plate for a flat or the plate at the end of a tube (then brace_free_length where it is pushed).",
      example: {
        Gusset: {
          bolts: { diameter: 0.016, grade: "8.8" },
          rows: 2,
          row_pitch: 0.055,
          brace_end: "AngleLeg",
          connected_width: 0.08,
          connected_thickness: 0.008,
          brace_end_distance: 0.032,
          brace_edge_distance: 0.035,
          gusset_thickness: 0.01,
          gusset_end_distance: 0.032,
          gusset_edge_distance: 0.05,
          gusset_free_length: 0.05,
          weld_length: 0.16,
          weld_throat: 0.005,
        },
      },
    },
    BasePlate: {
      for: "The foot of an I or H column on concrete, at the column's end on its support. anchor_rows count from the column's axis along its depth.",
      example: {
        BasePlate: {
          anchors: { diameter: 0.02, grade: "8.8" },
          anchor_rows: [0.145, -0.145],
          gauge: 0.115,
          plate_length: 0.37,
          plate_width: 0.24,
          plate_thickness: 0.025,
          flange_weld_throat: 0.006,
          web_weld_throat: 0.004,
          grout_thickness: 0.03,
          f_ck: 25e6,
        },
      },
    },
  },
} as const;
