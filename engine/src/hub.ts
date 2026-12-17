import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { appPinned, boxSecret, currentMembers, HUB_URL, kindOf, loadPub, member, setMembers, signAs, verifyFrom, writeSecret, type MemberList } from "./keys";
import { machineName } from "./machine";

const DIR = process.env.HERDR_CHAT_CONFIG ?? `${process.env.HOME}/.config/herdr-chat`;
const CONFIG = `${DIR}/hub.json`;
const state = () => process.env.HERDR_CHAT_STATE ?? `${process.env.HOME}/.local/state/herdr-chat`;
const BEAT_MS = 10_000;
const LATE_MS = 30_000;
// Envelopes older than this, or this far in the future, are refused, and ids are remembered this long.
const WINDOW_MS = 5 * 60_000;

export type Envelope = { v: 1; id: string; from: string; to: string; ts: number; kind: string; eph: string; iv: string; ct: string; sig: string };
type Config = { url?: string | null; serve?: boolean };
type Presence = { machine: string; connected: boolean; lastSeen: number | null; agents: Offer[] | null; repos: Repos | null };
// Where each repo, by owner/repo, is checked out on a machine; also advice, so not signed.
export type Repos = Record<string, string>;
// What a machine says it can run; advice for picking a handoff's agent and model, so it isn't signed.
export type Offer = { backend: string; name: string; available: boolean; models: string[] };
export type HubData = { hub: true; nonce: string; machine: string | null };

const me = machineName;
const b64 = (b: Buffer) => b.toString("base64");

// The app's choice in the signed member list wins; hub.json is for setups whose list doesn't name a hub.
export const listDecides = () => { const l = currentMembers(); return Boolean(l && "hub" in l); };

function config(): Config {
  const l = currentMembers();
  if (l && "hub" in l) return !l.hub ? {} : l.hub.machine === me() ? { serve: true } : { url: l.hub.url };
  try { return existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {}; } catch { return {}; }
}

function keyFor(secret: Buffer, e: Pick<Envelope, "id" | "from" | "to">) {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from(e.id), Buffer.from(`herdr-chat hub v1 ${e.from}>${e.to}`), 32));
}

// A fresh key per envelope, of the receiver's kind, so the hub relays bytes it can't read, and the signature says who sent it.
export async function seal(to: string, kind: string, payload: unknown): Promise<Envelope> {
  const them = member(to);
  if (!them) throw new Error(`${to} isn't in the member list`);
  const eph = kindOf(them) === "p256" ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("x25519");
  const head = { v: 1 as const, id: randomUUID(), from: me(), to, ts: Date.now(), kind };
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFor(diffieHellman({ privateKey: eph.privateKey, publicKey: loadPub(them.box) }), head), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(payload)), c.final(), c.getAuthTag()]);
  const env = { ...head, eph: b64(eph.publicKey.export({ type: "spki", format: "der" }) as Buffer), iv: b64(iv), ct: b64(ct) };
  return { ...env, sig: await signAs(env) };
}

const unsigned = ({ sig: _, ...rest }: Envelope) => rest;
const seen = new Map<string, number>();

export async function open(e: Envelope): Promise<unknown> {
  if (e?.v !== 1 || e.to !== me()) throw new Error("not for this machine");
  if (!verifyFrom(e.from, unsigned(e), e.sig)) throw new Error(`signature from ${e.from} doesn't verify`);
  const now = Date.now();
  if (Math.abs(now - e.ts) > WINDOW_MS) throw new Error("stale envelope");
  for (const [id, at] of seen) if (now - at > 2 * WINDOW_MS) seen.delete(id);
  if (seen.has(e.id)) throw new Error("replayed envelope");
  seen.set(e.id, now);
  const raw = Buffer.from(e.ct, "base64");
  const d = createDecipheriv("aes-256-gcm", keyFor(await boxSecret(loadPub(e.eph)), e), Buffer.from(e.iv, "base64"));
  d.setAuthTag(raw.subarray(raw.length - 16));
  return JSON.parse(Buffer.concat([d.update(raw.subarray(0, raw.length - 16)), d.final()]).toString());
}

type Handler = (from: string, payload: any) => unknown | Promise<unknown>;
const handlers = new Map<string, Handler>();
export const on = (kind: string, h: Handler) => void handlers.set(kind, h);
const waiting = new Map<string, { to: string; done: (payload: any) => void }>();

on("ping", (_from, p) => ({ pong: p?.at ?? null }));

