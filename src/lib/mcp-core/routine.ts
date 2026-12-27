// The routine a structural calculation follows with FERS: the text of the MCP
// prompt structural_calculation, and the working rules of the Studio
// assistant. One wording, so the bench measures what users get.
//
// Measured in agent tests: FERS gave no wrong number; each
// wrong answer was the agent replacing FERS's number, misreading it, or not
// asking for it. Steps 2, 6 and 7 answer those.
// No imports here: the browser loads this file too.

const steps = (studio: boolean) =>
  `Work in these steps and show me each one as you go. A wrong calculation usually goes wrong before or after the solver, not in it.\n\n` +
  `1. SAY BACK what is asked, in one or two sentences: the structure, what must be found, the design code that applies.\n` +
  `2. THREE LISTS before you build. READ: every value taken from my words or a drawing (spans, levels, sections, supports, hinges, loads). ` +
  `ASSUMED: every value you chose yourself, each with its reason. NOT FOUND: what the calculation needs and nobody gave. ` +
  `Ask me for what is NOT FOUND when the answer hangs on it. If you cannot ask, move it to ASSUMED and say with the result how far another choice would move it. ` +
  `From a drawing, lengths come from written dimensions and levels only: never scale one off the picture, not even at the scale in the title block. A result that hangs on a length, support or load nobody gave is not reliable: say that with the number, and name the value.\n` +
  `3. BUILD the model with the FERS tools. Section names as list_sections spells them, field names from get_schema, never guessed. ` +
  `Every load case that must count sits in a load combination, and every combination carries its limit_state.\n` +
  `4. VALIDATE with validate_model. Fix every error and every warning about an unknown field before solving: the solver skips a field it does not know and uses a default.\n` +
  `5. SOLVE with solve_model, or run_unity_checks when the model carries code checks.${studio ? "" : " Where the solve runs on the user's computer, get_results returns the numbers."}\n` +
  `6. STOP AT THE VERDICT. A solve answer opens with \`verdict\`. With usable false, no number of that solve goes into your answer: read its \`reasons\`, fix the model and solve again. ` +
  `If the structure itself is the cause (it is a mechanism, or it buckles under that combination), report that finding instead of numbers. ` +
  `An answer without a \`verdict\` comes from an older server: then \`errors\` must be empty.\n` +
  `7. ONE INDEPENDENT CHECK, made by you and not by FERS. Either add up the loads you meant to apply per load case and hold them against the reaction_sum of solve_model's answer (the reactions add up to minus the applied load, self-weight included when it is on, and to zero for a temperature), ` +
  `or work out one governing value by a hand formula (wL²/8, 5wL⁴/384EI, PL/4, Euler, E·A·α·ΔT in a bar held at both ends). State both numbers and the difference in percent. ` +
  `A difference above about 5 % that self-weight, shear deformation or second-order effects do not explain is a modelling error: find it before you go on. ` +
  `The number you report stays FERS's; the hand value only checks it.\n` +
  `8. CODE CHECK when the brief asks for one: add_unity_check and run_unity_checks, or check_beam for a single steel, timber or concrete beam. ` +
  `\`verdict.checks\` must read pass or fail. undecided is not a pass: \`reasons\` names the check that is open and why, and the note says so.\n` +
  `9. CALCULATION NOTE, in this layout:\n` +
  `   - Asked: the brief in one or two sentences\n` +
  `   - Read, Assumed, Not found: the three lists as they stand now\n` +
  `   - Model: supports, sections and grade, loads, combinations, first or second order\n` +
  `   - Results: the governing values, each with its combination and its place, in the units of the brief\n` +
  `   - Code check: the governing rule, its utilization, pass or fail, and the buckling lengths it used\n` +
  `   - Independent check: both numbers and the difference\n` +
  `   - To confirm before use: each assumption, and what the model leaves out (connections, foundations, fire, fatigue, the erection stage)\n` +
  (studio ? "\n" : `   - Model: the model_ref or the link\n\n`) +
  `Say what governs and which general options exist (a stiffer section, a shorter buckling length, another support). Which one to build is the engineer's decision. ` +
  `The engineer who signs is responsible for the calculation, and this note is their draft.`;

export const ROUTINE_STEPS = steps(false);
/** For the assistant inside Studio: no link to hand over, no results to fetch. */
export const STUDIO_ROUTINE_STEPS = steps(true);

export const structuralCalculation = (brief: string) =>
  `Make this structural calculation with FERS: ${brief}\n\n${ROUTINE_STEPS}`;
