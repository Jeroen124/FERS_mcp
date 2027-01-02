// One solid of a STEP file → a straight member with an exact cross-section, or
// the reason it is not one.
//
// Only what a rolled or folded section swept along a line is made of is read:
// PLANE and CYLINDRICAL_SURFACE faces. An end cut at an angle (a mitre) meets
// a rounded corner in an ellipse, which SolidWorks writes as a rational
// B-spline: seen along the member it is the corner's circle, so an end-face
// edge of any curve type is read from the side face it borders. Any other
// surface (B-spline, cone, torus, …) is not a prismatic part and is named in
// the reason.
//
// The member axis is square to every side face's normal and parallel to every
// side cylinder's axis. The faces that cross it are the two ends, each cut on
// one plane or more (a double mitre into a corner). A cylinder across it is a
// drilled hole and is allowed. The section is the outline an end shares with
// the side faces, projected along the axis, so a mitred end gives it too; both
// ends must give the same one.

import type { P2, V3 } from "~/lib/ifc/types";

import {
  applyDir,
  applyPoint,
  placement,
  point,
  type Entities,
  type Frame,
} from "./assembly";
import { asBool, asList, asNumber, asRef, part } from "./part21";
import {
  loopArea,
  pieceEnd,
  pieceStart,
  sectionProps,
  type Piece,
  type SectionProps,
} from "./section";
import type { RejectReason } from "./types";

export type BodyRead =
  | { ok: false; reason: RejectReason; detail: string }
  | {
      ok: true;
      /** Unit vector along the member, in the file's top frame. */
      axis: V3;
      /** Plane axes u × v = axis: the frame the section pieces are in. */
      u: V3;
      v: V3;
      /** Extent along the axis: dot(point, axis) from t0 to t1 [m]. */
      t0: number;
      t1: number;
      /** Outer loop first, in (u, v) about the world origin [m]. */
      loops: Piece[][];
      /** Vertices of the faces that cut each end: [at t0, at t1]. */
      ends: [V3[], V3[]];
      props: SectionProps;
    };

type Surface =
  | { kind: "plane"; n: V3 }
  | { kind: "cylinder"; a: V3; o: V3; r: number };

interface Edge {
  /** The EDGE_CURVE, shared by the two faces it bounds. */
  id: number;
  start: V3;
  end: V3;
  curve:
    | { kind: "line" }
    | { kind: "circle"; c: V3; n: V3; r: number }
    | { kind: "ellipse"; c: V3; n: V3; r1: number; r2: number }
    | { kind: "other"; type: string; poles: V3[] };
  /** Walked counter-clockwise about the curve's normal. */
  ccw: boolean;
}

interface Face {
  surface: Surface;
  /** The face's normal is its surface's: for a cylinder, solid inside it. */
  sense: boolean;
  loops: Edge[][];
}

class Reject extends Error {
  constructor(
    readonly reason: RejectReason,
    readonly detail: string,
  ) {
    super(detail);
  }
}

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const norm = (a: V3) => Math.hypot(a[0], a[1], a[2]);
const unit = (a: V3): V3 => {
  const l = norm(a);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};

/** Square or parallel to within about 0.06°. */
const ANGLE_TOL = 1e-3;

