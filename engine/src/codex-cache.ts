import { hasCodex } from "./codex/client";
import type { Model } from "./items";
import { DIR, read, tag, write } from "./agy-cache";

type Msg = Record<string, any>;

const HOME = process.env.HOME!;
const CACHE = `${DIR}/codex.json`;
export const codexCached = (): Msg => read(CACHE);
export const codexCache = (patch: Msg) => write(CACHE, { ...codexCached(), ...patch });
// Before Codex has listed them, the models the Codex CLI last fetched.
function seeded(): Model[] {
  const list: Msg[] = read(`${process.env.CODEX_HOME ?? `${HOME}/.codex`}/models_cache.json`).models ?? [];
  return list.filter((m) => m.visibility === "list").map((m) => ({
    value: m.slug, name: m.display_name ?? m.slug, description: m.description ?? "", efforts: (m.supported_reasoning_levels ?? []).map((r: Msg) => r.effort), resolved: m.slug, fast: false,
  }));
}

export const codexModels = (): Model[] => hasCodex() ? tag(codexCached().models ?? seeded(), "codex") : [];
