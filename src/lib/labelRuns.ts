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

export interface LabelRun<Row> {
  text: string;
  /** The first row of the run, in the order given. */
  row: Row;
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
 * `rows` keep their order; a run ranks by its first row. At most `cap` runs, and
 * two rows that read the same share a label only where `joins` lets them.
 */
export function labelRuns<Row extends { memberId: number }>(
  rows: Row[],
  textOf: (row: Row) => string,
  geometryOf: (memberId: number) => LabelMemberGeometry | undefined,
  cap = Infinity,
  joins: (a: Row, b: Row) => boolean = () => true,
): LabelRun<Row>[] {
  const items = rows.flatMap((row) => {
    const g = geometryOf(row.memberId);
    if (!g) return [];
    const dx = g.end.X - g.start.X;
    const dy = g.end.Y - g.start.Y;
    const dz = g.end.Z - g.start.Z;
    const len = Math.hypot(dx, dy, dz);
    if (len < 1e-12) return [];
    const dir = [dx / len, dy / len, dz / len] as const;
    return [{ id: row.memberId, row, text: textOf(row), g, dir }];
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
        if (A.text !== B.text || !joins(A.row, B.row)) continue;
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

  const runs: LabelRun<Row>[] = [];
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
      row: first.row,
      memberIds: members.map((m) => m.id),
      anchorMemberId: host.id,
    });
  }
  return runs;
}
