// The wind and snow load cases of a hall: the zones of EN 1991-1-4 §7.2 and
// EN 1991-1-3 §5.3 on its walls and roof, brought to the members that carry them.

import {
  EN_TERRAINS,
  FLAT_BELOW,
  FLAT_ROOF,
  FRICTION,
  gableAcross,
  gableAlong,
  INSIDE_PRESSURES,
  NL_TERRAINS,
  NL_WIND_SPEEDS,
  peakPressure,
  SIDE_WALL,
  snowShape,
  windwardLeeward,
  type EnTerrain,
  type LoadAnnex,
  type NlTerrain,
  type NlWindArea,
  type PeakPressure,
} from "~/lib/hallLoads/codes";
import {
  roofAt,
  stretches,
  type Hall,
  type Line,
  type Piece,
  type Range,
  type Vec,
} from "~/lib/hallLoads/hall";

export type WindSite =
  | { annex: "NL"; area: NlWindArea; terrain: NlTerrain }
  /** v_b in m/s: v_b,0 times the direction and the season factor. */
  | { annex: "EN"; speed: number; terrain: EnTerrain }
  /** q_p at the height of the ridge, N/m². */
  | { annex: LoadAnnex; pressure: number };

/** Part of a wall or a roof under one pressure: u runs along the lines of members, v across them. */
interface Zone {
  u: Range;
  v: Range;
  /** N per m² of the wall or the roof, on x, y and z. */
  force: Vec;
}

/** A line load on part of a member, N/m on x, y and z. */
export interface MemberPart {
  member: number;
  /** From 0 at its start to 1 at its end. */
  from: number;
  to: number;
  start: Vec;
  end: Vec;
}

export interface HallCase {
  name: string;
  action: "Wind" | "Snow";
  members: MemberPart[];
  nodes: { node: number; force: Vec }[];
  /** All of it, N. */
  total: Vec;
  /** The part of it that goes into the ground without touching the model. */
  ground: Vec;
}

const NONE: Vec = [0, 0, 0];
const plus = (a: Vec, b: Vec): Vec => [a[0] + b[0], a[1] + b[1], a[2] + b[2]];
const times = (a: Vec, f: number): Vec => [a[0] * f, a[1] * f, a[2] * f];
const size = (a: Vec) => Math.hypot(...a);
const overlap = (a: readonly number[], b: readonly number[]) =>
  Math.max(0, Math.min(a[1]!, b[1]!) - Math.max(a[0]!, b[0]!));

/** Each line carries half-way to the lines beside it, the outer ones to the edge. */
export function strips(lines: { at: number }[], edge: number): Range[] {
  return lines.map((line, i) => [
    i > 0 ? (lines[i - 1]!.at + line.at) / 2 : 0,
    i < lines.length - 1 ? (line.at + lines[i + 1]!.at) / 2 : edge,
  ]);
}

/** How much of v lies inside the wall at u, for a wall that is not a rectangle. */
type Outline = {
  within: (u: number, v: Readonly<Range>) => number;
  /** Where its edge crosses a line of constant v. */
  edgeAt: (v: number) => number;
};

const RECTANGLE: Outline = {
  within: (_, v) => v[1] - v[0],
  edgeAt: () => 0,
};

const gable = (hall: Hall): Outline => ({
  within: (u, v) => {
    if (u <= hall.eaves) return v[1] - v[0];
    if (u >= hall.ridge) return 0;
    const half =
      ((hall.ridge - u) / (hall.ridge - hall.eaves)) * (hall.width / 2);
    return overlap(v, [hall.width / 2 - half, hall.width / 2 + half]);
  },
  edgeAt: (v) => roofAt(hall, v),
});

/** N/m along u on the lines of `strip`, straight between the stations. */
function along(
  zones: Zone[],
  strip: Range,
  span: Readonly<Range>,
  outline: Outline,
  extra: number[] = [],
): { u: Range; q: [Vec, Vec] }[] {
  const cut = zones.flatMap((zone): (Zone & { v: Range })[] => {
    const v: Range = [
      Math.max(zone.v[0], strip[0]),
      Math.min(zone.v[1], strip[1]),
    ];
    return v[1] - v[0] > 1e-9 ? [{ ...zone, v }] : [];
  });
  const stations = [
    ...span,
    ...extra,
    ...cut.flatMap(({ u, v }) => [...u, ...v.map(outline.edgeAt)]),
  ]
    .filter((u) => u >= span[0] && u <= span[1])
    .sort((a, b) => a - b)
    .filter((u, i, all) => i === 0 || u - all[i - 1]! > 1e-9);
  return stations.slice(1).map((to, i) => {
    const from = stations[i]!;
    const middle = (from + to) / 2;
    const there = cut.filter(({ u }) => u[0] < middle && middle < u[1]);
    const at = (u: number) =>
      there.reduce(
        (sum, z) => plus(sum, times(z.force, outline.within(u, z.v))),
        NONE,
      );
    return { u: [from, to], q: [at(from), at(to)] };
  });
}

