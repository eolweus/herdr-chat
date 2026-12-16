import { existsSync } from "node:fs";
import { AGENTS, agentList } from "./agents";
import { currentMembers, moveToHardware, publicKeys, setMembers, signMembers } from "./keys";
import { readDoc, readTerm } from "./serve";
import * as board from "./board";
import { clearWarnings, membersChanged, request as hubRequest, setHub, status as hubStatus } from "./hub";
import type { Item } from "./items";
import { machineName } from "./machine";
import { HOME, LOCAL_ONLY, authed, host } from "./config";
import { open, openable, panes, readChat, remember, savePanes, sessions } from "./panes";
import { viewers } from "./socket";

export const json = (o: unknown, status = 200) => Response.json(o, { status });

// For `board` and the sidebar: handoff sessions run here with no pane attached.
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

export async function api(req: Request, path: string): Promise<Response> {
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
    if (!LOCAL_ONLY) return json({ error: "only an engine listening on 127.0.0.1 alone can sign member lists" }, 403);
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
    const s = openable(key);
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
    const backend = b.backend && !host.onMac ? String(b.backend) : undefined;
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
    savePanes();
    const s = open(key, cwd);
    await s.load();
    if (b.mode) await s.set({ mode: String(b.mode) });
    if (b.model) await s.set({ model: String(b.model) });
    return json({ key, items: s.n.items.length });
  }
  const s = openable(key);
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
    savePanes();
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}
