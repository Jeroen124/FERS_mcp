// The text of the MCP prompt model_from_a_drawing, and the prompt the site
// offers to copy: one wording, so the page shows what was measured.
//
// Measured on drawn sheets in agent tests: a complete drawing
// is read right without any of this. What goes wrong is the sheet that leaves
// something out: the agent picks a support or scales a length off the picture
// and then vouches for the number. Every rule below answers one such miss.
// No imports here: the site's pages load this file too.

export const DRAWING_RECIPE_DEFAULT = "the attached PDF";

export const drawingRecipe = (drawing: string) =>
  `Build the structure on this drawing in FERS and solve it: ${drawing}\n\n` +
  `Read the whole drawing first: every sheet, the notes, the schedules, the title block. Before you solve, give me three short lists: ` +
  `READ FROM THE DRAWING (lengths, levels, sections, supports, hinges, loads), ASSUMED (what you chose yourself) and NOT FOUND.\n\n` +
  `- Lengths come from written dimensions and levels only. Never scale one off the picture, not even at the scale in the title block: if a length is missing, ask me for it.\n` +
  `- A support, a hinge, a section or a load that the drawing does not show is not guessed in silence. Ask me. If you cannot ask, put your choice under ASSUMED ` +
  `and do not present a result that hangs on it as reliable: say so with the number, and say how far another choice would move it.\n` +
  `- A mark such as C1 or B2 is looked up in the schedule on the drawing. Section names are spelled as list_sections gives them.\n` +
  `- A load per m² becomes a line load: times the spacing of the frames. A drawing without loads gets self weight only, and you tell me.\n` +
  `- Tell me the results in the drawing's units; the builders take metres and kN.\n` +
  `- One plane frame: build_model with plane "XY". A set of sheets: one frame first, the whole building after I have seen that.\n` +
  `- build_model answers with a model_ref and a summary. Hold the summary against the drawing: the member count, each section, what each support holds. ` +
  `That needs no return_model; keep the model_ref. Then solve, and read \`errors\` before quoting a number.\n` +
  `- After the solve, add up the support reactions and hold the total against the loads you read from the drawing: a difference means a load went into the model wrong.`;
