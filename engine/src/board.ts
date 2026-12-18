import * as messages from "./messages";
import type { Entry, Msg, PostInput } from "./messages";
import { on, request } from "./hub";
import { currentMembers, signAs, verifyFrom } from "./keys";
import { screen } from "./screen";
import { audit } from "./serve";
import { machineName } from "./machine";
import { openable, panes, savePanes, sessions } from "./panes";
import * as handoffs from "./handoffs";

const me = machineName;
const machineOf = (a: string) => String(a ?? "").split("/", 1)[0]!;
const keyOf = (addr: string) => addr.slice(addr.indexOf("/") + 1).replace(/^chat:/, "");
const addrOf = (key: string) => `${me()}/chat:${key}`;
const RESERVED = new Set(["all", "coordinator", "board", "you"]);
const LEADS = new Set(["coordinator", "you", "board"]);
export const MAX_BODY = 20_000;
const WAKE_CUT = 8_000;
export const PEER_WAKES = 8;
const RATE = { n: 30, ms: 10 * 60_000 };
export const IDLE_MS = 3 * 60_000;
export const ESCALATE_MS = 10 * 60_000;
const STATUS_MS = 15_000;
const KEEP_MS = 14 * 86_400_000;

export type Job = { id: string; coord: string; title: string | null; created: string; finished: string | null; closed: string | null; chain: number; capped: number; nudge: string | null };
export type Member = { job: string; name: string; addr: string; handoff: string | null; hops: number; result: string | null; read: number; last_post: number | null; legacy: number; status: string | null; status_at: string | null };
export type Post = { job: string; seq: number; id: string; by: string; at: string[]; tag: string | null; body: string; hops: number; created: string; re: number | null };
type Row = Omit<Post, "at"> & { at: string; msg: string | null };

let ready = false;
function db() {
  const d = messages.store();
  if (!ready) {
    d.run("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, coord TEXT NOT NULL, title TEXT, created TEXT NOT NULL, finished TEXT, closed TEXT, chain INTEGER NOT NULL DEFAULT 0, capped INTEGER NOT NULL DEFAULT 0, nudge TEXT)");
    d.run("CREATE TABLE IF NOT EXISTS members (job TEXT NOT NULL, name TEXT NOT NULL, addr TEXT NOT NULL, handoff TEXT, hops INTEGER NOT NULL DEFAULT 0, result TEXT, read INTEGER NOT NULL DEFAULT 0, last_post INTEGER, legacy INTEGER NOT NULL DEFAULT 0, status TEXT, status_at TEXT, PRIMARY KEY (job, name))");
    d.run("CREATE TABLE IF NOT EXISTS posts (job TEXT NOT NULL, seq INTEGER NOT NULL, id TEXT NOT NULL UNIQUE, by TEXT NOT NULL, at TEXT NOT NULL, tag TEXT, body TEXT NOT NULL, hops INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, msg TEXT, PRIMARY KEY (job, seq))");
    try { d.run("ALTER TABLE posts ADD COLUMN re INTEGER"); } catch {}
    ready = true;
  }
  return d;
}

export const job = (id: string) => db().query("SELECT * FROM jobs WHERE id = ?").get(id) as Job | null;
export const roster = (id: string) => db().query("SELECT * FROM members WHERE job = ? ORDER BY rowid").all(id) as Member[];
const openJobOf = (coord: string) => db().query("SELECT * FROM jobs WHERE coord = ? AND closed IS NULL ORDER BY created DESC").get(coord) as Job | null;
const post_ = (r: Row): Post => ({ job: r.job, seq: r.seq, id: r.id, by: r.by, at: JSON.parse(r.at), tag: r.tag, body: r.body, hops: r.hops, created: r.created, re: r.re ?? null });

function update(table: string, where: Record<string, string>, patch: Record<string, string | number | null>) {
  const k = Object.keys(patch), w = Object.keys(where);
  db().run(`UPDATE ${table} SET ${k.map((x) => `${x} = ?`).join(", ")} WHERE ${w.map((x) => `${x} = ?`).join(" AND ")}`, [...k.map((x) => patch[x]!), ...w.map((x) => where[x]!)]);
}

const machines = () => new Set((currentMembers()?.members ?? []).map((m) => m.machine));

export function nameFor(jobId: string | null, want: string | undefined, title: string | undefined) {
  const taken = new Set(jobId ? roster(jobId).map((m) => m.name) : []);
  const bad = (n: string) => RESERVED.has(n) || machines().has(n);
  if (want) {
    if (!messages.NAME.test(want)) throw new Error(`bad name ${want}: lowercase letters, digits and dashes, starting with a letter`);
    if (bad(want) || taken.has(want)) throw new Error(`@${want} is taken${taken.size ? `; the board has ${[...taken].map((n) => `@${n}`).join(", ")}` : ""}`);
    return want;
  }
  let base = (title ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^[^a-z]+/, "").split("-").slice(0, 3).join("-").slice(0, 20).replace(/-+$/, "") || "worker";
  if (bad(base)) base = `${base}-w`;
  let n = base;
  for (let i = 2; taken.has(n) || bad(n); i++) n = `${base}-${i}`;
  return n;
}

