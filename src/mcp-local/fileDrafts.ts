// stash_model handles on the user's machine: the same `draft_` refs, 24 h
// lifetime and 50-draft cap as the hosted Postgres store (src/lib/modelDrafts.ts),
// so an agent's handle chain behaves identically on either host.
//
// One file per draft holding the model JSON; the file's mtime is its last
// update, so sweeping needs a stat per file rather than parsing every model.
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { stripResultsFromJson } from "~/lib/stripResults";
import type { DraftsApi, ResolvedModelArg } from "~/lib/mcp-core/types";

export const DRAFT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_DRAFTS = 50;

const PREFIX = "draft_";
const REF_RE = /^draft_[0-9a-f]{16}$/;

const isRef = (v: unknown): v is string =>
  typeof v === "string" && v.startsWith(PREFIX);

function notFound(ref: string): string {
  return `No scratch model ${ref}. Handles expire after 24 hours — call stash_model again, or pass the full model JSON inline.`;
}

export function fileDrafts(dir: string, now = () => Date.now()): DraftsApi {
  const fileOf = (ref: string) => path.join(dir, `${ref}.json`);

  async function mtime(ref: string): Promise<number | null> {
    try {
      return (await fs.stat(fileOf(ref))).mtimeMs;
    } catch {
      return null;
    }
  }

  async function write(ref: string, json: string): Promise<void> {
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${fileOf(ref)}.${process.pid}.tmp`;
    await fs.writeFile(tmp, json, "utf-8");
    await fs.rename(tmp, fileOf(ref));
    // Pin the mtime to our clock so expiry follows `now` (tests, clock skew).
    const t = new Date(now());
    await fs.utimes(fileOf(ref), t, t);
  }

  async function sweepAndCap(): Promise<void> {
    let names: string[];
    try {
      names = await fs.readdir(dir);
    } catch {
      return;
    }
    const live: Array<{ ref: string; at: number }> = [];
    for (const name of names) {
      const ref = name.replace(/\.json$/, "");
      if (!REF_RE.test(ref) || !name.endsWith(".json")) continue;
      const at = await mtime(ref);
      if (at === null) continue;
      if (at + DRAFT_TTL_MS < now()) {
        await fs.rm(fileOf(ref), { force: true });
      } else {
        live.push({ ref, at });
      }
    }
    live.sort((a, b) => a.at - b.at);
    // Evict the oldest rather than failing the agent's call.
    while (live.length >= MAX_DRAFTS) {
      await fs.rm(fileOf(live.shift()!.ref), { force: true });
    }
  }

  async function readLive(ref: string): Promise<string | null> {
    if (!REF_RE.test(ref)) return null;
    const at = await mtime(ref);
    if (at === null || at + DRAFT_TTL_MS < now()) return null;
    try {
      return await fs.readFile(fileOf(ref), "utf-8");
    } catch {
      return null;
    }
  }

  return {
    async stash(_userId, modelJson) {
      await sweepAndCap();
      const ref = `${PREFIX}${randomBytes(8).toString("hex")}`;
      await write(
        ref,
        JSON.stringify(stripResultsFromJson(JSON.parse(modelJson))),
      );
      return { ref, expiresAt: new Date(now() + DRAFT_TTL_MS) };
    },

    async resolveModelArg(_userId, args): Promise<ResolvedModelArg> {
      // LLM clients reliably put a handle in the nearest-looking field.
      const ref = isRef(args.model_ref)
        ? args.model_ref
        : isRef(args.model)
          ? args.model
          : null;
      if (ref) {
        const json = await readLive(ref);
        return json === null
          ? { ok: false, error: notFound(ref) }
          : { ok: true, json, ref };
      }
      if (typeof args.model === "string" && args.model.trim()) {
        return { ok: true, json: args.model, ref: null };
      }
      return {
        ok: false,
        error:
          "Pass either `model` (the full model JSON) or `model_ref` (a handle from stash_model).",
      };
    },

    async returnLikeInput(_userId, inputRef, model) {
      if (!inputRef || (await readLive(inputRef)) === null) return { model };
      await write(inputRef, JSON.stringify(stripResultsFromJson(model)));
      return { model_ref: inputRef };
    },
  };
}
