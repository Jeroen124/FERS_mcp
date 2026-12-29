// Active diagrams are now a Set<DiagramType>; the "off" state is the empty set,
// no longer a member of the union. Callers that used the old single-value API
// go through the back-compat `setDiagramType(type | "none")` shim in
// ResultsContext.
export type DiagramType =
  // Internal forces
  | "N"
  | "Vy"
  | "Vz"
  | "My"
  | "Mz"
  | "T"
  // Highest and lowest normal stress over the section
  | "smax"
  | "smin"
  // Global displacements
  | "dx"
  | "dy"
  | "dz"
  // Global rotations
  | "rx"
  | "ry"
  | "rz";

export type StressType = Extract<DiagramType, "smax" | "smin">;

export const isStressDiagram = (type: DiagramType): type is StressType =>
  type === "smax" || type === "smin";

/** A type as it is written beside a number: its own name, but for the stresses. */
export const diagramSymbol = (type: DiagramType): string =>
  type === "smax" ? "σ max" : type === "smin" ? "σ min" : type;
