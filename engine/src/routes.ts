import { existsSync } from "node:fs";
import { AGENTS, agentList } from "./agents";
import { capsOf } from "./caps";
import { currentMembers, moveToHardware, publicKeys, setMembers, signMembers } from "./keys";
import { readDoc, readTerm } from "./serve";
import * as messages from "./messages";
import { clearWarnings, membersChanged, request as hubRequest, setHub, status as hubStatus } from "./hub";
import type { Item } from "./items";
import type { ChatSession } from "./chat";
import { machineName } from "./machine";
import { HOME, LOCAL_ONLY, authed, host } from "./config";
import { open, openable, panes, readChat, relocate, remember, savePanes, sessions } from "./panes";
import { allRepos } from "./repos";
import * as handoffs from "./handoffs";
import * as board from "./board";
import { allChats, localChats } from "./chats";

export const json = (o: unknown, status = 200) => Response.json(o, { status });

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
  // For `handoff` and the sidebar: handoff sessions run here with no pane attached.
  if (req.method === "GET" && path === "/api/handoffs") return json({ handoffs: handoffs.list() });
  if (req.method === "GET" && path === "/api/pending") return json({ pending: pending(), held: messages.held() });
  if (req.method === "GET" && path === "/api/keys") return json({ machine: process.env.HERDR_MACHINE ?? null, ...publicKeys() });
  if (req.method === "GET" && path === "/api/members") return json({ list: currentMembers() });
  if (req.method === "GET" && path === "/api/hub") return json(hubStatus());
  if (req.method === "GET" && path === "/api/chats") {
    const q = new URL(req.url).searchParams, all = q.get("all") === "1";
    return json(q.get("here") === "1" ? { machine: machineName(), chats: localChats(all), unreachable: [] } : await allChats(all));
  }
  if (req.method === "GET" && path === "/api/agents") return json({ agents: agentList() });
  if (req.method === "GET" && path === "/api/repos") return json({ machines: allRepos() });
  const url = new URL(req.url);
  if (req.method === "GET" && path === "/api/messages/list") return json({ msgs: url.searchParams.get("re") ? messages.list({ re: url.searchParams.get("re")!, all: true }) : messages.list({ all: url.searchParams.get("all") === "1" }) });
  if (req.method === "GET" && path === "/api/messages/inbox") return json({ msgs: messages.inbox() });
  if (req.method === "GET" && path === "/api/messages/get") {
    const e = messages.get(url.searchParams.get("id") ?? "");
    return e ? json({ msg: e, files: e.files?.length ? messages.filesOf(e.id) : null }) : json({ error: "no such message" }, 404);
  }
  if (req.method === "GET" && path === "/api/status") {
    const key = url.searchParams.get("key") ?? "";
    const s = sessions.get(key);
    const p = panes[key];
    if (!s && !p) return json({ exists: false });
    return json({ exists: true, live: Boolean(s), state: p ? handoffs.lifecycle(p) : "open", closed: p?.closed ?? null, status: s?.activity ?? "idle" });
  }
  if (req.method === "GET" && path === "/api/board") {
    const n = (k: string) => (url.searchParams.has(k) ? Number(url.searchParams.get(k)) : undefined);
    try { return json(await board.view(url.searchParams.get("key") ?? "", { job: url.searchParams.get("job") ?? undefined, since: n("since"), seq: n("seq"), limit: n("limit") })); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (req.method === "GET" && path === "/api/task") {
    const s = sessions.get(url.searchParams.get("key") ?? "");
    if (!s) return json({ error: "this chat isn't running" }, 404);
    return json(await s.taskView(url.searchParams.get("id") ?? "", url.searchParams.get("type") ?? ""));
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
  if (path.startsWith("/api/messages/")) {
    try {
      if (path === "/api/messages/post") {
        const i = b as messages.PostInput;
        if (i.dm && i.parent && !i.title) i.title = panes[i.parent]?.handoff?.title ?? sessions.get(i.parent)?.handoff?.title ?? sessions.get(i.parent)?.state.title ?? panes[i.parent]?.title ?? undefined;
        // A chat handing work to a machine puts the worker on its board, unless it's the person's own standalone work.
        const joins = i.parent && (sessions.has(i.parent) || panes[i.parent]) && !i.re && !i.close && !i.dm && i.kind !== "standalone" && !String(i.to ?? "").includes("/");
        return json({ msg: joins ? await board.handoff(i) : await messages.post(i) });
      }
      if (path === "/api/messages/set") return json({ state: messages.listenerSet(String(b.id), b.state ?? {}) });
      if (path === "/api/messages/approve") return json({ state: await messages.approve(String(b.id), Boolean(b.approve), b.note ? String(b.note) : "") });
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
  if (path === "/api/board/remove") {
    try { return json(await board.remove(String(b.key ?? ""), { job: b.job ? String(b.job) : undefined, name: b.name ? String(b.name) : undefined })); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/board/post") {
    try { return json(await board.post(String(b.key ?? ""), String(b.text ?? ""), { job: b.job ? String(b.job) : undefined })); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  if (path === "/api/handoffs/close") {
    try { return json(await handoffs.askClose(String(b.id ?? ""))); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 400); }
  }
  const key = String(b.key ?? "");
  if (!key) return json({ error: "key needed" }, 400);
  if (path === "/api/task/stop") {
    const s = sessions.get(key);
    if (!s) return json({ error: "this chat isn't running" }, 404);
    try { return json({ ok: await s.stopTask(String(b.id ?? "")) }); }
    catch (e: any) { return json({ error: String(e?.message ?? e) }, 500); }
  }
  if (path === "/api/close") {
    if (!panes[key] && !sessions.has(key)) return json({ error: `no session ${key}` }, 404);
    return json({ ok: true, state: handoffs.close(key, Boolean(b.after_turn)) });
  }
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
    // On the Mac a handoff runs only on an agent whose auto mode checks each action.
    const backend = b.backend && (!host.onMac || capsOf(String(b.backend)).autoChecks) ? String(b.backend) : undefined;
    // A backend this machine can't run gives the handoff to its default one.
    const s = open(key, cwd, backend && AGENTS[backend]?.available() ? backend : undefined);
    await s.load();
    const kind = ["orchestrated", "standalone"].includes(b.kind) ? b.kind : "once";
    const space = b.space && messages.SPACE.test(String(b.space)) ? String(b.space) : undefined;
    // The signed handoff is the authority on its board name and job, whatever the listener passed.
    const signed = messages.get(String(b.id));
    const job = signed?.job ?? b.job, name = signed?.name ?? b.name;
    const member = job && messages.ID.test(String(job)) && messages.NAME.test(String(name ?? "")) ? { job: String(job), name: String(name) } : {};
    s.handoff = { id: String(b.id), title: b.title ? String(b.title) : null, from: String(b.from ?? ""), ...(b.message ? { message: String(b.message).slice(0, 20000) } : {}), ...(space ? { space } : {}), kind, ...member, result: null, report: null };
    if (panes[key]) for (const k of ["closing", "closed", "reopened"] as const) delete panes[key][k];
    remember(s);
    if (b.mode) await s.set({ mode: String(b.mode) });
    if (b.model) await pickModel(s, String(b.model));
    if (b.text) s.prompt(String(b.text), []);
    return json({ key });
  }
  if (path === "/api/relocate") {
    const cwd = String(b.cwd || "");
    if (!cwd.startsWith("/") || !existsSync(cwd)) return json({ error: `${cwd} doesn't exist on this machine` }, 400);
    if (!(sessions.get(key)?.handoff ?? panes[key]?.handoff)) return json({ error: `${key} isn't a handoff's chat` }, 400);
    // The chat asking is usually the one being replaced, so it gets its answer before it stops.
    setTimeout(() => relocate(key, cwd, String(b.text ?? "")).catch((e) => console.warn(`relocate ${key}: ${e}`)), 1000);
    return json({ ok: true, key, cwd });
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
    handoffs.report(s, String(b.result ?? ""), String(b.note ?? ""));
    return json({ ok: true });
  }
  return json({ error: "not found" }, 404);
}

// A handoff's model, when the agent it runs on has one by that name; otherwise its default, saying so.
async function pickModel(s: ChatSession, want: string) {
  const own = s.state.models.filter((m) => (m.backend ?? "claude") === s.backend);
  const hit = own.find((m) => [m.value, m.resolved, m.name].some((x) => x?.toLowerCase() === want.toLowerCase()));
  if (hit || !own.length) return s.set({ model: hit?.value ?? want });
  s.n.notice("info", `The handoff asked for ${want}, which ${AGENTS[s.backend]?.name ?? s.backend} doesn't offer here; it runs on ${s.state.model || "the default model"}.`);
}
