import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ServerWebSocket } from "bun";
import type { ChatSession, Client } from "./chat";
import { pastChats, searchChats } from "./agents";
import { refreshGemini } from "./agy-cache";
import { projectServers } from "./projects";
import { summarize } from "./summary";
import { saveSuggestions } from "./suggest";
import type { Cleared } from "./items";
import { LEARNED_FILE, NAME as MACHINE_NAME } from "./machine";
import { HOME, REPLAY, authed } from "./config";
import { open, panes, remember, savePanes, sessions, withKeys } from "./panes";
import { reopen as reopenHandoff } from "./handoffs";
import { post as boardPost } from "./board";

// A chat pane's connection: what it has open, and whether it gave the token.
export type Data = { authed: boolean; session: ChatSession | null; client: Client };
export const viewers = new Set<Data>();
const PROTOCOL = 3;

// Only the app knows what it calls this machine, so panes tell the engine, and sessions and tools read it from there.
function nameMachine(name: string) {
  if (!MACHINE_NAME.test(name) || process.env.HERDR_MACHINE === name || REPLAY) return;
  process.env.HERDR_MACHINE = name;
  mkdirSync(dirname(LEARNED_FILE), { recursive: true });
  writeFileSync(LEARNED_FILE, name + "\n");
}

async function reopen(d: Data, s: ChatSession, session: string | null, cwd: string, backend = s.backend, cleared?: Cleared) {
  s.close();
  sessions.delete(s.key);
  panes[s.key] = { ...panes[s.key], session, cwd, backend: backend === "claude" ? undefined : backend, remote: s.wantRemote, title: undefined, cleared };
  savePanes();
  const next = open(s.key, cwd, backend);
  d.session = next;
  for (const c of s.clients) if (c !== d.client) next.clients.add(c);
  s.clients.clear();
  await next.load();
  next.attach(d.client);
  for (const c of next.clients) if (c !== d.client) next.sendSnapshot(c);
}

// Two chats on one conversation can't see each other's messages, and its transcript forks between them.
export const openIn = (session: string, except: string) =>
  [...sessions.values()].find((x) => x.key !== except && x.state.session === session && (x.clients.size > 0 || x.state.busy))?.key ?? null;

function refuseOpen(ws: ServerWebSocket<Data>, session: string, except: string) {
  const key = openIn(session, except);
  if (key) ws.send(JSON.stringify({ type: "error", message: "This conversation is already open in another chat", openIn: key }));
  return Boolean(key);
}

// A chat key, alone or in a reference like "munin:handoff:<id>", names its pane's session.
function keyedSessions(q: string) {
  const word = q.trim();
  if (!word || /\s/.test(word)) return [];
  const parts = word.split(":");
  for (let i = 0; i < parts.length; i++) {
    const s = panes[parts.slice(i).join(":")]?.session;
    if (s) return [s];
  }
  return [];
}

export function historyReply(m: Record<string, any>) {
  if (REPLAY) return { type: "history", id: m.id ?? null, ranked: true, total: 0, chats: [] };
  const f = m.filters ?? {};
  const filters = { ...(typeof f.repo === "string" && { repo: f.repo }), ...(Array.isArray(f.backend) && { backend: f.backend.map(String) }), ...((f.automated === true || f.automated === "only") && { automated: f.automated as true | "only" }) };
  const q = String(m.q ?? "");
  const r = searchChats(q, { filters, ids: keyedSessions(q), ...(Number.isFinite(m.limit) && { limit: Number(m.limit) }) });
  return { type: "history", id: m.id ?? null, ranked: true, ...r, chats: withKeys(r.chats) };
}

