// Where each solid of a STEP file sits: products, their shape representations,
// the assembly tree (NEXT_ASSEMBLY_USAGE_OCCURRENCE with a
// CONTEXT_DEPENDENT_SHAPE_REPRESENTATION carrying an ITEM_DEFINED_TRANSFORMATION)
// and MAPPED_ITEMs, each down to a placement in metres in the file's top frame.

import type { V3 } from "~/lib/ifc/types";

import {
  asEnum,
  asList,
  asNumber,
  asRef,
  asString,
  part,
  Part21Error,
  type Entity,
  type SimpleEntity,
} from "./part21";

/** A placement: world = o + times · (x·p₀ + y·p₁ + z·p₂) [m]. */
export interface Frame {
  o: V3;
  x: V3;
  y: V3;
  z: V3;
  /** Where the file draws a part larger or smaller than it is, else left out. */
  times?: number;
}

export const IDENTITY: Frame = {
  o: [0, 0, 0],
  x: [1, 0, 0],
  y: [0, 1, 0],
  z: [0, 0, 1],
};

const dot = (a: V3, b: V3) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V3, b: V3): V3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];
const unit = (a: V3): V3 => {
  const l = Math.hypot(a[0], a[1], a[2]);
  return l > 0 ? [a[0] / l, a[1] / l, a[2] / l] : [0, 0, 0];
};

export const applyDir = (f: Frame, d: V3): V3 => [
  f.x[0] * d[0] + f.y[0] * d[1] + f.z[0] * d[2],
  f.x[1] * d[0] + f.y[1] * d[1] + f.z[1] * d[2],
  f.x[2] * d[0] + f.y[2] * d[1] + f.z[2] * d[2],
];
export const applyPoint = (f: Frame, p: V3): V3 => {
  const d = applyDir(f, p);
  const k = f.times ?? 1;
  return [f.o[0] + k * d[0], f.o[1] + k * d[1], f.o[2] + k * d[2]];
};
const scaled = (times: number) => (times === 1 ? {} : { times });
export const compose = (outer: Frame, inner: Frame): Frame => ({
  o: applyPoint(outer, inner.o),
  x: applyDir(outer, inner.x),
  y: applyDir(outer, inner.y),
  z: applyDir(outer, inner.z),
  ...scaled((outer.times ?? 1) * (inner.times ?? 1)),
});
export const invert = (f: Frame): Frame => {
  // The transpose of the rotation, and −Rᵀo.
  const x: V3 = [f.x[0], f.y[0], f.z[0]];
  const y: V3 = [f.x[1], f.y[1], f.z[1]];
  const z: V3 = [f.x[2], f.y[2], f.z[2]];
  const k = 1 / (f.times ?? 1);
  const o = applyDir({ o: [0, 0, 0], x, y, z }, f.o);
  return { o: [-k * o[0], -k * o[1], -k * o[2]], x, y, z, ...scaled(k) };
};

export type Entities = Map<number, Entity>;

export function point(ents: Entities, ref: number | null, scale: number): V3 {
  const e = ref != null ? ents.get(ref) : undefined;
  const c = asList(e?.args[1]).map((v) => (asNumber(v) ?? 0) * scale);
  return [c[0] ?? 0, c[1] ?? 0, c[2] ?? 0];
}

export function direction(ents: Entities, ref: number | null): V3 | null {
  const e = ref != null ? ents.get(ref) : undefined;
  if (!e || e.type !== "DIRECTION") return null;
  const c = asList(e.args[1]).map((v) => asNumber(v) ?? 0);
  return unit([c[0] ?? 0, c[1] ?? 0, c[2] ?? 0]);
}

/** AXIS2_PLACEMENT_3D(name, location, axis, ref_direction), location scaled to metres. */
export function placement(
  ents: Entities,
  ref: number | null,
  scale: number,
): Frame {
  const e = ref != null ? ents.get(ref) : undefined;
  if (!e || e.type !== "AXIS2_PLACEMENT_3D") return IDENTITY;
  const o = point(ents, asRef(e.args[1]), scale);
  const z = direction(ents, asRef(e.args[2])) ?? [0, 0, 1];
  let xr = direction(ents, asRef(e.args[3]));
  if (!xr || Math.abs(dot(xr, z)) > 1 - 1e-9)
    xr = Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const x = unit([
    xr[0] - dot(xr, z) * z[0],
    xr[1] - dot(xr, z) * z[1],
    xr[2] - dot(xr, z) * z[2],
  ]);
  return { o, x, y: cross(z, x), z };
}

