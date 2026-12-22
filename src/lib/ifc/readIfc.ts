// IFC file → the bars in it, as plain data in metres.
//
// This reads the PHYSICAL model a BIM program writes: IfcBeam, IfcColumn and
// IfcMember, each a profile swept along a straight line. The line is taken from
// the swept solid, not from the 'Axis' representation, because that one is the
// modelling reference line and often runs along the top of steel.
//
// The parser is passed in, so this file only names web-ifc's types: the browser
// worker and the Node loader each bring their own build of it.

import type * as WebIfc from "web-ifc";

import {
  add,
  axis2Placement,
  compose,
  dirToParent,
  dot,
  IDENTITY,
  length,
  scale,
  sub,
  unit,
  type Frame,
} from "./placement";
import {
  arcPoints,
  arcThrough,
  areaAndCentroid,
  circle,
  cleanLoop,
  cShape,
  extent,
  iShape,
  lShape,
  rectangle,
  tShape,
  uShape,
  zShape,
} from "./profileGeometry";
import type {
  IfcExtract,
  IfcLinearMember,
  IfcMemberClass,
  IfcProfile,
  IfcSkipped,
  P2,
  ProfileKind,
  SkipReason,
  V3,
} from "./types";

export interface IfcSource {
  ifc: typeof WebIfc;
  api: WebIfc.IfcAPI;
}

// web-ifc returns each record as an untyped bag of attributes.
/* eslint-disable @typescript-eslint/no-explicit-any */
type Line = Record<string, any>;

const refId = (v: any): number | null =>
  v && typeof v === "object" && v.type === 5 ? (v.value as number) : null;
const num = (v: any): number =>
  typeof v === "number"
    ? v
    : v == null
      ? NaN
      : Number(v.value ?? v._representationValue);
const text = (v: any): string =>
  v == null ? "" : String(typeof v === "object" ? (v.value ?? "") : v);

const SI_PREFIX: Record<string, number> = {
  "": 1,
  KILO: 1e3,
  DECI: 1e-1,
  CENTI: 1e-2,
  MILLI: 1e-3,
  MICRO: 1e-6,
};

/** Kinds whose outline is its own mirror image, so a mirrored copy is the same profile. */
const SYMMETRIC: ReadonlySet<ProfileKind> = new Set([
  "I",
  "RHS",
  "CHS",
  "RECT",
  "CIRCLE",
]);

// IfcMember types an architect's model is full of: stairs and curtain walls.
const NOT_FRAME = new Set(["STRINGER", "MULLION"]);

// A second solid this parallel to the bar, alongside it over this share of its
// length, is half of a built-up profile (a double angle, a battened column), not a
// welded-on plate or stiffener.
const BUILT_UP_LENGTH = 0.5;
const BUILT_UP_PARALLEL = 0.99;

const NOT_LINEAR = [
  "IFCSLAB",
  "IFCWALL",
  "IFCFOOTING",
  "IFCPILE",
  "IFCPLATE",
  "IFCROOF",
  "IFCSTAIR",
  "IFCRAMP",
  "IFCRAILING",
  "IFCCOVERING",
  "IFCCURTAINWALL",
  "IFCMECHANICALFASTENER",
  "IFCFASTENER",
  "IFCDISCRETEACCESSORY",
  "IFCREINFORCINGBAR",
  "IFCREINFORCINGMESH",
  "IFCBUILDINGELEMENTPROXY",
] as const;

interface ProfileRead {
  key: string;
  /** The centroid, in the swept area's own axes [m]. */
  centre: P2;
  /** The profile's depth axis, in the swept area's own axes. */
  yAxis: P2;
}

export function readIfc(src: IfcSource, bytes: Uint8Array): IfcExtract {
  const model = src.api.OpenModel(bytes);
  if (model < 0) throw new Error("not-ifc");
  try {
    return extract(src, model);
  } finally {
    src.api.CloseModel(model);
  }
}

