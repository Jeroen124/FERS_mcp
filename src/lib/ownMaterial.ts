import { TABLE_3_1 } from "~/lib/ifc/materials";
import { STEEL_NAME } from "~/lib/steelModulus";
import type { MaterialFamily } from "~/types";

/** A material by the caller's own values: E in GPa, density in kg/m³, f_y in MPa. */
export interface OwnValues {
  name: string;
  e?: number;
  density?: number;
  fy?: number;
}

type Numbers = Omit<OwnValues, "name">;

export interface Strength {
  /** "S275", "C60/75", "GL32h". */
  grade?: string;
  /** f_y, f_ck or f_m,k in MPa. */
  mpa?: number;
  /**
   * In the notation of its code, or beside the word for its family. Only this
   * may raise what the tool fills in: "Grade 60" is of the bars, 40 MPa a cube's.
   */
  exact?: boolean;
  /** It may be a label, as the C45 of a column. */
  doubtful?: boolean;
  /** Of what the material stands on or under. */
  beside?: boolean;
  /** The cylinder strength of each cube or mean strength in the name. */
  cylinders?: Map<number, number>;
}

export type MaterialKind = Strength & { family: MaterialFamily };

const CONCRETE =
  "b[eé]ton(?!st)|bet[aã]o|concret|hormig|calcestruzzo|cemento armato|\\bRCC\\b|[żz]elbet|бетон|混凝土|コンクリート|콘크리트";
const STEEL = "steel|staal|stahl|stål|\\bstal|acier|acero|acciaio|aço";
const TIMBER =
  "timber|\\bwood(?:en)?\\b|(?:soft|hard|ply)wood|holz|hout\\b|\\bbois\\b|madera|madeira|\\blegno|drewn|glulam|kerto|baubuche|\\b(?:clt|lvl|kvh|bsh|spruce|pine|oak|larch|fir|douglas|fichte|kiefer|eiche|vuren|grenen|eiken|sapin|pino|abete|azob[eé])(?![a-z])";

const CLASS = /\b([LR]?)C ?(8|[1-9]\d) ?[/-] ?(9|\d{2,3})\b/gi;
const GLULAM = /\bGL[ -]?(\d\d) ?([hc])\b|\bGL([23]\d)\b/gi;

const SAID: [MaterialFamily, RegExp][] = [
  ["Steel", STEEL_NAME],
  ["Concrete", new RegExp(`${CONCRETE}|\\bRC\\b`, "i")],
  ["Concrete", new RegExp(CLASS, "i")],
  ["Timber", new RegExp(TIMBER, "i")],
  // "Wall GL24" stands on a grid line.
  ["Timber", /\bGL[ -]?\d\d ?[hc]\b|^GL ?\d\d$/i],
  [
    "Aluminium",
    /al+um[ií]n|\balu\b|\b[5-7]\d{3}[A-Z]?[- ]?[TH]\d|\bAW[- ]?\d{4}/i,
  ],
];

/** What no design check here reads. */
const OTHER =
  /\b([CG]?FRP|GRP|[CG]FK|cmu|pvc|hdpe|pmma)\b|fib(er|re).?glass|\bglass?\b|acryl|epoxy|ma[cçs]on|\bbrick|blockwork|metselwerk|mauerwerk|mampost|muratura|(bak|zand|natuur)steen|sandstein|\b(sand|lime|natural )?stone\b|granit|marble/i;
const STONE = /stone|steen|stein|granit|marble/i;
/** What has a steel's E or weight, and is none; but "copper-bearing steel" is. */
const NEAR_STEEL =
  /(?:\b(cast|ductile|wrought|nodular) iron|(giet|smeed)ijzer|gusseisen|pudd|\bGJ[LMNS]\b|\bGG[GL]?[- ]?\d\d|\b(fonte|ghisa|copper|brass|bronze|kupfer|koper|messing|titanium|tungsten|invar|monel)\b|hierro (?:fundid|d[uú]ctil)|fundici|nickel|inconel|carbodur|\bCF(RP|K)\b|carbon.?(fib|lam|strip)|kohle(nstoff)?fas|koolstofve|fib(re|ra)s? (de |d[ei] )?carbon)(?![- ](?:\w+[- ])?steel)/i;

/** From here a name tells of a neighbour: "Slab on S275 beams". */
const BESIDE =
  /\s(?:on(?! grade| ground| site)|under(?:neath)?|over|above|below|beneath|beside|behind|without|op|onder|boven|naast|achter|zonder|auf|unter|über|neben|hinter|ohne|sur(?! place)|sous|sans|sobre|bajo|sin|su|sotto|senza|sob)\s/i;
const SLAB =
  /slab|deck|floor|wall|raft|footing|topping|vloer|wand|platte|dalle|\bmur|losa|forjado|solett|laje/i;
/**
 * A storey, or the ground: "dem 1. OG", "2nd floor", "level B1", "soil". A bare
 * "floor" or an "RC floor" may be a part with a class of its own.
 */
