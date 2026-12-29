// The bars read from an IFC file → a FERS model that can be calculated.
//
// A BIM file says where the bars are and what they are made of. It does not
// say how they are supported, how they are connected or what they carry. This
// fills those in with stated assumptions (ImportOptions) and lists them, with
// everything that was left out, in the report. The model carries its own
// weight in one load case, so it calculates as it comes in.

import {
  analysisOptions,
  defaultCombinations,
  loadCase,
  memberRecord,
  modelExtras,
  namedSection,
  support,
  type Dof,
} from "~/lib/mcp-modelBuilders";
import { isSteelLike } from "~/lib/materialFamily";
import { outlineCurves } from "~/lib/section/ec3Classification";
import { PERMANENT_CASE_NAME } from "~/lib/selfWeight";
import { expansionPerCelsius } from "~/lib/thermalExpansion";

import { connectBars, type Anchor, type Bar, type Topology } from "./connect";
import { resolveMaterial, type ResolvedMaterial } from "./materials";
import { rollFor } from "./orientation";
import { add, dot, length, scale, sub, unit } from "./placement";
import {
  resolveSection,
  type CatalogueLookup,
  type ResolvedSection,
} from "./sections";
import {
  DEFAULT_IMPORT_OPTIONS,
  type IfcExtract,
  type IfcLinearMember,
  type ImportOptions,
  type ImportReport,
  type V3,
} from "./types";

type Doc = Record<string, unknown>;

type Role = "Column" | "Beam" | "Brace";

const FIXED: [Dof, Dof, Dof] = ["Fixed", "Fixed", "Fixed"];
const FREE: [Dof, Dof, Dof] = ["Free", "Free", "Free"];

// A column drawn this little out of plumb is a drawing tolerance [m].
const PLUMB_TOL = 0.005;
// Supports within this of the lowest column foot are at foundation level [m].
const LEVEL_TOL = 0.05;
// Footings step by less than this; a column that starts on a floor does not.
const RAISED = 0.5;
// Two bars this close are on one axis [m].
const SAME_AXIS = 0.001;
// A welded member's end this far from its joint node gets a rigid offset [m].
const OFFSET_MIN = 0.0005;

/** IFC has Z up, the model Y: a quarter turn about X keeps the axes right-handed. */
const toModelAxes = (p: V3): V3 => [p[0], p[2], -p[1]];

const round = (v: number) => Math.round(v * 1e5) / 1e5 + 0;

/**
 * Bars that lie wholly inside another bar of the same profile, on its axis:
 * the same steel drawn again (a design option or a phase left in the file),
 * which would count its weight and stiffness twice.
 */
function insideAnother(
  list: { m: IfcLinearMember; a: V3; b: V3 }[],
): Set<number> {
  const CELL = 0.01;
  const lines = list.map((x) => {
    const d = unit(sub(x.b, x.a));
    // The point of the bar's line nearest the origin: one point per line.
    const foot = sub(x.a, scale(d, dot(x.a, d)));
    return {
      d,
      len: length(sub(x.b, x.a)),
      cell: foot.map((v) => Math.floor(v / CELL)),
    };
  });
  const grid = new Map<string, number[]>();
  lines.forEach((l, i) => {
    const key = `${list[i]!.m.profileKey}|${l.cell.join(",")}`;
    const held = grid.get(key);
    if (held) held.push(i);
    else grid.set(key, [i]);
  });
  const inside = new Set<number>();
  lines.forEach((l, i) => {
    const x = list[i]!;
    const within = (j: number): boolean => {
      const y = list[j]!;
      const L = lines[j]!;
      // Of two alike the first stays.
      if (j === i || L.len < l.len - SAME_AXIS) return false;
      if (L.len <= l.len + SAME_AXIS && j > i) return false;
      return [x.a, x.b].every((p) => {
        const v = sub(p, y.a);
        const t = dot(v, L.d);
        return (
          t >= -SAME_AXIS &&
          t <= L.len + SAME_AXIS &&
          length(sub(v, scale(L.d, t))) <= SAME_AXIS
        );
      });
    };
    for (let dx = -1; dx <= 1; dx++)
      for (let dy = -1; dy <= 1; dy++)
        for (let dz = -1; dz <= 1; dz++) {
          const near = grid.get(
            `${x.m.profileKey}|${l.cell[0]! + dx},${l.cell[1]! + dy},${l.cell[2]! + dz}`,
          );
          if (near?.some(within)) inside.add(i);
        }
  });
  return inside;
}