const PREFIX: Record<string, number> = {
  EXA: 1e18,
  PETA: 1e15,
  TERA: 1e12,
  GIGA: 1e9,
  MEGA: 1e6,
  KILO: 1e3,
  HECTO: 1e2,
  DECA: 10,
  DECI: 0.1,
  CENTI: 0.01,
  MILLI: 1e-3,
  MICRO: 1e-6,
  NANO: 1e-9,
};

type Measured = "length" | "angle";
interface Unit {
  /** In SI, metre or gram. */
  size: number;
  of?: Measured;
}

/**
 * A unit: SI with a prefix, or converted (an inch is 25.4 mm). Each of its entities is
 * written as one, with what it inherits first, or spread over its types.
 */
function unitAt(ents: Entities, ref: number | null, depth = 0): Unit | null {
  const e = ref != null ? ents.get(ref) : undefined;
  if (!e || depth > 4) return null;
  const said: Measured | undefined = part(e, "LENGTH_UNIT")
    ? "length"
    : part(e, "PLANE_ANGLE_UNIT")
      ? "angle"
      : undefined;
  const si = part(e, "SI_UNIT");
  if (si) {
    const [prefix, name] = si.args.slice(-2).map(asEnum);
    const of = { METRE: "length", RADIAN: "angle" }[name ?? ""] as
      | Measured
      | undefined;
    return { size: PREFIX[prefix ?? ""] ?? 1, of: said ?? of };
  }
  const converted = part(e, "CONVERSION_BASED_UNIT");
  const factor = ents.get(asRef(converted?.args.at(-1)) ?? -1);
  const measure = part(factor, "MEASURE_WITH_UNIT") ?? factor;
  const value = asNumber(measure?.args[0]);
  const base = unitAt(ents, asRef(measure?.args[1]), depth + 1);
  return value && base
    ? { size: value * base.size, of: said ?? base.of }
    : null;
}

/** Name, items and context of a representation, also where it is spread over its types. */
const representation = (e: Entity | undefined): SimpleEntity | undefined =>
  part(e, "REPRESENTATION") ?? e;

/** What FERS reads a file in that does not say its unit. */
const MILLIMETRE = 1e-3;

export class StepUnitCache {
  private byContext = new Map<string, number | null>();
  constructor(private ents: Entities) {}

  private sizeOf(rep: Entity | undefined, of: Measured): number | null {
    const at = asRef(representation(rep)?.args[2]);
    if (at == null) return null;
    const key = `${of} ${at}`;
    const known = this.byContext.get(key);
    if (known !== undefined) return known;
    const context = part(this.ents.get(at), "GLOBAL_UNIT_ASSIGNED_CONTEXT");
    const unit = asList(context?.args.at(-1))
      .map((u) => unitAt(this.ents, asRef(u)))
      .find((u) => u?.of === of);
    const size = unit?.size ?? null;
    this.byContext.set(key, size);
    return size;
  }

  /** Radians per unit of angle of a representation. */
  angleOf(rep: Entity | undefined): number {
    return this.sizeOf(rep, "angle") ?? 1;
  }

  /** Whether the file says in which unit the lengths of a representation are. */
  isGiven(rep: Entity | undefined): boolean {
    return this.sizeOf(rep, "length") !== null;
  }

  /** Metres per length unit of a representation, by its context. Millimetres when the file says nothing. */
  ofRepresentation(rep: Entity | undefined): number {
    return this.sizeOf(rep, "length") ?? MILLIMETRE;
  }
}

const SOLIDS = new Set([
  "MANIFOLD_SOLID_BREP",
  "BREP_WITH_VOIDS",
  "FACETED_BREP",
  "SHELL_BASED_SURFACE_MODEL",
]);

export interface StepMaterial {
  name: string;
  /** [kg/m³] */
  density: number | null;
}

