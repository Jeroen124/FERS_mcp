/**
 * The normal stress of a member from its axial force and its two bending
 * moments: the highest and the lowest over the cross-section, tension positive.
 * Elastic and on the full section, so a concrete one is uncracked; no shear, no
 * torsion and no warping.
 *
 * In the engine's signs (see `ec2.rs`): fx is positive in compression, a
 * positive Mz stretches the +y side and a positive My presses the +z side.
 */
import {
  cubicTurns,
  evalPoly,
  forcesActTogether,
  memberForceSpans,
  memberLengths,
  type DiagramPoint,
  type ForceSpan,
  type MemberForceResult,
} from "~/lib/memberForces";
import type { StressType } from "~/lib/diagramType";
import { regionFromCommands } from "~/lib/section/computeSection";
import { computeGeometric } from "~/lib/section/geometricProperties";
import {
  bboxDiagonal,
  convexHull,
  polygoniseLoop,
  regionBBox,
} from "~/lib/section/geometry";
import { impliedOutline } from "~/lib/section/statedShape";
import {
  getMembers,
  getNodes,
  getSections,
  getShapePaths,
} from "~/lib/modelTree";
import {
  MemberType,
  type Member,
  type Node,
  type Results,
  type Section,
  type ShapePath,
} from "~/types";
import type FERS from "~/types/extendedFERS";
import {
  getForceScaleFactor,
  getLengthScaleFactor,
  getPressureScaleFactor,
} from "~/utils/unit-conversion-functions";

/** σ = n·N + my·My + mz·Mz at one corner, for N in tension. */
interface Corner {
  n: number;
  my: number;
  mz: number;
}

/**
 * The stress over the cross-section at one place, tension positive:
 * σ = at + y·Y + z·Z with Y and Z along the member's local axes, in model
 * lengths from its own axis as the 3D view draws it.
 */
export interface StressPlane {
  at: number;
  y: number;
  z: number;
}

/** A length of member over which each of the three goes from `from` to `to`. */
export interface StressPiece {
  t0: number;
  t1: number;
  from: StressPlane;
  to: StressPlane;
}

/** What one unit of N (in tension), My and Mz adds to a plane. */
interface SectionPlane {
  n: StressPlane;
  my: StressPlane;
  mz: StressPlane;
}

interface SectionStress {
  corners: Corner[];
  /** Those the pieces are cut by. */
  outer: Corner[];
  plane: SectionPlane;
}

/** Why a section has no stresses. */
export type StressGap = "no-outline" | "outline-differs";

export interface StressModel {
  nodes: Node[];
  members: Member[];
  sections: Section[];
  shapePaths: ShapePath[];
  lengthUnit?: string | null;
  forceUnit?: string | null;
  pressureUnit?: string | null;
}

export interface StressExtreme {
  value: number;
  /** Along the member, 0 to 1. */
  t: number;
}

export interface MemberStresses {
  smax: DiagramPoint[];
  smin: DiagramPoint[];
  /** The highest of smax and the lowest of smin. */
  max: StressExtreme;
  min: StressExtreme;
}

/** Stresses of one result set, in the model's stress unit. */
export interface StressField {
  /**
   * Null for a member without a section or without its shape, and for a result
   * whose N, My and Mz do not act at the same moment: an earthquake's combined
   * response, the extremes over time.
   */
  of(memberId: number | string): MemberStresses | null;
  /**
   * The stress over the whole section along a member, in `count` pieces that
   * are cut where it jumps, bends or peaks. Null where `of` gives none, and for
   * an envelope of several results: its highest and its lowest stress belong to
   * different ones, so no one plane holds both.
   */
  pieces(memberId: number | string, count: number): StressPiece[] | null;
  /** False for an envelope of several results, which has no `pieces`. */
  single: boolean;
  /** Whether the forces act together, so that there can be stresses at all. */
  together: boolean;
  /** Sections of the model's members for which no stress can be given. */
  gaps: { section: Section; gap: StressGap }[];
}

// An outline that is off by more than this from the area and second moments the
// solver used is not the shape that carries these forces.
const OUTLINE_TOLERANCE = 0.05;
const ARC_SAGITTA_REL = 1e-4;

