/**
 * Names of load cases and load combinations. The solver keeps its results by
 * name, and the design checks look them up by it: of two combinations with one
 * name, or none, they read only one. A shed that fails at 1.35 passed at 0.18
 * that way (2026-12-26). So every one gets a name of its own.
 */

interface ResultSet {
  id: number;
  name: string;
}

interface WithResultSets {
  analysis?: {
    load_cases?: ResultSet[] | null;
    load_combinations?: ResultSet[] | null;
  } | null;
  results?: unknown;
}

/** What one without a name is called, before its id. */
const WORD = { load_cases: "Load case", load_combinations: "Combination" };
type SetKind = keyof typeof WORD;

/** The name itself, or with a number behind it while it is taken: "ULS (2)". */
export function freeName(
  name: string,
  taken: { has(name: string): boolean },
): string {
  let free = name;
  for (let n = 2; taken.has(free); n++) free = `${name} (${n})`;
  return free;
}

const isGiven = (name: unknown) => String(name ?? "").trim() !== "";
const givenOr = (name: string, kind: SetKind, id: number) =>
  isGiven(name) ? name : `${WORD[kind]} ${id}`;

/** What the one with this id is called when `name` is typed for it. */
export function ownName(
  model: WithResultSets,
  kind: SetKind,
  id: number,
  name: string,
): string {
  const others = (model.analysis?.[kind] ?? []).filter((s) => s.id !== id);
  return freeName(givenOr(name, kind, id), new Set(others.map((s) => s.name)));
}

function ownNames(sets: ResultSet[], before: ResultSet[], kind: SetKind) {
  const taken = new Set(sets.map((s) => s.name).filter(isGiven));
  if (taken.size === sets.length) return sets;

  const had = new Map(before.map((s) => [s.id, s.name]));
  const keeps = (s: ResultSet) => had.get(s.id) === s.name;
  const owner = new Map<string, ResultSet>();
  for (const s of sets) {
    const first = owner.get(s.name);
    if (!first || (!keeps(first) && keeps(s))) owner.set(s.name, s);
  }
  return sets.map((s) => {
    if (isGiven(s.name) && owner.get(s.name) === s) return s;
    const name = freeName(givenOr(s.name, kind, s.id), taken);
    taken.add(name);
    return { ...s, name };
  });
}

/**
 * The model with a name of its own for every load case and combination; the same
 * object when they have one. Of two that share a name, the one that had it in
 * the model `before` the edit keeps it, else the first.
 */
export function withOwnNames<M extends WithResultSets>(
  model: M,
  before?: M | null,
): M {
  let named = model;
  for (const kind of Object.keys(WORD) as SetKind[]) {
    const sets = model.analysis?.[kind];
    if (!sets) continue;
    const own = ownNames(sets, before?.analysis?.[kind] ?? [], kind);
    if (own === sets) continue;
    named = {
      ...named,
      analysis: { ...named.analysis, [kind]: own },
      // Results go by the old names, and may lack one of two that shared one.
      ...(model.results ? { results: undefined } : {}),
    };
  }
  return named;
}
