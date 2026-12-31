import type { Member, Node } from "~/types";
import { memberLocalFrame } from "./calculator2d/memberFrame";

type Point = Record<"X" | "Y" | "Z", number>;

const endAt = (
  node: Node,
  offset: Partial<Point> | null | undefined,
): Point => ({
  X: node.X + (offset?.X ?? 0),
  Y: node.Y + (offset?.Y ?? 0),
  Z: node.Z + (offset?.Z ?? 0),
});

/** A member's local axes: `rotation_angle` turns local y towards local z. */
export function axesOf(member: Member, nodes: Map<number, Node>): number[][] {
  const a = endAt(nodes.get(member.start_node_id)!, member.start_offset);
  const b = endAt(nodes.get(member.end_node_id)!, member.end_offset);
  const frame = memberLocalFrame({
    x: b.X - a.X,
    y: b.Y - a.Y,
    z: b.Z - a.Z,
  });
  const [x, y, z] = [frame.localX, frame.localY, frame.localZ].map((v) => [
    v.x,
    v.y,
    v.z,
  ]) as [number[], number[], number[]];
  const angle = (member.rotation_angle * Math.PI) / 180;
  const [cos, sin] = [Math.cos(angle), Math.sin(angle)];
  return [
    x,
    y.map((v, i) => cos * v + sin * z[i]!),
    z.map((v, i) => cos * v - sin * y[i]!),
  ];
}

/** A direction in a member's local axes, in global ones. */
export function fromLocalAxes(
  [x, y, z]: [number, number, number],
  member: Member,
  nodes: Map<number, Node>,
): [number, number, number] {
  const axes = axesOf(member, nodes);
  const along = (i: number) =>
    x * axes[0]![i]! + y * axes[1]![i]! + z * axes[2]![i]!;
  return [along(0), along(1), along(2)];
}
