// What the STEP import reports per solid: shared by the worker and the window.

export type RejectReason =
  /** A face that is not a plane or a cylinder. */
  | "surface"
  /** An edge that is not a line or a circle (or a mitre's ellipse). */
  | "curve"
  /** Faceted, a surface model, a solid with a cavity: no exact faces to read. */
  | "solid-type"
  /** Planes and cylinders, but no axis with just two end faces. */
  | "not-prismatic"
  /** The two ends give different sections. */
  | "ends-differ"
  | "unreadable";

export type BodyVerdict =
  | "member"
  /** Not at least three times as long as it is wide: a plate, a block, a lug. */
  | "short"
  /** A solid round bar: in a machine frame that is a shaft or a pin. */
  | "round-bar"
  /** Not a straight extrusion of planes and cylinders: see `reason`. */
  | "rejected";

export interface StepBody {
  name: string;
  verdict: BodyVerdict;
  reason?: RejectReason;
  /** The STEP type that made it fail, when there is one: "TOROIDAL_SURFACE". */
  detail?: string;
  /** Along the member [m]. */
  length?: number;
  /** Outside size of the section [m]. */
  h?: number;
  b?: number;
  /** Exact, from the end face [m², m⁴]; Ixx about the section's X (bending in its depth). */
  area?: number;
  ixx?: number;
  iyy?: number;
  /** The catalogue section it matched, if any. */
  section?: string;
}

export type UpAxis = "Y" | "Z";
