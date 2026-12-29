import { nodesOnAnyMesh } from "./plateGeometry";
import type FERS from "~/types/extendedFERS";
import type { NodeDisplacement, ResultsBundle } from "~/types";
import { memberLocalFrame } from "./calculator2d/memberFrame";
import {
  getLoadCases,
  getLoadCombinations,
  getMembers,
  getNodalSupports,
  getNodes,
  getPlateElements,
  getPlateSurfaces,
  getSections,
} from "./modelTree";
import { collectDiagnostics } from "./resultsDiagnostics";
import { resultVerdict, verdictContextOf } from "./resultVerdict";

/** True when some node is held by a support that exists in the model. */
export function hasSupportedNode(data: FERS): boolean {
  const ids = new Set(getNodalSupports(data).map((s) => s.id));
  return getNodes(data).some(
    (n) => n.nodal_support != null && ids.has(Number(n.nodal_support)),
  );
}

/**
 * Whether the model asks for its natural frequencies and has no load case.
 * Such a model may hang free, as a frame on elastic cords in a vibration
 * test: its rigid-body modes come back at 0 Hz. Under a load it would be a
 * mechanism.
 */
export function asksOnlyForModes(data: FERS): boolean {
  return data.analysis?.modal != null && getLoadCases(data).length === 0;
}

/**
 * Nodes that something is built on: a member end, a plate element's corner, or
 * a point on a plate surface's or opening's boundary. Every other node is loose.
 */
export function connectedNodeIds(data: FERS): Set<number> {
  const ids = new Set<number>();
  for (const m of getMembers(data)) {
    ids.add(m.start_node_id);
    ids.add(m.end_node_id);
  }
  for (const p of getPlateElements(data)) {
    for (const id of p.node_ids ?? []) ids.add(id);
  }
  for (const s of getPlateSurfaces(data)) {
    for (const id of s.boundary_node_ids ?? []) ids.add(id);
    for (const o of s.openings ?? []) {
      for (const id of o.boundary_node_ids ?? []) ids.add(id);
    }
  }
  return ids;
}

/**
 * The first result the solver itself calls a mechanism. The engine adds a
 * `singular_model` error when the equilibrium does not close or the
 * displacements are not deflections (1.89e16 mm on a model with no supports),
 * and still returns the numbers.
 */
export function findMechanism(bundle: ResultsBundle | null | undefined): {
  name: string;
  message: string;
  displacements?: { [nodeId: string]: NodeDisplacement };
  /** A Membrane sheet that sags is the cause, not a support or a release. */
  sheetSags?: true;
} | null {
  for (const r of collectDiagnostics(bundle).results) {
    // The load cases stand where only an earthquake drives a mechanism.
    if (r.kind === "seismic") continue;
    const hit = r.errors.find((e) => e.code === "singular_model");
    if (hit) {
      const results =
        r.kind === "loadcase" ? bundle?.loadcases : bundle?.loadcombinations;
      return {
        name: r.name,
        message: hit.message,
        displacements: results?.[r.key]?.displacement_nodes,
        ...(r.warnings.some((w) => w.code === "membrane_sag") && {
          sheetSags: true as const,
        }),
      };
    }
  }
  return null;
}

/**
 * The load cases that have no equilibrium on their own while every combination
 * solved, in a model with supports or members that work one way only: uplift
 * alone lifts a beam off supports that only take compression. The combinations
 * are what is designed for, so such a solve is no mechanism. The connector's
 * verdict keeps it usable by the same rule (`load_case_alone`). Null when the
 * rule does not hold.
 */
export function loadCasesWithoutEquilibriumAlone(
  bundle: ResultsBundle | null | undefined,
  data: FERS,
): string[] | null {
  if (!bundle) return null;
  const alone = resultVerdict(bundle, verdictContextOf(data)).reasons.find(
    (r) => r.code === "load_case_alone",
  );
  return alone?.in?.length
    ? alone.in.map((label) => label.replace(/^load case /, ""))
    : null;
}

