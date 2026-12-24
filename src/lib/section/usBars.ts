/** ASTM A615 reinforcing bars: nominal diameter in inches by size number. */
const US_BARS: Readonly<Record<number, number>> = {
  3: 0.375,
  4: 0.5,
  5: 0.625,
  6: 0.75,
  7: 0.875,
  8: 1,
  9: 1.128,
  10: 1.27,
  11: 1.41,
  14: 1.693,
  18: 2.257,
};

/** Diameter of bar size `size` ("#8" is 8) in inches, or null for no US size. */
export const usBarInches = (size: number): number | null =>
  US_BARS[size] ?? null;

/** "#8" for a diameter in inches that is a US bar's, else null: ø16 mm is no #5. */
export function usBarName(inches: number): string | null {
  for (const [size, d] of Object.entries(US_BARS))
    if (Math.abs(inches - d) <= 1e-3 * d) return `#${size}`;
  return null;
}

/** A bar diameter typed in inches or mm, or as a US size ("#8"); NaN for neither. */
export function readBarDiameter(text: string, unit: "in" | "mm"): number {
  const size = /^#\s*(\d+)$/.exec(text.trim());
  if (!size) return Number(text.trim().replace(",", "."));
  const inches = usBarInches(Number(size[1])) ?? NaN;
  return unit === "in" ? inches : inches * 25.4;
}