function readFaces(
  ents: Entities,
  solidId: number,
  frame: Frame,
  scale: number,
): Face[] {
  const solid = ents.get(solidId)!;
  if (solid.type !== "MANIFOLD_SOLID_BREP" && solid.type !== "BREP_WITH_VOIDS")
    throw new Reject("solid-type", solid.type);
  const shell = ents.get(asRef(solid.args[1]) ?? -1);
  if (!shell) throw new Reject("unreadable", "no shell");

  const toWorld = (p: V3) => applyPoint(frame, p);
  // Seen in a mirror, a curve runs the other way round its normal.
  const mirrored = dot(cross(frame.x, frame.y), frame.z) < 0;
  const vertex = (ref: number | null): V3 => {
    const v = ents.get(ref ?? -1);
    return toWorld(point(ents, asRef(v?.args[1]), scale));
  };
  const place = (ref: number | null) => {
    const f = placement(ents, ref, scale);
    return { o: toWorld(f.o), z: applyDir(frame, f.z) };
  };

  const curveOf = (ref: number | null, depth = 0): Edge["curve"] => {
    const e = ents.get(ref ?? -1);
    if (!e) throw new Reject("unreadable", "missing curve");
    switch (e.type) {
      case "LINE":
        return { kind: "line" };
      case "CIRCLE": {
        const p = place(asRef(e.args[1]));
        return {
          kind: "circle",
          c: p.o,
          n: p.z,
          r: (asNumber(e.args[2]) ?? 0) * scale,
        };
      }
      case "ELLIPSE": {
        const p = place(asRef(e.args[1]));
        return {
          kind: "ellipse",
          c: p.o,
          n: p.z,
          r1: (asNumber(e.args[2]) ?? 0) * scale,
          r2: (asNumber(e.args[3]) ?? 0) * scale,
        };
      }
      case "SURFACE_CURVE":
      case "SEAM_CURVE":
      case "INTERSECTION_CURVE":
        if (depth > 4) break;
        return curveOf(asRef(e.args[1]), depth + 1);
      case "TRIMMED_CURVE":
        // The edge's own vertices bound it; its sense is the basis curve's.
        if (depth > 4 || !asBool(e.args[4])) break;
        return curveOf(asRef(e.args[1]), depth + 1);
    }
    const bs =
      part(e, "B_SPLINE_CURVE") ??
      (e.type.startsWith("B_SPLINE_CURVE") ? e : null);
    const poles = bs
      ? asList(bs.args.find((a) => Array.isArray(a))).map((r) =>
          toWorld(point(ents, asRef(r), scale)),
        )
      : [];
    return { kind: "other", type: bs ? "B_SPLINE_CURVE" : e.type, poles };
  };

  const faces: Face[] = [];
  for (const fr of asList(shell.args[1])) {
    const face = ents.get(asRef(fr) ?? -1);
    if (
      !face ||
      (face.type !== "ADVANCED_FACE" && face.type !== "FACE_SURFACE")
    )
      throw new Reject("unreadable", face?.type ?? "missing face");
    const s = ents.get(asRef(face.args[2]) ?? -1);
    let surface: Surface;
    if (s?.type === "PLANE")
      surface = { kind: "plane", n: place(asRef(s.args[1])).z };
    else if (s?.type === "CYLINDRICAL_SURFACE") {
      const p = place(asRef(s.args[1]));
      surface = {
        kind: "cylinder",
        a: p.z,
        o: p.o,
        r: (asNumber(s.args[2]) ?? 0) * scale,
      };
    } else throw new Reject("surface", s?.type ?? "missing surface");

    const loops: Edge[][] = [];
    for (const br of asList(face.args[1])) {
      const bound = ents.get(asRef(br) ?? -1);
      const loop = ents.get(asRef(bound?.args[1]) ?? -1);
      if (!loop || loop.type !== "EDGE_LOOP")
        throw new Reject("unreadable", loop?.type ?? "missing loop");
      const edges: Edge[] = [];
      for (const oe of asList(loop.args[1])) {
        const o = ents.get(asRef(oe) ?? -1);
        const ec = ents.get(asRef(o?.args[3]) ?? -1);
        if (!o || !ec || !part(ec, "EDGE_CURVE"))
          throw new Reject("unreadable", "edge");
        const forward = asBool(o.args[4]);
        const a = vertex(asRef(ec.args[1]));
        const b = vertex(asRef(ec.args[2]));
        edges.push({
          id: asRef(o.args[3])!,
          start: forward ? a : b,
          end: forward ? b : a,
          curve: curveOf(asRef(ec.args[3])),
          ccw: (asBool(ec.args[4]) === forward) !== mirrored,
        });
      }
      loops.push(edges);
    }
    faces.push({ surface, loops, sense: asBool(face.args[3]) });
  }
  // After the faces, so a torus or a cone is what the list names.
  if (solid.type === "BREP_WITH_VOIDS")
    throw new Reject("solid-type", "BREP_WITH_VOIDS");
  return faces;
}