/** Where a mechanism's numbers show it: what moves freely, along which axis. */
export interface MechanismMotion {
  motion: "moves" | "turns";
  axis: "X" | "Y" | "Z";
  /** The node with the largest free displacement or turn. */
  nodeId: number;
  /** Every node past the limit along that axis, ascending. */
  nodeIds: number[];
  /** All nodes move: no support holds the structure along `axis`. */
  whole: boolean;
}

const AXES = ["X", "Y", "Z"] as const;
// A linear solve's rotations stay far below a radian; a free one does not.
const FREE_TURN_RAD = 1;

/**
 * The degree of freedom a mechanism leaves free, read from its displacements:
 * a translation past the model's diagonal (the engine's own `singular_model`
 * test) or a rotation past a radian is no deflection. Translations are read
 * first, since a free rigid-body motion also turns the nodes. Null when
 * nothing passes either limit, e.g. a mechanism the engine caught by
 * equilibrium alone.
 */
export function locateMechanism(
  displacements: { [nodeId: string]: NodeDisplacement } | undefined,
  nodes: { X: number; Y: number; Z: number }[],
): MechanismMotion | null {
  const entries = Object.entries(displacements ?? {});
  if (entries.length === 0) return null;
  const lo = [Infinity, Infinity, Infinity];
  const hi = [-Infinity, -Infinity, -Infinity];
  for (const n of nodes) {
    [n.X, n.Y, n.Z].forEach((v, i) => {
      lo[i] = Math.min(lo[i]!, Number(v) || 0);
      hi[i] = Math.max(hi[i]!, Number(v) || 0);
    });
  }
  const diagonal = nodes.length
    ? Math.hypot(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!)
    : 0;
  const reads = [
    { motion: "moves", fields: ["dx", "dy", "dz"], limit: diagonal },
    { motion: "turns", fields: ["rx", "ry", "rz"], limit: FREE_TURN_RAD },
  ] as const;
  for (const { motion, fields, limit } of reads) {
    if (!(limit > 0)) continue;
    let peak = 0;
    let nodeId = NaN;
    let axis = 0;
    for (const [id, d] of entries) {
      fields.forEach((f, i) => {
        const v = Math.abs(Number(d[f]));
        if (v > peak) {
          peak = v;
          nodeId = Number(id);
          axis = i;
        }
      });
    }
    if (!(peak > limit)) continue;
    const nodeIds = entries
      .filter(([, d]) => Math.abs(Number(d[fields[axis]!])) > limit)
      .map(([id]) => Number(id))
      .sort((a, b) => a - b);
    return {
      motion,
      axis: AXES[axis]!,
      nodeId,
      nodeIds,
      whole: nodeIds.length === entries.length,
    };
  }
  return null;
}

