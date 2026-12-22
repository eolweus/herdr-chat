import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, openSync, readSync, closeSync } from "node:fs";
import { basename, dirname } from "node:path";
import { canonical, signAs, verifyFrom } from "./keys";
import { on, request } from "./hub";
import { screen } from "./screen";
import { audit } from "./serve";
import { machineName } from "./machine";

const HOME = process.env.HOME!;
const STATE = process.env.HERDR_CHAT_MESSAGES ?? `${HOME}/.local/state/herdr-chat/handoffs.db`;
const DATA = process.env.HERDR_CHAT_MESSAGE_FILES ?? `${HOME}/.local/share/herdr-chat/handoffs`;
const CHUNK = 2 * 1024 * 1024;
const MAX_FILE = 200 * 1024 * 1024;
const RETRY_MS = 20_000;
const KEEP_DAYS = 14;
export const MAX_HOPS = 2;
const LONG = ["orchestrated", "standalone"];
const FINAL = ["done", "failed"];
const ENDED = ["done", "failed", "rejected", "closed", "archived"];
const me = machineName;
const machineOf = (addr: string) => String(addr ?? "").split("/", 1)[0]!;
// A machine, optionally with the chat or pane on it; anything else could smuggle text into commands chats are shown.
export const ADDR = /^[\w.-]{1,64}(\/[\w.:-]{1,100})?$/;
export const ID = /^[\w-]{6,64}$/;
export const NAME = /^[a-z][a-z0-9-]{0,23}$/;
export const CHAT_ADDR = /^[\w.-]{1,64}\/chat:([\w.:-]{1,100})$/;
const BACKEND = /^[a-z]{1,20}$/;
const MODEL = /^[\w.:\[\]-]{1,80}$/;
// A Herdr space id, from a space reference; the app opens the handoff's chat there. "new": a space of its own.
export const SPACE = /^(?:sp[0-9a-f]{8,64}|new)$/;

export type File = { name: string; hash: string; size: number };
export type Msg = {
  v: 1; id: string; from: string; to: string; created: string; body: string; hops: number;
  title?: string; project?: string; worktree?: string; base?: string; kind?: string; push?: boolean; self_close?: boolean;
  close?: string; re?: string; result?: string; repo?: string; root?: string; files?: File[]; legacy?: boolean; backend?: string; model?: string; space?: string;
  job?: string; name?: string; board?: "post" | "wake"; seq?: number; by?: string; at?: string[]; orig?: Msg; dm?: boolean; sig: string;
};
// What only this machine knows about a message: whether it was sent, held, launched, closed.
export type State = Record<string, any> & { status: string };
type Row = { id: string; msg: string; state: string; sent: number; created: string };
export type Entry = Msg & { state: State; sent: boolean };

let db: Database | null = null;
let approveAll = false;
export const approvesAll = () => approveAll;

// Set by the board, which imports this module.
export const hooks: {
  settle?: (id: string) => Promise<void>;
  reply?: (e: Entry) => boolean;
  dm?: (e: Entry) => void;
  hasChat?: (key: string) => boolean;
  refused?: (e: Entry, error: string) => void;
  approve?: (e: Entry, yes: boolean) => Promise<State>;
} = {};

export function store() {
  if (db) return db;
  mkdirSync(dirname(STATE), { recursive: true });
  db = new Database(STATE);
  db.run("PRAGMA journal_mode = WAL");
  db.run("CREATE TABLE IF NOT EXISTS msgs (id TEXT PRIMARY KEY, msg TEXT NOT NULL, state TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, from_m TEXT, to_m TEXT, re TEXT)");
  db.run("CREATE INDEX IF NOT EXISTS msgs_re ON msgs (re)");
  return db;
}

const entry = (r: Row): Entry => ({ ...JSON.parse(r.msg), state: JSON.parse(r.state), sent: Boolean(r.sent) });

export function get(id: string): Entry | null {
  const r = store().query("SELECT * FROM msgs WHERE id = ?").get(id) as Row | null;
  return r ? entry(r) : null;
}

export function list(o: { all?: boolean; re?: string; to?: string } = {}): Entry[] {
  const rows = (o.re ? store().query("SELECT * FROM msgs WHERE re = ? ORDER BY id").all(o.re) : store().query("SELECT * FROM msgs ORDER BY id").all()) as Row[];
  return rows.map(entry).filter((e) => (o.all || !ENDED.includes(e.state.status)) && (!o.to || machineOf(e.to) === o.to));
}

