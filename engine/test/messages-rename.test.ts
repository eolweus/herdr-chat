import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import "./keys-env";

const tmp = mkdtempSync(`${tmpdir()}/hc-rename-`);

const old = new Database(`${tmp}/handoffs.db`);
old.run("CREATE TABLE msgs (id TEXT PRIMARY KEY, msg TEXT NOT NULL, state TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0, created TEXT NOT NULL, from_m TEXT, to_m TEXT, re TEXT)");
const add = (id: string, m: object, re: string | null = null) => old.run("INSERT INTO msgs VALUES (?, ?, ?, 1, ?, 'munin', 'munin', ?)", [id, JSON.stringify({ v: 1, id, created: id, hops: 0, sig: "x", ...m }), JSON.stringify({ status: "open" }), id, re]);
add("20261215T120000-aaaa", { from: "munin/chat:board:20261215T105617-6a65", to: "munin", body: "mentions /chat:board: in text" });
add("20261215T120001-bbbb", { from: "munin", to: "munin/chat:board:20261215T105617-6a65", re: "20261215T120000-aaaa", body: "done" }, "20261215T120000-aaaa");
add("20261215T120002-cccc", { from: "munin/chat:mwxo8i2t-vizdr9pg", to: "munin", body: "untouched" });
const messages = await import("../src/messages");
messages._test.renameBoardChats(old);
const get = (id: string) => JSON.parse((old.query("SELECT msg FROM msgs WHERE id = ?").get(id) as { msg: string }).msg);

test("messages from or to a board: chat name its handoff: key", () => {
  const a = get("20261215T120000-aaaa");
  expect(a.from).toBe("munin/chat:handoff:20261215T105617-6a65");
  expect(a.body).toBe("mentions /chat:board: in text");
  expect(get("20261215T120001-bbbb").to).toBe("munin/chat:handoff:20261215T105617-6a65");
  expect(get("20261215T120002-cccc").from).toBe("munin/chat:mwxo8i2t-vizdr9pg");
});