/** Ids of nodes that sit on another node, within a millionth of the model's size. */
export function coincidentNodeIds(
  nodes: { id: number; X: number; Y: number; Z: number }[],
): number[] {
  if (nodes.length < 2) return [];
  // A loop, not Math.max(...values): spread past ~125k nodes throws, and the
  // top bar runs this on every model.
  let extent = 0;
  for (const axis of ["X", "Y", "Z"] as const) {
    let lo = Infinity;
    let hi = -Infinity;
    for (const n of nodes) {
      const v = Number(n[axis]) || 0;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    extent = Math.max(extent, hi - lo);
  }
  const tol = 1e-6 * Math.max(extent, 1);
  const byPlace = new Map<string, number[]>();
  for (const n of nodes) {
    const key = [n.X, n.Y, n.Z]
      .map((v) => Math.round((Number(v) || 0) / tol))
      .join(",");
    byPlace.set(key, [...(byPlace.get(key) ?? []), n.id]);
  }
  return [...byPlace.values()]
    .filter((ids) => ids.length > 1)
    .flat()
    .sort((a, b) => a - b);
}

// Members that do not bend: neither a column nor a beam of a frame.
const NO_BENDING = new Set([
  "Truss",
  "Tension",
  "Compression",
  "Cable",
  "Rigid",
]);
// Steeper than 45° is a column; the check itself uses the real local axes.
const COLUMN_DOT = Math.SQRT1_2;
// Below this strong/weak ratio (tubes, squares) no axis is the minor one.
const MIN_AXIS_RATIO = 1.1;
// A second plane whose beams are this stiff makes the frame ambiguous (a
// corner column with beams both ways).
const SAME_STIFFNESS = 0.9;

type V3 = [number, number, number];
const dot3 = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross3 = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit3 = (a: V3): V3 | null => {
  const l = Math.hypot(...a);
  return l > 1e-12 ? [a[0] / l, a[1] / l, a[2] / l] : null;
};

/**
 * Ids of columns whose frame bends them about their minor axis.
 *
 * FERS takes a member's local frame from global Y, flipping to global Z for a
 * vertical member, so a column at rotation 0 in a frame in the XY plane resists
 * the frame's sway with its weak axis (see XY_PLANE_COLUMN_ROTATION_DEG). A
 * column's frame is the vertical plane through it and the stiffest beam that
 * meets it; with equally stiff beams in two planes it has none.
 */
export function weakAxisColumnIds(data: FERS): number[] {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const sections = new Map(getSections(data).map((s) => [s.id, s]));
  const majorI = (sectionId: number | null | undefined) => {
    const s = sectionId != null ? sections.get(sectionId) : undefined;
    return s ? Math.max(Math.abs(s.i_y), Math.abs(s.i_z)) : 0;
  };

  type Bar = {
    id: number;
    nodes: [number, number];
    dir: V3;
    section: number | null | undefined;
    rotation: number;
  };
  const bars: Bar[] = [];
  for (const m of getMembers(data)) {
    if (NO_BENDING.has(String(m.member_type ?? "Normal"))) continue;
    const a = nodes.get(m.start_node_id);
    const b = nodes.get(m.end_node_id);
    if (!a || !b) continue;
    const dir = unit3([b.X - a.X, b.Y - a.Y, b.Z - a.Z]);
    if (!dir) continue;
    bars.push({
      id: m.id,
      nodes: [m.start_node_id, m.end_node_id],
      dir,
      section: m.section,
      rotation: Number(m.rotation_angle) || 0,
    });
  }
  const atNode = new Map<number, Bar[]>();
  for (const bar of bars)
    for (const n of bar.nodes) atNode.set(n, [...(atNode.get(n) ?? []), bar]);

  const isColumn = (bar: Bar) => Math.abs(bar.dir[1]) >= COLUMN_DOT;

  /** The normal of the column's frame plane, or null when it has none. */
  const frameNormal = (column: Bar): V3 | null => {
    const planes: { n: V3; stiffness: number }[] = [];
    for (const nodeId of column.nodes) {
      for (const beam of atNode.get(nodeId) ?? []) {
        if (beam === column || isColumn(beam)) continue;
        const n = unit3(cross3(column.dir, beam.dir));
        // Only a frame standing in a vertical plane.
        if (!n || Math.abs(n[1]) > 0.1) continue;
        const stiffness = majorI(beam.section);
        const same = planes.find((p) => Math.abs(dot3(p.n, n)) > 0.999);
        if (same) same.stiffness = Math.max(same.stiffness, stiffness);
        else planes.push({ n, stiffness });
      }
    }
    if (planes.length === 0) return null;
    planes.sort((p, q) => q.stiffness - p.stiffness);
    const [best, next] = planes;
    if (next && next.stiffness >= SAME_STIFFNESS * best!.stiffness) return null;
    return best!.n;
  };

  const out: number[] = [];
  for (const column of bars) {
    if (!isColumn(column)) continue;
    const s = column.section != null ? sections.get(column.section) : null;
    if (!s) continue;
    const iy = Math.abs(s.i_y);
    const iz = Math.abs(s.i_z);
    if (
      Math.min(iy, iz) <= 0 ||
      Math.max(iy, iz) / Math.min(iy, iz) < MIN_AXIS_RATIO
    )
      continue;
    const n = frameNormal(column);
    if (!n) continue;
    const frame = memberLocalFrame({
      x: column.dir[0],
      y: column.dir[1],
      z: column.dir[2],
    });
    const th = (column.rotation * Math.PI) / 180;
    const y0: V3 = [frame.localY.x, frame.localY.y, frame.localY.z];
    const z0: V3 = [frame.localZ.x, frame.localZ.y, frame.localZ.z];
    // The section rolled by rotation_angle, local y turning towards local z.
    const y: V3 = [0, 1, 2].map(
      (i) => Math.cos(th) * y0[i]! + Math.sin(th) * z0[i]!,
    ) as V3;
    const z: V3 = [0, 1, 2].map(
      (i) => -Math.sin(th) * y0[i]! + Math.cos(th) * z0[i]!,
    ) as V3;
    const [minor, major] = iy < iz ? [y, z] : [z, y];
    // In-plane bending turns about the plane's normal.
    if (Math.abs(dot3(minor, n)) > Math.abs(dot3(major, n)))
      out.push(column.id);
  }
  return out.sort((a, b) => a - b);
}

/** One line of the model's warnings; `modelWarningText` words it. */
export type ModelWarning =
  | { kind: "noSupports" }
  | { kind: "emptyLoadCases"; count: number }
  | { kind: "noLoadCases" }
  | { kind: "zeroLengthMembers"; ids: number[] }
  | { kind: "coincidentNodes"; ids: number[] }
  | { kind: "weakAxisColumns"; ids: number[] }
  | { kind: "disconnectedNodes"; count: number };

/**
 * What the Model Explorer lists under Warnings, in its order. The top bar's
 * badge counts this same list: each had rules of its own, so the badge could
 * read one more or one less than the lines it pointed to.
 */
export function modelWarnings(data: FERS): ModelWarning[] {
  const out: ModelWarning[] = [];
  // A model hanging free for its natural frequencies needs neither.
  const modesOnly = asksOnlyForModes(data);
  if (getNodalSupports(data).length === 0 && !modesOnly) {
    out.push({ kind: "noSupports" });
  }

  // The case self-weight goes into has a load, even with no rows of its own.
  const options = data.analysis?.options;
  const selfWeightCase = options?.enable_self_weight
    ? options.self_weight_load_case_id
    : null;
  // Every list a load case can hold: a case of member point loads alone was
  // called empty.
  const emptyCases = getLoadCases(data).filter(
    (lc) =>
      lc.id !== selfWeightCase &&
      [
        lc.nodal_loads,
        lc.nodal_moments,
        lc.distributed_loads,
        lc.member_point_loads,
        lc.member_point_moments,
        lc.surface_loads,
        lc.plate_pressures,
        lc.temperature_loads,
      ].every((loads) => (loads?.length ?? 0) === 0),
  );
  if (emptyCases.length > 0) {
    out.push({ kind: "emptyLoadCases", count: emptyCases.length });
  }
  if (
    getLoadCases(data).length === 0 &&
    getLoadCombinations(data).length === 0 &&
    !modesOnly
  ) {
    out.push({ kind: "noLoadCases" });
  }

  const nodes = getNodes(data);
  // By id: a find per member end was members × nodes on every edit, a third
  // of a second on an 8,500-member rack.
  const nodeOf = new Map(nodes.map((n) => [n.id, n]));
  const zeroLength = getMembers(data)
    .filter((m) => {
      const a = nodeOf.get(m.start_node_id);
      const b = nodeOf.get(m.end_node_id);
      return !!a && !!b && Math.hypot(a.X - b.X, a.Y - b.Y, a.Z - b.Z) < 1e-9;
    })
    .map((m) => m.id)
    .sort((a, b) => a - b);
  if (zeroLength.length > 0) {
    out.push({ kind: "zeroLengthMembers", ids: zeroLength });
  }

  const coincident = coincidentNodeIds(nodes);
  if (coincident.length > 0)
    out.push({ kind: "coincidentNodes", ids: coincident });

  const weakColumns = weakAxisColumnIds(data);
  if (weakColumns.length > 0) {
    out.push({ kind: "weakAxisColumns", ids: weakColumns });
  }

  const referenced = connectedNodeIds(data);
  let loose = nodes.filter((n) => !referenced.has(n.id));
  if (loose.length > 0) {
    const meshed = nodesOnAnyMesh(data);
    loose = loose.filter((n) => !meshed.has(n.id));
  }
  if (loose.length > 0)
    out.push({ kind: "disconnectedNodes", count: loose.length });
  return out;
}