export function put(m: Msg, state: State, sent = false) {
  store().run("INSERT OR IGNORE INTO msgs (id, msg, state, sent, created, from_m, to_m, re) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    [m.id, JSON.stringify(m), JSON.stringify(state), sent ? 1 : 0, m.created, machineOf(m.from), machineOf(m.to), m.re ?? null]);
}

export function setState(id: string, patch: Record<string, unknown>) {
  const e = get(id);
  if (!e) throw new Error(`no message ${id}`);
  const next = { ...e.state, ...patch };
  for (const [k, v] of Object.entries(patch)) if (v === null) delete next[k];
  store().run("UPDATE msgs SET state = ? WHERE id = ?", [JSON.stringify(next), id]);
  return next;
}

export const unsigned = ({ sig: _, ...rest }: Msg) => rest;
export const stamp = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const newId = () => new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+Z$/, "") + "-" + randomBytes(2).toString("hex");
const filesDir = (id: string) => `${DATA}/${id}`;
export const filesOf = (id: string) => filesDir(id);

function hashFile(path: string) {
  const h = createHash("sha256");
  h.update(readFileSync(path));
  return h.digest("hex");
}

function attach(id: string, paths: string[]): File[] {
  const out: File[] = [];
  for (const p of paths) {
    if (!existsSync(p) || !statSync(p).isFile()) throw new Error(`${p} isn't a file on ${me()}`);
    if (statSync(p).size > MAX_FILE) throw new Error(`${p} is bigger than ${MAX_FILE / 1024 / 1024} MB`);
    const name = basename(p);
    if (out.some((f) => f.name === name)) throw new Error(`two attachments are named ${name}`);
    mkdirSync(filesDir(id), { recursive: true });
    copyFileSync(p, `${filesDir(id)}/${name}`);
    out.push({ name, hash: hashFile(p), size: statSync(p).size });
  }
  return out;
}

export type PostInput = {
  to: string; body: string; from?: string; title?: string; project?: string; worktree?: string; base?: string; kind?: string;
  push?: boolean; self_close?: boolean; close?: string; re?: string; result?: string; repo?: string; root?: string; attach?: string[]; parent?: string; backend?: string; model?: string; space?: string;
  job?: string; name?: string; dm?: boolean;
};

// A chat started by a handoff passes its own key, so a chain of handoffs is counted.
export async function post(i: PostInput): Promise<Entry> {
  if (!i.to || !ADDR.test(i.to)) throw new Error("--to names a machine, like munin or munin/<agent>");
  if (i.from && !/^[\w.:-]{1,100}$/.test(i.from)) throw new Error(`bad sender ${i.from}`);
  if (i.backend && !BACKEND.test(i.backend)) throw new Error(`bad backend ${i.backend}`);
  if (i.model && !MODEL.test(i.model)) throw new Error(`bad model ${i.model}`);
  if (i.space && !SPACE.test(i.space)) throw new Error(`bad space ${i.space}; give a space reference's id, like sp1234…`);
  if (i.dm && !CHAT_ADDR.test(i.to)) throw new Error("a message goes to a chat, like munin/chat:<key>");
  if (i.dm && machineOf(i.to) === me() && hooks.hasChat && !hooks.hasChat(i.to.match(CHAT_ADDR)![1]!)) throw new Error(`no open chat ${i.to}`);
  if (i.name && !NAME.test(i.name)) throw new Error(`bad name ${i.name}: lowercase letters, digits and dashes, starting with a letter`);
  const parent = /^handoff:/.test(i.parent ?? "") ? get(i.parent!.replace(/^\w+:/, "")) : null;
  const id = newId();
  const m: Omit<Msg, "sig"> = {
    v: 1, id, from: i.from ? `${me()}/${i.from}` : me(), to: i.to, created: stamp(), body: String(i.body ?? ""),
    // Writing back to the chat that sent your handoff reports to it; it doesn't hand work further down.
    hops: i.re || i.close || (parent && i.to === parent.from) ? 0 : parent ? (parent.hops ?? 0) + 1 : 0,
    ...(i.title ? { title: i.title } : {}), ...(i.project ? { project: i.project } : {}), ...(i.worktree ? { worktree: i.worktree } : {}),
    ...(i.base ? { base: i.base } : {}), ...(i.kind && i.kind !== "once" ? { kind: i.kind } : {}), ...(i.push ? { push: true } : {}),
    ...(i.self_close ? { self_close: true } : {}), ...(i.close ? { close: i.close } : {}), ...(i.re ? { re: i.re } : {}),
    ...(i.result ? { result: i.result } : {}), ...(i.repo ? { repo: i.repo } : {}), ...(i.root && /^[0-9a-f]{40}$/.test(i.root) ? { root: i.root } : {}), ...(i.backend && !i.re && !i.close ? { backend: i.backend } : {}),
    ...(i.model && !i.re && !i.close ? { model: i.model } : {}),
    ...(i.space && !i.re && !i.close ? { space: i.space } : {}),
    ...(i.name && !i.re && !i.close && !i.dm ? { job: i.job ?? id, name: i.name } : {}),
    ...(i.dm && !i.re && !i.close ? { dm: true } : {}),
  };
  const files = i.attach?.length ? attach(id, i.attach) : [];
  const msg: Msg = { ...m, ...(files.length ? { files } : {}), sig: "" };
  msg.sig = await signAs(unsigned(msg));
  const local = machineOf(i.to) === me();
  put(msg, local ? { status: "open" } : { status: "sent" }, local);
  if (i.re) {
    const orig = get(i.re);
    if (orig && FINAL.includes(i.result ?? "")) setState(i.re, { status: i.result });
    if (local && hooks.reply?.(get(id)!)) setState(id, { status: "done" });
  }
  if (local && msg.dm) hooks.dm?.(get(id)!);
  // Wait briefly, so a refusal reaches the chat that posted instead of only the log.
  if (!local) await Promise.race([send(id), Bun.sleep(10_000)]);
  return get(id)!;
}