// Handlers' answers go back as a "reply" envelope naming the request.
async function deliver(e: Envelope, send: (env: Envelope) => void) {
  let payload: any;
  try { payload = await open(e); } catch (err) { console.warn(`hub: refused envelope ${e?.id} from ${e?.from}: ${err}`); return; }
  if (e.kind === "reply") {
    const w = waiting.get(payload?.re);
    // Only the machine a request went to may answer it; the hub sees request ids and could otherwise.
    if (w && w.to === e.from) w.done(payload?.body);
    return;
  }
  const h = handlers.get(e.kind);
  const body = !h ? { error: `no handler for ${e.kind}` } : await Promise.resolve(h(e.from, payload)).catch((err) => ({ error: String(err?.message ?? err) }));
  try { send(await seal(e.from, "reply", { re: e.id, body })); } catch (err) { console.warn(`hub: couldn't answer ${e.id} from ${e.from}: ${err}`); }
}

// ---- Serving: the hub side ----

const conns = new Map<string, ServerWebSocket<HubData>>();
const offers = new Map<string, Offer[]>();
let ownOffer: () => Offer[] = () => [];
export const offerAgents = (f: () => Offer[]) => void (ownOffer = f);
const repoOffers = new Map<string, Repos>();
let ownRepos: () => Repos = () => ({});
export const offerRepos = (f: () => Repos) => void (ownRepos = f);

const str = (x: unknown, n: number) => String(x ?? "").slice(0, n);
function offerOf(x: unknown): Offer[] | null {
  if (!Array.isArray(x)) return null;
  return x.slice(0, 8).map((a: any) => ({
    backend: str(a?.backend, 20), name: str(a?.name, 40), available: Boolean(a?.available),
    models: (Array.isArray(a?.models) ? a.models : []).slice(0, 40).map((m: unknown) => str(m, 80)),
  }));
}
function reposOf(x: unknown): Repos | null {
  if (!x || typeof x !== "object" || Array.isArray(x)) return null;
  return Object.fromEntries(Object.entries(x).slice(0, 500).filter(([, v]) => typeof v === "string").map(([k, v]) => [str(k, 200), str(v, 300)]));
}
const lastSeen = new Map<string, number>();

// ---- Metadata rules: fixed, no model; the hub sees who talks to whom, never what ----

const HOUR = 3_600_000;
const BURST = { n: 60, ms: 5 * 60_000 };
const CHAIN_MS = 10 * 60_000;
const FAILED_JOINS = { n: 5, ms: 10 * 60_000 };
type Relay = { from: string; to: string; kind: string; at: number };
type Warning = { machine: string; rule: "burst" | "new-pair" | "chain" | "failed-joins"; detail: string; at: number };
const relays: Relay[] = [];
const failedJoins: { machine: string; at: number }[] = [];
let warnings: Warning[] = [];
const cleared = new Map<string, number>();
let pausedSet: Set<string> | null = null;
const PAUSED = () => `${state()}/hub-paused.json`;
// Pauses outlive a restart of the hub; only clearing lifts them.
function pausedNow() {
  if (pausedSet) return pausedSet;
  try { pausedSet = new Set(JSON.parse(readFileSync(PAUSED(), "utf8"))); } catch { pausedSet = new Set(); }
  return pausedSet;
}
function savePaused() {
  try { mkdirSync(state(), { recursive: true }); writeFileSync(PAUSED(), JSON.stringify([...pausedNow()])); } catch {}
}
let pairs: { created: number; seen: string[] } | null = null;
const PAIRS = () => `${state()}/hub-pairs.json`;

function knownPairs() {
  if (pairs) return pairs;
  try { pairs = JSON.parse(readFileSync(PAIRS(), "utf8")); } catch {}
  if (!pairs || !Array.isArray(pairs.seen)) pairs = { created: Date.now(), seen: [] };
  return pairs;
}

function warn(w: Omit<Warning, "at">, pause = false) {
  const at = Date.now();
  if (warnings.some((x) => x.machine === w.machine && x.rule === w.rule && x.detail === w.detail && at - x.at < HOUR)) return;
  warnings = [...warnings.filter((x) => at - x.at < 24 * HOUR), { ...w, at }].slice(-200);
  if (pause) { pausedNow().add(w.machine); savePaused(); }
  console.warn(`hub: ${w.machine}: ${w.detail}${pause ? " (paused)" : ""}`);
  try { mkdirSync(state(), { recursive: true }); appendFileSync(`${state()}/hub-warnings.jsonl`, JSON.stringify({ ...w, at, paused: pause }) + "\n"); } catch {}
}

// Replies and attachment pulls answer something already counted, so they don't count again.
const isHandoff = (kind: string) => kind === "handoff";
const counted = (kind: string) => kind === "read" || kind === "board" || kind === "board-read" || isHandoff(kind);

