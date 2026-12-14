import { existsSync, readFileSync } from "node:fs";
import { createCipheriv, createDecipheriv, diffieHellman, generateKeyPairSync, hkdfSync, randomBytes, randomUUID } from "node:crypto";
import type { ServerWebSocket } from "bun";
import { currentMembers, loadPriv, loadPub, machineKeys, member, signAs, verifyFrom, writeSecret } from "./keys";

const DIR = process.env.HERDR_CHAT_CONFIG ?? `${process.env.HOME}/.config/herdr-chat`;
const CONFIG = `${DIR}/hub.json`;
const BEAT_MS = 10_000;
const LATE_MS = 30_000;
// Envelopes older than this, or this far in the future, are refused, and ids are remembered this long.
const WINDOW_MS = 5 * 60_000;

export type Envelope = { v: 1; id: string; from: string; to: string; ts: number; kind: string; eph: string; iv: string; ct: string; sig: string };
type Config = { url?: string | null; serve?: boolean };
type Presence = { machine: string; connected: boolean; lastSeen: number | null };
export type HubData = { hub: true; nonce: string; machine: string | null };

const me = () => process.env.HERDR_MACHINE ?? "mac";
const b64 = (b: Buffer) => b.toString("base64");

function config(): Config {
  try { return existsSync(CONFIG) ? JSON.parse(readFileSync(CONFIG, "utf8")) : {}; } catch { return {}; }
}

function keyFor(secret: Buffer, e: Pick<Envelope, "id" | "from" | "to">) {
  return Buffer.from(hkdfSync("sha256", secret, Buffer.from(e.id), Buffer.from(`herdr-chat hub v1 ${e.from}>${e.to}`), 32));
}

// A fresh key per envelope, so the hub relays bytes it can't read, and the signature says who sent it.
export function seal(to: string, kind: string, payload: unknown): Envelope {
  const them = member(to);
  if (!them) throw new Error(`${to} isn't in the member list`);
  const eph = generateKeyPairSync("x25519");
  const head = { v: 1 as const, id: randomUUID(), from: me(), to, ts: Date.now(), kind };
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyFor(diffieHellman({ privateKey: eph.privateKey, publicKey: loadPub(them.box) }), head), iv);
  const ct = Buffer.concat([c.update(JSON.stringify(payload)), c.final(), c.getAuthTag()]);
  const env = { ...head, eph: b64(eph.publicKey.export({ type: "spki", format: "der" }) as Buffer), iv: b64(iv), ct: b64(ct) };
  return { ...env, sig: signAs(env) };
}

const unsigned = ({ sig: _, ...rest }: Envelope) => rest;
const seen = new Map<string, number>();

export function open(e: Envelope): unknown {
  if (e?.v !== 1 || e.to !== me()) throw new Error("not for this machine");
  if (!verifyFrom(e.from, unsigned(e), e.sig)) throw new Error(`signature from ${e.from} doesn't verify`);
  const now = Date.now();
  if (Math.abs(now - e.ts) > WINDOW_MS) throw new Error("stale envelope");
  for (const [id, at] of seen) if (now - at > 2 * WINDOW_MS) seen.delete(id);
  if (seen.has(e.id)) throw new Error("replayed envelope");
  seen.set(e.id, now);
  const raw = Buffer.from(e.ct, "base64");
  const d = createDecipheriv("aes-256-gcm", keyFor(diffieHellman({ privateKey: loadPriv(machineKeys().box.priv), publicKey: loadPub(e.eph) }), e), Buffer.from(e.iv, "base64"));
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
  try { payload = open(e); } catch (err) { console.warn(`hub: refused envelope ${e?.id} from ${e?.from}: ${err}`); return; }
  if (e.kind === "reply") {
    const w = waiting.get(payload?.re);
    // Only the machine a request went to may answer it; the hub sees request ids and could otherwise.
    if (w && w.to === e.from) w.done(payload?.body);
    return;
  }
  const h = handlers.get(e.kind);
  if (!h) return send(seal(e.from, "reply", { re: e.id, body: { error: `no handler for ${e.kind}` } }));
  const body = await Promise.resolve(h(e.from, payload)).catch((err) => ({ error: String(err?.message ?? err) }));
  send(seal(e.from, "reply", { re: e.id, body }));
}

// ---- Serving: the hub side ----

const conns = new Map<string, ServerWebSocket<HubData>>();
const lastSeen = new Map<string, number>();

export const serving = () => Boolean(config().serve);

