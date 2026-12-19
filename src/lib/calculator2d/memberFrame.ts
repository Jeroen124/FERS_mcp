/**
 * Member local-frame math for the 2D frame calculator, ported (dependency-free,
 * SSR-safe) from the 3D viewport's `memberLocalFrame`
 * (src/components/fers/ViewPort/utils/ShapeUtils.ts) so the 2D diagrams use the
 * exact same convention as the solver and the 3D app.
 *
 * Why this exists: the solver reports internal forces in the member-LOCAL frame.
 * For a planar XY model the in-plane bending/shear therefore live in a different
 * local component depending on member orientation:
 *   - horizontal / inclined members → Mz / Vy   (localZ is the out-of-plane axis)
 *   - near-vertical members         → My / Vz   (localY is the out-of-plane axis)
 * Hard-coding Mz/Vy would draw blank diagrams for every column. Validated against
 * the native solver (portal-frame spike: columns reported My/Vz, beam Mz/Vy).
 * See memory: reference_2d_calculator_solver_facts.
 */
import type { DiagramType } from "~/lib/diagramType";

export interface Vec3 {
  x: number;
  y: number;
  z: number;
}

export interface LocalFrame {
  localX: Vec3;
  localY: Vec3;
  localZ: Vec3;
}

// MUST match the solver's VERTICAL_DOT_TOL and the viewport's memberLocalFrame
// (~0.81°). See memory: reference_local_frame_tolerance_sync.
const VERTICAL_DOT_TOL = 1e-4;

const sub = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.x - b.x,
  y: a.y - b.y,
  z: a.z - b.z,
});
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z;
const cross = (a: Vec3, b: Vec3): Vec3 => ({
  x: a.y * b.z - a.z * b.y,
  y: a.z * b.x - a.x * b.z,
  z: a.x * b.y - a.y * b.x,
});
const len = (a: Vec3): number => Math.sqrt(dot(a, a));
const norm = (a: Vec3): Vec3 => {
  const l = len(a) || 1;
  return { x: a.x / l, y: a.y / l, z: a.z / l };
};

/** Build the member structural local frame from its direction vector. */
export function memberLocalFrame(direction: Vec3): LocalFrame {
  const localX = norm(direction);

  let reference: Vec3 = { x: 0, y: 1, z: 0 };
  if (Math.abs(dot(localX, reference)) > 1 - VERTICAL_DOT_TOL) {
    reference = { x: 0, y: 0, z: 1 };
  }
  let localZ = cross(localX, reference);
  if (len(localZ) < 1e-12) {
    reference = { x: 1, y: 0, z: 0 };
    localZ = cross(localX, reference);
  }
  localZ = norm(localZ);
  const localY = norm(cross(localZ, localX));
  return { localX, localY, localZ };
}

export interface InPlaneComponents {
  /** Diagram type carrying in-plane bending (about global Z): "My" or "Mz". */
  moment: Extract<DiagramType, "My" | "Mz">;
  /** Diagram type carrying in-plane transverse shear: "Vy" or "Vz". */
  shear: Extract<DiagramType, "Vy" | "Vz">;
}

/**
 * For an XY-plane member, pick which local components carry the in-plane bending
 * and shear. The out-of-plane axis is global Z, so whichever local transverse
 * axis (localY or localZ) is more aligned with global Z is the out-of-plane one;
 * the other is in-plane.
 */
export function inPlaneComponents(start: Vec3, end: Vec3): InPlaneComponents {
  const { localY, localZ } = memberLocalFrame(sub(end, start));
  // localY out-of-plane (≈ global Z) → in-plane bending bends in the local x-z
  // plane → My / Vz. Otherwise localZ is out-of-plane → Mz / Vy.
  if (Math.abs(localY.z) > Math.abs(localZ.z)) {
    return { moment: "My", shear: "Vz" };
  }
  return { moment: "Mz", shear: "Vy" };
}
