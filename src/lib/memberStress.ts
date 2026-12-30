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

function sectionCorners(
  section: Section,
  shapePaths: ShapePath[],
  metresPerUnit: number,
): Corner[] | StressGap {
  let commands = null;
  let unit = 1; // model lengths per length of the outline
  if (section.shape_path != null) {
    commands =
      shapePaths.find((p) => p.id === section.shape_path)?.shape_commands ??
      null;
  } else {
    commands = impliedOutline(section, metresPerUnit)?.commands ?? null;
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
  // Stress is linear over the section: its extremes are at corners of the hull.
  const det = iy * iz - iyz * iyz;
  return convexHull(points).map((p) => {
    const y = (p.y - shape.centroid_y) * unit;
    const z = (p.z - shape.centroid_z) * unit;
    return {
      n: 1 / section.area,
      mz: (iy * y - iyz * z) / det,
      my: (iyz * y - iz * z) / det,
    };
  });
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

  const corners = new Map<number, Corner[] | StressGap>();
  const cornersOf = (section: Section) => {
    let c = corners.get(section.id);
    if (!c) {
      c = sectionCorners(section, model.shapePaths, metresPerUnit);
      if (typeof c !== "string")
        c = c.map((k) => ({
          n: k.n * perUnit,
          my: k.my * perUnit,
          mz: k.mz * perUnit,
        }));
      corners.set(section.id, c);
    }
    return c;
  };
  // A mirrored member has its section's y the other way round.
  const mirrored = new Map<number, Corner[]>();
  const sectionOf = (member: Member | undefined) =>
    member?.section == null || member.member_type === MemberType.Rigid
      ? undefined
      : sectionById.get(member.section);

  const compute = (sets: Results[], id: number): MemberStresses | null => {
    const member = memberById.get(id);
    const section = sectionOf(member);
    if (!member || !section) return null;
    let c = cornersOf(section);
    if (typeof c === "string") return null;
    if (member.mirror) {
      if (!mirrored.has(section.id))
        mirrored.set(
          section.id,
          c.map((k) => ({ ...k, mz: -k.mz })),
        );
      c = mirrored.get(section.id)!;
    }
    const all: MemberStresses[] = [];
    for (const set of sets) {
      const mr = set.member_results?.[String(id)] as
        | MemberForceResult
        | undefined;
      if (!mr) continue;
      const spans = memberForceSpans(mr, lengths.get(id));
      if (!spans?.length) return null;
      all.push(stressesOver(spans, c));
    }
    return all.length > 0 ? envelopeOf(all) : null;
  };

  let gaps: StressField["gaps"] | undefined;
  const gapsOf = () => {
    const used = new Set(model.members.map(sectionOf));
    return [...used].flatMap((section) => {
      if (!section) return [];
      const c = cornersOf(section);
      return typeof c === "string" ? [{ section, gap: c }] : [];
    });
  };

  return (results) => {
    const sets = ENVELOPED.get(results) ?? [results];
    const cache = new Map<number, MemberStresses | null>();
    return {
      together: sets.every((set) =>
        Object.values(set.member_results ?? {}).every(forcesActTogether),
      ),
      of(memberId) {
        const id = Number(memberId);
        if (!cache.has(id)) cache.set(id, compute(sets, id));
        return cache.get(id)!;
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
