// Starter models, bundled rather than read from public/ at runtime: the local
// stdio server has no working directory to read from, and the Next route used to
// resolve them against process.cwd(). Regenerate with
// `npx tsx scripts/gen-mcp-templates.ts` after editing a public file.
import simpleShed from "~/data/templates/201_Simple_Shed.json";
import solarRail from "~/data/templates/202_Solar_Rail.json";
import type { TemplateFile } from "./templateFiles";

export interface TemplateEntry {
  name: string;
  description: string;
  filename: TemplateFile;
}

export const TEMPLATES: TemplateEntry[] = [
  {
    name: "simple_shed",
    description:
      "3-D gable portal-frame shed (6×8 m) with HEA140 columns, IPE160 rafters, snow and wind load combinations per EN 1990/1991.",
    filename: "201_Simple_Shed.json",
  },
  {
    name: "solar_rail",
    description:
      "Continuous aluminium solar mounting rail (3.6 m, 4 base feet) with gravity, snow, and wind-uplift load combinations per EN 1990/1991.",
    filename: "202_Solar_Rail.json",
  },
];

const CONTENT: Record<TemplateFile, unknown> = {
  "201_Simple_Shed.json": simpleShed,
  "202_Solar_Rail.json": solarRail,
};

/** A template's INPUT model, compact (results already stripped at generation). */
export function loadTemplate(filename: TemplateFile): string {
  return JSON.stringify(CONTENT[filename]);
}
