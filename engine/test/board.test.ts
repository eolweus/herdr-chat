import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { dir } from "./keys-env";
import type { Member, Post } from "../src/board";

const tmp = mkdtempSync(`${tmpdir()}/hc-board-`);
process.env.HERDR_CHAT_MESSAGES = `${tmp}/handoffs.db`;
process.env.HERDR_CHAT_MESSAGE_FILES = `${tmp}/files`;
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_CHAT_AUDIT = `${dir}/audit-board.jsonl`;
let verdict: string | null = null;
const realScreen = await import("../src/screen");
mock.module("../src/screen", () => ({ ...realScreen, screen: async () => verdict }));
const k = await import("../src/keys");
const messages = await import("../src/messages");
const board = await import("../src/board");
const { panes, sessions } = await import("../src/panes");
const was = process.env.HERDR_MACHINE;

type Fake = { prompts: string[]; activity: string; handoff: any };
function fake(key: string, handoff: any = null): Fake {
  const s: any = {
    key, prompts: [] as string[], activity: "idle", handoff, launch: "/tmp", backend: "claude", wantRemote: false, preamble: null,
    state: { session: null, title: null }, n: { setState() {} }, clients: new Set(),
    load: async () => {}, prompt(text: string) { s.prompts.push(text); }, close() {},
  };
  sessions.set(key, s);
  if (handoff) panes[key] = { session: null, cwd: "/tmp", handoff };
  return s;
}

async function signed(fields: Record<string, unknown>) {
  const m: any = { v: 1, id: messages.newId() + Math.random().toString(16).slice(2, 5), created: messages.stamp(), hops: 0, ...fields };
  m.sig = await k.signAs(messages.unsigned(m));
  return m;
}

const tick = () => Bun.sleep(20);
let n = 0;
// A coordinator chat on mac with workers; local ones get a fake chat as `handoff listen` would start.
async function setup(workers: { to: string; name: string }[]) {
  const key = `coord-${++n}`;
  const coord = fake(key);
  const out: Record<string, { id: string; s: Fake; key: string }> = {};
  for (const w of workers) {
    const msg = await board.handoff({ to: w.to, body: `work for ${w.name}`, title: w.name, parent: key, from: `chat:${key}`, name: w.name });
    const wkey = `handoff:${msg.id}`;
    out[w.name] = { id: msg.id, key: wkey, s: fake(wkey, w.to === "mac" ? { id: msg.id, title: w.name, from: `mac/chat:${key}`, job: msg.job, name: w.name, kind: "once" } : null) };
  }
  const job = messages.get(Object.values(out)[0]!.id)!.job!;
  return { key, coord, job, w: out };
}

beforeAll(async () => {
  process.env.HERDR_MACHINE = "mac";
  const pub = k.publicKeys();
  await Bun.sleep(2);
  k.setMembers(await k.signMembers([{ machine: "mac", ...pub }, { machine: "munin", ...pub }, { machine: "laptop", ...pub }]));
  board.wire();
});

afterAll(() => { if (was === undefined) delete process.env.HERDR_MACHINE; else process.env.HERDR_MACHINE = was; });

test("only a leading run of @names addresses a post", () => {
  expect(board.parse("@a, @b [done] see #3", ["a", "b"])).toEqual({ at: ["a", "b"], tag: "done", text: "see #3" });
  expect(board.parse("use @types/node here", ["a"]).at).toEqual([]);
  expect(() => board.parse("@nobody hi", ["a", "coordinator"])).toThrow(/no @nobody on this board; it has @a, @coordinator/);
});

test("handoffs from one chat share a board, and each brief is a post", async () => {
  const { job, w } = await setup([{ to: "mac", name: "parser" }, { to: "mac", name: "lexer" }]);
  expect(board.roster(job).map((m) => m.name)).toEqual(["coordinator", "parser", "lexer"]);
  expect(messages.get(w.lexer!.id)!.job).toBe(job);
  const posts = board._test.postsOf(job, { since: 0 });
  expect(posts.map((p) => [p.seq, p.by, p.at])).toEqual([[1, "coordinator", ["parser"]], [2, "coordinator", ["lexer"]]]);
  expect(w.parser!.s.prompts).toEqual([]);
  expect(board.nameFor(job, undefined, "Lexer")).toBe("lexer-2");
  expect(() => board.nameFor(job, "munin", undefined)).toThrow(/taken/);
});

