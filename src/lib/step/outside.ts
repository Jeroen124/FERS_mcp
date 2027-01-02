// The outside of a body of a STEP file, whatever faces it has, as one closed surface of
// triangles. Each edge is divided once, and the faces beside it go through its points.

import type { P2, V3 } from "~/lib/ifc/types";

import {
  applyDir,
  applyPoint,
  IDENTITY,
  type Entities,
  type Frame,
  type PlacedSolid,
} from "./assembly";
import { faceTriangles, WrongSide, type Drawing } from "./charts";
import { crossing } from "./crossings";
import {
  Broken,
  curveOf,
  isLine,
  sampled,
  Unknown,
  worldPoint,
  type Curve,
  type Reading,
} from "./curves";
import { asBool, asList, asRef, part, type Entity } from "./part21";
import { flatOn, type Surface, type SurfaceKind } from "./plain";
import { divided, surfaceOf, type Extent } from "./surfaces";
import { Crossing, TooMany } from "./triangulate";
import { add, angle, cross, distance, dot, norm, scale, sub } from "./vector";

type Three = [number, number, number];

export interface OutsideFace {
  /** Its number, from 1. */
  face: number;
  kind: SurfaceKind;
  /** [m²] */
  area: number;
  /** The middle of its area. */
  centre: V3;
  /** Of a flat face, out of the body. */
  normal?: V3;
  axis?: { at: V3; along: V3 };
  /** Of a cylinder, a cone where it is drawn, a ball and the tube of a ring. */
  radius?: number;
  /** Of a ring: from its axis to the middle of the tube. */
  outer?: number;
  /** The body is around it: a hole, and not a shaft. */
  hollow?: boolean;
}

export interface Outside {
  /** [m] */
  points: V3[];
  /** Counterclockwise as seen from outside the body. */
  triangles: Three[];
  /** The number of the face each triangle is of. */
  triangleFaces: number[];
  faces: OutsideFace[];
  /** [m³] */
  volume: number;
}

export type NoOutsideReason =
  /** Its faces do not close. */
  | "open"
  /** A face or an edge of a kind that is not read: `what` names it. */
  | "unknown"
  /** The outline of a face crosses itself, or faces overlap. */
  | "crosses"
  /** More than one body in one shape. */
  | "several"
  /** So many small details, or such thin walls, that it takes too many triangles. */
  | "fine"
  | "unreadable"
  | "empty";

export class NoOutside extends Error {
  constructor(
    readonly reason: NoOutsideReason,
    /** The number of the face in the file, from 1. */
    readonly face?: number,
    readonly what?: string,
    cause?: unknown,
  ) {
    super(
      `no closed outside: ${reason}${face ? `, face ${face}` : ""}${what ? ` (${what})` : ""}`,
      { cause },
    );
    this.name = "NoOutside";
  }
}

/** What the outside turns from one point to the next: 96 around a hole. */
const TURN = Math.PI / 48;
/** With more points than `MANY` it is drawn coarser, by so many times the turn. */
const MANY = 12_000;
const STEPS = [1 / 8, 1 / 4, 1 / 2, 1, 1.4, 2, 2.8, 4];
/** Of the size of the body: a wide round wall, which a chord would leave by more than this, is not drawn coarser for the holes in it. */
const SAG = 2e-4;
/** Most points where its walls are so thin that they cross when they are drawn coarser. */
const MOST = 60_000;
const ROUNDS = 6;
/** Of the size of the body: an end or an outline farther than this from its curve or surface is not on it. */
const BESIDE = 1e-3;
/** Of that size too: walls that run less far than this through each other do no harm. */
const DEEP = 1e-5;

interface Edge {
  from: number;
  to: number;
  at: (t: number) => V3;
  ends: P2;
  curve: Curve | null;
  faces: Set<Face>;
  /** How often its pieces are halved, because an outline crossed itself. */
  level: number;
  /** Its points, with both ends. */
  points: number[];
}
interface Use {
  edge: Edge;
  forward: boolean;
}
interface Face {
  /** From 1, in the order of the file. */
  number: number;
  type: string;
  surface: Surface;
  /** 1 where the normal of the surface is that of the face. */
  sense: 1 | -1;
  /** The body has the face the other way round. */
  turned: boolean;
  outlines: Use[][];
  /** Edges that it has on both sides, as where a cylinder closes: they lie in it. */
  seams: Edge[];
  /** A seam said which part of the surface it is. */
  sure?: boolean;
  /** Its outlines run the other way round than the file says. */
  other?: boolean;
}

/** A face as the file has it, before its geometry. */
interface Written {
  entity: Entity;
  turned: boolean;
}

