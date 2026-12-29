// Solids read from a CAD file (see brep.ts) → the centre lines and outlines the
// IFC converter takes. A welded frame is a set of prismatic bodies; bolts,
// bearings, plates and shafts are listed with the reason, not imported.

import type {
  IfcExtract,
  IfcLinearMember,
  IfcMemberClass,
  IfcProfile,
  IfcSkipped,
  P2,
  PartLink,
  SkipReason,
  V3,
} from "~/lib/ifc/types";

import type { StepMaterial } from "./assembly";
import type { BodyRead } from "./brep";
import { bodiesTouched, joinByContact, type JointBody } from "./joints";
import { APPROX, flatName, roundName, tubeName } from "./outlineName";
import { connectorsOf, partContacts } from "./parts";
import { polyline, reframe, sectionProps, type Piece } from "./section";
import type { RejectReason, StepBody } from "./types";

export type { StepBody };

export interface ReadSolid {
  name: string;
  read: BodyRead;
  material?: StepMaterial;
  /** Points on its edges: what it touches, when it is not a member. */
  points?: () => V3[];
  /** Its vertices and points along its curved edges: its convex hull. */
  corners?: () => V3[];
}

export interface StepExtract {
  extract: IfcExtract;
  bodies: StepBody[];
  /** Member ends joined where their end face touches another member. */
  contactEnds: number;
  /** Of those, the ends that moved along their own axis to the joint, and the largest move [m]. */
  contactMoved: number;
  contactMove: number;
  /**
   * Each part that is not a member (index in `bodies`) and the members it
   * touches (index in `extract.members`).
   */
  touching: { body: number; members: number[] }[];
}

const SLENDER = 3;

/** "Bolt M8<1>", "Bolt M8<2>", … are one name. */
export const partName = (name: string) => name.replace(/\s*<\d+>$/, "");

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const madd = (a: V3, b: V3, s: number): V3 => [
  a[0] + b[0] * s,
  a[1] + b[1] * s,
  a[2] + b[2] * s,
];

function box(points: P2[], e: P2) {
  let a0 = Infinity,
    a1 = -Infinity,
    b0 = Infinity,
    b1 = -Infinity;
  for (const p of points) {
    const a = p[0] * e[0] + p[1] * e[1];
    const b = -p[0] * e[1] + p[1] * e[0];
    a0 = Math.min(a0, a);
    a1 = Math.max(a1, a);
    b0 = Math.min(b0, b);
    b1 = Math.max(b1, b);
  }
  return { along: a1 - a0, across: b1 - b0 };
}

/**
 * The section's own axes: the smallest box around the outer loop, tried along
 * each straight edge. A rolled or folded section lies square in it.
 */
function sectionAxes(outer: Piece[]): { e: P2; along: number; across: number } {
  const points = polyline(outer);
  let best = { e: [1, 0] as P2, ...box(points, [1, 0]) };
  for (const p of outer) {
    if (p.kind !== "line") continue;
    const l = Math.hypot(p.b[0] - p.a[0], p.b[1] - p.a[1]);
    if (l === 0) continue;
    const e: P2 = [(p.b[0] - p.a[0]) / l, (p.b[1] - p.a[1]) / l];
    const bx = box(points, e);
    if (bx.along * bx.across < best.along * best.across * (1 - 1e-9))
      best = { e, ...bx };
  }
  return best;
}

const mm = (v: number) => Math.round(v * 1e4) / 10;

const SKIP: Record<RejectReason, SkipReason> = {
  surface: "no-extrusion",
  curve: "no-extrusion",
  "not-prismatic": "no-extrusion",
  "ends-differ": "tapered",
  "solid-type": "no-geometry",
  unreadable: "no-geometry",
};

interface Signature {
  h: number;
  b: number;
  area: number;
  ixx: number;
  iyy: number;
  ixy: number;
  /** The box centre from the centroid, in the section's axes [m]. */
  offset: P2;
}