/** Ways of the flat faces, and of the cylinders, that are looked at. */
const NORMALS = 40;
const AXES = 200;
/** Flat faces across its axis that a member can have. */
const CUTS = 1000;

/** Directions to try as the axis: cylinder axes and crossings of plane normals. */
function candidates(faces: Face[]): V3[] {
  const isIn = (list: V3[], d: V3) =>
    list.some((o) => norm(cross(o, d)) < ANGLE_TOL);
  const out: V3[] = [];
  const normals: V3[] = [];
  for (const { surface } of faces) {
    if (surface.kind === "plane") {
      if (normals.length < NORMALS && !isIn(normals, surface.n))
        normals.push(surface.n);
      continue;
    }
    const a = unit(surface.a);
    if (out.length < AXES && norm(a) > 0 && !isIn(out, a)) out.push(a);
  }
  for (let i = 0; i < normals.length; i++)
    for (let j = i + 1; j < normals.length; j++) {
      const d = unit(cross(normals[i]!, normals[j]!));
      if (norm(d) > 0 && !isIn(out, d)) out.push(d);
    }
  return out;
}

interface Split {
  axis: V3;
  sides: Set<Face>;
  /** The faces that cut each end. */
  ends: [Face[], Face[]];
}

function split(faces: Face[], d: V3): Split | null {
  const sides = new Set<Face>();
  const crossing: Face[] = [];
  for (const f of faces) {
    if (f.surface.kind === "plane") {
      if (Math.abs(dot(f.surface.n, d)) < ANGLE_TOL) sides.add(f);
      else if (crossing.push(f) > CUTS) return null;
    } else if (norm(cross(f.surface.a, d)) < ANGLE_TOL) sides.add(f);
    // A hollow cylinder across the axis is a drilled hole; a solid one (a
    // bolt's shank) is not.
    else if (f.sense) return null;
  }
  if (crossing.length < 2) return null;
  const span = (f: Face) => {
    let lo = Infinity;
    let hi = -Infinity;
    for (const l of f.loops)
      for (const e of l) {
        lo = Math.min(lo, dot(e.start, d));
        hi = Math.max(hi, dot(e.start, d));
      }
    return [lo, hi] as const;
  };
  const spans = crossing.map(span);
  const mid =
    (Math.min(...spans.map((s) => s[0])) +
      Math.max(...spans.map((s) => s[1]))) /
    2;
  const ends: [Face[], Face[]] = [[], []];
  for (let i = 0; i < crossing.length; i++) {
    const [lo, hi] = spans[i]!;
    // A face reaching past the middle is a tapered side, not an end cut.
    if (lo < mid && hi > mid) return null;
    ends[hi <= mid ? 0 : 1].push(crossing[i]!);
  }
  // Two parallel cuts at one end are a step (a bolt's head), not a mitre.
  const stepped = (end: Face[]) =>
    end.some((f, i) =>
      end
        .slice(i + 1)
        .some(
          (g) =>
            norm(
              cross((f.surface as { n: V3 }).n, (g.surface as { n: V3 }).n),
            ) < ANGLE_TOL,
        ),
    );
  if (!ends[0].length || !ends[1].length) return null;
  return stepped(ends[0]) || stepped(ends[1]) ? null : { axis: d, sides, ends };
}

/**
 * One end's outline, seen along the axis, in (u, v): the edges its faces share
 * with the side faces, chained into loops. An edge between two cuts of a
 * double mitre is inside the outline and left out.
 */
