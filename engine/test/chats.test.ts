import { expect, mock, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-chats-`);
process.env.HERDR_CHAT_MESSAGES = `${tmp}/handoffs.db`;
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_MACHINE = "a";

const asked: string[] = [];
const realHub = await import("../src/hub");
mock.module("../src/hub", () => ({
  ...realHub,
  status: () => ({ members: [{ machine: "a" }, { machine: "b" }, { machine: "c" }] }),
  request: async (to: string, kind: string, p: any) => {
    asked.push(`${to}:${kind}:${Boolean(p?.all)}`);
    if (to === "c") throw new Error("no answer from c");
    return { chats: [{ key: "remote", machine: "b", status: "working" }] };
  },
}));
const { panes, sessions } = await import("../src/panes");
const chats = await import("../src/chats");
// Other test files leave their own fake sessions in the shared map.
const mine = <T extends { key: string }>(l: T[]) => l.filter((c) => c.key.startsWith("ct-"));
const localChats = (all?: boolean) => mine(chats.localChats(all));

function fake(key: string, o: { activity?: string; clients?: number; handoff?: any; title?: string } = {}) {
  sessions.set(key, {
    key, activity: o.activity ?? "idle", handoff: o.handoff ?? null, launch: "/tmp", backend: "claude",
    state: { title: o.title ?? null, model: "opus" }, clients: new Set(Array.from({ length: o.clients ?? 0 }, (_, i) => i)),
  } as any);
}

fake("ct-open", { clients: 1, title: "Open chat" });
fake("ct-busy", { activity: "working" });
fake("ct-worker", { handoff: { id: "h1", title: "Do it", from: "b/chat:x", kind: "standalone" } });
fake("ct-dormant");
fake("ct-closed", { clients: 1 });
panes["ct-closed"] = { session: null, cwd: "/tmp", closed: "2026-12-01" };

test("open, busy and handoff chats are listed; dormant ones only with all; closed never", () => {
  expect(localChats().map((c) => c.key).sort()).toEqual(["ct-busy", "ct-open", "ct-worker"]);
  expect(localChats(true).map((c) => c.key).sort()).toEqual(["ct-busy", "ct-dormant", "ct-open", "ct-worker"]);
  const w = localChats().find((c) => c.key === "ct-worker")!;
  expect(w).toMatchObject({ machine: "a", title: "Do it", status: "idle", panes: 0, handoff: { id: "h1", kind: "standalone", from: "b/chat:x" } });
});

test("every other machine is asked, and one that doesn't answer is named", async () => {
  const r = await chats.allChats(true);
  expect(asked.sort()).toEqual(["b:chats:true", "c:chats:true"]);
  expect(r.chats.map((c) => `${c.machine}/${c.key}`)).toContain("b/remote");
  expect(mine(r.chats.filter((c) => c.machine === "a"))).toHaveLength(4);
  expect(r.unreachable).toEqual([{ machine: "c", error: "no answer from c" }]);
});
