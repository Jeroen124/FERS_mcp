// Centre lines from a BIM model → bars that share nodes.
//
// In a physical model the bars stop at each other's faces: a beam ends at the
// column flange, half a column depth short of the column's centre line. An
// analysis model needs them to meet. Each end is therefore moved ALONG ITS OWN
// AXIS to the axis of the bar it lands on, and that bar is cut there. Moving
// along the axis keeps a diagonal aimed where it was drawn; projecting it
// square onto the other bar would shift a 45° brace by half the column depth.

import { add, cross, dot, length, scale, sub, unit } from "./placement";
import type { V3 } from "./types";

export interface Bar {
  a: V3;
  b: V3;
  /** Largest outside size of the section [m]. */
  size: number;
  /** 0 column, 1 beam, 2 brace: a joint sits on the lowest rank's axis. */
  rank: 0 | 1 | 2;
  /** Larger second moment [m⁴]: breaks a tie in rank. */
  stiffness: number;
  /** Pin-ended. Never cut: two pieces of an axial bar are a mechanism. */
  axial: boolean;
  /** Where each end is welded to another bar (its index), the joint on that bar's axis. */
  anchors?: [Anchor | null, Anchor | null];
  /** Stations that must be a node: where something else is joined to it [m from a]. */
  taps?: number[];
}

export interface Anchor {
  bar: number;
  at: V3;
}

export interface ConnectOptions {
  gap: number;
  braceReach: number;
  /**
   * Joints only where bars meet as drawn: every reach below is the gap alone,
   * not half a section more, and columns are not stacked through a floor.
   */
  asDrawn?: boolean;
}

export interface Topology {
  nodes: V3[];
  /** Per bar, its node indices from start to end; empty when it collapsed to a point. */
  chains: number[][];
  /** Per bar, the station of each node of its chain [m from a]: where the bar meets that joint; 0 and its length at the ends. */
  stations: number[][];
  movedEnds: number;
  largestMove: number;
  /** Per bar, the node of each of its `taps`. */
  taps: number[][];
}

// Below sin 20° two bars are taken as running alongside each other: their
// axes have no usable meeting point.
const PARALLEL_SIN2 = 0.35 ** 2;
const CELL = 2;
// A floor between two storeys' columns is thinner than this [m].
const STACK_REACH = 0.6;

interface Cut {
  bar: number;
  /** Where it was found along the bar [m from a], and where it sits after merging. */
  at: number;
  t: number;
  /** Stiffness of what lands here: the stiffest arrival places a merged joint. */
  weight: number;
  point: number;
  /** A tap: it joins the joint it falls in, and never makes or moves one. */
  tap?: boolean;
}

const lerp = (a: V3, b: V3, f: number): V3 => [
  a[0] + (b[0] - a[0]) * f,
  a[1] + (b[1] - a[1]) * f,
  a[2] + (b[2] - a[2]) * f,
];

