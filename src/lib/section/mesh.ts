/**
 * Triangular meshing for the warping solve.
 *
 * Only the torsion and shear properties need a mesh at all — area, centroid,
 * second moments and both sets of section moduli are exact boundary integrals
 * (see `geometricProperties.ts`). So this exists purely to serve `warping.ts`,
 * and its only quality target is "good enough that J converges".
 *
 * The pipeline is: densify the boundary to the target spacing, drop an
 * equilateral lattice of interior points, run an unconstrained Delaunay over
 * the union, then discard triangles whose centroid falls outside the region.
 * That last step both trims the convex hull back to the real outline and
 * punches the holes, in one pass.
 *
 * There is no constrained-Delaunay edge recovery. With the boundary densified
 * to the same spacing as the interior and interior points held off the wall,
 * the Delaunay triangulation reproduces the boundary edges on the shapes this
 * tool handles; the alternative is Ruppert refinement, which is a great deal
 * more code and famously fails to terminate on small input angles — and a
 * hand-drawn or DXF outline supplies those readily. `meshQuality` reports the
 * minimum angle so a poor mesh is visible rather than silent.
 *
 * Elements are 6-node quadratic triangles. Linear triangles were measured
 * against sectionproperties and are not accurate enough here: for IPE180 they
 * overshoot J by 11.4% at 340 nodes and still by 2.5% at 1479, whereas the
 * quadratic element is inside 0.2% at a few hundred.
 */

import {
  bboxDiagonal,
  pointInPolygon,
  polygoniseSegs,
  regionBBox,
  segEnd,
  segStart,
} from "./geometry";
import type { Pt, Region, Seg } from "./types";

export interface Tri6Mesh {
  /** Interleaved (y, z) for every node: corners first, then mid-side nodes. */
  nodes: Float64Array;
  /** Six node indices per element: 3 corners, then mid(0,1), mid(1,2), mid(2,0). */
  elements: Int32Array;
  nodeCount: number;
  elementCount: number;
  /** Smallest corner angle over all elements, in degrees. */
  minAngleDeg: number;
  /** Summed element area — a cheap check against the exact boundary integral. */
  area: number;
}

/** Interior points must stand at least this fraction of the target off the wall. */
const WALL_CLEARANCE = 0.65;

/**
 * Splits a region's boundary so no edge exceeds `h`, and no arc chord deviates
 * from its arc by more than `h/8`. Returns one point array per loop, wound as
 * the region stores them.
 */
export function discretise(region: Region, h: number, sagitta = h / 8): Pt[][] {
  // Coincident points are fatal downstream, not merely wasteful: Bowyer–Watson
  // degenerates on them, and the resulting orphan nodes give the Laplacian an
  // extra nullspace dimension each, which breaks the mean projection the
  // solver relies on. The shipped angle generators do emit one zero-length
  // edge per loop (a fillet ending exactly where the next line starts).
  const tol = h * 1e-6;
  return region.loops.map((loop) => {
    // Sagitta first, so curvature is resolved, then split anything still long.
    const coarse = polygoniseSegs(loop.segs, sagitta);
    const out: Pt[] = [];
    const push = (p: Pt) => {
      const last = out[out.length - 1];
      if (last && Math.hypot(p.y - last.y, p.z - last.z) <= tol) return;
      out.push(p);
    };
    for (let i = 0; i < coarse.length; i++) {
      const a = coarse[i]!;
      const b = coarse[(i + 1) % coarse.length]!;
      push(a);
      const d = Math.hypot(b.y - a.y, b.z - a.z);
      const n = Math.ceil(d / h);
      for (let k = 1; k < n; k++) {
        push({
          y: a.y + ((b.y - a.y) * k) / n,
          z: a.z + ((b.z - a.z) * k) / n,
        });
      }
    }
    // The loop closes, so the last point must not coincide with the first.
    while (out.length > 1) {
      const first = out[0]!;
      const last = out[out.length - 1]!;
      if (Math.hypot(first.y - last.y, first.z - last.z) > tol) break;
      out.pop();
    }
    return out;
  });
}

