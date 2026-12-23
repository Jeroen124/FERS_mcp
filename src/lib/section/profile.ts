/**
 * A library section's `profile`: the plate thicknesses the EN 1993-1-1 and the
 * AISC 360 check classify a section from (Table 5.2, Table B4.1), and the web's
 * shear buckling comes from (EN 1993-1-5 §5). In metres, as the catalogue is.
 *
 * W/HP and UB/UC rows carry t_f, t_w and r (AISC's r is k_des − t_f, so the
 * check's web h = d − 2·(t_f + r) is the Manual's d − 2·k_des; a row that has
 * k_des itself is British Steel's with a larger fillet); an AISC HSS
 * carries its design wall t_w and leaves the corner radius to the check's 3·t
 * (B4.1b(d)), as the Manual's b/t does. EN sections take theirs from the
 * dimension tables. Channels, angles and anything else get none: the AISC check
 * does not cover them, and the EN check assumes class 1, leaves shear buckling
 * out, and says so.
 */
import type { SectionProfile } from "~/types";
import { SECTION_DIMENSIONS } from "~/data/sectionDimensions";

type Plates = {
  family?: string;
  t_f?: number;
  t_w?: number;
  r?: number;
  k_des?: number;
};

const ROUND_US = new Set(["HSSR", "PIPE"]);

export function libraryProfile(
  name: string,
  geom: Plates,
): SectionProfile | null {
  const family = geom.family?.toUpperCase();
  if (family === "HSS" && geom.t_w)
    return { kind: "RectHollow", t_w: geom.t_w };
  if (family && ROUND_US.has(family) && geom.t_w)
    return { kind: "RoundHollow", t_w: geom.t_w };
  if (family !== "PFC" && geom.t_f && geom.t_w)
    return {
      kind: "IShape",
      t_f: geom.t_f,
      t_w: geom.t_w,
      ...(geom.r ? { r: geom.r } : {}),
      ...(geom.k_des ? { k_des: geom.k_des } : {}),
    };
  const dims = SECTION_DIMENSIONS[name];
  if (!dims) return null;
  if (dims.kind === "i" && dims.t_f && dims.t_w)
    return {
      kind: "IShape",
      t_f: dims.t_f,
      t_w: dims.t_w,
      ...(dims.r ? { r: dims.r } : {}),
    };
  if (dims.kind === "rhs" && dims.t)
    return {
      kind: "RectHollow",
      t_w: dims.t,
      ...(dims.r_out ? { r: dims.r_out } : {}),
    };
  if (dims.kind === "chs" && dims.t)
    return { kind: "RoundHollow", t_w: dims.t };
  return null;
}
