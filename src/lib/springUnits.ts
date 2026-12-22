import {
  getForceScaleFactor,
  getLengthScaleFactor,
} from "~/utils/unit-conversion-functions";

interface WithUnits {
  settings?: {
    unit_settings?: {
      forceUnit?: string | null;
      lengthUnit?: string | null;
    } | null;
  } | null;
}

interface StiffnessCurve {
  depends_on: string;
  points: [number, number][];
}

/** What a model's forces and lengths are in: the engine's defaults are N and m. */
export function forceAndLength(doc: WithUnits) {
  const units = doc.settings?.unit_settings;
  return { force: units?.forceUnit ?? "N", length: units?.lengthUnit ?? "m" };
}

/** The power of length in a spring's unit, as the engine takes it to SI. */
function lengthPower(dof: string): number {
  if (/^warp/.test(dof)) return 2;
  return /^[mr]/i.test(dof) ? 1 : -1;
}

function unitName(power: number, force: string, length: string): string {
  if (power < 0) return `${force}/${length}`;
  return `${force}·${length}${power === 2 ? "²" : ""}/rad`;
}

/**
 * The unit a model stores a spring in, by its DOF: X/vx/tx, RX/mx/rx or
 * warping/warp, on a support, a member end or a scissor hinge.
 */
export function springUnit(dof: string, doc: WithUnits): string {
  const { force, length } = forceAndLength(doc);
  return unitName(lengthPower(dof), force, length);
}

/**
 * The springs among `values`, each with its unit, or nothing when there are
 * none. Beside a unit that is not SI stands the SI value: 1e7 meant as N·m/rad
 * is 113 times too stiff in a model in kip and in, and no result shows it.
 */
export function springTexts(
  values: Record<string, unknown>,
  doc: WithUnits = {},
): Record<string, string> | undefined {
  const { force, length } = forceAndLength(doc);
  const stiffness = (dof: string, value: number) => {
    const power = lengthPower(dof);
    const own = `${value} ${unitName(power, force, length)}`;
    if (force === "N" && length === "m") return own;
    const si =
      value *
      getForceScaleFactor(force) *
      getLengthScaleFactor(length) ** power;
    return `${own} = ${Number(si.toPrecision(4))} ${unitName(power, "N", "m")}`;
  };
  const out: Record<string, string> = {};
  for (const [dof, value] of Object.entries(values)) {
    if (typeof value === "number" && value > 0) {
      out[dof] = stiffness(dof, value);
    } else if (value && typeof value === "object") {
      const { depends_on, points } = value as StiffnessCurve;
      const driver = depends_on.startsWith("M") ? `${force}·${length}` : force;
      const [at, k] = points[0];
      out[dof] =
        `curve from ${stiffness(dof, k)} at ${depends_on} = ${at} ${driver}`;
    }
  }
  return Object.keys(out).length ? out : undefined;
}
