/**
 * The reinforcement of a concrete plate: up to four layers, named by the face
 * they lie at and the local axis their bars run along. Lengths are the
 * caller's (the model's) throughout.
 */

import { barsAtSpacing } from "./section/reinforcement";
import type {
  PlateBarLayer,
  PlateLayer,
  PlateReinforcement,
  RequiredReinforcement,
} from "~/types";

export const PLATE_LAYERS = [
  "z_negative_x",
  "z_negative_y",
  "z_positive_x",
  "z_positive_y",
] as const;
export type PlateLayerKey = (typeof PLATE_LAYERS)[number];

/** The name a result gives the layer (`RequiredLayer.layer`). */
export const RESULT_LAYER: Record<PlateLayerKey, PlateLayer> = {
  z_negative_x: "ZNegativeX",
  z_negative_y: "ZNegativeY",
  z_positive_x: "ZPositiveX",
  z_positive_y: "ZPositiveY",
};

/** "−z x", "+z y": the face, then the direction of the bars. */
export const LAYER_NAME: Record<PlateLayerKey, string> = {
  z_negative_x: "−z x",
  z_negative_y: "−z y",
  z_positive_x: "+z x",
  z_positive_y: "+z y",
};

/** Steel area per unit width of a layer. */
export const layerArea = (layer: PlateBarLayer) =>
  (Math.PI * layer.diameter ** 2) / 4 / layer.spacing;

export const hasLayers = (r: PlateReinforcement | null | undefined) =>
  !!r && PLATE_LAYERS.some((key) => r[key] != null);

/** Why a layer cannot lie in a plate of this thickness, or null. */
export function layerProblem(
  layer: PlateBarLayer,
  thickness: number,
): "diameter" | "spacing" | "axis_distance" | null {
  if (!(Number.isFinite(layer.diameter) && layer.diameter > 0))
    return "diameter";
  if (!(Number.isFinite(layer.spacing) && layer.spacing > 0)) return "spacing";
  const a = layer.axis_distance;
  if (!(Number.isFinite(a) && a >= layer.diameter / 2 && a < thickness))
    return "axis_distance";
  return null;
}

export type FaceBars = Partial<
  Record<"x" | "y", { diameter: number; spacing: number }>
>;

/**
 * The layers of bars laid from a cover: at each face the `outer` direction
 * lies at cover + ø/2, the other one on top of it.
 */
export function reinforcementFromCover(
  cover: number,
  faces: { z_negative?: FaceBars; z_positive?: FaceBars },
  outer: "x" | "y" = "x",
  fYk?: number | null,
): PlateReinforcement {
  const inner = outer === "x" ? "y" : "x";
  const out: PlateReinforcement = {};
  for (const face of ["z_negative", "z_positive"] as const) {
    const bars = faces[face];
    if (!bars) continue;
    const first = bars[outer];
    if (first)
      out[`${face}_${outer}`] = {
        ...first,
        axis_distance: cover + first.diameter / 2,
      };
    const second = bars[inner];
    if (second)
      out[`${face}_${inner}`] = {
        ...second,
        axis_distance: cover + (first?.diameter ?? 0) + second.diameter / 2,
      };
  }
  if (fYk != null) out.f_yk = fYk;
  return out;
}

/**
 * "−z ø16–150 / ø12–200 · +z ø12–150 / —": per face the bars along x, then
 * along y. `length` formats a model length in the unit the bars are read in,
 * `span` words the axis a one-way slab spans along, `size` names a diameter
 * that has a bar size ("#5@12"). "" without layers.
 */
export function plateReinforcementSummary(
  r: PlateReinforcement | null | undefined,
  length: (modelLength: number) => string,
  span?: (axis: "x" | "y") => string,
  size?: (modelDiameter: number) => string | null,
): string {
  if (!r || !hasLayers(r)) return "";
  const layer = (l: PlateBarLayer | null | undefined) =>
    l ? barsAtSpacing(l, length, size) : "—";
  const faces: string[] = [];
  for (const [name, x, y] of [
    ["−z", r.z_negative_x, r.z_negative_y],
    ["+z", r.z_positive_x, r.z_positive_y],
  ] as const) {
    if (x || y) faces.push(`${name} ${layer(x)} / ${layer(y)}`);
  }
  if (r.one_way_span && span)
    faces.push(span(r.one_way_span === "AlongX" ? "x" : "y"));
  return faces.join(" · ");
}

/** The steel a plate result asks for, per layer; absent layers are left out. */
export function requiredLayers(
  required: RequiredReinforcement | null | undefined,
): Partial<Record<PlateLayerKey, number>> {
  const out: Partial<Record<PlateLayerKey, number>> = {};
  for (const item of required?.layers ?? []) {
    const key = PLATE_LAYERS.find((k) => RESULT_LAYER[k] === item.layer);
    if (key && Number.isFinite(item.area_per_width))
      out[key] = item.area_per_width;
  }
  return out;
}
