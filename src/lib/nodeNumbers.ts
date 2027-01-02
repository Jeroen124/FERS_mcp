/**
 * Node numbers. The solver takes a model only when its nodes are numbered
 * 1, 2, 3 and on, without a gap, so an edit that takes a node away moves the
 * numbers after it, and everything that names a node has to move along.
 */
import type FERS from "~/types/extendedFERS";
import type { LoadCase, Node, PlateElement, PlateSurface } from "~/types";
import {
  connectedNodeIds,
  getLoadCases,
  getMembers,
  getMemberSets,
  getNodes,
  getPlateElements,
  getPlateSurfaces,
  withAnalysis,
  withModel,
} from "./modelTree";
import { inRow, rowIdOf } from "./loadRowIds";
import { mapDimensions } from "./placedDimensions";
import { withoutTargets } from "./temperatureLoads";

/** What a node is called from now on; null when it is gone. */
export type NumberOf = (id: number) => number | null;

/** Rows that each hang on one node: they follow it, and go when it goes. */
function onNodes<T extends object, K extends keyof T>(
  rows: T[],
  key: K,
  numberOf: NumberOf,
): T[] {
  return rows.flatMap((row) => {
    const id = numberOf(row[key] as number);
    return id === null ? [] : [inRow({ ...row, [key]: id }, rowIdOf(row))];
  });
}

/** A list of nodes; two that became one node are listed once. */
const nodeList = (ids: Iterable<number>, numberOf: NumberOf): number[] => [
  ...new Set(Array.from(ids, numberOf).filter((id) => id !== null)),
];

/** An outline loses a corner that is gone; under three corners it is none. */
function surfaceOnNodes(
  surface: PlateSurface,
  numberOf: NumberOf,
): PlateSurface | null {
  const boundary = nodeList(surface.boundary_node_ids ?? [], numberOf);
  if (boundary.length < 3) return null;
  return {
    ...surface,
    boundary_node_ids: boundary,
    ...(surface.openings && {
      openings: surface.openings
        .map((o) => ({
          ...o,
          boundary_node_ids: nodeList(o.boundary_node_ids ?? [], numberOf),
        }))
        .filter((o) => o.boundary_node_ids.length >= 3),
    }),
  };
}

/** A plate element goes with any of its nodes, as a member does. */
function elementOnNodes(
  element: PlateElement,
  numberOf: NumberOf,
): PlateElement | null {
  const corners = Array.from(element.node_ids ?? []);
  const node_ids = nodeList(corners, numberOf);
  return corners.some((id) => numberOf(id) === null) || node_ids.length < 3
    ? null
    : { ...element, node_ids };
}

/**
 * The model with every reference to a node carried over to `numberOf`: a load,
 * a mass, a restraint or a plate on a node that is gone goes with it. The
 * nodes themselves, and the members on a node that goes, are the caller's.
 * The plates in `alsoGone` go too.
 */
export function mapNodeNumbers(
  data: FERS,
  numberOf: NumberOf,
  alsoGone: { surfaces?: Set<number>; elements?: Set<number> } = {},
): FERS {
  const { nodal_masses, workspace } = data.model;

  const surfaces = getPlateSurfaces(data)
    .filter((s) => !alsoGone.surfaces?.has(s.id))
    .map((s) => surfaceOnNodes(s, numberOf))
    .filter((s) => s !== null);
  const surfaceIds = new Set(surfaces.map((s) => s.id));
  const goneSurfaces = new Set(
    getPlateSurfaces(data)
      .map((s) => s.id)
      .filter((id) => !surfaceIds.has(id)),
  );
  const elements = getPlateElements(data)
    .filter(
      (e) =>
        !goneSurfaces.has(e.source_surface_id ?? NaN) &&
        !alsoGone.elements?.has(e.id),
    )
    .map((e) => elementOnNodes(e, numberOf))
    .filter((e) => e !== null);
  const elementIds = new Set(elements.map((e) => e.id));
  const goneElements = new Set(
    getPlateElements(data)
      .map((e) => e.id)
      .filter((id) => !elementIds.has(id)),
  );
  const elementsLeft = (ids: number[]) =>
    ids.filter((id) => !goneElements.has(id));

  const loadCase = (lc: LoadCase): LoadCase => ({
    ...lc,
    ...(lc.nodal_loads && {
      nodal_loads: onNodes(lc.nodal_loads, "node", numberOf),
    }),
    ...(lc.nodal_moments && {
      nodal_moments: onNodes(lc.nodal_moments, "node", numberOf),
    }),
    ...(lc.plate_pressures && {
      plate_pressures: lc.plate_pressures.filter(({ target }) =>
        target.kind === "Surface"
          ? !goneSurfaces.has(target.surface_id)
          : !goneElements.has(target.plate_element_id),
      ),
    }),
    ...(lc.temperature_loads && {
      temperature_loads: withoutTargets(lc.temperature_loads, {
        surfaces: goneSurfaces,
        elements: goneElements,
      }),
    }),
  });

  const requests = data.analysis.options?.result_requests;
  const history = data.analysis.time_history;

  const mapped = withAnalysis(
    withModel(data, {
      members: getMembers(data).map((m) => ({
        ...m,
        start_node_id: numberOf(m.start_node_id) ?? m.start_node_id,
        end_node_id: numberOf(m.end_node_id) ?? m.end_node_id,
        ...(m.reference_node != null && {
          reference_node: numberOf(m.reference_node),
        }),
      })),
      member_sets: getMemberSets(data).map((set) => ({
        ...set,
        // A list left empty is reported by validation rather than silently
        // widened to every node.
        ...(set.scissor_hinge_nodes && {
          scissor_hinge_nodes: nodeList(set.scissor_hinge_nodes, numberOf),
        }),
        ...(set.buckling_restraints && {
          buckling_restraints: onNodes(
            set.buckling_restraints,
            "node_id",
            numberOf,
          ),
        }),
      })),
      ...(nodal_masses && {
        nodal_masses: onNodes(nodal_masses, "node", numberOf),
      }),
      ...(data.model.plate_surfaces && {
        plate_surfaces: surfaces.map((s) =>
          s.generated_plate_element_ids
            ? {
                ...s,
                generated_plate_element_ids: elementsLeft(
                  s.generated_plate_element_ids,
                ),
              }
            : s,
        ),
      }),
      ...(data.model.plate_elements && { plate_elements: elements }),
      ...(workspace?.entity_groups && {
        workspace: {
          ...workspace,
          entity_groups: workspace.entity_groups.map((g) => ({
            ...g,
            ...(g.node_ids && { node_ids: nodeList(g.node_ids, numberOf) }),
            ...(g.plate_element_ids && {
              plate_element_ids: elementsLeft(g.plate_element_ids),
            }),
            ...(g.plate_surface_ids && {
              plate_surface_ids: g.plate_surface_ids.filter(
                (id) => !goneSurfaces.has(id),
              ),
            }),
          })),
        },
      }),
    }),
    {
      ...(data.analysis.load_cases && {
        load_cases: data.analysis.load_cases.map(loadCase),
      }),
      ...(requests && {
        options: {
          ...data.analysis.options,
          // The solver refuses a request for no node at all.
          result_requests: requests.flatMap((r) => {
            if (r.nodes?.type !== "Nodes") return [r];
            const ids = nodeList(r.nodes.ids, numberOf);
            return ids.length ? [{ ...r, nodes: { ...r.nodes, ids } }] : [];
          }),
        },
      }),
      ...(history?.history_nodes && {
        time_history: {
          ...history,
          history_nodes: nodeList(history.history_nodes, numberOf),
        },
      }),
    },
  );
  return mapDimensions(mapped, numberOf);
}

