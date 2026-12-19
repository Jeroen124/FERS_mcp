/**
 * Geometry and result types for the cross-section engine. See
 * `conventions.ts` for the axis, unit and winding rules these obey.
 */

export interface Pt {
  y: number;
  z: number;
}

/**
 * One boundary segment. Arcs stay analytic all the way into the property
 * integrals — they are only polygonised for meshing and for point-in-region
 * tests, never for computing area or second moments.
 */
export type Seg =
  | { kind: "line"; y0: number; z0: number; y1: number; z1: number }
  | { kind: "arc"; cy: number; cz: number; r: number; t0: number; t1: number };

export type LoopRole = "solid" | "hole";

/** A closed boundary loop with its role resolved by `normalizeRegion`. */
export interface Loop {
  segs: Seg[];
  role: LoopRole;
}

/**
 * A normalised region: every loop closed, every role resolved from nesting
 * depth, and every winding rewritten to match its role (solid CCW, hole CW).
 * Downstream code may therefore sum signed contributions with no special
 * casing for holes.
 */
export interface Region {
  loops: Loop[];
}

/** Raw integrals over the region, before any centroidal transfer. */
export interface AreaMoments {
  area: number;
  /** ∫y dA about the coordinate origin. */
  qy: number;
  /** ∫z dA about the coordinate origin. */
  qz: number;
  /** ∫y² dA about the coordinate origin. */
  iyy0: number;
  /** ∫z² dA about the coordinate origin. */
  izz0: number;
  /** ∫yz dA about the coordinate origin. */
  iyz0: number;
}

/**
 * The properties obtainable exactly from the outline, with no mesh. Field
 * names match the solver `Section` schema so `toSection.ts` is a rename-free
 * copy.
 */
export interface GeometricProps {
  area: number;
  centroid_y: number;
  centroid_z: number;
  /** ∫z² dA about the centroid — weak axis of an I-section. */
  i_y: number;
  /** ∫y² dA about the centroid — strong axis of an I-section. */
  i_z: number;
  i_yz: number;
  /** Major principal second moment. */
  i_11: number;
  /** Minor principal second moment. */
  i_22: number;
  /**
   * Degrees from local y toward z to the major principal axis, as the solver
   * reads `principal_axis_angle`; zero when there is no product of inertia.
   */
  principal_axis_angle: number;
  wel_y: number;
  wel_z: number;
  /** Overall depth of the bounding box, in y. */
  h: number;
  /** Overall width of the bounding box, in z. */
  b: number;
}

/** Plastic moduli plus the neutral-axis positions they were measured about. */
export interface PlasticProps {
  wpl_y: number;
  wpl_z: number;
  /** y-coordinate of the equal-area axis used for `wpl_z`. */
  pna_y: number;
  /** z-coordinate of the equal-area axis used for `wpl_y`. */
  pna_z: number;
}

export interface BoundingBox {
  yMin: number;
  yMax: number;
  zMin: number;
  zMax: number;
}