const STOREY = new RegExp(
  "^(?:(?:the|de[mnrs]?|die|das|het|l[aeo]s?|el|il|al)\\s)?(?!(?:floor|piso)(?! ?\\d{1,2}(?!\\d)| t[ée]rreo))" +
    "(?:\\d{1,2}(?:\\.|[ºª°]|st|nd|rd|th|e|er|[eè]me|ste|de)?\\s?|(?:first|second|third|(?:four|fif|six|seven|eigh|nin|ten)th)\\s)?(?:" +
    [
      "(?:(?:ground|top|parking|roof) )?(?:floor|level|storey)|basement|cellar|garage|ground|grade(?! ?\\d)|soil",
      "[BDEKOTU]G|\\w*gescho(?:ss|ß)|ebene|keller|tiefgarage|erdreich|baugrund",
      "begane ?grond|verdieping|kelder|zand",
      "RDC|rez-de-chauss[ée]e|[ée]tage|sous-sol|terre-plein",
      "PB|planta(?: baja)?|piso(?: t[ée]rreo)?|s[óo]tano|terreno|suelo|piano(?: terra)?",
    ].join("|") +
    // "level B1", but not the C of "C 25/30".
    ")(?: ?(?:\\d{1,2}|[A-Z]\\d?)(?! ?[\\d/]))?(?![\\p{L}\\d])",
  "iu",
);
const anyWord = (list: string) =>
  new RegExp(`(?:^|[^\\p{L}\\d])(?:${list})(?![\\p{L}\\d])`, "giu");
const OF_CONCRETE =
  "(?:stahl|ort|spann)?beton|concrete|béton|hormig[oó]n|concreto|bet[aã]o|calcestruzzo|cemento|RC|BA|WU|reinforced|arm(?:ée?|ad[oa]|at[oa])|gewapende?|d[ei]|[ei][mn]|thick|dick|dik|(?:[dht] ?= ?)?\\d+(?:[.,]\\d)? ?[cm]m";
const SLAB_NOUN =
  "slabs?|raft|footings?|foundation|(?:(?:stahl|ort)?beton|geschoss|flach|keller)?decken?|(?:(?:stahl)?beton|boden|fundament)platte|fundamente?|(?:beton|verdiepings)?vloer|fundering(?:splaat)?|dalle|plancher|radier|losa|forjado|zapata|laje|sapata|solaio|soletta|platea";
const A_SLAB = new RegExp(SLAB_NOUN, "i");
/** The words of a plain slab: "200 mm RC slab", "Losa de hormigón armado". */
const OF_A_SLAB = anyWord(
  `${SLAB_NOUN}|${OF_CONCRETE}|flat|floor|ground|roof|suspended`,
);
/** Its class behind the storey. That of "sous-sol en béton C25/30" may be the storey's. */
const ITS_CLASS =
  /^(?:\W*[^\w\s](?:.*[^\p{L}\d])?|\s*(?:(?:grade|class|klasse)\s)?)(?:[LR]?C ?\d\d?|(?:H[AMP]?|[BMN])[ -]?\d\d)(?!\d)/iu;
/** "HA-25, XC1, h = 20 cm" */
const OF_ITS_CLASS = anyWord(
  `${OF_CONCRETE}|grade|class|klasse|(?:H[AMP]?|[BCMN])[ -]?\\d\\d|X[ACDFMS]\\d?`,
);
/** "Stahlplatte", "Steel tank wall", but not "Steel deck slab" or "Steel mesh". */
const STEEL_FIRST = new RegExp(
  `^(?:orthotrop\\w* )?(?:${STEEL})(?!.*(?:slab|floor|vloer)|[- ]?\\w*(?:inf|bew|arm|mesh|fib|comp|verb))`,
  "i",
);
/** "Stahlbeton", steel-reinforced concrete and steel fibres are no steel. */
const STEEL_IN =
  /(?:stahl|staal|stål|steel)(?=[ -]?(?:b[eé]ton|faser|vezel|fib|reinforced concrete))/gi;
/** "Grid A36" */
const GRID = /\b(?:grid(?:line)?|axis|achse|stramien)s? ?[A-Z]{0,2}[- ]?\d+/gi;
/** Bars, and a concrete's design strengths, which its name may give. */
const REBAR =
  /\bB ?[45]\d\d\w*|\bB?St ?\d{3}( ?S)?\b|\bFe[BE]? ?[45]\d\d\w?\b|\bS ?(220|400|500)\w?\b|\bGr(?:ade|\.)? ?\d{2,3}\w?(?=\W+(?:re-?)?(?:bar|inf|steel))|\b(?:re-?bars?|reinforcement) (?:Gr(?:ade|\.)? ?)?\d{2,3}\b|\bf ?(?:y[kd]?|cd|ct\w*|bd)\b\W{0,3}\d+(?:[.,]\d+)?/gi;

/** Not a section: "S460x104". */
const STEEL_GRADE =
  /\b[SQ][ -]?(1[89]\d|[2-9]\d\d)(?!\d| ?[x×*] ?\d)([a-z]?)/gi;