/** Even-odd across every loop: inside a hole counts two crossings, so it is out. */
export function pointInRegion(pt: Pt, polys: Pt[][]): boolean {
  let inside = false;
  for (const poly of polys) {
    if (pointInPolygon(pt, poly)) inside = !inside;
  }
  return inside;
}

function distToSegment(p: Pt, a: Pt, b: Pt): number {
  const vy = b.y - a.y;
  const vz = b.z - a.z;
  const len2 = vy * vy + vz * vz;
  if (len2 === 0) return Math.hypot(p.y - a.y, p.z - a.z);
  let t = ((p.y - a.y) * vy + (p.z - a.z) * vz) / len2;
  t = t < 0 ? 0 : t > 1 ? 1 : t;
  return Math.hypot(p.y - (a.y + vy * t), p.z - (a.z + vz * t));
}

/**
 * Bowyer–Watson incremental Delaunay. Deliberately the naive O(n·m) form: the
 * default mesh is a couple of thousand points, where this costs on the order of
 * a hundred milliseconds inside a worker, and a spatial index would add real
 * complexity for a stage that is not the bottleneck.
 */
function delaunay(pts: Pt[]): number[][] {
  if (pts.length < 3) return [];

  let yMin = Infinity;
  let yMax = -Infinity;
  let zMin = Infinity;
  let zMax = -Infinity;
  for (const p of pts) {
    if (p.y < yMin) yMin = p.y;
    if (p.y > yMax) yMax = p.y;
    if (p.z < zMin) zMin = p.z;
    if (p.z > zMax) zMax = p.z;
  }
  const dy = yMax - yMin || 1;
  const dz = zMax - zMin || 1;
  const m = Math.max(dy, dz) * 20;
  const cy = (yMin + yMax) / 2;
  const cz = (zMin + zMax) / 2;

  // Super-triangle vertices are appended, then stripped at the end.
  const work: Pt[] = pts.concat([
    { y: cy - m, z: cz - m },
    { y: cy + m, z: cz - m },
    { y: cy, z: cz + m },
  ]);
  const n = pts.length;
  let tris: number[][] = [[n, n + 1, n + 2]];

  const inCircum = (t: number[], p: Pt): boolean => {
    const a = work[t[0]!]!;
    const b = work[t[1]!]!;
    const c = work[t[2]!]!;
    // Orientation-normalised in-circle determinant.
    const det = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y);
    if (det === 0) return false;
    const ay = a.y - p.y;
    const az = a.z - p.z;
    const by = b.y - p.y;
    const bz = b.z - p.z;
    const cy2 = c.y - p.y;
    const cz2 = c.z - p.z;
    const d =
      (ay * ay + az * az) * (by * cz2 - bz * cy2) -
      (by * by + bz * bz) * (ay * cz2 - az * cy2) +
      (cy2 * cy2 + cz2 * cz2) * (ay * bz - az * by);
    return det > 0 ? d > 0 : d < 0;
  };

  for (let i = 0; i < n; i++) {
    const p = work[i]!;
    const bad: number[][] = [];
    const kept: number[][] = [];
    for (const t of tris) {
      if (inCircum(t, p)) bad.push(t);
      else kept.push(t);
    }
    if (!bad.length) continue;

    // Boundary of the cavity: edges belonging to exactly one bad triangle.
    const count = new Map<string, { a: number; b: number; n: number }>();
    for (const t of bad) {
      for (let e = 0; e < 3; e++) {
        const a = t[e]!;
        const b = t[(e + 1) % 3]!;
        const key = a < b ? `${a}_${b}` : `${b}_${a}`;
        const hit = count.get(key);
        if (hit) hit.n++;
        else count.set(key, { a, b, n: 1 });
      }
    }
    tris = kept;
    for (const e of count.values()) {
      if (e.n === 1) tris.push([e.a, e.b, i]);
    }
  }

  return tris.filter((t) => t[0]! < n && t[1]! < n && t[2]! < n);
}