function roleOf(m: IfcLinearMember, dir: V3): Role {
  const rise = Math.abs(dir[1]);
  if (m.ifcClass === "IfcColumn" || rise > 0.985) return "Column";
  const type = (m.predefinedType ?? "").toUpperCase();
  if (type === "BRACE") return "Brace";
  // Between 25° and 80° from level: a diagonal, unless the file says otherwise.
  const diagonal = rise > 0.42 && rise <= 0.985;
  const named = /brac|verband|schoor|diagonal|strebe/i.test(m.name);
  if (m.ifcClass === "IfcMember" && (named || (diagonal && !type)))
    return "Brace";
  if (diagonal && named) return "Brace";
  return "Beam";
}

interface Piece {
  bar: number;
  a: number;
  b: number;
  /** Where its start is in its bar's chain. */
  k: number;
}

/** Each node's part: the nodes that pieces (and the extra pairs) hold together. */
function partsOf(
  pieces: Piece[],
  pairs: [number, number][] = [],
): Map<number, number> {
  const root = new Map<number, number>();
  const find = (k: number): number => {
    let r = k;
    while ((root.get(r) ?? r) !== r) r = root.get(r)!;
    return r;
  };
  for (const [a, b] of [
    ...pieces.map((p): [number, number] => [p.a, p.b]),
    ...pairs,
  ])
    root.set(find(b), find(a));
  const out = new Map<number, number>();
  for (const p of pieces) for (const k of [p.a, p.b]) out.set(k, find(k));
  for (const pair of pairs) for (const k of pair) out.set(k, find(k));
  return out;
}

/**
 * Rigid members for the links that join separate parts of the model: in each
 * part a link touches, it is joined to the member it touches most, and the
 * part with the most pieces is the one the others are joined to. Returns the
 * stations to cut the bars at, as taps, and how to join them once cut.
 */
function planLinks(
  extract: IfcExtract,
  bars: Bar[],
  barOf: Map<string, number>,
  topology: Topology,
  pieces: Piece[],
  toModel: (p: V3) => V3,
): { link: number; ends: { bar: number; tap: number }[] }[] {
  const part = partsOf(pieces);
  const size = new Map<number, number>();
  for (const p of pieces)
    size.set(part.get(p.a)!, (size.get(part.get(p.a)!) ?? 0) + 1);
  const plan: { link: number; ends: { bar: number; tap: number }[] }[] = [];
  (extract.links ?? []).forEach((link, index) => {
    const best = new Map<number, { bar: number; t: number; weight: number }>();
    for (const end of link.ends) {
      const bar = barOf.get(end.guid);
      if (bar === undefined) continue;
      const chain = topology.chains[bar]!;
      const r = chain.length ? part.get(chain[0]!) : undefined;
      if (r === undefined) continue;
      const { a, b } = bars[bar]!;
      const l = length(sub(b, a));
      const t = Math.max(
        0,
        Math.min(l, dot(sub(toModel(end.at), a), unit(sub(b, a)))),
      );
      const held = best.get(r);
      if (!held || end.weight > held.weight)
        best.set(r, { bar, t, weight: end.weight });
    }
    if (best.size < 2) return;
    const ends = [...best]
      .sort((p, q) => (size.get(q[0]) ?? 0) - (size.get(p[0]) ?? 0))
      .map(([, e]) => {
        const taps = (bars[e.bar]!.taps ??= []);
        taps.push(e.t);
        return { bar: e.bar, tap: taps.length - 1 };
      });
    plan.push({ link: index, ends });
  });
  return plan;
}

/** A stand-in material this far off the file's own density is another material. */
const DENSITY_TOLERANCE = 0.25;

