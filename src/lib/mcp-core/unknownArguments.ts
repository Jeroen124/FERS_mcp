// A call with an argument its tool does not have is refused, naming the nearest
// one it does have. The SDK takes such an argument away before the tool runs:
// create_frame {span: 6} answered with its default 5 m bay and said nothing.

import {
  ALIAS,
  JSON_FIELD,
  MODEL_UNITS,
  inSi,
  kind,
  measured,
  read,
  spell,
  unitOf,
  type Name,
} from "./argumentNames";
import { ANY_TOOL, meantBy, type Note } from "./argumentTable";
import { checkedElsewhere, type Args } from "./beamElsewhere";
import { miss, type Miss } from "./miss";

/** Every listed tool's arguments, each with its description. */
export type ListedArguments = ReadonlyMap<string, ReadonlyMap<string, string>>;

export interface UnknownArguments {
  text: string;
  misses: Miss[];
}

// Chat programs add these to a call themselves (Cursor, Gemini CLI, Antigravity,
// Cline, n8n). They say nothing about the structure; refusing them would shut
// the program out, since its user cannot take them away.
const FROM_THE_CLIENT = new Set([
  "random_string",
  "wait_for_previous",
  "waitForPreviousTools",
  "toolAction",
  "toolSummary",
  "toolCallId",
  "toolName",
  "tool_call_description",
  "explanation",
  "task_progress",
  "sessionId",
  "chatInput",
  "security_context",
]);

const fromTheClient = (name: string, value: unknown) =>
  name.startsWith("_") ||
  FROM_THE_CLIENT.has(name) ||
  (name === "action" && value === "sendMessage");

// What an LLM pads a call with.
const isBlank = (value: unknown) =>
  value == null ||
  value === "" ||
  (typeof value === "object" && Object.keys(value).length === 0);

// ─── The nearest argument ────────────────────────────────────────────────────

// More than this many candidates is no hint: the answer lists the arguments.
const MOST = 3;

// Words that add nothing to the word they stand beside: "num_bays".
const WEAK = new Set(
  "id n nr num number count of name type value size magnitude default include analysis steel description".split(
    " ",
  ),
);

// "effective_length" is not effective_length_factor_y.
const OTHER_QUANTITY = /factor|ratio|denominator/;

function byWords(
  tool: string,
  asked: string[],
  fields: ReadonlyMap<string, string>,
): string[] {
  const own = new Set(read(tool).words);
  const run = (words: string[]) => words.filter((w) => w !== "id").join("");
  let fewest = Infinity;
  let best = new Set<string>();
  for (const [field, about] of fields) {
    const has = read(field).words;
    // member_set_ids are ids of sets, not of members.
    const head = has[has.length - 2];
    if (has[has.length - 1] === "id" && head && !asked.includes(head)) continue;
    // "lateral_load" is lateral_kn; "floor_load" is not storeys.
    const isLoad = kind(unitOf(tool, field, fields)) === "load";
    const weak = (w: string) => WEAK.has(w) || (w === "load" && isLoad);
    const shared = asked.filter((w) => has.includes(w));
    const extra = asked.filter((w) => !has.includes(w) && !own.has(w));
    const unasked = has.filter(
      (w) => !asked.includes(w) && !own.has(w) && w !== "id",
    );
    // "load_type" shares only add_load's own word with load_case_id, and "x"
    // is not direction_x.
    const near =
      shared.some((w) => w.length > 1) &&
      extra.every(weak) &&
      (extra.length === 0 || shared.some((w) => !own.has(w))) &&
      !unasked.some((w) => OTHER_QUANTITY.test(w));
    const same = has.length > 0 && run(has) === run(asked);
    if (!near && !same) continue;
    const missing = same ? 0 : unasked.length;
    if (missing > fewest) continue;
    if (missing < fewest) best = new Set();
    fewest = missing;
    best.add(ALIAS.exec(about)?.[1] ?? field);
  }
  return [...best];
}