type Shares = { node: number; share: number }[];

/** The nodes on either side of a place along a line, the nearer one with the larger share. */
function beside({ nodes }: Line, u: number): Shares {
  const low = nodes.filter((n) => n.at < u).at(-1);
  const high = nodes.find((n) => n.at >= u);
  if (!low || !high) return [{ node: (low ?? high)!.id, share: 1 }];
  const share = (u - low.at) / (high.at - low.at);
  return [
    { node: low.id, share: 1 - share },
    { node: high.id, share },
  ];
}

/** A post that is not in the model, and the nodes of the rafter its top stands between. */
interface AssumedPost {
  at: number;
  on: Shares;
}

class Loads {
  readonly members: MemberPart[] = [];
  private readonly forces = new Map<number, Vec>();
  private total: Vec = NONE;
  private ground: Vec = NONE;

  case(name: string, action: HallCase["action"]): HallCase {
    return {
      name,
      action,
      members: this.members,
      nodes: [...this.forces]
        .filter(([, force]) => size(force) > 1e-6)
        .map(([node, force]) => ({ node, force })),
      total: this.total,
      ground: this.ground,
    };
  }

  private push(node: number, force: Vec) {
    this.forces.set(node, plus(this.forces.get(node) ?? NONE, force));
  }

  /** The zones on a line of members, and on the nodes beside where it has none. */
  line(
    line: Line,
    strip: Range,
    zones: Zone[],
    span: Range,
    outline = RECTANGLE,
  ) {
    const covers = ({ from, to }: Piece, u: number) =>
      Math.min(from, to) < u && u < Math.max(from, to);
    const ends = line.pieces.flatMap((p) => [p.from, p.to]);
    for (const { u, q } of along(zones, strip, span, outline, ends)) {
      const middle = (u[0] + u[1]) / 2;
      const bearers = line.pieces.filter((p) => covers(p, middle));
      const force = times(plus(q[0], q[1]), (u[1] - u[0]) / 2);
      this.total = plus(this.total, force);
      if (!bearers.length) {
        this.shared(beside(line, middle), force);
        continue;
      }
      for (const piece of bearers) {
        // The engine takes no crumb below 0 or over 1.
        const share = (at: number) =>
          Math.min(
            1,
            Math.max(
              0,
              Number(((at - piece.from) / (piece.to - piece.from)).toFixed(9)),
            ),
          );
        const [start, finish] = q.map((v) => times(v, 1 / bearers.length)) as [
          Vec,
          Vec,
        ];
        const turned = piece.to < piece.from;
        this.part({
          member: piece.member,
          from: share(turned ? u[1] : u[0]),
          to: share(turned ? u[0] : u[1]),
          start: turned ? finish : start,
          end: turned ? start : finish,
        });
      }
    }
  }

  /** Two parts end to end under the same load are one. */
  private part(part: MemberPart) {
    if (size(part.start) + size(part.end) < 1e-6) return;
    const same = (a: Vec, b: Vec) => size(plus(a, times(b, -1))) < 1e-6;
    const even = (p: MemberPart) => same(p.start, p.end);
    const before = this.members.find(
      (p) =>
        p.member === part.member &&
        even(p) &&
        even(part) &&
        same(p.start, part.start) &&
        (Math.abs(p.to - part.from) < 1e-9 ||
          Math.abs(p.from - part.to) < 1e-9),
    );
    if (!before) this.members.push(part);
    else {
      before.from = Math.min(before.from, part.from);
      before.to = Math.max(before.to, part.to);
    }
  }