/** The second moments about local y and z, also for a section stated about its principal axes. */
function centroidalMoments(
  s: Section,
  outlineIyz: number,
): { iy: number; iz: number; iyz: number } {
  const angle = ((s.principal_axis_angle ?? 0) * Math.PI) / 180;
  const given = s.i_yz ?? 0;
  if (given !== 0 && given * given < s.i_y * s.i_z)
    return { iy: s.i_y, iz: s.i_z, iyz: given };
  if (angle === 0) return { iy: s.i_y, iz: s.i_z, iyz: outlineIyz };
  // i_y and i_z are about y′ and z′, turned from y toward z by the angle.
  const c = Math.cos(angle);
  const d = Math.sin(angle);
  return {
    iy: s.i_y * c * c + s.i_z * d * d,
    iz: s.i_y * d * d + s.i_z * c * c,
    iyz: (s.i_z - s.i_y) * c * d,
  };
}

const onPlane = (p: StressPlane, y: number, z: number): number =>
  p.at + p.y * y + p.z * z;

const scaled = (p: StressPlane, f: number): StressPlane => ({
  at: p.at * f,
  y: p.y * f,
  z: p.z * f,
});

function sectionStress(
  section: Section,
  shapePaths: ShapePath[],
  metresPerUnit: number,
  // Stress units per force over model length squared.
  perUnit: number,
): SectionStress | StressGap {
  let commands = null;
  let unit = 1; // model lengths per length of the outline
  // Where the 3D view puts the member's axis on the outline (sectionOutline).
  let axis = { y: section.centroid_y ?? 0, z: section.centroid_z ?? 0 };
  if (section.shape_path != null) {
    commands =
      shapePaths.find((p) => p.id === section.shape_path)?.shape_commands ??
      null;
  } else {
    const implied = impliedOutline(section, metresPerUnit);
    commands = implied?.commands ?? null;
    axis = implied?.centroid ?? axis;
    unit = 1 / metresPerUnit;
  }
  if (!commands) return "no-outline";

  let region;
  let shape;
  try {
    region = regionFromCommands(commands);
    shape = computeGeometric(region);
  } catch {
    return "no-outline";
  }
  const u4 = unit ** 4;
  const { iy, iz, iyz } = centroidalMoments(section, shape.i_yz * u4);
  const size = Math.max(iy, iz);
  // The smaller principal moment: for a thin section off its axes it is a small
  // difference of large numbers, and the stress divides by it.
  const least = (a: number, b: number, ab: number) =>
    (a + b) / 2 - Math.hypot((a - b) / 2, ab);
  const minor = least(shape.i_y * u4, shape.i_z * u4, shape.i_yz * u4);
  const off = (a: number, b: number, scale: number) =>
    !(Math.abs(a - b) <= OUTLINE_TOLERANCE * scale);
  if (
    off(section.area, shape.area * unit * unit, section.area) ||
    off(iy, shape.i_y * u4, iy) ||
    off(iz, shape.i_z * u4, iz) ||
    off(iyz, shape.i_yz * u4, size) ||
    off(least(iy, iz, iyz), minor, minor)
  )
    return "outline-differs";

  const sagitta = bboxDiagonal(regionBBox(region)) * ARC_SAGITTA_REL;
  const points = region.loops
    .filter((loop) => loop.role === "solid")
    .flatMap((loop) => polygoniseLoop(loop, sagitta));
  const det = (iy * iz - iyz * iyz) / perUnit;
  // The planes stand on the drawn axis, the bending on the centroid.
  const dy = (axis.y - shape.centroid_y) * unit;
  const dz = (axis.z - shape.centroid_z) * unit;
  const bending = (y: number, z: number): StressPlane => ({
    at: y * dy + z * dz,
    y,
    z,
  });
  const plane: SectionPlane = {
    n: { at: perUnit / section.area, y: 0, z: 0 },
    my: bending(iyz / det, -iz / det),
    mz: bending(iy / det, -iyz / det),
  };
  // Stress is linear over the section: its extremes are at corners of the hull.
  const corners = convexHull(points).map((p) => {
    const y = (p.y - axis.y) * unit;
    const z = (p.z - axis.z) * unit;
    return {
      n: onPlane(plane.n, y, z),
      my: onPlane(plane.my, y, z),
      mz: onPlane(plane.mz, y, z),
    };
  });
  return { corners, plane, outer: outermost(corners) };
}

