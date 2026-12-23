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

export type DiagnosticKind = "loadcase" | "loadcombination" | "seismic";

/** Diagnostics for a single result (load case or combination) or for the seismic analysis, with ≥1 message. */
export interface ResultDiagnostics {
  /** Bundle map key (`loadcases[key]` / `loadcombinations[key]`), or "seismic". */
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

/**
 * The warnings on the seismic analysis, without those in `shown`: the engine
 * puts some on its result sets, the load cases and the combinations as well.
 */
export function seismicWarnings(
  bundle: ResultsBundle | null | undefined,
  shown: SolverMessage[] = [],
): SolverMessage[] {
  return (bundle?.seismic?.warnings ?? []).filter(
    (m) => !shown.some((s) => s.message === m.message),
  );
}

/**
 * Walk a bundle's load cases and combinations and its seismic analysis, and
 * return the per-result diagnostics plus aggregate counts. Results with errors
 * are ordered first. The `warnings` of a modal or buckling analysis are left out.
 */
export function collectDiagnostics(
  bundle: ResultsBundle | null | undefined,
): DiagnosticsSummary {
  const results: ResultDiagnostics[] = [];
  if (bundle) {
    collectFrom(bundle.loadcases, "loadcase", results);
    collectFrom(bundle.loadcombinations, "loadcombination", results);
    const warnings = seismicWarnings(
      bundle,
      results.flatMap((r) => r.warnings),
    );
    if (warnings.length > 0) {
      results.push({
        key: "seismic",
        name: "Seismic",
        kind: "seismic",
        errors: [],
        warnings,
      });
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