export interface PlacedSolid {
  /** Id of the solid's entity. */
  id: number;
  name: string;
  /** Solid coordinates (file units × scale) → the file's top frame [m]. */
  frame: Frame;
  /** Metres per unit of the representation the solid is in, and radians per unit of angle. */
  scale: number;
  angle: number;
  /** The file does not say which unit that is: millimetres are taken. */
  unitAssumed?: true;
  material?: StepMaterial;
}

/** More than a real file has: an assembly that doubles at each level has a billion after thirty. */
const MOST_BODIES = 50_000;
const MOST_PLACES = 500_000;
/** Deeper than this an assembly holds itself. */
const DEEPEST = 100;

/**
 * kg/m³ of a density written with a DERIVED_UNIT, such as 0.42 g/cm³. Older
 * Inventor files write the length with +3 for −3: its sign says nothing here.
 */
function densityOf(ents: Entities, item: Entity | undefined): number | null {
  const value = asNumber(item?.args[1]);
  const unitOf = ents.get(asRef(item?.args[2]) ?? -1);
  if (value == null || unitOf?.type !== "DERIVED_UNIT") return null;
  let factor = 1;
  for (const ref of asList(unitOf.args[0])) {
    const element = ents.get(asRef(ref) ?? -1);
    const base = asRef(element?.args[0]);
    const power = asNumber(element?.args[1]);
    const size = unitAt(ents, base)?.size;
    if (size == null || power == null) return null;
    factor *= part(ents.get(base!), "MASS_UNIT")
      ? size / 1000
      : size ** -Math.abs(power);
  }
  return value * factor;
}

/**
 * Product definition → the material CAD programs write with it: a
 * PROPERTY_DEFINITION 'material property' whose representations are named
 * 'material name' and 'density'.
 */
function materialsByProduct(
  ents: Entities,
  ids: number[],
  pdsOf: Map<number, number>,
): Map<number, StepMaterial> {
  const names = new Map<number, string>();
  const densities = new Map<number, number>();
  for (const id of ids) {
    const e = ents.get(id)!;
    const of = asRef(ents.get(asRef(e.args[0]) ?? -1)?.args[2]);
    const rep = representation(ents.get(asRef(e.args[1]) ?? -1));
    if (of == null || !rep) continue;
    const pd = pdsOf.get(of) ?? of;
    const what = asString(rep.args[0]).toLowerCase();
    const item = ents.get(asRef(asList(rep.args[1])[0]) ?? -1);
    if (what === "material name") {
      // Most write the name twice; some an id first, then the material.
      const name = [
        ...new Set([asString(item?.args[0]), asString(item?.args[1])]),
      ]
        .filter(Boolean)
        .join(" ");
      if (name && !names.has(pd)) names.set(pd, name);
    } else if (what === "density") {
      const density = densityOf(ents, item);
      if (density) densities.set(pd, density);
    }
  }
  return new Map(
    [...names].map(([pd, name]) => [
      pd,
      { name, density: densities.get(pd) ?? null },
    ]),
  );
}

/**
 * Every solid with its placement. A file without products (a bare shape
 * representation) still has its solids read in place.
 */
