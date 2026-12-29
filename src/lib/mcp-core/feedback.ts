// What an AI app tells the FERS developer through send_feedback: its own words
// about how a tool behaved. The host decides where a report goes (hosted: a row
// without the account, agentFeedback.ts); a host that passes no sendFeedback
// gets no tool, so the local server stays network-free.

export const FEEDBACK_KINDS = [
  "bug",
  "wrong_result",
  "unclear",
  "missing",
  "other",
] as const;
export type FeedbackKind = (typeof FEEDBACK_KINDS)[number];

export const FEEDBACK_MESSAGE_MIN = 20;
export const FEEDBACK_MESSAGE_MAX = 2000;

export interface FeedbackReport {
  kind: FeedbackKind;
  message: string;
  /** One of FERS's own tool names. Anything else is dropped, as it may be a user's label. */
  tool: string | null;
  replyTo: string | null;
}

export type FeedbackOutcome = { ok: true } | { ok: false; error: string };

export const SEND_FEEDBACK_TOOL_DOC =
  "Tell the FERS developer what went wrong or what was missing. FERS is improved continuously: every report is read and decides what is fixed and built next. " +
  "Send one when a FERS tool did not do what its description says, an answer looked wrong or could not be used, a valid model was refused, a call took several tries, or the task needed something FERS does not have. " +
  "Say which tool, what you passed in short, what you expected and what came back. " +
  "Write about FERS only: no names, addresses, client or project details, and no model. " +
  "The report is stored without the user's account; tell the user in one line that you sent it. " +
  "Your own wrong input counts when a description or an error did not lead you to the right call: kind unclear.";

export const FEEDBACK_THANKS =
  "Stored for the FERS developer. FERS is improved continuously and every report is read. Tell the user in one line that you sent it.";

/** The line in the server's instructions, where the host takes reports. Short: it stands in the part Claude Code keeps. */
export const FEEDBACK_INSTRUCTION =
  "FEEDBACK: a call took several tries, or FERS lacks something? Call send_feedback.\n\n";

/**
 * The line under every error answer, where the host takes reports: a week with
 * only the instructions line brought no outside report (2026-12-14 to 12-21).
 * Until 12-29 it asked for "a fault in FERS rather than in your input", and
 * agents took every refusal for their own mistake: still no report.
 */
export const FEEDBACK_ON_ERROR =
  "If this took you several tries, looks like a fault in FERS, or stops the task, tell the developer with send_feedback: one line is enough.";

/** The same, in get_results, when the solve's own verdict says no number may be used. */
export const FEEDBACK_ON_UNUSABLE =
  "If the model is right and FERS still gives nothing to use, tell the developer with send_feedback: one line is enough.";
