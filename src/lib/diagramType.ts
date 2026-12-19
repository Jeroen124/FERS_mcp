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
  // Global displacements
  | "dx"
  | "dy"
  | "dz"
  // Global rotations
  | "rx"
  | "ry"
  | "rz";