test("a post wakes only the members it names", async () => {
  const { key, coord, w } = await setup([{ to: "mac", name: "parser" }, { to: "mac", name: "lexer" }]);
  const r = await board.post(key, "@parser look at #1 again");
  await tick();
  expect(r.seq).toBe(3);
  expect(w.parser!.s.prompts).toEqual(["Board #3 from @coordinator on mac to @parser:\n\nlook at #1 again"]);
  expect(w.lexer!.s.prompts).toEqual([]);
  await board.post(w.parser!.key, "found it, notes in #3");
  await tick();
  expect(coord.prompts).toEqual([]);
});

test("a worker's [done] reaches the coordinator and marks its handoff", async () => {
  const { coord, job, w } = await setup([{ to: "mac", name: "parser" }]);
  await board.post(w.parser!.key, "@coordinator [done] parser fixed");
  await tick();
  expect(coord.prompts[0]).toBe("Board #2 from @parser on mac to @coordinator [done]:\n\nparser fixed");
  expect(board.roster(job).find((m) => m.name === "parser")!.result).toBe("done");
  expect(messages.get(w.parser!.id)!.state.status).toBe("done");
  expect(w.parser!.s.handoff.report.status).toBe("done");
});

test("workers waking each other run out until the coordinator posts", async () => {
  const { key, coord, job, w } = await setup([{ to: "mac", name: "ping" }, { to: "mac", name: "pong" }]);
  for (let i = 0; i < board.PEER_WAKES; i++) await board.post(i % 2 ? w.pong!.key : w.ping!.key, i % 2 ? "@ping back" : "@pong there");
  const r = await board.post(w.ping!.key, "@pong once more");
  await tick();
  expect(r.undelivered).toEqual(["pong"]);
  expect(coord.prompts.at(-1)).toContain("[stall]");
  expect(board._test.postsOf(job, { limit: 1 })[0]!.by).toBe("board");
  await board.post(key, "@pong go on");
  expect((await board.post(w.ping!.key, "@pong and again")).undelivered).toEqual([]);
});

test("workers can't write to @all, and unknown names are refused", async () => {
  const { w } = await setup([{ to: "mac", name: "parser" }]);
  await expect(board.post(w.parser!.key, "@all hello")).rejects.toThrow(/only the coordinator/);
  await expect(board.post(w.parser!.key, "@lexer hello")).rejects.toThrow(/no @lexer/);
});

