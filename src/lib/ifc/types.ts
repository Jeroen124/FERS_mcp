// What the IFC reader hands to the converter, and what the converter reports.
// Everything is in metres. The extract keeps IFC's axes (Z up); the converter
// turns them into the model's (Y up).

export type V3 = [number, number, number];
export type P2 = [number, number];

export type IfcMemberClass = "IfcBeam" | "IfcColumn" | "IfcMember";

export type ProfileKind =
  | "I"
  | "U"
  | "L"
  | "T"
  | "Z"
  | "C"
  | "RHS"
  | "CHS"
  | "RECT"
  | "CIRCLE"
  | "OUTLINE";

export interface IfcProfile {
  key: string;
  /** ProfileName as the file writes it; "" when it has none. */
  name: string;
  /**
   * What to call an outline section that matches no catalogue name, in place
   * of "OUTLINE h x b": a STEP tube's measured size, "≈ RHS 60x40x3.2".
   */
  label?: string;
  kind: ProfileKind;
  /** Extent along profile Y (depth) and along profile X (width). */
  h: number;
  b: number;
  /**
   * Outer loop first, then holes, as [x, y] about the CENTROID, in the
   * profile's own axes (its 2D Position is not applied: the reader puts that
   * roll and offset on the member instead, so one profile keeps one key).
   */
  loops: P2[][];
}

export interface IfcLinearMember {
  guid: string;
  name: string;
  ifcClass: IfcMemberClass;
  /** IFC4 PredefinedType, or the IfcMemberType's in IFC2x3: "BRACE", "PURLIN", … */
  predefinedType: string | null;
  storey: string | null;
  /**
   * Ends of the centroid line. The direction start → end is always the
   * profile's normal (+Z of the swept area), so the profile's X × Y points
   * along the member and an asymmetric outline keeps its hand.
   */
  start: V3;
  end: V3;
  /** Unit vector: the profile's Y axis (its depth) in the world. */
  depthDir: V3;
  profileKey: string;
  materialName: string | null;
  /**
   * Drawn as two or more long parallel solids, such as a double angle: only the
   * longest is read, so the section is one part of the real one.
   */
  builtUp?: boolean;
  /**
   * STEP: where each end is welded to another member (its guid) and the joint
   * on that member's axis. A joint off this member's own axis is reached
   * through a rigid offset in a welded frame.
   */
  joints?: [MemberJoint | null, MemberJoint | null];
}

export interface MemberJoint {
  guid: string;
  at: V3;
}

/**
 * STEP: parts that are not members and touch each other (a bolt and its lugs, a
 * bearing and its housing), and the members they touch: one rigid connector.
 */
export interface PartLink {
  /** Its parts by name, most first: "Bolt M8<1>", "Bolt M8<2>" are one name. */
  parts: { name: string; count: number }[];
  /** Each member it touches: where on its axis, and how many points touch it. */
  ends: { guid: string; at: V3; weight: number }[];
}

export type SkipReason =
  /** A slab, wall, footing, plate, fastener: not a bar. */
  | "not-linear"
  /** A stair stringer or a curtain-wall mullion: a bar, but not of the frame. */
  | "not-frame"
  | "no-geometry"
  /** A Brep, a mesh or another solid with no straight extrusion in it. */
  | "no-extrusion"
  | "tapered"
  | "skewed-extrusion"
  | "unsupported-profile"
  | "unsupported-placement";

export interface IfcSkipped {
  ifcClass: string;
  reason: SkipReason;
  count: number;
}

export interface IfcExtract {
  schema: string;
  /** Metres per file length unit: 0.001 for a millimetre file. */
  lengthScale: number;
  members: IfcLinearMember[];
  profiles: Record<string, IfcProfile>;
  skipped: IfcSkipped[];
  /** The file also carries an analysis model, which this version does not read. */
  hasStructuralAnalysisModel: boolean;
  links?: PartLink[];
  /** The densities the file gives a material, by its name [kg/m³]. */
  densities?: Record<string, number[]>;
}

export type BaseSupport = "hinged" | "fixed" | "none";

