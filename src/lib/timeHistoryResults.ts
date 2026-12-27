// src/lib/timeHistoryResults.ts
import type {
  Results,
  ResultsBundle,
  SeismicDirection,
  TimeHistoryResults,
} from "~/types";

/**
 * A result set of a time history: the extremes over time, or the whole
 * structure at the moment of the greatest base shear along an axis.
 */
export const TIME_HISTORY_SETS = ["maximum", "minimum", "X", "Y", "Z"] as const;
export type TimeHistorySet = (typeof TIME_HISTORY_SETS)[number];

export const isTimeHistorySet = (
  value: string | undefined,
): value is TimeHistorySet =>
  (TIME_HISTORY_SETS as readonly (string | undefined)[]).includes(value);

/** Each value of these has its own moment, over all ground motions. */
export const isOverTime = (set: TimeHistorySet) =>
  set === "maximum" || set === "minimum";

export function timeHistorySet(
  bundle: ResultsBundle | null | undefined,
  set: TimeHistorySet,
): Results | null {
  const history = bundle?.time_history;
  if (!history) return null;
  if (set === "maximum" || set === "minimum") return history[set];
  return history.directions.find((d) => d.direction === set)?.at_peak ?? null;
}

/**
 * Whether its values are the mean of the peaks of the ground motions. The
 * engine does not say so, but the base shear is then under the greatest one.
 */
export const isMeanOfPeaks = ({ directions, runs }: TimeHistoryResults) =>
  directions.some(({ direction, base_shear }) =>
    runs
      .flatMap((run) => run.directions)
      .some(
        (one) =>
          one.direction === direction &&
          one.base_shear > base_shear * (1 + 1e-6),
      ),
  );

type Translate = (
  key: string,
  fallback: string,
  vars?: Record<string, unknown>,
) => string;

export function timeHistorySetLabel(
  t: Translate,
  set: TimeHistorySet,
  history: TimeHistoryResults,
): string {
  if (set !== "maximum" && set !== "minimum") {
    return t("tablebar.timeHistory.peakAlong", "Peak along {{direction}}", {
      direction: set,
    });
  }
  if (isMeanOfPeaks(history)) {
    return set === "maximum"
      ? t("tablebar.timeHistory.meanMaximum", "Mean of the maxima")
      : t("tablebar.timeHistory.meanMinimum", "Mean of the minima");
  }
  return set === "maximum"
    ? t("tablebar.timeHistory.maximum", "Maximum over time")
    : t("tablebar.timeHistory.minimum", "Minimum over time");
}

/** What one of the returned series is of. */
export type SeriesOf =
  | { of: "baseShear" | "ground"; direction: SeismicDirection }
  | { of: "displacement" | "acceleration"; node: number; axis: 0 | 1 | 2 };

export const seriesKey = (series: SeriesOf): string =>
  "node" in series
    ? `${series.of}.${series.node}.${series.axis}`
    : `${series.of}.${series.direction}`;

/** The series that a ground motion returned, in the order to offer them. */
export function seriesOfRun(
  run: TimeHistoryResults["runs"][number],
): SeriesOf[] {
  const along = (of: "baseShear" | "ground") =>
    run.directions.map(({ direction }) => ({ of, direction }));
  return [
    ...along("baseShear"),
    ...along("ground"),
    ...(run.nodes ?? []).flatMap(({ node }) =>
      (["displacement", "acceleration"] as const).flatMap((of) =>
        ([0, 1, 2] as const).map((axis) => ({ of, node, axis })),
      ),
    ),
  ];
}

/**
 * The greatest of a series over every step, unsigned: the series has only the
 * values at some of them. The engine gives none of a displacement.
 */
export function seriesPeak(
  run: TimeHistoryResults["runs"][number],
  series: SeriesOf,
): { value: number; time?: number } | undefined {
  if ("node" in series) {
    const node = run.nodes?.find((n) => n.node === series.node);
    const value = node?.peak_acceleration[series.axis];
    return series.of === "acceleration" && value !== undefined
      ? { value }
      : undefined;
  }
  const axis = run.directions.find((d) => d.direction === series.direction);
  if (!axis) return undefined;
  return series.of === "ground"
    ? { value: axis.peak_ground_acceleration }
    : { value: axis.base_shear, time: axis.time };
}

/** In the model's units; accelerations in m/s². */
export function seriesValues(
  run: TimeHistoryResults["runs"][number],
  series: SeriesOf,
): number[] {
  if ("node" in series) {
    const node = run.nodes?.find((n) => n.node === series.node);
    const rows =
      series.of === "displacement" ? node?.displacements : node?.accelerations;
    return (rows ?? []).map((row) => row[series.axis] ?? 0);
  }
  const axis = run.directions.find((d) => d.direction === series.direction);
  return (
    (series.of === "ground" ? axis?.ground_accelerations : axis?.base_shears) ??
    []
  );
}