/** Letters to change between two words, two swapped neighbours counted once. */
function edits(a: string, b: string): number {
  const d = Array.from({ length: a.length + 1 }, (_, i) =>
    Array.from({ length: b.length + 1 }, (_, j) => (i ? (j ? 0 : i) : j)),
  );
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      d[i][j] = Math.min(
        d[i - 1][j] + 1,
        d[i][j - 1] + 1,
        d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      }
    }
  }
  return d[a.length][b.length];
}

/** Word by word: sls_factor is no slip for uls_factor. */
function bySpelling(
  asked: string[],
  fields: ReadonlyMap<string, string>,
): string[] {
  // Below six letters another word is one letter away: "plate" and "plane".
  if (asked.join("").length < 6) return [];
  const slips = (field: string) => {
    const has = read(field).words;
    if (has.length !== asked.length) return Infinity;
    return asked.reduce((sum, word, i) => {
      const off = edits(word, has[i]);
      const allowed = Math.min(word.length, has[i].length) / 5;
      return off <= allowed ? sum + off : Infinity;
    }, 0);
  };
  const off = [...fields.keys()].map(slips);
  const least = Math.min(...off);
  return least < Infinity
    ? [...fields.keys()].filter((_, i) => off[i] === least)
    : [];
}

const oneOf = (names: string[], word: string) =>
  names.length === 1
    ? names[0]
    : `${names.slice(0, -1).join(", ")} ${word} ${names[names.length - 1]}`;
const quoted = (names: string[]) => names.map((name) => `\`${name}\``);

/** Names what is near, and what to do with a value in another unit. */
function didYouMean(names: string[], asked: Name, unit: string): string {
  const list = oneOf(quoted(names), "or");
  const mean = `: did you mean ${list}?`;
  if (!asked.unit || unit === JSON_FIELD) return mean;
  if (unit === MODEL_UNITS) {
    const si = inSi(asked.unit);
    return asked.implied || si === asked.unit
      ? mean
      : `${mean} In the model's own units, by default ${spell(si)} and not ${spell(asked.unit)}: convert the value.`;
  }
  const here = unit === "frac" ? "a fraction from 0 to 1" : `in ${spell(unit)}`;
  if (measured(unit) !== measured(asked.unit)) {
    return `: the nearest is ${list}, ${here} and not in ${spell(asked.unit)}.`;
  }
  return asked.implied || asked.unit === unit
    ? mean
    : `${mean} In ${spell(unit)}, not in ${spell(asked.unit)}: convert the value.`;
}

interface Hint {
  /** What follows "create_frame has no `span`". */
  text: string;
  /** The arguments it names, whose descriptions the answer shows. */
  named?: string[];
  /** Nothing is near, so the answer lists every argument. */
  lost?: boolean;
}
const LOST: Hint = { text: ".", lost: true };