const LEAD = /^\s*((?:@[\w-]+[\s,]*)+)/;
const TAG = /^\s*\[(done|failed|blocked|stall)\]/i;

// Only a leading run of @names addresses a post, so `@types/node` in a sentence wakes nobody.
export function parse(text: string, names?: string[]) {
  const lead = text.match(LEAD);
  const at = [...new Set(lead ? [...lead[1]!.matchAll(/@([\w-]+)/g)].map((m) => m[1]!.toLowerCase()) : [])];
  if (names) {
    const unknown = at.filter((n) => n !== "all" && !names.includes(n));
    if (unknown.length) throw new Error(`no ${unknown.map((n) => `@${n}`).join(", ")} on this board; it has ${names.map((n) => `@${n}`).join(", ")}`);
  }
  const rest = text.slice(lead?.[0].length ?? 0);
  const tag = rest.match(TAG)?.[1]?.toLowerCase() ?? null;
  return { at, tag, text: rest.replace(TAG, "").trim() };
}

// The post this one answers: one it cites first ("re #12" or "#12" after the names and tag), else the latest that
// named its author and came from someone it names (or from anyone, for a post that names nobody).
export function replyTo(earlier: Pick<Post, "seq" | "by" | "at">[], by: string, body: string) {
  const { at, text } = parse(body);
  const cited = Number(text.match(/^(?:re\s+)?#(\d+)\b/i)?.[1]);
  if (cited && earlier.some((p) => p.seq === cited)) return cited;
  const me = by === "you" ? "coordinator" : by;
  const asked = (p: Pick<Post, "at">) => p.at.includes(me) || (p.at.includes("all") && me !== "coordinator");
  const from = (p: Pick<Post, "by">) => !at.length || at.includes(p.by === "you" ? "coordinator" : p.by);
  for (let i = earlier.length - 1; i >= 0; i--) if (asked(earlier[i]!) && from(earlier[i]!) && earlier[i]!.by !== by) return earlier[i]!.seq;
  return null;
}

export function wakeText(p: { seq: number; by: string; at: string[]; body: string }, machine: string) {
  const { tag, text } = parse(p.body);
  const body = text.length > WAKE_CUT ? `${text.slice(0, WAKE_CUT)}\n\n… (cut; the rest is in \`handoff board --seq ${p.seq}\`)` : text;
  const to = p.at.length ? ` to ${p.at.map((n) => `@${n}`).join(" ")}` : "";
  return `Board #${p.seq} from @${p.by} on ${machine}${to}${tag ? ` [${tag}]` : ""}:\n\n${body}`;
}

// A handoff from a chat joins that chat's open job, or opens one.
export async function handoff(i: PostInput): Promise<Entry> {
  const coord = addrOf(i.parent!);
  const open = openJobOf(coord);
  const name = nameFor(open?.id ?? null, i.name, i.title);
  const msg = await messages.post({ ...i, name, job: open?.id });
  if (msg.state.status === "refused") return msg;
  const id = msg.job!;
  if (!open) db().run("INSERT INTO jobs (id, coord, title, created) VALUES (?, ?, ?, ?)", [id, coord, i.title ?? null, msg.created]);
  db().run("INSERT OR IGNORE INTO members (job, name, addr, hops) VALUES (?, 'coordinator', ?, 0)", [id, coord]);
  db().run("INSERT INTO members (job, name, addr, handoff, hops) VALUES (?, ?, ?, ?, ?)", [id, name, `${machineOf(msg.to)}/chat:handoff:${msg.id}`, msg.id, msg.hops]);
  const r = append(id, { id: msg.id, by: "coordinator", body: `@${name} ${i.title ? `${i.title}\n\n` : ""}${msg.body}`.slice(0, MAX_BODY), hops: 0 }, false);
  messages.setState(msg.id, { seq: r.seq });
  return messages.get(msg.id)!;
}

type NewPost = { id: string; by: string; body: string; hops: number; msg?: Msg };

export function append(jobId: string, p: NewPost, wake = true) {
  const j = job(jobId);
  if (!j || j.closed) throw new Error(`job ${jobId} has ended`);
  const ms = roster(jobId);
  const known = db().query("SELECT seq FROM posts WHERE id = ?").get(p.id) as { seq: number } | null;
  if (known) return { job: jobId, seq: known.seq, at: [] as string[], undelivered: [] as string[] };
  const { at, tag } = parse(p.body, ms.map((m) => m.name));
  const worker = !LEADS.has(p.by);
  if (worker && at.includes("all")) throw new Error("only the coordinator writes to @all");
  const created = new Date().toISOString();
  if (worker) {
    const recent = db().query("SELECT COUNT(*) AS n FROM posts WHERE job = ? AND by = ? AND created > ?").get(jobId, p.by, new Date(Date.now() - RATE.ms).toISOString()) as { n: number };
    if (recent.n >= RATE.n) throw new Error(`@${p.by} posted ${RATE.n} times in 10 minutes; wait a little`);
  }
  if (p.body.length > MAX_BODY) throw new Error(`posts are limited to ${MAX_BODY} characters; attach a file or point to one`);
  let re: number | null = null;
  const seq = db().transaction(() => {
    const n = ((db().query("SELECT MAX(seq) AS n FROM posts WHERE job = ?").get(jobId) as { n: number | null }).n ?? 0) + 1;
    const earlier = (db().query("SELECT seq, by, at FROM posts WHERE job = ? ORDER BY seq DESC LIMIT 200").all(jobId) as { seq: number; by: string; at: string }[])
      .reverse().map((r) => ({ seq: r.seq, by: r.by, at: JSON.parse(r.at) as string[] }));
    re = replyTo(earlier, p.by, p.body);
    db().run("INSERT INTO posts (job, seq, id, by, at, tag, body, hops, created, msg, re) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [jobId, n, p.id, p.by, JSON.stringify(at), tag, p.body, p.hops, created, p.msg ? JSON.stringify(p.msg) : null, re]);
    return n;
  })();
  const author = p.by === "you" ? "coordinator" : p.by;
  if (author !== "board") update("members", { job: jobId, name: author }, { last_post: seq, ...(author === "coordinator" ? { read: seq } : {}) });
  if (author === "coordinator") update("jobs", { id: jobId }, { chain: 0, capped: 0 });
  const from = ms.find((m) => m.name === author);
  if (worker && from && (tag === "done" || tag === "failed")) {
    update("members", { job: jobId, name: author }, { result: tag });
    if (from.handoff && messages.get(from.handoff)) messages.setState(from.handoff, { status: tag });
  }
  if (worker && tag === "blocked") messages.notify(`@${p.by} is blocked`, parse(p.body).text);
  if (author === "coordinator" && tag === "done" && !at.length) update("jobs", { id: jobId }, { finished: created });
  const post: Post = { job: jobId, seq, id: p.id, by: p.by, at, tag, body: p.body, hops: p.hops, created, re };
  const undelivered = wake ? fanout(job(jobId)!, ms, post, p.msg) : [];
  return { job: jobId, seq, at, undelivered };
}

// Only the named are woken; a worker waking another spends the job's peer budget, which any coordinator post refills.
function fanout(j: Job, ms: Member[], post: Post, orig?: Msg) {
  const author = post.by === "you" ? "coordinator" : post.by;
  const worker = !LEADS.has(author);
  const names = post.at.includes("all") ? ms.filter((m) => m.name === "coordinator" || !m.result).map((m) => m.name) : post.at;
  const skipped: string[] = [];
  let chain = j.chain;
  for (const name of names) {
    if (name === author) continue;
    const m = ms.find((x) => x.name === name);
    if (!m) continue;
    if (name === "coordinator") {
      if (post.by !== "you") wakeCoordinator(j, post);
      continue;
    }
    if (worker && name !== "coordinator") {
      if (chain >= PEER_WAKES) { skipped.push(name); continue; }
      chain++;
    }
    void wakeMember(j, m, post, ms, orig).catch((e) => console.warn(`board: waking @${name}: ${e?.message ?? e}`));
  }
  if (worker) update("jobs", { id: j.id }, { chain });
  if (skipped.length && !j.capped) {
    update("jobs", { id: j.id }, { capped: 1 });
    append(j.id, { id: messages.newId(), by: "board", hops: 0,
      body: `@coordinator [stall] Workers have woken each other ${PEER_WAKES} times since you last posted, so #${post.seq} wasn't delivered to ${skipped.map((n) => `@${n}`).join(" ")}. Mention them again if they should go on.` });
  }
  return skipped;
}

function wakeCoordinator(j: Job, post: Post) {
  const s = openable(keyOf(j.coord));
  const author = roster(j.id).find((m) => m.name === post.by);
  if (!s) { messages.notify(`Board #${post.seq} from @${post.by}`, parse(post.body).text); return; }
  void s.load().then(() => s.prompt(wakeText(post, author ? machineOf(author.addr) : me()), []));
  update("members", { job: j.id, name: "coordinator" }, { read: Math.max(post.seq, roster(j.id).find((m) => m.name === "coordinator")?.read ?? 0) });
}

async function wakeMember(j: Job, m: Member, post: Post, ms: Member[], orig?: Msg) {
  const author = ms.find((x) => x.name === post.by);
  const hops = !author || LEADS.has(post.by) ? 0 : author.hops + 1;
  if (m.legacy) return legacyWake(j, m, wakeText(post, author ? machineOf(author.addr) : me()));
  const w: Msg = {
    v: 1, id: messages.newId(), from: j.coord, to: m.addr, created: messages.stamp(), body: post.body, hops, title: `board #${post.seq} from @${post.by}`,
    job: j.id, board: "wake", seq: post.seq, by: post.by, at: post.at, ...(orig ? { orig } : {}), sig: "",
  };
  w.sig = await signAs(messages.unsigned(w));
  if (machineOf(m.addr) === me()) {
    messages.put(w, { status: "arrived" }, true);
    await settleWake(w.id);
  } else {
    messages.put(w, { status: "sent" });
    await messages.send(w.id);
  }
}

// An engine from before boards takes a mention as a follow-up into the handoff's chat.
async function legacyWake(j: Job, m: Member, text: string) {
  const kind = m.handoff ? messages.get(m.handoff)?.kind : undefined;
  await messages.post({ to: m.addr, from: `chat:${keyOf(j.coord)}`, body: text, title: `board: ${j.title ?? j.id}`, kind });
}

function refusedWake(e: Entry, error: string) {
  if (e.board !== "wake" || !/no handler for board/.test(error) || !e.job) return;
  const m = roster(e.job).find((x) => x.addr === e.to);
  const j = job(e.job);
  if (!m || !j) return;
  update("members", { job: j.id, name: m.name }, { legacy: 1 });
  void legacyWake(j, m, wakeText({ seq: e.seq ?? 0, by: e.by ?? "coordinator", at: e.at ?? [], body: e.body }, machineOf(e.orig?.from ?? e.from)));
}

async function settleWake(id: string) {
  const e = messages.get(id);
  if (!e || !["arrived", "screening"].includes(e.state.status)) return;
  const author = machineOf(e.orig?.from ?? e.from);
  if (author !== me()) {
    const why = e.hops > messages.MAX_HOPS ? `it's ${e.hops} handoffs deep; past ${messages.MAX_HOPS} they wait for you`
      : messages.approvesAll() ? `board mentions into ${me()} wait for your approval` : null;
    if (why) return messages.hold(e, why);
    messages.setState(id, { status: "screening" });
    let flag: string | null;
    try { flag = await screen({ from: e.orig?.from ?? e.from, title: e.title, body: e.body }); }
    catch (err: any) { flag = `the screen couldn't run (${err?.message ?? err})`; }
    if (flag) return messages.hold(e, `flagged: ${flag}`);
  }
  deliverWake(e);
}

function deliverWake(e: Entry) {
  const s = openable(keyOf(e.to));
  if (!s) { messages.setState(e.id, { status: "failed", error: "the chat is closed" }); return messages.get(e.id)!.state; }
  void s.load().then(() => s.prompt(wakeText({ seq: e.seq ?? 0, by: e.by ?? "coordinator", at: e.at ?? [], body: e.body }, machineOf(e.orig?.from ?? e.from)), []));
  return messages.setState(e.id, { status: "done", delivered: messages.stamp() });
}

async function approveWake(e: Entry, yes: boolean) {
  if (yes) return deliverWake(e);
  return messages.setState(e.id, { status: "rejected", rejected: messages.stamp() });
}

const shape = (m: any): m is Msg => m && m.v === 1 && typeof m.id === "string" && messages.ID.test(m.id) && messages.ADDR.test(String(m.from)) && messages.ADDR.test(String(m.to)) && typeof m.body === "string";

function refuse(from: string, m: Msg, reason: string) {
  audit({ from, kind: "board", target: m.id, allowed: false, reason });
  return { error: `${me()} refused: ${reason}` };
}

export function receivePost(from: string, m: Msg) {
  if (!shape(m) || m.board !== "post") return { error: "not a board post" };
  if (machineOf(m.from) !== from || machineOf(m.to) !== me()) return { error: "sender or receiver doesn't match the hub's" };
  if (!verifyFrom(from, messages.unsigned(m), m.sig)) return refuse(from, m, `signature from ${from} doesn't verify`);
  const j = job(String(m.job ?? ""));
  if (!j || j.closed || m.to !== j.coord) return refuse(from, m, "a post to a board that's unknown or closed");
  const mem = roster(j.id).find((x) => x.addr === m.from && x.name !== "coordinator");
  if (!mem) return refuse(from, m, "a post from a chat that isn't on that board");
  if (m.body.length > MAX_BODY) return refuse(from, m, "a post that's too long");
  try {
    const r = append(j.id, { id: m.id, by: mem.name, body: m.body, hops: mem.hops, msg: m });
    audit({ from, kind: "board", target: m.id, allowed: true });
    return { ok: true, seq: r.seq, undelivered: r.undelivered };
  } catch (e: any) { return { error: String(e?.message ?? e) }; }
}

// A listener from before boards started workers without their name and job; the signed handoff has them.
function member<T extends { id: string; from: string; job?: string; name?: string; left?: string }>(h: T | null | undefined): T | null {
  if (!h) return null;
  if (!h.job || !h.name) {
    const e = messages.get(h.id);
    if (e?.job && e.name && e.from === h.from && e.job !== h.left) Object.assign(h, { job: e.job, name: e.name });
  }
  return h.job && h.name ? h : null;
}

// Only the machine that sent a chat's handoff may wake it, and a worker's words come with the worker's own signature.
export function receiveWake(from: string, m: Msg) {
  if (!shape(m) || m.board !== "wake") return { error: "not a board mention" };
  if (machineOf(m.from) !== from || machineOf(m.to) !== me()) return { error: "sender or receiver doesn't match the hub's" };
  if (!verifyFrom(from, messages.unsigned(m), m.sig)) return refuse(from, m, `signature from ${from} doesn't verify`);
  const h = member(sessions.get(keyOf(m.to))?.handoff ?? panes[keyOf(m.to)]?.handoff);
  if (!h || h.job !== m.job || h.from !== m.from) return refuse(from, m, "a mention for a chat that board didn't start");
  if (m.orig) {
    const o = m.orig;
    if (!shape(o) || o.board !== "post" || o.job !== m.job || o.body !== m.body || !verifyFrom(machineOf(o.from), messages.unsigned(o), o.sig)) return refuse(from, m, "a mention whose author's post doesn't verify");
  }
  if (messages.get(m.id)) return { ok: true };
  messages.put(m, { status: "arrived" }, true);
  void settleWake(m.id);
  return { ok: true };
}

// An older worker answers with `handoff reply`; that lands on the board as its post.
function landReply(e: Entry) {
  const orig = e.re ? messages.get(e.re) : null;
  if (!orig?.job || !orig.name || !job(orig.job)) return false;
  const mem = roster(orig.job).find((m) => m.name === orig.name);
  if (!mem) return false;
  const tag = ["done", "failed", "blocked"].includes(e.result ?? "") ? ` [${e.result}]` : "";
  const files = e.files?.length ? `\n\nAttached (${e.files.map((f) => f.name).join(", ")}): ${messages.filesOf(e.id)}/` : "";
  try {
    append(orig.job, { id: e.id, by: mem.name, body: `@coordinator${tag} ${e.body}${files}`.slice(0, MAX_BODY), hops: mem.hops, msg: e });
    return true;
  } catch { return false; }
}

type Role = { job: string; name: string; coord: string; addr: string; hops: number; handoff?: string };

export function roles(key: string): Role[] {
  const out: Role[] = [];
  const own = openJobOf(addrOf(key));
  if (own) out.push({ job: own.id, name: "coordinator", coord: own.coord, addr: own.coord, hops: 0 });
  const h = member(sessions.get(key)?.handoff ?? panes[key]?.handoff);
  if (h?.job && h.name && !panes[key]?.closed) out.push({ job: h.job, name: h.name, coord: h.from, addr: addrOf(key), hops: messages.get(h.id)?.hops ?? 0, handoff: h.id });
  return out;
}

function pick(rs: Role[], text: string, jobId?: string) {
  if (jobId) {
    const r = rs.find((x) => x.job === jobId);
    if (!r) throw new Error(`this chat isn't on board ${jobId}`);
    return r;
  }
  if (!rs.length) throw new Error("this chat isn't on a board; hand work off with `handoff post --to <machine>` to start one");
  if (rs.length === 1) return rs[0]!;
  const { at } = parse(text);
  const lead = rs.find((r) => r.name === "coordinator")!;
  const names = roster(lead.job).map((m) => m.name);
  return !at.includes("coordinator") && at.every((n) => n === "all" || names.includes(n)) ? lead : rs.find((r) => r !== lead)!;
}

// A chat posts to its board: on the coordinator's engine it's appended here, otherwise it's signed and sent there.
export async function post(key: string, text: string, o: { job?: string; human?: boolean } = {}) {
  if (!text.trim()) throw new Error("empty post");
  if (text.length > MAX_BODY) throw new Error(`posts are limited to ${MAX_BODY} characters; attach a file or point to one`);
  const r = pick(roles(key), text, o.job);
  if (r.name === "coordinator") return { ...append(r.job, { id: messages.newId(), by: o.human ? "you" : "coordinator", body: text, hops: 0 }), queued: false };
  let res: { job: string; seq: number | null; at: string[]; undelivered: string[]; queued: boolean };
  if (machineOf(r.coord) === me()) res = { ...append(r.job, { id: messages.newId(), by: r.name, body: text, hops: r.hops }), queued: false };
  else {
    const m: Msg = { v: 1, id: messages.newId(), from: r.addr, to: r.coord, created: messages.stamp(), body: text, hops: r.hops, title: `board post from @${r.name}`, job: r.job, board: "post", sig: "" };
    m.sig = await signAs(messages.unsigned(m));
    messages.put(m, { status: "sent" });
    const ans = await Promise.race([messages.send(m.id), Bun.sleep(10_000).then(() => null)]);
    if (ans?.error) throw new Error(String(ans.error));
    res = { job: r.job, seq: ans?.seq ?? null, at: parse(text).at, undelivered: ans?.undelivered ?? [], queued: !ans?.ok };
  }
  const { tag, text: note } = parse(text);
  const s = openable(key);
  if (s && tag && tag !== "stall") handoffs.report(s, tag, note.split("\n").find((l) => l.trim()) ?? "");
  if (tag === "done" && r.handoff && messages.get(r.handoff)?.self_close) handoffs.close(key, true);
  return res;
}

// Off the board, a worker gets no more mentions; its replies still reach the chat that sent it.
function drop(jobId: string, name: string, why: string) {
  const j = job(jobId);
  if (!j || name === "coordinator" || !roster(jobId).some((m) => m.name === name)) throw new Error(`no @${name} on this board`);
  append(jobId, { id: messages.newId(), by: "board", body: `@${name} ${why}`, hops: 0 }, false);
  db().run("DELETE FROM members WHERE job = ? AND name = ?", [jobId, name]);
  statusCache.delete(jobId);
}

function forget(key: string, jobId: string) {
  for (const h of [sessions.get(key)?.handoff, panes[key]?.handoff]) if (h?.job === jobId) { delete h.job; delete h.name; h.left = jobId; }
  savePanes();
}

// The coordinator takes a worker off its board, or a worker leaves the board it's on.
export async function remove(key: string, o: { job?: string; name?: string }) {
  const rs = roles(key);
  if (o.name) {
    const r = rs.find((x) => x.name === "coordinator" && (!o.job || x.job === o.job));
    if (!r) throw new Error("only the chat that runs a board can take others off it");
    drop(r.job, o.name, "was taken off the board");
    const m = Object.entries(panes).find(([, p]) => p.handoff?.job === r.job && p.handoff.name === o.name);
    if (m) forget(m[0], r.job);
    return { ok: true };
  }
  const r = rs.find((x) => x.name !== "coordinator" && (!o.job || x.job === o.job));
  if (!r) throw new Error("this chat isn't a worker on a board");
  const at = machineOf(r.coord);
  if (at === me()) drop(r.job, r.name, "left the board");
  else {
    const ans = await request(at, "board-leave", { job: r.job, as: r.addr }, 15_000);
    if (ans?.error) throw new Error(String(ans.error));
  }
  forget(key, r.job);
  return { ok: true };
}

function boardLeave(from: string, p: any) {
  const m = roster(String(p?.job ?? "")).find((x) => x.addr === p?.as && x.name !== "coordinator");
  if (!m || machineOf(m.addr) !== from) {
    audit({ from, kind: "board-leave", target: String(p?.job ?? ""), allowed: false, reason: "not on that board" });
    return { error: `${me()} refused: ${from} isn't on that board` };
  }
  audit({ from, kind: "board-leave", target: m.job, allowed: true });
  drop(m.job, m.name, "left the board");
  return { ok: true };
}

const statusCache = new Map<string, { at: number; st: Record<string, string> }>();

// Remote members' states are asked for, at most every 15 seconds, so the hub learns nothing new.
async function statuses(j: Job, ms: Member[]) {
  const hit = statusCache.get(j.id);
  if (hit && Date.now() - hit.at < STATUS_MS) return hit.st;
  const st: Record<string, string> = {};
  const remote = new Set<string>();
  for (const m of ms) {
    const at = machineOf(m.addr), key = keyOf(m.addr);
    if (at === me()) st[m.name] = panes[key]?.closed ? "closed" : sessions.get(key)?.activity ?? "idle";
    else if (!m.legacy) remote.add(at);
  }
  await Promise.all([...remote].map(async (at) => {
    try {
      const r = await request(at, "board-status", { job: j.id }, 10_000);
      for (const [n, a] of Object.entries(r?.members ?? {})) if (ms.some((m) => m.name === n && machineOf(m.addr) === at)) st[n] = String(a);
    } catch {}
  }));
  const now = new Date().toISOString();
  for (const m of ms) if ((st[m.name] ?? "unknown") !== m.status) update("members", { job: j.id, name: m.name }, { status: st[m.name] ?? "unknown", status_at: now });
  statusCache.set(j.id, { at: Date.now(), st });
  return st;
}

function postsOf(jobId: string, q: { since?: number; seq?: number; limit?: number }) {
  const limit = Math.min(Math.max(Number(q.limit) || 30, 1), 500);
  const rows = q.seq ? db().query("SELECT * FROM posts WHERE job = ? AND seq = ?").all(jobId, q.seq)
    : q.since !== undefined ? db().query("SELECT * FROM posts WHERE job = ? AND seq > ? ORDER BY seq LIMIT ?").all(jobId, q.since, limit)
    : db().query("SELECT * FROM posts WHERE job = ? ORDER BY seq DESC LIMIT ?").all(jobId, limit).reverse();
  return (rows as Row[]).map(post_);
}

async function local(jobId: string, q: { since?: number; seq?: number; limit?: number }, as: string | null) {
  const j = job(jobId)!;
  const st = await statuses(j, roster(jobId));
  const posts = postsOf(jobId, q);
  const head = (db().query("SELECT MAX(seq) AS n FROM posts WHERE job = ?").get(jobId) as { n: number | null }).n ?? 0;
  const mine = as ? roster(jobId).find((m) => m.addr === as) : null;
  if (mine && posts.length) update("members", { job: jobId, name: mine.name }, { read: Math.max(mine.read, posts.at(-1)!.seq) });
  return {
    job: { id: j.id, title: j.title, coord: machineOf(j.coord), finished: j.finished, closed: j.closed },
    members: roster(jobId).map((m) => ({ name: m.name, machine: machineOf(m.addr), key: keyOf(m.addr), handoff: m.handoff, result: m.result, status: st[m.name] ?? m.status ?? "unknown", last_post: m.last_post, read: m.read, legacy: Boolean(m.legacy) })),
    posts, head,
  };
}

export async function view(key: string, q: { job?: string; since?: number; seq?: number; limit?: number }) {
  const rs = roles(key);
  const r = q.job ? pick(rs, "", q.job) : rs.find((x) => x.name === "coordinator") ?? pick(rs, "");
  const at = machineOf(r.coord);
  if (at === me()) return { ...(await local(r.job, q, r.name === "coordinator" ? null : r.addr)), me: r.name };
  const ans = await request(at, "board-read", { job: r.job, as: r.addr, since: q.since, seq: q.seq, limit: q.limit }, 30_000);
  if (ans?.error) throw new Error(String(ans.error));
  return { ...ans, me: r.name };
}

async function boardRead(from: string, p: any) {
  const j = job(String(p?.job ?? ""));
  const ms = j ? roster(j.id) : [];
  if (!j || !ms.some((m) => machineOf(m.addr) === from)) {
    audit({ from, kind: "board-read", target: String(p?.job ?? ""), allowed: false, reason: "not on that board" });
    return { error: `${me()} refused: ${from} isn't on that board` };
  }
  audit({ from, kind: "board-read", target: j.id, allowed: true });
  const as = typeof p.as === "string" && machineOf(p.as) === from ? p.as : null;
  const num = (x: unknown) => (x === undefined || x === null ? undefined : Number(x));
  return local(j.id, { since: num(p.since), seq: num(p.seq), limit: num(p.limit) }, as);
}

function boardStatus(from: string, p: any) {
  const members: Record<string, string> = {};
  for (const [key, pane] of Object.entries(panes)) {
    const h = member(sessions.get(key)?.handoff ?? pane.handoff);
    if (h?.job && h.job === p?.job && h.name && machineOf(h.from) === from) members[h.name] = pane.closed ? "closed" : sessions.get(key)?.activity ?? "idle";
  }
  return { members };
}

export type Cause = { key: string; who: string; seq: number; from: string; since: number };

// Stalled: everyone live has been idle a while, and a mention went unanswered or a worker's post went to nobody.
export function stallCause(ms: Member[], posts: Post[], now: number): Cause | null {
  const live = ms.filter((m) => m.status !== "closed");
  if (!live.length || live.some((m) => m.status !== "idle" || !m.status_at || now - Date.parse(m.status_at) < IDLE_MS)) return null;
  const since = Math.max(...live.map((m) => Date.parse(m.status_at!)));
  const by = new Map(ms.map((m) => [m.name, m]));
  for (const p of posts) {
    if (p.by === "board" || p.tag === "done" || p.tag === "failed" || p.at.includes("all")) continue;
    for (const n of p.at) {
      const m = by.get(n);
      if (!m || m.status === "closed" || (n !== "coordinator" && m.result)) continue;
      if ((m.last_post ?? 0) < p.seq) return { key: `mention:${p.seq}:${n}`, who: n, seq: p.seq, from: p.by, since };
    }
  }
  const coord = by.get("coordinator");
  const lost = posts.find((p) => !LEADS.has(p.by) && !p.at.length && p.seq > Math.max(coord?.read ?? 0, coord?.last_post ?? 0));
  return lost ? { key: `nobody:${lost.seq}`, who: "coordinator", seq: lost.seq, from: lost.by, since } : null;
}

const clock = (t: number) => new Date(t).toTimeString().slice(0, 5);

function nudge(j: Job, cause: Cause | null, now = Date.now()) {
  const was = j.nudge ? JSON.parse(j.nudge) as { key: string; at: number; n: number } : null;
  if (!cause) { if (was) update("jobs", { id: j.id }, { nudge: null }); return; }
  const p = postsOf(j.id, { seq: cause.seq })[0];
  const ago = p ? `, ${Math.max(1, Math.round((now - Date.parse(p.created)) / 60_000))} min ago` : "";
  if (was?.key !== cause.key) {
    update("jobs", { id: j.id }, { nudge: JSON.stringify({ key: cause.key, at: now, n: 1 }) });
    const body = cause.key.startsWith("nobody")
      ? `@coordinator [stall] #${cause.seq} from @${cause.from} was addressed to nobody; everyone has been idle since ${clock(cause.since)}.`
      : `@${cause.who} [stall] #${cause.seq} is for you (from @${cause.from}${ago}).`;
    append(j.id, { id: messages.newId(), by: "board", body, hops: 0 });
    return;
  }
  if (was.n !== 1 || now - was.at < ESCALATE_MS) return;
  update("jobs", { id: j.id }, { nudge: JSON.stringify({ ...was, n: 2 }) });
  if (cause.who === "coordinator") messages.notify(`Board stalled: ${j.title ?? j.id}`, `#${cause.seq} from @${cause.from} is waiting on the coordinator`);
  else append(j.id, { id: messages.newId(), by: "board", hops: 0, body: `@coordinator [stall] @${cause.who} hasn't answered #${cause.seq}; everyone has been idle since ${clock(cause.since)}.` });
}

const pendingWakes = (jobId: string) => messages.list().some((e) => e.board && e.job === jobId && !e.sent && e.state.status !== "refused");

export async function tick(now = Date.now()) {
  for (const j of db().query("SELECT * FROM jobs WHERE closed IS NULL").all() as Job[]) {
    const ms = roster(j.id);
    const workers = ms.filter((m) => m.name !== "coordinator");
    if (workers.length && workers.every((m) => m.handoff && messages.get(m.handoff)?.state.closed)) {
      update("jobs", { id: j.id }, { closed: new Date(now).toISOString() });
      continue;
    }
    if (j.finished || pendingWakes(j.id)) continue;
    await statuses(j, ms);
    nudge(j, stallCause(roster(j.id), postsOf(j.id, { since: 0, limit: 500 }), now), now);
  }
  const old = new Date(now - KEEP_MS).toISOString();
  for (const t of ["posts", "members"]) db().run(`DELETE FROM ${t} WHERE job IN (SELECT id FROM jobs WHERE closed IS NOT NULL AND closed < ?)`, [old]);
  db().run("DELETE FROM jobs WHERE closed IS NOT NULL AND closed < ?", [old]);
}

const HANDOFF = "handoff";

export function messageText(e: Pick<Msg, "from" | "title" | "body" | "files" | "id">) {
  const who = e.title ? `${e.from} ("${e.title.replace(/"/g, "'")}")` : e.from;
  const files = e.files?.length ? `\n\nAttached (${e.files.map((f) => f.name).join(", ")}): ${messages.filesOf(e.id)}/` : "";
  const answer = messages.CHAT_ADDR.test(e.from) ? `\n\nTo answer, run \`${HANDOFF} send ${e.from} - <<'EOF'\` with your message.` : "";
  return `Message from ${who}:\n\n${e.body.trim()}${files}${answer}`;
}

// A message goes straight into the chat it names, as a prompt; no board, nothing to reply to.
function deliverMessage(e: Entry) {
  const key = e.to.match(messages.CHAT_ADDR)?.[1];
  const s = key ? openable(key) : undefined;
  if (!s) { messages.setState(e.id, { status: "failed", error: "the chat is closed" }); return; }
  handoffs.reopen(key!);
  void s.load().then(() => s.prompt(messageText(e), []));
  messages.setState(e.id, { status: "done", delivered: messages.stamp() });
}

const hasChat = (key: string) => Boolean(sessions.get(key) || (panes[key] && !panes[key]!.closed));

export function wire() {
  db();
  on("board", (from, p) => (p?.msg?.board === "wake" ? receiveWake(from, p.msg) : receivePost(from, p?.msg)));
  on("board-read", boardRead);
  on("board-status", boardStatus);
  on("board-leave", boardLeave);
  Object.assign(messages.hooks, { settle: settleWake, reply: landReply, refused: refusedWake, approve: approveWake, dm: deliverMessage, hasChat });
}

export function startBoard() {
  wire();
  setInterval(() => void tick().catch((e) => console.warn(`board: ${e?.message ?? e}`)), 60_000);
}

export const _test = { nudge, statusCache, update, boardRead, boardStatus, boardLeave, postsOf };