/** A mirrored member has its section's y the other way round. */
function mirroredStress({
  corners,
  outer,
  plane,
}: SectionStress): SectionStress {
  const turned = ({ at, y, z }: StressPlane, side: 1 | -1): StressPlane => ({
    at: side * at,
    y: -side * y,
    z: side * z,
  });
  const flipped = (k: Corner): Corner => ({ ...k, mz: -k.mz });
  return {
    corners: corners.map(flipped),
    outer: outer.map(flipped),
    plane: {
      n: plane.n,
      my: turned(plane.my, 1),
      mz: turned(plane.mz, -1),
    },
  };
}

/** Steps along a span, which runs from one of the engine's stations to the next. */
const DRAWN_STEPS = 4;

const cornerPoly = (c: Corner, span: ForceSpan): number[] =>
  [0, 1, 2, 3].map(
    (i) =>
      -c.n * (span.fx[i] ?? 0) +
      c.my * (span.my[i] ?? 0) +
      c.mz * (span.mz[i] ?? 0),
  );

/** Equal but for round-off. */
const nearly = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-9 * Math.min(Math.abs(a), Math.abs(b));

function stressesOver(spans: ForceSpan[], corners: Corner[]): MemberStresses {
  const smax: DiagramPoint[] = [];
  const smin: DiagramPoint[] = [];
  let max: StressExtreme = { value: -Infinity, t: 0 };
  let min: StressExtreme = { value: Infinity, t: 0 };
  spans.forEach((span, k) => {
    const polys = corners.map((c) => cornerPoly(c, span));
    const at = (s: number) => {
      let hi = 0;
      let lo = 0;
      const v = polys.map((p) => evalPoly(p, s));
      v.forEach((x, i) => {
        if (x > v[hi]!) hi = i;
        if (x < v[lo]!) lo = i;
      });
      return { s, hi, lo, max: v[hi]!, min: v[lo]! };
    };
    const samples = Array.from({ length: DRAWN_STEPS + 1 }, (_, i) =>
      at(i / DRAWN_STEPS),
    );
    // Only a corner that governs somewhere can hold the peak between samples.
    const governing = new Set(samples.flatMap((p) => [p.hi, p.lo]));
    const turns = new Set([...governing].flatMap((i) => cubicTurns(polys[i]!)));
    for (const s of turns) samples.push(at(s));
    samples.sort((a, b) => a.s - b.s);

    const joined = k > 0 && spans[k - 1]!.t1 === span.t0;
    samples.forEach((p, i) => {
      const t = span.t0 + p.s * (span.t1 - span.t0);
      if (p.max > max.value && !nearly(p.max, max.value))
        max = { value: p.max, t };
      if (p.min < min.value && !nearly(p.min, min.value))
        min = { value: p.min, t };
      const repeats =
        i === 0 &&
        joined &&
        nearly(smax[smax.length - 1]!.value, p.max) &&
        nearly(smin[smin.length - 1]!.value, p.min);
      if (repeats) return;
      smax.push({ t, value: p.max });
      smin.push({ t, value: p.min });
    });
  });
  return { smax, smin, max, min };
}

function planeOn(
  { n, my, mz }: SectionPlane,
  span: ForceSpan,
  t: number,
): StressPlane {
  const s = (t - span.t0) / (span.t1 - span.t0);
  const parts = [
    scaled(n, -evalPoly(span.fx, s)),
    scaled(my, evalPoly(span.my, s)),
    scaled(mz, evalPoly(span.mz, s)),
  ];
  const sum = (k: keyof StressPlane) => parts.reduce((v, p) => v + p[k], 0);
  return { at: sum("at"), y: sum("y"), z: sum("z") };
}

/** An extreme this close to a jump or a bend is cut at it. */
const SAME_PLACE = 1e-3;
/** What a piece may miss of the greatest stress, in the search for the cuts. */
const LEAST_MISS = 1e-4;
const MOST_MISS = 4;
/**
 * What a piece of the whole length weighs beside a missed stress. The deformed
 * member is drawn with the same pieces, straight ones, and bends where its
 * stress may be the same all along.
 */
const LENGTH_WEIGHT = 0.5;

