import type { Results, ResultsBundle, SolverMessage } from "~/types";

// Shared helpers for consuming the solver's per-result diagnostics
// (`Results.errors_and_warnings`). Each load case / load combination may carry
// `errors` (results present but not trustworthy, e.g. a second-order load that
// meets or exceeds the elastic critical load) and advisory `warnings`. Severity
// is given purely by which list a `SolverMessage` belongs to.
//
// Used by the calculate-time snackbar (index.tsx), the ResultsPanel diagnostics
// section + per-row markers, and the demo/viewerexample preview banners so they
// all read the diagnostics the same way.

/** The analyses that keep their warnings beside their result sets. */
const SHAKEN = { seismic: "Seismic", time_history: "Time history" } as const;
type Shaken = keyof typeof SHAKEN;

export type DiagnosticKind = "loadcase" | "loadcombination" | Shaken;

/** Diagnostics for a single result (load case or combination) or for a seismic or time-history analysis, with ≥1 message. */
export interface ResultDiagnostics {
  /** Bundle map key (`loadcases[key]` / `loadcombinations[key]`), or the analysis. */
  key: string;
  /** `Results.name`, falling back to the map key. */
  name: string;
  kind: DiagnosticKind;
  errors: SolverMessage[];
  warnings: SolverMessage[];
}

/** Aggregate diagnostics across an entire `ResultsBundle`. */
export interface DiagnosticsSummary {
  /** Only results with ≥1 message; results carrying errors are listed first. */
  results: ResultDiagnostics[];
  /** Total error messages across all results. */
  errorCount: number;
  /** Total warning messages across all results. */
  warningCount: number;
  /** Number of distinct results carrying ≥1 error. */
  resultsWithErrors: number;
  /** Number of distinct results carrying ≥1 warning. */
  resultsWithWarnings: number;
  /** `errorCount + warningCount > 0`. */
  hasAny: boolean;
}

/** Severity → Tailwind icon text colour (theme-independent, matches unityChecks/NavigationBar). */
export const DIAG_ICON_COLOR = {
  error: "text-red-500",
  warning: "text-amber-500",
} as const;

/** Severity → Tailwind alpha row tint (composites over the active background, light+dark safe). */
export const DIAG_ROW_TINT = {
  error: "bg-red-500/10",
  warning: "bg-amber-500/10",
} as const;

function collectFrom(
  map: { [key: string]: Results } | undefined,
  kind: DiagnosticKind,
  out: ResultDiagnostics[],
): void {
  if (!map) return;
  for (const [key, r] of Object.entries(map)) {
    const errors = r.errors_and_warnings?.errors ?? [];
    const warnings = r.errors_and_warnings?.warnings ?? [];
    if (errors.length + warnings.length === 0) continue;
    out.push({ key, name: r.name || key, kind, errors, warnings });
  }
}

/** The errors on the result sets of the seismic analysis, each message once. */
export function seismicErrors(
  bundle: ResultsBundle | null | undefined,
): SolverMessage[] {
  const { lateral_force, modal_response_spectrum } = bundle?.seismic ?? {};
  const errors = [lateral_force, modal_response_spectrum]
    .flatMap((method) => [
      ...(method?.per_direction ?? []).map((d) => d.combined),
      method?.combined,
    ])
    .flatMap((set) => set?.errors_and_warnings?.errors ?? []);
  return errors.filter(
    (e, i) => errors.findIndex((o) => o.message === e.message) === i,
  );
}

/**
 * The warnings on the seismic or the time-history analysis, without those in
 * `shown`: the engine puts some on its result sets, the load cases and the
 * combinations as well. It repeats the errors of the seismic result sets here.
 */
export function analysisWarnings(
  analysis: Shaken,
  bundle: ResultsBundle | null | undefined,
  shown: SolverMessage[] = [],
): SolverMessage[] {
  const said =
    analysis === "seismic" ? [...shown, ...seismicErrors(bundle)] : shown;
  return (bundle?.[analysis]?.warnings ?? []).filter(
    (m) => !said.some((s) => s.message === m.message),
  );
}

/**
 * Walk a bundle's load cases and combinations, its seismic and its time-history
 * analysis, and return the per-result diagnostics plus aggregate counts. Results
 * with errors are ordered first. The `warnings` of a modal or buckling analysis
 * are left out.
 */
export function collectDiagnostics(
  bundle: ResultsBundle | null | undefined,
): DiagnosticsSummary {
  const results: ResultDiagnostics[] = [];
  if (bundle) {
    collectFrom(bundle.loadcases, "loadcase", results);
    collectFrom(bundle.loadcombinations, "loadcombination", results);
    for (const kind of Object.keys(SHAKEN) as Shaken[]) {
      const errors = kind === "seismic" ? seismicErrors(bundle) : [];
      const warnings = analysisWarnings(
        kind,
        bundle,
        results.flatMap((r) => r.warnings),
      );
      if (errors.length + warnings.length > 0) {
        results.push({
          key: kind,
          name: SHAKEN[kind],
          kind,
          errors,
          warnings,
        });
      }
    }
  }
  // Errors dominate: surface results carrying errors before warning-only ones.
  results.sort(
    (a, b) => (b.errors.length > 0 ? 1 : 0) - (a.errors.length > 0 ? 1 : 0),
  );

  let errorCount = 0;
  let warningCount = 0;
  let resultsWithErrors = 0;
  let resultsWithWarnings = 0;
  for (const d of results) {
    errorCount += d.errors.length;
    warningCount += d.warnings.length;
    if (d.errors.length > 0) resultsWithErrors += 1;
    else if (d.warnings.length > 0) resultsWithWarnings += 1;
  }

  return {
    results,
    errorCount,
    warningCount,
    resultsWithErrors,
    resultsWithWarnings,
    hasAny: errorCount + warningCount > 0,
  };
}

/** Null-guarded accessor for one result's messages (panel section + per-row markers). */
export function resultMessages(r: Results | null | undefined): {
  errors: SolverMessage[];
  warnings: SolverMessage[];
  hasErrors: boolean;
  hasWarnings: boolean;
  hasAny: boolean;
} {
  const errors = r?.errors_and_warnings?.errors ?? [];
  const warnings = r?.errors_and_warnings?.warnings ?? [];
  return {
    errors,
    warnings,
    hasErrors: errors.length > 0,
    hasWarnings: warnings.length > 0,
    hasAny: errors.length + warnings.length > 0,
  };
}