export function connectBars(bars: Bar[], o: ConnectOptions): Topology {
  const n = bars.length;
  // How far past its axis a section reaches for a joint.
  const half = (size: number) => (o.asDrawn ? 0 : size / 2);
  const len = bars.map((bar) => length(sub(bar.b, bar.a)));
  const dir = bars.map((bar) => unit(sub(bar.b, bar.a)));

  // Points that may become one node: bar ends (2i start, 2i+1 end), then cuts.
  const parent: number[] = Array.from({ length: 2 * n }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]!]!;
      i = parent[i]!;
    }
    return i;
  };
  const union = (a: number, b: number) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[Math.max(ra, rb)] = Math.min(ra, rb);
  };
  const cuts: Cut[] = [];
  const cutsOf: Cut[][] = bars.map(() => []);
  const addCut = (
    bar: number,
    t: number,
    weight: number,
    tap = false,
  ): number => {
    const cut: Cut = { bar, at: t, t, weight, point: parent.length, tap };
    parent.push(cut.point);
    cuts.push(cut);
    cutsOf[bar]!.push(cut);
    return cut.point;
  };
  const endPos = (e: number): V3 =>
    e % 2 === 0 ? bars[e >> 1]!.a : bars[e >> 1]!.b;

  // ── which bars pass near a point ──
  const cellKey = (p: V3) =>
    `${Math.floor(p[0] / CELL)},${Math.floor(p[1] / CELL)},${Math.floor(p[2] / CELL)}`;
  const grid = new Map<string, number[]>();
  const samples: V3[][] = bars.map((bar, i) => {
    const steps = Math.max(1, Math.ceil(len[i]! / (CELL / 2)));
    const pts: V3[] = [];
    for (let k = 0; k <= steps; k++) pts.push(lerp(bar.a, bar.b, k / steps));
    return pts;
  });
  samples.forEach((pts, i) => {
    let last = "";
    for (const p of pts) {
      const key = cellKey(p);
      if (key === last) continue;
      last = key;
      const list = grid.get(key);
      if (!list) grid.set(key, [i]);
      else if (list[list.length - 1] !== i) list.push(i);
    }
  });
  const near = (p: V3, into: Set<number>) => {
    const c = [
      Math.floor(p[0] / CELL),
      Math.floor(p[1] / CELL),
      Math.floor(p[2] / CELL),
    ];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const i of grid.get(
            `${c[0]! + dx},${c[1]! + dy},${c[2]! + dz}`,
          ) ?? [])
            into.add(i);
    return into;
  };

  // ── ends welded to a bar: the joint is where the solids touch ──
  const anchored = new Set<number>();
  bars.forEach((bar, i) => {
    bar.anchors?.forEach((anchor, k) => {
      if (!anchor) return;
      const j = anchor.bar;
      const t = dot(sub(anchor.at, bars[j]!.a), dir[j]!);
      const e = 2 * i + k;
      if (t <= o.gap) union(e, 2 * j);
      else if (t >= len[j]! - o.gap) union(e, 2 * j + 1);
      else if (bars[j]!.axial) return;
      else union(e, addCut(j, t, bar.stiffness));
      anchored.add(e);
    });
  });

  // ── stations something else is joined to ──
  const tapPoints = bars.map((bar, i) =>
    (bar.taps ?? []).map((t) => {
      if (t <= o.gap) return 2 * i;
      if (t >= len[i]! - o.gap) return 2 * i + 1;
      if (bar.axial) return t < len[i]! / 2 ? 2 * i : 2 * i + 1;
      return addCut(i, t, 0, true);
    }),
  );

  // ── ends that already touch ──
  for (let e = 0; e < 2 * n; e++) {
    const p = endPos(e);
    for (const j of near(p, new Set())) {
      for (const f of [2 * j, 2 * j + 1]) {
        if (f <= e || f >> 1 === e >> 1) continue;
        if (length(sub(endPos(f), p)) <= o.gap) union(e, f);
      }
    }
  }

  // ── columns stacked through a floor ──
  // Storey-high columns stop under the slab and start again on top of it; the
  // slab is not read, so nothing else would join them.
  for (let e = 0; e < 2 * n && !o.asDrawn; e++) {
    const i = e >> 1;
    if (bars[i]!.rank !== 0) continue;
    const E = endPos(e);
    const out = e % 2 === 0 ? scale(dir[i]!, -1) : dir[i]!;
    // Only the nearest end ahead: a short piece in between keeps its length.
    let best: { f: number; s: number } | null = null;
    for (const j of near(E, new Set())) {
      if (j === i || bars[j]!.rank !== 0) continue;
      for (const f of [2 * j, 2 * j + 1]) {
        const facing = f % 2 === 0 ? scale(dir[j]!, -1) : dir[j]!;
        if (dot(out, facing) > -0.999) continue;
        const v = sub(endPos(f), E);
        const s = dot(v, out);
        if (s < -o.gap || s > STACK_REACH) continue;
        if (length(cross(v, out)) > o.gap) continue;
        if (!best || s < best.s - 1e-9 || (s <= best.s + 1e-9 && f < best.f))
          best = { f, s };
      }
    }
    if (best) union(e, best.f);
  }

  /** Lands end `e` on the bar it points at, if one is within reach. */
  const attachEnd = (e: number, minReach: number) => {
    const i = e >> 1;
    const M = bars[i]!;
    const E = endPos(e);
    const out = e % 2 === 0 ? scale(dir[i]!, -1) : dir[i]!;
    let best: { j: number; s: number; t: number; slack: number } | null = null;
    for (const j of near(E, new Set())) {
      const R = bars[j]!;
      if (j === i || R.axial) continue;
      if (find(e) === find(2 * j) || find(e) === find(2 * j + 1)) continue;
      const b = dot(out, dir[j]!);
      const sin2 = 1 - b * b;
      if (sin2 < PARALLEL_SIN2) continue;
      const sin = Math.sqrt(sin2);
      // Closest points of the two axes: E + s·out on this bar, R.a + t·dir on the other.
      const w = sub(E, R.a);
      const d = dot(out, w);
      const g = dot(dir[j]!, w);
      const s = (b * g - d) / sin2;
      const t = (g - b * d) / sin2;
      const apart = length(
        sub(add(E, scale(out, s)), add(R.a, scale(dir[j]!, t))),
      );
      if (apart > half(M.size) + half(R.size) + o.gap) continue;
      const reach = Math.max((half(R.size) + o.gap) / sin, minReach);
      if (Math.abs(s) > reach || s < -len[i]! / 2) continue;
      const slack = (half(M.size) + o.gap) / sin;
      if (t < -slack || t > len[j]! + slack) continue;
      const better =
        !best ||
        Math.abs(s) < Math.abs(best.s) - 1e-9 ||
        (Math.abs(Math.abs(s) - Math.abs(best.s)) <= 1e-9 &&
          R.rank < bars[best.j]!.rank);
      if (better) best = { j, s, t, slack };
    }
    if (!best) return;
    // Within the end zone of the other bar it is a corner: both ends meet.
    if (best.t <= best.slack) union(e, 2 * best.j);
    else if (best.t >= len[best.j]! - best.slack) union(e, 2 * best.j + 1);
    else union(e, addCut(best.j, best.t, M.stiffness));
  };

  /** Bars that cross away from their ends, touching or stacked, share a node. */
  const crossings = () => {
    for (let i = 0; i < n; i++) {
      if (bars[i]!.axial) continue;
      const candidates = new Set<number>();
      for (const p of samples[i]!) near(p, candidates);
      for (const j of candidates) {
        if (j <= i || bars[j]!.axial) continue;
        const b = dot(dir[i]!, dir[j]!);
        const sin2 = 1 - b * b;
        if (sin2 < PARALLEL_SIN2) continue;
        const sin = Math.sqrt(sin2);
        const w = sub(bars[i]!.a, bars[j]!.a);
        const d = dot(dir[i]!, w);
        const g = dot(dir[j]!, w);
        const s = (b * g - d) / sin2;
        const t = (g - b * d) / sin2;
        // The end zones belong to attachEnd.
        const zoneI = (half(bars[j]!.size) + o.gap) / sin;
        const zoneJ = (half(bars[i]!.size) + o.gap) / sin;
        if (s <= zoneI || s >= len[i]! - zoneI) continue;
        if (t <= zoneJ || t >= len[j]! - zoneJ) continue;
        const apart = length(
          sub(
            add(bars[i]!.a, scale(dir[i]!, s)),
            add(bars[j]!.a, scale(dir[j]!, t)),
          ),
        );
        if (apart > half(bars[i]!.size) + half(bars[j]!.size) + o.gap) continue;
        union(
          addCut(i, s, bars[j]!.stiffness),
          addCut(j, t, bars[i]!.stiffness),
        );
      }
    }
  };

  /** Arrivals close together on one bar are one joint: a column gets one node per floor. */
  const mergeCuts = () => {
    for (let j = 0; j < n; j++) {
      const tol = half(bars[j]!.size) + o.gap;
      const sorted = cutsOf[j]!.filter((c) => !c.tap).sort(
        (a, b) => a.at - b.at,
      );
      let group: Cut[] = [];
      const flush = () => {
        if (group.length > 1) {
          const lead = group.reduce((a, b) => (b.weight > a.weight ? b : a));
          for (const c of group) {
            union(c.point, lead.point);
            c.t = lead.at;
          }
        }
        group = [];
      };
      for (const c of sorted) {
        if (group.length && c.at - group[0]!.at > tol) flush();
        group.push(c);
      }
      flush();
      // A tap joins the nearest joint within reach, wherever that one sits.
      for (const tap of cutsOf[j]!) {
        if (!tap.tap) continue;
        const near = sorted.reduce<Cut | null>(
          (best, c) =>
            Math.abs(c.at - tap.at) <= tol &&
            (!best || Math.abs(c.at - tap.at) < Math.abs(best.at - tap.at))
              ? c
              : best,
          null,
        );
        if (near) {
          union(tap.point, near.point);
          tap.t = near.t;
        }
      }
    }
  };

  /**
   * A joint at a bar's end can be placed inward along the bar, level with the
   * beam that meets it there, and so land on or past a cut of that same bar.
   * They are one joint, at the end's level; left apart, the piece between
   * them has no length and whatever sits on the end comes loose.
   */
  const mergeEnds = (at: Map<number, V3>): boolean => {
    let merged = false;
    for (let j = 0; j < n; j++) {
      // Half the bar at most, or a cut on a stub would take both ends.
      const tol = Math.min(half(bars[j]!.size) + o.gap, len[j]! / 2);
      for (const e of [2 * j, 2 * j + 1]) {
        const t = dot(sub(at.get(find(e))!, bars[j]!.a), dir[j]!);
        for (const c of cutsOf[j]!) {
          if (e % 2 === 0 ? c.t > t + tol : c.t < t - tol) continue;
          if (find(c.point) !== find(e)) merged = true;
          union(c.point, e);
          c.at = c.t = t;
        }
      }
    }
    return merged;
  };
  const settle = (): Map<number, V3> => {
    let at = place();
    for (let pass = 0; pass < 3 && mergeEnds(at); pass++) at = place();
    return at;
  };

  const ahead = (a: number, b: number) =>
    bars[a]!.rank !== bars[b]!.rank
      ? bars[a]!.rank < bars[b]!.rank
      : bars[a]!.stiffness > bars[b]!.stiffness;

  /** Where each joint sits: on the axis of the bar that ranks first in it. */
  const place = (): Map<number, V3> => {
    const ends = new Map<number, number[]>();
    const onBar = new Map<number, Cut>();
    for (let e = 0; e < 2 * n; e++) {
      const r = find(e);
      const list = ends.get(r);
      if (list) list.push(e);
      else ends.set(r, [e]);
    }
    for (const c of cuts) {
      const r = find(c.point);
      const held = onBar.get(r);
      if (!held || ahead(c.bar, held.bar)) onBar.set(r, c);
    }
    const pos = new Map<number, V3>();
    for (const [r, c] of onBar)
      pos.set(r, add(bars[c.bar]!.a, scale(dir[c.bar]!, c.t)));
    for (const [r, list] of ends) {
      if (pos.has(r)) continue;
      if (list.length === 1) {
        pos.set(r, endPos(list[0]!));
        continue;
      }
      const lead = list.reduce((a, b) => (ahead(b >> 1, a >> 1) ? b : a));
      const i = lead >> 1;
      const P = endPos(lead);
      // On the lead's axis, level with the first-ranking bar that meets it
      // there: the same choice a merged joint along a bar makes.
      let foot: V3 | null = null;
      let by = -1;
      for (const e of list) {
        const j = e >> 1;
        if (j === i || (by >= 0 && !ahead(j, by))) continue;
        const b = dot(dir[i]!, dir[j]!);
        const sin2 = 1 - b * b;
        if (sin2 < PARALLEL_SIN2) continue;
        const w = sub(P, bars[j]!.a);
        const s = (b * dot(dir[j]!, w) - dot(dir[i]!, w)) / sin2;
        foot = add(P, scale(dir[i]!, s));
        by = j;
      }
      // A splice of bars in line has no crossing point: meet in the middle.
      const ends = list.map(endPos);
      pos.set(
        r,
        foot ??
          scale(
            ends.reduce((a, b) => add(a, b)),
            1 / ends.length,
          ),
      );
    }
    // An end that moved sideways takes its bar's axis with it: put each joint
    // on a bar back on that bar's line, first-ranking bars first. As drawn, no
    // end moves: a bar keeps its drawn line and reaches its joints through
    // offsets, so the line between its end joints is not its axis.
    if (o.asDrawn) return pos;
    const order = [...onBar.entries()].sort((a, b) =>
      ahead(a[1].bar, b[1].bar) ? -1 : ahead(b[1].bar, a[1].bar) ? 1 : 0,
    );
    for (let pass = 0; pass < 3; pass++) {
      for (const [r, c] of order) {
        const A = pos.get(find(2 * c.bar))!;
        const B = pos.get(find(2 * c.bar + 1))!;
        const u = unit(sub(B, A));
        if (length(sub(B, A)) < 1e-9) continue;
        pos.set(r, add(A, scale(u, dot(sub(pos.get(r)!, A), u))));
      }
    }
    return pos;
  };

  // ── columns and beams first, so braces can aim at the joints they make ──
  for (let e = 0; e < 2 * n; e++)
    if (bars[e >> 1]!.rank < 2 && !anchored.has(e)) attachEnd(e, 0);
  crossings();
  mergeCuts();

  let pos = settle();
  const solid = new Set<number>();
  for (let e = 0; e < 2 * n; e++)
    if (bars[e >> 1]!.rank < 2) solid.add(find(e));
  // A brace aims at joints, not at taps.
  for (const c of cuts) if (!c.tap) solid.add(find(c.point));
  const jointGrid = new Map<string, number[]>();
  for (const r of solid) {
    const key = cellKey(pos.get(r)!);
    const list = jointGrid.get(key);
    if (list) list.push(r);
    else jointGrid.set(key, [r]);
  }
  for (let e = 0; e < 2 * n; e++) {
    const i = e >> 1;
    const M = bars[i]!;
    if (M.rank < 2 || anchored.has(e)) continue;
    // Already touching a column or a beam.
    if (solid.has(find(e))) continue;
    if (o.asDrawn) {
      attachEnd(e, 0);
      continue;
    }
    const E = endPos(e);
    const out = e % 2 === 0 ? scale(dir[i]!, -1) : dir[i]!;
    // A brace stops at its gusset, short of the joint it is aimed at.
    let best: { r: number; off: number; s: number } | null = null;
    const c = [
      Math.floor(E[0] / CELL),
      Math.floor(E[1] / CELL),
      Math.floor(E[2] / CELL),
    ];
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++)
          for (const r of jointGrid.get(
            `${c[0]! + dx},${c[1]! + dy},${c[2]! + dz}`,
          ) ?? []) {
            if (r === find(2 * i) || r === find(2 * i + 1)) continue;
            const v = sub(pos.get(r)!, E);
            const s = dot(v, out);
            if (s > o.braceReach || s < -Math.min(o.braceReach, len[i]! / 2))
              continue;
            const off = length(cross(v, out));
            if (off > M.size / 2 + 2 * o.gap) continue;
            if (
              !best ||
              off < best.off - 1e-9 ||
              (Math.abs(off - best.off) <= 1e-9 &&
                Math.abs(s) < Math.abs(best.s))
            )
              best = { r, off, s };
          }
    if (best) union(e, best.r);
    else attachEnd(e, o.braceReach);
  }
  mergeCuts();
  pos = settle();

  // ── a free end follows the sideways move of the nearest joint on its bar ──
  // (as drawn, it stays where it is)
  const members = new Map<number, number>();
  for (let p = 0; p < parent.length; p++) {
    const r = find(p);
    members.set(r, (members.get(r) ?? 0) + 1);
  }
  for (let i = 0; i < n; i++) {
    const held: { t: number; shift: V3 }[] = [];
    const sideways = (from: V3, r: number): V3 => {
      const v = sub(pos.get(r)!, from);
      return sub(v, scale(dir[i]!, dot(v, dir[i]!)));
    };
    for (const e of [2 * i, 2 * i + 1])
      if (members.get(find(e))! > 1)
        held.push({
          t: e % 2 === 0 ? 0 : len[i]!,
          shift: sideways(endPos(e), find(e)),
        });
    for (const cut of cutsOf[i]!)
      held.push({
        t: cut.t,
        shift: sideways(
          add(bars[i]!.a, scale(dir[i]!, cut.t)),
          find(cut.point),
        ),
      });
    if (held.length === 0 || o.asDrawn) continue;
    for (const e of [2 * i, 2 * i + 1]) {
      if (members.get(find(e))! > 1) continue;
      const t = e % 2 === 0 ? 0 : len[i]!;
      const nearest = held.reduce((a, b) =>
        Math.abs(b.t - t) < Math.abs(a.t - t) ? b : a,
      );
      pos.set(find(e), add(endPos(e), nearest.shift));
    }
  }

  // ── nodes and chains ──
  const index = new Map<number, number>();
  const nodes: V3[] = [];
  const nodeOf = (p: number): number => {
    const r = find(p);
    let k = index.get(r);
    if (k === undefined) {
      k = nodes.length;
      index.set(r, k);
      nodes.push(pos.get(r)!);
    }
    return k;
  };
  let movedEnds = 0;
  let largestMove = 0;
  const ordered = bars.map((_, i) => {
    const raw = [
      { k: nodeOf(2 * i), t: 0 },
      ...[...cutsOf[i]!]
        .sort((a, b) => a.t - b.t)
        .map((c) => ({ k: nodeOf(c.point), t: c.t })),
      { k: nodeOf(2 * i + 1), t: len[i]! },
    ];
    // A cut on the same node as an end is that end.
    const chain: { k: number; t: number }[] = [];
    for (const r of raw) {
      const last = chain[chain.length - 1];
      if (last?.k !== r.k) chain.push({ ...r });
      else if (r === raw[raw.length - 1]) last.t = r.t;
    }
    for (const e of [2 * i, 2 * i + 1]) {
      const move = length(sub(nodes[nodeOf(e)]!, endPos(e)));
      if (move > 1e-3) {
        movedEnds++;
        largestMove = Math.max(largestMove, move);
      }
    }
    return chain.length < 2 ? [] : chain;
  });

  return {
    nodes,
    chains: ordered.map((chain) => chain.map((c) => c.k)),
    stations: ordered.map((chain) => chain.map((c) => c.t)),
    movedEnds,
    largestMove,
    taps: tapPoints.map((list) => list.map(nodeOf)),
  };
}
