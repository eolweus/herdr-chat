import { Database } from "bun:sqlite";
import { existsSync, statSync } from "node:fs";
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

type Msg = Record<string, any>;
type Chat = { id: string; title: string; when: number; branch: string | null; cwd: string };
export type PastChat = Chat & { backend: string; snippet?: string };

type Agent = {
  name: string;
  available: () => boolean;
  Session: new (key: string, cwd: string, session: string | null, onSession: (s: ChatSession) => void) => ChatSession;
  // Chats in one folder, or on the whole machine when cwd is null.
  past: (cwd: string | null, live?: ChatSession) => Promise<Chat[]>;
  // Each chat whose messages contain q, with the text around it.
  grep: (q: string) => Promise<Map<string, string>>;
  // A past chat as items, leaving nothing running.
  read: (id: string, cwd: string) => Promise<Item[]>;
};

const HOME = process.env.HOME!;
const CLAUDE_DIR = `${process.env.CLAUDE_CONFIG_DIR ?? `${HOME}/.claude`}/projects`;
const AGY_DIR = `${HOME}/.gemini/antigravity-cli/conversations`;
const CODEX_DIR = `${process.env.CODEX_HOME ?? `${HOME}/.codex`}/sessions`;
// The history pane looks this far back; older chats are rarely what you're after.
const RECENT_MS = 90 * 86_400_000;
const recent = (dir: string, glob: string) => {
  const since = Date.now() - RECENT_MS;
  return [...new Bun.Glob(glob).scanSync(dir)].filter((f) => { try { return statSync(`${dir}/${f}`).mtimeMs >= since; } catch { return false; } });
};
const escape = (q: string) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// The first match in each file, as `path:text`; a session's id is its file's name.
async function rg(dir: string, files: string[], args: string[]) {
  if (!files.length) return new Map<string, string>();
  const p = Bun.spawn(["rg", "--no-heading", "--with-filename", "-i", "-o", "-m", "1", ...args, "--", ...files], { cwd: dir, stdout: "pipe", stderr: "ignore" });
  const timer = setTimeout(() => p.kill(), 20_000);
  const out = await new Response(p.stdout).text();
  clearTimeout(timer);
  const found = new Map<string, string>();
  for (const line of out.split("\n")) {
    const m = line.match(/^(.*?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.(?:jsonl|db)):(.*)$/);
    if (m && !found.has(m[2]!)) found.set(m[2]!, m[3]!);
  }
  return found;
}

function around(text: string, q: string) {
  const i = text.toLowerCase().indexOf(q.toLowerCase());
  const s = text.slice(Math.max(0, i - 50), i + q.length + 70).replace(/\s+/g, " ").trim();
  return (i > 50 ? "…" : "") + s;
}

async function claudePast(cwd: string | null) {
  const list = await listSessions(cwd ? { dir: cwd, limit: 12 } : {});
  return list.filter((x) => !x.archived).map((x) => ({
    id: x.sessionId, title: x.customTitle || x.summary || x.firstPrompt || "Untitled", when: x.lastModified, branch: x.gitBranch ?? null, cwd: x.cwd ?? cwd ?? "",
  }));
}

