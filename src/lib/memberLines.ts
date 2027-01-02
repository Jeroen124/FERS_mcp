import type FERS from "~/types/extendedFERS";
import { chordOf, distance, looseEnds, onOneLine } from "./geometry";
import { getMembers, getNodes, memberIndex } from "./modelTree";

/**
 * Whether a line of members has an end without a support or another member. Of a set
 * like that the solver counts no support on its way, unless the set names it.
 */
export function freeEndsIn(data: FERS) {
  const { at, endsOf } = linesOf(data);
  const meeting = new Map<number, number>();
  for (const { start_node_id, end_node_id } of getMembers(data))
    for (const node of [start_node_id, end_node_id])
      meeting.set(node, (meeting.get(node) ?? 0) + 1);
  return (ids: number[]) =>
    looseEnds(endsOf(ids)).some(
      (node) => meeting.get(node) === 1 && at(node)?.nodal_support == null,
    );
}

/** Members as the lines between their nodes. */
export function linesOf(data: FERS, members = memberIndex(data)) {
  const nodes = new Map(getNodes(data).map((n) => [n.id, n]));
  const at = (node: number) => nodes.get(node) ?? null;
  const endsOf = (ids: number[]) =>
    ids.flatMap((id) => {
      const m = members.get(id);
      return m ? [[m.start_node_id, m.end_node_id] as const] : [];
    });
  /**
   * In parts that hang together by their nodes, each in the order of `ids`. Where
   * a member `ends` at a node, on its way to another one, it hangs on nothing.
   */
  const partsOf = (
    ids: number[],
    ends: (at: number, to: number) => boolean = () => false,
  ): number[][] => {
    const meetsAt = new Map(
      ids.map((id) => {
        const [[a, b] = [NaN, NaN]] = endsOf([id]);
        return [id, [...(ends(a, b) ? [] : [a]), ...(ends(b, a) ? [] : [b])]];
      }),
    );
    const meetAt = new Map<number, number[]>();
    for (const [id, nodes] of meetsAt)
      for (const node of nodes)
        meetAt.set(node, [...(meetAt.get(node) ?? []), id]);
    const place = new Map(ids.map((id, i) => [id, i]));
    const left = new Set(ids);
    return ids.flatMap((id) => {
      if (!left.delete(id)) return [];
      const part = [id];
      // It grows while it is gone through.
      for (const one of part)
        for (const node of meetsAt.get(one)!)
          part.push(...meetAt.get(node)!.filter((other) => left.delete(other)));
      return [part.sort((a, b) => place.get(a)! - place.get(b)!)];
    });
  };
  return {
    at,
    endsOf,
    partsOf,
    /** As the solver asks it of a member set, which it then takes for one beam. */
    isStraight: (ids: number[]) => onOneLine(endsOf(ids), at),
    /** From one end to the other. */
    lengthOf: (ids: number[]) => {
      const ends = chordOf(endsOf(ids), at);
      return ends ? distance(...ends) : 0;
    },
  };
}