  /** A post from the ground to the roof, not in the model: what its top and its foot give. */
  post({ at, on }: AssumedPost, strip: Range, zones: Zone[], hall: Hall) {
    let [all, moment]: [Vec, Vec] = [NONE, NONE];
    for (const { u, q } of along(zones, strip, [0, hall.ridge], gable(hall))) {
      const step = u[1] - u[0];
      all = plus(all, times(plus(q[0], q[1]), step / 2));
      moment = plus(
        moment,
        plus(
          times(q[0], (step * (2 * u[0] + u[1])) / 6),
          times(q[1], (step * (u[0] + 2 * u[1])) / 6),
        ),
      );
    }
    this.topAndFoot(on, all, times(moment, 1 / roofAt(hall, at)));
  }

  /** Drag on the end wall in front of a post, half at its top. */
  postDrag({ on }: AssumedPost, force: Vec) {
    this.topAndFoot(on, force, times(force, 0.5));
  }

  private topAndFoot(on: Shares, all: Vec, top: Vec) {
    this.total = plus(this.total, all);
    this.ground = plus(this.ground, plus(all, times(top, -1)));
    this.shared(on, top);
  }

  private shared(on: Shares, force: Vec) {
    for (const { node, share } of on) this.push(node, times(force, share));
  }

  /** Drag from `from` to `to` along a line, on its nodes by the length each one has. */
  drag({ nodes }: Line, [from, to]: Readonly<Range>, perLength: Vec) {
    nodes.forEach((node, i) => {
      const low = i > 0 ? (nodes[i - 1]!.at + node.at) / 2 : -Infinity;
      const high =
        i < nodes.length - 1 ? (node.at + nodes[i + 1]!.at) / 2 : Infinity;
      const force = times(perLength, overlap([low, high], [from, to]));
      this.total = plus(this.total, force);
      this.push(node.id, force);
    });
  }
}

/** The wind's way: over the hall (x) or along it (z), and to the high or the low side. */
export type Way = { axis: 0 | 2; to: 1 | -1 };

export const WAYS: readonly Way[] = [
  { axis: 0, to: 1 },
  { axis: 0, to: -1 },
  { axis: 2, to: 1 },
  { axis: 2, to: -1 },
];

/** A band of the hall from `from` to `to` behind the edge the wind meets first. */
const behind = (
  to: 1 | -1,
  depth: number,
  from: number,
  until: number,
): Range => {
  const a = Math.min(from, depth);
  const b = Math.min(until, depth);
  return to > 0 ? [a, b] : [depth - b, depth - a];
};

export interface RoofSet {
  /** Of the windward and the leeward slope. */
  windward: "smallest" | "largest";
  leeward: "smallest" | "largest";
}

interface NamedZone {
  zone: string;
  cpe: number;
  /** Along s and along z. */
  s: Range;
  z: Range;
}

// A roof drawn at 5° reads as 4.9999992° once its nodes are rounded.
const isFlat = (hall: Hall) => hall.pitch < FLAT_BELOW - 0.01;

/** Zones F to J of the roof, Figures 7.6 and 7.8. */
export function roofZones(
  hall: Hall,
  annex: LoadAnnex,
  way: Way,
  set: RoofSet,
): NamedZone[] {
  const across = way.axis === 0;
  const S = hall.overRoof;
  const L = hall.length;
  const ridge = S / 2;
  const e = Math.min(across ? L : hall.width, 2 * hall.ridge);
  // The Dutch annex measures along the roof, the figures of EN 1991-1-4 on plan.
  const onSlope =
    annex === "NL" ? 1 : 1 / Math.cos((hall.pitch * Math.PI) / 180);
  const depth = across ? S : L;
  const breadth = across ? L : S;
  const k = across ? onSlope : 1;
  const corner = (e / 4) * (across ? 1 : onSlope);
  // Under a narrow, high gable e/10 passes the ridge.
  const edge = Math.min(
    (e / 10) * k,
    across && !isFlat(hall) ? ridge : Infinity,
  );
  const zone = (
    name: string,
    cpe: number,
    from: number,
    until: number,
    b: Range = [0, breadth],
  ): NamedZone => {
    const d = behind(way.to, depth, from, until);
    return { zone: name, cpe, s: across ? d : b, z: across ? b : d };
  };
  const front = (F: number, G: number) => [
    zone("F", F, 0, edge, [0, corner]),
    zone("G", G, 0, edge, [corner, breadth - corner]),
    zone("F", F, 0, edge, [breadth - corner, breadth]),
  ];
  const zones = () => {
    if (isFlat(hall)) {
      const { F, G, H, I } = FLAT_ROOF;
      return [
        ...front(F, G),
        zone("H", H, (e / 10) * k, (e / 2) * k),
        zone("I", I[set.leeward === "largest" ? 1 : 0], (e / 2) * k, depth),
      ];
    }
    if (across) {
      const table = gableAcross(hall.pitch);
      const { F, G, H } = table[set.windward];
      const { I, J } = table[set.leeward];
      return [
        ...front(F, G),
        zone("H", H, (e / 10) * k, ridge),
        zone("J", J, ridge, ridge + (e / 10) * k),
        zone("I", I, ridge + (e / 10) * k, depth),
      ];
    }
    const { F, G, H, I } = gableAlong(hall.pitch);
    return [
      ...front(F, G),
      zone("H", H, e / 10, e / 2),
      zone("I", I, e / 2, depth),
    ];
  };
  return zones().filter(({ s, z }) => s[1] - s[0] > 1e-9 && z[1] - z[0] > 1e-9);
}

