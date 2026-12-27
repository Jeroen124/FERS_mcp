// What became of a hall's wind and snow load cases since they were made.

import { HallError } from "~/lib/hallLoads/hall";
import { hallLoads, toLoadCases, type HallLoads } from "~/lib/hallLoads/model";
import { windSnowOf, type WindSnowRecord } from "~/lib/hallLoads/record";
import { getLoadCases } from "~/lib/modelTree";
import type { FERS, LoadCase } from "~/types";

const near = (a: number, b: number) =>
  Math.abs(a - b) <= 1e-6 * Math.max(1e-9, Math.abs(a), Math.abs(b));
const sameWay = (a: number[] = [], b: number[] = []) =>
  a.length === b.length && a.every((v, i) => Math.abs(v - b[i]!) < 1e-6);

export const loadsIn = (c: LoadCase): number =>
  Object.values(c).reduce<number>(
    (sum, v) => sum + (Array.isArray(v) ? v.length : 0),
    0,
  );

function sameLoads(now: LoadCase, made: LoadCase): boolean {
  const lines = now.distributed_loads ?? [];
  const nodes = now.nodal_loads ?? [];
  return (
    loadsIn(now) === loadsIn(made) &&
    lines.length === made.distributed_loads!.length &&
    made.distributed_loads!.every((a, i) => {
      const b = lines[i]!;
      return (
        a.member === b.member &&
        near(a.magnitude, b.magnitude) &&
        near(a.end_magnitude, b.end_magnitude) &&
        near(a.start_frac, b.start_frac) &&
        near(a.end_frac, b.end_frac) &&
        sameWay(a.direction as number[], b.direction as number[])
      );
    }) &&
    nodes.length === made.nodal_loads!.length &&
    made.nodal_loads!.every((a, i) => {
      const b = nodes[i]!;
      return (
        a.node === b.node &&
        near(a.magnitude, b.magnitude) &&
        sameWay(a.direction as number[], b.direction as number[])
      );
    })
  );
}

/** What the record makes of the hall as it is now; null where that is another set of cases. */
function madeOf(data: FERS, record: WindSnowRecord) {
  const { wind, ground_snow: groundSnow, hall: options } = record;
  let loads: HallLoads;
  try {
    loads = hallLoads(data, { wind, groundSnow, options });
  } catch (e) {
    if (e instanceof HallError) return null;
    throw e;
  }
  return loads.cases.length === record.load_cases.length
    ? { loads, cases: toLoadCases(data, loads, 1) }
    : null;
}

export interface MadeSince {
  record: WindSnowRecord;
  /** The hall and its loads, where they are still what the cases hold. */
  loads: HallLoads | null;
  /** The cases still there, by their place in the record. */
  there: { now: LoadCase; at: number }[];
  /** Deleted or renamed. */
  missing: string[];
  /** Holding other loads than were made, as far as that can be told. */
  changed: LoadCase[];
}

/** Null for a model whose wind and snow FERS did not make. */
export function sinceMade(data: FERS): MadeSince | null {
  const record = windSnowOf(data);
  if (!record || (!record.wind && !record.ground_snow)) return null;
  const now = new Map(getLoadCases(data).map((c) => [c.id, c]));
  const there = record.load_cases.flatMap(({ id, name }, at) => {
    const c = now.get(id);
    return c?.name === name ? [{ now: c, at }] : [];
  });
  const made = madeOf(data, record);
  const others = made
    ? there.filter((c) => !sameLoads(c.now, made.cases[c.at]!))
    : there;
  // Where every case is another the hall was changed: then their number tells.
  const byHand =
    others.length < there.length
      ? others
      : there.filter((c) => loadsIn(c.now) !== record.load_cases[c.at]!.loads);
  return {
    record,
    loads: made && !others.length ? made.loads : null,
    there,
    missing: record.load_cases
      .filter((_, at) => !there.some((c) => c.at === at))
      .map((c) => c.name),
    changed: byHand.map((c) => c.now),
  };
}