function record(e: Pick<Envelope, "from" | "to" | "kind">) {
  const now = Date.now();
  while (relays.length && now - relays[0]!.at > HOUR) relays.shift();
  relays.push({ from: e.from, to: e.to, kind: e.kind, at: now });
  if (!counted(e.kind)) return;
  const since = Math.max(now - BURST.ms, cleared.get(e.from) ?? 0);
  const recent = relays.filter((r) => r.from === e.from && counted(r.kind) && r.at > since).length;
  if (recent > BURST.n) warn({ machine: e.from, rule: "burst", detail: `over ${BURST.n} reads and handoffs in ${BURST.ms / 60_000} min` }, true);
  const known = knownPairs(), pair = `${e.from}>${e.to}`;
  if (!known.seen.includes(pair)) {
    known.seen.push(pair);
    // The first hour after a hub starts keeping pairs is learning, not news.
    if (now - known.created > HOUR) warn({ machine: e.from, rule: "new-pair", detail: `talked to ${e.to} for the first time` });
    try { mkdirSync(state(), { recursive: true }); writeFileSync(PAIRS(), JSON.stringify(known)); } catch {}
  }
  if (isHandoff(e.kind)) {
    const before = relays.find((r) => isHandoff(r.kind) && r.to === e.from && r.from !== e.to && now - r.at < CHAIN_MS);
    if (before) warn({ machine: e.from, rule: "chain", detail: `${before.from} → ${e.from} → ${e.to} within ${CHAIN_MS / 60_000} min` });
  }
}

function joinFailed(machine: string) {
  const now = Date.now();
  failedJoins.push({ machine, at: now });
  while (failedJoins.length && now - failedJoins[0]!.at > FAILED_JOINS.ms) failedJoins.shift();
  const n = failedJoins.filter((f) => f.machine === machine).length;
  if (n >= FAILED_JOINS.n) warn({ machine, rule: "failed-joins", detail: `${FAILED_JOINS.n} or more refused joins in ${FAILED_JOINS.ms / 60_000} min` });
}

function activity() {
  const now = Date.now(), out: Record<string, { reads: number; handoffs: number }> = {};
  for (const r of relays) {
    if (now - r.at > HOUR || !counted(r.kind)) continue;
    const a = (out[`${r.from}>${r.to}`] ??= { reads: 0, handoffs: 0 });
    if (r.kind === "read") a.reads++;
    else a.handoffs++;
  }
  return out;
}

const watch = () => ({ activity: activity(), warnings, paused: [...pausedNow()] });

// Clears a machine's warnings and lets it send again, after you've looked.
export function clearWarnings(machine: string) {
  warnings = warnings.filter((w) => w.machine !== machine);
  cleared.set(machine, Date.now());
  pausedNow().delete(machine);
  savePaused();
  broadcast();
  return watch();
}

export const serving = () => Boolean(config().serve);

function presence(): Presence[] {
  return (currentMembers()?.members ?? []).map((m) => ({
    machine: m.machine,
    connected: m.machine === me() || (conns.has(m.machine) && Date.now() - (lastSeen.get(m.machine) ?? 0) < LATE_MS),
    lastSeen: m.machine === me() ? Date.now() : lastSeen.get(m.machine) ?? null,
    agents: m.machine === me() ? ownOffer() : offers.get(m.machine) ?? null,
    repos: m.machine === me() ? ownRepos() : repoOffers.get(m.machine) ?? null,
  }));
}

function broadcast() {
  const msg = JSON.stringify({ type: "presence", members: presence(), ...watch() });
  for (const ws of conns.values()) ws.send(msg);
}

export function hubData(): HubData {
  return { hub: true, nonce: b64(randomBytes(24)), machine: null };
}

// A member still pointing here after the hub moved gets the newer signed list, which names the new hub.
function moveAway(ws: ServerWebSocket<HubData>) {
  const list = currentMembers();
  if (list && "hub" in list) ws.send(JSON.stringify({ type: "moved", list }));
  ws.close(list?.hub ? 4005 : 4004, list?.hub ? `the hub moved to ${list.hub.machine}` : "this engine isn't a hub");
}

export function hubOpen(ws: ServerWebSocket<HubData>) {
  if (!serving() && !listDecides()) return ws.close(4004, "this engine isn't a hub");
  ws.send(JSON.stringify({ type: "challenge", nonce: ws.data.nonce, hub: me() }));
}