/**
 * Two outlines in their own section axes: the same section (false), the same
 * one turned half round (true), or not the same (null).
 */
function sameSection(p: Signature, q: Signature): boolean | null {
  const size = Math.max(p.h, p.b);
  const i = Math.max(p.ixx, p.iyy);
  const near = (x: number, y: number, tol: number) => Math.abs(x - y) <= tol;
  if (
    !near(p.h, q.h, 1e-5 * size) ||
    !near(p.b, q.b, 1e-5 * size) ||
    !near(p.area, q.area, 1e-6 * p.area) ||
    !near(p.ixx, q.ixx, 1e-6 * i) ||
    !near(p.iyy, q.iyy, 1e-6 * i) ||
    !near(p.ixy, q.ixy, 1e-6 * i)
  )
    return null;
  const at = (s: number) =>
    near(p.offset[0], s * q.offset[0], 1e-5 * size) &&
    near(p.offset[1], s * q.offset[1], 1e-5 * size);
  return at(1) ? false : at(-1) ? true : null;
}

export function solidsToExtract(
  solids: ReadSolid[],
  o: {
    scale: number;
    /** The catalogue section with the outline's numbers, if any. */
    match?: (profile: IfcProfile) => string | null;
    /** The catalogue section nearest the outline: a name to read it by. */
    near?: (profile: IfcProfile) => string | null;
    /** Take solid round bars in as members (tie rods), not as shafts and pins. */
    roundBars?: boolean;
  },
): StepExtract {
  const members: IfcLinearMember[] = [];
  const profiles: Record<string, IfcProfile> = {};
  const signatures = new Map<string, Signature>();
  const bodies: StepBody[] = [];
  const skipped = new Map<SkipReason, number>();
  const joints: JointBody[] = [];
  const leftOut: { body: number; solid: number }[] = [];

  solids.forEach(({ name, read }, index) => {
    const skip = (body: StepBody, reason: SkipReason) => {
      leftOut.push({ body: bodies.length, solid: index });
      bodies.push(body);
      skipped.set(reason, (skipped.get(reason) ?? 0) + 1);
    };
    if (!read.ok)
      return skip(
        {
          name,
          verdict: "rejected",
          reason: read.reason,
          detail: read.detail || undefined,
        },
        SKIP[read.reason],
      );
    const { axis: d, u, v, t0, t1, loops, props, ends } = read;
    const length = t1 - t0;
    const axes = sectionAxes(loops[0]!);
    const h0 = Math.max(axes.along, axes.across);
    const b0 = Math.min(axes.along, axes.across);
    if (length < SLENDER * h0)
      return skip(
        { name, verdict: "short", length, h: h0, b: b0 },
        "not-linear",
      );
    const only = loops.length === 1 && loops[0]!.length <= 2 ? loops[0]! : null;
    if (!o.roundBars && only?.every((p) => p.kind === "arc"))
      return skip(
        { name, verdict: "round-bar", length, h: h0, b: h0 },
        "not-frame",
      );

    // Depth: the side of the box the section is stiffer along in bending, not
    // the longer one: an HEA is wider than deep. As stiff both ways (a square
    // tube), the side nearer world up; on a vertical member, nearer world X.
    const e3 = (e: P2): V3 => madd(madd([0, 0, 0], u, e[0]), v, e[1]);
    const eA = e3(axes.e);
    const eB = e3([-axes.e[1], axes.e[0]]);
    const spread = (e: P2) =>
      e[0] * e[0] * props.iyy +
      2 * e[0] * e[1] * props.ixy +
      e[1] * e[1] * props.ixx;
    const sA = spread(axes.e);
    const sB = spread([-axes.e[1], axes.e[0]]);
    const ref: V3 = Math.abs(d[2]) > 0.985 ? [1, 0, 0] : [0, 0, 1];
    let Y: V3;
    if (Math.abs(sA - sB) > 0.01 * Math.max(sA, sB)) Y = sA > sB ? eA : eB;
    else Y = Math.abs(dot(eA, ref)) >= Math.abs(dot(eB, ref)) ? eA : eB;
    if (dot(Y, ref) < -1e-9) Y = [-Y[0], -Y[1], -Y[2]];
    // Profile X × Y runs along the member.
    const X = cross(Y, d);

    // The pieces in profile axes, about the centroid.
    const ex: P2 = [dot(X, u), dot(X, v)];
    const ey: P2 = [dot(Y, u), dot(Y, v)];
    const local = loops.map((l) =>
      l.map((p) => reframe(p, props.centroid, ex, ey)),
    );
    const exact = sectionProps(local);
    // The converter meshes this outline for torsion and warping, and that solve
    // grows with the points: arcs in 3° steps cost 7e-5 of the area and run in
    // 0.4 of the time of 1° ones.
    const outline = local.map((l) => polyline(l, (3 * Math.PI) / 180));
    let bx0 = Infinity,
      bx1 = -Infinity,
      by0 = Infinity,
      by1 = -Infinity;
    for (const [x, y] of outline[0]!) {
      bx0 = Math.min(bx0, x);
      bx1 = Math.max(bx1, x);
      by0 = Math.min(by0, y);
      by1 = Math.max(by1, y);
    }
    const h = by1 - by0;
    const b = bx1 - bx0;

    // A one-sided section and its mirror image share all of these but Ixy and
    // where the box sits about the centroid. The same section turned half
    // round has that box on the other side: it takes the profile already read,
    // with its own depth axis turned round too. Compared within a tolerance:
    // a 250x15 flat's I is 70312.5 mm⁴, which no rounding splits cleanly.
    const sign: Signature = {
      h,
      b,
      area: exact.area,
      ixx: exact.ixx,
      iyy: exact.iyy,
      ixy: exact.ixy,
      offset: [(bx0 + bx1) / 2, (by0 + by1) / 2],
    };
    let profile: IfcProfile | undefined;
    for (const [k, other] of signatures) {
      const turn = sameSection(sign, other);
      if (turn === null) continue;
      profile = profiles[k]!;
      if (turn) Y = [-Y[0], -Y[1], -Y[2]];
      break;
    }
    if (!profile) {
      const key = [
        mm(h),
        mm(b),
        Math.round(exact.area * 1e8),
        Math.round(exact.ixx * 1e12),
        Math.round(exact.iyy * 1e12),
        Math.round(exact.ixy * 1e12),
        mm(sign.offset[0]),
        mm(sign.offset[1]),
        Object.keys(profiles).length,
      ].join("|");
      signatures.set(key, sign);
      profile = { key, name: "", kind: "OUTLINE", h, b, loops: outline };
      profile.name = o.match?.(profile) ?? "";
      if (!profile.name) {
        const tube = tubeName(local) ?? roundName(local) ?? flatName(local);
        const nearby = tube ? null : o.near?.(profile);
        const label = tube ?? (nearby ? `${APPROX} ${nearby}` : null);
        if (label) profile.label = label;
      }
      profiles[key] = profile;
    }

    const centre = madd(
      madd([0, 0, 0], u, props.centroid[0]),
      v,
      props.centroid[1],
    );
    const rise = Math.abs(d[2]);
    const ifcClass: IfcMemberClass =
      rise > 0.985 ? "IfcColumn" : rise < 0.15 ? "IfcBeam" : "IfcMember";
    joints.push({
      axis: d,
      centre,
      t0,
      t1,
      u,
      v,
      outer: polyline(loops[0]!),
      size: h0,
      ends,
    });
    members.push({
      guid: `step-${index}`,
      name,
      ifcClass,
      predefinedType: null,
      storey: null,
      start: madd(centre, d, t0),
      end: madd(centre, d, t1),
      depthDir: Y,
      profileKey: profile.key,
      materialName: solids[index]!.material?.name ?? null,
    });
    bodies.push({
      name,
      verdict: "member",
      length,
      h,
      b,
      area: exact.area,
      ixx: exact.ixx,
      iyy: exact.iyy,
      section: profile.name || undefined,
    });
  });

  const { lines, contacts, anchors } = joinByContact(joints);
  let contactMoved = 0;
  let contactMove = 0;
  members.forEach((m, i) => {
    for (const k of [0, 1] as const) {
      const j = joints[i]!;
      const drawn = madd(j.centre, j.axis, k === 0 ? j.t0 : j.t1);
      const now = lines[i]![k];
      const move = Math.hypot(...now.map((x, c) => x - drawn[c]!));
      if (move > 1e-3) {
        contactMoved++;
        contactMove = Math.max(contactMove, move);
      }
    }
    [m.start, m.end] = lines[i]!;
    const [a, b] = anchors[i]!.map((x) =>
      x ? { guid: members[x.other]!.guid, at: x.at } : null,
    );
    if (a || b) m.joints = [a ?? null, b ?? null];
  });
  const leftPoints = leftOut.map(
    ({ solid }) => solids[solid]!.points?.() ?? [],
  );
  const touched = bodiesTouched(leftPoints, joints);

  // A run of touching parts is one connector; it joins the members it touches.
  const links: PartLink[] = [];
  const leftCorners = leftOut.map(
    ({ solid }, k) => solids[solid]!.corners?.() ?? leftPoints[k]!,
  );
  for (const run of connectorsOf(
    leftOut.length,
    partContacts(leftPoints, leftCorners),
  )) {
    const on = new Map<number, V3[]>();
    for (const k of run)
      for (const t of touched[k]!) {
        const list = on.get(t.body);
        if (list) list.push(...t.points);
        else on.set(t.body, [...t.points]);
      }
    if (on.size < 2) continue;
    const names = new Map<string, number>();
    for (const k of run) {
      const name = partName(bodies[leftOut[k]!.body]!.name);
      names.set(name, (names.get(name) ?? 0) + 1);
    }
    links.push({
      parts: [...names]
        .map(([name, count]) => ({ name, count }))
        .sort((p, q) => q.count - p.count || p.name.localeCompare(q.name)),
      ends: [...on].map(([j, points]) => {
        // Where on its axis: level with the middle of what touches it.
        const { start, end } = members[j]!;
        const d: V3 = [end[0] - start[0], end[1] - start[1], end[2] - start[2]];
        const l = Math.hypot(...d);
        const mid = points
          .reduce((a, p) => madd(a, p, 1), [0, 0, 0] as V3)
          .map((x) => x / points.length) as V3;
        const t =
          l > 0
            ? Math.max(
                0,
                Math.min(
                  1,
                  dot(
                    [mid[0] - start[0], mid[1] - start[1], mid[2] - start[2]],
                    d,
                  ) /
                    (l * l),
                ),
              )
            : 0;
        return {
          guid: members[j]!.guid,
          at: madd(start, d, t),
          weight: points.length,
        };
      }),
    });
  }

  const densities: Record<string, number[]> = {};
  for (const { material: m } of solids)
    if (m?.density) (densities[m.name] ??= []).push(m.density);

  const skippedList: IfcSkipped[] = [...skipped].map(([reason, count]) => ({
    ifcClass: "Solid",
    reason,
    count,
  }));
  return {
    extract: {
      schema: "STEP",
      lengthScale: o.scale,
      members,
      profiles,
      skipped: skippedList,
      hasStructuralAnalysisModel: false,
      links,
      densities,
    },
    bodies,
    contactEnds: contacts.length,
    contactMoved,
    contactMove,
    touching: leftOut
      .map(({ body }, k) => ({ body, members: touched[k]!.map((t) => t.body) }))
      .filter((t) => t.members.length > 0),
  };
}