/** Every pressure the roof tables give for this direction, each once. */
export function roofSets(hall: Hall, way: Way): RoofSet[] {
  const both = ["smallest", "largest"] as const;
  if (isFlat(hall)) {
    const [depth, breadth] =
      way.axis === 0 ? [hall.width, hall.length] : [hall.length, hall.width];
    // Zone I, the one with two signs, starts at e/2.
    return depth > Math.min(breadth, 2 * hall.ridge) / 2
      ? both.map((leeward) => ({ windward: "smallest", leeward }))
      : [{ windward: "smallest", leeward: "smallest" }];
  }
  if (way.axis === 2) return [{ windward: "smallest", leeward: "smallest" }];
  return both.flatMap((windward) =>
    both.map((leeward) => ({ windward, leeward })),
  );
}

export function siteOf(
  hall: Hall,
  site: WindSite,
): { pressure: number; speed?: number; steps?: PeakPressure } {
  if ("pressure" in site) return { pressure: site.pressure };
  const speed = site.annex === "NL" ? NL_WIND_SPEEDS[site.area] : site.speed;
  const terrain =
    site.annex === "NL" ? NL_TERRAINS[site.terrain] : EN_TERRAINS[site.terrain];
  const steps = peakPressure(speed, terrain, hall.ridge);
  return { pressure: steps.pressure, speed, steps };
}

const slopeNormal = (hall: Hall, low: boolean): Vec => {
  const angle = (hall.pitch * Math.PI) / 180;
  return [(low ? 1 : -1) * Math.sin(angle), -Math.cos(angle), 0];
};

/** Roof zones as loads: cut at the ridge, with u along the rafters or the purlins. */
function onRoof(
  hall: Hall,
  zones: {
    s: Range;
    z: Range;
    force: (low: boolean) => Vec;
  }[],
): Zone[] {
  const ridge = hall.overRoof / 2;
  return zones.flatMap(({ s, z, force }) =>
    [true, false].flatMap((low) => {
      const part: Range = low
        ? [s[0], Math.min(s[1], ridge)]
        : [Math.max(s[0], ridge), s[1]];
      if (part[1] - part[0] < 1e-9) return [];
      return hall.roofOn === "rafters"
        ? [{ u: part, v: z, force: force(low) }]
        : [{ u: z, v: part, force: force(low) }];
    }),
  );
}

/** Where a line of the roof stops, those beside it carry its strip. */
function putOnRoof(hall: Hall, loads: Loads, zones: Zone[]) {
  const onPurlins = hall.roofOn === "purlins";
  const end = onPurlins ? hall.length : hall.overRoof;
  for (const { span, there } of stretches(hall.roof, end)) {
    const parts = onPurlins
      ? strips(there, hall.overRoof)
      : frameStrips(hall, there);
    there.forEach((line, i) => loads.line(line, parts[i]!, zones, span));
  }
}

const frameStrips = (hall: Hall, lines: Line[]): Range[] =>
  hall.single
    ? lines.map(() => [hall.single!.from, hall.single!.to])
    : strips(lines, hall.length);