// Only text the user or Claude wrote, not paths and ids in the transcript's other fields.
async function claudeGrep(q: string) {
  const q1 = escape(q), any = `(?:[^"\\\\]|\\\\.)`;
  // Text that opens with a tag is a note the harness added (<system-reminder>, <command-name>), not the conversation.
  const text = `"(?:text|content)":"(?:${q1}|[^<"\\\\]${any}{0,4000}?${q1})${any}{0,80}`;
  const found = await rg(CLAUDE_DIR, recent(CLAUDE_DIR, "*/*.jsonl"), ["-e", text]);
  for (const [id, raw] of found) {
    let s = raw.replace(/^"(?:text|content)":"/, "");
    try { s = JSON.parse(`"${s.replace(/\\$/, "")}"`); } catch {}
    found.set(id, around(s, q));
  }
  return found;
}

const lists = new Map<string, { at: number; list: Promise<Chat[]> }>();
const PAGES = 8;

// Without a running agent, a short-lived one lists them; empty chat panes ask often, so the answer is kept a little while.
const acpPast = (kind: AcpKind, has: () => boolean) => async (cwd: string | null, live?: ChatSession) => {
  if (!has()) return [];
  const ask = async (c: AcpClient) => {
    const out: Chat[] = [];
    let cursor: string | undefined;
    // Codex pages its list; the history pane only looks back RECENT_MS.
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

// Each agy conversation is a SQLite file; its steps hold the messages as protobuf with readable text, and the system prompt sits elsewhere.
async function agyGrep(q: string) {
  const found = new Map<string, string>();
  if (!hasAgy()) return found;
  const needle = q.toLowerCase();
  for (const f of recent(AGY_DIR, "*.db")) {
    let db: Database | null = null;
    try {
      // Read-only needs agy's lock files; a conversation agy isn't using has none, and nothing writes it then.
      try { db = new Database(`${AGY_DIR}/${f}`, { readonly: true }); db.query("select 1 from steps limit 1").get(); }
      catch { db?.close(); db = new Database(`file:${AGY_DIR}/${f}?immutable=1`, { readonly: true }); }
      for (const r of db.query("select step_payload from steps order by idx").all() as { step_payload: Uint8Array | null }[]) {
        if (!r.step_payload) continue;
        const text = Buffer.from(r.step_payload).toString("utf8");
        const i = text.toLowerCase().indexOf(needle);
        if (i < 0) continue;
        const run = /[\x00-\x08\x0e-\x1f\ufffd]/;
        let a = i, b = i + q.length;
        while (a > 0 && i - a < 200 && !run.test(text[a - 1]!)) a--;
        while (b < text.length && b - i < 200 && !run.test(text[b]!)) b++;
        found.set(f.replace(/\.db$/, ""), around(text.slice(a, b), q));
        break;
      }
    } catch {
    } finally {
      db?.close();
    }
  }
  return found;
}

// Codex keeps each chat as a JSONL rollout; only what the person and Codex said, not tool output or instructions.
async function codexGrep(q: string) {
  if (!existsSync(CODEX_DIR)) return new Map<string, string>();
  const any = `(?:[^"\\\\]|\\\\.)`;
  const text = `"type":"(?:user_message|agent_message)","message":"${any}{0,4000}?${escape(q)}${any}{0,80}`;
  const found = await rg(CODEX_DIR, recent(CODEX_DIR, "*/*/*/rollout-*.jsonl"), ["-e", text]);
  for (const [id, raw] of found) {
    let s = raw.replace(/^"type":"\w+","message":"/, "");
    try { s = JSON.parse(`"${s.replace(/\\$/, "")}"`); } catch {}
    found.set(id, around(s, q));
  }
  return found;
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
const notSide = (found: Map<string, string>) => {
  for (const id of sideForks()) found.delete(id);
  return found;
};

export const AGENTS: Record<string, Agent> = {
  claude: { name: "Claude", available: () => Boolean(Bun.which("claude") || existsSync(`${HOME}/.local/bin/claude`)), Session, past: claudePast, grep: claudeGrep, read: claudeRead },
  agy: { name: AGY_KIND.name, available: hasAgy, Session: AcpSession, past: agyPast, grep: (q) => agyGrep(q).then(notSide), read: acpRead(AcpSession) },
  codex: { name: "Codex", available: hasCodex, Session: CodexSession, past: codexPast, grep: codexGrep, read: codexRead },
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

// Every chat on this machine whose title or messages match q; the newest ones when q is empty.
export async function searchChats(q: string, limit = 100): Promise<PastChat[]> {
  q = q.trim();
  const all = await each(async (backend, a) => {
    const [chats, hits] = await Promise.all([a.past(null), q ? a.grep(q) : new Map<string, string>()]);
    return chats.filter((c) => c.when >= Date.now() - RECENT_MS).filter((c) => !q || hits.has(c.id) || c.title.toLowerCase().includes(q.toLowerCase()))
      .map((c) => ({ ...c, backend, ...(hits.has(c.id) && { snippet: hits.get(c.id) }) }));
  });
  return all.sort((a, b) => b.when - a.when).slice(0, limit);
}
