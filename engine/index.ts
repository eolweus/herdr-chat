import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { dirname } from "node:path";
import type { ServerWebSocket } from "bun";
import { Session, userSettings, type Client, type Handoff } from "./src/session";
import { ReplaySession } from "./src/replay";
import { AGENTS, agentFor, agentList, pastChats, searchChats } from "./src/agents";
import { chatText, indexed, remember as index, render } from "./src/read";
import { currentMembers, moveToHardware, publicKeys, setMembers, signMembers } from "./src/keys";
import { serveRead, readDoc, readTerm, setClosedByDefault } from "./src/serve";
import { allowScreening } from "./src/acp-session";
import * as board from "./src/board";
import { clearWarnings, hubClose, hubData, hubMessage, hubOpen, membersChanged, on as onHub, request as hubRequest, setHub, startHub, status as hubStatus, type HubData } from "./src/hub";
import { refreshLimits } from "./src/limits";
import { refreshGemini } from "./src/agy-cache";
import { projectServers } from "./src/projects";
import { processes } from "./src/memory";
import { summarize } from "./src/summary";
import { CONTINUE, Running, cutOff } from "./src/running";
import type { Cleared, Item, Related } from "./src/items";
import { relatedStore } from "./src/related";
import { LEARNED_FILE, NAME as MACHINE_NAME, configuredName, machineName } from "./src/machine";

let onMac = false;

const PROTOCOL = 3;
const HOME = process.env.HOME!;
const PORT = Number(process.env.HERDR_CHAT_PORT ?? 7777);
const HOSTS = (process.env.HERDR_CHAT_HOSTS ?? "127.0.0.1").split(",").filter(Boolean);
const TOKEN_FILE = `${HOME}/.config/herdr-chat/token`;
const PANES_FILE = process.env.HERDR_CHAT_PANES ?? `${HOME}/.local/state/herdr-chat/panes.json`;
const MACHINE_FILE = LEARNED_FILE;
if (!process.env.HERDR_MACHINE) process.env.HERDR_MACHINE = configuredName() ?? undefined;

// Only the app knows what it calls this machine, so panes tell the engine, and sessions and tools read it from there.
function nameMachine(name: string) {
  if (!MACHINE_NAME.test(name) || process.env.HERDR_MACHINE === name || replay >= 0) return;
  process.env.HERDR_MACHINE = name;
  mkdirSync(dirname(MACHINE_FILE), { recursive: true });
  writeFileSync(MACHINE_FILE, name + "\n");
}

for (const level of ["log", "warn", "error"] as const) {
  const out = console[level].bind(console);
  console[level] = (...args: unknown[]) => out(new Date().toLocaleString("sv-SE"), ...args);
}
process.on("uncaughtException", (e) => console.error("uncaught:", e));
process.on("unhandledRejection", (e) => console.error("unhandled rejection:", e));
process.on("SIGTERM", () => {
  console.log("stopping (SIGTERM)");
  try { running?.save(true); } catch (e) { console.error("couldn't save running chats:", e); }
  process.exit(0);
});

const replay = process.argv.indexOf("--replay");
if (replay >= 0) { ReplaySession.fixture = process.argv[replay + 1]!; relatedStore.off = true; }
else {
  if (process.env.HERDR_CHAT_HARDWARE_KEYS === "1") {
    try { const k = await moveToHardware(); console.log(`keys: ${k.kind} machine key ready; herdr-members sync on the Mac publishes it`); }
    catch (e) { console.warn(`keys: staying on the file key: ${e}`); }
  }
  publicKeys();
  onHub("read", (from, p) => serveRead(from, p, { chat: readChat, chatCwd: async (t) => (await findChat(t))?.cwd ?? null }));
  // The Mac's engine (it holds the app key, or nothing on the network can reach it): every handoff waits for you, and readers need a policy.
  const isMac = process.env.HERDR_CHAT_APPROVE_HANDOFFS === "1" || existsSync(`${process.env.HERDR_CHAT_CONFIG ?? `${HOME}/.config/herdr-chat`}/app-key.ssh.pub`)
    || HOSTS.every((h) => h === "127.0.0.1" || h === "::1" || h === "localhost");
  setClosedByDefault(isMac);
  onMac = isMac;
  allowScreening(!isMac);
  board.startBoard({ approveAll: isMac });
  startHub();
  refreshLimits();
  setInterval(() => refreshLimits(), 5 * 60_000);
  // Each check is a fresh agy sign-in, so it runs only while an Antigravity chat is open on this machine.
  setInterval(() => { if (agyOpen()) refreshGemini(); }, 5 * 60_000);
}

