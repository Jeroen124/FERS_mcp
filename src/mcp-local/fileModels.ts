// save_model / load_model / list_models on the user's machine. The model and
// its metadata are separate files so list_models never parses a model.
import fs from "node:fs/promises";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { stripResultsFromJson } from "~/lib/stripResults";
import type { ModelsApi, SavedModelSummary } from "~/lib/mcp-core/types";

const ID_RE = /^[0-9a-f]{12}$/;

interface Meta {
  name: string;
  description: string | null;
  updatedAt: string;
}

export function fileModels(dir: string, now = () => Date.now()): ModelsApi {
  const modelFile = (id: string) => path.join(dir, `${id}.json`);
  const metaFile = (id: string) => path.join(dir, `${id}.meta.json`);

  return {
    async save(_userId, input) {
      await fs.mkdir(dir, { recursive: true });
      const id = randomBytes(6).toString("hex");
      const meta: Meta = {
        name: input.name,
        description: input.description,
        updatedAt: new Date(now()).toISOString(),
      };
      await fs.writeFile(
        modelFile(id),
        JSON.stringify(stripResultsFromJson(JSON.parse(input.modelJson))),
        "utf-8",
      );
      await fs.writeFile(metaFile(id), JSON.stringify(meta), "utf-8");
      return { ok: true, id, ...meta };
    },

    async load(_userId, id) {
      if (!ID_RE.test(id)) return { ok: false, error: "Model not found." };
      try {
        return {
          ok: true,
          modelJson: await fs.readFile(modelFile(id), "utf-8"),
        };
      } catch {
        return { ok: false, error: "Model not found." };
      }
    },

    async list() {
      let names: string[];
      try {
        names = await fs.readdir(dir);
      } catch {
        return [];
      }
      const out: SavedModelSummary[] = [];
      for (const name of names) {
        const id = name.replace(/\.meta\.json$/, "");
        if (!name.endsWith(".meta.json") || !ID_RE.test(id)) continue;
        try {
          const meta = JSON.parse(
            await fs.readFile(metaFile(id), "utf-8"),
          ) as Meta;
          out.push({ id, ...meta });
        } catch {
          // A half-written pair from an interrupted save: not a model.
        }
      }
      out.sort((a, b) =>
        String(b.updatedAt).localeCompare(String(a.updatedAt)),
      );
      return out.slice(0, 200);
    },
  };
}