/** Before it a number is a size, a force or a slope, but not in "C25 cover 35 mm". */
const SIZE =
  /^ ?(?:(?:[cm]?m|[CM]M|kNm?|thk|thick|cover(?![ =:]{0,3}\d))\b|[x×*%°])/;
/** Two digits are ksi. */
const YIELD =
  /(?:\bf ?y[kd]?|yield(?: (?:strength|stress|point))?(?: of)?|streckgrenze|(?:vloei|rek)grens|l[ií]mite (?:d.|de )?[eé]l[aá]sti\w*|snervamento|escoamento|\bYSt|\bR ?(?:eH?|p0[.,]2))\W{0,3}(\d{2,3})(?![.\d])/gi;
/** Maybe an f_u, and over 355 mostly one. */
const SOME_STRENGTH =
  /(?:^|[^\d.,])(?:(1[89]\d|2\d\d|3[0-5]\d) ?(?:MPa|N\/mm)|([34]\d|50) ?ksi)|\bGr(?:ade|\.)? ?(2\d[05]|3[0-5][05])/gi;
const TENSILE =
  /\b(?:f ?u[kt]?|R ?m|uts|ultimate|tensile|zugfestigkeit|treksterkte)\b[^\d]{0,12}\d+(?: ?(?:ksi|MPa|N\/mm))?|\d+ ?(?:ksi|MPa|N\/mm\S*)\W{0,2}(?:tensile|ultimate|uts|f ?u)\b/gi;
/**
 * The standards whose grade is f_y in ksi: that of A516 Gr 70 is its f_u, and
 * the 94 of "A572/A572M-94 Gr 50" is a year.
 */
const GRADE_IN_KSI =
  /\bA[- ]?(529|572|588|607|615|653|656|706|709|715|792|871|913|945|10(?:08|11|35|39|43|65|66))(?:\/A\d+)?M?(?:-[0-27-9]\d\w?)?\b\W{0,2}(?:(?:SS|HSLAS|HPS)\W?)?(?:Gr(?:ade|au|ado|\.)?\W{0,2})?(3[0367]|4[0256]|5[057]|6[05]|7[05]|80)(?![\d.]| min\b)/gi;
const KSI = 6.89476;
const NAMED_STEEL: [RegExp, string, number][] = [
  [
    /\b[RU]?St ?37|(?:\b[SC]t|Ст) ?3(?!\d)|\bFe ?37|\bFe ?360|\bFeE ?235/i,
    "S235",
    235,
  ],
  [/\b[RU]?St ?44|\bFe ?44|\bFe ?430|\bFeE ?275/i, "S275", 275],
  [/\b[RU]?St ?52|\bFe ?52|\bFe ?510|\bFeE ?355/i, "S355", 355],
  [/\bA[- ]?36\b/, "A36", 36 * KSI],
  [/\bA[- ]?992\b/, "A992", 50 * KSI],
];
/** Low steels whose name gives f_y in no number. */
const LOW_STEEL: [RegExp, number][] = [
  // The lowest of EN 1993-1-4 Table 2.1.
  [
    /stainless|inox|edelstahl|\brvs\b|\b1\.4\d{3}|\bX\d+Cr|\b(AISI|SUS|SS) ?3\d\d(?!\d)/i,
    175,
  ],
  [/\bSt ?33\b|\bFe ?310\b|\b1\.0035\b/i, 185],
  [/\b(SAE|AISI) ?10[12]\d\b|\bA ?28[35]\b/i, 205],
];
/** Numbers that are no grade: sections, sizes, standards, an E or a year. */
const NO_GRADE =
  /\b(?:I[NP][EN]?|H[A-Z]{0,2}|U[A-Z]{0,2}|[RSC]HS|PFC|MC|PL|[LWZ]) ?\d[\d.xX×*/-]*|\b(?:EN|DIN|ISO|NEN) ?\d[\d-]*|\b[SQ] ?\d[\d.xX×* /-]*\w?|\b[BCDFM] ?\d\d\b|\bE ?=? ?2[01]\d(?:[., ]?\d{3})?|\b20\d\d\b|\d[\d.]* ?(?:mm|kg|GPa|[xX×*])[\d.]*|\b[dt] ?=? ?\d+/g;