function facesOf(ents: Entities, id: number): Written[] {
  const get = (ref: number | null) => ents.get(ref ?? -1);
  const out: Written[] = [];
  const shell = (ref: number | null, turned: boolean, depth = 0) => {
    const e = get(ref);
    if (
      e?.type === "ORIENTED_CLOSED_SHELL" ||
      e?.type === "ORIENTED_OPEN_SHELL"
    ) {
      if (depth > 6) throw new NoOutside("unreadable");
      return shell(asRef(e.args[2]), turned !== !asBool(e.args[3]), depth + 1);
    }
    for (const item of asList(e?.args[1])) {
      let face = get(asRef(item));
      let other = turned;
      if (face?.type === "ORIENTED_FACE") {
        other = turned !== !asBool(face.args[3]);
        face = get(asRef(face.args[2]));
      }
      if (!face) throw new NoOutside("unreadable", out.length + 1);
      out.push({ entity: face, turned: other });
    }
  };
  const body = ents.get(id);
  if (body?.type === "SHELL_BASED_SURFACE_MODEL")
    for (const item of asList(body.args[1])) shell(asRef(item), false);
  else {
    shell(asRef(body?.args[1]), false);
    for (const item of asList(body?.args[2])) shell(asRef(item), false);
  }
  if (!out.length) throw new NoOutside("empty");
  return out;
}

/** Edges that are a whole outline by themselves: they come back to where they begin. */
function alone(ents: Entities, written: Written[]): Set<number> {
  const out = new Set<number>();
  for (const { entity } of written)
    for (const b of asList(entity.args[1])) {
      const loop = ents.get(asRef(ents.get(asRef(b) ?? -1)?.args[1]) ?? -1);
      const items = loop?.type === "EDGE_LOOP" ? asList(loop.args[1]) : [];
      const edge = asRef(ents.get(asRef(items[0]) ?? -1)?.args[3]);
      if (items.length === 1 && edge !== null) out.add(edge);
    }
  return out;
}

/** Points that are one where they are closer than `near`. */
class Welded {
  readonly points: V3[] = [];
  private readonly cells = new Map<string, number[]>();
  constructor(private readonly near: number) {}

  number(p: V3): number {
    const cell = p.map((x) => Math.floor(x / this.near));
    for (let i = -1; i <= 1; i++)
      for (let j = -1; j <= 1; j++)
        for (let k = -1; k <= 1; k++)
          for (const n of this.cells.get(
            `${cell[0]! + i} ${cell[1]! + j} ${cell[2]! + k}`,
          ) ?? [])
            if (distance(this.points[n]!, p) < this.near) return n;
    const key = cell.join(" ");
    const here = this.cells.get(key) ?? [];
    here.push(this.points.length);
    this.cells.set(key, here);
    return this.points.push(p) - 1;
  }
}

/** The body as faces between edges that they share. */
class Shape {
  readonly faces: Face[] = [];
  readonly edges: Edge[] = [];
  readonly corners: Welded;
  readonly near: number;
  /** How often edges of it were halved. */
  rounds = 0;
  private readonly byEntity = new Map<number, Use | null>();
  private readonly byEnds = new Map<string, Edge[]>();

  constructor(
    private readonly r: Reading,
    written: Written[],
    /** Edges that come back, whatever they have for ends. */
    private readonly round: Set<number>,
    extent: Extent,
    readonly size: number,
    near: number,
  ) {
    this.near = near * size;
    this.corners = new Welded(this.near);
    const surfaces = new Map<number, Surface>();
    written.forEach(({ entity, turned }, i) => {
      const number = i + 1;
      let type = entity.type;
      try {
        const plain = entity.type === "FACE";
        const ref = plain ? null : asRef(entity.args[2]);
        type = r.ents.get(ref ?? -1)?.type ?? type;
        const outlines = asList(entity.args[1]).flatMap((b) =>
          this.outline(asRef(b)),
        );
        let surface = surfaces.get(ref ?? -1);
        if (!surface) {
          surface = plain
            ? flatOn(
                outlines
                  .flat()
                  .map(
                    (u) =>
                      this.corners.points[u.forward ? u.edge.from : u.edge.to]!,
                  ),
              )
            : surfaceOf(r, ref, extent);
          if (ref !== null) surfaces.set(ref, surface);
        }
        const uses = outlines.flat();
        const [own, seams] = once(uses);
        const face: Face = {
          number,
          type,
          surface,
          sense:
            (plain || asBool(entity.args[3])) !== !!surface.reversed ? 1 : -1,
          turned,
          outlines: chained(own),
          seams,
        };
        for (const { edge } of uses) edge.faces.add(face);
        this.faces.push(face);
      } catch (e) {
        throw refusal(e, number, type);
      }
    });
  }

  private outline(ref: number | null): Use[][] {
    const bound = this.r.ents.get(ref ?? -1);
    const loop = this.r.ents.get(asRef(bound?.args[1]) ?? -1);
    if (!bound || !loop) throw new NoOutside("unreadable");
    let uses: Use[] = [];
    if (loop.type === "EDGE_LOOP")
      uses = asList(loop.args[1]).flatMap((item) => {
        const oriented = this.r.ents.get(asRef(item) ?? -1);
        const use = this.edge(asRef(oriented?.args[3]));
        if (!use) return [];
        return [{ ...use, forward: use.forward === asBool(oriented?.args[4]) }];
      });
    else if (loop.type === "POLY_LOOP") {
      const corners = asList(loop.args[1]).map((p) =>
        this.corners.number(worldPoint(this.r, asRef(p))),
      );
      uses = corners.flatMap((a, i) => {
        const b = corners[(i + 1) % corners.length]!;
        return a === b ? [] : [this.known(a, b, null, [0, 1])];
      });
    } else if (loop.type !== "VERTEX_LOOP") throw new Unknown(loop.type);
    if (!asBool(bound.args[2]))
      uses = uses.map((u) => ({ ...u, forward: !u.forward })).reverse();
    return uses.length ? [uses] : [];
  }

