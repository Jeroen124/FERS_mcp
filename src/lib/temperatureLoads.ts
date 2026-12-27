/**
 * Temperature loads by what they heat: a member, a set, a surface, a plate
 * element or the whole model. The solver's `functions/temperature.rs` has the
 * same rules.
 */
import {
  type Material,
  type Member,
  MemberType,
  type PlateElement,
  type PlateSurface,
  type Section,
  type TemperatureLoad,
  type TemperatureTarget,
} from "~/types";
import type FERS from "~/types/extendedFERS";
import { getTemperatureScaleFactor } from "~/utils/unit-conversion-functions";
import { isConcrete, isTimber } from "./materialFamily";
import {
  getMaterials,
  getMembers,
  getMemberSets,
  getPlateElements,
  getPlateSurfaces,
  getSections,
  memberIndex,
} from "./modelTree";
import { stressToSI } from "./section/modelUnits";
import { expansionPerCelsius } from "./thermalExpansion";

/** The members a load heats, each once. */
export function heatedMembers(data: FERS, target: TemperatureTarget): Member[] {
  if (target.kind === "Model") return getMembers(data);
  const ids =
    target.kind === "Member"
      ? [target.member_id]
      : target.kind === "MemberSet"
        ? (getMemberSets(data).find((s) => s.id === target.member_set_id)
            ?.member_ids ?? [])
        : [];
  const members = memberIndex(data);
  return [...new Set(ids)].flatMap((id) => members.get(id) ?? []);
}

/** The surfaces and the plate elements a load heats. */
export function heatedPlates(
  data: FERS,
  target: TemperatureTarget,
): (PlateSurface | PlateElement)[] {
  const surfaces = getPlateSurfaces(data);
  const elements = getPlateElements(data);
  switch (target.kind) {
    case "Model":
      return [...surfaces, ...elements];
    case "Surface":
      return surfaces.filter((s) => s.id === target.surface_id);
    case "Element":
      return elements.filter((e) => e.id === target.plate_element_id);
    default:
      return [];
  }
}

/** What a load heats, in English: for the report and the connector. */
export function targetName(target: TemperatureTarget): string {
  switch (target.kind) {
    case "Member":
      return `member ${target.member_id}`;
    case "MemberSet":
      return `member set ${target.member_set_id}`;
    case "Surface":
      return `plate surface ${target.surface_id}`;
    case "Element":
      return `plate element ${target.plate_element_id}`;
    default:
      return "whole model";
  }
}

/** The materials these loads stretch or bend. */
export function materialsReached(
  data: FERS,
  loads: TemperatureLoad[],
): Material[] {
  const materialOf = new Map(getSections(data).map((s) => [s.id, s.material]));
  const reached = new Set<number | undefined>();
  for (const load of loads) {
    const bends = !!load.delta_t_y || !!load.delta_t_z;
    for (const { member_type, section } of heatedMembers(data, load.target)) {
      if (member_type === MemberType.Rigid) continue;
      // Only a member that bends takes a difference between its faces.
      if (load.delta_t || (bends && member_type === MemberType.Normal))
        reached.add(materialOf.get(section ?? NaN));
    }
    for (const { behavior, material } of heatedPlates(data, load.target)) {
      if (load.delta_t || (load.delta_t_z && behavior !== "Membrane"))
        reached.add(material);
    }
  }
  return getMaterials(data).filter((m) => reached.has(m.id));
}

/** The materials a temperature load reaches that have no expansion: the solver refuses those. */
export function materialsWithoutExpansion(data: FERS): Material[] {
  const cases = data.analysis?.load_cases ?? [];
  const loads = cases.flatMap((lc) => lc.temperature_loads ?? []);
  if (loads.length === 0) return [];
  return materialsReached(data, loads).filter(
    (m) => m.thermal_expansion == null,
  );
}

/** Its size both ways; one is enough for a section that is round or as stiff both ways. */
function hasSizes(s: Section): boolean {
  const given = [s.h, s.b].filter((v) => v != null && v > 0).length;
  if (given !== 1) return given === 2;
  const kind = s.profile?.kind;
  return (
    kind === "RoundHollow" ||
    kind === "SolidRound" ||
    Math.abs(s.i_y - s.i_z) <= 0.01 * Math.max(s.i_y, s.i_z)
  );
}