function token(): string {
  if (existsSync(TOKEN_FILE)) return readFileSync(TOKEN_FILE, "utf8").trim();
  mkdirSync(dirname(TOKEN_FILE), { recursive: true });
  const t = randomBytes(32).toString("hex");
  writeFileSync(TOKEN_FILE, t + "\n", { mode: 0o600 });
  chmodSync(TOKEN_FILE, 0o600);
  return t;
}

const TOKEN = Buffer.from(token());

type Pane = { session: string | null; cwd: string; backend?: string; remote?: boolean; handoff?: Handoff; closed?: string; preamble?: string; title?: string; related?: Related[]; cleared?: Cleared };
const panes: Record<string, Pane> = existsSync(PANES_FILE) ? JSON.parse(readFileSync(PANES_FILE, "utf8")) : {};
function savePanes() {
  mkdirSync(dirname(PANES_FILE), { recursive: true });
  writeFileSync(PANES_FILE, JSON.stringify(panes, null, 2));
}

// Older engines kept related docs per pane; they belong to the conversation now.
for (const p of Object.values(panes)) {
  if (p.related?.length && p.session && !relatedStore.get(p.session)) relatedStore.set(p.session, p.related);
  delete p.related;
}

const sessions = new Map<string, Session>();
const RUNNING_FILE = `${dirname(PANES_FILE)}/running.json`;
const running = replay < 0 ? new Running(RUNNING_FILE, () => sessions.values()) : null;

const agyOpen = () => [...sessions.values()].some((s) => s.backend === "agy" && s.clients.size > 0);

function remember(s: Session) {
  const was = panes[s.key];
  if (s.state.session && s.state.cleared) s.n.setState({ cleared: null });
  panes[s.key] = { session: s.state.session, cwd: s.launch, backend: s.backend === "claude" ? undefined : s.backend, remote: s.wantRemote, handoff: s.handoff ?? undefined, closed: was?.closed, preamble: s.preamble ?? undefined, title: s.state.title ?? undefined, cleared: s.state.session ? undefined : was?.cleared };
  if (replay < 0) savePanes();
  if (replay < 0 && s.state.session) index(s.state.session, { backend: s.backend, cwd: s.launch, key: s.key });
}

type Found = { backend: string; session: string; cwd: string; key?: string; live?: Session };

// A pane key or a session id, from any backend, open or not.
async function findChat(target: string): Promise<Found | null> {
  const live = sessions.get(target), p = panes[target];
  if (live?.state.session) return { backend: live.backend, session: live.state.session, cwd: live.launch, key: target, live };
  if (p?.session) return { backend: p.backend ?? "claude", session: p.session, cwd: p.cwd, key: target };
  const known = indexed(target);
  if (known) return { backend: known.backend, session: target, cwd: known.cwd, key: known.key };
  for (const [backend, a] of Object.entries(AGENTS)) {
    const hit = (await a.past(null).catch(() => [])).find((c) => c.id === target);
    if (hit) {
      index(hit.id, { backend, cwd: hit.cwd });
      return { backend, session: hit.id, cwd: hit.cwd };
    }
  }
  return null;
}

async function readChat(target: string, tail: number) {
  const f = await findChat(target);
  if (!f) return { error: `no chat ${target} on this machine` };
  let items;
  try { items = f.live?.isLoaded ? f.live.n.items : await agentFor(f.backend).read(f.session, f.cwd); }
  catch (e: any) { return { error: `couldn't read ${target} (${f.backend}): ${e?.message ?? e}` }; }
  const p = f.key ? panes[f.key] : undefined;
  const head = `# Herdr chat ${f.key ?? f.session} on ${process.env.HERDR_MACHINE ?? "this machine"} · ${f.cwd} · ${f.backend}` + (p?.closed ? `\n(closed ${p.closed})` : "");
  return { text: render(head, chatText(items), tail), backend: f.backend, session: f.session };
}