/** "Hall 12", but not "Baustahl 37", "strength 240", "Existing 20#" nor "Werkstoff 1.0038". */
const LABEL =
  /\b([A-Za-z][a-zäöüß]{2,}) (?!1\.\d{4})\d+(?:[-.x×*]\d+)*\b(?! ?(?:MPa|N\/mm|#))/g;
/** The bars of what stands before them: "Concrete column, steel rebar". */
const STEEL_OF_BARS = new RegExp(
  `(?:${STEEL})(?= ?(?:re-?bar|reinforcement))`,
  "gi",
);
/** More words for a family, which only keep `onlyGuessed` from asking. */
const SAYS_SO: Partial<Record<MaterialFamily, RegExp>> = {
  Steel: /\bstal|stähl|\bo[tțţ]el|\bocel|çelik|teräs|стал|钢|鋼|m[eé]t[aá]a?l/i,
  Aluminium: /\balu/i,
  Timber:
    /houten|wood|lumber|laminated|lamell|glu-lam|\blemn|teak|cedar|beech|buche\b|lärche|chêne|\broble/i,
};
const OF_A_GRADE =
  /^(?:grade|class|type|acier|acero|acciaio|strength|yield|.*(?:steel|staal|stahl|grens|grenze|sterkte|festigkeit))$/i;

/** A strength with a unit, or behind a cylinder's sign: "f'c 280", "fc28 = 25". */
const MEASURED =
  /(\bf ?(?:['’]c|ck|c(?:28(?=\W)|['’])?)\W{0,3})?(\d+(?:[.,]\d+)*)[ -]?(psi|ksi|MPa|N\/mm|kgf?\/cm|ksc)?/gi;
/** What is put on or in a concrete, but not its "compressive strength". */
const PRESSURE =
  /^[²^2 ]*(?:\w+ )?(?:load|last|belast|pressure|druck(?!f)|druk(?!s)|grout|mortar|prestress)/i;
const MEAN =
  "\\bf ?cm\\b|\\bmean\\b|average|mittler|gemiddeld|moyen|\\bmedi[ao]\\b";
const STRESS = "\\d+(?:[.,]\\d+)? ?(?:MPa|N\\/|[pk]si|kg)";
const MEAN_OF = new RegExp(`(?:${MEAN})(?:(?!${STRESS}).){0,40}$`, "i");
/** "40 MPa (mean, 28 days)", but not the 30 of "fck = 30 MPa, fcm = 38 MPa". */
const OF_MEAN = new RegExp(
  `^\\W{0,3}(?:${MEAN})(?![ =:]{0,3}(?!28[ -]?d)\\d\\d(?![\\d/])|[^\\d,;)]{0,25}${STRESS})`,
  "i",
);
/** "E = 20.000 N/mm²" */
const MODULUS = /\bE(?:cm?|-?mod\w*)?\W{0,4}$/i;
/** Marks of a cube strength, and the codes and bars beside which a C40 is one. */
const CUBE =
  /c[uú]b(?!ier)|kub|w[uü]rfel|\bRck(?![a-z])|\bf ?cu(?![a-z])|混凝土|砼|\bGB(?!-?\d{1,3}\b| \d\b|[a-z])|\bJTG|\bHRB|\b(?:BS|IS|CP|MS)\W{0,2}(?:8110|456|1343|65|110|1195)\b|\bFe ?(?:415|500)|\bHK\b|hong kong/i;
/** The least a cylinder has of it. */
const OF_CUBE = 0.74;
/** Over 55 a "Grade" is that of the bars, an M24 is a bolt and "RC 700" a depth. */
const SHORT_CONCRETE =
  /\b(C|c(?=\d)|N|H[AMP]?)[ -]?(\d\d)\b|\b([BK]|M(?=\W{0,3}\d[05])|RC(?=\d\d\b(?! ?(?:[/-]|MPa|N\/mm|ft|in\b)))|R[Cc][Kk]|f ?cu|(?:f ?ck\W?)?[Cc]ube(?: strength)?)[^\w)]{0,3}(\d\d)0?\b|\b([Gg]r(?:ade|\.)?)\W{0,3}([1-5]\d)\b/g;
/** The cube strengths of the classes that Table 3.1 leaves out. */
const SIDES: Record<number, number> = { 28: 35, 32: 40 };
const SHORT_TIMBER =
  /\b(C[ -]?|D[ -]?|[cd])(1[468]|2[0247]|[3-7][05]|80)\b(?!\/)/g;

const is = (v: number | undefined, lo: number, hi = Infinity) =>
  v !== undefined && v >= lo && v <= hi;
/** The same, or not given. */
const may = (v: number | undefined, lo: number, hi = Infinity) =>
  v === undefined || is(v, lo, hi);

/** Whether a material with these numbers can be of this family. */
function fits(family: MaterialFamily, { e, density, fy }: Numbers): boolean {
  const heavy = may(density, 7000);
  // Over a steel's E, or at it beside another density, it is a stiff dummy's.
  const gpa = is(e, 250) || (is(e, 150) && !heavy) ? undefined : e;
  // Beside an E it may be that of the bars.
  const metal = e === undefined && is(fy, 150);
  switch (family) {
    case "Steel":
      return (
        heavy && (may(gpa, 150) || (is(gpa, 60) && is(density, 7700, 8100)))
      );
    case "Aluminium":
      return may(density, 2500, 3000) && may(gpa, 40, 80);
    case "Concrete":
      return (
        !metal &&
        may(density, 800, 5000) &&
        may(gpa, 1, is(density, 800, 2650) ? Infinity : 60)
      );
    case "Timber":
      return !metal && may(density, 200, 1300) && may(gpa, 0.2, 25);
    default:
      return false;
  }
}

