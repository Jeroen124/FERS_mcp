/** Ids as "1–4, 7, 3", in the order that they are in. */
export function idRuns(ids: readonly number[]): string {
  const out: string[] = [];
  for (let i = 0; i < ids.length; ) {
    let j = i;
    while (ids[j + 1] === ids[j]! + 1) j++;
    out.push(j > i ? `${ids[i]}–${ids[j]}` : String(ids[i]));
    i = j + 1;
  }
  return out.join(", ");
}

/** Ids as "1–4, 7", from low to high; "1–4, …" where there are more than `most`. */
export const idRanges = (ids: readonly number[], most = Infinity): string => {
  const all = [...new Set(ids)].sort((a, b) => a - b);
  return idRuns(all.slice(0, most)) + (all.length > most ? ", …" : "");
};

/**
 * The ids that a list as "1–4, 7" names, in its order, and those in it that are not
 * in `known`. A range goes over the gaps between its ends. Null for another text.
 */
export function readIdRuns(
  text: string,
  known: readonly number[],
): { ids: number[]; unknown: number[] } | null {
  const parts = text
    .replace(/\s*[-–]\s*/g, "-")
    .split(/[\s,;]+/)
    .filter(Boolean);
  if (!parts.every((part) => /^\d+(-\d+)?$/.test(part))) return null;
  const ends = parts.map((part) => part.split("-").map(Number));
  const sorted = [...known].sort((a, b) => a - b);
  const has = new Set(known);
  return {
    ids: [
      ...new Set(
        ends.flatMap((of) =>
          sorted.filter((id) => id >= Math.min(...of) && id <= Math.max(...of)),
        ),
      ),
    ],
    unknown: [...new Set(ends.flat().filter((id) => !has.has(id)))],
  };
}
