/**
 * The dimensions behind an outline built by `buildFromDimensions`.
 *
 * An edited section is stored in the model as an ordinary `shape_path` — the
 * solver rejects unknown fields on a section, so there is nowhere else to keep
 * "h = 300, t_f = 12" — and reopening it must show those numbers again. Each
 * family's dimensions are read off the outline's own vertices, then the outline
 * is rebuilt from them and compared command by command: a guess that does not
 * reproduce the outline exactly is discarded, so this returns the right
 * dimensions or null, never something close.
 */

import type { ShapeCommand } from "~/types";

import { buildFromDimensions, type SectionDimensions } from "./templates";

interface Cmd {
  command: string;
  y?: number | null;
  z?: number | null;
  r?: number | null;
  center_y?: number | null;
  center_z?: number | null;
  theta0?: number | null;
  theta1?: number | null;
}

const FIELDS = [
  "y",
  "z",
  "r",
  "center_y",
  "center_z",
  "theta0",
  "theta1",
] as const;

/** Relative to the section size; the rebuild is the same arithmetic, so only round-off differs. */
const REL = 1e-7;

function sameOutline(
  a: readonly Cmd[],
  b: readonly Cmd[],
  size: number,
): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const p = a[i]!;
    const q = b[i]!;
    if (p.command !== q.command) return false;
    for (const f of FIELDS) {
      const u = p[f];
      const v = q[f];
      if (u == null && v == null) continue;
      if (u == null || v == null) return false;
      const tol = f === "theta0" || f === "theta1" ? 1e-9 : REL * size;
      if (Math.abs(u - v) > tol) return false;
    }
  }
  return true;
}

function loops(cmds: readonly Cmd[]): Cmd[][] {
  const out: Cmd[][] = [];
  for (const c of cmds) {
    if (c.command === "moveTo" || out.length === 0) out.push([]);
    out[out.length - 1]!.push(c);
  }
  return out;
}

function vertices(cmds: readonly Cmd[]): { y: number; z: number }[] {
  return cmds
    .filter(
      (c) =>
        (c.command === "moveTo" || c.command === "lineTo") &&
        c.y != null &&
        c.z != null,
    )
    .map((c) => ({ y: c.y!, z: c.z! }));
}

const distinct = (xs: number[], tol: number): number[] =>
  [...xs]
    .sort((a, b) => a - b)
    .filter((x, i, s) => i === 0 || x - s[i - 1]! > tol);

function bounds(pts: { y: number; z: number }[]) {
  const ys = pts.map((p) => p.y);
  const zs = pts.map((p) => p.z);
  return {
    yMin: Math.min(...ys),
    yMax: Math.max(...ys),
    zMin: Math.min(...zs),
    zMax: Math.max(...zs),
  };
}

function candidates(cmds: readonly Cmd[]): SectionDimensions[] {
  const arcs = cmds.filter((c) => c.command === "arcTo" && c.r != null);
  const parts = loops(cmds);
  const out: SectionDimensions[] = [];

  if (parts.length === 2 && arcs.length === 2) {
    const rs = arcs.map((a) => a.r!);
    const rOut = Math.max(...rs);
    out.push({ kind: "chs", d: 2 * rOut, t: rOut - Math.min(...rs) });
    return out;
  }

  const pts = vertices(cmds);
  if (pts.length < 3) {
    if (arcs.length === 1) out.push({ kind: "round", d: 2 * arcs[0]!.r! });
    return out;
  }
  const { yMin, yMax, zMin, zMax } = bounds(pts);
  const h = yMax - yMin;
  const b = zMax - zMin;
  const tol = 1e-9 * Math.max(h, b);
  const r = arcs.length ? arcs[0]!.r! : 0;

  if (parts.length === 2) {
    const inner = bounds(vertices(parts[1]!));
    const radius = (loop: readonly Cmd[]) =>
      loop.find((c) => c.command === "arcTo" && c.r != null)?.r ?? 0;
    const t = (h - (inner.yMax - inner.yMin)) / 2;
    const rOut = radius(parts[0]!);
    const rIn = radius(parts[1]!);
    // A concentric hole is the default: left out, it keeps following r_out − t.
    const concentric = Math.abs(rIn - Math.max(0, rOut - t)) <= tol;
    out.push({
      kind: "rhs",
      h,
      b,
      t,
      r_out: rOut,
      ...(concentric ? {} : { r_in: rIn }),
    });
    return out;
  }

  // I and channel: the right-hand flange tip runs yMax, yMax - t_f, ...
  const tip = distinct(
    pts.filter((p) => Math.abs(p.z - zMax) <= tol).map((p) => p.y),
    tol,
  );
  if (tip.length >= 2) {
    const t_f = yMax - tip[tip.length - 2]!;
    const halfWeb = Math.min(...pts.map((p) => Math.abs(p.z)));
    out.push({ kind: "i", h, b, t_f, t_w: 2 * halfWeb, r });
    const webFace = Math.min(
      ...pts.filter((p) => p.z > zMin + tol).map((p) => p.z),
    );
    out.push({ kind: "channel", h, b, t_f, t_w: webFace - zMin, r });
  }

  const ys = distinct(
    pts.map((p) => p.y),
    tol,
  );
  if (ys.length >= 2) {
    out.push({ kind: "angle", h, b, t: ys[1]! - yMin, r_root: r });
  }
  if (tip.length === 2) {
    const t_w = 2 * Math.min(...pts.map((p) => Math.abs(p.z)));
    out.push({ kind: "tee", h, b, t_f: yMax - tip[0]!, t_w });
  }
  return out;
}

/** Sub-nanometre rounding, so a form shows 10.7 rather than 10.700000000000001. */
export const tidy = (dim: SectionDimensions): SectionDimensions =>
  Object.fromEntries(
    Object.entries(dim).map(([k, v]) => [
      k,
      typeof v === "number" ? Number(v.toFixed(10)) : v,
    ]),
  ) as unknown as SectionDimensions;

/** @param commands  SI metres, as `buildFromDimensions` emits them. */
export function dimensionsFromOutline(
  commands: readonly ShapeCommand[],
): SectionDimensions | null {
  const cmds = commands as unknown as readonly Cmd[];
  if (!cmds.length) return null;
  for (const dim of candidates(cmds)) {
    const size = Math.max(dim.h ?? 0, dim.b ?? 0, dim.d ?? 0);
    if (!(size > 0)) continue;
    try {
      const rebuilt = buildFromDimensions(tidy(dim)) as unknown as Cmd[];
      if (sameOutline(rebuilt, cmds, size)) return tidy(dim);
    } catch {
      // Not this family.
    }
  }
  return null;
}

/** Multiplies every length in an outline; `factor` converts between units. */
export function scaleOutline(
  commands: readonly ShapeCommand[],
  factor: number,
): ShapeCommand[] {
  if (factor === 1) return commands.map((c) => ({ ...c }));
  return commands.map((c) => {
    const s = { ...c } as unknown as Cmd;
    for (const f of ["y", "z", "r", "center_y", "center_z"] as const) {
      if (s[f] != null) s[f] = s[f]! * factor;
    }
    return s as unknown as ShapeCommand;
  });
}