  /** The edge of an EDGE_CURVE, or nothing where that has no length. */
  private edge(ref: number | null): Use | null {
    const { r } = this;
    const id = ref ?? -1;
    const read = this.byEntity.get(id);
    if (read !== undefined) return read;
    const e = r.ents.get(id);
    const curve = part(e, "EDGE_CURVE") ?? e;
    if (!e || !curve) throw new NoOutside("unreadable");
    const own = part(e, "EDGE")?.args ?? curve.args;
    const [v, w] = [asRef(own[1]), asRef(own[2])];
    const [a, b] = [v, w].map((x) =>
      worldPoint(r, asRef(r.ents.get(x ?? -1)?.args[1])),
    ) as [V3, V3];
    const [from, to] = [this.corners.number(a), this.corners.number(b)];
    const [geometry, sense] =
      curve.args.length > 4 ? [curve.args[3], curve.args[4]] : curve.args;
    const around = v === w || this.round.has(id);
    const use = this.along(
      [a, b],
      [from, to],
      around,
      asRef(geometry),
      asBool(sense),
    );
    this.byEntity.set(id, use);
    return use;
  }

  private along(
    [a, b]: [V3, V3],
    [from, to]: P2,
    around: boolean,
    geometry: number | null,
    sense: boolean,
  ): Use | null {
    if (isLine(this.r, geometry))
      return from === to ? null : this.known(from, to, null, [0, 1]);
    const curve = curveOf(this.r, geometry);
    const { period, range } = curve;
    const way = sense ? 1 : -1;
    let [t0, t1] = [curve.near(a), curve.near(b)];
    const off = Math.max(distance(curve.at(t0), a), distance(curve.at(t1), b));
    if (!(off < BESIDE * this.size)) throw new Broken("an edge on its curve");
    if (from !== to) {
      if (period && (t1 - t0) * way <= 0) t1 += way * period;
      return this.known(from, to, curve, [t0, t1]);
    }
    // Both ends in one place, which may be two vertices: once around, or too short to see.
    const [low, high] = range ?? [0, 0];
    const ahead = period
      ? ((((t1 - t0) * way) % period) + period) % period
      : Math.abs(t1 - t0);
    const isShort =
      !around &&
      distance(a, b) > 1e-3 * this.near &&
      ahead < (period || high - low) / 2;
    if (isShort) return null;
    if (!period && !(distance(curve.at(low), curve.at(high)) < 10 * this.near))
      throw new NoOutside("open");
    [t0, t1] = period
      ? [t0, t0 + way * period]
      : sense
        ? [low, high]
        : [high, low];
    const isPoint = [1, 2, 3].every(
      (k) => distance(curve.at(t0 + (k * (t1 - t0)) / 4), a) < this.near,
    );
    return isPoint ? null : this.known(from, to, curve, [t0, t1]);
  }

  /** That edge, or the one the file has for the face on its other side. */
  private known(from: number, to: number, curve: Curve | null, ends: P2): Use {
    const [a, b] = [this.corners.points[from]!, this.corners.points[to]!];
    const at = curve ? curve.at : (t: number) => add(a, scale(sub(b, a), t));
    const key = from < to ? `${from} ${to}` : `${to} ${from}`;
    const beside = this.byEnds.get(key) ?? [];
    for (const other of beside) {
      if (!other.curve || !curve) {
        if (!other.curve && !curve)
          return { edge: other, forward: other.from === from };
        continue;
      }
      const place = (f: number) => {
        const p = other.at(other.ends[0] + f * (other.ends[1] - other.ends[0]));
        let t = curve.near(p);
        if (curve.period)
          t += curve.period * Math.ceil((Math.min(...ends) - t) / curve.period);
        return {
          far: distance(curve.at(t), p),
          along: (t - ends[0]) / (ends[1] - ends[0]),
        };
      };
      const [quarter, half] = [place(0.25), place(0.5)];
      const close = 10 * this.near;
      if (
        half.far < close &&
        quarter.far < close &&
        half.along > 0.01 &&
        half.along < 0.99
      )
        return {
          edge: other,
          forward: from === to ? quarter.along < 0.5 : other.from === from,
        };
    }
    const edge: Edge = {
      from,
      to,
      at,
      ends,
      curve,
      faces: new Set(),
      level: 0,
      points: [],
    };
    this.edges.push(edge);
    beside.push(edge);
    this.byEnds.set(key, beside);
    return { edge, forward: true };
  }
}