function open(key: string, cwd: string, backend?: string): Session {
  const live = sessions.get(key);
  if (live) return live;
  const known = replay < 0 ? panes[key] : undefined;
  const Kind = replay >= 0 ? ReplaySession : agentFor(known?.backend ?? backend).Session;
  const s = new Kind(key, known?.cwd ?? cwd, known?.session ?? null, remember);
  s.handoff = known?.handoff ?? null;
  s.preamble = known?.preamble ?? null;
  if (known?.title && known.session) s.n.setState({ title: known.title });
  if (known?.cleared && !known.session) s.n.setState({ cleared: known.cleared });
  sessions.set(key, s);
  if (replay < 0 && (known?.remote ?? userSettings().remoteControlAtStartup === true) && existsSync(s.cwd)) s.remote(true).catch(() => {});
  return s;
}

// A closed handoff's session reopens under its board key, so it shows under its sender again.
function withHandoffs<T extends { id: string }>(chats: T[]) {
  const keys = new Map(Object.entries(panes).filter(([, p]) => p.handoff && p.closed && p.session).map(([k, p]) => [p.session!, k]));
  return chats.map((c) => (keys.has(c.id) ? { ...c, handoffKey: keys.get(c.id) } : c));
}

async function reopen(d: Data, s: Session, session: string | null, cwd: string, backend = s.backend, cleared?: Cleared) {
  s.close();
  sessions.delete(s.key);
  panes[s.key] = { ...panes[s.key], session, cwd, backend: backend === "claude" ? undefined : backend, remote: s.wantRemote, title: undefined, cleared };
  if (replay < 0) savePanes();
  const next = open(s.key, cwd, backend);
  d.session = next;
  for (const c of s.clients) if (c !== d.client) next.clients.add(c);
  s.clients.clear();
  await next.load();
  next.attach(d.client);
  for (const c of next.clients) if (c !== d.client) next.sendSnapshot(c);
}

type Data = { authed: boolean; session: Session | null; client: Client };
const viewers = new Set<Data>();

function authed(t: unknown) {
  const b = Buffer.from(String(t ?? ""));
  return b.length === TOKEN.length && timingSafeEqual(b, TOKEN);
}

