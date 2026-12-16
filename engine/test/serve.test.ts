import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dir } from "./keys-env";
const k = await import("../src/keys");
const s = await import("../src/serve");

const root = mkdtempSync(`${tmpdir()}/hc-serve-`);
const audit = `${dir}/audit.jsonl`;
const was = { machine: process.env.HERDR_MACHINE, audit: process.env.HERDR_CHAT_AUDIT };
const local = { chat: async () => ({ text: "chat text" }), chatCwd: async () => `${root}/proj` };

async function list(reads?: Record<string, { kinds: ("chat" | "term" | "doc")[]; folders: string[] }>) {
  const pub = k.publicKeys();
  await Bun.sleep(2);
  k.setMembers(await k.signMembers([{ machine: "mac", ...pub }, { machine: "munin", ...pub, ...(reads ? { reads } : {}) }]));
}

beforeAll(() => {
  process.env.HERDR_MACHINE = "munin";
  process.env.HERDR_CHAT_AUDIT = audit;
  mkdirSync(`${root}/proj/.ssh`, { recursive: true });
  mkdirSync(`${root}/other`, { recursive: true });
  writeFileSync(`${root}/proj/notes.md`, "one\ntwo\nthree\n");
  writeFileSync(`${root}/proj/.env`, "SECRET=1\n");
  writeFileSync(`${root}/proj/.ssh/id_ed25519`, "key\n");
  writeFileSync(`${root}/other/plan.md`, "hidden\n");
  symlinkSync(`${root}/other/plan.md`, `${root}/proj/link.md`);
  symlinkSync(`${root}/proj/.env`, `${root}/proj/innocent.txt`);
});

afterAll(() => {
  if (was.machine === undefined) delete process.env.HERDR_MACHINE; else process.env.HERDR_MACHINE = was.machine;
  if (was.audit === undefined) delete process.env.HERDR_CHAT_AUDIT; else process.env.HERDR_CHAT_AUDIT = was.audit;
});

test("readers are limited to the kinds and folders their policy names", async () => {
  await list({ mac: { kinds: ["doc"], folders: [`${root}/proj`] } });
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/notes.md` }, local)).text).toContain("     2  two");
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/other/plan.md` }, local)).error).toMatch(/outside/);
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/link.md` }, local)).error).toMatch(/outside/);
  expect((await s.serveRead("mac", { kind: "chat", target: "k1" }, local)).error).toMatch(/may not read chats/);
  expect((await s.serveRead("evil", { kind: "doc", target: `${root}/proj/notes.md` }, local)).error).toMatch(/may not read/);
});

test("a machine with reads set refuses readers it doesn't name", async () => {
  await list({});
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/notes.md` }, local)).error).toMatch(/mac may not read munin/);
});

test("without reads set, every member may read all of ~", async () => {
  await list();
  expect(s.policyFor("mac")).toEqual({ kinds: ["chat", "term", "doc"], folders: ["~"] });
  expect(s.policyFor("evil")).toBeNull();
});

test("secrets are never served, even through a symlink or with everything allowed", async () => {
  await list({ mac: { kinds: ["chat", "term", "doc"], folders: [root] } });
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/notes.md` }, local)).text).toBeDefined();
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/.env` }, local)).error).toMatch(/never served/);
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/innocent.txt` }, local)).error).toMatch(/never served/);
  expect((await s.serveRead("mac", { kind: "doc", target: `${root}/proj/.ssh/id_ed25519` }, local)).error).toMatch(/never served/);
});

test("every read is logged with whether it was allowed", async () => {
  const lines = readFileSync(audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  expect(lines.some((l) => l.allowed === true && l.kind === "doc")).toBe(true);
  expect(lines.some((l) => l.allowed === false && /never served/.test(l.reason))).toBe(true);
});

test("a reader is cut off after too many reads a minute", async () => {
  await list({ mac: { kinds: ["doc"], folders: [root] } });
  let last: { error?: string } = {};
  for (let i = 0; i < 70; i++) last = await s.serveRead("mac", { kind: "doc", target: `${root}/proj/notes.md` }, local);
  expect(last.error).toMatch(/too many/);
});

test("the Mac refuses readers its list doesn't name, even without reads set", async () => {
  await list();
  s.setClosedByDefault(true);
  expect(s.policyFor("mac")).toBeNull();
  s.setClosedByDefault(false);
  expect(s.neverServed("/Users/x/.zsh_history")).toBe(true);
  expect(s.neverServed("/Users/x/Library/Application Support/Google/Chrome/Default/Cookies")).toBe(true);
  expect(s.neverServed("/home/x/.local/state/herdr-chat/handoffs.db")).toBe(true);
  expect(s.neverServed("/home/x/projects/app/src/main.ts")).toBe(false);
});
