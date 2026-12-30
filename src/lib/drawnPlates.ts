import { getNodes, getPlateElements } from "~/lib/modelTree";
import type { PlateElement, ResultsBundle } from "~/types";
import type FERS from "~/types/extendedFERS";

export interface PlatePoint {
  id: number;
  X: number;
  Y: number;
  Z: number;
}

/**
 * The plate elements Studio draws and colours: the model's own, plus the mesh
 * the solver made of its surfaces (`results.plate_mesh`, engine 0.2.111), with
 * every node they stand on.
 */
export interface DrawnPlates {
  elements: PlateElement[];
  nodeById: Map<number, PlatePoint>;
  /** Surfaces whose solver mesh is drawn in place of their outline. */
  meshedSurfaceIds: Set<number>;
}

/**
 * Pass `bundle` null while the results are out of date: the mesh was made of
 * the surfaces as they were, and drawn over edited ones it would lie.
 */
export function drawnPlates(
  data: FERS,
  bundle: ResultsBundle | null,
): DrawnPlates {
  const nodeById = new Map<number, PlatePoint>();
  getNodes(data).forEach((n) => nodeById.set(n.id, n));
  const meshed = bundle?.plate_mesh?.elements ?? [];
  const meshedSurfaceIds = new Set<number>();
  meshed.forEach((el) => {
    if (el.source_surface_id != null)
      meshedSurfaceIds.add(el.source_surface_id);
  });
  for (const [id, at] of Object.entries(bundle?.plate_mesh?.nodes ?? {})) {
    const key = Number(id);
    if (!nodeById.has(key)) nodeById.set(key, { id: key, ...at });
  }
  // A model can carry an older solve's generated elements; the solver drops
  // those and meshes again, so the returned mesh replaces them.
  const own = getPlateElements(data).filter(
    (el) =>
      el.source_surface_id == null ||
      !meshedSurfaceIds.has(el.source_surface_id),
  );
  return { elements: [...own, ...meshed], nodeById, meshedSurfaceIds };
}
