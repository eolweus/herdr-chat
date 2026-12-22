import { existsSync, readFileSync, statSync } from "node:fs";
import { listSessions } from "@anthropic-ai/claude-agent-sdk";
import { AcpClient } from "./acp";
import { AGY_KIND, AcpSession, type AcpKind } from "./acp-session";
import { sideForks } from "./acp-side";
import { hasCodex, withCodex, type CodexClient } from "./codex/client";
import { CodexSession } from "./codex/session";
import { CodexFeed } from "./codex/feed";
import { Normalizer } from "./normalizer";
import { capsOf } from "./caps";
import { Session } from "./session";
import type { ChatSession } from "./chat";
import type { Item, Model } from "./items";
import { agyModels, claudeModels, hasAgy } from "./agy-cache";
import { codexModels } from "./codex-cache";
import { claudeRead } from "./read";
import { HistoryIndex, agySaid, claudeSaid, codexSaid, type Filters, type Found, type Handoffs, type Source } from "./history-index";

type Msg = Record<string, any>;
type Chat = { id: string; title: string; when: number; branch: string | null; cwd: string };
export type PastChat = Chat & { backend: string; snippet?: string };

type Agent = {
  name: string;
  available: () => boolean;
  Session: new (key: string, cwd: string, session: string | null, onSession: (s: ChatSession) => void) => ChatSession;
  // Chats in one folder, or on the whole machine when cwd is null.
  past: (cwd: string | null, live?: ChatSession) => Promise<Chat[]>;
  // A past chat as items, leaving nothing running.
  read: (id: string, cwd: string) => Promise<Item[]>;
};

const HOME = process.env.HOME!;
const CLAUDE_DIR = `${process.env.CLAUDE_CONFIG_DIR ?? `${HOME}/.claude`}/projects`;
const AGY_DIR = `${HOME}/.gemini/antigravity-cli/conversations`;
const CODEX_DIR = `${process.env.CODEX_HOME ?? `${HOME}/.codex`}/sessions`;
// Agents that page their list stop paging once chats are this old; the history index keeps what it has seen.
const RECENT_MS = 90 * 86_400_000;

async function claudePast(cwd: string | null) {
  const list = await listSessions(cwd ? { dir: cwd, limit: 12 } : {});
  return list.filter((x) => !x.archived).map((x) => ({
    id: x.sessionId, title: x.customTitle || x.summary || x.firstPrompt || "Untitled", when: x.lastModified, branch: x.gitBranch ?? null, cwd: x.cwd ?? cwd ?? "",
  }));
}

const lists = new Map<string, { at: number; list: Promise<Chat[]> }>();
const PAGES = 8;

// Without a running agent, a short-lived one lists them; empty chat panes ask often, so the answer is kept a little while.
const acpPast = (kind: AcpKind, has: () => boolean) => async (cwd: string | null, live?: ChatSession) => {
  if (!has()) return [];
  const ask = async (c: AcpClient) => {
    const out: Chat[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < PAGES; page++) {
      const r = await c.request("session/list", { ...(cwd && { cwd }), ...(cursor && { cursor }) }, 30_000);
      out.push(...(r?.sessions ?? []).filter((x: Msg) => !cwd || x.cwd === cwd)
        .map((x: Msg) => ({ id: x.sessionId, title: x.title || "Untitled", when: Date.parse(x.updatedAt) || 0, branch: null, cwd: x.cwd ?? "" })));
      cursor = r?.nextCursor;
      if (!cursor || cwd || (out.at(-1)?.when ?? 0) < Date.now() - RECENT_MS) break;
    }
    return out;
  };
  const running = live instanceof AcpSession && live.kind === kind ? live.client : null;
  if (running && !running.exited) return ask(running);
  return kept(`${kind.backend}:${cwd ?? ""}`, async () => {
    const c = new AcpClient(cwd && existsSync(cwd) ? cwd : HOME, process.env, kind.command(), kind.backend);
    try {
      await c.initialize(kind.initMs, kind.auth?.());
      return await ask(c);
    } finally {
      c.kill();
    }
  });
};

function kept(key: string, f: () => Promise<Chat[]>) {
  const hit = lists.get(key);
  if (hit && Date.now() - hit.at < 30_000) return hit.list;
  const list = f();
  lists.set(key, { at: Date.now(), list });
  list.catch(() => lists.delete(key));
  return list;
}

// Codex's own chats, not the agents a chat spawned.
async function codexPast(cwd: string | null, live?: ChatSession) {
  if (!hasCodex()) return [];
  const ask = async (c: CodexClient) => {
    const out: Chat[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < PAGES; page++) {
      const r: Msg = await c.request("thread/list", { ...(cwd && { cwd }), limit: 50, ...(cursor && { cursor }) }, 30_000);
      out.push(...(r?.data ?? []).filter((x: Msg) => !x.parentThreadId && !x.ephemeral).map((x: Msg) => ({
        id: x.id, title: x.name || x.preview || "Untitled", when: (x.updatedAt ?? 0) * 1000, branch: x.gitInfo?.branch ?? null, cwd: x.cwd ?? "",
      })));
      cursor = r?.nextCursor ?? null;
      if (!cursor || cwd || (out.at(-1)?.when ?? 0) < Date.now() - RECENT_MS) break;
    }
    return out;
  };
  const running = live instanceof CodexSession ? live.client : null;
  if (running && !running.exited) return ask(running);
  return kept(`codex:${cwd ?? ""}`, () => withCodex(cwd ?? HOME, ask));
}

