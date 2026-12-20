// The welded groups of an imported machine frame. Its welded frames are joined
// by bolts, pins and bearings, which the import leaves out: rigid members stand
// in for them where they touch two groups (`joinThroughParts`). The import
// window lists the groups with the left-out parts that touch each and which
// they are joined to; a group nothing joins is connected in the Studio.

import type { ImportReport, V3 } from "~/lib/ifc/types";

import { partName, type StepExtract } from "./solids";

export interface StepGroup {
  /** Model member ids, rigid links left out. */
  members: number[];
  /** Supported nodes. */
  supports: number;
  /** Left-out parts that touch it, by name, most first. */
  touching: { name: string; count: number }[];
  /** The other groups rigid links join it to, directly or through others (indices). */
  joined: number[];
  /** It, or a group it is joined to, has a support. */
  held: boolean;
}

interface NodeRow {
  id: number;
  X: number;
  Y: number;
  Z: number;
  nodal_support: number | null;
}

interface MemberRow {
  id: number;
  start_node_id: number;
  end_node_id: number;
  member_type?: string;
  start_offset?: { X: number; Y: number; Z: number } | null;
  end_offset?: { X: number; Y: number; Z: number } | null;
}

// A member's middle is this close to the model member it became [m]: the
// converter moves an end by at most its joint tolerance.
const FOUND = 0.1;

const toModelAxes = (p: V3, shift: V3): V3 => [
  p[0] - shift[0],
  p[2] - shift[1],
  -p[1] - shift[2],
];

function toSegment(p: V3, a: V3, b: V3): number {
  const ab: V3 = [b[0] - a[0], b[1] - a[1], b[2] - a[2]];
  const l2 = ab[0] ** 2 + ab[1] ** 2 + ab[2] ** 2;
  const f =
    l2 > 0
      ? Math.max(
          0,
          Math.min(
            1,
            ((p[0] - a[0]) * ab[0] +
              (p[1] - a[1]) * ab[1] +
              (p[2] - a[2]) * ab[2]) /
              l2,
          ),
        )
      : 0;
  return Math.hypot(
    p[0] - a[0] - ab[0] * f,
    p[1] - a[1] - ab[1] * f,
    p[2] - a[2] - ab[2] * f,
  );
}

/** The model's welded groups, largest first. */
export function connectedGroups(
  step: StepExtract,
  doc: Record<string, unknown>,
  report: ImportReport,
): StepGroup[] {
  const model = doc.model as { nodes: NodeRow[]; members: MemberRow[] };
  const links = model.members.filter((m) => m.member_type === "Rigid");
  const body = {
    nodes: model.nodes,
    members: model.members.filter((m) => m.member_type !== "Rigid"),
  };
  const root = new Map<number, number>();
  const find = (k: number): number => {
    let r = k;
    while (root.has(r) && root.get(r) !== r) r = root.get(r)!;
    for (let x = k; x !== r; ) {
      const next = root.get(x)!;
      root.set(x, r);
      x = next;
    }
    return r;
  };
  for (const m of body.members) {
    const a = find(m.start_node_id);
    const b = find(m.end_node_id);
    root.set(a, a);
    if (a !== b) root.set(b, a);
  }
  const byRoot = new Map<number, MemberRow[]>();
  for (const m of body.members) {
    const r = find(m.start_node_id);
    const list = byRoot.get(r);
    if (list) list.push(m);
    else byRoot.set(r, [m]);
  }
  const groups = [...byRoot.values()].sort(
    (p, q) => q.length - p.length || p[0]!.id - q[0]!.id,
  );
  const groupOfMember = new Map<number, number>();
  groups.forEach((g, i) => {
    for (const m of g) groupOfMember.set(m.id, i);
  });

  const at = new Map(body.nodes.map((n): [number, NodeRow] => [n.id, n]));
  // Where a member's end is: its node, and a welded frame's rigid offset.
  const xyz = (id: number, off?: MemberRow["start_offset"]): V3 => {
    const n = at.get(id)!;
    return [n.X + (off?.X ?? 0), n.Y + (off?.Y ?? 0), n.Z + (off?.Z ?? 0)];
  };
  // Each member of the file → the group its model members are in.
  const groupOfBar = step.extract.members.map((bar) => {
    const a = toModelAxes(bar.start, report.originShift);
    const b = toModelAxes(bar.end, report.originShift);
    const mid: V3 = [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2];
    let best: { group: number; d: number } | null = null;
    for (const m of body.members) {
      const d = toSegment(
        mid,
        xyz(m.start_node_id, m.start_offset),
        xyz(m.end_node_id, m.end_offset),
      );
      if (d <= FOUND && (!best || d < best.d))
        best = { group: groupOfMember.get(m.id)!, d };
    }
    return best?.group ?? null;
  });

  const touching = groups.map(() => new Map<string, number>());
  for (const t of step.touching) {
    const name = partName(step.bodies[t.body]!.name);
    const hit = new Set(
      t.members.map((i) => groupOfBar[i]).filter((g): g is number => g != null),
    );
    for (const g of hit)
      touching[g]!.set(name, (touching[g]!.get(name) ?? 0) + 1);
  }

  const groupOfNode = new Map<number, number>();
  groups.forEach((g, i) => {
    for (const m of g) {
      groupOfNode.set(m.start_node_id, i);
      groupOfNode.set(m.end_node_id, i);
    }
  });
  const joinedRoot = groups.map((_, i) => i);
  const top = (i: number): number => {
    while (joinedRoot[i] !== i) i = joinedRoot[i]!;
    return i;
  };
  for (const l of links) {
    const a = groupOfNode.get(l.start_node_id);
    const b = groupOfNode.get(l.end_node_id);
    if (a === undefined || b === undefined) continue;
    const ra = top(a);
    const rb = top(b);
    if (ra !== rb) joinedRoot[Math.max(ra, rb)] = Math.min(ra, rb);
  }

  const rows = groups.map((g, i) => {
    const nodes = new Set(g.flatMap((m) => [m.start_node_id, m.end_node_id]));
    return {
      members: g.map((m) => m.id),
      supports: [...nodes].filter((id) => at.get(id)!.nodal_support != null)
        .length,
      touching: [...touching[i]!]
        .map(([name, count]) => ({ name, count }))
        .sort((p, q) => q.count - p.count || p.name.localeCompare(q.name)),
      joined: groups
        .map((_, j) => j)
        .filter((j) => j !== i && top(j) === top(i)),
      held: false,
    };
  });
  for (const r of rows)
    r.held = r.supports > 0 || r.joined.some((j) => rows[j]!.supports > 0);
  return rows;
}