export function windCase(
  hall: Hall,
  annex: LoadAnnex,
  pressure: number,
  way: Way,
  set: RoofSet,
  inside: number,
  name = "",
): HallCase {
  const loads = new Loads();
  const across = way.axis === 0;
  const [depth, breadth] = across
    ? [hall.width, hall.length]
    : [hall.length, hall.width];
  const net = (cpe: number, normal: Vec) =>
    times(normal, pressure * (cpe - inside));

  const { facing, along: bands } = wallZones(hall, annex, way);
  const wall = (blownAlong: boolean, low: boolean, top: number, normal: Vec) =>
    (blownAlong
      ? bands
      : [
          {
            cpe: facing[low === way.to > 0 ? "D" : "E"],
            v: [0, breadth] as Range,
          },
        ]
    ).map(({ cpe, v }): Zone => ({ u: [0, top], v, force: net(cpe, normal) }));

  const drag = dragged(hall, way);
  const dragForce = [0, 0, 0] as Vec;
  dragForce[way.axis] = way.to * pressure * FRICTION;

  for (const low of [true, false]) {
    const columns = hall.sides[low ? 0 : 1];
    const parts = frameStrips(hall, columns);
    const zones = wall(!across, low, hall.eaves, [low ? 1 : -1, 0, 0]);
    columns.forEach((line, i) => {
      loads.line(line, parts[i]!, zones, [0, hall.eaves]);
      if (drag && !across && !hall.single)
        loads.drag(
          line,
          [0, hall.eaves],
          times(
            dragForce,
            overlap(parts[i]!, behind(way.to, depth, drag, depth)),
          ),
        );
    });
    if (!hall.single)
      endWall(
        hall,
        loads,
        low,
        wall(across, low, hall.ridge, [0, 0, low ? 1 : -1]),
        drag && across ? behind(way.to, depth, drag, depth) : null,
        dragForce,
      );
  }

  putOnRoof(
    hall,
    loads,
    onRoof(
      hall,
      roofZones(hall, annex, way, set).map(({ s, z, cpe }) => ({
        s,
        z,
        force: (low) => net(cpe, slopeNormal(hall, low)),
      })),
    ),
  );
  if (drag && (across || !hall.single)) {
    const parts = frameStrips(hall, hall.frames);
    hall.frames.forEach((line, i) => {
      const [run, width]: [Range, number] = across
        ? [
            behind(way.to, hall.overRoof, drag, hall.overRoof),
            parts[i]![1] - parts[i]![0],
          ]
        : [
            [0, hall.overRoof],
            overlap(parts[i]!, behind(way.to, depth, drag, depth)),
          ];
      loads.drag(line, run, times(dragForce, width));
    });
  }
  return loads.case(name, "Wind");
}

/** The walls' coefficients, Figure 7.5, those of the walls along the wind with their place. */
export function wallZones(hall: Hall, annex: LoadAnnex, way: Way) {
  const [depth, breadth] =
    way.axis === 0 ? [hall.width, hall.length] : [hall.length, hall.width];
  const e = Math.min(breadth, 2 * hall.ridge);
  const band = (zone: "A" | "B" | "C", from: number, until: number) => ({
    zone,
    cpe: SIDE_WALL[zone],
    v: behind(way.to, depth, from, until),
  });
  return {
    e,
    heightToDepth: hall.ridge / depth,
    facing: windwardLeeward(annex, hall.ridge / depth),
    along: [
      band("A", 0, e / 5),
      band("B", e / 5, e),
      band("C", e, depth),
    ].filter(({ v }) => v[1] - v[0] > 1e-9),
  };
}

/** The corner columns and the posts between them, or without any the posts assumed. */
function endWall(
  hall: Hall,
  loads: Loads,
  low: boolean,
  zones: Zone[],
  drag: Range | null,
  dragForce: Vec,
) {
  const lines = hall.ends[low ? 0 : 1];
  const posts = lines.length > 2 ? [] : assumedPosts(hall, low);
  const all = [...lines, ...posts].sort((a, b) => a.at - b.at);
  const parts = strips(all, hall.width);
  all.forEach((one, i) => {
    const strip = parts[i]!;
    const area =
      drag &&
      wallArea(hall, [
        Math.max(strip[0], drag[0]),
        Math.min(strip[1], drag[1]),
      ]);
    if ("on" in one) {
      loads.post(one, strip, zones, hall);
      if (area) loads.postDrag(one, times(dragForce, area));
    } else {
      loads.line(one, strip, zones, [0, hall.ridge], gable(hall));
      const top = one.nodes.at(-1)!.at;
      if (area) loads.drag(one, [0, top], times(dragForce, area / top));
    }
  });
}