function extract({ ifc, api }: IfcSource, model: number): IfcExtract {
  const K = ifc as unknown as Record<string, number>;
  const cache = new Map<number, Line | null>();
  const line = (id: number | null): Line | null => {
    if (id == null) return null;
    let l = cache.get(id);
    if (l === undefined) {
      try {
        l = (api.GetLine(model, id) as Line) ?? null;
      } catch {
        l = null;
      }
      cache.set(id, l);
    }
    return l;
  };
  const idsOf = (type: number | undefined): number[] => {
    if (type == null) return [];
    const v = api.GetLineIDsWithType(model, type, true);
    const out: number[] = [];
    for (let i = 0; i < v.size(); i++) out.push(v.get(i));
    return out;
  };
  const is = (l: Line | null, name: string): boolean =>
    l != null && K[name] != null && l.type === K[name];

  // ── units ──
  let lengthScale = 1;
  let angleScale = 1;
  for (const pid of idsOf(K.IFCPROJECT)) {
    const units = line(refId(line(pid)?.UnitsInContext));
    for (const u of units?.Units ?? []) {
      const def = line(refId(u));
      if (!def) continue;
      const kind = text(def.UnitType);
      if (kind !== "LENGTHUNIT" && kind !== "PLANEANGLEUNIT") continue;
      let factor = 1;
      if (is(def, "IFCSIUNIT")) {
        factor = SI_PREFIX[text(def.Prefix)] ?? 1;
      } else {
        const measure = line(refId(def.ConversionFactor));
        const base = line(refId(measure?.UnitComponent));
        const value = num(measure?.ValueComponent);
        if (!(value > 0)) continue;
        factor = value * (base ? (SI_PREFIX[text(base.Prefix)] ?? 1) : 1);
      }
      if (kind === "LENGTHUNIT") lengthScale = factor;
      else angleScale = factor;
    }
  }
  const s = lengthScale;

  // ── geometry primitives, in file units ──
  const point = (id: number | null): V3 => {
    const c = (line(id)?.Coordinates ?? []).map(num);
    return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
  };
  const direction = (id: number | null): V3 | null => {
    const l = line(id);
    if (!l) return null;
    const d = (l.DirectionRatios ?? []).map(num);
    return [d[0] ?? 0, d[1] ?? 0, d[2] ?? 0];
  };
  const axisPlacement = (id: number | null): Frame | null => {
    const l = line(id);
    if (!l) return null;
    return axis2Placement(
      point(refId(l.Location)),
      direction(refId(l.Axis)),
      direction(refId(l.RefDirection)),
    );
  };

  const frames = new Map<number, Frame | null>();
  const placementFrame = (id: number | null): Frame | null => {
    if (id == null) return IDENTITY;
    const known = frames.get(id);
    if (known !== undefined) return known;
    const l = line(id);
    let f: Frame | null = null;
    if (is(l, "IFCLOCALPLACEMENT")) {
      const parent = placementFrame(refId(l!.PlacementRelTo));
      const own = axisPlacement(refId(l!.RelativePlacement));
      f = parent && own ? compose(parent, own) : null;
    }
    frames.set(id, f);
    return f;
  };

  /** IfcCartesianTransformationOperator3D as a rigid frame; null when it scales or mirrors. */
  const operatorFrame = (id: number | null): Frame | null => {
    const l = line(id);
    if (!l) return null;
    const k = l.Scale == null ? 1 : num(l.Scale);
    if (Math.abs(k - 1) > 1e-9) return null;
    const f = axis2Placement(
      point(refId(l.LocalOrigin)),
      direction(refId(l.Axis3)),
      direction(refId(l.Axis1)),
    );
    const axis2 = direction(refId(l.Axis2));
    return axis2 && dot(axis2, f.y) < 0 ? null : f;
  };

  // ── relations ──
  const eachRelated = (
    rel: Line | null,
    key: string,
    fn: (id: number) => void,
  ) => {
    for (const r of rel?.[key] ?? []) {
      const id = refId(r);
      if (id != null) fn(id);
    }
  };

  const parentOf = new Map<number, number>();
  for (const id of idsOf(K.IFCRELAGGREGATES)) {
    const rel = line(id);
    const parent = refId(rel?.RelatingObject);
    if (parent != null)
      eachRelated(rel, "RelatedObjects", (c) => parentOf.set(c, parent));
  }
  const assemblies = new Set(parentOf.values());

  const storeyOf = new Map<number, string>();
  for (const id of idsOf(K.IFCRELCONTAINEDINSPATIALSTRUCTURE)) {
    const rel = line(id);
    const where = line(refId(rel?.RelatingStructure));
    if (!is(where, "IFCBUILDINGSTOREY")) continue;
    const name = text(where!.Name);
    eachRelated(rel, "RelatedElements", (e) => storeyOf.set(e, name));
  }

  const typeOf = new Map<number, number>();
  for (const id of idsOf(K.IFCRELDEFINESBYTYPE)) {
    const rel = line(id);
    const type = refId(rel?.RelatingType);
    if (type != null)
      eachRelated(rel, "RelatedObjects", (o) => typeOf.set(o, type));
  }

  const materialName = (id: number | null, depth = 0): string | null => {
    const l = line(id);
    if (!l || depth > 4) return null;
    if (is(l, "IFCMATERIAL")) return text(l.Name) || null;
    const first = (list: any) =>
      materialName(refId((list ?? [])[0]), depth + 1);
    if (is(l, "IFCMATERIALLIST")) return first(l.Materials);
    if (is(l, "IFCMATERIALPROFILESETUSAGE"))
      return materialName(refId(l.ForProfileSet), depth + 1);
    if (is(l, "IFCMATERIALPROFILESET")) return first(l.MaterialProfiles);
    if (is(l, "IFCMATERIALCONSTITUENTSET"))
      return first(l.MaterialConstituents);
    if (is(l, "IFCMATERIALLAYERSETUSAGE"))
      return materialName(refId(l.ForLayerSet), depth + 1);
    if (is(l, "IFCMATERIALLAYERSET")) return first(l.MaterialLayers);
    // A profile, a constituent or a layer: each names one material.
    return materialName(refId(l.Material), depth + 1);
  };
  const materialOf = new Map<number, string>();
  for (const id of idsOf(K.IFCRELASSOCIATESMATERIAL)) {
    const rel = line(id);
    const name = materialName(refId(rel?.RelatingMaterial));
    if (name)
      eachRelated(rel, "RelatedObjects", (o) => materialOf.set(o, name));
  }

  /** Looks on the element, then on its type, then up through the assemblies it is part of. */
  const inherited = <T>(id: number, map: Map<number, T>): T | null => {
    let cur: number | undefined = id;
    for (let i = 0; cur != null && i < 8; i++) {
      const own = map.get(cur);
      if (own != null) return own;
      const type = typeOf.get(cur);
      const fromType = type != null ? map.get(type) : undefined;
      if (fromType != null) return fromType;
      cur = parentOf.get(cur);
    }
    return null;
  };

  // ── curves of a free outline, in file units ──
  const point2 = (id: number | null): P2 => {
    const p = point(id);
    return [p[0], p[1]];
  };

  const curvePoints = (id: number | null, depth = 0): P2[] | null => {
    const l = line(id);
    if (!l || depth > 4) return null;
    if (is(l, "IFCPOLYLINE"))
      return (l.Points ?? []).map((p: any) => point2(refId(p)));
    if (is(l, "IFCINDEXEDPOLYCURVE")) {
      const list: P2[] = (line(refId(l.Points))?.CoordList ?? []).map(
        (c: any[]) => [num(c[0]), num(c[1])] as P2,
      );
      if (!l.Segments) return list;
      // GetLine drops which kind a segment is; an IfcArcIndex and a three-point
      // IfcLineIndex look the same there. The raw record keeps the type.
      let kinds: any[] = [];
      try {
        const raw = api.GetRawLineData(model, id!) as any;
        if (Array.isArray(raw?.arguments?.[1])) kinds = raw.arguments[1];
      } catch {
        // Read as straight segments.
      }
      const out: P2[] = [];
      for (const [at, seg] of (l.Segments as any[]).entries()) {
        const raw: any[] = Array.isArray(seg) ? seg : (seg?.value ?? []);
        const idx = raw.map((i) => num(i) - 1);
        const pts = idx.map((i) => list[i]).filter(Boolean) as P2[];
        const isArc =
          K.IFCARCINDEX != null && kinds[at]?.typecode === K.IFCARCINDEX;
        const piece =
          isArc && pts.length === 3
            ? arcThrough(pts[0]!, pts[1]!, pts[2]!)
            : pts;
        out.push(...(out.length ? piece.slice(1) : piece));
      }
      return out;
    }
    if (is(l, "IFCCOMPOSITECURVE")) {
      const out: P2[] = [];
      for (const ref of l.Segments ?? []) {
        const seg = line(refId(ref));
        const pts = curvePoints(refId(seg?.ParentCurve), depth + 1);
        if (!pts) return null;
        const sense = text(seg?.SameSense);
        const piece =
          sense === "F" || sense === "false" ? [...pts].reverse() : pts;
        out.push(...(out.length ? piece.slice(1) : piece));
      }
      return out;
    }
    if (is(l, "IFCCIRCLE")) {
      const c = point2(refId(line(refId(l.Position))?.Location));
      return circle(num(l.Radius), c[0], c[1]);
    }
    if (is(l, "IFCTRIMMEDCURVE")) {
      const basis = line(refId(l.BasisCurve));
      const trim = (list: any[]): { param: number | null; pt: P2 | null } => {
        let param: number | null = null;
        let pt: P2 | null = null;
        for (const t of list ?? []) {
          const id2 = refId(t);
          if (id2 != null) pt = point2(id2);
          else if (Number.isFinite(num(t))) param = num(t);
        }
        return { param, pt };
      };
      const t1 = trim(l.Trim1);
      const t2 = trim(l.Trim2);
      const agree = !/^(F|false)$/.test(text(l.SenseAgreement));
      if (is(basis, "IFCCIRCLE")) {
        const pos = line(refId(basis!.Position));
        const c = point2(refId(pos?.Location));
        const ref = direction(refId(pos?.RefDirection)) ?? [1, 0, 0];
        const base = Math.atan2(ref[1], ref[0]);
        const angle = (t: { param: number | null; pt: P2 | null }) =>
          t.pt
            ? Math.atan2(t.pt[1] - c[1], t.pt[0] - c[0])
            : base + (t.param ?? 0) * angleScale;
        const a0 = angle(t1);
        let sweep = angle(t2) - a0;
        const full = 2 * Math.PI;
        sweep = ((sweep % full) + full) % full;
        if (!agree) sweep -= full;
        return arcPoints(c[0], c[1], num(basis!.Radius), a0, sweep);
      }
      if (is(basis, "IFCLINE") && t1.pt && t2.pt) return [t1.pt, t2.pt];
      return null;
    }
    return null;
  };

  // ── profiles ──
  const profiles: Record<string, IfcProfile> = {};
  const profileCache = new Map<number, ProfileRead | null>();

  const store = (
    kind: ProfileKind,
    name: string,
    rawLoops: P2[][],
  ): { key: string; centroid: P2 } | null => {
    const loops = rawLoops
      .map((loop) =>
        cleanLoop(
          loop.map((p) => [p[0] * s, p[1] * s] as P2),
          1e-7,
        ),
      )
      .filter((loop) => loop.length >= 3);
    const { area, centroid } = areaAndCentroid(loops);
    if (!(area > 0)) return null;
    const { b, h } = extent(loops);
    // Two profile records with one name and one outline are one profile.
    const shape = loops
      .map((loop) => loop.length)
      .concat([
        Math.round(area * 1e8),
        Math.round(b * 1e5),
        Math.round(h * 1e5),
      ])
      .join(".");
    const key = `${kind}|${name}|${shape}`;
    profiles[key] ??= {
      key,
      name,
      kind,
      h,
      b,
      loops: loops.map((loop) =>
        loop.map((p) => [p[0] - centroid[0], p[1] - centroid[1]] as P2),
      ),
    };
    return { key, centroid };
  };

  const readProfile = (id: number | null, depth = 0): ProfileRead | null => {
    if (id == null || depth > 3) return null;
    const known = profileCache.get(id);
    if (known !== undefined) return known;
    const l = line(id);
    let out: ProfileRead | null = null;
    if (l) {
      const name = text(l.ProfileName).trim();
      const d = (v: any) => num(v);
      const opt = (v: any) => (Number.isFinite(num(v)) ? num(v) : 0);
      let kind: ProfileKind | null = null;
      let loops: P2[][] | null = null;

      if (is(l, "IFCISHAPEPROFILEDEF")) {
        kind = "I";
        loops = [
          iShape(
            d(l.OverallWidth),
            d(l.OverallDepth),
            d(l.WebThickness),
            d(l.FlangeThickness),
            opt(l.FilletRadius),
          ),
        ];
      } else if (is(l, "IFCUSHAPEPROFILEDEF")) {
        kind = "U";
        loops = [
          uShape(
            d(l.FlangeWidth),
            d(l.Depth),
            d(l.WebThickness),
            d(l.FlangeThickness),
            opt(l.FilletRadius),
            opt(l.EdgeRadius),
          ),
        ];
      } else if (is(l, "IFCLSHAPEPROFILEDEF")) {
        kind = "L";
        const h = d(l.Depth);
        loops = [
          lShape(
            Number.isFinite(num(l.Width)) ? num(l.Width) : h,
            h,
            d(l.Thickness),
            opt(l.FilletRadius),
            opt(l.EdgeRadius),
          ),
        ];
      } else if (is(l, "IFCTSHAPEPROFILEDEF")) {
        kind = "T";
        loops = [
          tShape(
            d(l.FlangeWidth),
            d(l.Depth),
            d(l.WebThickness),
            d(l.FlangeThickness),
            opt(l.FilletRadius),
          ),
        ];
      } else if (is(l, "IFCZSHAPEPROFILEDEF")) {
        kind = "Z";
        loops = [
          zShape(
            d(l.FlangeWidth),
            d(l.Depth),
            d(l.WebThickness),
            d(l.FlangeThickness),
          ),
        ];
      } else if (is(l, "IFCCSHAPEPROFILEDEF")) {
        kind = "C";
        loops = [
          cShape(d(l.Width), d(l.Depth), d(l.WallThickness), d(l.Girth)),
        ];
      } else if (is(l, "IFCRECTANGLEHOLLOWPROFILEDEF")) {
        kind = "RHS";
        const t = d(l.WallThickness);
        loops = [
          rectangle(d(l.XDim), d(l.YDim), opt(l.OuterFilletRadius)),
          rectangle(
            d(l.XDim) - 2 * t,
            d(l.YDim) - 2 * t,
            opt(l.InnerFilletRadius),
          ),
        ];
      } else if (is(l, "IFCROUNDEDRECTANGLEPROFILEDEF")) {
        kind = "RECT";
        loops = [rectangle(d(l.XDim), d(l.YDim), opt(l.RoundingRadius))];
      } else if (is(l, "IFCRECTANGLEPROFILEDEF")) {
        kind = "RECT";
        loops = [rectangle(d(l.XDim), d(l.YDim))];
      } else if (is(l, "IFCCIRCLEHOLLOWPROFILEDEF")) {
        kind = "CHS";
        loops = [circle(d(l.Radius)), circle(d(l.Radius) - d(l.WallThickness))];
      } else if (is(l, "IFCCIRCLEPROFILEDEF")) {
        kind = "CIRCLE";
        loops = [circle(d(l.Radius))];
      } else if (
        is(l, "IFCARBITRARYPROFILEDEFWITHVOIDS") ||
        is(l, "IFCARBITRARYCLOSEDPROFILEDEF")
      ) {
        kind = "OUTLINE";
        const outer = curvePoints(refId(l.OuterCurve));
        const holes = (l.InnerCurves ?? []).map((c: any) =>
          curvePoints(refId(c)),
        );
        loops = outer && holes.every(Boolean) ? [outer, ...holes] : null;
      } else if (
        is(l, "IFCDERIVEDPROFILEDEF") ||
        is(l, "IFCMIRROREDPROFILEDEF")
      ) {
        out = readDerived(l, depth);
      }

      if (kind && loops && loops.flat(2).every(Number.isFinite)) {
        const stored = store(kind, name, loops);
        if (stored) {
          // IfcParameterizedProfileDef.Position: where the file puts the roll.
          const pos = kind === "OUTLINE" ? null : line(refId(l.Position));
          const o = pos ? point2(refId(pos.Location)) : ([0, 0] as P2);
          const ref = (pos && direction(refId(pos.RefDirection))) ?? [1, 0, 0];
          const n = Math.hypot(ref[0], ref[1]) || 1;
          const x: P2 = [ref[0] / n, ref[1] / n];
          const y: P2 = [-x[1], x[0]];
          const c = stored.centroid;
          out = {
            key: stored.key,
            centre: [
              o[0] * s + x[0] * c[0] + y[0] * c[1],
              o[1] * s + x[1] * c[0] + y[1] * c[1],
            ],
            yAxis: y,
          };
        }
      }
    }
    profileCache.set(id, out);
    return out;
  };

  /** A parent profile moved by a 2D operator. A mirrored asymmetric one is not read. */
  function readDerived(l: Line, depth: number): ProfileRead | null {
    const parent = readProfile(refId(l.ParentProfile), depth + 1);
    const op = line(refId(l.Operator));
    if (!parent || !op) return null;
    const k = op.Scale == null ? 1 : num(op.Scale);
    if (Math.abs(k - 1) > 1e-9) return null;
    const a1 = direction(refId(op.Axis1)) ?? [1, 0, 0];
    const n = Math.hypot(a1[0], a1[1]) || 1;
    const x: P2 = [a1[0] / n, a1[1] / n];
    let y: P2 = [-x[1], x[0]];
    const a2 = direction(refId(op.Axis2));
    const mirrored =
      is(l, "IFCMIRROREDPROFILEDEF") ||
      (a2 != null && a2[0] * y[0] + a2[1] * y[1] < 0);
    if (mirrored) {
      if (!SYMMETRIC.has(profiles[parent.key]!.kind)) return null;
      y = [-y[0], -y[1]];
    }
    const o = point2(refId(op.LocalOrigin));
    return {
      key: parent.key,
      centre: [
        o[0] * s + x[0] * parent.centre[0] + y[0] * parent.centre[1],
        o[1] * s + x[1] * parent.centre[0] + y[1] * parent.centre[1],
      ],
      yAxis: [
        x[0] * parent.yAxis[0] + y[0] * parent.yAxis[1],
        x[1] * parent.yAxis[0] + y[1] * parent.yAxis[1],
      ],
    };
  }

  // ── bars ──
  const skipped = new Map<string, IfcSkipped>();
  const skip = (ifcClass: string, reason: SkipReason, count = 1) => {
    if (count <= 0) return;
    const key = `${ifcClass}|${reason}`;
    const row = skipped.get(key);
    if (row) row.count += count;
    else skipped.set(key, { ifcClass, reason, count });
  };

  interface Solid {
    line: Line;
    frame: Frame;
  }
  const collectSolids = (
    items: any[],
    frame: Frame,
    out: Solid[],
    why: { reason: SkipReason | null },
    depth = 0,
  ) => {
    for (const ref of items ?? []) {
      const item = line(refId(ref));
      if (!item || depth > 8) continue;
      if (is(item, "IFCEXTRUDEDAREASOLIDTAPERED")) {
        why.reason = "tapered";
      } else if (is(item, "IFCEXTRUDEDAREASOLID")) {
        out.push({ line: item, frame });
      } else if (
        is(item, "IFCBOOLEANCLIPPINGRESULT") ||
        is(item, "IFCBOOLEANRESULT")
      ) {
        // A cut or a cope: the bar is the first operand.
        collectSolids([item.FirstOperand], frame, out, why, depth + 1);
      } else if (is(item, "IFCMAPPEDITEM")) {
        const source = line(refId(item.MappingSource));
        const origin = axisPlacement(refId(source?.MappingOrigin));
        const target = operatorFrame(refId(item.MappingTarget));
        const mapped = line(refId(source?.MappedRepresentation));
        if (origin && target && mapped)
          collectSolids(
            mapped.Items,
            compose(frame, compose(target, origin)),
            out,
            why,
            depth + 1,
          );
        else why.reason ??= "unsupported-placement";
      } else {
        why.reason ??= "no-extrusion";
      }
    }
  };

  // A sweep in the frame an element's solids share, before the element is placed.
  const sweepOf = (solid: Solid) => {
    const own = solid.line.Position
      ? axisPlacement(refId(solid.line.Position))
      : IDENTITY;
    const g = compose(solid.frame, own ?? IDENTITY);
    const along = direction(refId(solid.line.ExtrudedDirection)) ?? [0, 0, 1];
    return {
      area: refId(solid.line.SweptArea),
      o: g.o,
      x: g.x,
      d: unit(dirToParent(g, along)),
      depth: num(solid.line.Depth),
    };
  };
  type Sweep = ReturnType<typeof sweepOf>;

  // Another long bar beside this one, as the second angle of a double angle.
  // A copy of the same sweep (a second Body rep) or a piece end to end is not.
  const besideIt = (bar: Sweep, other: Sweep): boolean => {
    if (Math.abs(dot(bar.d, other.d)) < BUILT_UP_PARALLEL) return false;
    const tol = 1e-6 * bar.depth;
    const copy =
      other.area === bar.area &&
      length(sub(other.o, bar.o)) < tol &&
      dot(other.d, bar.d) > 0 &&
      dot(other.x, bar.x) > BUILT_UP_PARALLEL &&
      Math.abs(other.depth - bar.depth) < tol;
    if (copy) return false;
    const span = (w: Sweep) => {
      const a = dot(w.o, bar.d);
      const b = a + dot(w.d, bar.d) * w.depth;
      return [Math.min(a, b), Math.max(a, b)] as const;
    };
    const [a0, a1] = span(bar);
    const [b0, b1] = span(other);
    return Math.min(a1, b1) - Math.max(a0, b0) >= BUILT_UP_LENGTH * bar.depth;
  };

  const members: IfcLinearMember[] = [];
  const readMember = (id: number, ifcClass: IfcMemberClass) => {
    const el = line(id);
    if (!el) return;
    const type = line(typeOf.get(id) ?? null);
    const predefinedType =
      [text(el.PredefinedType), text(type?.PredefinedType)].find(
        (t) => t && t !== "NOTDEFINED" && t !== "USERDEFINED",
      ) ?? null;
    if (predefinedType && NOT_FRAME.has(predefinedType))
      return skip(ifcClass, "not-frame");
    const shape = line(refId(el.Representation));
    const reps: Line[] = (shape?.Representations ?? [])
      .map((r: any) => line(refId(r)))
      .filter(Boolean);
    const named = reps.filter(
      (r) => text(r.RepresentationIdentifier) === "Body",
    );
    const body = named.length
      ? named
      : reps.filter(
          (r) =>
            !/^(Axis|Box|FootPrint|Profile|Annotation|CoG|Reference|Clearance|Lighting)$/.test(
              text(r.RepresentationIdentifier),
            ),
        );
    if (body.length === 0) {
      // An assembly has no shape of its own: its parts are read instead.
      if (!assemblies.has(id)) skip(ifcClass, "no-geometry");
      return;
    }
    const solids: Solid[] = [];
    const why: { reason: SkipReason | null } = { reason: null };
    for (const rep of body) collectSolids(rep.Items, IDENTITY, solids, why);
    if (solids.length === 0) return skip(ifcClass, why.reason ?? "no-geometry");
    // More than one solid is a bar with welded-on parts: the longest is the bar.
    const solid = solids.reduce((a, b) =>
      num(b.line.Depth) > num(a.line.Depth) ? b : a,
    );
    const bar = sweepOf(solid);
    const builtUp = solids.some(
      (other) => other !== solid && besideIt(bar, sweepOf(other)),
    );

    const placed = placementFrame(refId(el.ObjectPlacement));
    if (!placed) return skip(ifcClass, "unsupported-placement");
    const own = solid.line.Position
      ? axisPlacement(refId(solid.line.Position))
      : IDENTITY;
    if (!own) return skip(ifcClass, "unsupported-placement");
    const f = compose(placed, compose(solid.frame, own));

    const along = direction(refId(solid.line.ExtrudedDirection)) ?? [0, 0, 1];
    const cosine = unit(along)[2];
    // A sheared sweep is not a prismatic bar along its own profile normal.
    if (Math.abs(cosine) < 0.999) return skip(ifcClass, "skewed-extrusion");
    const depth = num(solid.line.Depth) * s;
    if (!(depth > 1e-6)) return skip(ifcClass, "no-geometry");

    const profile = readProfile(refId(solid.line.SweptArea));
    if (!profile) return skip(ifcClass, "unsupported-profile");

    const centre = add(
      scale(f.o, s),
      dirToParent(f, [profile.centre[0], profile.centre[1], 0]),
    );
    const far = add(centre, scale(f.z, Math.sign(cosine) * depth));
    members.push({
      guid: text(el.GlobalId),
      name: text(el.Name),
      ifcClass,
      predefinedType,
      storey: inherited(id, storeyOf),
      start: cosine > 0 ? centre : far,
      end: cosine > 0 ? far : centre,
      depthDir: unit(dirToParent(f, [profile.yAxis[0], profile.yAxis[1], 0])),
      profileKey: profile.key,
      materialName: inherited(id, materialOf),
      ...(builtUp ? { builtUp: true } : {}),
    });
  };

  for (const id of idsOf(K.IFCCOLUMN)) readMember(id, "IfcColumn");
  for (const id of idsOf(K.IFCBEAM)) readMember(id, "IfcBeam");
  for (const id of idsOf(K.IFCMEMBER)) readMember(id, "IfcMember");

  for (const name of NOT_LINEAR) {
    const label = String(api.GetNameFromTypeCode(K[name] ?? 0) || name);
    skip(label, "not-linear", idsOf(K[name]).length);
  }

  // Profiles no surviving member uses would only clutter the import window.
  const used = new Set(members.map((m) => m.profileKey));
  for (const key of Object.keys(profiles))
    if (!used.has(key)) delete profiles[key];

  return {
    schema: String(api.GetModelSchema(model) ?? ""),
    lengthScale,
    members,
    profiles,
    skipped: [...skipped.values()],
    hasStructuralAnalysisModel: idsOf(K.IFCSTRUCTURALANALYSISMODEL).length > 0,
  };
}