export const degreeOf = (data: FERS): "°C" | "°F" =>
  getTemperatureScaleFactor(data.settings?.unit_settings?.temperatureUnit) === 1
    ? "°C"
    : "°F";

/**
 * What the solver refuses of the temperature loads, for an agent: it does not see
 * what a browser's solve says.
 */
export function temperatureProblems(
  data: FERS,
): { path: string; message: string }[] {
  const problems: { path: string; message: string }[] = [];
  const bent = new Set<number | null | undefined>();
  (data.analysis?.load_cases ?? []).forEach((lc, i) =>
    lc.temperature_loads?.forEach((load, j) => {
      const { target } = load;
      const path = `analysis.load_cases[${i}].temperature_loads[${j}]`;
      const refuse = (message: string) => problems.push({ path, message });
      if (load.delta_t_y || load.delta_t_z) {
        if (target.kind === "Model") {
          refuse(
            "delta_t_y and delta_t_z need a member, a member set or a plate surface: local y and z point another way on every member",
          );
          return;
        }
        for (const m of heatedMembers(data, target))
          if (m.member_type === MemberType.Normal) bent.add(m.section);
      }
      if (
        load.delta_t_y &&
        (target.kind === "Surface" || target.kind === "Element")
      )
        refuse(
          "a plate's faces differ in delta_t_z, over its thickness: it has no delta_t_y",
        );
      if (target.kind === "Surface" && !heatedPlates(data, target).length)
        refuse(`plate surface ${target.surface_id} does not exist`);
      if (
        target.kind === "Member" &&
        memberIndex(data).get(target.member_id)?.member_type ===
          MemberType.Rigid
      )
        refuse(
          `member ${target.member_id} is a Rigid link, with no material to expand: heat the members beside it`,
        );
    }),
  );
  getSections(data).forEach((s, i) => {
    if (bent.has(s.id) && !hasSizes(s))
      problems.push({
        path: `model.sections[${i}]`,
        message: `section ${s.id} "${s.name}" has no h and b, and delta_t_y and delta_t_z act over them: give the section its outer sizes`,
      });
  });
  const lacking = new Set(materialsWithoutExpansion(data));
  getMaterials(data).forEach((m, i) => {
    if (lacking.has(m))
      problems.push({
        path: `model.materials[${i}].thermal_expansion`,
        message: `material ${m.id} "${m.name}" has no thermal_expansion, and a temperature load needs it: ${usualExpansion(m, data) ?? "see its data sheet,"} per ${degreeOf(data)}`,
      });
  });
  return problems;
}

/**
 * The usual expansion of a material by what it is, per degree of the model;
 * null where its family, or without one its stiffness, does not say.
 */
export function usualExpansion(m: Material, data: FERS): number | null {
  const e_mod = stressToSI(m.e_mod, data);
  const gpa = e_mod / 1e9;
  const family =
    m.family ??
    (isTimber(m)
      ? "Timber"
      : isConcrete(m)
        ? "Concrete"
        : gpa > 185 && gpa < 215
          ? "Steel"
          : gpa > 65 && gpa < 75
            ? "Aluminium"
            : null);
  const perCelsius = expansionPerCelsius({ family, name: m.name, e_mod });
  if (perCelsius === undefined) return null;
  const unit = data.settings?.unit_settings?.temperatureUnit;
  return Number((perCelsius * getTemperatureScaleFactor(unit)).toPrecision(12));
}

/** The loads without those on what is gone. */
export function withoutTargets(
  loads: TemperatureLoad[],
  gone: Partial<
    Record<"members" | "sets" | "surfaces" | "elements", ReadonlySet<number>>
  >,
): TemperatureLoad[] {
  return loads.filter(({ target }) => {
    switch (target.kind) {
      case "Member":
        return !gone.members?.has(target.member_id);
      case "MemberSet":
        return !gone.sets?.has(target.member_set_id);
      case "Surface":
        return !gone.surfaces?.has(target.surface_id);
      case "Element":
        return !gone.elements?.has(target.plate_element_id);
      default:
        return true;
    }
  });
}
