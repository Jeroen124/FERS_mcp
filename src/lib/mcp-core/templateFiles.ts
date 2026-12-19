// The starter models the MCP server offers, by their file name under public/.
// Shared by the generator script (scripts/gen-mcp-templates.ts) and the server,
// so a template added here is generated, registered and tested in one place.
export const TEMPLATE_FILES = [
  "201_Simple_Shed.json",
  "202_Solar_Rail.json",
] as const;

export type TemplateFile = (typeof TEMPLATE_FILES)[number];
