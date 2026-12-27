// src/lib/bucklingReferences.ts
// The three ways BucklingAnalysisSettings names its reference load, as the
// Calculation settings dialog edits them. The engine takes exactly one form, in
// the precedence all_combinations > references > reference (fers.rs), and runs
// one buckling analysis per reference it resolves to.

import type { BucklingAnalysisSettings } from "~/types";

export type BucklingRef = NonNullable<BucklingAnalysisSettings["reference"]>;
export type BucklingRefMode = "one" | "several" | "all";

/** The dialog's option value for a reference: "loadcase::3", "loadcombination::7". */
export function refValue(ref: BucklingRef): string {
  return "LoadCase" in ref
    ? `loadcase::${ref.LoadCase}`
    : `loadcombination::${ref.LoadCombination}`;
}

export function refFromValue(value: string): BucklingRef | null {
  const [kind, idStr] = value.split("::");
  const id = Number(idStr);
  if (!Number.isInteger(id)) return null;
  if (kind === "loadcase") return { LoadCase: id };
  if (kind === "loadcombination") return { LoadCombination: id };
  return null;
}

interface LoadOption {
  value: string;
  label: string;
}

/**
 * `options` with those of `chosen` in front that the model no longer has. A list
 * without them shows another load as the chosen one, or none to untick.
 */
export function withGoneLoads(
  t: (key: string, fallback: string, vars?: Record<string, unknown>) => string,
  options: LoadOption[],
  chosen: string[],
): LoadOption[] {
  const gone = chosen.flatMap((value) => {
    const ref = refFromValue(value);
    if (!ref || options.some((option) => option.value === value)) return [];
    const load =
      "LoadCase" in ref ? `LC ${ref.LoadCase}` : `CO ${ref.LoadCombination}`;
    return [
      {
        value,
        label: t("topbar.loadGone", "{{load}} (no longer in the model)", {
          load,
        }),
      },
    ];
  });
  return [...gone, ...options];
}

export interface BucklingRefChoice {
  mode: BucklingRefMode;
  /** The single reference, for "one"; also the default when switching to it. */
  single: string;
  /** The ticked references, for "several". */
  several: string[];
}

/**
 * Read the reference form a model carries. `fallback` (the first load case or
 * combination) is used only where the model names no reference at all.
 */
export function readBucklingRef(
  settings: BucklingAnalysisSettings | null | undefined,
  fallback: string,
): BucklingRefChoice {
  const several = (settings?.references ?? []).map(refValue);
  const single = settings?.reference
    ? refValue(settings.reference)
    : (several[0] ?? fallback);
  if (settings?.all_combinations) return { mode: "all", single, several };
  if (several.length > 0) return { mode: "several", single, several };
  return { mode: "one", single, several };
}

/**
 * The reference fields to write: exactly one form, the others cleared, so a
 * stale `reference` cannot sit under a newer `references`. Null when the
 * choice names nothing the engine would accept.
 */
export function writeBucklingRef(
  choice: BucklingRefChoice,
  combinationCount: number,
): Pick<
  BucklingAnalysisSettings,
  "reference" | "references" | "all_combinations"
> | null {
  if (choice.mode === "all") {
    return combinationCount > 0
      ? { reference: undefined, references: undefined, all_combinations: true }
      : null;
  }
  if (choice.mode === "several") {
    const refs = choice.several
      .map(refFromValue)
      .filter((r): r is BucklingRef => r !== null);
    // The engine rejects an empty list.
    return refs.length > 0
      ? { reference: undefined, references: refs, all_combinations: undefined }
      : null;
  }
  const ref = refFromValue(choice.single);
  return ref
    ? { reference: ref, references: undefined, all_combinations: undefined }
    : null;
}
