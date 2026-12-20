// A name to read an outline section by, when it matched no catalogue entry:
// "≈ RHS 60x40x3.2", measured from the drawn tube. The "≈" says it is not the
// catalogue's section: its numbers stay those of the outline.

import type { P2 } from "~/lib/ifc/types";

import { loopArea, type Piece } from "./section";

export const APPROX = "≈";

/** Millimetres to 0.1 mm, without trailing zeros: 0.0603 → "60.3". */
const mm = (v: number) => String(Math.round(v * 1e4) / 10);

function box(loop: Piece[]) {
  let x0 = Infinity,
    x1 = -Infinity,
    y0 = Infinity,
    y1 = -Infinity;
  const take = (p: P2) => {
    x0 = Math.min(x0, p[0]);
    x1 = Math.max(x1, p[0]);
    y0 = Math.min(y0, p[1]);
    y1 = Math.max(y1, p[1]);
  };
  for (const p of loop)
    if (p.kind === "line") {
      take(p.a);
      take(p.b);
    } else {
      take([p.c[0] + p.r * Math.cos(p.a0), p.c[1] + p.r * Math.sin(p.a0)]);
      const end = p.a0 + p.sweep;
      take([p.c[0] + p.r * Math.cos(end), p.c[1] + p.r * Math.sin(end)]);
    }
  return { x0, x1, y0, y1 };
}

/** One circle, in arcs about one centre: its centre and radius. */
function circle(loop: Piece[], tol: number): { c: P2; r: number } | null {
  const first = loop[0];
  if (first?.kind !== "arc") return null;
  let sweep = 0;
  for (const p of loop) {
    if (
      p.kind !== "arc" ||
      Math.abs(p.r - first.r) > tol ||
      Math.hypot(p.c[0] - first.c[0], p.c[1] - first.c[1]) > tol
    )
      return null;
    sweep += p.sweep;
  }
  return Math.abs(Math.abs(sweep) - 2 * Math.PI) < 1e-6
    ? { c: first.c, r: first.r }
    : null;
}

/** Straight sides along the section's axes, and quarter-circle corners or none. */
function rectangular(loop: Piece[], tol: number): boolean {
  let corners = 0;
  for (const p of loop)
    if (p.kind === "line") {
      if (Math.abs(p.b[0] - p.a[0]) > tol && Math.abs(p.b[1] - p.a[1]) > tol)
        return false;
    } else {
      if (Math.abs(Math.abs(p.sweep) - Math.PI / 2) > 1e-6) return false;
      corners++;
    }
  return corners === 0 || corners === 4;
}

/**
 * "≈ RHS 60x40x3.2", "≈ SHS 80x80x4", "≈ CHS 60.3x4": a tube read off its
 * outline (outer loop, one hole, one wall thickness all round). Null for any
 * other shape. The loops are in the section's own axes, as `solids` gives them.
 */
export function tubeName(loops: Piece[][]): string | null {
  if (loops.length !== 2) return null;
  const [outer, hole] = loops as [Piece[], Piece[]];
  const b = box(outer);
  // A whole circle is one arc whose two ends are one point: its box is that point.
  const size = Math.max(
    b.x1 - b.x0,
    b.y1 - b.y0,
    ...outer.map((p) => (p.kind === "arc" ? 2 * p.r : 0)),
  );
  const tol = 1e-6 * size + 1e-9;

  const o = circle(outer, tol);
  const i = circle(hole, tol);
  if (o && i) {
    if (Math.hypot(o.c[0] - i.c[0], o.c[1] - i.c[1]) > tol || i.r >= o.r)
      return null;
    return `${APPROX} CHS ${mm(2 * o.r)}x${mm(o.r - i.r)}`;
  }

  if (!rectangular(outer, tol) || !rectangular(hole, tol)) return null;
  const h = box(hole);
  const tx = (b.x1 - b.x0 - (h.x1 - h.x0)) / 2;
  const ty = (b.y1 - b.y0 - (h.y1 - h.y0)) / 2;
  const t = (tx + ty) / 2;
  if (
    !(t > 0) ||
    Math.abs(tx - ty) > 0.01 * t ||
    Math.abs(h.x0 - b.x0 - tx) > 0.01 * t ||
    Math.abs(h.y0 - b.y0 - ty) > 0.01 * t
  )
    return null;
  const [long, short] = [b.y1 - b.y0, b.x1 - b.x0]
    .map(mm)
    .sort((p, q) => Number(q) - Number(p)) as [string, string];
  return `${APPROX} ${long === short ? "SHS" : "RHS"} ${long}x${short}x${mm(t)}`;
}

/** "≈ Ø20": a solid round bar, one circle. */
export function roundName(loops: Piece[][]): string | null {
  if (loops.length !== 1) return null;
  const r = Math.max(...loops[0]!.map((p) => (p.kind === "arc" ? p.r : 0)));
  const c = circle(loops[0]!, 1e-6 * r + 1e-9);
  return c ? `${APPROX} Ø${mm(2 * c.r)}` : null;
}

/** "≈ FL 250x15": a solid rectangle, a flat bar. */
export function flatName(loops: Piece[][]): string | null {
  const loop = loops.length === 1 ? loops[0]! : null;
  if (!loop || loop.some((p) => p.kind !== "line")) return null;
  const b = box(loop);
  const size = Math.max(b.x1 - b.x0, b.y1 - b.y0);
  // Square sides are not enough (an I has them too): it fills its box.
  const filled = (b.x1 - b.x0) * (b.y1 - b.y0);
  if (
    !rectangular(loop, 1e-6 * size + 1e-9) ||
    Math.abs(Math.abs(loopArea(loop)) - filled) > 1e-6 * filled
  )
    return null;
  const [long, short] = [b.y1 - b.y0, b.x1 - b.x0]
    .map(mm)
    .sort((p, q) => Number(q) - Number(p)) as [string, string];
  return `${APPROX} FL ${long}x${short}`;
}