export function hubMessage(ws: ServerWebSocket<HubData>, raw: string) {
  const m = JSON.parse(raw);
  if (!ws.data.machine) {
    if (m.type !== "join" || typeof m.machine !== "string") return ws.close(4001, "join first");
    if (m.machine === me() || !verifyFrom(m.machine, { t: "join", nonce: ws.data.nonce, hub: me() }, String(m.sig ?? ""))) {
      if (serving() && /^[\w.-]{1,64}$/.test(m.machine)) joinFailed(m.machine);
      return ws.close(4003, "not a member");
    }
    // Only a member that proved itself learns where the hub went, and the list that says so.
    if (!serving()) return moveAway(ws);
    conns.get(m.machine)?.close(4000, "replaced by a newer connection");
    ws.data.machine = m.machine;
    conns.set(m.machine, ws);
    lastSeen.set(m.machine, Date.now());
    const offer = offerOf(m.agents);
    if (offer) offers.set(m.machine, offer);
    const repos = reposOf(m.repos);
    if (repos) repoOffers.set(m.machine, repos);
    console.log(`hub: ${m.machine} joined`);
    ws.send(JSON.stringify({ type: "joined", hub: me(), list: currentMembers() }));
    return broadcast();
  }
  lastSeen.set(ws.data.machine, Date.now());
  if (m.type === "beat") {
    const offer = offerOf(m.agents), repos = reposOf(m.repos);
    if (offer) offers.set(ws.data.machine, offer);
    if (repos) repoOffers.set(ws.data.machine, repos);
    if (offer || repos) broadcast();
    return ws.send(JSON.stringify({ type: "presence", members: presence(), ...watch() }));
  }
  if (m.type !== "send") return;
  const e = m.env as Envelope;
  // Only the hub's word that a member sent it is checked here; receivers check everything again.
  if (e?.from !== ws.data.machine || !verifyFrom(e.from, unsigned(e), e.sig)) return ws.close(4003, "envelope not signed by this member");
  if (pausedNow().has(e.from) && e.kind !== "reply") return ws.send(JSON.stringify({ type: "undeliverable", id: e.id, to: e.to, reason: `the hub paused ${e.from} until you look at it in the Machines tab` }));
  if (e.to === me()) {
    record(e);
    return void deliver(e, (r) => ws.send(JSON.stringify({ type: "deliver", env: r })));
  }
  const to = conns.get(e.to);
  if (!to) return ws.send(JSON.stringify({ type: "undeliverable", id: e.id, to: e.to }));
  record(e);
  to.send(JSON.stringify({ type: "deliver", env: e }));
}

export function hubClose(ws: ServerWebSocket<HubData>) {
  const m = ws.data.machine;
  if (m && conns.get(m) === ws) {
    conns.delete(m);
    console.log(`hub: ${m} left`);
    broadcast();
  }
}

// A new member list drops anyone no longer on it.
export function membersChanged() {
  const names = new Set((currentMembers()?.members ?? []).map((m) => m.machine));
  for (const [m, ws] of conns) if (!names.has(m)) ws.close(4003, "no longer a member");
  broadcast();
  const before = client;
  apply();
  if (client && client === before) client.restart();
}

// The hub isn't authenticated, so a list from it is only taken where the app's key is already pinned.
function adopt(list: MemberList | undefined) {
  if (!list || !appPinned()) return false;
  try { setMembers(list); } catch { return false; }
  console.log(`hub: took a newer member list from the hub${list.hub ? ` (hub: ${list.hub.machine})` : ""}`);
  membersChanged();
  return true;
}

// ---- Joining: the member side ----

class HubClient {
  ws: WebSocket | null = null;
  state: "connecting" | "connected" | "offline" = "offline";
  error: string | null = null;
  since = Date.now();
  members: Presence[] = [];
  watch: ReturnType<typeof watch> = { activity: {}, warnings: [], paused: [] };
  hub: string | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private delay = 1000;
  private stopped = false;

  constructor(readonly url: string) {
    this.connect();
  }

  private lastOffer = "";
  private lastRepos = "";
  private offered() {
    const o = ownOffer();
    this.lastOffer = JSON.stringify(o);
    return o;
  }
  private offerChanged() {
    return JSON.stringify(ownOffer()) !== this.lastOffer;
  }
  private reposOffered() {
    const r = ownRepos();
    this.lastRepos = JSON.stringify(r);
    return r;
  }
  private reposChanged() {
    return JSON.stringify(ownRepos()) !== this.lastRepos;
  }

  private set(state: HubClient["state"], error: string | null = null) {
    if (state !== this.state) this.since = Date.now();
    this.state = state;
    this.error = error;
  }