function endSection(
  end: Face[],
  sides: Set<Face>,
  d: V3,
  u: V3,
  v: V3,
  neighbour: (edge: Edge, face: Face) => Face | undefined,
): Piece[][] {
  const to2 = (p: V3): P2 => [dot(p, u), dot(p, v)];
  const pieces: Piece[] = [];
  for (const face of end)
    for (const loop of face.loops)
      for (const e of loop) {
        const side = neighbour(e, face);
        if (side && end.includes(side)) continue;
        if (!side || !sides.has(side))
          throw new Reject("not-prismatic", "end cut by a curved face");
        pieces.push(toPiece(e, side, d, to2));
      }
  return chain(pieces);
}

function chain(pieces: Piece[]): Piece[][] {
  let size = 0;
  for (const p of pieces) {
    const a = pieceStart(p);
    size = Math.max(size, Math.abs(a[0]), Math.abs(a[1]));
  }
  const tol = 1e-7 * size + 1e-9;
  const at = (a: P2, b: P2) => Math.hypot(a[0] - b[0], a[1] - b[1]) <= tol;
  const left = [...pieces];
  const loops: Piece[][] = [];
  while (left.length) {
    const loop = [left.shift()!];
    const first = pieceStart(loop[0]!);
    while (!at(pieceEnd(loop[loop.length - 1]!), first)) {
      const end = pieceEnd(loop[loop.length - 1]!);
      const i = left.findIndex((p) => at(pieceStart(p), end));
      if (i < 0) throw new Reject("unreadable", "open end outline");
      loop.push(left.splice(i, 1)[0]!);
    }
    loops.push(loop);
  }
  return loops;
}

/** One edge of an end, seen along the axis. */
function toPiece(e: Edge, side: Face, d: V3, to2: (p: V3) => P2): Piece {
  {
    {
      if (e.curve.kind === "line")
        return { kind: "line", a: to2(e.start), b: to2(e.end) };
      if (e.curve.kind === "other") return fromSide(e, e.curve, side, d, to2);
      const { c, n } = e.curve;
      const along = dot(n, d);
      let r: number;
      if (e.curve.kind === "circle") {
        if (Math.abs(Math.abs(along) - 1) > ANGLE_TOL)
          throw new Reject("curve", "CIRCLE across the end");
        r = e.curve.r;
      } else {
        // A cylinder parallel to the axis, cut at an angle: its minor radius
        // is the cylinder's, the major one that over the cut's cosine.
        const minor = Math.min(e.curve.r1, e.curve.r2);
        const major = Math.max(e.curve.r1, e.curve.r2);
        if (Math.abs(major * Math.abs(along) - minor) > 1e-6 * major)
          throw new Reject("curve", "ELLIPSE");
        r = minor;
      }
      const c2 = to2(c);
      const s = to2(e.start);
      const t = to2(e.end);
      const a0 = Math.atan2(s[1] - c2[1], s[0] - c2[0]);
      const a1 = Math.atan2(t[1] - c2[1], t[0] - c2[0]);
      // Seen along +d, a curve whose normal points back along d turns the other way.
      const ccw = e.ccw === along > 0;
      const closed = Math.hypot(s[0] - t[0], s[1] - t[1]) < 1e-9;
      let sweep = closed ? 2 * Math.PI : a1 - a0;
      if (!closed) {
        if (ccw && sweep <= 0) sweep += 2 * Math.PI;
        if (!ccw && sweep >= 0) sweep -= 2 * Math.PI;
      } else if (!ccw) sweep = -sweep;
      return { kind: "arc", c: c2, r, a0, sweep };
    }
  }
}

/**
 * An end-face edge that is no line or conic, read from the side face it
 * borders: along the axis a side plane is a line and a side cylinder an arc of
 * its own circle. Which way the arc runs is the side its poles bulge to.
 */