export function placedSolids(ents: Entities): PlacedSolid[] {
  const units = new StepUnitCache(ents);
  const byType = new Map<string, number[]>();
  for (const [id, e] of ents)
    for (const p of e.parts) {
      const list = byType.get(p.type) ?? [];
      list.push(id);
      byType.set(p.type, list);
    }
  const all = (t: string) => byType.get(t) ?? [];
  const itemsOf = (rep: number) =>
    asList(representation(ents.get(rep))?.args[1]);

  // PRODUCT_DEFINITION_SHAPE → its definition (a PRODUCT_DEFINITION or an occurrence).
  const pdsOf = new Map<number, number>();
  for (const id of all("PRODUCT_DEFINITION_SHAPE")) {
    const def = asRef(ents.get(id)!.args[2]);
    if (def != null) pdsOf.set(id, def);
  }
  const materialOf = materialsByProduct(
    ents,
    all("PROPERTY_DEFINITION_REPRESENTATION"),
    pdsOf,
  );
  // Product definition → its shape representations.
  const repsOfPd = new Map<number, number[]>();
  for (const id of all("SHAPE_DEFINITION_REPRESENTATION")) {
    const e = ents.get(id)!;
    const pd = pdsOf.get(asRef(e.args[0]) ?? -1);
    const rep = asRef(e.args[1]);
    if (pd == null || rep == null) continue;
    const list = repsOfPd.get(pd) ?? [];
    list.push(rep);
    repsOfPd.set(pd, list);
  }
  // Plain representation links (a shape representation and its brep one) and
  // the transformed ones the assembly uses.
  const plainLinks = new Map<number, number[]>();
  const transformed: {
    child: number;
    parent: number;
    idt: number;
    pds: number | null;
  }[] = [];
  const cdsrOf = new Map<number, number>();
  for (const id of all("CONTEXT_DEPENDENT_SHAPE_REPRESENTATION")) {
    const e = ents.get(id)!;
    const rel = asRef(e.args[0]);
    const pds = asRef(e.args[1]);
    if (rel != null && pds != null) cdsrOf.set(rel, pds);
  }
  for (const id of all("REPRESENTATION_RELATIONSHIP")) {
    const e = ents.get(id)!;
    const rr = part(e, "REPRESENTATION_RELATIONSHIP")!;
    const a = asRef(rr.args[2]);
    const b = asRef(rr.args[3]);
    if (a == null || b == null) continue;
    const withT = part(e, "REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION");
    if (withT) {
      const idt = asRef(withT.args[0]);
      if (idt != null)
        transformed.push({
          child: a,
          parent: b,
          idt,
          pds: cdsrOf.get(id) ?? null,
        });
      continue;
    }
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const l = plainLinks.get(x) ?? [];
      l.push(y);
      plainLinks.set(x, l);
    }
  }
  for (const id of all("SHAPE_REPRESENTATION_RELATIONSHIP")) {
    const e = ents.get(id)!;
    if (e.parts.length > 1) continue;
    const a = asRef(e.args[2]);
    const b = asRef(e.args[3]);
    if (a == null || b == null) continue;
    for (const [x, y] of [
      [a, b],
      [b, a],
    ] as const) {
      const l = plainLinks.get(x) ?? [];
      l.push(y);
      plainLinks.set(x, l);
    }
  }

  const pdsOfDefinition = new Map<number, number>();
  for (const [pds, def] of pdsOf) pdsOfDefinition.set(def, pds);
  const linkOfPds = new Map<number, (typeof transformed)[number]>();
  for (const t of transformed) if (t.pds != null) linkOfPds.set(t.pds, t);

  // Assembly children of each product definition, with the transformation.
  const children = new Map<
    number,
    {
      child: number;
      name: string;
      frameOf: () => Frame;
      childRep: number | null;
    }[]
  >();
  const isChild = new Set<number>();
  for (const id of all("NEXT_ASSEMBLY_USAGE_OCCURRENCE")) {
    const e = ents.get(id)!;
    const parent = asRef(e.args[3]);
    const child = asRef(e.args[4]);
    if (parent == null || child == null) continue;
    isChild.add(child);
    // The occurrence's own shape, and the transformed link that points at it.
    const pds = pdsOfDefinition.get(id) ?? null;
    const link = pds != null ? linkOfPds.get(pds) : undefined;
    // rep_1 / rep_2 come in either order: OpenCascade writes the child first,
    // SolidWorks the parent. Each transform item sits in the rep it is listed
    // with, so the occurrence's own product says which is which.
    const swapped =
      !!link &&
      ((repsOfPd.get(child) ?? []).includes(link.parent) ||
        (repsOfPd.get(parent) ?? []).includes(link.child));
    const childRep = link ? (swapped ? link.parent : link.child) : null;
    const list = children.get(parent) ?? [];
    list.push({
      child,
      name: asString(e.args[1]) || asString(e.args[0]),
      childRep,
      frameOf: () => {
        if (!link) return IDENTITY;
        const parentRep = swapped ? link.child : link.parent;
        const op = ents.get(link.idt);
        // It carries rep_1 into rep_2's space.
        const f = operatorFrame(
          ents,
          link.idt,
          units.ofRepresentation(ents.get(link.child)),
          units.ofRepresentation(ents.get(link.parent)),
        );
        if (f) return swapped ? invert(f) : f;
        if (op?.type !== "ITEM_DEFINED_TRANSFORMATION") return IDENTITY;
        // Each item belongs to the representation that lists it and the other
        // does not; one placement can sit in both (OpenCascade lists the
        // origin in every representation). By position (item 1 in rep_1) only
        // when neither item tells.
        const items = [asRef(op.args[2]), asRef(op.args[3])] as const;
        const lists = (rep: number, item: number | null) =>
          itemsOf(rep).some((x) => asRef(x) === item);
        const only = (item: number | null, rep: number, other: number) =>
          lists(rep, item) && !lists(other, item);
        const firstIsChild =
          only(items[0], childRep!, parentRep) ||
          only(items[1], parentRep, childRep!)
            ? true
            : only(items[0], parentRep, childRep!) ||
                only(items[1], childRep!, parentRep)
              ? false
              : !swapped;
        const [inChild, inParent] = firstIsChild
          ? [items[0], items[1]]
          : [items[1], items[0]];
        // The child is carried so that its item lands on the parent's.
        const fc = placement(
          ents,
          inChild,
          units.ofRepresentation(ents.get(childRep!)),
        );
        const fp = placement(
          ents,
          inParent,
          units.ofRepresentation(ents.get(parentRep)),
        );
        return compose(fp, invert(fc));
      },
    });
    children.set(parent, list);
  }

  const out: PlacedSolid[] = [];
  const seenRep = new Set<string>();
  const inUnitsOf = (rep: Entity | undefined, times = 1) => ({
    scale: units.ofRepresentation(rep) * times,
    angle: units.angleOf(rep),
    ...(!units.isGiven(rep) && { unitAssumed: true as const }),
  });
  let places = 0;
  const visit = (depth: number) => {
    if (depth > DEEPEST) throw new Part21Error("a part that holds itself");
    if (++places > MOST_PLACES || out.length > MOST_BODIES)
      throw new Part21Error("more parts than an assembly has");
  };

  /** The solids of a representation and the ones linked to it without a transformation. */
  const walkRep = (
    repId: number,
    frame: Frame,
    label: string,
    depth: number,
  ) => {
    const group: number[] = [];
    const queue = [repId];
    const inGroup = new Set<number>();
    while (queue.length) {
      const r = queue.pop()!;
      if (inGroup.has(r)) continue;
      inGroup.add(r);
      group.push(r);
      for (const n of plainLinks.get(r) ?? []) queue.push(n);
    }
    const { times, ...rigid } = frame;
    for (const r of group) {
      visit(depth);
      const { o, x, y, z } = rigid;
      const key = `${r}@${[...o, ...x, ...y, ...z, times ?? 1].join(",")}`;
      if (seenRep.has(key)) continue;
      seenRep.add(key);
      const rep = ents.get(r);
      if (!rep) continue;
      const measure = inUnitsOf(rep, times);
      let k = 0;
      const items = itemsOf(r);
      const many =
        items.filter((it) => SOLIDS.has(ents.get(asRef(it) ?? -1)?.type ?? ""))
          .length > 1;
      for (const item of items) {
        const id = asRef(item);
        const e = id != null ? ents.get(id) : undefined;
        if (!e || id == null) continue;
        if (SOLIDS.has(e.type)) {
          k++;
          out.push({
            id,
            name:
              bodyName(asString(e.args[0])) ||
              (many || !label ? `${label || "Body"} ${k}` : label),
            frame: rigid,
            ...measure,
          });
        } else if (e.type === "MAPPED_ITEM") {
          const map = ents.get(asRef(e.args[1]) ?? -1);
          if (!map) continue;
          const mappedRep = asRef(map.args[1]);
          const from = units.ofRepresentation(ents.get(mappedRep ?? -1));
          const to = units.ofRepresentation(rep);
          const origin = placement(ents, asRef(map.args[0]), from);
          const at = asRef(e.args[2]);
          const target =
            operatorFrame(ents, at, from, to) ?? placement(ents, at, to);
          if (mappedRep != null)
            walkRep(
              mappedRep,
              compose(frame, compose(target, invert(origin))),
              asString(e.args[0]) || label,
              depth + 1,
            );
        }
      }
    }
  };

  const walkPd = (pd: number, frame: Frame, label: string, depth: number) => {
    visit(depth);
    const first = out.length;
    for (const rep of repsOfPd.get(pd) ?? []) walkRep(rep, frame, label, depth);
    const material = materialOf.get(pd);
    if (material) for (const s of out.slice(first)) s.material = material;
    for (const c of children.get(pd) ?? []) {
      const childLabel = productName(ents, c.child) || c.name || label;
      walkPd(c.child, compose(frame, c.frameOf()), childLabel, depth + 1);
    }
  };

  const roots = new Set([...repsOfPd.keys(), ...children.keys()]);
  for (const pd of roots)
    if (!isChild.has(pd)) walkPd(pd, IDENTITY, productName(ents, pd), 0);

  // Solids no product reaches: read in place.
  const placed = new Set(out.map((s) => s.id));
  const repOfItem = new Map<number, Entity>();
  for (const [type, ids] of byType)
    if (type.endsWith("REPRESENTATION"))
      for (const r of ids)
        for (const item of itemsOf(r)) {
          const id = asRef(item);
          if (id != null && !repOfItem.has(id)) repOfItem.set(id, ents.get(r)!);
        }
  for (const t of SOLIDS)
    for (const id of all(t))
      if (!placed.has(id))
        out.push({
          id,
          name:
            bodyName(asString(ents.get(id)!.args[0])) ||
            `Body ${out.length + 1}`,
          frame: IDENTITY,
          ...inUnitsOf(repOfItem.get(id)),
        });
  return out;
}