/**
 * The model with its nodes numbered 1 to n, in the order they had. The same
 * object when they already are, or while a member, a plate or a load names a
 * node that is not there: the solver reports that one by its number, and
 * closed up, the number would be another node's.
 */
export function closeNodeGaps(data: FERS): FERS {
  const nodes = getNodes(data);
  // Every edit passes here, and nearly every model lists its nodes in order.
  if (nodes.every((n, i) => n.id === i + 1)) return data;
  const ids = [...new Set(nodes.map((n) => n.id))].sort((a, b) => a - b);
  if (ids.every((id, i) => id === i + 1)) return data;

  const numbers = new Map(ids.map((id, i) => [id, i + 1]));
  const loaded = getLoadCases(data).flatMap((lc) =>
    [...(lc.nodal_loads ?? []), ...(lc.nodal_moments ?? [])].map((l) => l.node),
  );
  if ([...connectedNodeIds(data), ...loaded].some((id) => !numbers.has(id))) {
    return data;
  }
  const next = mapNodeNumbers(data, (id) => numbers.get(id) ?? null);
  return {
    ...withModel(next, {
      nodes: nodes.map((n) => ({ ...n, id: numbers.get(n.id)! })),
    }),
    // Results name nodes by number too, and a new calculation gives them.
    ...(data.results && { results: undefined }),
  };
}

/** By the nodes after an edit: those before it, and old number to new. */
const noted = new WeakMap<
  Node[],
  { was: Node[]; numbers: Map<number, number> }
>();

/**
 * For movedNodeNumbers, from an edit that moves nodes as well as their numbers:
 * nothing in the two models says which is which then. Lowest old number first.
 */
export function noteNodeNumbers(
  before: FERS,
  after: FERS,
  numbers: Map<number, number>,
): void {
  noted.set(getNodes(after), { was: getNodes(before), numbers });
}

/**
 * For what lives outside the model and names nodes by number (a selection, the
 * results on screen): old number to new, when an edit, its undo or its redo
 * moved the numbers; null when every node kept its own.
 *
 * Read off the two models, so whatever made the change is covered: the nodes
 * in both keep their order, and are not all under the number they had. An edit
 * that takes some away or adds some leaves the others in place; one that does
 * neither can move them, and close a gap that was there from before. One that
 * does it all at once notes the numbers itself.
 */
export function movedNodeNumbers(
  before: FERS,
  after: FERS,
): Map<number, number> | null {
  const was = getNodes(before);
  const is = getNodes(after);
  if (was === is) return null;

  const done = noted.get(is);
  if (done?.was === was) return done.numbers;
  const undone = noted.get(was);
  if (undone?.was === is) {
    // Of nodes that became one, the lowest number is the one that stayed.
    return new Map(
      [...undone.numbers].reverse().map(([old, now]) => [now, old]),
    );
  }

  if (was.length === is.length) {
    const inUse = new Set(is.map((n) => n.id));
    return was.every((n) => inUse.has(n.id))
      ? null
      : new Map(was.map((n, i) => [n.id, is[i]!.id]));
  }

  const [fewer, more] = was.length < is.length ? [was, is] : [is, was];
  const numbers = new Map<number, number>();
  let found = 0;
  for (const node of more) {
    const twin = fewer[found];
    if (!twin) break;
    if (twin.X !== node.X || twin.Y !== node.Y || twin.Z !== node.Z) continue;
    if (more === was) numbers.set(node.id, twin.id);
    else numbers.set(twin.id, node.id);
    found += 1;
  }
  // Not the same nodes: another model.
  if (found < fewer.length) return null;
  return [...numbers].some(([old, now]) => old !== now) ? numbers : null;
}