/** The edges that a face has on one side only, and its seams. */
function once(uses: Use[]): [Use[], Edge[]] {
  const ways = new Map<Edge, number>();
  for (const { edge, forward } of uses)
    ways.set(edge, (ways.get(edge) ?? 0) + (forward ? 1 : -1));
  const seen = new Set<Edge>();
  const own = uses.filter(({ edge, forward }) => {
    const sum = ways.get(edge)!;
    if (Math.abs(sum) > 1) throw new NoOutside("unreadable");
    if (sum === 0 || seen.has(edge) || forward !== sum > 0) return false;
    seen.add(edge);
    return true;
  });
  return [own, [...ways].flatMap(([edge, sum]) => (sum === 0 ? [edge] : []))];
}

function chained(uses: Use[]): Use[][] {
  const start = (u: Use) => (u.forward ? u.edge.from : u.edge.to);
  const end = (u: Use) => (u.forward ? u.edge.to : u.edge.from);
  const left = [...uses];
  const out: Use[][] = [];
  while (left.length) {
    const chain = [left.shift()!];
    for (;;) {
      const at = end(chain[chain.length - 1]!);
      if (at === start(chain[0]!)) break;
      const next = left.findIndex((u) => start(u) === at);
      if (next < 0) throw new NoOutside("open");
      chain.push(...left.splice(next, 1));
    }
    out.push(chain);
  }
  return out;
}

const refusal = (e: unknown, face?: number, type?: string): NoOutside => {
  if (e instanceof NoOutside)
    return new NoOutside(e.reason, e.face ?? face, e.what ?? type);
  if (e instanceof Unknown) return new NoOutside("unknown", face, e.what);
  if (e instanceof Broken) return new NoOutside("unreadable", face, e.what);
  if (e instanceof Crossing) return new NoOutside("crosses", face, type);
  return new NoOutside("unreadable", face, type, e);
};

/** What the outside may turn from one point to the next, where it bends so wide: 0 is not known. */
type Turn = (radius: number) => number;

/** Parameters of the points of an edge: it and the faces beside it turn by `turn` at most. */
function places(edge: Edge, turn: Turn, near: number): number[] {
  const curved = [...edge.faces].flatMap((f) =>
    f.surface.kind === "flat" ? [] : [f.surface],
  );
  const [t0, t1] = edge.ends;
  const own = turn(0) / 2 ** edge.level;
  // Beside a free-form face it is as fine as that face.
  const isPlain = curved.every((s) => s.radius !== undefined);
  const most = (radius: number) =>
    isPlain ? turn(radius) / 2 ** edge.level : own;
  let at: number[];
  if (edge.curve) at = sampled(edge.curve, t0, t1, most, near);
  else {
    const n = curved.length ? 2 ** edge.level : 1;
    at = Array.from({ length: n + 1 }, (_, i) => t0 + ((t1 - t0) * i) / n);
  }
  for (const surface of curved) {
    let last: P2 | undefined;
    const normal = (t: number) => {
      last = surface.near(edge.at(t), last);
      return surface.normal(...last);
    };
    at = divided(at, normal, own);
  }
  return at;
}

/** Over the next step: a knot closer to an end of its edge is that end, but for rounding. */
const BY_END = 0.01;

/** The points of an edge without its ends. */
function dividedAt(edge: Edge, [a, b]: [V3, V3], turn: Turn, near: number) {
  const all = places(edge, turn, near).map(edge.at);
  const end = all.length - 1;
  [all[0], all[end]] = [a, b];
  const out: V3[] = [];
  for (let i = 1; i < end; i++) {
    const p = all[i]!;
    const isAt = (q: V3, next: V3) =>
      distance(p, q) < Math.max(near, BY_END * distance(p, next));
    if (isAt(a, all[i + 1]!) || isAt(b, all[i - 1]!)) continue;
    if (distance(p, out[out.length - 1] ?? a) >= near) out.push(p);
  }
  return out;
}

/** Everything of a drawing before it is known which side is out. */
interface Drawn {
  points: V3[];
  triangles: Three[];
  /** The face of each triangle. */
  of: Face[];
}

/**
 * Without triangles that lie on each other: a flat face and the rounding beside it may
 * both cut the same corner off the edge between them. `shared` is how many points are of edges.
 */
function withoutPairs({ points, triangles, of }: Drawn, shared: number): Drawn {
  const other = new Map<number, number>();
  const gone = new Set<number>();
  triangles.forEach((t, i) => {
    if (t.some((k) => k >= shared)) return;
    const [a, b, c] = [...t].sort((p, q) => p - q) as Three;
    const key = (a * shared + b) * shared + c;
    const first = other.get(key);
    if (first === undefined) other.set(key, i);
    else gone.add(first).add(i);
  });
  if (!gone.size) return { points, triangles, of };
  const isLeft = (_: unknown, i: number) => !gone.has(i);
  return {
    points,
    triangles: triangles.filter(isLeft),
    of: of.filter(isLeft),
  };
}

