import { expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import "./keys-env";

process.env.HERDR_MACHINE ??= "a";
const k = await import("../src/keys");
const hub = await import("../src/hub");
const me = process.env.HERDR_MACHINE!;

const b64 = (b: Buffer) => b.toString("base64");
// d stands in for a machine with a hardware key: P-256 for both.
const peer = (p256 = false) => {
  const s = p256 ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("ed25519");
  const x = p256 ? generateKeyPairSync("ec", { namedCurve: "prime256v1" }) : generateKeyPairSync("x25519");
  return { s, alg: p256 ? "sha256" : null, pub: { sign: b64(s.publicKey.export({ type: "spki", format: "der" }) as Buffer), box: b64(x.publicKey.export({ type: "spki", format: "der" }) as Buffer) } };
};
const peers = { b: peer(), c: peer(), d: peer(true) };
const members = [{ machine: me, ...k.publicKeys() }, ...Object.entries(peers).map(([machine, p]) => ({ machine, ...p.pub }))];
const sigBy = (name: keyof typeof peers, data: unknown) => b64(sign(peers[name].alg, Buffer.from(k.canonical(data)), peers[name].s.privateKey));

type Fake = { data: any; sent: any[]; closed: [number, string] | null; send: (m: string) => void; close: (c: number, r: string) => void };
const socket = (): Fake => {
  const f: Fake = { data: hub.hubData(), sent: [], closed: null, send: (m) => void f.sent.push(JSON.parse(m)), close: (c, r) => void (f.closed = [c, r]) };
  return f;
};
const join = (name: keyof typeof peers) => {
  const ws = socket();
  hub.hubOpen(ws as any);
  hub.hubMessage(ws as any, JSON.stringify({ type: "join", machine: name, sig: sigBy(name, { t: "join", nonce: ws.data.nonce, hub: me }) }));
  return ws;
};
const send = (ws: Fake, from: keyof typeof peers, to: string, kind: string) => {
  const env = { v: 1, id: crypto.randomUUID(), from, to, ts: Date.now(), kind, eph: "", iv: "", ct: "" };
  hub.hubMessage(ws as any, JSON.stringify({ type: "send", env: { ...env, sig: sigBy(from, env) } }));
};

writeFileSync(`${process.env.HERDR_CHAT_STATE}/hub-pairs.json`, JSON.stringify({ created: 0, seen: ["b>c"] }));
await Bun.sleep(2);
k.setMembers(await k.signMembers(members, undefined, { machine: me, url: "ws://a:7777/hub" }));
hub.startHub();

test("the member list names the hub, and hub.json can't override it", () => {
  expect(hub.status().role).toBe("hub");
  expect(() => hub.setHub({ url: null })).toThrow(/member list names the hub/);
});

test("the hub relays, counts and warns on new pairs and chains", () => {
  const b = join("b"), c = join("c"), d = join("d");
  expect(b.sent.at(-1).type).toBe("presence");
  send(b, "b", "c", "handoff");
  expect(c.sent.some((m) => m.type === "deliver" && m.env.from === "b")).toBe(true);
  send(c, "c", "d", "handoff");
  expect(d.sent.some((m) => m.type === "deliver" && m.env.from === "c")).toBe(true);
  send(d, "d", "b", "reply");
  expect(d.closed).toBeNull();
  expect(b.sent.some((m) => m.type === "deliver" && m.env.from === "d")).toBe(true);
  const s = hub.status() as any;
  expect(s.activity["b>c"]).toEqual({ reads: 0, handoffs: 1 });
  expect(s.warnings.map((w: any) => [w.machine, w.rule])).toEqual([["c", "new-pair"], ["c", "chain"]]);
  expect(s.paused).toEqual([]);
  send(c, "c", "b", "reply");
  expect((hub.status() as any).warnings.length).toBe(2);
});

test("a burst pauses the sender until cleared, but its replies still go", () => {
  const b = join("b"), c = join("c");
  for (let i = 0; i < 61; i++) send(b, "b", "c", "read");
  expect((hub.status() as any).paused).toEqual(["b"]);
  send(b, "b", "c", "read");
  expect(b.sent.at(-1)).toMatchObject({ type: "undeliverable", reason: expect.stringContaining("paused") });
  const before = c.sent.length;
  send(b, "b", "c", "reply");
  expect(c.sent.length).toBe(before + 1);
  hub.clearWarnings("b");
  expect((hub.status() as any).paused).toEqual([]);
  send(b, "b", "c", "read");
  expect((hub.status() as any).paused).toEqual([]);
});

test("board traffic counts toward a burst but never toward a chain", () => {
  const b = join("b"), c = join("c"), d = join("d");
  const chains = () => (hub.status() as any).warnings.filter((w: any) => w.rule === "chain").length;
  const before = chains();
  send(c, "c", "d", "board");
  send(d, "d", "b", "board");
  expect(chains()).toBe(before);
  for (let i = 0; i < 61; i++) send(d, "d", "b", "board");
  expect((hub.status() as any).paused).toContain("d");
  expect(b.sent.length).toBeGreaterThan(0);
  hub.clearWarnings("d");
});

test("refused joins are counted", () => {
  for (let i = 0; i < 5; i++) {
    const ws = socket();
    hub.hubOpen(ws as any);
    hub.hubMessage(ws as any, JSON.stringify({ type: "join", machine: "e", sig: "bad" }));
    expect(ws.closed?.[0]).toBe(4003);
  }
  expect((hub.status() as any).warnings.some((w: any) => w.machine === "e" && w.rule === "failed-joins")).toBe(true);
});

test("after the hub moves, a member that still knocks gets the newer list and is sent on", async () => {
  const b = join("b");
  await Bun.sleep(2);
  k.setMembers(await k.signMembers(members, undefined, { machine: "b", url: "ws://b:7777/hub" }));
  hub.membersChanged();
  expect(hub.serving()).toBe(false);
  expect(b.closed?.[0]).toBe(4005);
  const stranger = socket();
  hub.hubOpen(stranger as any);
  hub.hubMessage(stranger as any, JSON.stringify({ type: "join", machine: "c", sig: "forged" }));
  expect(stranger.sent.some((m) => m.type === "moved")).toBe(false);
  const late = join("c");
  expect(late.sent.find((m) => m.type === "moved")).toMatchObject({ list: { hub: { machine: "b" } } });
  expect(late.closed).toEqual([4005, "the hub moved to b"]);
});
