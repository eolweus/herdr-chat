import { existsSync } from "node:fs";
import type { ServerWebSocket } from "bun";
import type { Client } from "./src/session";
import { ReplaySession } from "./src/replay";
import { moveToHardware, publicKeys } from "./src/keys";
import { serveRead, setClosedByDefault } from "./src/serve";
import { allowScreening } from "./src/screen";
import * as messages from "./src/messages";
import { ownRepos } from "./src/repos";
import { hubClose, hubData, hubMessage, hubOpen, offerAgents, offerRepos, on as onHub, startHub, type HubData } from "./src/hub";
import { agentList, historyIndex } from "./src/agents";
import { refreshLimits } from "./src/limits";
import { refreshGemini } from "./src/agy-cache";
import { processes } from "./src/memory";
import { detachedJobs } from "./src/detached";
import { CONTINUE, Running, cutOff } from "./src/running";
import { relatedStore } from "./src/related";
import { configuredName } from "./src/machine";
import { HOME, HOSTS, LOCAL_ONLY, PORT, REPLAY, RUNNING_FILE, host } from "./src/config";
import { findChat, open, panes, readChat, sessions } from "./src/panes";
import { handle, viewers, type Data } from "./src/socket";
import { api, json } from "./src/routes";
import { startClosing } from "./src/handoffs";
import { startBoard, wire } from "./src/board";
import { wireChats } from "./src/chats";

if (!process.env.HERDR_MACHINE) process.env.HERDR_MACHINE = configuredName() ?? undefined;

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

const agyOpen = () => [...sessions.values()].some((s) => s.backend === "agy" && s.clients.size > 0);

if (REPLAY) { ReplaySession.fixture = process.argv[process.argv.indexOf("--replay") + 1]!; relatedStore.off = true; wire(); }
else {
  if (process.env.HERDR_CHAT_HARDWARE_KEYS === "1") {
    try { const k = await moveToHardware(); console.log(`keys: ${k.kind} machine key ready; herdr-members sync on the Mac publishes it`); }
    catch (e) { console.warn(`keys: staying on the file key: ${e}`); }
  }
  publicKeys();
  onHub("read", (from, p) => serveRead(from, p, { chat: readChat, chatCwd: async (t) => (await findChat(t))?.cwd ?? null }));
  host.onMac = process.env.HERDR_CHAT_APPROVE_HANDOFFS === "1" || existsSync(`${process.env.HERDR_CHAT_CONFIG ?? `${HOME}/.config/herdr-chat`}/app-key.ssh.pub`) || LOCAL_ONLY;
  setClosedByDefault(host.onMac);
  allowScreening(!host.onMac);
  startBoard();
  wireChats();
  messages.startMessages({ approveAll: host.onMac });
  startClosing();
  offerAgents(() => agentList().map(({ backend, name, available, models }) => ({ backend, name, available, models })));
  offerRepos(ownRepos);
  startHub();
  historyIndex().refresh();
  refreshLimits();
  setInterval(() => refreshLimits(), 5 * 60_000);
  // Each check is a fresh agy sign-in, so it runs only while an Antigravity chat is open on this machine.
  setInterval(() => { if (agyOpen()) refreshGemini(); }, 5 * 60_000);
}

const running = REPLAY ? null : new Running(RUNNING_FILE, () => sessions.values());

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

// Only chats a pane is showing; the panel's Memory and Detached jobs sections read it.
setInterval(async () => {
  const shown = [...sessions.values()].filter((s) => s.clients.size);
  if (!shown.length) return;
  const procs = await processes().catch(() => null);
  if (!procs) return;
  for (const s of shown) if (s.pid) s.measure(procs);
  const jobs = detachedJobs(procs);
  for (const s of shown) s.showDetached(jobs.get(s.key) ?? []);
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

console.log(`herdr-chat engine on ${HOSTS.map((h) => `${h}:${PORT}`).join(", ")}${REPLAY ? ` replaying ${ReplaySession.fixture}` : ""}`);
