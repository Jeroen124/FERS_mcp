// An argument's name as words and a unit: "roof_udl_kn_per_m" and
// "roofLoadKnPerM" are both a roof load in kN/m.

// Each unit, with the same in newtons, metres and radians.
const UNITS = new Map(
  "n=n kn=n nm=nm knm=nm pa=pa kpa=pa mpa=pa gpa=pa m=m cm=m mm=m m2=m2 cm2=m2 mm2=m2 m3=m3 cm3=m3 mm3=m3 m4=m4 cm4=m4 mm4=m4 m6=m6 rad=rad deg=rad frac=frac per="
    .split(" ")
    .map((unit) => unit.split("=") as [string, string]),
);

const SAME_WORD = new Map([
  ["ids", "id"],
  ["story", "storey"],
  ["storie", "storey"],
  ["floor", "storey"],
  ["depth", "height"],
  ["profile", "section"],
  ["grade", "material"],
  ["udl", "load"],
  ["force", "load"],
  ["horizontal", "lateral"],
  ["wind", "lateral"],
  ["hinge", "release"],
  ["combo", "combination"],
  ["joint", "node"],
  ["coordinate", "node"],
  ["metre", "m"],
  ["meter", "m"],
  ["millimetre", "mm"],
  ["millimeter", "mm"],
  ["degree", "deg"],
  ["radian", "rad"],
  ["fraction", "frac"],
]);

export interface Name {
  words: string[];
  /** What it ends on, "kn m" for load_kn_per_m, or "". */
  unit: string;
  /** Not written: a udl is a load per metre. */
  implied: boolean;
}

export function read(name: string): Name {
  const written = (
    name.includes("_")
      ? name
      : name
          .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
          .replace(/([A-Z])([A-Z][a-z])/g, "$1_$2")
  )
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .map((w) => (w.length > 3 ? w.replace(/([^s])s$/, "$1") : w));
  const all = written.map((w) => SAME_WORD.get(w) ?? w);
  let end = all.length;
  // gamma_m is the factor on a material, not a gamma in metres.
  while (end > 1 && UNITS.has(all[end - 1]) && all[end - 2] !== "gamma") end--;
  const unit = all
    .slice(end)
    .filter((w) => w !== "per")
    .join(" ")
    .replace(/^(k?)pa$/, "$1n m2");
  const line = written.includes("udl") && /^(k?n)?( ?m)?$/.exec(unit);
  return {
    words: all.slice(0, end),
    unit: line ? `${line[1] ?? "kn"} m` : unit,
    implied: line ? !line[1] : false,
  };
}

/** The same for every way to write the same words. */
export const key = (name: string) => read(name).words.join("");

export const ALIAS = /^Alias (?:of|for) (\w+)/;

export const MODEL_UNITS = "model";
export const JSON_FIELD = "json";

const SAYS_UNIT =
  /\bkN\/m[2²]|\bkN\/m|\bkN\b|\bmm\b|\bmetres\b|\bMETRES\b|\bm[²³⁴⁶]|0\.\.1|\bFraction\b|\bmodel\b/;
const IN_TOKENS: Record<string, string> = {
  "kN/m2": "kn m2",
  "kN/m²": "kn m2",
  "kN/m": "kn m",
  kN: "kn",
  metres: "m",
  METRES: "m",
  "m²": "m2",
  "m³": "m3",
  "m⁴": "m4",
  "m⁶": "m6",
  "0..1": "frac",
  Fraction: "frac",
  model: MODEL_UNITS,
};

/** What a listed argument is in, by its name or else by its description. */
export function unitOf(
  tool: string,
  field: string,
  fields: ReadonlyMap<string, string>,
): string {
  const about = fields.get(field) ?? "";
  const { unit } = read(field);
  // create_beam's load_kn is in kN/m, unless load_type says otherwise.
  if (unit) return field === "load_kn" ? "kn m" : unit;
  if (/JSON|\[\[/.test(about)) return JSON_FIELD;
  const said = SAYS_UNIT.exec(about)?.[0];
  if (said) return IN_TOKENS[said] ?? said;
  const other = ALIAS.exec(about)?.[1];
  if (other && other !== field) return unitOf(tool, other, fields);
  // create_section is in mm and m, whatever the model is in.
  return fields.has("model_ref") && tool !== "create_section"
    ? MODEL_UNITS
    : "";
}

export const inSi = (unit: string) =>
  unit
    .split(" ")
    .map((part) => UNITS.get(part) ?? part)
    .join(" ");

/** The same for kN/m and N/m, and for kPa and kN/m². */
export const measured = (unit: string) => inSi(unit).replace("pa", "n m2");

/** Times a length kN/m is kN, so those are near. A load and a depth never are. */
export const kind = (unit: string) => {
  const what = measured(unit);
  return /^n( |$)/.test(what) ? "load" : what === "frac" ? "m" : what;
};

const SPELT: Record<string, string> = {
  n: "N",
  kn: "kN",
  nm: "Nm",
  knm: "kNm",
  pa: "Pa",
  kpa: "kPa",
  mpa: "MPa",
  gpa: "GPa",
  deg: "degrees",
};
export const spell = (unit: string) =>
  unit
    .split(" ")
    .map(
      (part) =>
        SPELT[part] ??
        part.replace(/[2346]$/, (n) => "²³⁴⁶"["2346".indexOf(n)]),
    )
    .join("/");