/**
 * A CARTESIAN_TRANSFORMATION_OPERATOR_3D as a frame: axis1, axis2, the local
 * origin, a scale and axis3, made orthonormal the way ISO 10303-42's base_axis
 * does. Name and description come first, how many of them varies, so the
 * arguments are found from the origin. `from` and `to` are the metres per unit
 * on both sides of it. Nothing where `ref` is no operator.
 */
function operatorFrame(
  ents: Entities,
  ref: number | null,
  from: number,
  to: number,
): Frame | null {
  const op = part(ents.get(ref ?? -1), "CARTESIAN_TRANSFORMATION_OPERATOR_3D");
  if (!op) return null;
  const at = op.args.findIndex(
    (a) => ents.get(asRef(a) ?? -1)?.type === "CARTESIAN_POINT",
  );
  if (at < 2) return IDENTITY;
  const o = point(ents, asRef(op.args[at]), to);
  const given = asNumber(op.args[at + 1]) ?? 1;
  // Between inches and millimetres 25.4 is no scale: both are read in metres.
  const isUnit = from !== to && Math.abs((given * to) / from - 1) < 1e-4;
  const times = isUnit || !(given > 0) ? 1 : given;
  const z = direction(ents, asRef(op.args[at + 2])) ?? [0, 0, 1];
  const flat = (v: V3, n: V3): V3 => {
    const k = dot(v, n);
    return [v[0] - n[0] * k, v[1] - n[1] * k, v[2] - n[2] * k];
  };
  let x = unit(flat(direction(ents, asRef(op.args[at - 2])) ?? [1, 0, 0], z));
  if (Math.hypot(...x) < 0.5)
    x = unit(flat(Math.abs(z[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0], z));
  const y2 = direction(ents, asRef(op.args[at - 1])) ?? cross(z, x);
  let y = unit(flat(flat(y2, z), x));
  if (Math.hypot(...y) < 0.5) y = cross(z, x);
  return { o, x, y, z, ...scaled(times) };
}

// SolidWorks names every body "Imported<n>": the part's name says more.
const bodyName = (name: string) =>
  /^(Imported\d*|NONE)$/i.test(name) ? "" : name;

/** PRODUCT_DEFINITION → its PRODUCT's name, without SolidWorks' "(Default…)" configuration. */
function productName(ents: Entities, pd: number): string {
  const formation = ents.get(asRef(ents.get(pd)?.args[2]) ?? -1);
  const product = ents.get(asRef(formation?.args[2]) ?? -1);
  const name = asString(product?.args[1]) || asString(product?.args[0]);
  return name.replace(/\s*\(Default[^)]*\)$/, "");
}