async function codexRead(id: string, cwd: string) {
  const r = await withCodex(cwd, (c) => c.request("thread/read", { threadId: id, includeTurns: true }, 60_000));
  const n = new Normalizer(cwd);
  new CodexFeed(n).replay(r?.thread?.turns ?? []);
  return n.items;
}

// A past chat through a short-lived agent's session/load.
const acpRead = (Kind: typeof AcpSession) => async (id: string, cwd: string) => {
  const s = new Kind(`read:${id}`, cwd, id, () => {});
  try {
    await s.load();
    const failed = s.n.items.find((i) => i.kind === "notice" && i.level === "error");
    if (failed && !s.n.items.some((i) => i.kind === "user" || i.kind === "text")) throw new Error(failed.kind === "notice" ? failed.text : "");
    return s.n.items;
  } finally {
    s.close();
  }
};

const agyList = acpPast(AGY_KIND, hasAgy);
const agyPast = async (cwd: string | null, live?: ChatSession) => {
  const side = sideForks();
  return (await agyList(cwd, live)).filter((x) => !side.has(x.id));
};

export const AGENTS: Record<string, Agent> = {
  claude: { name: "Claude", available: () => Boolean(Bun.which("claude") || existsSync(`${HOME}/.local/bin/claude`)), Session, past: claudePast, read: claudeRead },
  agy: { name: AGY_KIND.name, available: hasAgy, Session: AcpSession, past: agyPast, read: acpRead(AcpSession) },
  codex: { name: "Codex", available: hasCodex, Session: CodexSession, past: codexPast, read: codexRead },
};

const MODELS: Record<string, () => Model[]> = { claude: claudeModels, agy: agyModels, codex: codexModels };

// For handoffs that need a backend with a capability or a model, and for the pane.
export const agentList = () => Object.entries(AGENTS).map(([backend, a]) => {
  const available = a.available();
  return { backend, name: a.name, available, caps: capsOf(backend), models: available ? (MODELS[backend]?.() ?? []).map((m) => m.value) : [] };
});

export const agentFor = (backend: string | undefined) => AGENTS[backend ?? "claude"] ?? AGENTS.claude!;

const each = <T>(f: (backend: string, a: Agent) => Promise<T[]>) =>
  Promise.all(Object.entries(AGENTS).map(([backend, a]) => f(backend, a).catch(() => [] as T[]))).then((l) => l.flat());

// Every agent's chats in this folder, newest first.
export async function pastChats(s: ChatSession, limit = 12): Promise<PastChat[]> {
  const all = await each((backend, a) => a.past(s.cwd, s).then((l) => l.map((x) => ({ ...x, backend }))));
  return all.filter((x) => x.id !== s.state.session).sort((a, b) => b.when - a.when).slice(0, limit);
}

const scan = (dir: string, glob: string, id: (f: string) => string | null | undefined) => {
  const out = new Map<string, string>();
  try { for (const f of new Bun.Glob(glob).scanSync(dir)) { const k = id(f); if (k) out.set(k, `${dir}/${f}`); } } catch {}
  return out;
};
const base = (f: string) => f.slice(f.lastIndexOf("/") + 1);
const SOURCES: Source[] = [
  { backend: "claude", name: "Claude", list: () => claudePast(null), files: () => scan(CLAUDE_DIR, "*/*.jsonl", (f) => base(f).replace(/\.jsonl$/, "")), said: claudeSaid },
  { backend: "codex", name: "Codex", slow: true, list: () => codexPast(null), files: () => scan(CODEX_DIR, "*/*/*/rollout-*.jsonl", (f) => f.match(/([0-9a-f-]{36})\.jsonl$/)?.[1]), said: codexSaid },
  { backend: "agy", name: AGY_KIND.name, slow: true, list: () => agyPast(null), files: () => scan(AGY_DIR, "*.db", (f) => f.replace(/\.db$/, "")), whole: agySaid },
];

// One JSON line per run of a scheduled job, appended by dotfiles' scheduled-chat: {job, title, session?, handoff?}.
const RUNS = process.env.SCHEDULED_CHAT_RUNS ?? `${HOME}/.local/state/scheduled-chats/runs.jsonl`;
let runs = { mtime: -1, map: new Map<string, string>() };
export function scheduledRuns(path = RUNS): Map<string, string> {
  let mtime = 0;
  try { mtime = statSync(path).mtimeMs; } catch { return new Map(); }
  if (mtime === runs.mtime) return runs.map;
  const map = new Map<string, string>();
  for (const line of readFileSync(path, "utf8").split("\n")) {
    try {
      const r = JSON.parse(line), kind = String(r.title || r.job || "");
      if (!kind) continue;
      for (const id of [r.session, r.handoff]) if (typeof id === "string" && id) map.set(id, kind);
    } catch {}
  }
  runs = { mtime, map };
  return map;
}

let index: HistoryIndex | null = null, handoffs: Handoffs | null = null;
export const historyIndex = () => (index ??= new HistoryIndex(process.env.HERDR_CHAT_HISTORY_DB ?? `${HOME}/.local/state/herdr-chat/history.db`, SOURCES, handoffs, () => scheduledRuns()));
// Set by panes, which knows which session belongs to which handoff and imports this module.
export const useHandoffs = (h: Handoffs) => { handoffs = h; if (index) index.handoffs = h; };
export const useHistoryIndex = (ix: HistoryIndex) => { index = ix; };

// Every chat on this machine, ranked against q, from the index; what changed since the last search is read in the background.
export function searchChats(q: string, o: { filters?: Filters; limit?: number; ids?: string[] } = {}): Found {
  const ix = historyIndex();
  ix.refresh();
  return ix.search(q, o);
}