function fromSide(
  e: Edge,
  curve: { type: string; poles: V3[] },
  side: Face | undefined,
  d: V3,
  to2: (p: V3) => P2,
): Piece {
  const s = to2(e.start);
  const t = to2(e.end);
  const surface = side?.surface;
  if (surface?.kind === "plane" && Math.abs(dot(surface.n, d)) < ANGLE_TOL)
    return { kind: "line", a: s, b: t };
  if (
    surface?.kind !== "cylinder" ||
    norm(cross(surface.a, d)) >= ANGLE_TOL ||
    curve.poles.length < 3
  )
    throw new Reject("curve", curve.type);
  const c = to2(surface.o);
  const r = surface.r;
  const off = (p: P2) => Math.abs(Math.hypot(p[0] - c[0], p[1] - c[1]) - r);
  if (off(s) > 1e-6 * r + 1e-9 || off(t) > 1e-6 * r + 1e-9)
    throw new Reject("curve", curve.type);
  const poles = curve.poles.map(to2);
  const a0 = Math.atan2(s[1] - c[1], s[0] - c[0]);
  const a1 = Math.atan2(t[1] - c[1], t[0] - c[0]);
  let sweep: number;
  if (Math.hypot(s[0] - t[0], s[1] - t[1]) < 1e-9) {
    let twice = 0;
    for (let i = 0; i < poles.length; i++) {
      const p = poles[i]!;
      const q = poles[(i + 1) % poles.length]!;
      twice += p[0] * q[1] - q[0] * p[1];
    }
    sweep = twice >= 0 ? 2 * Math.PI : -2 * Math.PI;
  } else {
    const inner = poles.slice(1, -1);
    const m: P2 = [
      inner.reduce((acc, p) => acc + p[0], 0) / inner.length,
      inner.reduce((acc, p) => acc + p[1], 0) / inner.length,
    ];
    // Walking s → t counter-clockwise about c, the arc bulges to the right.
    const ccw =
      (t[0] - s[0]) * (m[1] - s[1]) - (t[1] - s[1]) * (m[0] - s[0]) < 0;
    sweep = a1 - a0;
    if (ccw && sweep <= 0) sweep += 2 * Math.PI;
    if (!ccw && sweep >= 0) sweep -= 2 * Math.PI;
  }
  return { kind: "arc", c, r, a0, sweep };
}

const same = (a: number, b: number, scale: number) =>
  Math.abs(a - b) <= 1e-6 * scale;

const sub = (a: V3, b: V3): V3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const lerp = (a: V3, b: V3, f: number): V3 => [
  a[0] + (b[0] - a[0]) * f,
  a[1] + (b[1] - a[1]) * f,
  a[2] + (b[2] - a[2]) * f,
];
const inPlane = (v: V3, n: V3): V3 => {
  const k = dot(v, n);
  return [v[0] - n[0] * k, v[1] - n[1] * k, v[2] - n[2] * k];
};

// Points along a straight edge this far apart, at most this many: a bolt's seam
// that runs through a tube then has points inside it [m].
const SAMPLE_STEP = 0.01;
const MOST_SAMPLES = 200;

/**
 * Points on every edge of a solid, whatever its faces: enough to tell what a
 * bolt, a bracket or a bearing touches, which `readBody` does not read.
 * Straight edges and circles are sampled along their length, other curves at
 * their ends only. Without `alongLines` a straight edge gives its ends alone:
 * what a convex hull needs, without the runs of points in line that trip it.
 */