export async function handle(ws: ServerWebSocket<Data>, m: Record<string, any>) {
  const d = ws.data;
  if (m.type === "hello") {
    if (!authed(m.token)) {
      ws.send(JSON.stringify({ type: "error", fatal: true, message: "Wrong token" }));
      return ws.close(4001, "unauthorized");
    }
    d.authed = true;
    return ws.send(JSON.stringify({ type: "hello", v: PROTOCOL, replay: REPLAY, ranked: true }));
  }
  if (!d.authed) return ws.close(4001, "unauthorized");
  if (m.type === "open") {
    if (m.machine) nameMachine(String(m.machine));
    d.session?.detach(d.client);
    const key = String(m.key || crypto.randomUUID());
    const s = open(key, String(m.cwd || HOME), m.backend ? String(m.backend) : undefined);
    d.session = s;
    console.log(`open ${s.key}`);
    await s.load();
    s.attach(d.client);
    if (s.backend === "agy") refreshGemini();
    if (!existsSync(s.cwd)) ws.send(JSON.stringify({ type: "error", message: `${s.cwd} doesn't exist on this machine` }));
    return;
  }
  if (m.type === "history") return ws.send(JSON.stringify(historyReply(m)));
  const s = d.session;
  if (!s) return;
  if (m.type === "older") return ws.send(JSON.stringify(s.older(String(m.before))));
  if (m.type === "search") return ws.send(JSON.stringify(s.search(String(m.q ?? ""))));
  if (m.type === "around") return ws.send(JSON.stringify(s.around(String(m.id))));
  if (m.type === "newer") return ws.send(JSON.stringify(s.newer(String(m.after))));
  if (m.type === "latest") return ws.send(JSON.stringify(s.snapshot()));
  if (m.type === "image") return void s.image(String(m.item), Number(m.i)).then((r) => ws.send(JSON.stringify(r)));
  if (m.type === "sessions") {
    const sessions = REPLAY ? [] : await pastChats(s);
    return ws.send(JSON.stringify({ type: "sessions", sessions }));
  }
  if (m.type === "resume") {
    if (s.state.busy) return ws.send(JSON.stringify({ type: "error", message: "Stop the current turn first" }));
    if (refuseOpen(ws, String(m.id), s.key)) return;
    return reopen(d, s, String(m.id), s.cwd, m.backend ? String(m.backend) : s.backend);
  }
  // Like Claude Code's /clear: a fresh conversation in this pane; the old one stays in history.
  if (m.type === "clear") {
    if (s.state.busy) return ws.send(JSON.stringify({ type: "error", message: "Stop the current turn first" }));
    if (s.handoff) return ws.send(JSON.stringify({ type: "error", message: "A handoff's chat belongs to its handoff; start a new chat instead" }));
    const sid = s.state.session;
    const cleared = sid ? { session: sid, title: s.state.title ?? s.state.first, backend: s.backend === "claude" ? undefined : s.backend } : s.state.cleared ?? undefined;
    return reopen(d, s, null, s.cwd, s.backend, cleared);
  }
  if (m.type === "undo_clear") {
    const c = s.state.cleared;
    if (!c) return ws.send(JSON.stringify({ type: "error", message: "There's no cleared conversation to bring back" }));
    if (s.state.busy || s.state.session || s.n.items.length) return ws.send(JSON.stringify({ type: "error", message: "Undo clear only works on the empty chat /clear left" }));
    if (refuseOpen(ws, c.session, s.key)) return;
    return reopen(d, s, c.session, s.cwd, c.backend ?? "claude");
  }
  if (m.type === "rewind_check") {
    const r = await s.restoreFiles(String(m.id), true).catch(() => null);
    return ws.send(JSON.stringify({ type: "rewind_check", id: m.id, files: r?.canRewind ? (r.filesChanged ?? []) : null, skipped: r?.skippedForFailedBackup ?? 0 }));
  }
  if (m.type === "rewind") {
    if (s.state.busy) return ws.send(JSON.stringify({ type: "error", message: "Stop the current turn first" }));
    try {
      if (m.files) {
        const r = await s.restoreFiles(String(m.id));
        if (!r.canRewind) throw new Error(`Couldn't put the files back: ${r.error ?? "no checkpoint"}`);
      }
      return await reopen(d, s, await s.branch(String(m.id), true), s.cwd);
    } catch (e: any) {
      return ws.send(JSON.stringify({ type: "error", message: e?.message ?? String(e) }));
    }
  }
  if (m.type === "fork") {
    try {
      const key = crypto.randomUUID();
      panes[key] = { session: await s.branch(String(m.id), false), cwd: s.cwd, backend: s.backend === "claude" ? undefined : s.backend };
      savePanes();
      return ws.send(JSON.stringify({ type: "forked", id: m.id, key, cwd: s.cwd }));
    } catch (e: any) {
      return ws.send(JSON.stringify({ type: "error", message: e?.message ?? String(e) }));
    }
  }
  if (m.type === "cwd") {
    if (s.state.session || s.n.items.length) return ws.send(JSON.stringify({ type: "error", message: "The folder can only change before the first message" }));
    const cwd = String(m.cwd);
    if (!existsSync(cwd)) return ws.send(JSON.stringify({ type: "error", message: `${cwd} doesn't exist on this machine` }));
    return reopen(d, s, null, cwd);
  }
  switch (m.type) {
    // Only writing in a closed handoff's chat opens it again; a tab reconnecting doesn't.
    case "prompt": reopenHandoff(s.key); s.clearSuggestion(); return s.prompt(String(m.text ?? ""), Array.isArray(m.images) ? m.images : [], typeof m.id === "string" ? m.id : undefined, m.priority === "later" ? "later" : undefined, true);
    // Yours, straight to the board: the agent here spends no turn on it.
    case "board_post": {
      const text = String(m.text ?? "");
      try {
        const r = await boardPost(s.key, text, { human: true });
        const to = r.at.length ? ` for ${r.at.map((n) => `@${n}`).join(" ")}` : "";
        s.n.notice("info", `You posted ${r.seq ? `#${r.seq}` : "a message"} to the board${to}${r.queued ? " (sending)" : ""}: ${text.split("\n")[0]!.slice(0, 200)}`);
      } catch (e: any) {
        ws.send(JSON.stringify({ type: "error", message: e?.message ?? String(e) }));
      }
      return;
    }
    case "unqueue": return s.unqueue(String(m.id));
    // For every chat on this machine, and the ones it opens later.
    case "suggestions": {
      saveSuggestions(Boolean(m.on));
      for (const x of sessions.values()) x.setSuggestions(Boolean(m.on));
      return;
    }
    case "send_now": return s.sendNow(String(m.id));
    case "interrupt": return s.interrupt();
    case "stop_tool": return s.stopTool(String(m.item));
    case "relate": return s.relate(String(m.path), m.machine ? String(m.machine) : null, Boolean(m.remove));
    case "side_ask": return s.askSide(String(m.text ?? ""));
    case "side_interrupt": return s.side?.interrupt();
    case "side_close": return s.closeSide();
    case "summarize": {
      const id = String(m.id);
      return summarize(s.n.items, String(m.from), s.state.busy)
        .then((text) => ws.send(JSON.stringify({ type: "summary", id, text })))
        .catch((e) => ws.send(JSON.stringify({ type: "summary", id, error: e?.message ?? String(e) })));
    }
    case "view": return s.view(d.client, Boolean(m.on));
    case "answer": return s.answer(m as any);
    case "set": {
      // A model from the other agent starts the chat over on that agent; only an empty chat can.
      if (m.backend && m.backend !== s.backend) {
        if (s.state.session || s.n.items.length) return ws.send(JSON.stringify({ type: "error", message: "Pick the other agent's models before the first message" }));
        await reopen(d, s, null, s.cwd, String(m.backend));
        const { backend: _, ...rest } = m;
        return d.session?.set(rest);
      }
      return s.set(m);
    }
    case "mcp_auth": {
      const server = String(m.server);
      const url = await s.signIn(server).catch((e) => { ws.send(JSON.stringify({ type: "error", message: `Sign-in to ${server} failed: ${e?.message ?? e}` })); return undefined; });
      if (url !== undefined) ws.send(JSON.stringify({ type: "auth", server, url }));
      return;
    }
    case "remote":
      try {
        await s.remote(Boolean(m.enabled));
        remember(s);
      } catch (e: any) {
        ws.send(JSON.stringify({ type: "error", message: `Remote Control: ${e?.message ?? e}` }));
      }
      return;
    case "mcp_list": return ws.send(JSON.stringify({ type: "mcp", servers: await s.servers() }));
    case "mcp_projects": return ws.send(JSON.stringify({ type: "mcp_projects", projects: REPLAY ? [] : projectServers(s.cwd) }));
    case "mcp_tools": return ws.send(JSON.stringify({ type: "mcp_tools", server: String(m.server), tools: await s.tools(String(m.server)).catch(() => []) }));
    case "mcp_action":
      try {
        await s.mcpAction(String(m.server), String(m.action));
      } catch (e: any) {
        ws.send(JSON.stringify({ type: "error", message: `${m.action} ${m.server}: ${e?.message ?? e}` }));
      }
      return ws.send(JSON.stringify({ type: "mcp", servers: await s.servers() }));
    case "mcp_callback": return s.signInCallback(String(m.server), String(m.url)).catch(() => {});
  }
}
