import { Database } from "bun:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { dirname } from "node:path";

export type Listed = { id: string; title: string; when: number; branch: string | null; cwd: string };
export type Said = { role: "user" | "assistant"; text: string };

// One agent's chats: how to list them, where their transcripts are, and what in a transcript was said.
export type Source = {
  backend: string;
  name: string;
  list: () => Promise<Listed[]>;
  // Listing spawns an agent, so it runs in the background and the last answer stays in the table.
  slow?: boolean;
  files: () => Map<string, string>;
  // Append-only transcripts, read on from where the last pass stopped.
  said?: (line: string) => Said | null;
  // Anything else, read whole whenever it changes.
  whole?: (path: string) => Said[];
};

type Row = {
  rowid: number; backend: string; id: string; path: string | null; size: number; mtime: number; offset: number;
  title: string; alt: string | null; agent_title: string; first_prompt: string | null; cwd: string; repo: string | null; branch: string | null;
  updated: number; turns: number; sig: string | null;
};

const SCHEMA = 1;
const MAX_MESSAGE = 20_000;
const MAX_FIRST = 2_000;
const MAX_TEXT = 4_000_000;
const MIN_GAP_MS = 2_000;
const RELIST_MS = 60_000;

// What a Claude transcript line says, if a person or Claude wrote it: no tool output, sub-agents, harness notes or summaries.
export function claudeSaid(line: string): Said | null {
  if (line.includes('"type":"tool_result"') || !(line.includes('"type":"user"') || line.includes('"type":"assistant"'))) return null;
  let e: any;
  try { e = JSON.parse(line); } catch { return null; }
  if ((e?.type !== "user" && e?.type !== "assistant") || e.isSidechain || e.isMeta || e.isCompactSummary) return null;
  const c = e.message?.content;
  const parts: string[] = typeof c === "string" ? [c] : Array.isArray(c) ? c.filter((b: any) => b?.type === "text" && typeof b.text === "string").map((b: any) => b.text) : [];
  const text = parts.map((t) => t.trim()).filter((t) => t && !t.startsWith("<")).join("\n").slice(0, MAX_MESSAGE);
  return text ? { role: e.type, text } : null;
}

const cap = (a: string, b: string) => (a.length >= MAX_TEXT ? a : (a ? `${a}\n${b}` : b).slice(0, MAX_TEXT));
const base = (p: string) => p.replace(/\/+$/, "").split("/").pop() ?? "";

// Bytes from `start` to the last full line, a chunk at a time so a huge transcript doesn't hold up live chats.
async function readLines(path: string, start: number, each: (line: string) => void) {
  const reader = Bun.file(path).slice(start).stream().getReader();
  const dec = new TextDecoder();
  let carry: Uint8Array = new Uint8Array(0), at = start;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    let buf: Uint8Array = value;
    if (carry.length) { buf = new Uint8Array(carry.length + value.length); buf.set(carry); buf.set(value, carry.length); }
    const last = buf.lastIndexOf(10);
    if (last < 0) { carry = buf; continue; }
    for (const line of dec.decode(buf.subarray(0, last)).split("\n")) if (line) each(line);
    at += last + 1;
    carry = buf.slice(last + 1);
  }
  return at;
}

export class HistoryIndex {
  db: Database;
  indexing = true;
  private running: Promise<void> | null = null;
  private last = 0;
  private listed = new Map<string, number>();

