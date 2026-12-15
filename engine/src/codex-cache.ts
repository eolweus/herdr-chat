import { existsSync } from "node:fs";
import type { Model } from "./items";
import { DIR, read, tag, write } from "./agy-cache";

type Msg = Record<string, any>;

const HOME = process.env.HOME!;
const CACHE = `${DIR}/codex.json`;
// Pinned, so starting a chat never runs a newer npm release than the one checked here.
const PACKAGE = "@agentclientprotocol/codex-acp@2.15.0";

// An installed codex-acp, else the npm package through Bun, which fetches it once.
export function codexCommand(): string[] {
  const set = process.env.HERDR_CHAT_CODEX_ACP;
  if (set) return set.split(" ").filter(Boolean);
  const installed = Bun.which("codex-acp");
  return installed ? [installed] : [process.execPath, "x", PACKAGE];
}

// Signed in with `codex login` or given an API key; without either, codex-acp can't run a turn.
export const hasCodex = () => Boolean(process.env.HERDR_CHAT_CODEX_ACP || Bun.which("codex-acp") || existsSync(`${HOME}/.codex/auth.json`) || process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY);

export const codexCached = (): Msg => read(CACHE);
export const codexCache = (patch: Msg) => write(CACHE, { ...codexCached(), ...patch });
// Before codex-acp has listed them, the models the Codex CLI last fetched.
function seeded(): Model[] {
  const list: Msg[] = read(`${process.env.CODEX_HOME ?? `${HOME}/.codex`}/models_cache.json`).models ?? [];
  return list.filter((m) => m.visibility === "list").map((m) => ({
    value: m.slug, name: m.display_name ?? m.slug, description: m.description ?? "", efforts: (m.supported_reasoning_levels ?? []).map((r: Msg) => r.effort), resolved: m.slug, fast: false,
  }));
}

export const codexModels = (): Model[] => hasCodex() ? tag(codexCached().models ?? seeded(), "codex") : [];

// codex-acp opens no session until told which sign-in to use; a `codex login` wins over an API key.
export const codexAuth = () => (!existsSync(`${process.env.CODEX_HOME ?? `${HOME}/.codex`}/auth.json`) && (process.env.CODEX_API_KEY || process.env.OPENAI_API_KEY) ? "api-key" : "chat-gpt");
