// Per-member effective (buckling) lengths from a linear buckling solve run with
// `analysis.buckling.member_effective_lengths`. The engine assigns each member
// and bending direction L_cr = π·√(E·I / (λ_mode·|N|)) from the lowest mode
// that bends it, and leaves any system-length cap to the design code.
import type { BucklingResults } from "~/types";

export interface BucklingLengthRow {
  memberId: number;
  /** Reference axial force, compression positive, model units. */
  axialForce: number | null;
  lengthY: number | null;
  modeY: number | null;
  alphaY: number | null;
  lengthZ: number | null;
  modeZ: number | null;
  alphaZ: number | null;
}

/** Labels beyond this many make the view unreadable and cost a sprite each. */
export const BUCKLING_LABEL_CAP = 400;

export function bucklingLengthRows(
  buckling: BucklingResults | null | undefined,
): BucklingLengthRow[] {
  return (buckling?.member_effective_lengths ?? []).map((m) => ({
    memberId: m.member_id,
    axialForce: m.about_y?.axial_force ?? m.about_z?.axial_force ?? null,
    lengthY: m.about_y?.effective_length ?? null,
    modeY: m.about_y?.mode ?? null,
    alphaY: m.about_y?.critical_load_factor ?? null,
    lengthZ: m.about_z?.effective_length ?? null,
    modeZ: m.about_z?.mode ?? null,
    alphaZ: m.about_z?.critical_load_factor ?? null,
  }));
}

/**
 * The members to label while buckling mode `mode` (1-based id) is shown: those
 * whose length comes from that mode, visible, and within the selection when
 * there is one. The most compressed first, at most `cap`.
 */
export function bucklingLabelRows(
  rows: BucklingLengthRow[],
  mode: number,
  isVisible: (memberId: number) => boolean,
  selected: number[],
  cap: number = BUCKLING_LABEL_CAP,
): BucklingLengthRow[] {
  const inSelection = new Set(selected);
  return rows
    .filter((r) => r.modeY === mode || r.modeZ === mode)
    .filter(
      (r) =>
        isVisible(r.memberId) &&
        (inSelection.size === 0 || inSelection.has(r.memberId)),
    )
    .sort((a, b) => (b.axialForce ?? 0) - (a.axialForce ?? 0))
    .slice(0, cap);
}

interface Point3 {
  X: number;
  Y: number;
  Z: number;
}

export interface LabelMemberGeometry {
  startNodeId: number;
  endNodeId: number;
  start: Point3;
  end: Point3;
}

export interface BucklingLabelRun {
  text: string;
  memberIds: number[];
  /** The label sits halfway along this member. */
  anchorMemberId: number;
}

// 1 − cos(0.8°): segments of one generated upright are collinear to rounding.
const COLLINEAR_TOL = 1e-4;

/**
 * One label per straight run of connected members whose labels read the same:
 * a column split at every bracing node otherwise stacks one identical label per
 * segment. The label goes on the segment nearest the run's middle, not on the
 * middle itself, which on an even split is a joint shared with the beams.
 * `rows` keep their order (most compressed first); a run ranks by its first
 * row. At most `cap` runs.
 */
export function bucklingLabelRuns(
  rows: BucklingLengthRow[],
  textOf: (row: BucklingLengthRow) => string,
  geometryOf: (memberId: number) => LabelMemberGeometry | undefined,
  cap: number = BUCKLING_LABEL_CAP,
): BucklingLabelRun[] {
  const items = rows.flatMap((row) => {
    const g = geometryOf(row.memberId);
    if (!g) return [];
    const dx = g.end.X - g.start.X;
    const dy = g.end.Y - g.start.Y;
    const dz = g.end.Z - g.start.Z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-12) return [];
    const dir = [dx / len, dy / len, dz / len] as const;
    return [{ id: row.memberId, text: textOf(row), g, dir }];
  });

  const parent = items.map((_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) i = parent[i] = parent[parent[i]!]!;
    return i;
  };
  const atNode = new Map<number, number[]>();
  items.forEach((it, i) => {
    for (const n of [it.g.startNodeId, it.g.endNodeId]) {
      const list = atNode.get(n);
      if (list) list.push(i);
      else atNode.set(n, [i]);
    }
  });
  for (const list of atNode.values()) {
    for (let a = 0; a < list.length; a++) {
      for (let b = a + 1; b < list.length; b++) {
        const A = items[list[a]!]!;
        const B = items[list[b]!]!;
        if (A.text !== B.text) continue;
        const dot =
          A.dir[0] * B.dir[0] + A.dir[1] * B.dir[1] + A.dir[2] * B.dir[2];
        if (1 - Math.abs(dot) > COLLINEAR_TOL) continue;
        parent[find(list[a]!)] = find(list[b]!);
      }
    }
  }

  const byRoot = new Map<number, number[]>();
  items.forEach((_, i) => {
    const r = find(i);
    const list = byRoot.get(r);
    if (list) list.push(i);
    else byRoot.set(r, [i]);
  });

  const runs: BucklingLabelRun[] = [];
  const seen = new Set<number>();
  for (let i = 0; i < items.length && runs.length < cap; i++) {
    const root = find(i);
    if (seen.has(root)) continue;
    seen.add(root);
    const members = byRoot.get(root)!.map((k) => items[k]!);
    const first = members[0]!;
    const origin = first.g.start;
    const along = (p: Point3) =>
      (p.X - origin.X) * first.dir[0] +
      (p.Y - origin.Y) * first.dir[1] +
      (p.Z - origin.Z) * first.dir[2];
    const spans = members.map((m) => {
      const a = along(m.g.start);
      const b = along(m.g.end);
      return { id: m.id, lo: Math.min(a, b), hi: Math.max(a, b) };
    });
    const mid =
      (Math.min(...spans.map((s) => s.lo)) +
        Math.max(...spans.map((s) => s.hi))) /
      2;
    let host = spans[0]!;
    for (const s of spans) {
      if (
        Math.abs((s.lo + s.hi) / 2 - mid) <
        Math.abs((host.lo + host.hi) / 2 - mid)
      )
        host = s;
    }
    runs.push({
      text: first.text,
      memberIds: members.map((m) => m.id),
      anchorMemberId: host.id,
    });
  }
  return runs;
}

export function formatLength(value: number): string {
  const a = Math.abs(value);
  return a >= 100
    ? value.toFixed(0)
    : a >= 10
      ? value.toFixed(1)
      : value.toFixed(2);
}

/** "y′ 2.82 m", or both directions when both come from `mode`. */
export function bucklingLabelText(
  row: BucklingLengthRow,
  mode: number,
  toDisplayLength: (v: number) => number,
  unit: string,
): string {
  const parts: string[] = [];
  if (row.modeY === mode && row.lengthY != null) {
    parts.push(`y′ ${formatLength(toDisplayLength(row.lengthY))}`);
  }
  if (row.modeZ === mode && row.lengthZ != null) {
    parts.push(`z′ ${formatLength(toDisplayLength(row.lengthZ))}`);
  }
  return `${parts.join(" · ")} ${unit}`;
}