/** What E and density leave no doubt of. */
function byNumbers({ e, density }: Numbers): MaterialFamily | undefined {
  // A concrete as light as a hardwood has less than 10 GPa.
  if (is(e, 7, 25) && is(density, 300, is(e, 10) ? 1100 : 750)) return "Timber";
  return is(e, 20, 45) && is(density, 2200, 2600) ? "Concrete" : undefined;
}

/** The families a name gives, in its order. */
const familiesIn = (name: string) =>
  SAID.map(([family, re]) => ({ family, at: name.search(re) }))
    .filter(({ at }) => at >= 0)
    .sort((a, b) => a.at - b.at);

/** The family of a material, or null where only its E would tell. */
function familyOf(
  name: string,
  numbers: Numbers,
  tool: MaterialFamily,
): MaterialFamily | null {
  const { e, density } = numbers;
  const [own = "", beside = ""] = name.split(BESIDE);
  const named = familiesIn(own);
  const said = named.map(({ family }) => family);
  const steel = said.includes("Steel");
  const sure = byNumbers(numbers);
  const near = own.search(NEAR_STEEL);
  // "CFRP strips", but not "Timber C24 with CFRP strips".
  if (near >= 0 && !sure && near < (named[0]?.at ?? Infinity)) return "Other";
  // Also a lintel in brickwork or a girder in Wood Street.
  if (is(e, 150, 250) && (steel || is(density, 7000))) return "Steel";
  if (e === undefined && is(density, 7700, 8100)) return "Steel";
  const other = !said.length && OTHER.test(own);
  // Also under water.
  const alone = !said.length && !other && is(density, 6000);
  if (tool === "Steel" && is(e, 190, 215) && (density === undefined || alone))
    return "Steel";
  // A slab in Brick Lane is concrete by its numbers, but so is natural stone.
  if (other && (sure !== "Concrete" || tool !== sure || STONE.test(own)))
    return "Other";

  // Hot steel and cables too.
  const only = steel && said.length === 1 && may(density, 7000);
  // "Slab, S275 deck"
  const slab =
    tool === "Concrete" &&
    SLAB.test(own) &&
    !(said.length === 1 && STEEL_FIRST.test(own));
  // A concrete's yield stress is that of its bars, but not in a steel tube.
  const fy = steel ? numbers.fy : undefined;
  const can = said.find((family) =>
    family !== "Steel"
      ? fits(family, { e, density, fy })
      : e === undefined
        ? may(density, 6000) && !slab
        : fits(family, { e, density }) ||
          (only && (e >= 60 || density !== undefined)),
  );
  if (can) return can;
  // A slab named beside S275 beams is no steel for it.
  if (
    e === undefined &&
    tool !== "Concrete" &&
    !said.length &&
    familiesIn(beside).some(({ family }) => family === tool)
  )
    return null;
  if (sure) return sure;
  // A study may give a concrete ten times its E, but a steel no tenth.
  const like =
    !said.length || tool === "Concrete" || (tool === "Timber" && is(e, 7, 20));
  if (said.includes(tool) ? tool !== "Steel" : like && fits(tool, numbers))
    return tool;
  // Not a stiffened concrete.
  return !said.includes("Concrete") && fits("Steel", numbers)
    ? "Steel"
    : "Other";
}

/** "C24" and "D70" are timber and "C30" is concrete, if their numbers can be. */
function familyOfClass(
  name: string,
  numbers: Numbers,
  tool: MaterialFamily,
): MaterialFamily | undefined {
  const hardwood = /^D ?\d\d$/i.test(name);
  if (hardwood ? numbers.e === undefined : !/^C ?\d\d$/i.test(name))
    return undefined;
  const families: MaterialFamily[] = ["Concrete", "Timber"];
  if (
    hardwood ||
    tool === "Timber" ||
    /1[468]|2[247]/.test(name) ||
    (tool !== "Concrete" && is(numbers.e, 7, 20))
  )
    families.reverse();
  return families.find((family) => fits(family, numbers));
}

/** The lowest of what a name gives, in doubt where nothing in it is sure. */
function lowest(found: Strength[]): Strength {
  if (!found.length) return {};
  const mpa = Math.min(...found.map((f) => f.mpa!));
  const same = found.filter((f) => f.mpa === mpa);
  return {
    grade: same.find((f) => f.grade)?.grade,
    mpa,
    exact: same.some((f) => f.exact),
    doubtful: found.every((f) => f.doubtful),
  };
}

const behind = (m: RegExpMatchArray) => m.input!.slice(m.index! + m[0].length);

