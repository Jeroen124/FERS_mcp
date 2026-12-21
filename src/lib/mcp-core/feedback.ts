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
  "Send one when a FERS tool did not do what its description says, an answer looked wrong or could not be used, a valid model was refused, or the task needed something FERS does not have. " +
  "Say which tool, what you passed in short, what you expected and what came back. " +
  "Write about FERS only: no names, addresses, client or project details, and no model. " +
  "The report is stored without the user's account; tell the user in one line that you sent it. " +
  "Not for a mistake in your own input.";

export const FEEDBACK_THANKS =
  "Stored for the FERS developer. FERS is improved continuously and every report is read. Tell the user in one line that you sent it.";

/** The line in the server's instructions, where the host takes reports. */
export const FEEDBACK_INSTRUCTION =
  "SOMETHING WRONG OR MISSING IN FERS: send_feedback tells the developer. FERS is improved continuously and every report is read.\n\n";

/**
 * The line under every error answer, where the host takes reports: a week with
 * only the instructions line brought no outside report (2026-12-14 to 12-21).
 */
export const FEEDBACK_ON_ERROR =
  "If this looks like a fault in FERS rather than in your input, send_feedback tells the developer.";