const sending = new Set<string>();
export async function send(id: string): Promise<any> {
  const e = get(id);
  if (!e || e.sent || sending.has(id)) return null;
  sending.add(id);
  try {
    const { state: _s, sent: _t, ...msg } = e;
    const r = await request(machineOf(e.to), e.board ? "board" : "handoff", { msg }, 30_000);
    if (r?.ok) {
      store().run("UPDATE msgs SET sent = 1 WHERE id = ?", [id]);
      setState(id, { status: e.state.status === "sent" ? "delivered" : e.state.status, delivered: stamp(), error: null, ...(r.seq ? { seq: r.seq } : {}) });
    } else {
      setState(id, { status: "refused", error: String(r?.error ?? "refused") });
      hooks.refused?.(get(id)!, String(r?.error ?? "refused"));
    }
    return r;
  } catch (err: any) {
    setState(id, { error: String(err?.message ?? err) });
    return null;
  } finally {
    sending.delete(id);
  }
}

// Replies and closes only come from the machine the handoff involves; anything else is refused.
export function receive(from: string, p: { msg: Msg }): { ok: true } | { error: string } {
  const m = p?.msg;
  if (!m || m.v !== 1 || typeof m.id !== "string" || !ID.test(m.id) || !ADDR.test(String(m.from)) || !ADDR.test(String(m.to))) return { error: "not a handoff message" };
  if (machineOf(m.from) !== from) return { error: "sender doesn't match the hub's" };
  if (machineOf(m.to) !== me()) return { error: `not for ${me()}` };
  if (!verifyFrom(from, unsigned(m), m.sig)) return { error: `signature from ${from} doesn't verify` };
  if (get(m.id)) return { ok: true };
  if (m.re) {
    const orig = get(m.re);
    if (!orig || machineOf(orig.from) !== me() || machineOf(orig.to) !== from) return refuse(from, m, "a reply to a handoff it wasn't sent");
    // A reply can only reach the chat that sent the handoff, as the kind it was sent as, or it could steer another chat.
    if (m.to !== orig.from || (m.kind ?? "once") !== (orig.kind ?? "once")) return refuse(from, m, "a reply addressed to a different chat or kind");
    if (orig.re || orig.close || orig.legacy) return refuse(from, m, "a reply to something that isn't a handoff from here");
    // A one-off that already answered failed or done may still correct it until its sender closes it.
    if (orig.state.closed || ["rejected", "closed"].includes(orig.state.status)) return refuse(from, m, "a reply to a handoff that has ended");
  }
  if (m.dm && (!CHAT_ADDR.test(m.to) || !hooks.hasChat?.(m.to.match(CHAT_ADDR)![1]!))) return refuse(from, m, `a message for a chat that isn't open on ${me()}`);
  if (m.close) {
    const orig = get(m.close);
    if (!orig || orig.legacy || orig.re || machineOf(orig.to) !== me() || machineOf(orig.from) !== from) return refuse(from, m, "closing a handoff it didn't send");
  }
  if (m.backend !== undefined && !BACKEND.test(String(m.backend))) return refuse(from, m, "a bad backend");
  if (m.model !== undefined && !MODEL.test(String(m.model))) return refuse(from, m, "a bad model");
  if (m.space !== undefined && !SPACE.test(String(m.space))) return refuse(from, m, "a bad space");
  if (m.files?.some((f) => !/^[^/\\]{1,200}$/.test(f.name) || f.name.startsWith(".") || !/^[0-9a-f]{64}$/.test(f.hash) || !(f.size >= 0 && f.size <= MAX_FILE))) return refuse(from, m, "bad attachments");
  if ((m.files ?? []).reduce((n, f) => n + f.size, 0) > 2 * MAX_FILE) return refuse(from, m, "attachments too big");
  put(m, { status: m.files?.length ? "fetching" : "arrived" }, true);
  if (m.re && FINAL.includes(m.result ?? "")) setState(m.re, { status: m.result });
  audit({ from, kind: m.re ? "reply" : m.close ? "close" : "handoff", target: m.id, allowed: true });
  void settle(m.id);
  return { ok: true };
}

