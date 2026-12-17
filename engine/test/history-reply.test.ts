import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-history-reply-`);
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_CHAT_MESSAGES ??= `${tmp}/handoffs.db`;
const { HistoryIndex } = await import("../src/history-index");
const { useHistoryIndex } = await import("../src/agents");
const { historyReply } = await import("../src/socket");
const { panes, handoffLookup } = await import("../src/panes");
const messages = await import("../src/messages");

const now = Date.now();
const listed = [
  { id: "s1", title: "Netlify DNS cleanup", when: now, branch: "main", cwd: "/work/infra" },
  { id: "s2", title: "Other", when: now - 1000, branch: null, cwd: "/work/titan" },
  { id: "s3", title: "Handoff 20261216T153459-121b", when: now - 2000, branch: null, cwd: "/work/aws" },
  { id: "s4", title: "Munin board handoff", when: now - 3000, branch: null, cwd: "/work/board" },
];
const said: Record<string, [string, string][]> = {
  s1: [["user", "rotate the netlify token"]],
  s3: [["user", "Handoff 20261216T153459-121b from munin/chat:abc (signed). Run `handoff show 20261216T153459-121b` and carry out the task it describes."]],
  s4: [["user", "Handoff 20261216T100000-abcd from munin/chat:board:20261215T105617-6a65 (signed). Run `board show 20261216T100000-abcd` and carry out the task it describes."]],
};
for (const c of listed) writeFileSync(`${tmp}/${c.id}`, "");
const ix = new HistoryIndex(":memory:", [{
  backend: "claude", name: "Claude", list: async () => listed,
  files: () => new Map(listed.map((c) => [c.id, `${tmp}/${c.id}`])),
  whole: (p) => (said[p.slice(tmp.length + 1)] ?? []).map(([role, text]) => ({ role: role as "user", text })),
}], handoffLookup);
useHistoryIndex(ix);
panes["handoff:20261216T153459-121b"] = {
  session: "s3", cwd: "/work/aws", closed: new Date().toISOString(),
  handoff: { id: "20261216T153459-121b", title: "ATL-9991 orphaned webhook credential", from: "munin/chat:abc", message: "Find the webhook credential nobody owns and revoke it." },
};
panes["k2"] = { session: "s2", cwd: "/work/titan" };
afterAll(() => { delete panes["handoff:20261216T153459-121b"]; delete panes["k2"]; });
messages.put({ v: 1, id: "20261216T100000-abcd", from: "munin/chat:board:20261215T105617-6a65", to: "mac/chat", created: "2026-12-16T10:00:00Z", hops: 0, sig: "",
  title: "Triage all open GuardDuty findings", body: "Go through every open GuardDuty finding in prod and say which matter.", job: "20261215T105617-6a65", name: "guard" }, { status: "open" });
messages.store().run("CREATE TABLE IF NOT EXISTS jobs (id TEXT PRIMARY KEY, coord TEXT NOT NULL, title TEXT, created TEXT NOT NULL, finished TEXT, closed TEXT, chain INTEGER NOT NULL DEFAULT 0, capped INTEGER NOT NULL DEFAULT 0, nudge TEXT)");
messages.store().run("INSERT INTO jobs (id, coord, title, created) VALUES ('20261215T105617-6a65', 'x', 'Security follow-ups after GeoServer breach', '2026-12-15')");

test("a history reply says it is ranked and carries scores, total and the snippet's marks", async () => {
  expect(historyReply({ type: "history", id: "q0", q: "netlify" })).toMatchObject({ type: "history", id: "q0", ranked: true, indexing: true });
  await ix.refresh(true);
  const r = historyReply({ type: "history", id: "q1", q: "netlify token ", limit: 5, filters: { backend: ["claude"], repo: 7 } }) as any;
  expect(r).toMatchObject({ type: "history", id: "q1", ranked: true, total: 1 });
  expect(r.indexing).toBeUndefined();
  expect(r.chats).toEqual([{
    id: "s1", title: "Netlify DNS cleanup", when: now, cwd: "/work/infra", repo: "infra", branch: "main", backend: "claude",
    score: expect.any(Number), snippet: "rotate the netlify token", marks: [[11, 18], [19, 24]], field: "first",
  }]);
  expect((historyReply({ type: "history", id: "q2", q: "" }) as any).chats.map((c: any) => c.id)).toEqual(["s1", "s2", "s3", "s4"]);
  expect((historyReply({ type: "history", id: "q3", q: "", filters: { backend: ["codex"] } }) as any).chats).toEqual([]);
});

test("a handoff's chat is titled and found by its handoff, and opens under its pane's key", async () => {
  await ix.refresh(true);
  const [c] = (historyReply({ type: "history", id: "h1", q: "orphaned webhook" }) as any).chats;
  expect(c).toMatchObject({
    id: "s3", title: "ATL-9991 orphaned webhook credential", alt: "Handoff 20261216T153459-121b",
    handoff: { id: "20261216T153459-121b", from: "munin/chat:abc" }, key: "handoff:20261216T153459-121b", handoffKey: "handoff:20261216T153459-121b",
  });
  expect((historyReply({ type: "history", id: "h2", q: "revoke nobody" }) as any).chats.map((c: any) => [c.id, c.field])).toEqual([["s3", "first"]]);
  expect((historyReply({ type: "history", id: "h3", q: "20261216T153459-121b" }) as any).chats.map((c: any) => c.id)).toEqual(["s3"]);
  expect((historyReply({ type: "history", id: "h4", q: "other" }) as any).chats[0]).toMatchObject({ id: "s2", key: "k2" });
  expect((historyReply({ type: "history", id: "h5", q: "other" }) as any).chats[0].handoffKey).toBeUndefined();
});

test("without a pane, the kickoff prompt finds the handoff this machine received, with its worker name and board", async () => {
  await ix.refresh(true);
  const [c] = (historyReply({ type: "history", id: "b1", q: "guardduty" }) as any).chats;
  expect(c).toMatchObject({ id: "s4", title: "Triage all open GuardDuty findings", alt: "Munin board handoff", handoff: { id: "20261216T100000-abcd", from: "munin/chat:board:20261215T105617-6a65", name: "guard" } });
  expect(c.key).toBeUndefined();
  expect((historyReply({ type: "history", id: "b2", q: "geoserver breach @guard" }) as any).chats.map((c: any) => c.id)).toEqual(["s4"]);
});
