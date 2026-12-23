// A material name from a BIM file → the numbers the solver needs (SI).

export interface ResolvedMaterial {
  name: string;
  e_mod: number;
  g_mod: number;
  density: number;
  yield_stress: number;
  /** Which design check the material belongs to. */
  family: "Steel" | "Concrete" | "Timber" | "Aluminium";
  /** A class the name gave and EN 1992-1-1 Table 3.1 lists. */
  concrete?: { strength_class: string };
  /** The name gave no grade, so this one was assumed and the report says so. */
  assumed: boolean;
}

const steel = (fy: number, assumed = false): ResolvedMaterial => ({
  name: `Steel S${fy}`,
  e_mod: 210e9,
  g_mod: 81e9,
  density: 7850,
  yield_stress: fy * 1e6,
  family: "Steel",
  assumed,
});

export const TABLE_3_1: ReadonlySet<string> = new Set([
  "C12/15",
  "C16/20",
  "C20/25",
  "C25/30",
  "C30/37",
  "C35/45",
  "C40/50",
  "C45/55",
  "C50/60",
  "C55/67",
  "C60/75",
  "C70/85",
  "C80/95",
  "C90/105",
]);

// EN 1992-1-1 table 3.1: E_cm = 22 (f_cm / 10)^0.3 GPa, f_cm = f_ck + 8.
const concrete = (
  fck: number,
  fcube: number,
  assumed = false,
): ResolvedMaterial => {
  const e = 22e9 * ((fck + 8) / 10) ** 0.3;
  const cls = `C${fck}/${fcube}`;
  return {
    name: `Concrete ${cls}`,
    e_mod: e,
    g_mod: e / 2.4,
    density: 2500,
    yield_stress: fck * 1e6,
    family: "Concrete",
    // An assumed class stays out: the check then reads it off the name and says so.
    ...(!assumed && TABLE_3_1.has(cls)
      ? { concrete: { strength_class: cls } }
      : {}),
    assumed,
  };
};

// Older and non-European names for the common structural steels.
const STEEL_ALIASES: [RegExp, number][] = [
  [/\bST\s?37\b|\bFE\s?360\b|\bA\s?36\b/, 235],
  [/\bST\s?44\b|\bFE\s?430\b/, 275],
  [/\bST\s?52\b|\bFE\s?510\b|\bA\s?992\b|\bA\s?572\b|GR(ADE)?\.?\s?50\b/, 355],
];

export function resolveMaterial(raw: string | null): ResolvedMaterial {
  const name = (raw ?? "").toUpperCase();

  const grade = /\bS\s?(235|275|355|420|450|460)/.exec(name);
  if (grade) return steel(Number(grade[1]));
  for (const [pattern, fy] of STEEL_ALIASES)
    if (pattern.test(name)) return steel(fy);

  const cls = /\bC\s?(\d{2})\s?\/\s?(\d{2,3})\b/.exec(name);
  if (cls) return concrete(Number(cls[1]), Number(cls[2]));
  if (/CONCRETE|BETON|BÉTON|HORMIG/.test(name)) return concrete(30, 37, true);

  if (
    /TIMBER|WOOD|HOUT|HOLZ|BOIS|GLULAM|\bGL\s?\d\d|\bC(16|18|24)\b/.test(name)
  )
    return {
      name: "Timber C24",
      e_mod: 11e9,
      g_mod: 0.69e9,
      density: 420,
      yield_stress: 24e6,
      family: "Timber",
      assumed: !/\bC24\b/.test(name),
    };

  if (/ALU/.test(name))
    return {
      name: "Aluminium 6061-T6",
      e_mod: 69e9,
      g_mod: 26e9,
      density: 2700,
      yield_stress: 240e6,
      family: "Aluminium",
      assumed: true,
    };

  // Steel of the lowest common grade: the stiffness is right for any steel,
  // and a check made later is on the safe side.
  return steel(235, true);
}
