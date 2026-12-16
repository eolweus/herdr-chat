#!/usr/bin/env bun
// terminal-browser's TERMINAL_BROWSER_TERMINAL_SOCKET protocol, answered with herdr-app and hc.
import { unlinkSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";

const SOCKET = process.argv[2] ?? `${process.env.HOME}/.local/state/herdr-terminal-browser/bridge.sock`;
const METHODS = ["getCurrentPane", "split", "listPanes", "neighbor", "sendText", "focusPane"];

type Pane = { id: string; tab: string; space: string; terminal: string; tty: string | null; command: string | null };

async function sh(cmd: string[]): Promise<string> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`${cmd.slice(0, 3).join(" ")}: ${(err || out).trim()}`);
  return out;
}

const herdr = async (command: string, args: object) => JSON.parse((await sh(["herdr-app", "do", command, JSON.stringify(args)])) || "{}");

async function panes(): Promise<Pane[]> {
  const [view, hcls] = await Promise.all([sh(["herdr-app", "ls"]).then(JSON.parse), sh(["hc", "ls", "--json"]).then(JSON.parse)]);
  const local = new Set(hcls.terminals.filter((t: any) => !t.address.includes("/") && t.state === "live").map((t: any) => t.address));
  const found: Pane[] = [];
  for (const space of view.spaces)
    for (const tab of space.tabs)
      for (const t of tab.terminals)
        if (t.pane && local.has(t.terminal))
          found.push({ id: t.pane, tab: tab.id, space: space.id, terminal: t.terminal, tty: null, command: null });
  await Promise.all(found.map(async (p) => {
    const info = JSON.parse(await sh(["hc", "get", p.terminal, "--json"]).catch(() => "{}"));
    if (info.pid) p.tty = await ttyOf(info.pid);
    p.command = info.foreground?.argv?.join(" ") ?? null;
  }));
  return found;
}

async function ttyOf(pid: number) {
  const tty = (await sh(["ps", "-o", "tty=", "-p", String(pid)]).catch(() => "")).trim();
  return tty && !tty.startsWith("?") ? `/dev/${tty}` : null;
}

async function ancestors(pid: number) {
  const chain: number[] = [];
  for (let i = 0; pid > 1 && i < 40; i++) {
    chain.push(pid);
    pid = Number((await sh(["ps", "-o", "ppid=", "-p", String(pid)]).catch(() => "")).trim()) || 0;
  }
  return chain;
}

async function current(params: any, caller: any): Promise<Pane | null> {
  const all = await panes();
  if (params?.tty) {
    const hit = all.find((p) => p.tty === params.tty);
    if (hit) return hit;
  }
  if (caller?.pid) {
    const pids = new Set(await ancestors(caller.pid));
    for (const p of all) {
      const info = JSON.parse(await sh(["hc", "get", p.terminal, "--json"]).catch(() => "{}"));
      if (pids.has(info.pid)) return p;
    }
  }
  return null;
}

const wire = (p: Pane | null | undefined) => (p ? { id: p.id, tab: p.tab } : null);

async function handle(method: string, params: any, caller: any) {
  switch (method) {
    case "hello":
      return { name: "herdr-app", methods: METHODS };
    case "getCurrentPane":
      return { pane: wire(await current(params, caller)) };
    case "listPanes": {
      const all = await panes();
      const me = params?.tty ? all.find((p) => p.tty === params.tty) : null;
      const scoped = me ? all.filter((p) => p.space === me.space) : all;
      return { panes: scoped.map((p) => ({ ...wire(p)!, tty: p.tty, command: p.command })) };
    }
    case "split": {
      const { from, direction, command } = params;
      const native = direction === "left" || direction === "right" ? "right" : "down";
      const argv = Array.isArray(command) ? command : ["/bin/sh", "-c", command];
      await herdr("pane.split", { pane: from.id, direction: native, argv: ["/usr/bin/env", `TERMINAL_BROWSER_TERMINAL_SOCKET=${SOCKET}`, ...argv] });
      if (direction === "left" || direction === "up") await herdr("pane.swap", { pane: from.id, direction: native });
      return {};
    }
    case "neighbor": {
      // Herdr exposes no pane geometry; any other terminal-browser pane in the tab is close enough for merging tabs.
      const all = await panes();
      const beside = all.find((p) => p.tab === params.from.tab && p.id !== params.from.id && /terminal-browser/.test(p.command ?? ""));
      return { pane: wire(beside) };
    }
    case "sendText": {
      const target = (await panes()).find((p) => p.id === params.pane);
      if (!target) throw new Error(`no pane ${params.pane}`);
      await sh(["hc", "send", target.terminal, params.text.trim()]);
      return {};
    }
    case "focusPane":
      await herdr("pane.focus", { pane: params.pane });
      return {};
  }
  throw new Error(`unknown method ${method}`);
}

mkdirSync(dirname(SOCKET), { recursive: true });
try { unlinkSync(SOCKET); } catch {}

Bun.listen({
  unix: SOCKET,
  socket: {
    data(socket, chunk) {
      const buf = ((socket as any).buf ?? "") + chunk.toString();
      const nl = buf.indexOf("\n");
      if (nl < 0) return void ((socket as any).buf = buf);
      let req: any;
      try { req = JSON.parse(buf.slice(0, nl)); } catch { return void socket.end(); }
      if (process.env.HERDR_TB_DEBUG) console.log(JSON.stringify(req));
      handle(req.method, req.params, req.caller)
        .then((result) => ({ id: req.id, result }))
        .catch((e) => ({ id: req.id, error: { message: String(e?.message ?? e) } }))
        .then((reply) => { if (process.env.HERDR_TB_DEBUG) console.log(JSON.stringify(reply)); socket.write(JSON.stringify(reply) + "\n"); socket.end(); });
    },
  },
});
console.log(`herdr-terminal-browser bridge on ${SOCKET}`);