/** The few corners farthest out: a round section has dozens of them. */
function outermost(corners: Corner[]): Corner[] {
  const most = (k: "my" | "mz") =>
    Math.max(...corners.map((c) => Math.abs(c[k]))) || 1;
  const [my, mz] = [most("my"), most("mz")];
  const farthest = [-1, 0, 1].flatMap((a) =>
    [-1, 0, 1].map((b) => {
      const out = (c: Corner) => (a * c.my) / my + (b * c.mz) / mz;
      return corners.reduce((x, c) => (out(c) > out(x) + 1e-9 ? c : x));
    }),
  );
  return [...new Set(farthest)];
}

/** The corners' stresses at a place, on either side of a jump. */
interface Station {
  t: number;
  before: number[];
  after: number[];
}

function stationsOf(
  spans: ForceSpan[],
  corners: Corner[],
  places: number[],
  count: number,
): Station[] {
  const stations: Station[] = [];
  for (const span of spans) {
    const polys = corners.map((c) => cornerPoly(c, span));
    const length = span.t1 - span.t0;
    const at = (t: number) =>
      polys.map((p) => evalPoly(p, (t - span.t0) / length));
    const steps = Math.ceil(length * 4 * count - 1e-6);
    const inside = [
      ...Array.from(
        { length: Math.max(0, steps - 1) },
        (_, i) => span.t0 + ((i + 1) / steps) * length,
      ),
      ...places.filter((t) => t > span.t0 && t < span.t1),
    ].sort((a, b) => a - b);

    const start = at(span.t0);
    const last = stations[stations.length - 1];
    if (last?.t === span.t0) last.after = start;
    else stations.push({ t: span.t0, before: start, after: start });
    for (const t of inside) {
      const v = at(t);
      stations.push({ t, before: v, after: v });
    }
    const end = at(span.t1);
    stations.push({ t: span.t1, before: end, after: end });
  }
  return stations;
}

/** Whether a straight piece from `i` to `j` misses no more than `allowed`. */
function fits(
  stations: Station[],
  i: number,
  j: number,
  allowed: number,
): boolean {
  const { t: t0, after: from } = stations[i]!;
  const { t: t1, before: to } = stations[j]!;
  for (let k = i + 1; k < j; k++) {
    const { t, before, after } = stations[k]!;
    const s = (t - t0) / (t1 - t0);
    for (let c = 0; c < from.length; c++) {
      const drawn = from[c]! + s * (to[c]! - from[c]!);
      if (Math.abs(drawn - before[c]!) > allowed) return false;
      if (Math.abs(drawn - after[c]!) > allowed) return false;
    }
  }
  return true;
}

/**
 * Where to cut a member into `count` pieces, straight from cut to cut: at its
 * two extremes, and elsewhere so that the most any piece misses of the stress
 * is as little as that number of pieces allows.
 */
function cutsOf(
  spans: ForceSpan[],
  corners: Corner[],
  { max, min }: MemberStresses,
  count: number,
): number[] {
  const largest = Math.max(Math.abs(max.value), Math.abs(min.value));
  const joints = [0, ...spans.map((s) => s.t1)];
  // A turning point comes out of a cubic: beside a load it can stand a rounding
  // away from the jump, and the piece after it would start on the wrong side.
  const places = [max.t, min.t].map((t) => {
    const near = joints.reduce((a, b) =>
      Math.abs(b - t) < Math.abs(a - t) ? b : a,
    );
    return Math.abs(near - t) <= SAME_PLACE ? near : t;
  });
  const stations = stationsOf(spans, corners, places, count);
  const last = stations.length - 1;
  const fixed = new Set<number>();
  for (const place of places) {
    const i = stations.findIndex((s) => s.t === place);
    if (i > 0 && i < last && fixed.size + 1 < count) fixed.add(i);
  }

  const cutsFor = (miss: number): number[] | null => {
    const cuts = [0];
    const reach = Math.sqrt(miss / LENGTH_WEIGHT) + 1e-9;
    for (let i = 0; i < last; ) {
      if (cuts.length > count) return null;
      let j = i + 1;
      while (
        j < last &&
        !fixed.has(j) &&
        stations[j + 1]!.t - stations[i]!.t <= reach &&
        fits(stations, i, j + 1, miss * largest)
      )
        j++;
      cuts.push(j);
      i = j;
    }
    return cuts.length - 1 <= count ? cuts : null;
  };
  let low = LEAST_MISS;
  let high = MOST_MISS;
  let best = cutsFor(low);
  if (!best) {
    best = cutsFor(high)!;
    for (let i = 0; i < 7; i++) {
      const middle = Math.sqrt(low * high);
      const cuts = cutsFor(middle);
      if (cuts) [best, high] = [cuts, middle];
      else low = middle;
    }
  }

  const cuts = best.map((i) => stations[i]!.t);
  while (cuts.length <= count) {
    let longest = 0;
    for (let i = 1; i < cuts.length - 1; i++)
      if (cuts[i + 1]! - cuts[i]! > cuts[longest + 1]! - cuts[longest]! + 1e-9)
        longest = i;
    cuts.splice(longest + 1, 0, (cuts[longest]! + cuts[longest + 1]!) / 2);
  }
  return cuts;
}

