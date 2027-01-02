import type { ResultsBundle } from "~/types";
import type FERS from "~/types/extendedFERS";
import { twistNotes } from "../freeToTwist";
import { esc } from "./shell";

/** The solver's report of the checks; what they take on trust goes under its title. */
export function checkReportHtml(
  data: FERS | null | undefined,
  bundle: ResultsBundle | null | undefined,
): string | null {
  const html = bundle?.report_html;
  if (!html || !data?.model) return html || null;
  const notes = twistNotes(data, bundle.unity_check_results)
    .map(({ message }) => `<p><b>${esc(message)}</b></p>`)
    .join("");
  return html.replace(/<\/h1>/i, (title) => title + notes);
}
