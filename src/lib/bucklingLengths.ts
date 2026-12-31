// Per-member effective (buckling) lengths from a linear buckling solve run with
// `analysis.buckling.member_effective_lengths`. The engine assigns each member
// and bending direction L_cr = π·√(E·I / (λ_mode·|N|)) from the lowest mode
// that bends it, and leaves any system-length cap to the design code.
import { labelRuns, type LabelMemberGeometry } from "~/lib/labelRuns";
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

export const bucklingLabelRuns = (
  rows: BucklingLengthRow[],
  textOf: (row: BucklingLengthRow) => string,
  geometryOf: (memberId: number) => LabelMemberGeometry | undefined,
  cap: number = BUCKLING_LABEL_CAP,
) => labelRuns(rows, textOf, geometryOf, cap);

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