export function bodyPoints(
  ents: Entities,
  solidId: number,
  frame: Frame,
  scale: number,
  alongLines = true,
): V3[] {
  const out: V3[] = [];
  const toWorld = (p: V3) => applyPoint(frame, p);
  const vertex = (ref: number | null): V3 =>
    toWorld(point(ents, asRef(ents.get(ref ?? -1)?.args[1]), scale));
  const solid = ents.get(solidId);
  if (!solid) return out;
  const shells = [solid.args[1], ...asList(solid.args[2])].flatMap((p) =>
    Array.isArray(p) ? p.map(asRef) : [asRef(p)],
  );
  const done = new Set<number>();
  for (const shellRef of shells) {
    for (const fr of asList(ents.get(shellRef ?? -1)?.args[1])) {
      for (const br of asList(ents.get(asRef(fr) ?? -1)?.args[1])) {
        const loop = ents.get(asRef(ents.get(asRef(br) ?? -1)?.args[1]) ?? -1);
        if (loop?.type === "POLY_LOOP") {
          for (const p of asList(loop.args[1]))
            out.push(toWorld(point(ents, asRef(p), scale)));
          continue;
        }
        if (loop?.type !== "EDGE_LOOP") continue;
        for (const oe of asList(loop.args[1])) {
          const id = asRef(ents.get(asRef(oe) ?? -1)?.args[3]);
          if (id === null || done.has(id)) continue;
          done.add(id);
          const ec = part(ents.get(id), "EDGE_CURVE");
          if (!ec) continue;
          const a = vertex(asRef(ec.args[1]));
          const b = vertex(asRef(ec.args[2]));
          out.push(a, b);
          let curve = ents.get(asRef(ec.args[3]) ?? -1);
          for (let depth = 0; depth < 4; depth++) {
            if (
              curve?.type !== "SURFACE_CURVE" &&
              curve?.type !== "SEAM_CURVE" &&
              curve?.type !== "INTERSECTION_CURVE" &&
              curve?.type !== "TRIMMED_CURVE"
            )
              break;
            curve = ents.get(asRef(curve.args[1]) ?? -1);
          }
          if (curve?.type === "LINE") {
            if (!alongLines) continue;
            const n = Math.min(
              MOST_SAMPLES,
              Math.ceil(norm(sub(b, a)) / SAMPLE_STEP),
            );
            for (let i = 1; i < n; i++) out.push(lerp(a, b, i / n));
          } else if (curve?.type === "CIRCLE") {
            const f = placement(ents, asRef(curve.args[1]), scale);
            const c = toWorld(f.o);
            const z = applyDir(frame, f.z);
            const r = (asNumber(curve.args[2]) ?? 0) * scale;
            // Along the circle's own sense from the first vertex to the second,
            // or against it: then from the second to the first.
            const [from, to] = asBool(ec.args[4]) ? [a, b] : [b, a];
            const x = unit(inPlane(sub(from, c), z));
            const y = cross(z, x);
            const w = sub(to, c);
            let sweep = Math.atan2(dot(w, y), dot(w, x));
            if (sweep <= 1e-9) sweep += 2 * Math.PI;
            // No more than 15° or SAMPLE_STEP apart.
            const n = Math.min(
              MOST_SAMPLES,
              Math.max(
                Math.ceil((sweep * r) / SAMPLE_STEP),
                Math.ceil(sweep / (Math.PI / 12)),
              ),
            );
            if (r > 0 && norm(x) > 0)
              for (let i = 1; i < n; i++) {
                const s = (sweep * i) / n;
                const cs = Math.cos(s) * r;
                const sn = Math.sin(s) * r;
                out.push([
                  c[0] + cs * x[0] + sn * y[0],
                  c[1] + cs * x[1] + sn * y[1],
                  c[2] + cs * x[2] + sn * y[2],
                ]);
              }
          }
        }
      }
    }
  }
  return out;
}

