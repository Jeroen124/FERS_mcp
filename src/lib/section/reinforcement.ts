/**
 * Reinforcement of a solid concrete rectangle as an engineer gives it: bars per
 * face, cover and links. The model stores bar positions (`Section.reinforcement`,
 * which the engine's EN 1992-1-1 check reads); these go both ways.
 *
 * Lengths are in whatever unit the caller's `dy`/`dz` are in. Local y is the
 * depth (ShapePath y), so for a horizontal member without roll the −y face is
 * the underside.
 */

import type { ReinforcingBar, Section, SectionReinforcement } from "~/types";

export interface FaceBars {
  count: number;
  diameter: number;
}

export interface LinkLayout {
  diameter: number;
  /** Along the member. */
  spacing: number;
  /** Legs along local y, which carry V_y. */
  legsY: number;
  /** Legs along local z, which carry V_z. */
  legsZ: number;
}

export interface RebarLayout {
  /** To the links, or to the bars where there are none. */
  cover: number;
  /** One layer at the −y face. */
  bottom?: FaceBars | null;
  /** One layer at the +y face. */
  top?: FaceBars | null;
  /** Per side face, spread evenly between the two layers. */
  sides?: FaceBars | null;
  links?: LinkLayout | null;
  /** In the model's stress unit; absent: the engine's 500 MPa. */
  fYk?: number | null;
}

/**
 * The sides of a solid rectangle along local y and z, or null when the section
 * is not one. The engine's own rule (`rectangle` in its ec5.rs): A and both I
 * must agree with dy·dz and dy·dz³/12 within 1 %.
 */
export function rectangleSides(
  s: Pick<Section, "area" | "i_y" | "i_z">,
): { dy: number; dz: number } | null {
  const { area, i_y, i_z } = s;
  if (!(area > 0) || !(i_y > 0) || !(i_z > 0)) return null;
  const dy = Math.sqrt((12 * i_z) / area);
  const dz = area / dy;
  if (Math.abs((dy * dz ** 3) / 12 - i_y) > 0.01 * i_y) return null;
  return { dy, dz };
}

// Positions are sums of halves and covers: without this a bar at 200 mm is
// stored as 0.19999999999999998.
const tidy = (v: number) => Number(v.toPrecision(12));

const used = (f: FaceBars | null | undefined): f is FaceBars =>
  !!f && f.count > 0 && f.diameter > 0;

export type LayoutError = "noWidth" | "noDepth";

/** Bar centres from the centroid for a layout in a `dy` × `dz` rectangle. */
export function barsOfLayout(
  dy: number,
  dz: number,
  layout: RebarLayout,
): ReinforcingBar[] | { error: LayoutError } {
  const inset = layout.cover + (layout.links?.diameter ?? 0);
  const bars: ReinforcingBar[] = [];
  const atDepth = (diameter: number) => dy / 2 - inset - diameter / 2;
  const atWidth = (diameter: number) => dz / 2 - inset - diameter / 2;
  const faces = [layout.bottom, layout.top, layout.sides].filter(used);
  if (faces.some((f) => atWidth(f.diameter) < 0)) return { error: "noWidth" };
  if (faces.some((f) => atDepth(f.diameter) < 0)) return { error: "noDepth" };
  // Bars of one layer side by side: touching is the most a width can hold.
  const room = (1 + 1e-9) * (dz - 2 * inset);
  const layers = [layout.bottom, layout.top].filter(used);
  if (layers.some((f) => f.count * f.diameter > room))
    return { error: "noWidth" };

  const layer = ({ count, diameter }: FaceBars, y: number) => {
    const reach = atWidth(diameter);
    for (let i = 0; i < count; i++)
      bars.push({
        y: tidy(y),
        z: count === 1 ? 0 : tidy(-reach + (2 * reach * i) / (count - 1)),
        diameter,
      });
  };
  if (used(layout.bottom))
    layer(layout.bottom, -atDepth(layout.bottom.diameter));
  if (used(layout.top)) layer(layout.top, atDepth(layout.top.diameter));
  if (used(layout.sides)) {
    const { count, diameter } = layout.sides;
    const low = -atDepth(
      used(layout.bottom) ? layout.bottom.diameter : diameter,
    );
    const high = atDepth(used(layout.top) ? layout.top.diameter : diameter);
    if ((1 + 1e-9) * (high - low) < (count + 1) * diameter)
      return { error: "noDepth" };
    const z = tidy(atWidth(diameter));
    for (let i = 1; i <= count; i++) {
      const y = tidy(low + ((high - low) * i) / (count + 1));
      bars.push({ y, z: -z, diameter }, { y, z, diameter });
    }
  }
  return bars;
}

/** `Section.reinforcement` for a layout, or the reason it does not fit. */
export function reinforcementOfLayout(
  dy: number,
  dz: number,
  layout: RebarLayout,
): SectionReinforcement | { error: LayoutError } {
  const bars = barsOfLayout(dy, dz, layout);
  return "error" in bars ? bars : reinforcementOfBars(bars, layout);
}

/** Bars with the links and the strength of their layout, as a section stores them. */
export function reinforcementOfBars(
  bars: ReinforcingBar[],
  { links, fYk }: Pick<RebarLayout, "links" | "fYk">,
): SectionReinforcement {
  return {
    bars,
    ...(links && links.diameter > 0 && links.spacing > 0
      ? {
          links: {
            diameter: links.diameter,
            spacing: links.spacing,
            legs_y: links.legsY,
            legs_z: links.legsZ,
          },
        }
      : {}),
    ...(fYk != null ? { f_yk: fYk } : {}),
  };
}