function hintFor(
  tool: string,
  name: string,
  args: Args,
  listed: ListedArguments,
): Hint {
  const fields = listed.get(tool)!;
  const asked = read(name);
  const unit = (field: string) => unitOf(tool, field, fields);
  const note = ({ says, ways = {} }: Note): Hint => {
    const [, way] = Object.entries(ways).find(([to]) => listed.has(to)) ?? [];
    return { text: `: ${says}${way ? ` ${way}` : ""}` };
  };
  /** Of what is near, what the unit that was asked fits best. */
  const choose = (table: string[], words: string[] = []): Hint | null => {
    const fits = (field: string) =>
      !asked.unit ||
      [MODEL_UNITS, JSON_FIELD].includes(unit(field)) ||
      kind(unit(field)) === kind(asked.unit);
    const known = table.filter(fits);
    const near = words.filter(fits);
    const both = asked.unit ? [...new Set([...known, ...near])] : [];
    const names = [
      both.filter((field) => unit(field) === asked.unit),
      both.filter((field) => measured(unit(field)) === measured(asked.unit)),
      known,
      near,
    ].find((some) => some.length);
    if (!names) return null;
    const named = asked.unit
      ? names.filter((field) => unit(field) === unit(names[0]))
      : names;
    return named.length > MOST
      ? LOST
      : { text: didYouMean(named, asked, unit(named[0])), named };
  };

  const letters = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const same = [...fields.keys()].filter((f) => letters(f) === letters(name));
  if (same.length) {
    return {
      text: `: did you mean ${oneOf(quoted(same), "or")}?`,
      named: same,
    };
  }

  const meant = meantBy(tool, name, args);
  if (typeof meant === "object") return note(meant);
  const known = meant?.split(" ").filter((field) => fields.has(field)) ?? [];

  // Another tool's `id` or `name` is not the one that was meant.
  const telling = asked.words.some((w) => !WEAK.has(w));
  const holders =
    telling && !known.length
      ? [...fields.keys()].filter((f) => fields.get(f)!.includes(`"${name}":`))
      : [];
  if (holders.length) {
    return {
      text: `: it goes inside ${oneOf(quoted(holders), "or")}.`,
      named: holders,
    };
  }

  const near = choose(known, byWords(tool, asked.words, fields));
  if (near) return near;

  const [only] = fields.keys();
  if (fields.size === 1 && isBlank(args[only])) {
    return { text: `: its one argument is \`${only}\`.`, named: [only] };
  }

  if (listed.has(name)) return { text: ": that is a tool of its own." };
  const anywhere = meantBy(ANY_TOOL, name, args);
  if (typeof anywhere === "object") return note(anywhere);

  // A tool that starts a new model is no way out for a call that has one.
  const others = [...listed].filter(
    ([, theirs]) =>
      telling &&
      theirs.has(name) &&
      (theirs.has("model_ref") || !fields.has("model_ref")),
  );
  if (others.length && others.length <= MOST) {
    const tools = others.map(([other]) => other);
    return {
      text: `: ${oneOf(tools, "and")} ${tools.length === 1 ? "has" : "have"} it.`,
    };
  }

  return choose(bySpelling(asked.words, fields)) ?? LOST;
}

// ─── The answer ──────────────────────────────────────────────────────────────

// A request can carry any number of names of any length; the matching stays short.
const LINES = 30;
const LETTERS = 60;

/** An explicit "none" of something the tool leaves out anyway. */
const asksNothing = (tool: string, name: string, args: Args) => {
  const none: unknown[] = [0, false, "0", "false"];
  if (!none.includes(args[name])) return false;
  const meant = meantBy(tool, name, args);
  return typeof meant === "object" && meant.leftOut === true;
};

/** What to refuse a call with, or null when every argument is the tool's own. */
export function unknownArguments(
  tool: string,
  args: Args,
  listed: ListedArguments,
): UnknownArguments | null {
  const fields = listed.get(tool);
  // A tool without arguments answers the same whatever is sent, and some
  // clients cannot call one without making an argument up.
  if (!fields?.size) return null;
  const unknown = Object.entries(args)
    .filter(
      ([name, value]) =>
        !fields.has(name) &&
        !isBlank(value) &&
        !fromTheClient(name, value) &&
        !asksNothing(tool, name, args),
    )
    .map(([name]) => name);
  if (!unknown.length) return null;

  const hints = unknown
    .slice(0, LINES)
    .map((name) =>
      name.length > LETTERS
        ? { name: `${name.slice(0, LETTERS)}…`, ...LOST }
        : { name, ...hintFor(tool, name, args, listed) },
    );
  const alike = new Map<string, string[]>();
  for (const { name, text } of hints) {
    alike.set(text, [...(alike.get(text) ?? []), name]);
  }
  const lines = [...alike].map(
    ([text, names]) => `${tool} has no ${oneOf(quoted(names), "or")}${text}`,
  );
  if (unknown.length > LINES) {
    lines.push(`And ${unknown.length - LINES} more it does not have.`);
  }
  const named = [...new Set(hints.flatMap((hint) => hint.named ?? []))];
  return {
    text: [
      lines.join("\n"),
      tool === "check_beam"
        ? checkedElsewhere(args, new Set(unknown), listed)
        : "",
      named.map((field) => `${field}: ${fields.get(field)}`).join("\n"),
      hints.some((hint) => hint.lost)
        ? `${tool} takes ${[...fields.keys()].join(", ")}.`
        : "",
      "Nothing was done. Correct the call and send it again.",
    ]
      .filter(Boolean)
      .join("\n\n"),
    misses: unknown.map((name) => miss("unknown_field", `${tool}.${name}`)),
  };
}