export interface MeshOptions {
  /** Target element edge length, in model units. */
  targetSize: number;
  /**
   * Maximum chord-to-arc deviation when polygonising curved boundary.
   *
   * This must be far tighter than the element size, and the reason is specific
   * to torsion. `J` for a thin open section is a small residual of `i_z + i_y`
   * — 0.33% of it for an IPE180 — so any error in the *area of the region the
   * mesh represents* is amplified by ~300× in J. At a sagitta of h/8 the
   * polygonised root fillets carry 0.27% more area than the true arcs (they are
   * concave, so polygonising adds material), which alone put J out by 84%.
   *
   * Refining the arcs costs only a handful of extra boundary nodes, because a
   * fillet is short; refining the whole mesh instead would cost thousands and
   * still not fix it, since the error is in the geometry rather than the
   * solution. Measured on IPE180 at ~1300 elements: h/8 gives an area ratio of
   * 1.00271 and J off by -84%; h/1024 gives 1.000028 and J off by -0.9%, for
   * 14% more elements. Defaults to h/1024.
   */
  sagitta?: number;
}

/**
 * Builds a Tri6 mesh over the region. Throws if the region degenerates to
 * nothing meshable, which is more useful than returning an empty mesh that
 * would silently produce J = 0.
 */
export function generateMesh(region: Region, opts: MeshOptions): Tri6Mesh {
  const box = regionBBox(region);
  const diag = bboxDiagonal(box);
  const h = Math.max(opts.targetSize, diag * 1e-4);

  const polys = discretise(region, h, opts.sagitta ?? h / 1024);
  if (!polys.length) throw new Error("Cannot mesh an empty region.");

  const boundary: Pt[] = polys.flat();
  const segs: [Pt, Pt][] = [];
  for (const poly of polys) {
    for (let i = 0; i < poly.length; i++) {
      segs.push([poly[i]!, poly[(i + 1) % poly.length]!]);
    }
  }

  // Equilateral lattice, offset row by row so the natural Delaunay of the
  // interior is close to equilateral.
  // Jitter is not cosmetic. A perfect lattice puts large sets of points exactly
  // cocircular and exactly collinear, and Bowyer–Watson's in-circle test cannot
  // break those ties consistently in floating point — the cavity stops being
  // star-shaped and the triangulation comes back with overlaps. Symptom before
  // this was a CHS meshing to 13× its true area. The generator is a seeded LCG
  // so meshes stay reproducible, which matters for the fixtures.
  let seed = 0x2f6e2b1;
  const jitter = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return (seed / 0xffffffff - 0.5) * 0.2 * h;
  };

  const interior: Pt[] = [];
  const rowPitch = (h * Math.sqrt(3)) / 2;
  const clearance = WALL_CLEARANCE * h;
  let row = 0;
  for (let y = box.yMin + rowPitch / 2; y < box.yMax; y += rowPitch, row++) {
    const offset = row % 2 === 0 ? 0 : h / 2;
    for (let z = box.zMin + offset + h / 2; z < box.zMax; z += h) {
      const p = { y: y + jitter(), z: z + jitter() };
      if (!pointInRegion(p, polys)) continue;
      let ok = true;
      for (const [a, b] of segs) {
        if (distToSegment(p, a, b) < clearance) {
          ok = false;
          break;
        }
      }
      if (ok) interior.push(p);
    }
  }

  // A final tie-breaking nudge on EVERY point, boundary included. Points along
  // a polygonised circle are very nearly cocircular, which is the pathological
  // case for the in-circle predicate: the determinant sits at the level of
  // floating-point noise and the cavity stops being star-shaped, so the
  // triangulation comes back with overlaps. A CHS meshed to 13x its true area
  // before this. The displacement is ~1e-7 of an element, far below any
  // geometric tolerance, but many orders above the determinant's roundoff.
  const pts = boundary.concat(interior).map((p) => ({
    y: p.y + jitter() * 1e-6,
    z: p.z + jitter() * 1e-6,
  }));
  const rawTris = delaunay(pts);

  // Keep only what lies inside: this trims the convex hull to the outline and
  // removes the holes at the same time.
  const tris = rawTris.filter((t) => {
    const a = pts[t[0]!]!;
    const b = pts[t[1]!]!;
    const c = pts[t[2]!]!;
    return pointInRegion(
      { y: (a.y + b.y + c.y) / 3, z: (a.z + b.z + c.z) / 3 },
      polys,
    );
  });

  if (!tris.length) {
    throw new Error(
      `Meshing produced no elements at target size ${h.toExponential(3)}. ` +
        `The outline may be self-intersecting or thinner than the mesh.`,
    );
  }

  // Promote to Tri6: one shared mid-side node per edge, corners wound CCW.
  //
  // Nodes are emitted on demand rather than copied wholesale from `pts`. A
  // point that survives the inside test but ends up in no kept triangle would
  // otherwise become an orphan node with an empty row in the stiffness matrix,
  // and every orphan adds a dimension to the Laplacian's nullspace — which the
  // solver's mean projection silently mishandles, so the symptom is a solve
  // that will not converge rather than an obviously bad mesh.
  const nodes: number[] = [];
  const cornerRemap = new Map<number, number>();
  const cornerId = (i: number): number => {
    let id = cornerRemap.get(i);
    if (id === undefined) {
      id = nodes.length / 2;
      const p = pts[i]!;
      nodes.push(p.y, p.z);
      cornerRemap.set(i, id);
    }
    return id;
  };

  const midOf = new Map<string, number>();
  const elements: number[] = [];
  let area = 0;
  let minAngle = Infinity;

  for (const t of tris) {
    const i0 = t[0]!;
    let i1 = t[1]!;
    let i2 = t[2]!;
    const a = pts[i0]!;
    const b = pts[i1]!;
    const c = pts[i2]!;
    const twice = (b.y - a.y) * (c.z - a.z) - (b.z - a.z) * (c.y - a.y);
    if (twice === 0) continue;
    if (twice < 0) [i1, i2] = [i2, i1];

    const src = [i0, i1, i2];
    const corners = src.map(cornerId);
    const mids: number[] = [];
    for (let e = 0; e < 3; e++) {
      const p = src[e]!;
      const q = src[(e + 1) % 3]!;
      const key = p < q ? `${p}_${q}` : `${q}_${p}`;
      let id = midOf.get(key);
      if (id === undefined) {
        const pp = pts[p]!;
        const qq = pts[q]!;
        id = nodes.length / 2;
        nodes.push((pp.y + qq.y) / 2, (pp.z + qq.z) / 2);
        midOf.set(key, id);
      }
      mids.push(id);
    }
    elements.push(
      corners[0]!,
      corners[1]!,
      corners[2]!,
      mids[0]!,
      mids[1]!,
      mids[2]!,
    );

    area += Math.abs(twice) / 2;
    const p0 = pts[src[0]!]!;
    const p1 = pts[src[1]!]!;
    const p2 = pts[src[2]!]!;
    const L = [
      Math.hypot(p1.y - p0.y, p1.z - p0.z),
      Math.hypot(p2.y - p1.y, p2.z - p1.z),
      Math.hypot(p0.y - p2.y, p0.z - p2.z),
    ];
    for (let k = 0; k < 3; k++) {
      const x = L[k]!;
      const y2 = L[(k + 1) % 3]!;
      const z2 = L[(k + 2) % 3]!;
      const cosA = (y2 * y2 + z2 * z2 - x * x) / (2 * y2 * z2);
      const ang = (Math.acos(Math.min(1, Math.max(-1, cosA))) * 180) / Math.PI;
      if (ang < minAngle) minAngle = ang;
    }
  }

  return {
    nodes: Float64Array.from(nodes),
    elements: Int32Array.from(elements),
    nodeCount: nodes.length / 2,
    elementCount: elements.length / 6,
    minAngleDeg: Number.isFinite(minAngle) ? minAngle : 0,
    area,
  };
}

/** Re-exported for tests that want to check boundary handling in isolation. */
export function boundarySegments(region: Region, h: number): Seg[] {
  void h;
  return region.loops.flatMap((l) => l.segs);
}

export { segEnd, segStart };