/**
 * The layout a set of bars was made from, or null when they are not bars per
 * face (positions typed by hand or sent by a script): those stay as they are.
 */
export function layoutOfReinforcement(
  dy: number,
  dz: number,
  r: SectionReinforcement,
): RebarLayout | null {
  const tol = 1e-6 * Math.max(dy, dz);
  const same = (a: number, b: number) => Math.abs(a - b) <= tol;
  const linkDia = r.links?.diameter ?? 0;
  const links: LinkLayout | null = r.links
    ? {
        diameter: r.links.diameter,
        spacing: r.links.spacing,
        legsY: r.links.legs_y ?? 2,
        legsZ: r.links.legs_z ?? 2,
      }
    : null;
  const bars = [...(r.bars ?? [])].sort((a, b) => a.y - b.y || a.z - b.z);
  if (bars.length === 0) return null;

  const layers: ReinforcingBar[][] = [];
  for (const bar of bars) {
    const last = layers[layers.length - 1];
    if (last && same(last[0]!.y, bar.y)) last.push(bar);
    else layers.push([bar]);
  }
  const face = (layer: ReinforcingBar[] | undefined): FaceBars | null =>
    layer && layer.every((b) => same(b.diameter, layer[0]!.diameter))
      ? { count: layer.length, diameter: layer[0]!.diameter }
      : null;
  // Side bars come two to a level, at ±z; a face layer is anything else at the
  // lowest or highest level.
  const isSidePair = (layer: ReinforcingBar[]) =>
    layer.length === 2 && same(layer[0]!.z, -layer[1]!.z) && layer[0]!.z < -tol;
  const first = layers[0]!;
  const last = layers[layers.length - 1]!;
  const bottomLayer = first[0]!.y < -tol ? first : undefined;
  const topLayer =
    last[0]!.y > tol && (layers.length > 1 || !bottomLayer) ? last : undefined;
  const middle = layers.filter((l) => l !== bottomLayer && l !== topLayer);

  const candidates: RebarLayout[] = [];
  const build = (
    bottom: ReinforcingBar[] | undefined,
    top: ReinforcingBar[] | undefined,
    side: ReinforcingBar[][],
  ) => {
    if (!side.every(isSidePair)) return;
    const sideDia = side[0]?.[0]?.diameter;
    if (side.some((l) => !same(l[0]!.diameter, sideDia!))) return;
    const b = face(bottom);
    const t = face(top);
    if ((bottom && !b) || (top && !t)) return;
    const cover = b
      ? dy / 2 + bottom![0]!.y - b.diameter / 2 - linkDia
      : t
        ? dy / 2 - top![0]!.y - t.diameter / 2 - linkDia
        : dz / 2 - side[0]![1]!.z - sideDia! / 2 - linkDia;
    candidates.push({
      cover,
      bottom: b,
      top: t,
      sides: side.length ? { count: side.length, diameter: sideDia! } : null,
      links,
      fYk: r.f_yk ?? null,
    });
  };
  build(bottomLayer, topLayer, middle);
  // Side bars alone: every level is a pair, the lowest and highest too.
  build(undefined, undefined, layers);

  for (const layout of candidates) {
    if (!(layout.cover > -tol)) continue;
    const again = barsOfLayout(dy, dz, layout);
    if ("error" in again || again.length !== bars.length) continue;
    const sorted = [...again].sort((a, b) => a.y - b.y || a.z - b.z);
    if (
      sorted.every(
        (bar, i) =>
          same(bar.y, bars[i]!.y) &&
          same(bar.z, bars[i]!.z) &&
          same(bar.diameter, bars[i]!.diameter),
      )
    )
      return { ...layout, cover: Math.max(tidy(layout.cover), 0) };
  }
  return null;
}

/** Total area of the longitudinal bars. */
export function barArea(r: SectionReinforcement | null | undefined): number {
  return (r?.bars ?? []).reduce(
    (sum, b) => sum + (Math.PI * b.diameter ** 2) / 4,
    0,
  );
}

/**
 * "4ø20 + 2ø12, ø8–200": bars by diameter, largest first, then the links.
 * `length` writes a length of the model in the reader's unit, without the unit;
 * `size` names a diameter that has a bar size, "4 #8 + 2 #5, #3@8".
 */
export function reinforcementSummary(
  r: SectionReinforcement | null | undefined,
  length: (modelLength: number) => string,
  size?: (modelDiameter: number) => string | null,
): string {
  const counts = new Map<number, number>();
  for (const b of r?.bars ?? [])
    counts.set(b.diameter, (counts.get(b.diameter) ?? 0) + 1);
  const bars = [...counts.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([d, n]) => {
      const name = size?.(d);
      return name ? `${n} ${name}` : `${n}ø${length(d)}`;
    })
    .join(" + ");
  const links = r?.links ? barsAtSpacing(r.links, length, size) : "";
  return [bars, links].filter(Boolean).join(", ");
}

/** "ø8–200", or "#3@8" where the diameter is a bar size. */
export function barsAtSpacing(
  { diameter, spacing }: { diameter: number; spacing: number },
  length: (modelLength: number) => string,
  size?: (modelDiameter: number) => string | null,
): string {
  const name = size?.(diameter);
  return name
    ? `${name}@${length(spacing)}`
    : `ø${length(diameter)}–${length(spacing)}`;
}