  constructor(path: string, public sources: Source[]) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new Database(path);
    this.db.run("PRAGMA journal_mode = WAL");
    if ((this.db.query("PRAGMA user_version").get() as { user_version: number }).user_version !== SCHEMA) {
      this.db.run("DROP TABLE IF EXISTS chats");
      this.db.run("DROP TABLE IF EXISTS fts");
      this.db.run(`PRAGMA user_version = ${SCHEMA}`);
    }
    this.db.run(`CREATE TABLE IF NOT EXISTS chats (rowid INTEGER PRIMARY KEY, backend TEXT NOT NULL, id TEXT NOT NULL, path TEXT, size INTEGER NOT NULL DEFAULT 0,
      mtime REAL NOT NULL DEFAULT 0, offset INTEGER NOT NULL DEFAULT 0, title TEXT NOT NULL DEFAULT '', alt TEXT, agent_title TEXT NOT NULL DEFAULT '', first_prompt TEXT,
      cwd TEXT NOT NULL DEFAULT '', repo TEXT, branch TEXT, updated INTEGER NOT NULL DEFAULT 0, turns INTEGER NOT NULL DEFAULT 0, handoff TEXT, from_addr TEXT,
      sig TEXT, UNIQUE (backend, id))`);
    this.db.run("CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(title, first, user, assistant, meta, tokenize='porter unicode61 remove_diacritics 2', prefix='2 3')");
  }

  close() { this.db.close(); }

  // At most one pass at a time and one every couple of seconds; callers answer from what's already indexed.
  refresh(force = false): Promise<void> {
    if (this.running) return this.running;
    if (!force && Date.now() - this.last < MIN_GAP_MS) return Promise.resolve();
    this.last = Date.now();
    this.running = Promise.all(this.sources.map((s) => this.pass(s).catch((e) => console.warn(`history index (${s.backend}):`, e))))
      .then(() => { this.indexing = false; })
      .finally(() => { this.running = null; });
    return this.running;
  }

  rows(backend?: string): Row[] {
    return (backend ? this.db.query("SELECT * FROM chats WHERE backend = ?").all(backend) : this.db.query("SELECT * FROM chats").all()) as Row[];
  }

  private async pass(src: Source) {
    if (src.slow) this.relist(src);
    else this.upsert(src, await src.list(), true);
    const files = src.files();
    for (const row of this.rows(src.backend)) {
      const path = files.get(row.id);
      if (!path) {
        if (row.path) this.remove(row.rowid);
        continue;
      }
      let st;
      try { st = statSync(path); } catch { continue; }
      if (st.size === row.size && st.mtimeMs === row.mtime && path === row.path) continue;
      await this.read(src, row, path, st.size, st.mtimeMs);
    }
    for (const row of this.rows(src.backend)) this.overlay(src, row);
  }

  private relist(src: Source) {
    const at = this.listed.get(src.backend) ?? 0;
    if (Date.now() - at < RELIST_MS) return;
    this.listed.set(src.backend, Date.now());
    src.list().then((l) => { this.upsert(src, l, false); return this.refresh(true); }).catch((e) => console.warn(`history index (${src.backend} list):`, e));
  }

  // Chats as the agent lists them; with `complete`, one it no longer lists is gone.
  private upsert(src: Source, listed: Listed[], complete: boolean) {
    const have = new Map(this.rows(src.backend).map((r) => [r.id, r]));
    const seen = new Set<string>();
    this.db.transaction(() => {
      for (const c of listed) {
        seen.add(c.id);
        const was = have.get(c.id);
        if (!was) {
          const r = this.db.query("INSERT INTO chats (backend, id, agent_title, title, cwd, branch, updated) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING rowid")
            .get(src.backend, c.id, c.title, c.title, c.cwd, c.branch, c.when) as { rowid: number };
          this.db.run("INSERT INTO fts (rowid, title, first, user, assistant, meta) VALUES (?, '', '', '', '', '')", [r.rowid]);
        } else if (was.agent_title !== c.title || was.cwd !== c.cwd || was.branch !== c.branch || was.updated !== c.when) {
          this.db.run("UPDATE chats SET agent_title = ?, cwd = ?, branch = ?, updated = ? WHERE rowid = ?", [c.title, c.cwd, c.branch, c.when, was.rowid]);
        }
      }
      if (complete) for (const r of have.values()) if (!seen.has(r.id)) this.remove(r.rowid);
    })();
  }

  private remove(rowid: number) {
    this.db.run("DELETE FROM chats WHERE rowid = ?", [rowid]);
    this.db.run("DELETE FROM fts WHERE rowid = ?", [rowid]);
  }

  private async read(src: Source, row: Row, path: string, size: number, mtime: number) {
    const restart = !src.said || path !== row.path || size < row.offset;
    const user: string[] = [], assistant: string[] = [];
    let first = restart ? null : row.first_prompt, turns = restart ? 0 : row.turns, offset = size;
    const take = (s: Said | null) => {
      if (!s) return;
      (s.role === "user" ? user : assistant).push(s.text);
      if (s.role === "user") { turns++; first ??= s.text.slice(0, MAX_FIRST); }
    };
    if (src.said) offset = await readLines(path, restart ? 0 : row.offset, (l) => take(src.said!(l)));
    else for (const s of src.whole!(path)) take(s);
    const now = this.db.query("SELECT rowid FROM chats WHERE rowid = ?").get(row.rowid);
    if (!now) return;
    const was = restart ? { user: "", assistant: "" } : (this.db.query("SELECT user, assistant FROM fts WHERE rowid = ?").get(row.rowid) as { user: string; assistant: string } | null) ?? { user: "", assistant: "" };
    this.db.transaction(() => {
      if (user.length || assistant.length || restart)
        this.db.run("UPDATE fts SET user = ?, assistant = ? WHERE rowid = ?", [user.reduce(cap, was.user), assistant.reduce(cap, was.assistant), row.rowid]);
      this.db.run("UPDATE chats SET path = ?, size = ?, mtime = ?, offset = ?, first_prompt = ?, turns = ? WHERE rowid = ?", [path, size, mtime, offset, first, turns, row.rowid]);
    })();
  }

  // The fields that come from the listing rather than the transcript, rewritten only when they change.
  private overlay(src: Source, row: Row) {
    const title = row.agent_title, alt = null, first = row.first_prompt ?? "";
    const meta = [row.cwd, base(row.cwd), row.repo, row.branch, src.name].filter(Boolean).join(" ");
    const sig = JSON.stringify([title, alt, first, meta]);
    if (sig === row.sig) return;
    this.db.transaction(() => {
      this.db.run("UPDATE chats SET title = ?, alt = ?, sig = ? WHERE rowid = ?", [title, alt, sig, row.rowid]);
      this.db.run("UPDATE fts SET title = ?, first = ?, meta = ? WHERE rowid = ?", [title, first, meta, row.rowid]);
    })();
  }
}
