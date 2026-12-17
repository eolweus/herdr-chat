import { afterEach, expect, test } from "bun:test";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HistoryIndex, claudeSaid, type Listed, type Source } from "../src/history-index";

const FIX = `${import.meta.dir}/fixtures/history`;
const DAY = 86_400_000;
const open: HistoryIndex[] = [];
afterEach(() => { while (open.length) open.pop()!.close(); });

// A Claude-like source over a temp folder of transcripts, listed from `chats`.
function claudeDir(chats: Listed[]) {
  const dir = mkdtempSync(`${tmpdir()}/hc-history-`);
  mkdirSync(`${dir}/proj`);
  const src: Source = {
    backend: "claude", name: "Claude",
    list: async () => chats,
    files: () => new Map(chats.map((c) => [c.id, `${dir}/proj/${c.id}.jsonl`] as const).filter(([, p]) => { try { readFileSync(p); return true; } catch { return false; } })),
    said: claudeSaid,
  };
  return { dir, src, file: (id: string) => `${dir}/proj/${id}.jsonl` };
}

const chat = (id: string, title: string, o: Partial<Listed> = {}): Listed => ({ id, title, when: Date.now(), branch: "main", cwd: "/work/titan", ...o });
const say = (role: "user" | "assistant", text: string) => JSON.stringify(role === "user"
  ? { type: "user", isSidechain: false, message: { role, content: text } }
  : { type: "assistant", isSidechain: false, message: { role, content: [{ type: "text", text }] } }) + "\n";

function index(sources: Source[]) {
  const ix = new HistoryIndex(":memory:", sources);
  open.push(ix);
  return ix;
}
const text = (ix: HistoryIndex, id: string) => ix.db.query("SELECT f.* FROM fts f JOIN chats c ON c.rowid = f.rowid WHERE c.id = ?").get(id) as Record<string, string>;
const row = (ix: HistoryIndex, id: string) => ix.rows().find((r) => r.id === id)!;

test("keeps what the person and Claude wrote, not tool output, thinking, sidechains, meta, summaries or harness notes", async () => {
  const { src, file } = claudeDir([chat("a", "Dependabot")]);
  copyFileSync(`${FIX}/claude.jsonl`, file("a"));
  const ix = index([src]);
  await ix.refresh();
  const t = text(ix, "a");
  expect(t.user).toBe("Set up the weekly dependabot config for titan\nAlso cover the npm ecosystem");
  expect(t.assistant).toBe("I'll group the updates into one PR.\nDone, npm is grouped too.");
  expect(t.first).toBe("Set up the weekly dependabot config for titan");
  expect(t.title).toBe("Dependabot");
  expect(t.meta).toContain("/work/titan");
  for (const word of ["penguins", "zebra", "giraffe", "walruses", "otters", "lemurs", "pelicans"]) expect(JSON.stringify(t)).not.toContain(word);
  expect(row(ix, "a").turns).toBe(2);
  expect(ix.indexing).toBe(false);
});

test("appended lines are read from where the last pass stopped", async () => {
  const { src, file } = claudeDir([chat("a", "A")]);
  writeFileSync(file("a"), say("user", "first question"));
  const ix = index([src]);
  await ix.refresh();
  const off = row(ix, "a").offset;
  expect(off).toBe(readFileSync(file("a")).length);
  appendFileSync(file("a"), say("assistant", "an answer") + say("user", "second question"));
  await ix.refresh(true);
  expect(text(ix, "a").user).toBe("first question\nsecond question");
  expect(text(ix, "a").assistant).toBe("an answer");
  expect(row(ix, "a").offset).toBeGreaterThan(off);
});

test("a half-written last line waits for the next pass", async () => {
  const { src, file } = claudeDir([chat("a", "A")]);
  const line = say("user", "complete later");
  writeFileSync(file("a"), say("user", "one") + line.slice(0, 20));
  const ix = index([src]);
  await ix.refresh();
  expect(text(ix, "a").user).toBe("one");
  appendFileSync(file("a"), line.slice(20));
  await ix.refresh(true);
  expect(text(ix, "a").user).toBe("one\ncomplete later");
});

test("a transcript that got shorter is read again from the start", async () => {
  const { src, file } = claudeDir([chat("a", "A")]);
  writeFileSync(file("a"), say("user", "old words here") + say("user", "more old words"));
  const ix = index([src]);
  await ix.refresh();
  truncateSync(file("a"), 0);
  writeFileSync(file("a"), say("user", "new"));
  await ix.refresh(true);
  expect(text(ix, "a").user).toBe("new");
  expect(row(ix, "a").first_prompt).toBe("new");
});

test("a chat the agent no longer lists drops out, and a renamed one is rewritten", async () => {
  const chats = [chat("a", "Old name"), chat("b", "B")];
  const { src, file } = claudeDir(chats);
  writeFileSync(file("a"), say("user", "hi"));
  writeFileSync(file("b"), say("user", "hi"));
  const ix = index([src]);
  await ix.refresh();
  chats.splice(1, 1);
  chats[0] = chat("a", "New name");
  await ix.refresh(true);
  expect(ix.rows().map((r) => r.id)).toEqual(["a"]);
  expect(text(ix, "a").title).toBe("New name");
  expect(ix.db.query("SELECT count(*) AS n FROM fts").get()).toEqual({ n: 1 });
});

test("a deleted transcript drops its row for agents listed in the background", async () => {
  const dir = mkdtempSync(`${tmpdir()}/hc-history-`);
  writeFileSync(`${dir}/x.jsonl`, say("user", "hello"));
  let files = new Map([["x", `${dir}/x.jsonl`]]);
  const src: Source = { backend: "codex", name: "Codex", slow: true, list: async () => [chat("x", "X")], files: () => files, said: claudeSaid };
  const ix = index([src]);
  await ix.refresh();
  for (let i = 0; i < 50 && !ix.rows().length; i++) await Bun.sleep(5);
  await ix.refresh(true);
  expect(text(ix, "x").user).toBe("hello");
  rmSync(`${dir}/x.jsonl`);
  files = new Map();
  await ix.refresh(true);
  expect(ix.rows()).toEqual([]);
});

test("an unchanged transcript isn't read again", async () => {
  const { src, file } = claudeDir([chat("a", "A")]);
  writeFileSync(file("a"), say("user", "hi"));
  const ix = index([src]);
  await ix.refresh();
  const calls: string[] = [];
  src.said = (l) => { calls.push(l); return claudeSaid(l); };
  await ix.refresh(true);
  expect(calls).toEqual([]);
  const past = new Date(Date.now() - DAY);
  utimesSync(file("a"), past, past);
  await ix.refresh(true);
  expect(calls).toEqual([]);
});