/** Short grades: exact beside the plain word for their family, or else in doubt. */
function gradesIn(name: string, grade: RegExp, family: string) {
  const by = "\\W*(?:(?:grade|class|klasse|type)\\W*)?";
  const before = new RegExp(`(?:${family})([a-zéó]*)${by}$`, "i");
  const after = new RegExp(`^${by}(?:${family})`, "i");
  return [...name.matchAll(grade)].flatMap((m) => {
    const left = name.slice(0, m.index);
    const right = behind(m);
    // The n of "hormigón 50 cm", or a cover: "C 45 mm", "cover C45".
    if (/[À-ɏ]$|(?:^|[^\dm\s])\s*cover\W*$/i.test(left) || SIZE.test(right))
      return [];
    const word = before.exec(left);
    const exact =
      (m[0] === name && !/^gr/i.test(name)) ||
      // Not "Column C45, concrete".
      (after.test(right) && !(left && /^ ?,/.test(right))) ||
      // "Beton C45", but a "Betonwand C45" may be the 45th.
      (word !== null && word[1]!.length < 3);
    return [{ m, exact, doubtful: !exact && !word }];
  });
}

function steelInName(name: string): Strength {
  const found: Strength[] = [];
  for (const { m, ...sure } of gradesIn(name, STEEL_GRADE, STEEL)) {
    const [whole, digits, suffix] = m;
    // EN 1993-1-1 gives S450 440 MPa; S450GD is of EN 1993-1-3.
    const mpa = digits === "450" && !/g/i.test(suffix!) ? 440 : Number(digits);
    // "Column S401" is a label, and "Storey S250" may be one.
    if (mpa % 5) continue;
    const exact =
      !!suffix ||
      /^Q|235|275|355/i.test(whole) ||
      (sure.exact && /[4-9][2569]0|[57]00/.test(digits!));
    found.push({ grade: `S${digits}`, mpa, exact, doubtful: !exact });
  }
  const read = (text: string, pattern: RegExp, exact: boolean) => {
    for (const m of text.matchAll(pattern)) {
      const n = m.slice(1).find(Boolean)!;
      const ksi = n.length < 3;
      found.push({
        ...(ksi ? {} : { grade: `S${n}` }),
        mpa: Number(n) * (ksi ? KSI : 1),
        exact: exact || /235|275|355/.test(n),
      });
    }
  };
  read(name, YIELD, true);
  read(name.replace(TENSILE, " "), SOME_STRENGTH, false);
  for (const m of name.matchAll(GRADE_IN_KSI))
    if (!SIZE.test(behind(m)))
      found.push({
        grade: `A${m[1]} Gr ${m[2]}`,
        mpa: Number(m[2]) * KSI,
        exact: true,
      });
  for (const [re, grade, mpa] of NAMED_STEEL)
    if (re.test(name)) found.push({ grade, mpa, exact: true });
  if (found.length) return lowest(found);

  const low = LOW_STEEL.find(([re]) => re.test(name));
  if (low) return { mpa: low[1], doubtful: true };
  // Any number left is a grade not known here: "SM490", "1.0577".
  const rest = name
    .replace(NO_GRADE, " ")
    .replace(LABEL, (all, word: string) => (OF_A_GRADE.test(word) ? all : " "));
  return /\d\d/.test(rest) || /mild/i.test(name)
    ? { mpa: 235, doubtful: true }
    : {};
}

/** In MPa; without a unit its size tells: 28, 280 kg/cm², 4000 psi, 4 ksi. */
function concreteMpa(digits: string, unit = ""): number {
  const n = Number(digits.replace(/,(?=\d{3})/g, "").replace(",", "."));
  if (/^psi/i.test(unit) || (!unit && n >= 1000)) return (n * KSI) / 1000;
  if (/^ksi/i.test(unit) || (!unit && n < 10)) return n * KSI;
  return /^k/i.test(unit) || (!unit && n >= 100) ? n * 0.0980665 : n;
}

