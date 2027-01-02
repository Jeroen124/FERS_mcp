/**
 * Shared building blocks for every standalone report document FERS emits.
 *
 * Extracted verbatim from `composeReport.ts` when the EC3 calculator gained a
 * report of its own: two composers producing two subtly different escapers or
 * two drifting print stylesheets would be a bug factory, and the A4/page-break
 * rules in particular took real tuning to get right.
 *
 * Everything here is pure and free of DOM access, so composers built on it stay
 * testable without a browser.
 */

/** Placeholder for a value the model or results do not carry. */
export const EMPTY = "&mdash;";

export function esc(v: string): string {
  return v
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Render a stored number as-is (compact formatting only, no computation). */
export function num(v: number | null | undefined): string {
  if (v == null || !Number.isFinite(v)) return EMPTY;
  if (Number.isInteger(v)) return String(v);
  const abs = Math.abs(v);
  if (abs >= 1e6 || abs < 1e-4) return v.toExponential(4);
  return String(Number(v.toPrecision(6)));
}

export function txt(v: string | null | undefined): string {
  return v == null || v === "" ? EMPTY : esc(v);
}

/** A cell of running text: it wraps, where a number cell never breaks. */
export function prose(v: string): string {
  return `<span class="cr-text">${esc(v)}</span>`;
}

export function table(headers: string[], rows: string[][]): string {
  const head = headers.map((h) => `<th>${h}</th>`).join("");
  const body = rows
    .map((r) => `<tr>${r.map((c) => `<td>${c}</td>`).join("")}</tr>`)
    .join("");
  return `<div class="cr-scroll"><table class="cr-table"><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table></div>`;
}

/** Two-column key/value table used for title blocks. */
export function kvTable(rows: Array<[string, string]>): string {
  const body = rows
    .map(([k, v]) => `<tr><th scope="row">${k}</th><td>${v}</td></tr>`)
    .join("");
  return `<table class="cr-table cr-kv"><tbody>${body}</tbody></table>`;
}

export const REPORT_STYLE = `
  :root { color-scheme: light; }
  body { font: 12px/1.5 "Segoe UI", Arial, sans-serif; color: #1a1a1a; background: #fff; margin: 24px auto; max-width: 960px; padding: 0 16px; }
  .cr-header h1 { font-size: 22px; margin: 0 0 8px; }
  .cr-section h2 { font-size: 16px; border-bottom: 2px solid #1a1a1a; padding-bottom: 4px; margin: 28px 0 12px; }
  .cr-section h3 { font-size: 13px; margin: 18px 0 6px; }
  .cr-section h4 { font-size: 12px; margin: 12px 0 4px; }
  .cr-table { border-collapse: collapse; width: 100%; font-size: 11px; }
  .cr-table th, .cr-table td { border: 1px solid #999; padding: 3px 6px; text-align: right; white-space: nowrap; }
  .cr-table thead th { background: #eee; text-align: center; white-space: normal; }
  .cr-table td:first-child { text-align: left; }
  .cr-kv { max-width: 480px; }
  .cr-kv th { background: #eee; text-align: left; width: 120px; }
  .cr-kv td { text-align: left; }
  .cr-meta { color: #444; margin: 2px 0 6px; }
  .cr-note { color: #444; font-style: italic; }
  .cr-scroll { overflow-x: auto; }
  .cr-embed { margin-top: 8px; }
  .cr-footer { margin-top: 32px; color: #666; font-size: 10px; }
  .cr-verdict { font-size: 15px; font-weight: 600; margin: 8px 0; }
  .cr-pass { color: #15803d; }
  .cr-fail { color: #b91c1c; }
  .cr-formula { font-family: "Cascadia Mono", Consolas, monospace; display: inline-block; text-align: left; white-space: normal; overflow-wrap: break-word; }
  .cr-text { display: inline-block; text-align: left; white-space: normal; }
  @media print {
    body { margin: 0; max-width: none; padding: 0; }
    .cr-section { break-before: page; page-break-before: always; }
    .cr-section h2, .cr-section h3, .cr-section h4 { break-after: avoid; page-break-after: avoid; }
    .cr-table tr { break-inside: avoid; page-break-inside: avoid; }
    .cr-scroll { overflow-x: visible; }
  }
  @page { size: A4; margin: 14mm; }
`;

/**
 * Wrap composed body parts in the standalone HTML document shell. `title` is
 * escaped here, so callers pass it raw.
 */
export function htmlDocument(title: string, parts: string[]): string {
  return [
    `<!DOCTYPE html>`,
    `<html lang="en">`,
    `<head>`,
    `<meta charset="utf-8"/>`,
    `<meta name="viewport" content="width=device-width, initial-scale=1"/>`,
    `<title>${esc(title)}</title>`,
    `<style>${REPORT_STYLE}</style>`,
    `</head>`,
    `<body>`,
    ...parts,
    `</body>`,
    `</html>`,
  ].join("\n");
}
