/** Asks the share page to open its Download menu once the results are in. */
export const REPORT_QUERY = "report";

export function reportUrl(openUrl: string): string {
  return `${openUrl}${openUrl.includes("?") ? "&" : "?"}${REPORT_QUERY}=1`;
}
