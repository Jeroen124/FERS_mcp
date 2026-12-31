// What Studio notes at the root of a model's JSON for itself: the numbers a start
// model was built from (startModels.ts), the choices behind the wind and snow
// loads (hallLoads/record.ts) and the dimensions placed by hand (placedDimensions.ts). The engine solves the model as if they were not
// there, but warns on every result set about a field it does not know.

export const START_MODEL_KEY = "start_model";
export const WIND_SNOW_KEY = "wind_snow";
export const DIMENSIONS_KEY = "dimensions";
const RECORD_KEYS = [START_MODEL_KEY, WIND_SNOW_KEY, DIMENSIONS_KEY];

/** The model as the engine gets it. */
export function withoutRecords<T extends object>(doc: T): T {
  if (!RECORD_KEYS.some((key) => key in doc)) return doc;
  return Object.fromEntries(
    Object.entries(doc).filter(([key]) => !RECORD_KEYS.includes(key)),
  ) as T;
}

/** Whether two states of a model differ in nothing that is calculated with. */
export function isSameCalculation(
  a: object | null | undefined,
  b: object | null | undefined,
): boolean {
  if (!a || !b) return false;
  const [x, y] = [a, b] as Record<string, unknown>[];
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].every(
    (key) =>
      key === "results" || RECORD_KEYS.includes(key) || x![key] === y![key],
  );
}