function drawn(shape: Shape, turn: Turn, enough: number): Drawn | null {
  for (; ; shape.rounds++) {
    const points = [...shape.corners.points];
    for (const edge of shape.edges) {
      const ends: [V3, V3] = [points[edge.from]!, points[edge.to]!];
      edge.points = [edge.from];
      for (const p of dividedAt(edge, ends, turn, shape.near))
        edge.points.push(points.push(p) - 1);
      edge.points.push(edge.to);
      if (points.length > enough) return null;
    }
    const shared = points.length;
    const d = {
      points,
      most: enough,
      near: shape.near,
      beside: BESIDE * shape.size,
    };
    const triangles: Three[] = [];
    const of: Face[] = [];
    const crossing: Face[] = [];
    for (const face of shape.faces)
      try {
        const { radius = 0, outer = 0 } = face.surface;
        const own = turn(Math.max(radius, outer));
        for (const t of triangled(face, { ...d, turn: own })) {
          triangles.push(t);
          of.push(face);
        }
      } catch (e) {
        if (e instanceof TooMany) return null;
        if (!(e instanceof Crossing)) throw refusal(e, face.number, face.type);
        crossing.push(face);
      }
    if (!crossing.length)
      return points.length > enough
        ? null
        : withoutPairs({ points, triangles, of }, shared);
    const first = crossing[0]!;
    const finer = new Set(
      crossing.flatMap((f) => f.outlines.flat().map((u) => u.edge)),
    );
    if (shape.rounds === ROUNDS || !finer.size)
      throw new NoOutside("crosses", first.number, first.type);
    for (const edge of finer) edge.level++;
  }
}

function triangled(face: Face, d: Drawing): Three[] {
  const outlines = face.outlines
    .map((outline) =>
      outline.flatMap(({ edge, forward }) => {
        const all = forward ? edge.points : [...edge.points].reverse();
        return all.slice(0, -1);
      }),
    )
    .map((loop) => (face.other ? loop.reverse() : loop))
    .filter((loop) => loop.length > 2);
  // Edges that fall together leave nothing of a face that had no more than those.
  if (face.outlines.length && !outlines.length) return [];
  if (!outlines.length && face.surface.kind === "flat") return [];
  const { surface, sense } = face;
  const within = outlines.length ? inFace(face, outlines, d) : undefined;
  face.sure = within !== undefined;
  let found: Three[];
  try {
    found = faceTriangles({ surface, sense, within }, outlines, d);
  } catch (e) {
    if (!(e instanceof WrongSide)) throw e;
    const other = outlines.map((loop) => [...loop].reverse());
    found = faceTriangles({ surface, sense, within }, other, d);
  }
  return face.turned ? found.map(([a, b, c]): Three => [a, c, b]) : found;
}

/** A place well inside a face, from a seam, where its outline alone may not tell which part it is. */
function inFace(face: Face, outlines: number[][], d: Drawing) {
  const [seam] = face.seams;
  if (!seam || !byItsSide(face)) return undefined;
  const p = seam.at((seam.ends[0] + seam.ends[1]) / 2);
  const border = Math.min(
    ...outlines.flat().map((i) => distance(d.points[i]!, p)),
  );
  return border > 100 * d.near ? p : undefined;
}

const sixth = (a: V3, b: V3, c: V3) => dot(a, cross(b, c)) / 6;

/** The solid angle under which triangles are seen from `p`, 4π from within. */
function seen(points: V3[], triangles: Three[], p: V3): number {
  let sum = 0;
  for (const t of triangles) {
    const [a, b, c] = t.map((i) => sub(points[i]!, p)) as [V3, V3, V3];
    const [la, lb, lc] = [norm(a), norm(b), norm(c)];
    sum +=
      2 *
      Math.atan2(
        dot(a, cross(b, c)),
        la * lb * lc + dot(a, b) * lc + dot(b, c) * la + dot(c, a) * lb,
      );
  }
  return sum;
}

/** Whether which part of the surface a face is depends on the way its outline runs. */
const byItsSide = ({ surface: s }: Face) =>
  s.poles.length > 0 || (s.period[0] > 0 && s.period[1] > 0);

/**
 * Turns the triangles so that they all face out of the body, holes in it included.
 * `folded` are the faces that lie back over the ones beside them: the other part of
 * their surface is the one that goes on from those.
 */
