// src/lib/releaseAxes.ts
// ─────────────────────────────────────────────────────────────────────────────
// The axes a release is taken about (engine 0.2.68): "Local" (the member's own,
// the default for a member hinge), "Global" (the default for a scissor hinge)
// or {"User": {"x": [...], "y": [...]}}. A user frame takes its first axis along
// x, its second along y made perpendicular to x, and its third as their cross
// product — the engine's Gram–Schmidt, mirrored here so the editor and
// validate_model refuse exactly the frames the solver refuses, and no others.
// ─────────────────────────────────────────────────────────────────────────────

export type Vec3 = [number, number, number];
export type ReleaseAxesValue =
  | "Local"
  | "Global"
  | { User: { x: Vec3; y: Vec3 } };

/** The engine's PARALLEL_TOL: y is along x when what is left of it is this small. */
const PARALLEL_TOL = 1e-9;

const isVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((c) => Number.isFinite(c));

/** Why a frame cannot be used, or null when it can (or names no user frame). */
export function frameProblem(axes: unknown): string | null {
  if (axes == null || axes === "Global" || axes === "Local") return null;
  const user = (axes as { User?: { x?: unknown; y?: unknown } })?.User;
  const x = user?.x;
  const y = user?.y;
  if (!isVec3(x) || !isVec3(y)) {
    return "a User frame needs x and y, three finite numbers each";
  }
  const nx = Math.hypot(...x);
  const ny = Math.hypot(...y);
  if (nx === 0 || ny === 0) return "a User frame's x and y must not be zero";
  const along = (x[0] * y[0] + x[1] * y[1] + x[2] * y[2]) / nx;
  const rest = y.map((c, i) => c - (along * x[i]) / nx);
  if (Math.hypot(...rest) <= PARALLEL_TOL * ny) {
    return "a User frame's y must not be parallel to its x";
  }
  return null;
}

const fmt = (v: Vec3) => v.map((c) => String(c)).join(", ");

/** "Global", "Local", or "x 1, 0, 0; y 0, 1, 0" for a user frame. */
export function formatReleaseAxes(
  axes: unknown,
  fallback: "Local" | "Global",
): string {
  if (axes == null) return fallback;
  if (axes === "Global" || axes === "Local") return axes;
  const user = (axes as { User?: { x?: unknown; y?: unknown } })?.User;
  if (isVec3(user?.x) && isVec3(user?.y)) {
    return `x ${fmt(user.x)}; y ${fmt(user.y)}`;
  }
  return JSON.stringify(axes);
}

/**
 * Read axes as a person types them: "global", "local", or a frame as its x and
 * y, six numbers in all ("1, 0, 0; 0, 1, 0" or "x 1,0,0; y 0,1,0").
 */
export function parseReleaseAxesText(
  text: string,
): { ok: true; value: ReleaseAxesValue } | { ok: false; error: string } {
  const t = text.trim();
  if (/^global$/i.test(t)) return { ok: true, value: "Global" };
  if (/^local$/i.test(t)) return { ok: true, value: "Local" };
  const numbers = (
    t.match(/[-+]?(?:\d+\.?\d*|\.\d+)(?:e[-+]?\d+)?/gi) ?? []
  ).map(Number);
  if (numbers.length !== 6) {
    return {
      ok: false,
      error:
        "write Global, Local, or a frame's x and y as six numbers, e.g. 1, 0, 0; 0, 1, 0",
    };
  }
  const value: ReleaseAxesValue = {
    User: {
      x: numbers.slice(0, 3) as Vec3,
      y: numbers.slice(3, 6) as Vec3,
    },
  };
  const problem = frameProblem(value);
  return problem ? { ok: false, error: problem } : { ok: true, value };
}

/**
 * Read axes as an MCP client sends them: "Global" / "Local" in any case, the
 * wire form {"User": {"x": [...], "y": [...]}}, or {"x": [...], "y": [...]}.
 */
export function parseReleaseAxes(
  raw: unknown,
  label: string,
): { ok: true; value: ReleaseAxesValue } | { ok: false; error: string } {
  if (typeof raw === "string") {
    const word = raw.trim().toLowerCase();
    if (word === "global") return { ok: true, value: "Global" };
    if (word === "local") return { ok: true, value: "Local" };
    return {
      ok: false,
      error: `${label} must be "Global", "Local" or {"User":{"x":[1,0,0],"y":[0,1,0]}} — got ${JSON.stringify(raw)}.`,
    };
  }
  const obj = raw as { User?: unknown; x?: unknown; y?: unknown } | null;
  const frame = (
    obj && typeof obj === "object" && "User" in obj ? obj.User : obj
  ) as { x?: unknown; y?: unknown } | null;
  const value = { User: { x: frame?.x, y: frame?.y } };
  const problem = frameProblem(value);
  if (problem) return { ok: false, error: `${label}: ${problem}.` };
  return { ok: true, value: value as ReleaseAxesValue };
}

/**
 * Raise `schema_version` to at least `version`. A model that uses an engine
 * 0.2.68 feature declares 3, so an older engine refuses it rather than solving
 * without the feature it does not know.
 */
export function withSchemaVersionAtLeast<
  T extends { schema_version?: unknown },
>(doc: T, version: number): T {
  const declared = Number(doc.schema_version);
  return Number.isFinite(declared) && declared >= version
    ? doc
    : { ...doc, schema_version: version };
}