export function toAnalysisModel(
  extract: IfcExtract,
  partial: Partial<ImportOptions>,
  lookup: CatalogueLookup,
  projectName = "",
): { model: Doc; report: ImportReport } {
  const o: ImportOptions = { ...DEFAULT_IMPORT_OPTIONS, ...partial };

  const found = { IfcBeam: 0, IfcColumn: 0, IfcMember: 0 };
  const onStorey = new Map<string, number>();
  for (const m of extract.members) {
    found[m.ifcClass]++;
    if (m.storey != null)
      onStorey.set(m.storey, (onStorey.get(m.storey) ?? 0) + 1);
  }

  // ── sections, per profile ──
  const usedBy = new Map<string, number>();
  for (const m of extract.members)
    usedBy.set(m.profileKey, (usedBy.get(m.profileKey) ?? 0) + 1);
  const resolved = new Map<string, ResolvedSection>();
  for (const [key, profile] of Object.entries(extract.profiles))
    resolved.set(key, resolveSection(profile, lookup, o.profileOverrides[key]));

  // ── which bars come in ──
  let tooShort = 0;
  let withoutSection = 0;
  let duplicates = 0;
  const seen = new Set<string>();
  let kept: { m: IfcLinearMember; a: V3; b: V3; depth: V3; role: Role }[] = [];
  for (const m of extract.members) {
    if (o.excludeClasses.includes(m.ifcClass)) continue;
    if (m.storey != null && o.excludeStoreys.includes(m.storey)) continue;
    const section = resolved.get(m.profileKey);
    if (
      !section ||
      section.source === "unmatched" ||
      o.excludeProfiles.includes(m.profileKey)
    ) {
      withoutSection++;
      continue;
    }
    const a = toModelAxes(m.start);
    let b = toModelAxes(m.end);
    if (length(sub(b, a)) < o.minLength) {
      tooShort++;
      continue;
    }
    if (
      Math.hypot(b[0] - a[0], b[2] - a[2]) <= PLUMB_TOL &&
      Math.abs(b[1] - a[1]) > 0
    )
      b = [a[0], b[1], a[2]];
    const ends = [a, b]
      .map((p) => p.map((v) => Math.round(v * 1000)).join(","))
      .sort()
      .join("|");
    if (seen.has(`${ends}|${m.profileKey}`)) {
      duplicates++;
      continue;
    }
    seen.add(`${ends}|${m.profileKey}`);
    kept.push({
      m,
      a,
      b,
      depth: toModelAxes(m.depthDir),
      role: roleOf(m, unit(sub(b, a))),
    });
  }

  // ── origin: a file can sit at map coordinates, kilometres from zero ──
  const originShift: V3 = [0, 0, 0];
  if (kept.length) {
    for (let k = 0; k < 3; k++)
      originShift[k] = kept.reduce(
        (least, x) => Math.min(least, x.a[k]!, x.b[k]!),
        Infinity,
      );
    for (const x of kept) {
      x.a = sub(x.a, originShift);
      x.b = sub(x.b, originShift);
    }
    const again = insideAnother(kept);
    duplicates += again.size;
    kept = kept.filter((_, i) => !again.has(i));
  }

  // ── joints ──
  const barOf = new Map(kept.map((x, i) => [x.m.guid, i]));
  const bars: Bar[] = kept.map((x) => {
    const section = resolved.get(x.m.profileKey)!;
    const anchors = x.m.joints?.map((j): Anchor | null => {
      const bar = j ? barOf.get(j.guid) : undefined;
      return j && bar !== undefined
        ? { bar, at: sub(toModelAxes(j.at), originShift) }
        : null;
    });
    return {
      a: x.a,
      b: x.b,
      size: section.size,
      rank: x.role === "Column" ? 0 : x.role === "Beam" ? 1 : 2,
      stiffness: section.stiffness,
      axial: x.role === "Brace" && o.braces === "truss",
      ...(anchors ? { anchors: [anchors[0] ?? null, anchors[1] ?? null] } : {}),
    };
  });
  const connect = () =>
    connectBars(bars, {
      gap: o.gap,
      braceReach: o.braceReach,
      asDrawn: o.weldedFrame,
    });
  let topology = connect();
  // A welded member stays on its drawn line: every piece end has its own
  // point on that line, and a rigid offset spans from its joint node to that
  // point wherever the two differ.
  const workPoint = (bar: number, k: number): V3 => {
    const { a, b } = bars[bar]!;
    if (k === 0) return a;
    if (k === topology.chains[bar]!.length - 1) return b;
    return add(a, scale(unit(sub(b, a)), topology.stations[bar]![k]!));
  };
  const offsetOf = (bar: number, k: number): V3 | null => {
    if (!o.weldedFrame) return null;
    const off = sub(
      workPoint(bar, k),
      topology.nodes[topology.chains[bar]![k]!]!,
    );
    return length(off) > OFFSET_MIN ? off : null;
  };
  const buildPieces = () => {
    const out: Piece[] = [];
    topology.chains.forEach((chain, bar) => {
      for (let k = 0; k + 1 < chain.length; k++) {
        const a = chain[k]!;
        const b = chain[k + 1]!;
        const span = o.weldedFrame
          ? sub(workPoint(bar, k + 1), workPoint(bar, k))
          : sub(topology.nodes[b]!, topology.nodes[a]!);
        if (length(span) > 1e-6) out.push({ bar, a, b, k });
      }
    });
    return out;
  };
  let pieces = buildPieces();

  // ── parts joined through links: bolted, pinned, on bearings ──
  const plan =
    o.joinThroughParts && extract.links?.length
      ? planLinks(extract, bars, barOf, topology, pieces, (p) =>
          sub(toModelAxes(p), originShift),
        )
      : [];
  if (plan.length) {
    topology = connect();
    pieces = buildPieces();
  }
  const points = topology.nodes;
  let links = plan.flatMap(({ link, ends }) => {
    const [lead, ...rest] = ends.map((e) => topology.taps[e.bar]![e.tap]!);
    return rest
      .filter(
        (k) => k !== lead && length(sub(points[k]!, points[lead!]!)) > 1e-6,
      )
      .map((k) => ({ link, a: lead!, b: k, bar: ends[0]!.bar }));
  });
  const linkPairs = () => links.map((l): [number, number] => [l.a, l.b]);
  // Links whose ends are on no piece (any more) join nothing.
  const keepLinks = () => {
    const on = new Set(pieces.flatMap((p) => [p.a, p.b]));
    links = links.filter((l) => on.has(l.a) && on.has(l.b));
  };
  keepLinks();

  // ── supports: the feet of the columns ──
  const supported = new Set<number>();
  const touching = () => {
    const at = new Map<number, Piece[]>();
    for (const p of pieces)
      for (const k of [p.a, p.b]) {
        const list = at.get(k);
        if (list) list.push(p);
        else at.set(k, [p]);
      }
    return at;
  };
  const partOf = () => partsOf(pieces, linkPairs());

  if (o.baseSupport !== "none") {
    const at = touching();
    const part = partOf();
    // A foot: the lower end of a column with nothing coming up into it from below.
    const feet: number[] = [];
    for (const p of pieces) {
      if (bars[p.bar]!.rank !== 0) continue;
      const foot = points[p.a]![1] <= points[p.b]![1] ? p.a : p.b;
      const below = at
        .get(foot)!
        .some(
          (q) =>
            points[q.a === foot ? q.b : q.a]![1] < points[foot]![1] - LEVEL_TOL,
        );
      if (!below) feet.push(foot);
    }
    const lowest = new Map<number, number>();
    for (const k of feet) {
      const r = part.get(k)!;
      lowest.set(r, Math.min(lowest.get(r) ?? Infinity, points[k]![1]));
    }
    const linked = new Set(linkPairs().flat());
    for (const k of feet) {
      // A foot higher up with a beam on it stands on that beam, not on the
      // ground; one a link holds stands on the parts the link stands for.
      // Near the base it is a footing all the same: a ground beam or a brace
      // that lands there lifts the joint to its own axis.
      const onBeam =
        linked.has(k) || at.get(k)!.some((q) => bars[q.bar]!.rank === 1);
      const atBase = points[k]![1] <= lowest.get(part.get(k)!)! + RAISED;
      if (!onBeam || atBase) supported.add(k);
    }
  }

  // ── parts that cannot be calculated ──
  let unsupported = 0;
  let looseBraces = 0;
  let supportsInLine = false;
  if (o.baseSupport !== "none") {
    const part = partOf();
    const held = new Set<number>();
    for (const k of supported) held.add(part.get(k)!);
    const floating = new Set<number>();
    for (const p of pieces) if (!held.has(part.get(p.a)!)) floating.add(p.bar);
    unsupported = floating.size;
    if (o.dropUnsupportedParts) {
      pieces = pieces.filter((p) => !floating.has(p.bar));
      keepLinks();
    }

    // A pin-ended bar with one end on nothing swings freely.
    for (;;) {
      const at = touching();
      const linked = new Set(linkPairs().flat());
      const loose = new Set<number>();
      for (const p of pieces) {
        if (!bars[p.bar]!.axial) continue;
        for (const k of [p.a, p.b])
          if (at.get(k)!.length === 1 && !supported.has(k) && !linked.has(k))
            loose.add(p.bar);
      }
      if (loose.size === 0) break;
      looseBraces += loose.size;
      pieces = pieces.filter((p) => !loose.has(p.bar));
      keepLinks();
    }

    if (o.baseSupport === "hinged") {
      const after = partOf();
      const byPart = new Map<number, V3[]>();
      for (const k of supported) {
        const r = after.get(k);
        if (r === undefined) continue;
        const list = byPart.get(r);
        if (list) list.push(points[k]!);
        else byPart.set(r, [points[k]!]);
      }
      for (const list of byPart.values()) {
        const far = list.reduce((a, b) =>
          length(sub(b, list[0]!)) > length(sub(a, list[0]!)) ? b : a,
        );
        const axis = unit(sub(far, list[0]!));
        const offLine = list.some((p) => {
          const v = sub(p, list[0]!);
          const along = v[0] * axis[0] + v[1] * axis[1] + v[2] * axis[2];
          return Math.sqrt(Math.max(0, length(v) ** 2 - along ** 2)) > 0.01;
        });
        if (!offLine) supportsInLine = true;
      }
    }
  }

  // Only bars that are still in the model: a dropped one needs no fixing.
  const inModel = new Set(pieces.map((p) => p.bar));
  const builtUpNames = [
    ...new Set(
      kept
        .filter((x, i) => x.m.builtUp && inModel.has(i))
        .map((x) => x.m.name || x.m.guid),
    ),
  ];
  const builtUp = kept.filter((x, i) => x.m.builtUp && inModel.has(i)).length;

  // ── rows ──
  const nodeId = new Map<number, number>();
  const nodes: Doc[] = [];
  const idOf = (k: number): number => {
    let id = nodeId.get(k);
    if (id === undefined) {
      id = nodes.length + 1;
      nodeId.set(k, id);
      const p = points[k]!;
      nodes.push({
        id,
        classification: "",
        X: round(p[0]),
        Y: round(p[1]),
        Z: round(p[2]),
        nodal_support: supported.has(k) ? 1 : null,
      });
    }
    return id;
  };

  const materials: (ResolvedMaterial & { id: number })[] = [];
  const materialUse = new Map<
    string,
    { raw: string | null; id: number; members: number }
  >();
  const materialId = (raw: string | null): number => {
    const key = raw ?? "";
    const known = materialUse.get(key);
    if (known) {
      known.members++;
      return known.id;
    }
    const m = resolveMaterial(raw);
    let row = materials.find((x) => x.name === m.name);
    if (!row) {
      row = { ...m, id: materials.length + 1 };
      materials.push(row);
    }
    materialUse.set(key, { raw, id: row.id, members: 1 });
    return row.id;
  };

  const sections: Doc[] = [];
  const shapePaths: Doc[] = [];
  const pathOf = new Map<string, number>();
  const sectionIds = new Map<string, number>();
  const assumedCurves = new Map<string, Set<string>>();
  const sectionId = (profileKey: string, material: number): number => {
    const key = `${profileKey}|${material}`;
    const known = sectionIds.get(key);
    if (known) return known;
    const s = resolved.get(profileKey)!;
    const id = sections.length + 1;
    if (s.geometry) {
      sections.push(namedSection(id, material, s.name, s.geometry));
    } else {
      let path = pathOf.get(profileKey);
      if (path === undefined) {
        path = shapePaths.length + 1;
        pathOf.set(profileKey, path);
        shapePaths.push({ id: path, name: s.name, shape_commands: s.commands });
      }
      const mat = materials[material - 1]!;
      const steel = isSteelLike(mat);
      const profile = steel ? (s.patch?.profile ?? null) : null;
      const curves = steel
        ? outlineCurves(profile, s.patch!, mat.yield_stress)
        : null;
      if (curves && (profile?.welded || /Hollow$/.test(profile?.kind ?? ""))) {
        const assumed = assumedCurves.get(profileKey) ?? new Set();
        assumed.add(curves.buckling_curve_z.toLowerCase());
        assumed.add(curves.buckling_curve_y.toLowerCase());
        assumedCurves.set(profileKey, assumed);
      }
      const ec3 = s.ec3 ?? curves;
      sections.push({
        id,
        name: s.name,
        material,
        ...s.patch,
        profile,
        shape_path: path,
        ...(ec3 ? { ec3 } : {}),
      });
    }
    sectionIds.set(key, id);
    return id;
  };

  const members: Doc[] = [];
  const memberSets: Doc[] = [];
  const byStorey = new Map<string, number[]>();
  const count: Record<Role, number> = { Column: 0, Beam: 0, Brace: 0 };
  const piecesOf = new Map<number, Piece[]>();
  for (const p of pieces) {
    const list = piecesOf.get(p.bar);
    if (list) list.push(p);
    else piecesOf.set(p.bar, [p]);
  }
  const sectionOfBar = new Map<number, number>();
  let offsetEnds = 0;
  let largestOffset = 0;
  const asOffset = (v: V3 | null) => {
    if (!v) return null;
    offsetEnds++;
    largestOffset = Math.max(largestOffset, length(v));
    return { X: round(v[0]), Y: round(v[1]), Z: round(v[2]) };
  };
  kept.forEach((x, bar) => {
    const own = piecesOf.get(bar);
    if (!own) return;
    const section = sectionId(x.m.profileKey, materialId(x.m.materialName));
    sectionOfBar.set(bar, section);
    const ids: number[] = [];
    for (const p of own) {
      const id = members.length + 1;
      ids.push(id);
      const along = o.weldedFrame
        ? unit(sub(x.b, x.a))
        : unit(sub(points[p.b]!, points[p.a]!));
      const startOffset = asOffset(offsetOf(bar, p.k));
      const endOffset = asOffset(offsetOf(bar, p.k + 1));
      members.push({
        ...memberRecord(id, idOf(p.a), idOf(p.b), section),
        ...(startOffset ? { start_offset: startOffset } : {}),
        ...(endOffset ? { end_offset: endOffset } : {}),
        rotation_angle: rollFor(along, x.depth),
        classification: x.role,
        member_type: bars[bar]!.axial ? "Truss" : "Normal",
      });
    }
    // One set per bar of the BIM model: that is the member a code check sees.
    memberSets.push({
      id: memberSets.length + 1,
      classification: `${x.role}s`,
      member_ids: ids,
      buckling_restraints: [],
    });
    count[x.role]++;
    if (x.m.storey != null) {
      const list = byStorey.get(x.m.storey);
      if (list) list.push(...ids);
      else byStorey.set(x.m.storey, [...ids]);
    }
  });

  // Rigid members carry no section: the engine reads the one they name only
  // for a scale, so they take their lead bar's.
  const linkRows = new Map<number, { ids: number[]; length: number }>();
  const anySection = sectionOfBar.values().next().value;
  for (const l of links) {
    const section = sectionOfBar.get(l.bar) ?? anySection;
    if (section === undefined) continue;
    const id = members.length + 1;
    members.push({
      ...memberRecord(id, idOf(l.a), idOf(l.b), section),
      classification: "Link",
      member_type: "Rigid",
    });
    const span = length(sub(points[l.b]!, points[l.a]!));
    const row = linkRows.get(l.link);
    if (row) {
      row.ids.push(id);
      row.length = Math.max(row.length, span);
    } else linkRows.set(l.link, { ids: [id], length: span });
  }

  const feet = [...nodeId.keys()].filter((k) => supported.has(k));
  const supports = feet.length;
  const ground = feet.reduce((y, k) => Math.min(y, points[k]![1]), Infinity);
  const raisedSupports = feet.filter(
    (k) => points[k]![1] > ground + RAISED,
  ).length;
  const model: Doc = {
    schema_version: 1,
    settings: {
      unit_settings: {
        system: "metric",
        lengthUnit: "m",
        forceUnit: "N",
        densityUnit: "kg/m3",
        weightUnit: "kg",
        pressureUnit: "Pa",
        temperatureUnit: "celsius",
      },
      general_info: { project_name: projectName, author: "", version: "1.0" },
    },
    model: {
      nodes,
      members,
      member_sets: memberSets,
      materials: materials.map(
        ({
          id,
          name,
          e_mod,
          g_mod,
          density,
          yield_stress,
          ultimate_stress,
          family,
          concrete,
        }) => ({
          id,
          name,
          e_mod,
          g_mod,
          density,
          yield_stress,
          ...(ultimate_stress ? { ultimate_stress } : {}),
          family,
          thermal_expansion: expansionPerCelsius({ family, name, e_mod }),
          ...(concrete ? { concrete } : {}),
        }),
      ),
      sections,
      nodal_supports: supports
        ? [support(1, FIXED, o.baseSupport === "fixed" ? FIXED : FREE)]
        : [],
      ...modelExtras(),
      shape_paths: shapePaths,
      workspace: {
        work_axes: [],
        work_planes: [],
        entity_groups: [...byStorey.entries()].map(([name, member_ids], i) => ({
          id: i + 1,
          name,
          member_ids,
        })),
      },
    },
    analysis: {
      options: {
        ...analysisOptions(),
        dimensionality: "3D",
        // By id: without it the engine makes a case of its own that no combination includes.
        enable_self_weight: true,
        self_weight_load_case_id: 1,
      },
      load_cases: [loadCase(1, PERMANENT_CASE_NAME)],
      load_combinations: defaultCombinations([1]),
      imperfection_cases: [],
      unity_checks: [],
    },
  };

  const report: ImportReport = {
    schema: extract.schema,
    found,
    members: members.length,
    nodes: nodes.length,
    supports,
    columns: count.Column,
    beams: count.Beam,
    braces: count.Brace,
    profiles: Object.values(extract.profiles).map((p) => {
      const s = resolved.get(p.key)!;
      return {
        key: p.key,
        name: p.name,
        kind: p.kind,
        h: p.h,
        b: p.b,
        source: s.source,
        sectionName: s.source === "unmatched" ? null : s.name,
        sizeDiffers: s.sizeDiffers,
        assumedCurve: [...(assumedCurves.get(p.key) ?? [])].join("/") || null,
        members: usedBy.get(p.key) ?? 0,
      };
    }),
    storeys: [...onStorey.entries()].map(([name, bars]) => ({ name, bars })),
    materials: [...materialUse.values()].map((u) => {
      const row = materials.find((x) => x.id === u.id)!;
      const otherDensity = extract.densities?.[u.raw ?? ""]?.find(
        (d) => Math.abs(row.density / d - 1) > DENSITY_TOLERANCE,
      );
      return {
        ...(otherDensity ? { otherDensity } : {}),
        name: u.raw,
        used: row.name,
        assumed: resolveMaterial(u.raw).assumed,
        members: u.members,
      };
    }),
    skipped: extract.skipped,
    tooShort,
    duplicates,
    builtUp,
    builtUpNames,
    withoutSection,
    // Welded, an end keeps its place through its offset: only what the
    // offsets do not cover moved.
    movedEnds: o.weldedFrame ? 0 : topology.movedEnds,
    largestMove: o.weldedFrame ? 0 : topology.largestMove,
    offsetEnds,
    largestOffset,
    unsupported,
    unsupportedDropped: o.dropUnsupportedParts,
    looseBraces,
    links: [...linkRows].map(([link, row]) => ({
      parts: extract.links![link]!.parts,
      members: row.ids,
      length: row.length,
    })),
    raisedSupports,
    supportsInLine,
    originShift,
    hasStructuralAnalysisModel: extract.hasStructuralAnalysisModel,
  };

  return { model, report };
}