async function handle(ws: ServerWebSocket<Data>, m: Record<string, any>) {
  const d = ws.data;
  if (m.type === "hello") {
    if (!authed(m.token)) {
      ws.send(JSON.stringify({ type: "error", fatal: true, message: "Wrong token" }));
      return ws.close(4001, "unauthorized");
    }
    d.authed = true;
    return ws.send(JSON.stringify({ type: "hello", v: PROTOCOL, replay: replay >= 0 }));
  }
  if (!d.authed) return ws.close(4001, "unauthorized");
  if (m.type === "open") {
    if (m.machine) nameMachine(String(m.machine));
    d.session?.detach(d.client);
    const was = panes[String(m.key)];
    // A tab left open on a closed handoff reconnects without `reopen`; it's showing the handoff, so it's live again.
    if (was?.handoff && was.closed) {
      delete was.closed;
      if (replay < 0) savePanes();
    }
    const s = open(String(m.key || crypto.randomUUID()), String(m.cwd || HOME), m.backend ? String(m.backend) : undefined);
    d.session = s;
    console.log(`open ${s.key}`);
    await s.load();
    s.attach(d.client);
    if (s.backend === "agy") refreshGemini();
    if (!existsSync(s.cwd)) ws.send(JSON.stringify({ type: "error", message: `${s.cwd} doesn't exist on this machine` }));
    return;
  }
  if (m.type === "history") return ws.send(JSON.stringify({ type: "history", id: m.id ?? null, chats: replay >= 0 ? [] : withHandoffs(await searchChats(String(m.q ?? ""))) }));
  const s = d.session;
  if (!s) return;
  if (m.type === "older") return ws.send(JSON.stringify(s.older(String(m.before))));
  if (m.type === "search") return ws.send(JSON.stringify(s.search(String(m.q ?? ""))));
  if (m.type === "around") return ws.send(JSON.stringify(s.around(String(m.id))));
  if (m.type === "newer") return ws.send(JSON.stringify(s.newer(String(m.after))));
  if (m.type === "latest") return ws.send(JSON.stringify(s.snapshot()));
  if (m.type === "image") return void s.image(String(m.item), Number(m.i)).then((r) => ws.send(JSON.stringify(r)));
  if (m.type === "sessions") {
    const sessions = replay >= 0 ? [] : await pastChats(s);
    return ws.send(JSON.stringify({ type: "sessions", sessions }));
  }
  if (m.type === "resume") {
    if (s.state.busy) return ws.send(JSON.stringify({ type: "error", message: "Stop the current turn first" }));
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
    return reopen(d, s, c.session, s.cwd, c.backend ?? "claude");
  }
  if (m.type === "rewind_check") {
    const r = await s.restoreFiles(String(m.id), true).catch(() => null);
    return ws.send(JSON.stringify({ type: "rewind_check", id: m.id, files: r?.canRewind ? (r.filesChanged ?? []) : null }));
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
      panes[key] = { session: await s.branch(String(m.id), false), cwd: s.cwd };
      if (replay < 0) savePanes();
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
    case "prompt": return s.prompt(String(m.text ?? ""), Array.isArray(m.images) ? m.images : [], typeof m.id === "string" ? m.id : undefined, m.priority === "later" ? "later" : undefined, true);
    case "unqueue": return s.unqueue(String(m.id));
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
    case "mcp_projects": return ws.send(JSON.stringify({ type: "mcp_projects", projects: replay >= 0 ? [] : projectServers(s.cwd) }));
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

// For `board` and the sidebar: handoff sessions run here with no pane attached.
const json = (o: unknown, status = 200) => Response.json(o, { status });

function handoffs() {
  // A handoff closed while its tab stays open is still that tab's handoff, so the sidebar keeps it under its sender.
  const shown = new Set([...viewers].map((d) => d.session?.key));
  return Object.entries(panes).filter(([key, p]) => p.handoff && (!p.closed || shown.has(key))).map(([key, p]) => {
    const s = sessions.get(key);
    return {
      key, cwd: p.cwd, session: p.session, ...p.handoff!, message: undefined,
      status: s?.activity ?? "idle", title: p.handoff!.title, name: s?.state.title ?? null, closed: p.closed ?? null,
    };
  });
}

// The chat up to the prompt, from the last two messages you sent, so the inbox shows what led to it.
function recent(items: Item[], upTo: number) {
  const before = items.slice(0, upTo);
  let from = before.length;
  for (let users = 0; from > 0 && users < 2;) if (before[--from]!.kind === "user") users++;
  return before.slice(from).flatMap((i): Record<string, unknown>[] => {
    if (i.kind === "user" || i.kind === "text") return i.text ? [{ id: i.id, kind: i.kind, text: i.text.slice(0, 8000) }] : [];
    if (i.kind === "tool" && !i.parent) return [{ id: i.id, kind: "tool", verb: i.verb, meta: i.meta, status: i.status }];
    return [];
  }).slice(-60);
}

// Each live session's open permission prompt, question or MCP request, for the Needs you inbox.
function pending() {
  return [...sessions.values()].flatMap((s) => {
    const at = s.n.items.findIndex((i) => (i.kind === "permission" || i.kind === "question" || i.kind === "elicitation") && i.state === "pending");
    if (at < 0) return [];
    return [{ key: s.key, cwd: s.cwd, title: s.state.title ?? s.handoff?.title ?? s.state.first ?? null, backend: s.state.backend, handoff: Boolean(s.handoff), item: s.n.items[at], recent: recent(s.n.items, at) }];
  });
}

async function api(req: Request, path: string): Promise<Response> {
  if (!authed(req.headers.get("authorization")?.replace(/^Bearer /, ""))) return json({ error: "unauthorized" }, 401);
  if (req.method === "GET" && path === "/api/handoffs") return json({ handoffs: handoffs() });
  if (req.method === "GET" && path === "/api/pending") return json({ pending: pending(), held: board.held() });
  if (req.method === "GET" && path === "/api/keys") return json({ machine: process.env.HERDR_MACHINE ?? null, ...publicKeys() });
  if (req.method === "GET" && path === "/api/members") return json({ list: currentMembers() });
  if (req.method === "GET" && path === "/api/hub") return json(hubStatus());
  if (req.method === "GET" && path === "/api/agents") return json({ agents: agentList() });
  const url = new URL(req.url);
  if (req.method === "GET" && path === "/api/board/list") return json({ msgs: url.searchParams.get("re") ? board.list({ re: url.searchParams.get("re")!, all: true }) : board.list({ all: url.searchParams.get("all") === "1" }) });
  if (req.method === "GET" && path === "/api/board/inbox") return json({ msgs: board.inbox() });
  if (req.method === "GET" && path === "/api/board/get") {
    const e = board.get(url.searchParams.get("id") ?? "");
    return e ? json({ msg: e, files: e.files?.length ? board.filesOf(e.id) : null }) : json({ error: "no such message" }, 404);
  }
  if (req.method === "GET" && path === "/api/status") {
    const key = url.searchParams.get("key") ?? "";
    const s = sessions.get(key);
    const p = panes[key];
    if (!s && !p) return json({ exists: false });
    return json({ exists: true, live: Boolean(s), closed: p?.closed ?? null, status: s?.activity ?? "idle" });
  }
  if (req.method !== "POST") return json({ error: "not found" }, 404);
  const b = (await req.json().catch(() => ({}))) as Record<string, any>;
  // `herdr-show`: a file on this machine opens in the Files viewer beside the asking chat, or beside any open chat.
  // With `layer` (a docmark layer file) it opens as a companion view of those highlights, at `highlight`.
  if (path === "/api/show") {
    const file = String(b.path ?? "");
    if (!file.startsWith("/") || !existsSync(file)) return json({ error: `${file} doesn't exist on this machine` }, 400);
    const own = sessions.get(String(b.key ?? ""));
    const s = own?.clients.size ? own : [...sessions.values()].find((x) => x.clients.size);
    if (!s) return json({ error: "No chat pane is open on this machine's engine to show it beside" }, 409);
    const mark = typeof b.layer === "string" ? { layer: b.layer, chat: b.chat ? String(b.chat) : null, highlight: b.highlight ? String(b.highlight) : null } : null;
    for (const c of s.clients) c.send({ type: "show_file", path: file, line: Number(b.line) || null, ...(mark ? { mark } : {}) });
    return json({ ok: true });
  }
  if (path === "/api/keys/hardware") {
    try { return json({ machine: process.env.HERDR_MACHINE ?? null, ...(await moveToHardware()) }); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/members/sign") {
    // Only an engine nothing on the network can reach may hold the app key: the Mac's.
    if (!HOSTS.every((h) => h === "127.0.0.1" || h === "::1" || h === "localhost")) return json({ error: "only an engine listening on 127.0.0.1 alone can sign member lists" }, 403);
    const hub = !("hub" in b) ? undefined : b.hub ? { machine: String(b.hub.machine ?? ""), url: String(b.hub.url ?? "") } : null;
    try { return json({ list: await signMembers(Array.isArray(b.members) ? b.members : [], b.screen ? String(b.screen) : undefined, hub) }); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/members/set") {
    try { const r = setMembers(b.list); membersChanged(); return json(r); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/hub/set") {
    try { return json(setHub({ url: b.url ? String(b.url) : null, serve: Boolean(b.serve) })); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/hub/clear") return json(clearWarnings(String(b.machine ?? "")));
  if (path === "/api/hub/ping") {
    const at = Date.now();
    try { const r = await hubRequest(String(b.to ?? ""), "ping", { at }, 15_000); return json({ ok: !r?.error, ms: Date.now() - at, ...r }); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 502); }
  }
  if (path.startsWith("/api/board/")) {
    try {
      if (path === "/api/board/post") return json({ msg: await board.post(b as board.PostInput) });
      if (path === "/api/board/set") return json({ state: board.listenerSet(String(b.id), b.state ?? {}) });
      if (path === "/api/board/approve") return json({ state: await board.approve(String(b.id), Boolean(b.approve), b.note ? String(b.note) : "") });
      if (path === "/api/board/import") return json({ imported: (Array.isArray(b.msgs) ? b.msgs : []).filter((m: any) => board.importLegacy(m)).length });
    } catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
    return json({ error: "not found" }, 404);
  }
  if (path === "/api/read") {
    const machine = b.machine ? String(b.machine) : null;
    const req = { kind: b.kind, target: String(b.target ?? ""), tail: Number(b.tail ?? 80) || 0, lines: Number(b.lines ?? 0) || 0, start: Number(b.start ?? 1) || 1 };
    if (machine && machine !== machineName()) {
      try { const r = await hubRequest(machine, "read", req, 180_000); return json(r ?? { error: "empty answer" }, r?.error ? 403 : 200); }
      catch (e: any) { return json({ error: String(e?.message ?? e), relay: false }, 502); }
    }
    const r = req.kind === "chat" ? await readChat(req.target, req.tail)
      : req.kind === "doc" ? readDoc(req.target.replace(/^~(?=\/|$)/, HOME), req.start, req.lines)
      : req.kind === "term" ? readTerm(req.target, req.lines || 2000)
      : { error: `unknown kind ${req.kind}` };
    return json(r, "error" in r && r.error ? 404 : 200);
  }
  const key = String(b.key ?? "");
  if (!key) return json({ error: "key needed" }, 400);
  if (path === "/api/related") {
    const s = sessions.get(key) ?? (panes[key] && !panes[key]!.closed ? open(key, panes[key]!.cwd) : undefined);
    if (!s) return json({ error: `no session ${key}` }, 404);
    const file = String(b.path ?? "");
    if (!file.startsWith("/") || (!b.remove && !existsSync(file))) return json({ error: `${file} doesn't exist on this machine` }, 400);
    s.relate(file, null, Boolean(b.remove));
    return json({ ok: true, related: s.state.related });
  }
  if (path === "/api/handoff") {
    const cwd = String(b.cwd || HOME);
    if (!existsSync(cwd)) return json({ error: `${cwd} doesn't exist on this machine` }, 400);
    // On the Mac a handoff runs on Claude, whose auto mode checks each action; another backend's own auto mode wouldn't ask.
    const backend = b.backend && !onMac ? String(b.backend) : undefined;
    // A backend this machine can't run gives the handoff to its default one.
    const s = open(key, cwd, backend && AGENTS[backend]?.available() ? backend : undefined);
    await s.load();
    const kind = ["orchestrated", "standalone"].includes(b.kind) ? b.kind : "once";
    const space = b.space && board.SPACE.test(String(b.space)) ? String(b.space) : undefined;
    s.handoff = { id: String(b.id), title: b.title ? String(b.title) : null, from: String(b.from ?? ""), ...(b.message ? { message: String(b.message).slice(0, 20000) } : {}), ...(space ? { space } : {}), kind, result: null, report: null };
    delete panes[key]?.closed;
    remember(s);
    if (b.mode) await s.set({ mode: String(b.mode) });
    if (b.text) s.prompt(String(b.text), []);
    return json({ key });
  }
  // A session copied here from another machine (/move): resume it under a new key.
  if (path === "/api/adopt") {
    const cwd = String(b.cwd || "");
    if (!existsSync(cwd)) return json({ error: `${cwd} doesn't exist on this machine` }, 400);
    if (sessions.has(key) || panes[key]) return json({ error: `${key} is already in use` }, 409);
    panes[key] = { session: String(b.session), cwd, preamble: b.preamble ? String(b.preamble) : undefined };
    if (replay < 0) savePanes();
    const s = open(key, cwd);
    await s.load();
    if (b.mode) await s.set({ mode: String(b.mode) });
    if (b.model) await s.set({ model: String(b.model) });
    return json({ key, items: s.n.items.length });
  }
  const s = sessions.get(key) ?? (panes[key] && !panes[key]!.closed ? open(key, panes[key]!.cwd) : undefined);
  if (!s) return json({ error: `no session ${key}` }, 404);
  if (path === "/api/answer") {
    s.answer({ item: String(b.item), decision: b.decision, answers: b.answers, message: b.message, action: b.action, content: b.content });
    return json({ ok: true });
  }
  if (path === "/api/prompt") {
    await s.load();
    s.prompt(String(b.text ?? ""), []);
    return json({ ok: true });
  }
  if (path === "/api/result") {
    if (s.handoff) {
      const status = ["update", "blocked", "done", "failed"].includes(b.result) ? b.result : "done";
      s.handoff.report = { status, note: String(b.note ?? "").slice(0, 200), at: new Date().toISOString() };
      s.handoff.result = status === "done" || status === "failed" ? status : null;
    }
    remember(s);
    return json({ ok: true });
  }
  if (path === "/api/close") {
    s.close();
    sessions.delete(key);
    for (const c of s.clients) c.send({ type: "error", message: "This session was closed" });
    panes[key] = { ...panes[key]!, closed: new Date().toISOString() };
    if (replay < 0) savePanes();
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

for (const hostname of HOSTS) {
  Bun.serve<Data>({
    hostname,
    port: PORT,
    fetch(req, server) {
      const path = new URL(req.url).pathname;
      if (path.startsWith("/api/")) return api(req, path).catch((e) => json({ error: String(e) }, 500));
      if (path === "/hub") return server.upgrade(req, { data: hubData() as unknown as Data }) ? undefined : new Response("expected a websocket\n", { status: 400 });
      if (server.upgrade(req, { data: { authed: false, session: null, client: null as unknown as Client } })) return;
      return new Response("herdr-chat engine\n");
    },
    websocket: {
      idleTimeout: 0,
      open(ws) {
        if ("hub" in ws.data) return hubOpen(ws as unknown as ServerWebSocket<HubData>);
        ws.data.client = { send: (o) => ws.send(JSON.stringify(o)) };
        viewers.add(ws.data);
      },
      async message(ws, raw) {
        if ("hub" in ws.data) {
          try { hubMessage(ws as unknown as ServerWebSocket<HubData>, String(raw)); } catch (e) { console.error("hub message failed:", e); }
          return;
        }
        const start = Date.now();
        let type = "?";
        try {
          const m = JSON.parse(String(raw));
          type = m.type;
          await handle(ws, m);
        } catch (e) {
          console.error(`${type} failed:`, e);
          ws.send(JSON.stringify({ type: "error", message: String(e) }));
        }
        if (Date.now() - start > 5000) console.warn(`${type} took ${Date.now() - start}ms${ws.data.session ? ` (${ws.data.session.key})` : ""}`);
      },
      close(ws, code, reason) {
        if ("hub" in ws.data) return hubClose(ws as unknown as ServerWebSocket<HubData>);
        viewers.delete(ws.data);
        if (ws.data.session) console.log(`close ${ws.data.session.key} ${code}${reason ? ` ${reason}` : ""}`);
        ws.data.session?.detach(ws.data.client);
      },
    },
  });
}

// Only chats a pane is showing; the panel's Memory section reads it.
setInterval(async () => {
  const live = [...sessions.values()].filter((s) => s.pid && s.clients.size);
  if (!live.length) return;
  const procs = await processes().catch(() => null);
  if (procs) for (const s of live) s.measure(procs);
}, 10_000);

// A stalled event loop shows as lag; the hourly line shows it was still alive.
let tick = Date.now(), beats = 0;
setInterval(() => {
  const lag = Date.now() - tick - 60_000;
  tick = Date.now();
  if (lag > 2000) console.warn(`event loop stalled ${lag}ms`);
  if (++beats % 60 === 0) {
    const live = [...sessions.values()];
    console.log(`alive: ${live.length} sessions, ${live.reduce((n, s) => n + s.clients.size, 0)} panes, ${Math.round(process.memoryUsage().rss / 1e6)}MB`);
  }
}, 60_000);

// Chats a restart cut off mid-turn carry on by themselves.
if (running) {
  const cut = cutOff(RUNNING_FILE);
  for (const [key, c] of Object.entries(cut)) {
    const p = panes[key];
    if (!p?.session || p.closed || !existsSync(p.cwd)) continue;
    console.log(`continuing ${key} after restart${c.queue.length ? ` (${c.queue.length} queued)` : ""}`);
    const s = open(key, p.cwd);
    s.load().then(() => {
      s.prompt(CONTINUE, []);
      for (const text of c.queue) s.prompt(text, [], undefined, "later");
    }).catch((e) => console.error(`couldn't continue ${key}:`, e));
  }
  setInterval(() => running.save(), 2000);
}

console.log(`herdr-chat engine on ${HOSTS.map((h) => `${h}:${PORT}`).join(", ")}${replay >= 0 ? ` replaying ${ReplaySession.fixture}` : ""}`);