export function refuse(from: string, m: Msg, reason: string) {
  audit({ from, kind: "message", target: m.id, allowed: false, reason });
  return { error: `${me()} refused: ${reason}` };
}

async function fetchFiles(e: Entry) {
  const dir = filesDir(e.id);
  mkdirSync(dir, { recursive: true });
  for (const f of e.files ?? []) {
    const dest = `${dir}/${f.name}`;
    if (existsSync(dest) && hashFile(dest) === f.hash) continue;
    const parts: Buffer[] = [];
    for (let offset = 0; offset < f.size || offset === 0;) {
      const r = await request(machineOf(e.from), "handoff-file", { id: e.id, hash: f.hash, offset }, 60_000);
      if (r?.error) throw new Error(r.error);
      const chunk = Buffer.from(String(r.data ?? ""), "base64");
      parts.push(chunk);
      offset += chunk.length;
      if (!chunk.length || offset > f.size) break;
    }
    const data = Buffer.concat(parts);
    if (createHash("sha256").update(data).digest("hex") !== f.hash) throw new Error(`${f.name} arrived damaged`);
    writeFileSync(`${dest}.part`, data);
    renameSync(`${dest}.part`, dest);
  }
}

export function serveFile(from: string, p: { id: string; hash: string; offset: number }) {
  const e = get(String(p?.id ?? ""));
  const f = e?.files?.find((x) => x.hash === p.hash);
  if (!e || !f || machineOf(e.to) !== from || machineOf(e.from) !== me()) return { error: "no such attachment for you" };
  const path = `${filesDir(e.id)}/${f.name}`;
  if (!existsSync(path)) return { error: `${f.name} is gone from ${me()}` };
  const offset = Math.max(0, Number(p.offset) || 0);
  const fd = openSync(path, "r");
  try {
    const buf = Buffer.alloc(Math.min(CHUNK, Math.max(0, f.size - offset)));
    const n = readSync(fd, buf, 0, buf.length, offset);
    return { data: buf.subarray(0, n).toString("base64") };
  } finally { closeSync(fd); }
}

// A message from a chat this one handed work to is that worker answering, so it passes like a reply.
function answersHandoff(e: Entry) {
  const id = e.from.match(/\/chat:handoff:([\w-]+)$/)?.[1];
  const o = id ? get(id) : null;
  return Boolean(o && !o.re && !o.close && !o.dm && o.from === e.to && machineOf(o.to) === machineOf(e.from));
}

const settling = new Set<string>();
// After arrival: fetch attachments, then decide whether a handoff starts or waits for you.
async function settle(id: string) {
  if (settling.has(id)) return;
  settling.add(id);
  try {
    let e = get(id);
    if (!e) return;
    if (e.board) { await hooks.settle?.(id); return; }
    if (e.state.status === "fetching") {
      try { await fetchFiles(e); setState(id, { status: "arrived", error: null }); }
      catch (err: any) { setState(id, { error: `attachments: ${err?.message ?? err}` }); return; }
      e = get(id)!;
    }
    if (e.state.status !== "arrived") return;
    // A reply to a board member lands on its board, so the listener never sees it.
    if (e.re && hooks.reply?.(e)) { setState(id, { status: "done" }); return; }
    if (e.re || e.close) { setState(id, { status: "open" }); return; }
    if (e.dm && answersHandoff(e)) { setState(id, { screened: stamp() }); hooks.dm?.(get(id)!); return; }
    const why = approveAll ? `handoffs to ${me()} wait for your approval` : e.hops > MAX_HOPS ? `it's ${e.hops} handoffs deep; past ${MAX_HOPS} they wait for you` : null;
    if (why) { hold(e, why); return; }
    setState(id, { status: "screening" });
    let flag: string | null;
    try { flag = await screen({ ...e, filesDir: filesDir(e.id) }); }
    catch (err: any) { flag = `the screen couldn't run (${err?.message ?? err})`; }
    if (flag) hold(e, `flagged: ${flag}`);
    else if (e.dm) { setState(id, { screened: stamp() }); hooks.dm?.(get(id)!); }
    else setState(id, { status: "open", screened: stamp() });
  } finally {
    settling.delete(id);
  }
}

