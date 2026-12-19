// Profile names as BIM programs write them → the spellings the section
// catalogue may know. The catalogue lookup already folds case, spaces, "×",
// "*" and a decimal comma; this covers the orderings it cannot guess.

const HOLLOW: Record<string, string> = {
  RHS: "RHS",
  SHS: "SHS",
  CHS: "CHS",
  // Dutch, German and EN 10210/10219 trade names for the same tubes.
  KOKER: "RHS",
  RRW: "RHS",
  RRK: "RHS",
  RO: "CHS",
  ROR: "CHS",
  BUIS: "CHS",
  ROHR: "CHS",
};

const trimZeros = (n: string) =>
  n.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");

/** Candidate catalogue names for a name from a BIM file, most likely first. */
export function sectionNameCandidates(raw: string): string[] {
  const key = raw
    .trim()
    .toUpperCase()
    .replace(/[\s_-]+/g, "")
    .replace(/[×*]/g, "X")
    .replace(/,/g, ".");
  if (!key) return [];
  const out = [raw.trim(), key];

  // "HE200A", "HE 200 A" → "HEA200"
  const he = /^HE(\d+)([ABM])$/.exec(key);
  if (he) out.push(`HE${he[2]}${he[1]}`);

  const tube = /^([A-Z]+)([\d.]+(?:X[\d.]+){1,2})$/.exec(key);
  if (tube && HOLLOW[tube[1]!]) {
    const dims = tube[2]!.split("X").map(trimZeros);
    const family = HOLLOW[tube[1]!]!;
    if (family === "CHS") {
      if (dims.length === 2) out.push(`CHS ${dims.join("x")}`);
    } else if (dims.length === 2) {
      // "SHS80*5": the side is written once.
      out.push(`SHS ${dims[0]}x${dims[0]}x${dims[1]}`);
    } else {
      const square = dims[0] === dims[1];
      out.push(`${square ? "SHS" : "RHS"} ${dims.join("x")}`);
      // A tube written with its short side first.
      if (!square) out.push(`RHS ${dims[1]}x${dims[0]}x${dims[2]}`);
    }
  }

  // "L100*10" → "L 100x100x10"
  const angle = /^L([\d.]+)X([\d.]+)(?:X([\d.]+))?$/.exec(key);
  if (angle) {
    const [a, b, t] = [angle[1]!, angle[2]!, angle[3]].map((v) =>
      v == null ? v : trimZeros(v),
    );
    out.push(t == null ? `L ${a}x${a}x${b}` : `L ${a}x${b}x${t}`);
  }

  return [...new Set(out)];
}

/** Families whose outline is symmetric about both axes: any roll by 180° and any mirror is the same bar. */
export function isDoublySymmetricFamily(name: string): boolean {
  return /^(IPE|HE[ABM]|UB|UC|W|HP|RHS|SHS|CHS|HSS|PIPE)(?![A-Z])/i.test(
    name.trim(),
  );
}
