/**
 * Entry points for the section engine.
 *
 * The split between them is the architecture, not a convenience:
 *
 *  - `computeExact` is a handful of boundary integrals over a few dozen
 *    segments plus one bisection. It runs in microseconds, needs no mesh and
 *    has no tolerance knob, so the UI calls it synchronously on every keystroke
 *    and the headline numbers — area, second moments, both sets of moduli —
 *    never lag behind the form.
 *  - `computeWarpingFor` meshes and solves three linear systems. It costs
 *    hundreds of milliseconds and belongs in a worker; torsion appears in the
 *    UI a moment after the rest.
 */

import type { ShapeCommand } from "~/types";

import { computeGeometric } from "./geometricProperties";
import { generateMesh } from "./mesh";
import { normalizeRegion } from "./normalizeRegion";
import { parseShapePath } from "./parseShapePath";
import { computePlastic } from "./plasticModulus";
import type { GeometricProps, PlasticProps, Region } from "./types";
import {
  computeWarping,
  type WarpingDiagnostics,
  type WarpingProps,
} from "./warping";

export type ExactProps = GeometricProps & PlasticProps;

export interface FullProps extends ExactProps, WarpingProps {}

export interface WarpingRunOptions {
  /**
   * Roughly how many elements to generate. Presented to the user as
   * coarse/normal/fine rather than as a number.
   */
  elements?: number;
}

export const MESH_PRESETS = {
  coarse: 600,
  normal: 1500,
  fine: 5000,
} as const;

export type MeshPreset = keyof typeof MESH_PRESETS;

/** Parses and normalises in one step — the usual way to obtain a `Region`. */
export function regionFromCommands(commands: readonly ShapeCommand[]): Region {
  return normalizeRegion(parseShapePath(commands));
}

export function computeExact(region: Region): ExactProps {
  const geometric = computeGeometric(region);
  const plastic = computePlastic(region, geometric.area);
  return { ...geometric, ...plastic };
}

export function computeExactFromCommands(
  commands: readonly ShapeCommand[],
): ExactProps {
  return computeExact(regionFromCommands(commands));
}

/** Edge length that yields roughly `n` equilateral elements over `area`. */
export function targetSizeForElements(area: number, n: number): number {
  return Math.sqrt(area / (0.433 * n));
}

export function computeWarpingFor(
  region: Region,
  exact: ExactProps,
  opts: WarpingRunOptions = {},
): { props: WarpingProps; diagnostics: WarpingDiagnostics } {
  const mesh = generateMesh(region, {
    targetSize: targetSizeForElements(
      exact.area,
      opts.elements ?? MESH_PRESETS.normal,
    ),
  });
  return computeWarping(mesh, exact);
}

export function computeFull(
  commands: readonly ShapeCommand[],
  opts: WarpingRunOptions = {},
): { props: FullProps; diagnostics: WarpingDiagnostics } {
  const region = regionFromCommands(commands);
  const exact = computeExact(region);
  const { props, diagnostics } = computeWarpingFor(region, exact, opts);
  return { props: { ...exact, ...props }, diagnostics };
}