function piecesOver(
  spans: ForceSpan[],
  { outer, plane }: SectionStress,
  stresses: MemberStresses,
  count: number,
): StressPiece[] {
  const cuts = cutsOf(spans, outer, stresses, count);
  const last = spans[spans.length - 1]!;
  return cuts.slice(1).map((t1, i) => {
    const t0 = cuts[i]!;
    const after = spans.find((s) => s.t1 > t0) ?? last;
    const before = spans.find((s) => s.t1 >= t1) ?? last;
    return {
      t0,
      t1,
      from: planeOn(plane, after, t0),
      to: planeOn(plane, before, t1),
    };
  });
}

/** A curve's values at the ascending `ts`; at a jump the one `pick` takes. */
function resample(
  curve: DiagramPoint[],
  ts: number[],
  pick: (a: number, b: number) => number,
): number[] {
  let i = 0;
  return ts.map((t) => {
    while (i < curve.length - 1 && curve[i]!.t < t) i++;
    const b = curve[i]!;
    if (b.t !== t && i > 0) {
      const a = curve[i - 1]!;
      return a.value + ((t - a.t) / (b.t - a.t)) * (b.value - a.value);
    }
    let v = b.value;
    for (let k = i + 1; curve[k]?.t === t; k++) v = pick(v, curve[k]!.value);
    return v;
  });
}

/**
 * The highest σmax and the lowest σmin over several result sets, each from
 * forces that act together. Not of an envelope of the forces: its N and its M
 * can belong to different combinations.
 */
function envelopeOf(all: MemberStresses[]): MemberStresses {
  if (all.length === 1) return all[0]!;
  const ts = [...new Set(all.flatMap((s) => s.smax.map((p) => p.t)))].sort(
    (a, b) => a - b,
  );
  const over = (key: StressType, pick: (a: number, b: number) => number) => {
    const curves = all.map((s) => resample(s[key], ts, pick));
    return ts.map((t, i) => ({
      t,
      value: curves.map((c) => c[i]!).reduce((a, b) => pick(a, b)),
    }));
  };
  return {
    smax: over("smax", Math.max),
    smin: over("smin", Math.min),
    max: all.map((s) => s.max).reduce((a, b) => (b.value > a.value ? b : a)),
    min: all.map((s) => s.min).reduce((a, b) => (b.value < a.value ? b : a)),
  };
}

const ENVELOPED = new WeakMap<Results, Results[]>();

/** Say which result sets an envelope is of, so its stresses can be. */
export function markEnvelopeOf(envelope: Results, sets: Results[]): void {
  ENVELOPED.set(envelope, sets);
}