function concreteInName(name: string, marked: boolean): Strength {
  const found: Strength[] = [];
  const cubes: { n: number; sure?: Strength }[] = [];
  const cylinders = new Map<number, number>();
  /** The numbers of its classes, cylinder and cube. */
  const known: number[] = [];

  for (const [, prefix, cylinder, side] of name.matchAll(CLASS)) {
    const mpa = Number(cylinder);
    const ratio = Number(side) / mpa;
    const light = /L/i.test(prefix ?? "");
    // Not the axes 12 to 13, nor a wall of 300.
    if (ratio > 1.3 || (!light && ratio < 1.15)) continue;
    const grade = light ? `LC${cylinder}/${side}` : listed(mpa);
    found.push({ grade, mpa, exact: true });
    known.push(mpa, Number(side));
    cylinders.set(Number(side), mpa);
  }

  const short = gradesIn(name, SHORT_CONCRETE, CONCRETE).map(
    ({ m, ...sure }) => {
      const [letter, n] = m.slice(1).filter(Boolean) as [string, string];
      // "C40/20" is a cube's, with stones of 20 mm.
      const mix = /^ ?\/ ?(?:10|14|20)\b/.test(behind(m));
      return { letter, n: Number(n), mix, sure };
    },
  );
  for (const { letter, n } of short)
    if (/^[Rf]|cube/i.test(letter)) cubes.push({ n });

  for (const m of name.matchAll(MEASURED)) {
    const [, sign = "", digits, unit = ""] = m;
    const left = name.slice(0, m.index);
    const right = behind(m);
    const mpa = digits4(concreteMpa(digits!, unit));
    if (!(sign || unit) || !is(mpa, 5, 200)) continue;
    if (PRESSURE.test(right) || MODULUS.test(left)) continue;
    if (MEAN_OF.test(left) || OF_MEAN.test(right)) {
      // f_cm is f_ck + 8.
      const f_ck = digits4(Math.max(mpa - 8, 0.6 * mpa));
      found.push({ mpa: f_ck });
      cylinders.set(mpa, f_ck);
    } else if (/['’]/.test(sign) && !/^\W*c[uú]b\D*$/i.test(right))
      found.push({ mpa, exact: true });
    // The 40 MPa of an M40 too.
    else if (marked || short.some((s) => /[BMK]/.test(s.letter) && s.n === mpa))
      cubes.push({ n: mpa });
    else found.push({ mpa, exact: /ck/i.test(sign) || /psi|ksi/i.test(unit) });
  }

  const certain = found.some(({ exact }) => exact);
  for (const { letter, n, mix, sure } of short) {
    if (!/^c$/i.test(letter) || known.includes(n)) continue;
    const grade = listed(n);
    const side = Number(grade?.split("/")[1] ?? SIDES[n]);
    // "Column C12" is a label.
    if (sure.doubtful && !marked && !mix && n < 16) continue;
    cylinders.set(side, n);
    // The C30 of "C30, cube strength 37" is a cylinder's. Beside its own code a
    // C40 is no label, and left out the check of EN 1992-1-1 would read C40/50.
    if (mix || (marked && !cubes.some((c) => c.n === side)))
      cubes.push({ n, sure: { ...sure, doubtful: !marked && sure.doubtful } });
    else {
      found.push({ ...sure, grade, mpa: n });
      known.push(n, side);
    }
  }

  for (const { letter, n, sure } of short) {
    if (/^[cRf]|cube/i.test(letter)) continue;
    const direct = /^[HN]/.test(letter);
    // So is the "beam B20", and any beside a class such as C30/37.
    const least = letter === "M" ? 20 : direct ? 16 : 22;
    if (sure.doubtful && (certain || n < least)) continue;
    if (!direct)
      cubes.push({
        n,
        sure: { ...sure, exact: sure.exact && !/^g/i.test(letter) },
      });
    else if (/^H./.test(letter)) found.push({ mpa: n, exact: true });
    else found.push({ ...sure, mpa: n, exact: sure.exact && letter === "N" });
  }

  for (const { n, sure } of cubes) {
    if (known.includes(n)) continue;
    const mpa = digits4(n * OF_CUBE);
    found.push({ ...sure, mpa });
    cylinders.set(n, mpa);
  }
  return { ...lowest(found), cylinders };
}

/** The class of EN 1992-1-1 Table 3.1, the only ones its check knows. */
const listed = (cylinder: number) =>
  [...TABLE_3_1].find((c) => c.startsWith(`C${cylinder}/`));

/**
 * What the checks of EN 1992 and EN 1995 take from the name of a material that is
 * stored without a strength: its first word that is a class. "C40/60" is none.
 */
export function classInName(name: string, family: MaterialFamily) {
  const words = name.toUpperCase().split(/[^A-Z\d/]+/);
  if (family === "Concrete")
    return words
      .map((w) => [...TABLE_3_1].find((c) => [c, c.split("/")[0]].includes(w)))
      .find(Boolean);
  if (family === "Timber")
    return words
      .flatMap((w) => w.split("/"))
      .find((w) => /^(?:[CD]\d\d|GL\d\d[HC])$/.test(w))
      ?.replace(/[HC]$/, (layup) => layup.toLowerCase());
}
const digits4 = (v: number) => Number(v.toPrecision(4));

function timberInName(name: string): Strength {
  const found = [...name.matchAll(GLULAM)].map(
    ([, digits, layup = "c", bare = digits]): Strength => ({
      grade: `GL${bare}${layup.toLowerCase()}`,
      mpa: Number(bare),
      exact: true,
    }),
  );
  for (const { m, ...sure } of gradesIn(name, SHORT_TIMBER, TIMBER))
    found.push({
      ...sure,
      grade: `${m[1]![0]!.toUpperCase()}${m[2]}`,
      mpa: Number(m[2]),
    });
  return lowest(found);
}

function strengthIn(name: string, family: MaterialFamily): Strength {
  switch (family) {
    case "Steel":
      return steelInName(name);
    case "Concrete":
      return concreteInName(withoutBars(name), CUBE.test(name));
    case "Timber":
      return timberInName(name);
    case "Aluminium":
      if (/6061(?![- ]?T[1-5])/.test(name))
        return { grade: "Aluminium 6061", mpa: 240, exact: true };
      return /\d{4}/.test(name) ? { mpa: 0, doubtful: true } : {};
    default:
      return {};
  }
}

/** The strength a name gives a material of this family, a neighbour's in doubt. */
export function strengthInName(name: string, family: MaterialFamily): Strength {
  const [own = "", ...beside] = plain(name).split(BESIDE);
  const said = strengthIn(own.trim(), family);
  if (said.mpa !== undefined || !beside.length) return said;
  const { grade, mpa = 0 } = strengthIn(beside.join(" "), family);
  return mpa >= 16 ? { grade, mpa, doubtful: true, beside: true } : said;
}

/** Whether a text says nothing but what these read. */
const saysOnly = (text: string, ...known: RegExp[]) =>
  !/[\p{L}\d]/u.test(known.reduce((left, re) => left.replace(re, " "), text));

/**
 * "Decke, C25/30" for "Decke über EG, C25/30": a storey has no class of its own.
 * Only in the name of a plain slab: beside any other word, as in "Unterzug Decke
 * über EG, C25/30", the class may be of another part.
 */
function withoutStorey(name: string): string {
  const [part = "", beside = "", ...more] = name.split(BESIDE);
  const storey = STOREY.exec(beside)?.[0];
  if (!storey || more.length) return name;
  const rest = beside.slice(storey.length);
  const plainSlab = A_SLAB.test(part) && saysOnly(part, OF_A_SLAB);
  const itsClass =
    ITS_CLASS.test(rest) && saysOnly(rest, REBAR, CLASS, OF_ITS_CLASS);
  return plainSlab && itsClass ? part + rest : name;
}

const plain = (name: string) =>
  withoutStorey(
    name
      // On a name of any length the patterns above would take time by its square.
      .slice(0, 200)
      .replace(/_/g, " ")
      // The Cyrillic letters of "В25" and "М300".
      .replace(/[ВМС](?= ?\d)/g, (c) => "BMC"["ВМС".indexOf(c)]!)
      .replace(GRID, " ")
      .trim(),
  );
const withoutBars = (name: string) =>
  name.replace(REBAR, " ").replace(/^[\s/+,;-]+|[\s/+,;-]+$/g, "");

/** The families a name says of its own part, in its order. */
function familiesSaid(name: string): MaterialFamily[] {
  const full = plain(name);
  // "S500" and "B500B" are bars, or a steel.
  const own = ownPart(withoutBars(full) || full);
  const said = familiesIn(own);
  // "Betonstütze"
  if (!said.length && /b[eé]ton/i.test(own)) return ["Concrete"];
  // "HA-25, acero B500S": behind a concrete's strength the steel is its bars'.
  if (
    !said.length ||
    (said[0]!.family === "Steel" && /\d/.test(own.slice(0, said[0]!.at)))
  ) {
    const { mpa, doubtful } = strengthIn(own, "Concrete");
    if (is(mpa, 5, 120) && (!doubtful || full.search(REBAR) >= 0))
      return ["Concrete"];
  }
  return said.map(({ family }) => family);
}
const ownPart = (name: string) =>
  name
    .replace(STEEL_IN, "")
    .replace(STEEL_OF_BARS, (word, at) => (at ? "" : word))
    .split(BESIDE)[0]!;

/**
 * Whether a name, alone or beside a yield stress, leaves open what fills in its
 * E: "HA-25", "Raft" and "Teak" took the steel of a tool. It decides whether to
 * ask, and never what a material is.
 */
export function onlyGuessed(
  { name, e, density, fy }: OwnValues,
  family: MaterialFamily,
): boolean {
  if (e !== undefined || density !== undefined) return false;
  const said = familiesSaid(name);
  const [first] = said;
  if (fy !== undefined) {
    // No steel has so little.
    if (fy <= 120 && family === "Steel")
      return first !== "Steel" || said.length > 1;
    // A concrete's own, or that of its bars, but not of a filled steel tube.
    return (
      first === "Concrete" &&
      !said.includes("Steel") &&
      (fy <= 120 || is(fy, 400, 600))
    );
  }
  if (!name) return false;
  if (first) return first !== family;
  const own = ownPart(plain(name));
  if (SAYS_SO[family]?.test(own)) return false;
  if (family === "Steel" && LOW_STEEL.some(([re]) => re.test(own)))
    return false;
  const { grade, mpa, doubtful } = strengthIn(own, family);
  return !grade && (mpa === undefined || !!doubtful);
}

/**
 * What a material is that names no preset, or null where only its E would tell.
 * The design checks go by the family and take a strength for true, so in doubt
 * it is "Other", which none of them reads, or the lower strength.
 */
export function ownKind(
  own: OwnValues,
  tool: MaterialFamily,
): MaterialKind | null {
  const name = withoutBars(plain(own.name)).replace(STEEL_IN, "");
  // A weightless material's density says nothing.
  const density = is(own.density, 100) ? own.density : undefined;
  const numbers = { ...own, density };
  const family =
    familyOfClass(name, numbers, tool) ?? familyOf(name, numbers, tool);
  return family && { family, ...strengthInName(own.name, family) };
}