function facingOut({ points, triangles, of }: Drawn): {
  volume: number;
  turned: Set<Face>;
  folded: Face[];
} {
  const n = points.length;
  const sides = new Map<number, number[]>();
  triangles.forEach((t, i) => {
    for (let k = 0; k < 3; k++) {
      const [a, b] = [t[k]!, t[(k + 1) % 3]!];
      const key = a < b ? a * n + b : b * n + a;
      const own = sides.get(key);
      // The way the side runs is kept in the last bit.
      if (own) own.push(2 * i + (a < b ? 1 : 0));
      else sides.set(key, [2 * i + (a < b ? 1 : 0)]);
    }
  });
  const beside: number[][] = triangles.map(() => []);
  for (const own of sides.values()) {
    const face = of[own[0]! >> 1]!;
    if (own.length !== 2)
      throw new NoOutside(
        own.length === 1 ? "open" : "crosses",
        face.number,
        face.type,
      );
    const [p, q] = own as [number, number];
    const same = (p & 1) === (q & 1) ? 1 : 0;
    beside[p >> 1]!.push(2 * (q >> 1) + same);
    beside[q >> 1]!.push(2 * (p >> 1) + same);
  }

  const turn = new Int8Array(triangles.length);
  const pieces: { own: number[]; volume: number }[] = [];
  const origin = points[triangles[0]![0]]!;
  for (let first = 0; first < triangles.length; first++) {
    if (turn[first]) continue;
    turn[first] = 1;
    const own = [first];
    for (const i of own)
      for (const next of beside[i]!) {
        const [j, way] = [next >> 1, next & 1 ? -turn[i]! : turn[i]!];
        if (!turn[j]) {
          turn[j] = way;
          own.push(j);
        } else if (turn[j] !== way)
          throw new NoOutside("unreadable", of[j]!.number, of[j]!.type);
      }
    let volume = 0;
    for (const i of own) {
      const [a, b, c] = triangles[i]!.map((k) => sub(points[k]!, origin));
      volume += turn[i]! * sixth(a!, b!, c!);
    }
    pieces.push({ own, volume });
  }
  pieces.sort((a, b) => Math.abs(b.volume) - Math.abs(a.volume));
  const total = pieces.reduce(
    (sum, { volume }, i) => sum + (i ? -1 : 1) * Math.abs(volume),
    0,
  );
  pieces.forEach(({ own, volume }, i) => {
    // The largest is the outside, and what is within it a hollow.
    const way = volume > 0 === (i === 0) ? 1 : -1;
    for (const j of own) turn[j]! *= way;
    if (i === 0) return;
    const p = points[triangles[own[0]!]![0]]!;
    pieces.slice(0, i).forEach((other, k) => {
      const around = Math.abs(
        seen(
          points,
          other.own.map((j) =>
            turn[j]! > 0
              ? triangles[j]!
              : ([
                  triangles[j]![0],
                  triangles[j]![2],
                  triangles[j]![1],
                ] as Three),
          ),
          p,
        ),
      );
      if (around > 2 * Math.PI !== (k === 0)) throw new NoOutside("several");
    });
  });
  const turned = new Set<Face>();
  const kept = new Set<Face>();
  triangles.forEach(([a, b, c], i) => {
    if (turn[i]! > 0) kept.add(of[i]!);
    else {
      turned.add(of[i]!);
      triangles[i] = [a, c, b];
    }
  });
  // Faces that disagree on which side is out: a flat one is right all the same. Some
  // files have a face the other way round as a whole, and some only its outline.
  const folded: Face[] = [];
  if (kept.size && turned.size) {
    const less = kept.size < turned.size ? kept : turned;
    const smooth = joints(points, triangles, of, beside);
    for (const f of [...kept, ...turned]) {
      if (f.sure || !byItsSide(f)) continue;
      const { on, back } = smooth.get(f) ?? { on: 0, back: 0 };
      if (back > 100 * on) folded.push(f);
      else if (less.has(f) && !(on > 100 * back))
        throw new NoOutside("unreadable", f.number, f.type);
    }
  }
  return { volume: total, turned, folded };
}

/**
 * Along how much of its outline each face goes on smoothly in the one beside it, and
 * along how much it lies back over that.
 */
function joints(
  points: V3[],
  triangles: Three[],
  of: Face[],
  beside: number[][],
): Map<Face, { on: number; back: number }> {
  const out = new Map<Face, { on: number; back: number }>();
  const facing = (i: number) => {
    const [a, b, c] = triangles[i]!.map((k) => points[k]!) as [V3, V3, V3];
    return cross(sub(b, a), sub(c, a));
  };
  triangles.forEach((t, i) => {
    const f = of[i]!;
    for (const next of beside[i]!) {
      const j = next >> 1;
      if (of[j] === f) continue;
      const [a, b] = t.filter((k) => triangles[j]!.includes(k));
      const own = out.get(f) ?? { on: 0, back: 0 };
      out.set(f, own);
      const bend = angle(facing(i), facing(j));
      const long = distance(points[a!]!, points[b!]!);
      if (bend < 0.6) own.on += long;
      else if (bend > Math.PI - 0.6) own.back += long;
    }
  });
  return out;
}

/** Whether two faces are on one surface that turns about one axis. */
function alike({ surface: s }: Face, { surface: t }: Face, near: number) {
  if (s.kind !== t.kind || !s.axis || !t.axis) return false;
  const apart = sub(t.axis.at, s.axis.at);
  const { along } = s.axis;
  const off = s.kind === "ball" ? apart : cross(apart, along);
  const same = (a = 0, b = 0) => Math.abs(a - b) < near;
  return (
    norm(cross(along, t.axis.along)) < 1e-6 &&
    norm(off) < near &&
    (s.kind === "cone" || same(s.radius, t.radius)) &&
    same(s.outer, t.outer)
  );
}

/**
 * Faces that together go all the way around an axis, as where a file has a hole in two
 * halves: each with the first of them.
 */
