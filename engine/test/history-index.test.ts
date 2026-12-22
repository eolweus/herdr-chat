import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { HistoryIndex, agySaid, claudeSaid, codexSaid, parseQuery, repoOf, type Listed, type Said, type Source } from "../src/history-index";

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

test("keeps what the person and Codex said, not reasoning, tool output, instructions or environment notes", () => {
  const said = readFileSync(`${FIX}/codex.jsonl`, "utf8").split("\n").map(codexSaid).filter(Boolean);
  expect(said).toEqual([{ role: "user", text: "Rotate the netlify dns token" }, { role: "assistant", text: "Rotated it and updated the secret." }]);
});

test("keeps the prose in an Antigravity conversation's steps, not ids or tool arguments", () => {
  const path = `${mkdtempSync(`${tmpdir()}/hc-history-`)}/c.db`;
  const db = new Database(path);
  db.run("CREATE TABLE steps (idx INTEGER, step_payload BLOB)");
  const bytes = (...parts: (string | number[])[]) => Buffer.concat(parts.map((p) => (typeof p === "string" ? Buffer.from(p) : Buffer.from(p))));
  db.run("INSERT INTO steps VALUES (0, ?), (1, ?), (2, NULL)", [
    bytes([8, 14, 0x12, 0xb7], "Ask me which of two colours I prefer, then write it down", [0x1a, 0x24], "07373fd9-44a1-4f09-adf6-4112cb2b2f5e"),
    bytes([2, 0xff], '{"questions":[{"options":["Red","Blue"], "question": "Which?"}]}', [1], "You chose blue, so the file says blue now."),
  ]);
  db.close();
  expect(agySaid(path).map((s) => s.text)).toEqual(["Ask me which of two colours I prefer, then write it down", "You chose blue, so the file says blue now."]);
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

// Chats whose words are given directly: `said` is the transcript, read whole.
type Fake = { id: string; title: string; age?: number; cwd?: string; branch?: string; said?: [Said["role"], string][]; backend?: string };
async function corpus(chats: Fake[], now = Date.now()) {
  const dir = mkdtempSync(`${tmpdir()}/hc-history-`);
  for (const c of chats) writeFileSync(`${dir}/${c.id}`, "");
  const said = new Map(chats.map((c) => [c.id, (c.said ?? []).map(([role, text]) => ({ role, text }))]));
  const by = (backend: string): Source => {
    const mine = chats.filter((c) => (c.backend ?? "claude") === backend);
    return {
      backend, name: backend === "codex" ? "Codex" : "Claude",
      list: async () => mine.map((c) => chat(c.id, c.title, { when: now - (c.age ?? 0) * DAY, cwd: c.cwd ?? "/work/misc", branch: c.branch ?? "main" })),
      files: () => new Map(mine.map((c) => [c.id, `${dir}/${c.id}`])),
      whole: (p) => said.get(p.slice(dir.length + 1)) ?? [],
    };
  };
  const ix = index([by("claude"), by("codex")]);
  await ix.refresh();
  return ix;
}
const ids = (ix: HistoryIndex, q: string, o = {}) => ix.search(q, o).chats.map((c) => c.id);

test("parseQuery: phrases, exclusions, operators, and a prefix only on the word being typed", () => {
  expect(parseQuery('dependabot "one weekly" -waffles repo:titan by:antigravity bran')).toEqual({
    parts: [
      { text: "dependabot", neg: false, prefix: false },
      { text: "one weekly", neg: false, prefix: false },
      { text: "waffles", neg: true, prefix: false },
      { text: "bran", neg: false, prefix: true },
    ],
    ops: { repo: "titan", by: "agy" },
  });
  expect(parseQuery("waf ").parts).toEqual([{ text: "waf", neg: false, prefix: false }]);
  expect(parseQuery("w").parts).toEqual([{ text: "w", neg: false, prefix: false }]);
  expect(parseQuery('a" OR NEAR( *').parts.map((p) => p.text)).toEqual(['a"', "OR", "NEAR("]);
  expect(parseQuery("in:herdr-chat branch:feat/x").ops).toEqual({ repo: "herdr-chat", branch: "feat/x" });
});

test("what the person types is never FTS syntax", async () => {
  const ix = await corpus([{ id: "a", title: "A", said: [["user", 'he said "OR" NEAR( the * end and ATL-9283 in main.js #4736']] }]);
  for (const q of ['"OR"', "NEAR(", "*", "ATL-9283 ", "main.js ", "#4736 ", 'he said "OR ', "AND OR NOT "]) expect(() => ix.search(q)).not.toThrow();
  expect(ids(ix, "ATL-9283 ")).toEqual(["a"]);
  expect(ids(ix, "main.js ")).toEqual(["a"]);
  expect(ids(ix, "#4736 ")).toEqual(["a"]);
});

test("a title match beats a first-prompt match beats a mention in the body, even when older", async () => {
  const ix = await corpus([
    { id: "body", title: "Coordinator", age: 0, said: [["user", "a long chat"], ["assistant", "we also touched geoserver once"]] },
    { id: "first", title: "Something", age: 5, said: [["user", "geoserver is leaking, look into it"]] },
    { id: "title", title: "GeoServer breach follow-up", age: 20, said: [["user", "start"]] },
  ]);
  expect(ids(ix, "geoserver ")).toEqual(["title", "first", "body"]);
});

test("words need not be adjacent, but adjacent beats scattered", async () => {
  const ix = await corpus([
    { id: "scattered", title: "titan Dependabot: one weekly PR", age: 0 },
    { id: "adjacent", title: "Dependabot weekly grouping", age: 0 },
  ]);
  expect(ids(ix, "dependabot weekly")).toEqual(["adjacent", "scattered"]);
});

test("among equal matches the newer wins", async () => {
  const ix = await corpus([{ id: "old", title: "Netlify DNS", age: 60 }, { id: "new", title: "Netlify DNS", age: 1, cwd: "/work/other" }]);
  expect(ids(ix, "netlify")).toEqual(["new", "old"]);
});

test("waf doesn't match waffles once typed, searched matches search", async () => {
  const ix = await corpus([{ id: "w", title: "Breakfast", said: [["user", "waffles and coffee"]] }, { id: "s", title: "S", said: [["user", "I searched everywhere"]] }]);
  expect(ids(ix, "waf ")).toEqual([]);
  expect(ids(ix, "waf")).toEqual(["w"]);
  expect(ids(ix, "search ")).toEqual(["s"]);
});

test("any word is a fallback only when no chat has all of them, and its rows say so", async () => {
  const ix = await corpus([{ id: "a", title: "Netlify DNS" }, { id: "b", title: "Rotate secrets" }]);
  expect(ix.search("netlify rotate ").chats.map((c) => [c.id, c.partial]).sort()).toEqual([["a", true], ["b", true]]);
  expect(ix.search("netlify dns ").chats.map((c) => [c.id, c.partial])).toEqual([["a", undefined]]);
});

test("typos and words cut mid-way find titles and folders when nothing else does", async () => {
  const ix = await corpus([{ id: "a", title: "Dependabot weekly", cwd: "/work/terraform-modules" }, { id: "b", title: "Other" }]);
  expect(ids(ix, "dependabto ")).toEqual(["a"]);
  expect(ids(ix, "abot ")).toEqual(["a"]);
  expect(ids(ix, "form-mod ")).toEqual(["a"]);
  expect(ids(ix, "zzzz ")).toEqual([]);
});

test("excluded words and operators narrow the results", async () => {
  const ix = await corpus([
    { id: "a", title: "WAF logs", cwd: "/work/titan", branch: "main" },
    { id: "b", title: "WAF rules", cwd: "/work/terraform-modules", branch: "feat/waf" },
    { id: "c", title: "WAF codex", backend: "codex", cwd: "/work/titan" },
  ]);
  expect(ids(ix, "waf -rules").sort()).toEqual(["a", "c"]);
  expect(ids(ix, "waf in:terraform")).toEqual(["b"]);
  expect(ids(ix, "waf branch:feat")).toEqual(["b"]);
  expect(ids(ix, "waf by:codex")).toEqual(["c"]);
  expect(ids(ix, "waf", { filters: { backend: ["claude"] } }).sort()).toEqual(["a", "b"]);
});

test("the snippet comes from the best field, with the matched words marked", async () => {
  const ix = await corpus([{ id: "a", title: "Plain", said: [["user", "hello"], ["assistant", "The   GuardDuty\nfindings are triaged now"]] }]);
  const [c] = ix.search("guardduty findings ").chats;
  expect(c!.field).toBe("assistant");
  expect(c!.snippet).toBe("The GuardDuty findings are triaged now");
  expect(c!.marks!.map(([a, b]) => c!.snippet!.slice(a, b))).toEqual(["GuardDuty", "findings"]);
});

test("an empty query lists the newest first, without scores", async () => {
  const ix = await corpus([{ id: "old", title: "A", age: 3 }, { id: "new", title: "B", age: 1 }]);
  const r = ix.search("  ");
  expect(r.chats.map((c) => [c.id, c.score])).toEqual([["new", 0], ["old", 0]]);
  expect(r.total).toBe(2);
  expect(ix.search("", { limit: 1 })).toMatchObject({ total: 2, chats: [{ id: "new" }] });
});

test("forks and repeats in the same folder collapse into the best one, with a count", async () => {
  const ix = await corpus([
    { id: "a", title: "main herdr config", age: 2, said: [["user", "history search is bad"]] },
    { id: "b", title: "main herdr config (fork)", age: 1, said: [["user", "history search ranking"]] },
    { id: "c", title: "main herdr config (fork)", age: 0, said: [["user", "unrelated"]] },
    { id: "d", title: "main herdr config", cwd: "/work/elsewhere", said: [["user", "history search"]] },
  ]);
  const r = ix.search("history search ");
  expect(r.total).toBe(2);
  expect(r.chats.map((c) => [c.cwd, c.similar]).sort()).toEqual([["/work/elsewhere", undefined], ["/work/misc", 1]]);
  expect(ix.search("").chats.map((c) => [c.id, c.similar])).toEqual([["c", 2], ["d", undefined]]);
});

test("a worktree's chats belong to its main checkout's repo, and the repo filter finds them", async () => {
  const root = mkdtempSync(`${tmpdir()}/hc-history-repo-`);
  const git = (...a: string[]) => Bun.spawnSync(["git", ...a], { stdout: "ignore", stderr: "ignore", env: { ...process.env, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" } });
  git("init", "-q", `${root}/titan`);
  git("-C", `${root}/titan`, "commit", "-q", "--allow-empty", "-m", "x");
  git("-C", `${root}/titan`, "worktree", "add", "-q", `${root}/wt/feature-x`);
  expect(await repoOf(`${root}/wt/feature-x`)).toBe("titan");
  expect(await repoOf(`${root}/titan`)).toBe("titan");
  expect(await repoOf(`${root}/gone`)).toBe("gone");
  const ix = await corpus([
    { id: "a", title: "WAF logs", cwd: `${root}/wt/feature-x` },
    { id: "b", title: "WAF rules", cwd: `${root}/titan` },
    { id: "c", title: "WAF elsewhere", cwd: `${root}/other` },
  ]);
  expect(ix.rows().map((r) => [r.id, r.repo]).sort()).toEqual([["a", "titan"], ["b", "titan"], ["c", "other"]]);
  expect(ids(ix, "waf", { filters: { repo: "titan" } }).sort()).toEqual(["a", "b"]);
  expect(ids(ix, "", { filters: { repo: "titan" } }).sort()).toEqual(["a", "b"]);
  expect(ids(ix, "waf repo:other")).toEqual(["c"]);
  expect(ix.search("waf", { filters: { repo: "titan" } }).chats[0]!.repo).toBe("titan");
});

test("hides unattended runs unless asked for, and labels them", async () => {
  const { src, file } = claudeDir([chat("real", "Dependabot weekly"), chat("triage", "Friction"), chat("digest", "Digest")]);
  writeFileSync(file("real"), say("user", "Set up the weekly dependabot config"));
  writeFileSync(file("triage"), say("user", "# Triaging Claude Code friction into Linear\n\nBash — dependabot weekly pr-body"));
  writeFileSync(file("digest"), say("user", "# Digest — 2026-12-17\n\ndependabot weekly"));
  const ix = index([src]);
  await ix.refresh();
  expect(ix.search("dependabot weekly").chats.map((c) => c.id)).toEqual(["real"]);
  expect(ix.search("").chats.map((c) => c.id)).toEqual(["real"]);
  const all = ix.search("dependabot weekly", { filters: { automated: true } }).chats;
  expect(Object.fromEntries(all.map((c) => [c.id, c.auto ?? null]))).toEqual({ real: null, triage: "Friction triage", digest: "Digest" });
  expect(ix.search("is:auto dependabot").chats.map((c) => c.id).sort()).toEqual(["digest", "triage"]);
  expect(ix.search("", { filters: { automated: "only" } }).chats.map((c) => c.id).sort()).toEqual(["digest", "triage"]);
});

test("runs scheduled-chat recorded are labelled with their job, by session or handoff, and each run is its own row", async () => {
  const { src, file } = claudeDir([chat("run1", "Security triage"), chat("run2", "Security triage"), chat("run3", "Security triage"), chat("mine", "Security triage")]);
  for (const id of ["run1", "run2", "run3", "mine"]) writeFileSync(file(id), say("user", "Triage the alerts"));
  const runs = new Map([["run1", "Security triage"], ["run2", "Security triage"], ["h-3", "Security triage"]]);
  const ix = new HistoryIndex(":memory:", [src], () => (session) => session === "run3" ? { id: "h-3", title: null, from: "munin" } : null, () => runs);
  await ix.refresh();
  expect(ix.search("").chats.map((c) => c.id)).toEqual(["mine"]);
  const only = ix.search("", { filters: { automated: "only" } }).chats;
  expect(only.map((c) => [c.id, c.auto]).sort()).toEqual([["run1", "Security triage"], ["run2", "Security triage"], ["run3", "Security triage"]]);
});

test("a session id, its prefix, a handoff id or a key holding one finds that chat first, automated or not", async () => {
  const { src, file } = claudeDir([chat("604f6b59-1f54-441e-8245-9782b8db8164", "Weekly PR"), chat("09d7288a-c445-4b32-9704-bc5c78f28291", "Friction"), chat("other", "604f6b59 mentioned")]);
  writeFileSync(file("604f6b59-1f54-441e-8245-9782b8db8164"), say("user", "Handoff 20261215T160316-3cb0 from munin/chat:x (signed). Run it"));
  writeFileSync(file("09d7288a-c445-4b32-9704-bc5c78f28291"), say("user", "# Triaging Claude Code friction into Linear"));
  writeFileSync(file("other"), say("user", "see 604f6b59"));
  const ix = new HistoryIndex(":memory:", [src], () => (session) => session.startsWith("604f6b59") ? { id: "20261215T160316-3cb0", title: "titan Dependabot: one weekly PR", from: "munin/chat:x" } : null);
  open.push(ix);
  await ix.refresh();
  const first = (q: string, o = {}) => ix.search(q, o).chats[0]?.id;
  expect(first("604f6b59-1f54-441e-8245-9782b8db8164")).toBe("604f6b59-1f54-441e-8245-9782b8db8164");
  expect(first("604F6B59")).toBe("604f6b59-1f54-441e-8245-9782b8db8164");
  expect(first("20261215t160316-3cb0")).toBe("604f6b59-1f54-441e-8245-9782b8db8164");
  expect(first("munin:handoff:20261215T160316-3cb0")).toBe("604f6b59-1f54-441e-8245-9782b8db8164");
  expect(first("09d7288a")).toBe("09d7288a-c445-4b32-9704-bc5c78f28291");
  expect(first("mwxo8i2t-vizdr9pg", { ids: ["other"] })).toBe("other");
  expect(ix.search("604f6b59").chats.map((c) => c.id)).toContain("other");
});
