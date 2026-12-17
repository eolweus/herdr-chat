import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-history-reply-`);
process.env.HERDR_CHAT_PANES = `${tmp}/panes.json`;
process.env.HERDR_CHAT_MESSAGES ??= `${tmp}/handoffs.db`;
const { HistoryIndex } = await import("../src/history-index");
const { useHistoryIndex } = await import("../src/agents");
const { historyReply } = await import("../src/socket");

const now = Date.now();
const listed = [
  { id: "s1", title: "Netlify DNS cleanup", when: now, branch: "main", cwd: "/work/infra" },
  { id: "s2", title: "Other", when: now - 1000, branch: null, cwd: "/work/titan" },
];
for (const c of listed) writeFileSync(`${tmp}/${c.id}`, "");
const ix = new HistoryIndex(":memory:", [{
  backend: "claude", name: "Claude", list: async () => listed,
  files: () => new Map(listed.map((c) => [c.id, `${tmp}/${c.id}`])),
  whole: (p) => (p.endsWith("s1") ? [{ role: "user", text: "rotate the netlify token" }] : []),
}]);
useHistoryIndex(ix);

test("a history reply says it is ranked and carries scores, total and the snippet's marks", async () => {
  expect(historyReply({ type: "history", id: "q0", q: "netlify" })).toMatchObject({ type: "history", id: "q0", ranked: true, indexing: true });
  await ix.refresh(true);
  const r = historyReply({ type: "history", id: "q1", q: "netlify token ", limit: 5, filters: { backend: ["claude"], repo: 7 } }) as any;
  expect(r).toMatchObject({ type: "history", id: "q1", ranked: true, total: 1 });
  expect(r.indexing).toBeUndefined();
  expect(r.chats).toEqual([{
    id: "s1", title: "Netlify DNS cleanup", when: now, cwd: "/work/infra", branch: "main", backend: "claude",
    score: expect.any(Number), snippet: "rotate the netlify token", marks: [[11, 18], [19, 24]], field: "first",
  }]);
  expect((historyReply({ type: "history", id: "q2", q: "" }) as any).chats.map((c: any) => c.id)).toEqual(["s1", "s2"]);
  expect((historyReply({ type: "history", id: "q3", q: "", filters: { backend: ["codex"] } }) as any).chats).toEqual([]);
});