function gatheredRound(shape: Shape): Map<Face, Face> {
  const joined = new Map<Face, Face>();
  const first = (f: Face): Face => {
    const other = joined.get(f);
    return other ? first(other) : f;
  };
  const cuts: { face: Face; around: number }[] = [];
  for (const edge of shape.edges) {
    const [f, g] = [...edge.faces];
    if (!f || !g || edge.faces.size > 2) continue;
    if (!alike(f, g, 100 * shape.near)) continue;
    const { surface: s } = f;
    // Along the axis: the same angle around it at three places.
    const places = [0.2, 0.5, 0.8].map((k) =>
      edge.at(edge.ends[0] + k * (edge.ends[1] - edge.ends[0])),
    );
    const angles = places.map((p) => s.near(p)[0]);
    if (angles.some((u) => !oneAngle(u, angles[1]!))) continue;
    const [n, m] = [s, g.surface].map((x) => x.normal(...x.near(places[1]!)));
    if (Math.abs(dot(n!, m!)) < 1 - 1e-6) continue;
    cuts.push({ face: f, around: angles[1]! });
    const [a, b] = [first(f), first(g)];
    if (a !== b)
      joined.set(a.number < b.number ? b : a, a.number < b.number ? a : b);
  }
  const members = new Map<Face, Set<Face>>();
  for (const f of shape.faces) {
    const own = members.get(first(f)) ?? new Set();
    members.set(first(f), own.add(f));
  }
  const out = new Map<Face, Face>();
  for (const [one, own] of members) {
    const around = cuts.flatMap((c) =>
      first(c.face) === one ? [c.around] : [],
    );
    const apart = around.filter(
      (u, i) => !around.slice(0, i).some((v) => oneAngle(u, v)),
    );
    if (own.size > 1 && apart.length >= own.size)
      for (const f of own) out.set(f, one);
  }
  return out;
}

const oneAngle = (a: number, b: number) =>
  Math.abs(Math.sin((a - b) / 2)) < 1e-4;

function described(
  shape: Shape,
  { points, triangles, of }: Drawn,
  turned: Set<Face>,
): { triangleFaces: number[]; faces: OutsideFace[] } {
  const joined = gatheredRound(shape);
  const numbers = new Map<Face, number>();
  const faces: OutsideFace[] = [];
  const moments: V3[] = [];
  const triangleFaces = triangles.map((t, i) => {
    const face = joined.get(of[i]!) ?? of[i]!;
    let number = numbers.get(face);
    const [a, b, c] = t.map((k) => points[k]!) as [V3, V3, V3];
    const square = scale(cross(sub(b, a), sub(c, a)), 0.5);
    if (!number) {
      number = faces.length + 1;
      numbers.set(face, number);
      const { surface } = face;
      const side =
        face.sense * (face.turned ? -1 : 1) * (turned.has(face) ? -1 : 1);
      moments.push([0, 0, 0]);
      faces.push({
        face: number,
        kind: surface.kind,
        area: 0,
        centre: [0, 0, 0],
        ...(surface.kind === "flat"
          ? { normal: scale(surface.normal(0, 0), side) }
          : {}),
        ...(surface.axis ? { axis: surface.axis } : {}),
        ...(surface.radius === undefined
          ? {}
          : { radius: surface.radius, hollow: side < 0 }),
        ...(surface.outer === undefined ? {} : { outer: surface.outer }),
      });
    }
    const area = norm(square);
    const own = faces[number - 1]!;
    own.area += area;
    const third = scale(add(add(a, b), c), area / 3);
    moments[number - 1] = add(moments[number - 1]!, third);
    return number;
  });
  faces.forEach((f, i) => {
    if (f.area > 0) f.centre = scale(moments[i]!, 1 / f.area);
  });
  return { triangleFaces, faces };
}

/** Only the points in use, with no more digits than there is sense in. */
function tidy(points: V3[], triangles: Three[], size: number) {
  const step = 10 ** (Math.floor(Math.log10(size)) - 8);
  const digits = Math.min(Math.max(-Math.log10(step), 0), 100);
  const number = new Map<number, number>();
  const kept: V3[] = [];
  const named = triangles.map(
    (t) =>
      t.map((i) => {
        let own = number.get(i);
        if (own === undefined) {
          own = kept.length;
          number.set(i, own);
          kept.push(
            points[i]!.map((x) => Number(x.toFixed(digits))) as unknown as V3,
          );
        }
        return own;
      }) as Three,
  );
  return { points: kept, triangles: named };
}

function mirrored(
  { points, triangles }: Drawn,
  { triangleFaces, faces, volume }: Omit<Outside, "points" | "triangles">,
  f: Frame,
  size: number,
): Outside {
  return {
    ...tidy(
      points.map((p) => applyPoint(f, p)),
      triangles.map(([a, b, c]): Three => [a, c, b]),
      size,
    ),
    triangleFaces,
    faces: faces.map(({ centre, normal, axis, ...face }) => ({
      ...face,
      centre: applyPoint(f, centre),
      ...(normal && { normal: applyDir(f, normal) }),
      ...(axis && {
        axis: { at: applyPoint(f, axis.at), along: applyDir(f, axis.along) },
      }),
    })),
    volume,
  };
}

/** What is wrong with a face is said where that is read. */
const ifItCan = (look: () => void) => {
  try {
    look();
  } catch {
    // It has no part in the size of the body.
  }
};

/** [m] Two vertices closer than this are one before the size of the body is known. */
const SAME = 1e-9;

