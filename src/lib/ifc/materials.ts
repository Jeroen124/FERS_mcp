// A material name from a BIM file → the numbers the solver needs (SI).

export interface ResolvedMaterial {
  name: string;
  e_mod: number;
  g_mod: number;
  density: number;
  yield_stress: number;
  /** F_u of an ASTM grade, which the AISC 360 check reads. */
  ultimate_stress?: number;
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
  // EN 1993-1-1 gives S450 440 MPa.
  yield_stress: (fy === 450 ? 440 : fy) * 1e6,
  family: "Steel",
  assumed,
});

const ksi = (v: number) => Number((v * 6.894757e6).toPrecision(7));

/** The numbers of the ASTM presets in `mcp-modelBuilders`, F_y and F_u in ksi. */
const astm = (
  grade: string,
  fy: number,
  fu: number,
  assumed = false,
): ResolvedMaterial => ({
  name: `Steel ${grade}`,
  e_mod: 1.99948e11,
  g_mod: 7.722128e10,
  density: 7849.05,
  yield_stress: ksi(fy),
  ultimate_stress: ksi(fu),
  family: "Steel",
  assumed,
});

/** "A572-50", "A572M-21 Gr. 345", but not "A572-60 mm" nor "A572 / A615 Gr 60". */
const a572 = (
  fy: number,
  mpa: number,
  fu: number,
): [RegExp, ResolvedMaterial] => [
  new RegExp(
    `\\bA\\s?572M?(?:-(?!\\d+\\s?(?:[CM]M|[X×*]|TH))|(?:-\\d\\d)?[^A-Z\\d]{0,3}GR(?:ADE)?[^A-Z\\d]{0,3})(?:${fy}|${mpa})(?!\\d|/\\d)`,
  ),
  astm(`A572 Gr ${fy}`, fy, fu),
];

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

// Older and non-European names for the common structural steels. The weakest
// come first, for "A36/A572 Gr 50".
const STEEL_ALIASES: [RegExp, ResolvedMaterial][] = [
  [/\bST\s?37\b|\bFE\s?360\b/, steel(235)],
  [/\bA\s?36\b/, astm("A36", 36, 58)],
  [/\bST\s?44\b|\bFE\s?430\b/, steel(275)],
  a572(42, 290, 60),
  [/\bA\s?992(M|FY\s?50)?\b/, astm("A992", 50, 65)],
  [/GR(ADE)?\.?\s?50\b/, astm("A572 Gr 50", 50, 65)],
  a572(50, 345, 65),
  [/\bST\s?52\b|\bFE\s?510\b/, steel(355)],
  a572(55, 380, 70),
  a572(60, 415, 75),
  a572(65, 450, 80),
  // Without its grade
  [/\bA\s?572M?\b/, astm("A572 Gr 42", 42, 60, true)],
];
/** The "Grade 50" of a concrete. */
const CONCRETE_50 =
  /^((REINFORCED|PRECAST)\W+)?(CONCRETE|BETON|BÉTON|HORMIG[OÓ]N)\W{0,3}GR(ADE)?\.?\s?50\b/;

export function resolveMaterial(raw: string | null): ResolvedMaterial {
  const name = (raw ?? "").toUpperCase();

  const grade = /\bS\s?(235|275|355|420|450|460)(\s?GD)?/.exec(name);
  // EN 1993-1-3 gives S450GD 450 MPa.
  if (grade?.[1] === "450" && grade[2])
    return { ...steel(450), name: "Steel S450GD", yield_stress: 450e6 };
  if (grade) return steel(Number(grade[1]));
  if (CONCRETE_50.test(name)) return concrete(30, 37, true);
  for (const [pattern, known] of STEEL_ALIASES)
    if (pattern.test(name)) return known;

  const cls = /\bC\s?(\d{2})\s?\/\s?(\d{2,3})\b/.exec(name);
  if (cls) return concrete(Number(cls[1]), Number(cls[2]));
  if (
    /CONCRETE|BETON|BÉTON|HORMIG|^(CONCRETO|BET[AÃ]O|CALCESTRUZZO)/.test(name)
  )
    return concrete(30, 37, true);

  if (
    !/STEEL|STAHL|STAAL|ACIER/.test(name) &&
    /TIMBER|WOOD|HOUT|HOLZ|BOIS|GLULAM|\bGL\s?\d\d|\bC(16|18|24)\b|\b(PINE|SPRUCE|FIR|LARCH|CEDAR|OAK|BEECH)\b/.test(
      name,
    )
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

  // "6061-T6" is a whole material name in a CAD file.
  if (/ALU|\b[67]\d{3}\s?-?\s?T\d/.test(name))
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