export function readBody(
  ents: Entities,
  solidId: number,
  frame: Frame,
  scale: number,
): BodyRead {
  try {
    const faces = readFaces(ents, solidId, frame, scale);
    const corners = faces.flatMap((f) =>
      f.loops.flatMap((l) => l.map((e) => e.start)),
    );
    const extent = (d: V3) => {
      let lo = Infinity;
      let hi = -Infinity;
      for (const p of corners) {
        lo = Math.min(lo, dot(p, d));
        hi = Math.max(hi, dot(p, d));
      }
      return hi - lo;
    };
    // A box reads as a prism along any of its edges, and bolt holes through a
    // flat bar give the short way more side faces: the longest way is the member.
    let best: { split: Split; length: number } | null = null;
    for (const d of candidates(faces)) {
      const s = split(faces, d);
      if (!s) continue;
      const length = extent(d);
      const tol = 1e-6 * Math.max(length, best?.length ?? 0);
      if (
        !best ||
        length > best.length + tol ||
        (length >= best.length - tol && s.sides.size > best.split.sides.size)
      )
        best = { split: s, length };
    }
    if (!best) throw new Reject("not-prismatic", "");
    let d = best.split.axis;
    // Pointing up, or else toward +X, +Y: one body's start is its lowest end.
    const lead =
      Math.abs(d[2]) > 0.1 ? d[2] : Math.abs(d[0]) > 0.1 ? d[0] : d[1];
    if (lead < 0) d = [-d[0], -d[1], -d[2]];
    const helper: V3 = Math.abs(d[2]) < 0.9 ? [0, 0, 1] : [1, 0, 0];
    const u = unit(cross(helper, d));
    const v = cross(d, u);

    let t0 = Infinity;
    let t1 = -Infinity;
    for (const f of faces)
      for (const l of f.loops)
        for (const e of l) {
          for (const p of [e.start, e.end]) {
            const t = dot(p, d);
            t0 = Math.min(t0, t);
            t1 = Math.max(t1, t);
          }
        }

    const byEdge = new Map<number, Face[]>();
    for (const f of faces)
      for (const l of f.loops)
        for (const e of l) {
          const list = byEdge.get(e.id) ?? [];
          if (!list.includes(f)) list.push(f);
          byEdge.set(e.id, list);
        }
    const neighbour = (e: Edge, f: Face) =>
      byEdge.get(e.id)?.find((g) => g !== f);

    const [a, b] = best.split.ends.map((end) => {
      const loops = endSection(end, best.split.sides, d, u, v, neighbour).sort(
        (x, y) => Math.abs(loopArea(y)) - Math.abs(loopArea(x)),
      );
      return { loops, props: sectionProps(loops) };
    }) as [
      { loops: Piece[][]; props: SectionProps },
      { loops: Piece[][]; props: SectionProps },
    ];
    const size = Math.sqrt(Math.abs(a.props.area));
    if (
      !same(a.props.area, b.props.area, size * size) ||
      !same(a.props.centroid[0], b.props.centroid[0], size) ||
      !same(a.props.centroid[1], b.props.centroid[1], size) ||
      !same(a.props.ixx, b.props.ixx, size ** 4) ||
      !same(a.props.iyy, b.props.iyy, size ** 4) ||
      !same(a.props.ixy, b.props.ixy, size ** 4) ||
      a.loops.length !== b.loops.length
    )
      throw new Reject("ends-differ", "");
    if (!(a.props.area > 0)) throw new Reject("unreadable", "no area");
    const vertices = (end: Face[]) =>
      end.flatMap((f) => f.loops.flatMap((l) => l.map((e) => e.start)));
    const [e0, e1] = best.split.ends.map(vertices) as [V3[], V3[]];
    const meanT = (ps: V3[]) =>
      ps.reduce((acc, p) => acc + dot(p, d), 0) / ps.length;
    const ends: [V3[], V3[]] = meanT(e0) <= meanT(e1) ? [e0, e1] : [e1, e0];
    return {
      ok: true,
      axis: d,
      u,
      v,
      t0,
      t1,
      loops: a.loops,
      props: a.props,
      ends,
    };
  } catch (e) {
    if (e instanceof Reject)
      return { ok: false, reason: e.reason, detail: e.detail };
    return {
      ok: false,
      reason: "unreadable",
      detail: e instanceof Error ? e.message : String(e),
    };
  }
}