  private connect() {
    if (this.stopped) return;
    this.set("connecting", this.error);
    const ws = new WebSocket(this.url);
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.type === "challenge") this.hub = String(m.hub ?? "") || null;
      if (m.type === "challenge") void signAs({ t: "join", nonce: m.nonce, hub: m.hub }).then((sig) => ws.send(JSON.stringify({ type: "join", machine: me(), sig, agents: this.offered(), repos: this.reposOffered() })), (err) => { console.warn(`hub: couldn't sign the join: ${err}`); ws.close(1000); });
      else if (m.type === "joined") {
        this.set("connected");
        if (m.list && m.list.seq > (currentMembers()?.seq ?? 0)) queueMicrotask(() => adopt(m.list));
        this.delay = 1000;
        this.beat = setInterval(() => ws.send(JSON.stringify({ type: "beat", ...(this.offerChanged() && { agents: this.offered() }), ...(this.reposChanged() && { repos: this.reposOffered() }) })), BEAT_MS);
      } else if (m.type === "presence") {
        this.members = m.members;
        this.watch = { activity: m.activity ?? {}, warnings: m.warnings ?? [], paused: m.paused ?? [] };
      } else if (m.type === "moved") queueMicrotask(() => adopt(m.list));
      else if (m.type === "deliver") void deliver(m.env, (r) => this.send(r));
      else if (m.type === "undeliverable") waiting.get(m.id)?.done({ error: m.reason ? String(m.reason) : `${m.to} isn't connected to the hub` });
    };
    ws.onclose = (ev) => {
      if (this.beat) clearInterval(this.beat);
      this.beat = null;
      if (this.ws !== ws) return;
      this.ws = null;
      this.set("offline", ev.reason || (ev.code === 1006 ? "can't reach the hub" : `closed (${ev.code})`));
      if (this.stopped || ev.code === 4003) return;
      this.retry = setTimeout(() => this.connect(), this.delay);
      this.delay = Math.min(this.delay * 2, 30_000);
    };
  }

  send(e: Envelope) {
    if (this.state !== "connected" || !this.ws) throw new Error("not connected to the hub");
    this.ws.send(JSON.stringify({ type: "send", env: e }));
  }

  restart() {
    const ws = this.ws;
    this.ws = null;
    ws?.close(1000);
    if (this.retry) clearTimeout(this.retry);
    this.delay = 1000;
    setTimeout(() => this.connect(), 100);
  }

  stop() {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.ws?.close(1000);
  }
}

let client: HubClient | null = null;

function apply() {
  const c = config();
  if (client && client.url !== c.url) { client.stop(); client = null; }
  if (c.url && !client) client = new HubClient(c.url);
  if (!c.serve) for (const ws of conns.values()) moveAway(ws);
}

export const startHub = apply;

export function setHub(c: Config) {
  if (listDecides()) throw new Error("the member list names the hub; change it with herdr-hub use, or in the Machines tab");
  const next: Config = { url: c.url ?? null, serve: Boolean(c.serve) };
  if (next.url && !HUB_URL.test(next.url)) throw new Error("a hub address looks like ws://host:7777/hub");
  writeSecret(CONFIG, JSON.stringify(next, null, 2));
  apply();
  return status();
}

export function status() {
  const c = config();
  const chosen = listDecides() ? currentMembers()?.hub ?? null : undefined;
  if (c.serve) return { role: "hub" as const, machine: me(), hub: me(), chosen, members: presence(), ...watch() };
  if (client) return { role: "member" as const, machine: me(), hub: client.hub, chosen, url: client.url, state: client.state, since: client.since, error: client.error, members: client.members, ...client.watch };
  return { role: "none" as const, machine: me(), hub: null, chosen, members: [], activity: {}, warnings: [], paused: [] };
}

// Sends to another member and waits for its handler's answer; through the hub, or straight in when this is the hub.
export async function request(to: string, kind: string, payload: unknown, timeout = 30_000): Promise<any> {
  const e = await seal(to, kind, payload);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { waiting.delete(e.id); reject(new Error(`no answer from ${to}`)); }, timeout);
    waiting.set(e.id, { to, done: (body) => { clearTimeout(timer); waiting.delete(e.id); resolve(body); } });
    try {
      if (serving()) {
        const ws = conns.get(to);
        if (!ws) throw new Error(`${to} isn't connected to the hub`);
        ws.send(JSON.stringify({ type: "deliver", env: e }));
      } else if (client) client.send(e);
      else throw new Error("no hub set; set one with herdr-hub use <machine>");
    } catch (err) {
      clearTimeout(timer);
      waiting.delete(e.id);
      reject(err);
    }
  });
}