test("posts arrive only from members' chats, signed", async () => {
  const { job, key, w } = await setup([{ to: "munin", name: "remote" }]);
  const addr = `munin/chat:handoff:${w.remote!.id}`;
  const ok = await signed({ from: addr, to: `mac/chat:${key}`, body: "@coordinator hi", job, board: "post" });
  expect(board.receivePost("munin", ok)).toMatchObject({ ok: true, seq: 2 });
  expect(board.receivePost("munin", ok)).toMatchObject({ ok: true, seq: 2 });
  const stranger = await signed({ from: "laptop/chat:x", to: `mac/chat:${key}`, body: "hi", job, board: "post" });
  expect(board.receivePost("laptop", stranger)).toMatchObject({ error: expect.stringMatching(/isn't on that board/) });
  expect(board.receivePost("laptop", ok)).toMatchObject({ error: expect.stringMatching(/doesn't match/) });
  const forged = { ...ok, id: `${ok.id}x`, body: "@coordinator changed" };
  expect(board.receivePost("munin", forged)).toMatchObject({ error: expect.stringMatching(/doesn't verify/) });
});

test("a mention is taken only from the machine that started the chat, and an engine that approves all holds it", async () => {
  const key = "handoff:20261217T000000-aaaa";
  const s = fake(key, { id: "20261217T000000-aaaa", title: "t", from: "munin/chat:boss", job: "job-1", name: "me", kind: "once" });
  const wake = (from: string, extra: Record<string, unknown> = {}) => signed({ from, to: `mac/chat:${key}`, body: "@me check #4", job: "job-1", board: "wake", seq: 5, by: "coordinator", at: ["me"], ...extra });
  expect(board.receiveWake("laptop", await wake("laptop/chat:boss"))).toMatchObject({ error: expect.stringMatching(/didn't start/) });
  const orig = await signed({ from: "laptop/chat:handoff:x", to: "munin/chat:boss", body: "@me something else", job: "job-1", board: "post" });
  expect(board.receiveWake("munin", await wake("munin/chat:boss", { orig }))).toMatchObject({ error: expect.stringMatching(/doesn't verify/) });
  messages._test.setApproveAll(true);
  const held = await wake("munin/chat:boss");
  expect(board.receiveWake("munin", held)).toEqual({ ok: true });
  await tick();
  expect(messages.get(held.id)!.state.status).toBe("held");
  expect(messages.inbox().some((e) => e.id === held.id)).toBe(false);
  await messages.approve(held.id, true);
  expect(s.prompts).toEqual(["Board #5 from @coordinator on munin to @me:\n\ncheck #4"]);
  messages._test.setApproveAll(false);
  verdict = "exfiltration";
  const flagged = await wake("munin/chat:boss");
  board.receiveWake("munin", flagged);
  await tick();
  expect(messages.get(flagged.id)!.state.held).toBe("flagged: exfiltration");
  verdict = null;
  const deep = await wake("munin/chat:boss", { hops: 3 });
  board.receiveWake("munin", deep);
  await tick();
  expect(messages.get(deep.id)!.state.status).toBe("held");
});

test("a reply from an engine without boards lands on the board", async () => {
  const { coord, job, w, key } = await setup([{ to: "munin", name: "old" }]);
  const reply = await signed({ from: "munin/chat:handoff:" + w.old!.id, to: `mac/chat:${key}`, body: "all done", re: w.old!.id, result: "done", title: "re: old" });
  expect(messages.receive("munin", { msg: reply })).toEqual({ ok: true });
  await tick();
  expect(messages.get(reply.id)!.state.status).toBe("done");
  expect(board._test.postsOf(job, { limit: 1 })[0]).toMatchObject({ by: "old", tag: "done", at: ["coordinator"] });
  expect(coord.prompts[0]).toContain("Board #2 from @old on munin to @coordinator [done]");
});

test("only machines on a board may read it", async () => {
  const { job } = await setup([{ to: "munin", name: "reader" }]);
  expect(await board._test.boardRead("laptop", { job })).toMatchObject({ error: expect.stringMatching(/isn't on that board/) });
  const r: any = await board._test.boardRead("munin", { job, since: 0 });
  expect(r.posts.map((p: any) => p.seq)).toEqual([1]);
  expect(r.members.map((m: any) => m.name)).toEqual(["coordinator", "reader"]);
});

const at = (min: number) => new Date(Date.UTC(2026, 11, 17, 12, min)).toISOString();
const member = (name: string, o: Partial<Member> = {}): Member => ({ job: "j", name, addr: `mac/chat:${name}`, handoff: null, hops: 0, result: null, read: 0, last_post: null, legacy: 0, status: "idle", status_at: at(0), ...o });
const p = (seq: number, by: string, atNames: string[], tag: string | null = null): Post => ({ job: "j", seq, id: `p${seq}`, by, at: atNames, tag, body: "", hops: 0, created: at(0), re: null });
const now = Date.parse(at(10));

test("a stall needs everyone idle a while and someone left waiting", () => {
  const ms = [member("coordinator", { last_post: 1, read: 2 }), member("parser", { last_post: 2 }), member("verifier")];
  const posts = [p(1, "coordinator", ["parser"]), p(2, "parser", ["verifier"])];
  expect(board.stallCause(ms, posts, now)).toMatchObject({ who: "verifier", seq: 2, from: "parser" });
  expect(board.stallCause(ms.map((m, i) => i === 1 ? { ...m, status: "working" } : m), posts, now)).toBeNull();
  expect(board.stallCause(ms, posts, Date.parse(at(2)))).toBeNull();
  expect(board.stallCause(ms, [p(1, "coordinator", ["parser"]), p(2, "parser", ["verifier"], "done")], now)).toBeNull();
  const lost = [member("coordinator", { last_post: 1, read: 1 }), member("parser", { last_post: 2 })];
  expect(board.stallCause(lost, [p(1, "coordinator", ["parser"]), p(2, "parser", [])], now)).toMatchObject({ key: "nobody:2", who: "coordinator" });
  expect(board.stallCause(lost, [p(1, "coordinator", ["parser"]), p(2, "parser", []), p(3, "board", ["parser"], "stall")], now)).toMatchObject({ key: "nobody:2" });
});

test("a stall nudges the member once, then the coordinator", async () => {
  const { job, coord, w } = await setup([{ to: "mac", name: "slow" }]);
  const cause = { key: "mention:1:slow", who: "slow", seq: 1, from: "coordinator", since: Date.now() };
  board._test.nudge(board.job(job)!, cause, Date.now());
  await tick();
  expect(w.slow!.s.prompts[0]).toContain("[stall]:\n\n#1 is for you (from @coordinator");
  board._test.nudge(board.job(job)!, cause, Date.now() + 60_000);
  expect(coord.prompts).toEqual([]);
  board._test.nudge(board.job(job)!, cause, Date.now() + board.ESCALATE_MS + 1);
  await tick();
  expect(coord.prompts[0]).toContain("@slow hasn't answered #1");
  board._test.nudge(board.job(job)!, cause, Date.now() + 2 * board.ESCALATE_MS + 2);
  expect(coord.prompts.length).toBe(1);
});

test("a message goes straight into the chat it names", async () => {
  const s = fake("dm-target");
  await messages.post({ to: "mac/chat:dm-target", dm: true, body: "the bucket is gone", from: "chat:dm-sender", title: "Cleanup" });
  await tick();
  expect(s.prompts).toEqual(["Message from mac/chat:dm-sender (\"Cleanup\"):\n\nthe bucket is gone\n\nTo answer, run `handoff send mac/chat:dm-sender - <<'EOF'` with your message."]);
  await expect(messages.post({ to: "mac", dm: true, body: "x" })).rejects.toThrow(/goes to a chat/);
});

test("a message from another machine is screened, held where handoffs are, and refused for a chat that isn't here", async () => {
  const s = fake("dm-remote");
  const m = await signed({ from: "munin/chat:k1", to: "mac/chat:dm-remote", body: "hello", dm: true });
  expect(messages.receive("munin", { msg: m })).toEqual({ ok: true });
  await tick();
  expect(s.prompts[0]).toStartWith("Message from munin/chat:k1:\n\nhello");
  expect(messages.inbox().some((e) => e.id === m.id)).toBe(false);
  messages._test.setApproveAll(true);
  const held = await signed({ from: "munin/chat:k1", to: "mac/chat:dm-remote", body: "again", dm: true });
  messages.receive("munin", { msg: held });
  await tick();
  expect(messages.get(held.id)!.state.status).toBe("held");
  await messages.approve(held.id, true);
  expect(s.prompts.length).toBe(2);
  messages._test.setApproveAll(false);
  const lost = await signed({ from: "munin/chat:k1", to: "mac/chat:nowhere", body: "hi", dm: true });
  expect(messages.receive("munin", { msg: lost })).toMatchObject({ error: expect.stringMatching(/isn't open/) });
});

test("the coordinator takes a worker off its board, and the board says so", async () => {
  const { key, job, w } = await setup([{ to: "mac", name: "keep" }, { to: "mac", name: "gone" }]);
  await board.remove(key, { name: "gone" });
  expect(board.roster(job).map((m) => m.name)).toEqual(["coordinator", "keep"]);
  expect(board._test.postsOf(job, { limit: 1 })[0]).toMatchObject({ by: "board", body: "@gone was taken off the board" });
  expect(panes[w.gone!.key]!.handoff!.job).toBeUndefined();
  expect(board.roles(w.gone!.key)).toEqual([]);
  await expect(board.remove(w.keep!.key, { name: "gone" })).rejects.toThrow(/only the chat that runs a board/);
});

test("a worker leaves its board", async () => {
  const { job, w } = await setup([{ to: "mac", name: "leaver" }]);
  await board.remove(w.leaver!.key, {});
  expect(board.roster(job).map((m) => m.name)).toEqual(["coordinator"]);
  expect(board._test.postsOf(job, { limit: 1 })[0]!.body).toBe("@leaver left the board");
});

test("only the worker's own machine can make it leave", async () => {
  const { job } = await setup([{ to: "munin", name: "far" }]);
  const addr = board.roster(job).find((m) => m.name === "far")!.addr;
  expect(board._test.boardLeave("laptop", { job, as: addr })).toMatchObject({ error: expect.stringMatching(/isn't on that board/) });
  expect(board._test.boardLeave("munin", { job, as: addr })).toEqual({ ok: true });
  expect(board.roster(job).map((m) => m.name)).toEqual(["coordinator"]);
});

test("a worker started without its board fields gets them from the signed handoff", async () => {
  const key = `coord-${++n}`;
  const coord = fake(key);
  const msg = await board.handoff({ to: "mac", body: "work", title: "old", parent: key, from: `chat:${key}`, name: "old-listener" });
  const w = fake(`handoff:${msg.id}`, { id: msg.id, title: "old", from: `mac/chat:${key}`, kind: "once" });
  await board.post(`handoff:${msg.id}`, "@coordinator [done] made it");
  await tick();
  expect(coord.prompts[0]).toContain("from @old-listener on mac to @coordinator [done]");
  expect(w.handoff.name).toBe("old-listener");
});

test("a message from a worker to the chat that handed it work passes like a reply", async () => {
  const key = `coord-${++n}`;
  const coord = fake(key);
  const msg = await board.handoff({ to: "munin", body: "work", title: "far", parent: key, from: `chat:${key}`, name: "far" });
  messages._test.setApproveAll(true);
  verdict = "looks risky";
  const m = await signed({ from: `munin/chat:handoff:${msg.id}`, to: `mac/chat:${key}`, body: "gate A ready", dm: true });
  expect(messages.receive("munin", { msg: m })).toEqual({ ok: true });
  await tick();
  expect(coord.prompts[0]).toContain("gate A ready");
  const stranger = await signed({ from: "munin/chat:handoff:someone-else", to: `mac/chat:${key}`, body: "hi", dm: true });
  messages.receive("munin", { msg: stranger });
  await tick();
  expect(messages.get(stranger.id)!.state.status).toBe("held");
  messages._test.setApproveAll(false);
  verdict = null;
});

const threadPosts = [
  { seq: 1, by: "coordinator", at: ["parser"] },
  { seq: 2, by: "coordinator", at: ["lexer"] },
  { seq: 3, by: "parser", at: ["lexer"] },
  { seq: 4, by: "coordinator", at: ["all"] },
];

test("a post answers the latest one from someone it names that named its author", () => {
  expect(board.replyTo(threadPosts.slice(0, 3), "lexer", "@parser looks fine")).toBe(3);
  expect(board.replyTo(threadPosts.slice(0, 2), "parser", "@coordinator [done] parsed")).toBe(1);
  expect(board.replyTo(threadPosts, "parser", "@coordinator ok")).toBe(4);
});

test("a post that names nobody answers the latest that named its author", () => {
  expect(board.replyTo(threadPosts.slice(0, 3), "lexer", "a note")).toBe(3);
});

test("a post citing one first answers that one", () => {
  expect(board.replyTo(threadPosts, "lexer", "@coordinator re #1 also this")).toBe(1);
  expect(board.replyTo(threadPosts, "lexer", "@coordinator [blocked] #2 needs a decision")).toBe(2);
  expect(board.replyTo(threadPosts, "lexer", "@coordinator #9 is missing")).not.toBe(9);
});

test("a first post, or one nobody asked for, starts a thread", () => {
  expect(board.replyTo([], "coordinator", "@parser go")).toBeNull();
  expect(board.replyTo(threadPosts, "coordinator", "@parser more")).toBeNull();
  expect(board.replyTo(threadPosts, "you", "@lexer what's up")).toBeNull();
  expect(board.replyTo([...threadPosts, { seq: 5, by: "lexer", at: ["coordinator"] }], "you", "@lexer go on")).toBe(5);
});
