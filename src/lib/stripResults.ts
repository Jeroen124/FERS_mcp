import type FERS from "~/types/extendedFERS";

export function stripResults(data: FERS): FERS {
  return { ...data, results: undefined };
}

/**
 * Remove the `results` key from an arbitrary saved-model JSON document.
 *
 * Results are NEVER persisted in the cloud: the shared viewer recomputes them
 * in-browser. This is the single chokepoint used by every save path (tRPC
 * `model.create`/`update` and the SDK REST routes) so a payload can never slip
 * results into the database.
 *
 * Kept Prisma-free on purpose — this module is imported on the client too
 * (e.g. FileMenu). Server call sites cast the return to `Prisma.InputJsonValue`.
 */
export function stripResultsFromJson(json: unknown): unknown {
  if (json && typeof json === "object" && !Array.isArray(json)) {
    const copy: Record<string, unknown> = {
      ...(json as Record<string, unknown>),
    };
    delete copy.results;
    return copy;
  }
  return json;
}
