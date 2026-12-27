# Tools and prompts

What fers-mcp 2.175.1 offers an MCP client: 39 tools and 6 prompts,
listed from the server itself at each release. Each line is the first sentence of the description the
client receives; the full descriptions say what each tool takes and returns.

| Tool | What it does |
|---|---|
| `solve_model` | Run the FERS FEM solver on a structural model. |
| `validate_model` | Check a FERS model against the solver's own schema WITHOUT solving it — free. |
| `run_unity_checks` | Solve a model and return its code-check (unity-check) results: `verdict` first (usable or not; checks pass, fail or undecided), then per-entity utilizations, status, and the calculation trace behind each rule. |
| `check_beam` | Check a single-span beam and return the governing utilization (<= 1.0 = OK) with each rule's demand, capacity and working (`checks`, `check_details`) and the `assumptions`. |
| `create_beam` | Generate a solver-ready FERS model JSON for one beam. |
| `create_frame` | Generate a solver-ready FERS model JSON for a 2-D rectangular portal frame (columns + beams). |
| `stash_model` | Park a model and get back a short handle (model_ref). |
| `set_analysis` | Configure HOW a model is solved, and switch on the analyses beyond plain statics. |
| `add_load_case` | Add an empty load case — a named bucket of UNFACTORED loads of one origin (dead, snow, wind, imposed, temperature). |
| `add_load` | Add ONE load to a load case. |
| `add_load_combination` | Add ONE factored load combination — a weighted sum of load cases at a given limit state. |
| `generate_load_combinations_ec0` | The whole combination set; each load case's action from `actions`, as saved, or by its name. |
| `add_wind_snow_loads` | Wind and snow on a rectangular hall with a flat or gable roof, EN 1991-1-4 and EN 1991-1-3, recommended values or Dutch annex. |
| `add_imperfection_case` | Add a geometric imperfection — a global sway (out-of-plumb lean, EN 1993-1-1 §5.3.2) and/or a member bow — to every ULS combination, or those you name. |
| `build_model` | Build a complete, solver-ready FERS model from an arbitrary node/member graph: 3-D frames, trusses, pitched roofs, bracing, towers — anything create_beam/create_frame cannot express. |
| `import_ifc` | Read an IFC file (IFC2x3 or IFC4, as a BIM program such as Tekla Structures or Revit exports it) from this computer and turn its beams, columns and braces into a FERS model. |
| `import_step` | Read a STEP file (AP203, AP214 or AP242, as SolidWorks, Inventor, Fusion or another CAD program exports a weldment or a machine frame) from this computer and turn it into a FERS model. |
| `create_section` | Add or replace a cross-section on an existing FERS model and optionally assign it to members. |
| `set_support` | Write a nodal support (boundary condition) and point one or more nodes at it: creates or overwrites an entry in model.nodal_supports and sets node.nodal_support on every node you name. |
| `set_member` | Set structural behaviour on one or more existing members: element type, end releases (hinges), rigid end offsets, cross-section rotation/mirroring and cable parameters. |
| `set_scissor_hinge` | Let a continuous beam turn or slide on the members it crosses (a scissor hinge), with no link member or extra node: a rail resting on beams, a bracing pair crossing at a bolt. |
| `set_member_design` | Set the design (code-check) data that lives on a MemberSet — buckling restraints, buckling lengths, LTB length, effective-length factors — plus the per-member chi override. |
| `add_plate_surface` | Add a meshed plate/shell surface (slab, wall, deck, panel) to a FERS model, or with `material` and no model start a plates-only one (no beam needed). |
| `add_plate_opening` | Cut a hole (stairwell, duct, riser) in an existing PlateSurface: creates the hole's boundary nodes and appends a PlateOpening to that surface's `openings`. |
| `add_plate_grid_elements` | Author plate elements EXPLICITLY (model.plate_elements) as a regular quad grid over four corners, instead of letting the solver mesh a PlateSurface. |
| `summarize_plate_results` | Reduce a solved FERS document to the plate numbers an engineer actually reads, and derive extreme-fibre stresses. |
| `render_report` | Render the human-readable HTML hand-calc report from an ALREADY-SOLVED document (the full JSON you got back from solve_model or run_unity_checks, including its `results`). |
| `list_sections` | List the named steel sections FERS knows: European (IPE, HEA, HEB, HEM, UPE, RHS, SHS, CHS, L), UK (UB, UC, PFC) and US (W, HP, HSS, Pipe). |
| `get_section` | Get a named section's full properties in SI units (m, m², m⁴): area, second moments i_y/i_z, torsion constant j, warping constant i_w, shear areas, and the elastic/plastic moduli wel_y/wel_z/wpl_y/wpl_z that an EN 1993-1-1 check needs. |
| `list_materials` | List the material presets the builders accept: family, E, G, density, yield stress (SI). |
| `get_schema` | Look up the FERS model input contract — the authoritative JSON Schema the solver itself is generated from. |
| `get_check_schema` | Get the canonical schema for authoring unity (code) checks: the UnityCheckDefinition schema and everything it references, read straight from the solver's OpenAPI, plus a worked EN 1993 example. |
| `add_unity_check` | Add a unity (code) check to analysis.unity_checks; one with the same id is replaced (answer: `replaced`). |
| `save_model` | Save a model to this machine's FERS model folder. |
| `load_model` | Load one of your saved models by id: its JSON, or a model_ref where that is long; of a model_ref the full JSON (owner only). |
| `list_models` | List your saved models (id, name, description, last-updated time). |
| `list_templates` | List all available template structural models. |
| `get_template` | Retrieve the full JSON of a template structural model by name. |
| `get_usage` | Check your FERS tier and how solves run on this server: member limits, licence state and where results come from. |

| Prompt | What it does |
|---|---|
| `check_a_steel_beam` | Size or verify a steel beam to EN 1993-1-1, with the full utilization breakdown. |
| `run_a_buckling_check` | Run a linear buckling analysis on a frame and interpret alpha_cr against EN 1993-1-1 §5.2.1. |
| `check_deflection_sls` | Verify a deflection against an SLS limit such as span/250, with the combination set up correctly. |
| `model_a_structure` | Build an arbitrary structure in FERS from a plain-language description and solve it. |
| `model_from_a_drawing` | Build the structure on a drawing, sketch, scan or old calculation report you attach, with a list of what was read from it and what was assumed. |
| `structural_calculation` | The whole routine: what was read and what was assumed, model, solve, a stop on a result that may not be used, one independent check, the code check, and a calculation note for the engineer to confirm. |
