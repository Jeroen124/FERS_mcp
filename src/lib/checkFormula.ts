/**
 * The formulas of an own check, read as the solver reads them
 * (`src/functions/expr.rs` in the engine), so a mistake shows while typing
 * and not as "Not checked" after a solve.
 */

import type { UnityCheckDefinition } from "~/types";

export type FormulaProblem =
  | { kind: "empty" }
  | { kind: "character"; text: string }
  | { kind: "number"; text: string }
  | { kind: "brackets" }
  | { kind: "function"; text: string }
  | { kind: "variable"; text: string }
  | { kind: "malformed" };

type Token =
  | { t: "num" }
  | { t: "var"; name: string }
  | { t: "func"; name: string }
  | { t: "op"; op: string }
  | { t: "(" | ")" | "," };

const ARITY: Record<string, number> = {
  sqrt: 1,
  abs: 1,
  sin: 1,
  cos: 1,
  tan: 1,
  ln: 1,
  exp: 1,
  min: 2,
  max: 2,
  pow: 2,
};
export const FORMULA_FUNCTIONS = Object.keys(ARITY);

// A "+" or "-" belongs to the number only straight after its e.
const NUMBER = /^(?:\d|\.(?=\d))(?:[eE][+-]|[\d.eE])*/;
const NUMBER_VALUE = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/;

function tokenize(text: string): Token[] | FormulaProblem {
  const out: Token[] = [];
  let rest = text;
  while ((rest = rest.trimStart()) !== "") {
    let used: string;
    const named = /^\{\{(.*?)\}\}/.exec(rest);
    const number = NUMBER.exec(rest);
    const word = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
    if (named) {
      used = named[0];
      out.push({ t: "var", name: named[1]!.trim() });
    } else if (number) {
      used = number[0];
      if (!NUMBER_VALUE.test(used)) return { kind: "number", text: used };
      out.push({ t: "num" });
    } else if (word) {
      used = word[0];
      if (/^\s*\(/.test(rest.slice(used.length)))
        out.push({ t: "func", name: used.toLowerCase() });
      else if (used.toLowerCase() === "pi") out.push({ t: "num" });
      else out.push({ t: "var", name: used });
    } else {
      used = [...rest][0]!;
      if ("+-*/^".includes(used)) out.push({ t: "op", op: used });
      else if (used === "(" || used === ")" || used === ",")
        out.push({ t: used });
      else return { kind: "character", text: used };
    }
    rest = rest.slice(used.length);
  }
  return out;
}

const PRECEDENCE: Record<string, number> = {
  "+": 1,
  "-": 1,
  "*": 2,
  "/": 2,
  u: 3,
  "^": 4,
};

function toRpn(tokens: Token[]): Token[] | FormulaProblem {
  const output: Token[] = [];
  const stack: Token[] = [];
  let afterValue = false;
  for (const token of tokens) {
    if (token.t === "num" || token.t === "var") {
      output.push(token);
      afterValue = true;
    } else if (token.t === "func" || token.t === "(") {
      stack.push(token);
      afterValue = false;
    } else if (token.t === ",") {
      while (stack.length && stack[stack.length - 1]!.t !== "(")
        output.push(stack.pop()!);
      afterValue = false;
    } else if (token.t === "op") {
      const sign = !afterValue && (token.op === "-" || token.op === "+");
      if (sign && token.op === "+") continue;
      const op = sign ? "u" : token.op;
      const right = op === "^" || op === "u";
      for (;;) {
        const top = stack[stack.length - 1];
        if (top?.t !== "op") break;
        const [a, b] = [PRECEDENCE[top.op]!, PRECEDENCE[op]!];
        if (right ? a <= b : a < b) break;
        output.push(stack.pop()!);
      }
      stack.push({ t: "op", op });
      afterValue = false;
    } else {
      let open: Token | undefined;
      while ((open = stack.pop()) && open.t !== "(") output.push(open);
      if (!open) return { kind: "brackets" };
      if (stack[stack.length - 1]?.t === "func") output.push(stack.pop()!);
      afterValue = true;
    }
  }
  while (stack.length) {
    const top = stack.pop()!;
    if (top.t === "(") return { kind: "brackets" };
    output.push(top);
  }
  return output;
}

/** What is wrong with a formula that may use these names; null when nothing is. */
export function formulaProblem(
  text: string,
  names: Iterable<string>,
): FormulaProblem | null {
  if (!text.trim()) return { kind: "empty" };
  const tokens = tokenize(text);
  if (!Array.isArray(tokens)) return tokens;
  const known = new Set(names);
  for (const token of tokens) {
    if (token.t === "func" && !(token.name in ARITY))
      return { kind: "function", text: token.name };
    if (token.t === "var" && !known.has(token.name))
      return { kind: "variable", text: token.name };
  }
  const rpn = toRpn(tokens);
  if (!Array.isArray(rpn)) return rpn;
  let depth = 0;
  for (const token of rpn) {
    const takes =
      token.t === "func"
        ? ARITY[token.name]!
        : token.t === "op"
          ? token.op === "u"
            ? 1
            : 2
          : 0;
    if (depth < takes) return { kind: "malformed" };
    depth += 1 - takes;
  }
  return depth === 1 ? null : { kind: "malformed" };
}

export interface FormulaVariable {
  name: string;
  source: Record<string, unknown>;
}

export interface FormulaSpec {
  demand: string;
  capacity: string;
  variables?: FormulaVariable[];
}

export const formulaSpecOf = (def: UnityCheckDefinition): FormulaSpec | null =>
  (def.spec as { Generic?: FormulaSpec }).Generic ?? null;

export const checkOfFormula = (spec: FormulaSpec) =>
  ({ Generic: spec }) as unknown as UnityCheckDefinition["spec"];

export const STRESS_NAME = "Von Mises stress";

/** What a new check of solids is. */
export const stressCheck = (id: string): UnityCheckDefinition => ({
  id,
  name: STRESS_NAME,
  applies_to: { type: "AllSolids" },
  spec: checkOfFormula(startFormula("solid")),
  limit_state: "ULS",
});

/** What a check is on, and so which values its formulas can use. */
export type CheckedKind = "member" | "plate" | "solid";

const vonMises: Partial<Record<CheckedKind, object>> = {
  plate: { PlateStress: { measure: "VonMises" } },
  solid: { SolidStress: { measure: "VonMises", exclude_singularities: true } },
};

/** What a new own check starts from: stress against the yield stress. */
export const startFormula = (of: CheckedKind): FormulaSpec =>
  vonMises[of]
    ? {
        demand: "sigma",
        capacity: "f_y",
        variables: [
          { name: "sigma", source: { Quantity: vonMises[of] } },
          {
            name: "f_y",
            source: { Quantity: { Material: { property: "Fy" } } },
          },
        ],
      }
    : {
        demand: "N / A + M / W",
        capacity: "f_y",
        variables: [
          {
            name: "N",
            source: { Quantity: { MemberForce: { component: "N" } } },
          },
          {
            name: "M",
            source: { Quantity: { MemberForce: { component: "Mz" } } },
          },
          {
            name: "A",
            source: { Quantity: { Section: { property: "Area" } } },
          },
          {
            name: "W",
            source: { Quantity: { Section: { property: "WelZ" } } },
          },
          {
            name: "f_y",
            source: { Quantity: { Material: { property: "Fy" } } },
          },
        ],
      };
