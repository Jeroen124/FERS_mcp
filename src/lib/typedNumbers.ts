/** The sign before the decimals; the other of the two then groups the thousands. */
export type DecimalSign = "." | ",";

// "1 250,5" and "1'250", as French, Polish or Swiss spreadsheets write them.
// Every group is full, so "1.5 250" from a PDF stays two numbers.
const SPACED =
  /^[+-]?[1-9]\d{0,2}([ \u00a0\u2009\u202f'’])\d{3}(\1\d{3})*([.,]\d*)?$/;

// 1250.5, .5, 1e-3 or 1,250.5. Not 1,25,000 as India groups it: a point from a
// drawing, 10,20,300, is written the same way.
const WITH_POINT =
  /^[+-]?((\d+\.?\d*|\.\d+)(e[+-]?\d+)?|[1-9]\d{0,2}(,\d{3})+(\.\d*)?)$/i;

/** Without spaces, and (3.1) or a printed − as the minus they stand for. */
function bare(text: string): string {
  const s = text
    .trim()
    .replace(/^\(([\d.,].*)\)$/, "-$1")
    .replace(/^[\u2212\u2013]/, "-");
  return SPACED.test(s) ? s.replace(/[^\d.,+-]/g, "") : s;
}

export function readNumber(text: string, decimal: DecimalSign): number | null {
  const s = bare(text);
  const written =
    decimal === "." ? s : s.replace(/[.,]/g, (c) => (c === "," ? "." : ","));
  const n = WITH_POINT.test(written) ? Number(written.replace(/,/g, "")) : NaN;
  return Number.isFinite(n) ? n : null;
}

export function writesDecimalComma(language: string): boolean {
  try {
    return new Intl.NumberFormat(language).format(0.5).includes(",");
  } catch {
    return false;
  }
}

/**
 * What a typed text can be: one number, none, or two for 1,250 where none of
 * the `languages` has a decimal comma. Its point is always a decimal sign.
 */
export function typedNumbers(
  text: string,
  languages: readonly string[],
): number[] {
  const byPoint = readNumber(text, ".");
  const byComma = readNumber(text, ",");
  if (byPoint === null) return byComma === null ? [] : [byComma];
  if (byComma === null || !text.includes(",")) return [byPoint];
  return languages.some(writesDecimalComma) ? [byComma] : [byPoint, byComma];
}