/** A ball around the ends and some places of every edge, before anything else is known. */
function extentOf(r: Reading, written: Written[], round: Set<number>): Extent {
  const low: V3 = [Infinity, Infinity, Infinity];
  const high: V3 = [-Infinity, -Infinity, -Infinity];
  const take = (p: V3) =>
    p.forEach((x, k) => {
      low[k] = Math.min(low[k]!, x);
      high[k] = Math.max(high[k]!, x);
    });
  const known = new Set<number>();
  for (const { entity } of written)
    for (const b of asList(entity.args[1])) {
      const loop = r.ents.get(asRef(r.ents.get(asRef(b) ?? -1)?.args[1]) ?? -1);
      if (loop?.type === "POLY_LOOP")
        for (const p of asList(loop.args[1]))
          ifItCan(() => take(worldPoint(r, asRef(p))));
      if (loop?.type !== "EDGE_LOOP") continue;
      for (const item of asList(loop.args[1])) {
        const ref = asRef(r.ents.get(asRef(item) ?? -1)?.args[3]);
        const e = r.ents.get(ref ?? -1);
        if (!e || known.has(ref!)) continue;
        known.add(ref!);
        const own = part(e, "EDGE_CURVE") ?? e;
        const [v, w] = [asRef(own.args[1]), asRef(own.args[2])];
        const ends: V3[] = [];
        for (const x of [v, w])
          ifItCan(() =>
            ends.push(worldPoint(r, asRef(r.ents.get(x ?? -1)?.args[1]))),
          );
        ends.forEach(take);
        const geometry = asRef(own.args[3]);
        const [a, b] = ends;
        const isRound =
          round.has(ref!) || (!!a && !!b && distance(a, b) < SAME);
        if (!isRound || isLine(r, geometry)) continue;
        ifItCan(() => {
          const curve = curveOf(r, geometry);
          if (curve.period)
            for (let k = 0; k < 4; k++)
              take(curve.at((curve.range?.[0] ?? 0) + (k * curve.period) / 4));
        });
      }
    }
  if (low[0] > high[0]) return { middle: [0, 0, 0], radius: 0 };
  return {
    middle: scale(add(low, high), 0.5),
    radius: distance(low, high) / 2,
  };
}

/** Of a body without a single edge: a ball or a ring. */
function sizeOf(r: Reading, written: Written[]): number {
  let size = 0;
  for (const { entity } of written)
    ifItCan(() => {
      const s = surfaceOf(r, asRef(entity.args[2]), {
        middle: [0, 0, 0],
        radius: 1,
      });
      size = Math.max(size, 2 * ((s.outer ?? 0) + (s.radius ?? 0)));
    });
  return size || 1;
}

/**
 * The closed outside of a solid, in metres in the file's top frame. Throws a
 * `NoOutside` that names what is in the way.
 */
export function outsideOf(
  ents: Entities,
  solid: Pick<PlacedSolid, "id" | "frame" | "scale" | "angle">,
  turn = TURN,
): Outside {
  const { scale: length, angle: radians } = solid;
  // A mirror turns the sides of a surface around: such a body is read as it is drawn.
  const { x, y, z } = solid.frame;
  const mirror = dot(cross(x, y), z) < 0 ? solid.frame : null;
  const frame = mirror ? IDENTITY : solid.frame;
  const r: Reading = { ents, frame, scale: length, angle: radians };
  const written = facesOf(ents, solid.id);
  const round = alone(ents, written);
  const extent = extentOf(r, written, round);
  const size = 2 * extent.radius || sizeOf(r, written);
  let open: unknown;
  // Faces with edges of their own do not always meet as closely as the first of these.
  for (const near of [1e-6, 1e-5, 1e-4]) {
    try {
      const shape = new Shape(r, written, round, extent, size, near);
      let step = STEPS.indexOf(1);
      let isThin = false;
      for (;;) {
        const isLast = isThin || step === STEPS.length - 1;
        const most = turn * STEPS[step]!;
        const turnAt = (radius: number) =>
          Math.min(most, Math.max(turn, Math.sqrt((8 * SAG * size) / radius)));
        const all = drawn(shape, turnAt, isLast ? MOST : MANY);
        if (!all) {
          if (isLast) throw new NoOutside("fine");
          step++;
          continue;
        }
        if (!all.triangles.length) throw new NoOutside("empty");
        const { volume, turned, folded } = facingOut(all);
        if (folded.length) {
          if (folded.some((f) => f.other))
            throw new NoOutside(
              "unreadable",
              folded[0]!.number,
              folded[0]!.type,
            );
          for (const f of folded) f.other = true;
          continue;
        }
        if (!(volume > 1e-12 * size ** 3)) throw new NoOutside("empty");
        const through = crossing(all.points, all.triangles, DEEP * size);
        if (through) {
          const { number, type } = all.of[through[0]]!;
          if (!step) throw new NoOutside("crosses", number, type);
          isThin = true;
          step--;
          continue;
        }
        const found = { ...described(shape, all, turned), volume };
        return mirror
          ? mirrored(all, found, mirror, size)
          : { ...tidy(all.points, all.triangles, size), ...found };
      }
    } catch (e) {
      if (!(e instanceof NoOutside)) throw refusal(e);
      if (e.reason !== "open") throw open ?? e;
      open ??= e;
    }
  }
  throw open;
}