export interface ImportOptions {
  /** Ends this close are one joint [m]. */
  gap: number;
  /** How far a brace may be extended to reach an existing joint [m]. */
  braceReach: number;
  /** Shorter pieces are fittings (stiffeners, cleats), not members [m]. */
  minLength: number;
  baseSupport: BaseSupport;
  braces: "truss" | "rigid";
  /** Leave out parts that no support holds: they cannot be calculated. */
  dropUnsupportedParts: boolean;
  /**
   * A welded frame (a STEP weldment): members stay on their drawn centre lines,
   * joined only where they meet or where `joints` say, with rigid offsets for
   * eccentric joints. Every reach is `gap` alone: no snapping by section size,
   * no stacked columns, no braces stretched.
   */
  weldedFrame: boolean;
  /**
   * Parts of the model that only `links` join (bolted, pinned, on bearings)
   * are joined there by rigid members.
   */
  joinThroughParts: boolean;
  /** Profile keys left out by the user. */
  excludeProfiles: string[];
  excludeClasses: IfcMemberClass[];
  excludeStoreys: string[];
  /** Profile key → the catalogue section the user picked for it. */
  profileOverrides: Record<string, string>;
}

export const DEFAULT_IMPORT_OPTIONS: ImportOptions = {
  gap: 0.05,
  braceReach: 0.6,
  minLength: 0.25,
  baseSupport: "hinged",
  braces: "truss",
  dropUnsupportedParts: true,
  weldedFrame: false,
  joinThroughParts: false,
  excludeProfiles: [],
  excludeClasses: [],
  excludeStoreys: [],
  profileOverrides: {},
};

export type SectionSource =
  /** Name found in the catalogue and its size agrees with the file's. */
  | "catalogue"
  /** Properties computed from the outline in the file. */
  | "outline"
  /** Picked by the user in the import window. */
  | "override"
  /** No usable outline and no catalogue match: its members are left out. */
  | "unmatched";

export interface ProfileReport {
  key: string;
  /** Name in the file. */
  name: string;
  kind: ProfileKind;
  h: number;
  b: number;
  source: SectionSource;
  /** Name of the section in the model, when there is one. */
  sectionName: string | null;
  /** The catalogue has this name, but with another size than the file. */
  sizeDiffers: boolean;
  /**
   * The buckling curve of a steel tube or a welded I that is an outline alone,
   * which does not say how it was made: "a", "a/a0" in two steels, "b/c" for the
   * strong and the weak axis of an I. Null for any other profile.
   */
  assumedCurve: string | null;
  members: number;
}

export interface MaterialReport {
  /** Name in the file; null when a member names none. */
  name: string | null;
  /** Name in the model. */
  used: string;
  /** No grade could be read from the name, so this one was assumed. */
  assumed: boolean;
  members: number;
  /** The file's own density, where `used` is far off it: another material [kg/m³]. */
  otherDensity?: number;
}

export interface ImportReport {
  schema: string;
  /** Bars found in the file, before any filter. */
  found: Record<IfcMemberClass, number>;
  /** Members in the model, after cutting at joints: what the tier limit counts. */
  members: number;
  nodes: number;
  supports: number;
  columns: number;
  beams: number;
  braces: number;
  profiles: ProfileReport[];
  /** Storeys the bars are on, as the file names them, with their bar count. */
  storeys: { name: string; bars: number }[];
  materials: MaterialReport[];
  skipped: IfcSkipped[];
  /** Bars shorter than `minLength`. */
  tooShort: number;
  duplicates: number;
  /** Bars brought in with one part of a built-up profile as their section. */
  builtUp: number;
  /** Their names in the file (the GlobalId where a bar has no name), each once. */
  builtUpNames: string[];
  /** Bars left out because their profile is unmatched or excluded. */
  withoutSection: number;
  /** Member ends moved to meet a joint, and the largest move [m]. */
  movedEnds: number;
  largestMove: number;
  /** Welded frame: member ends joined through a rigid offset, and the longest [m]. */
  offsetEnds: number;
  largestOffset: number;
  /** Bars in parts that no support holds, left out or kept per the options. */
  unsupported: number;
  unsupportedDropped: boolean;
  /** Pin-ended braces with a loose end, left out. */
  looseBraces: number;
  /**
   * Rigid members that join parts of the model through a `PartLink`, its
   * parts, and the longest of them [m].
   */
  links: { parts: PartLink["parts"]; members: number[]; length: number }[];
  /**
   * Supports well above the lowest one: a column that starts on a slab, a wall
   * or a beam that was not read is held there instead.
   */
  raisedSupports: number;
  /** Every support of some part lies on one line: hinged, it can tip over. */
  supportsInLine: boolean;
  /** Offset taken off every coordinate [m], in the model's axes. */
  originShift: V3;
  hasStructuralAnalysisModel: boolean;
}
