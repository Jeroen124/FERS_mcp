// A load across a flat frame goes into what holds its joints there, and its feet do
// not turn that way either: a column with 6.0 kNm of wind across it reads 4.0. The
// engine says so of a 2D model, and nothing where only the joints are held. Such a
// joint can stand on a support in the plane as well. One that holds it both ways there,
// or clamps it, may be a real one: the foot of a mast, a beam's end that can slide.

import type FERS from "~/types/extendedFERS";
import type { DofName } from "./flatHolds";
import { AXES, heldAxis, verticalAxis } from "./gravityDirection";
import { idRanges } from "./idRanges";
import { fromLocalAxes } from "./memberAxes";
import {
  getLoadCases,
  getMembers,
  getNodalSupports,
  getNodes,
} from "./modelTree";

interface Load {
  direction: number[];
  member?: number;
  axes?: string;
}

export function loadsAcross(data: FERS): { path: string; message: string }[] {
  const options = data.analysis?.options;
  const nodes = getNodes(data);
  const across = heldAxis(nodes);
  if (
    !across ||
    across === verticalAxis(options?.gravity_direction) ||
    /^2d$/i.test(options?.dimensionality ?? "")
  )
    return [];

  const inPlane = AXES.filter((axis) => axis !== across);
  const held = getNodalSupports(data).filter((support) => {
    // The solver takes one that is not given for held.
    const isHeld = (dof: DofName) =>
      (support[dof]?.condition_type ?? "Fixed") === "Fixed";
    return (
      [across, ...inPlane.map((axis) => `R${axis}` as const)].every(isHeld) &&
      !inPlane.every(isHeld) &&
      !isHeld(`R${across}`)
    );
  });
  const joints = nodes.filter((n) =>
    held.some(({ id }) => id === Number(n.nodal_support)),
  );
  if (joints.length === 0) return [];

  const at = new Map(nodes.map((n) => [n.id, n]));
  const members = new Map(getMembers(data).map((m) => [m.id, m]));
  const has = (loads: Load[] | undefined, axes: readonly string[]) =>
    (loads ?? []).some((load) => {
      const on = members.get(load.member ?? 0);
      const direction =
        /^local$/i.test(load.axes ?? "") && on
          ? fromLocalAxes(load.direction as [number, number, number], on, at)
          : load.direction;
      return direction.some(
        (c, i) => axes.includes(AXES[i]!) && Math.abs(c) > 1e-6,
      );
    });

  return getLoadCases(data).flatMap((lc, i) =>
    has(lc.nodal_loads, [across]) ||
    has(lc.distributed_loads, [across]) ||
    has(lc.member_point_loads, [across]) ||
    has(lc.nodal_moments, inPlane) ||
    has(lc.member_point_moments, inPlane)
      ? {
          path: `analysis.load_cases[${i}]`,
          message: `Load case "${lc.name}" has a load across the ${inPlane.join("")} plane. This model is flat and held there at node${joints.length > 1 ? "s" : ""} ${idRanges(joints.map((n) => n.id))}, so the forces from that load are not those of the real structure: model it in 3D with its own bracing.`,
        }
      : [],
  );
}