const LISTENER = new Set(["status", "pane", "terminal", "closed", "picked", "error", "local_project", "project_missing", "archived"]);
const LISTENER_STATUS = new Set(["running", "done", "failed", "closed", "archived"]);

// What `handoff listen` may change; held, approval and screening states are this module's alone.
export function listenerSet(id: string, patch: Record<string, unknown>) {
  const e = get(id);
  if (!e) throw new Error(`no message ${id}`);
  for (const k of Object.keys(patch)) if (!LISTENER.has(k)) throw new Error(`${k} can't be set from outside the engine`);
  if (patch.status !== undefined && !LISTENER_STATUS.has(String(patch.status))) throw new Error(`status ${patch.status} can't be set from outside the engine`);
  if (patch.status === "running" && e.state.status !== "open") throw new Error(`${id} isn't open (${e.state.status})`);
  return setState(id, patch);
}

const HERDR = Bun.which("herdr") ?? [`${HOME}/.local/bin/herdr`, "/opt/homebrew/bin/herdr"].find((p) => existsSync(p));

export function notify(title: string, body: string) {
  if (!HERDR || process.env.NODE_ENV === "test") return;
  try {
    Bun.spawn([HERDR, "notification", "show", title, "--body", body.slice(0, 300), "--sound", "request"], { stdout: "ignore", stderr: "ignore" });
  } catch {}
}

export function hold(e: Entry, why: string) {
  setState(e.id, { status: "held", held: why });
  notify(`${e.board ? "A board mention" : "Handoff"} from ${machineOf(e.from)} needs you`, `${e.title ?? e.body.split("\n")[0]} · ${why}`);
}

export async function approve(id: string, yes: boolean, note = "") {
  const e = get(id);
  if (!e || e.state.status !== "held") throw new Error(`${id} isn't waiting for approval`);
  audit({ from: machineOf(e.from), kind: "approval", target: id, allowed: yes, reason: e.state.held });
  if (e.board && hooks.approve) return hooks.approve(e, yes);
  if (e.dm && yes) { hooks.dm?.(e); return get(id)!.state; }
  if (yes) return setState(id, { status: "open", approved: stamp() });
  await post({ to: e.from, re: id, result: "failed", kind: e.kind, title: `re: ${e.title ?? id}`, body: `Rejected on ${me()}${note ? `: ${note}` : "."}` });
  return setState(id, { status: "rejected", rejected: stamp() });
}

// Handoffs ready for `handoff listen` to launch on this machine.
export const inbox = () => list().filter((e) => !e.board && !e.dm && machineOf(e.to) === me() && e.state.status === "open");
export const held = () => list().filter((e) => machineOf(e.to) === me() && e.state.status === "held");

function gc() {
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const e of list({ all: true })) {
    const open = LONG.includes(e.kind ?? "") && !e.re && !e.state.closed;
    if (open || ["held", "open", "running", "fetching", "screening"].includes(e.state.status) || (!e.sent && machineOf(e.to) !== me() && e.state.status !== "refused")) continue;
    if (Date.parse(e.created) < cutoff) {
      store().run("DELETE FROM msgs WHERE id = ?", [e.id]);
      rmSync(filesDir(e.id), { recursive: true, force: true });
    }
  }
}

export function startMessages(opts: { approveAll: boolean }) {
  approveAll = opts.approveAll;
  on("handoff", (from, p) => receive(from, p));
  on("handoff-file", (from, p) => serveFile(from, p));
  for (const e of list({ all: true })) if (["fetching", "arrived", "screening"].includes(e.state.status)) {
    if (e.state.status === "screening") setState(e.id, { status: "arrived" });
    void settle(e.id);
  }
  setInterval(() => {
    for (const e of list({ all: true })) {
      if (!e.sent && machineOf(e.to) !== me() && e.state.status !== "refused") void send(e.id);
      else if (e.state.status === "fetching") void settle(e.id);
    }
  }, RETRY_MS);
  setInterval(gc, 3_600_000);
}

export const _test = { receive, settle, store, reset: () => { db?.close(); db = null; }, setApproveAll: (v: boolean) => { approveAll = v; }, canonical };