/** Of an end wall between two places across it. */
function wallArea({ width, eaves, ridge }: Hall, [a, b]: Range): number {
  if (b <= a) return 0;
  // The triangle over the eaves, from a corner to x.
  const upTo = (x: number) => {
    const half = Math.min(x, width / 2);
    const rest = Math.max(0, x - width / 2);
    return (
      ((ridge - eaves) / (width / 2)) *
      (half ** 2 / 2 + (rest * (width - rest)) / 2)
    );
  };
  return (b - a) * eaves + upTo(b) - upTo(a);
}

/** How far apart the posts of an end wall are taken to stand that has none, 5 m or so. */
export const assumedPostSpacing = ({ width }: Hall): number =>
  width / Math.max(2, Math.round(width / 5));

function assumedPosts(hall: Hall, low: boolean): AssumedPost[] {
  const rafter = hall.frames.at(low ? 0 : -1)!;
  const spacing = assumedPostSpacing(hall);
  const inner = Math.round(hall.width / spacing) - 1;
  return Array.from({ length: inner }, (_, i) => {
    const at = (i + 1) * spacing;
    return { at, on: beside(rafter, (at * hall.overRoof) / hall.width) };
  });
}

/**
 * Where drag starts behind the edge the wind meets, §7.5 (3). None where the faces
 * along the wind are up to 4 times those across it, §5.3 (4).
 */
export function dragged(hall: Hall, way: Way): number | null {
  const ends = 2 * wallArea(hall, [0, hall.width]);
  const sides = 2 * hall.length * hall.eaves;
  const roof = hall.overRoof * hall.length;
  const [along, facing, breadth, depth] =
    way.axis === 0
      ? [ends + roof, sides, hall.length, hall.width]
      : [sides + roof, ends, hall.width, hall.length];
  const from = Math.min(2 * breadth, 4 * hall.ridge);
  return along > 4 * facing && from < depth ? from : null;
}

/** What tells the wind cases of one direction apart. */
export interface WindCaseKind {
  way: Way;
  set: RoofSet;
  /** 1 to 4 where the roof table gives more than one set. */
  roof: number | null;
  inside: number;
}

/** "+X", in the model's own axes. */
export function wayName({ axes }: Hall, { axis, to }: Way): string {
  return `${to > 0 ? "+" : "-"}${axis === 0 ? axes.across : axes.along}`;
}

export function windCaseKinds(hall: Hall): WindCaseKind[] {
  return WAYS.flatMap((way) => {
    const sets = roofSets(hall, way);
    return sets.flatMap((set, i) =>
      INSIDE_PRESSURES.map((inside) => ({
        way,
        set,
        roof: sets.length > 1 ? i + 1 : null,
        inside,
      })),
    );
  });
}

export function windCases(
  hall: Hall,
  annex: LoadAnnex,
  pressure: number,
): HallCase[] {
  return windCaseKinds(hall).map(({ way, set, roof, inside }) =>
    windCase(
      hall,
      annex,
      pressure,
      way,
      set,
      inside,
      [
        `Wind ${wayName(hall, way)}`,
        roof && `roof ${roof}`,
        `cpi ${inside > 0 ? "+" : ""}${inside}`,
      ]
        .filter(Boolean)
        .join(" "),
    ),
  );
}

export const hasRidge = (hall: Hall) => hall.ridge > hall.eaves + 1e-9;

/** Undrifted, and for a gable half as much on either slope, EN 1991-1-3 §5.3.3. */
export function snowCases(hall: Hall, groundSnow: number): HallCase[] {
  const full = snowShape(hall.pitch) * groundSnow;
  const plan = Math.cos((hall.pitch * Math.PI) / 180);
  const { across } = hall.axes;
  const arrangements: [string, number, number][] = [["Snow", 1, 1]];
  if (hasRidge(hall))
    arrangements.push(
      [`Snow, half on the -${across} slope`, 0.5, 1],
      [`Snow, half on the +${across} slope`, 1, 0.5],
    );
  return arrangements.map(([name, ...share]) => {
    const loads = new Loads();
    putOnRoof(
      hall,
      loads,
      onRoof(hall, [
        {
          s: [0, hall.overRoof],
          z: hall.single
            ? [hall.single.from, hall.single.to]
            : [0, hall.length],
          force: (low) => [0, -full * plan * share[low ? 0 : 1]!, 0],
        },
      ]),
    );
    return loads.case(name, "Snow");
  });
}
