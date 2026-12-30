// Members and nodes that lie on another member, in words for an agent: it sees no
// picture, and the solver says nothing about either.

import type FERS from "~/types/extendedFERS";
import { getMembers } from "./modelTree";
import { membersInOnePlace, unjoinedNodes, unjoinedPlates } from "./touching";

const NAMED = 5;
const listed = (places: string[]) =>
  places.slice(0, NAMED).join(", ") +
  (places.length > NAMED ? ` and ${places.length - NAMED} more` : "");

export function touchProblems(data: FERS): { path: string; message: string }[] {
  const pathOf = (id: number) =>
    `model.members[${getMembers(data).findIndex((m) => m.id === id)}]`;
  const problems: { path: string; message: string }[] = [];

  const unjoined = unjoinedNodes(data);
  if (unjoined.length > 0) {
    const { member, on } = unjoined[0]!;
    const stops = [
      member.start_node_id,
      ...on.map(({ node }) => node.id),
      member.end_node_id,
    ];
    const pieces = stops.slice(1).map((end, i) => `${stops[i]} to ${end}`);
    problems.push({
      path: pathOf(member.id),
      message: `Not joined where they touch: ${listed(
        unjoined.flatMap((one) =>
          one.on.map(
            ({ node }) => `node ${node.id} on member ${one.member.id}`,
          ),
        ),
      )}. A member is joined to others at its start and end node only, so no force passes at a node between its ends: a purlin in one piece over three rafters does not load the middle one. To join them, cut the member in that node (member ${member.id}: ${listed(pieces)}). Leave it if they only pass each other.`,
    });
  }

  const along = unjoinedPlates(data);
  if (along.length > 0) {
    const { member, on } = along[0]!;
    const plates = along.flatMap((one) =>
      [...new Set(one.on.map(({ node }) => node.plate))].map(
        (plate) => `member ${one.member.id} on plate surface ${plate}`,
      ),
    );
    // To nine decimals, as near as the solver wants a node to its mesh.
    const places = new Set(
      on.map(({ node: { X, Y, Z } }) =>
        JSON.stringify([X, Y, Z].map((v) => Number(v.toFixed(9)))),
      ),
    );
    problems.push({
      path: pathOf(member.id),
      message: `Not joined to the plate that they touch: ${listed(plates)}. A plate joins a member only where a node of its mesh is an end of that member, so between its ends the member carries nothing of the plate. To join them, cut the member at every node of the mesh on it (member ${member.id}: at ${listed([...places])}). Leave it if they only pass each other.`,
    });
  }

  const doubled = membersInOnePlace(data);
  if (doubled.length > 0)
    problems.push({
      path: pathOf(doubled[0]!.member),
      message: `More than one member in one place: ${listed(
        doubled.map(({ member, on }) => `member ${member} on member ${on}`),
      )}. They share the load, so each check reads too low if only one is meant. Take the extra ones out, or leave them if the structure has them.`,
    });
  return problems;
}