/** The stress fields of a model's result sets, which share its sections' corners. */
export function stressFieldsOn(
  model: StressModel,
): (results: Results) => StressField {
  const metresPerUnit = getLengthScaleFactor(model.lengthUnit ?? "m");
  // N/A is force per length², which the model's stress unit need not be.
  const perUnit =
    getForceScaleFactor(model.forceUnit ?? "N") /
    metresPerUnit ** 2 /
    getPressureScaleFactor(model.pressureUnit ?? "Pa");
  const memberById = new Map(model.members.map((m) => [m.id, m]));
  const sectionById = new Map(model.sections.map((s) => [s.id, s]));
  const lengths = memberLengths(model.nodes, model.members);

  const known = new Map<number, SectionStress | StressGap>();
  const stressOf = (section: Section) => {
    let c = known.get(section.id);
    if (!c) {
      c = sectionStress(section, model.shapePaths, metresPerUnit, perUnit);
      known.set(section.id, c);
    }
    return c;
  };
  const mirrored = new Map<number, SectionStress>();
  const sectionOf = (member: Member | undefined) =>
    member?.section == null || member.member_type === MemberType.Rigid
      ? undefined
      : sectionById.get(member.section);

  /** The section's stresses the way round the member has it. */
  const memberSection = (id: number): SectionStress | null => {
    const member = memberById.get(id);
    const section = sectionOf(member);
    if (!member || !section) return null;
    const c = stressOf(section);
    if (typeof c === "string") return null;
    if (!member.mirror) return c;
    if (!mirrored.has(section.id)) mirrored.set(section.id, mirroredStress(c));
    return mirrored.get(section.id)!;
  };
  const spansOf = (
    set: Results,
    id: number,
  ): ForceSpan[] | null | undefined => {
    const mr = set.member_results?.[String(id)] as
      | MemberForceResult
      | undefined;
    return mr && memberForceSpans(mr, lengths.get(id));
  };

  const compute = (sets: Results[], id: number): MemberStresses | null => {
    const section = memberSection(id);
    if (!section) return null;
    const all: MemberStresses[] = [];
    for (const set of sets) {
      const spans = spansOf(set, id);
      if (spans === undefined) continue;
      if (!spans?.length) return null;
      all.push(stressesOver(spans, section.corners));
    }
    return all.length > 0 ? envelopeOf(all) : null;
  };

  let gaps: StressField["gaps"] | undefined;
  const gapsOf = () => {
    const used = new Set(model.members.map(sectionOf));
    return [...used].flatMap((section) => {
      if (!section) return [];
      const c = stressOf(section);
      return typeof c === "string" ? [{ section, gap: c }] : [];
    });
  };

  return (results) => {
    const sets = ENVELOPED.get(results) ?? [results];
    const cache = new Map<number, MemberStresses | null>();
    const of = (memberId: number | string): MemberStresses | null => {
      const id = Number(memberId);
      if (!cache.has(id)) cache.set(id, compute(sets, id));
      return cache.get(id)!;
    };
    return {
      together: sets.every((set) =>
        Object.values(set.member_results ?? {}).every(forcesActTogether),
      ),
      of,
      single: sets.length === 1,
      pieces(memberId, count) {
        const stresses = sets.length === 1 ? of(memberId) : null;
        const section = stresses && memberSection(Number(memberId));
        const spans = section && spansOf(sets[0]!, Number(memberId));
        return spans?.length
          ? piecesOver(spans, section!, stresses!, count)
          : null;
      },
      get gaps() {
        return (gaps ??= gapsOf());
      },
    };
  };
}

export const buildStressField = (
  results: Results,
  model: StressModel,
): StressField => stressFieldsOn(model)(results);

const FIELDS = new WeakMap<Results, { model: StressModel; f: StressField }>();

const NONE: never[] = [];
// A list the model lacks is a new [] at each read, and would miss the cache.
const kept = <T>(list: T[]): T[] => (list.length > 0 ? list : NONE);

export function stressModelOf(data: FERS): StressModel {
  const units = data.settings?.unit_settings;
  return {
    nodes: kept(getNodes(data)),
    members: kept(getMembers(data)),
    sections: kept(getSections(data)),
    shapePaths: kept(getShapePaths(data)),
    lengthUnit: units?.lengthUnit,
    forceUnit: units?.forceUnit,
    pressureUnit: units?.pressureUnit,
  };
}

/** The field of a result on the model as it stands, made once for all readers. */
export function stressFieldOf(results: Results, data: FERS): StressField {
  const model = stressModelOf(data);
  const known = FIELDS.get(results);
  const same =
    known &&
    (Object.keys(model) as (keyof StressModel)[]).every(
      (k) => known.model[k] === model[k],
    );
  if (same) return known.f;
  const f = buildStressField(results, model);
  FIELDS.set(results, { model, f });
  return f;
}