function presence(): Presence[] {
  return (currentMembers()?.members ?? []).map((m) => ({
    machine: m.machine,
    connected: m.machine === me() || (conns.has(m.machine) && Date.now() - (lastSeen.get(m.machine) ?? 0) < LATE_MS),
    lastSeen: m.machine === me() ? Date.now() : lastSeen.get(m.machine) ?? null,
  }));
}

function broadcast() {
  const msg = JSON.stringify({ type: "presence", members: presence() });
  for (const ws of conns.values()) ws.send(msg);
}

export function hubData(): HubData {
  return { hub: true, nonce: b64(randomBytes(24)), machine: null };
}

export function hubOpen(ws: ServerWebSocket<HubData>) {
  if (!serving()) return ws.close(4004, "this engine isn't a hub");
  ws.send(JSON.stringify({ type: "challenge", nonce: ws.data.nonce, hub: me() }));
}

export function hubMessage(ws: ServerWebSocket<HubData>, raw: string) {
  const m = JSON.parse(raw);
  if (!ws.data.machine) {
    if (m.type !== "join" || typeof m.machine !== "string") return ws.close(4001, "join first");
    if (m.machine === me() || !verifyFrom(m.machine, { t: "join", nonce: ws.data.nonce, hub: me() }, String(m.sig ?? ""))) return ws.close(4003, "not a member");
    conns.get(m.machine)?.close(4000, "replaced by a newer connection");
    ws.data.machine = m.machine;
    conns.set(m.machine, ws);
    lastSeen.set(m.machine, Date.now());
    console.log(`hub: ${m.machine} joined`);
    ws.send(JSON.stringify({ type: "joined", hub: me() }));
    return broadcast();
  }
  lastSeen.set(ws.data.machine, Date.now());
  if (m.type === "beat") return ws.send(JSON.stringify({ type: "presence", members: presence() }));
  if (m.type !== "send") return;
  const e = m.env as Envelope;
  // Only the hub's word that a member sent it is checked here; receivers check everything again.
  if (e?.from !== ws.data.machine || !verifyFrom(e.from, unsigned(e), e.sig)) return ws.close(4003, "envelope not signed by this member");
  if (e.to === me()) return void deliver(e, (r) => ws.send(JSON.stringify({ type: "deliver", env: r })));
  const to = conns.get(e.to);
  if (to) to.send(JSON.stringify({ type: "deliver", env: e }));
  else ws.send(JSON.stringify({ type: "undeliverable", id: e.id, to: e.to }));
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
  if (client) client.restart();
}

// ---- Joining: the member side ----

class HubClient {
  ws: WebSocket | null = null;
  state: "connecting" | "connected" | "offline" = "offline";
  error: string | null = null;
  since = Date.now();
  members: Presence[] = [];
  hub: string | null = null;
  private beat: ReturnType<typeof setInterval> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private delay = 1000;
  private stopped = false;

  constructor(readonly url: string) {
    this.connect();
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
      if (m.type === "challenge") ws.send(JSON.stringify({ type: "join", machine: me(), sig: signAs({ t: "join", nonce: m.nonce, hub: m.hub }) }));
      else if (m.type === "joined") {
        this.set("connected");
        this.delay = 1000;
        this.beat = setInterval(() => ws.send(JSON.stringify({ type: "beat" })), BEAT_MS);
      } else if (m.type === "presence") this.members = m.members;
      else if (m.type === "deliver") void deliver(m.env, (r) => this.send(r));
      else if (m.type === "undeliverable") waiting.get(m.id)?.done({ error: `${m.to} isn't connected to the hub` });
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

export function startHub() {
  const url = config().url;
  if (url && !client) client = new HubClient(url);
}

export function setHub(c: Config) {
  const next: Config = { url: c.url ?? null, serve: Boolean(c.serve) };
  if (next.url && !/^wss?:\/\/[^/]+\/hub$/.test(next.url)) throw new Error("a hub address looks like ws://host:7777/hub");
  writeSecret(CONFIG, JSON.stringify(next, null, 2));
  client?.stop();
  client = next.url ? new HubClient(next.url) : null;
  if (!next.serve) for (const ws of conns.values()) ws.close(4004, "this engine isn't a hub anymore");
  return status();
}

export function status() {
  const c = config();
  if (c.serve) return { role: "hub" as const, machine: me(), hub: me(), members: presence() };
  if (client) return { role: "member" as const, machine: me(), hub: client.hub, url: client.url, state: client.state, since: client.since, error: client.error, members: client.members };
  return { role: "none" as const, machine: me(), hub: null, members: [] };
}

// Sends to another member and waits for its handler's answer; through the hub, or straight in when this is the hub.
export function request(to: string, kind: string, payload: unknown, timeout = 30_000): Promise<any> {
  const e = seal(to, kind, payload);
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
