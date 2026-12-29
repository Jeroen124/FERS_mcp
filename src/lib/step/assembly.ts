// Where each solid of a STEP file sits: products, their shape representations,
// the assembly tree (NEXT_ASSEMBLY_USAGE_OCCURRENCE with a
// CONTEXT_DEPENDENT_SHAPE_REPRESENTATION carrying an ITEM_DEFINED_TRANSFORMATION)
// and MAPPED_ITEMs, each down to a placement in metres in the file's top frame.

import type { V3 } from "~/lib/ifc/types";

import {
  asList,
  asNumber,
  asRef,
  asString,
  part,
  type Entity,
  type Param,
} from "./part21";

/** A rigid placement: world = o + x·p₀ + y·p₁ + z·p₂ [m]. */
export interface Frame {
  o: V3;
  x: V3;
  y: V3;
  z: V3;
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
  return [f.o[0] + d[0], f.o[1] + d[1], f.o[2] + d[2]];
};
export const compose = (outer: Frame, inner: Frame): Frame => ({
  o: applyPoint(outer, inner.o),
  x: applyDir(outer, inner.x),
  y: applyDir(outer, inner.y),
  z: applyDir(outer, inner.z),
});
export const invert = (f: Frame): Frame => {
  // The transpose of the rotation, and −Rᵀo.
  const x: V3 = [f.x[0], f.y[0], f.z[0]];
  const y: V3 = [f.x[1], f.y[1], f.z[1]];
  const z: V3 = [f.x[2], f.y[2], f.z[2]];
  const r = { o: [0, 0, 0] as V3, x, y, z };
  const o = applyDir(r, f.o);
  return { o: [-o[0], -o[1], -o[2]], x, y, z };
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

/** SI size of a unit, metre or gram: SI with a prefix, or converted (an inch is 25.4 mm). */
function unitSize(
  ents: Entities,
  ref: number | null,
  depth = 0,
): number | null {
  const e = ref != null ? ents.get(ref) : undefined;
  if (!e || depth > 4) return null;
  const si = part(e, "SI_UNIT");
  if (si) {
    const prefix = si.args[0];
    const p =
      prefix && typeof prefix === "object" && "enum" in prefix
        ? (PREFIX[prefix.enum] ?? 1)
        : 1;
    return p;
  }
  const conv = part(e, "CONVERSION_BASED_UNIT");
  if (conv) {
    const m = ents.get(asRef(conv.args[1]) ?? -1);
    if (!m) return null;
    const value = asNumber(m.args[0]);
    const base = unitSize(ents, asRef(m.args[1]), depth + 1);
    return value != null && base != null ? value * base : null;
  }
  return null;
}

export class StepUnitCache {
  private byContext = new Map<number, number>();
  constructor(private ents: Entities) {}

  /** Metres per length unit of a representation, by its context. Millimetres when the file says nothing. */
  ofRepresentation(rep: Entity | undefined): number {
    const ctx = asRef(rep?.args[2]);
    if (ctx == null) return 1e-3;
    const known = this.byContext.get(ctx);
    if (known !== undefined) return known;
    const units = asList(
      part(this.ents.get(ctx), "GLOBAL_UNIT_ASSIGNED_CONTEXT")?.args[0],
    );
    let scale = 1e-3;
    for (const u of units) {
      const e = this.ents.get(asRef(u) ?? -1);
      if (!part(e, "LENGTH_UNIT")) continue;
      scale = unitSize(this.ents, asRef(u)) ?? scale;
      break;
    }
    this.byContext.set(ctx, scale);
    return scale;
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
  /** Metres per unit of the representation the solid is in. */
  scale: number;
  material?: StepMaterial;
}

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
    const size = unitSize(ents, base);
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
    const rep = ents.get(asRef(e.args[1]) ?? -1);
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
        const cto = part(op, "CARTESIAN_TRANSFORMATION_OPERATOR_3D");
        if (cto) {
          // It carries rep_1 into rep_2's space.
          const f = operatorFrame(
            ents,
            cto,
            units.ofRepresentation(ents.get(link.parent)),
          );
          return swapped ? invert(f) : f;
        }
        if (op?.type !== "ITEM_DEFINED_TRANSFORMATION") return IDENTITY;
        // Each item belongs to the representation that lists it and the other
        // does not; one placement can sit in both (OpenCascade lists the
        // origin in every representation). By position (item 1 in rep_1) only
        // when neither item tells.
        const items = [asRef(op.args[2]), asRef(op.args[3])] as const;
        const lists = (rep: number, item: number | null) =>
          asList(ents.get(rep)?.args[1]).some((x) => asRef(x) === item);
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
    for (const r of group) {
      const key = `${r}@${frame.o.join(",")}|${frame.x.join(",")}|${frame.z.join(",")}`;
      if (seenRep.has(key)) continue;
      seenRep.add(key);
      const rep = ents.get(r);
      if (!rep) continue;
      const scale = units.ofRepresentation(rep);
      let k = 0;
      const items = asList(rep.args[1]);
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
            frame,
            scale,
          });
        } else if (e.type === "MAPPED_ITEM" && depth < 32) {
          const map = ents.get(asRef(e.args[1]) ?? -1);
          if (!map) continue;
          const mappedRep = asRef(map.args[1]);
          const origin = placement(
            ents,
            asRef(map.args[0]),
            units.ofRepresentation(ents.get(mappedRep ?? -1)),
          );
          const target = placement(ents, asRef(e.args[2]), scale);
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
    if (depth > 32) return;
    const first = out.length;
    for (const rep of repsOfPd.get(pd) ?? []) walkRep(rep, frame, label, depth);
    const material = materialOf.get(pd);
    if (material) for (const s of out.slice(first)) s.material = material;
    for (const c of children.get(pd) ?? []) {
      const childLabel = productName(ents, c.child) || c.name || label;
      walkPd(c.child, compose(frame, c.frameOf()), childLabel, depth + 1);
    }
  };

  const roots = [...repsOfPd.keys(), ...children.keys()].filter(
    (pd, i, a) => !isChild.has(pd) && a.indexOf(pd) === i,
  );
  for (const pd of roots) walkPd(pd, IDENTITY, productName(ents, pd), 0);

  // Solids no product reaches: read in place.
  const placed = new Set(out.map((s) => s.id));
  for (const t of SOLIDS)
    for (const id of all(t))
      if (!placed.has(id)) {
        const rep = all("ADVANCED_BREP_SHAPE_REPRESENTATION")
          .concat(
            all("SHAPE_REPRESENTATION"),
            all("MANIFOLD_SURFACE_SHAPE_REPRESENTATION"),
          )
          .map((r) => ents.get(r)!)
          .find((r) => asList(r.args[1]).some((it) => asRef(it) === id));
        out.push({
          id,
          name:
            bodyName(asString(ents.get(id)!.args[0])) ||
            `Body ${out.length + 1}`,
          frame: IDENTITY,
          scale: units.ofRepresentation(rep),
        });
      }
  return out;
}

/**
 * A CARTESIAN_TRANSFORMATION_OPERATOR_3D as a frame: axis1, axis2, the local
 * origin, a scale and axis3, made orthonormal the way ISO 10303-42's base_axis
 * does. Name and description come first, how many of them varies, so the
 * arguments are found from the origin. A scale other than 1 is not applied.
 */
function operatorFrame(
  ents: Entities,
  op: { args: Param[] },
  scale: number,
): Frame {
  const at = op.args.findIndex(
    (a) => ents.get(asRef(a) ?? -1)?.type === "CARTESIAN_POINT",
  );
  if (at < 2) return IDENTITY;
  const o = point(ents, asRef(op.args[at]), scale);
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
  return { o, x, y, z };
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
