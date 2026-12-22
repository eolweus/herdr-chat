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

// The handoff a chat was started for: its title and task replace the agent's "Handoff <id>" name and kickoff prompt.
export type HandoffOf = { id: string; title: string | null; from: string; body?: string; name?: string; job?: string };
export type Handoffs = () => (session: string, first: string | null) => HandoffOf | null;

type Row = {
  rowid: number; backend: string; id: string; path: string | null; size: number; mtime: number; offset: number;
  title: string; alt: string | null; agent_title: string; first_prompt: string | null; cwd: string; repo: string | null; branch: string | null;
  updated: number; turns: number; handoff: string | null; from_addr: string | null; hname: string | null; sig: string | null;
};

// automated: true shows unattended runs among the rest, "only" shows nothing else.
export type Filters = { repo?: string; backend?: string[]; branch?: string; automated?: boolean | "only" };

// Unattended runs from before scheduled-chat recorded them, known by the fixed prompt they start with; hidden unless asked for.
const AUTOMATED: [kind: string, prefix: string][] = [
  ["Friction triage", "# Triaging Claude Code friction into Linear"],
  ["Digest", "# Digest — "],
  ["Tool radar", "Run the /tool-radar routine"],
  ["Security triage", "You are running unattended from a systemd timer on munin. Do not ask questions; make the judgment calls yourself and note assumptions in the final summary.\n\nTriage new dependency"],
];
export const automated = (first: string | null) => (first && AUTOMATED.find(([, p]) => first.startsWith(p))?.[0]) || null;
const AUTO_SQL = `(${AUTOMATED.map(() => "substr(coalesce(c.first_prompt, ''), 1, ?) = ?").join(" OR ")})`;
const AUTO_ARGS = AUTOMATED.flatMap(([, p]) => [p.length, p]);
// Runs scheduled-chat recorded, by session or handoff id: the job's title.
export type Runs = () => Map<string, string>;
// A session id or its first 6+ characters, a handoff id, or either after a "handoff:"/"board:" key prefix.
const ID = /^(?:[\w-]+:)*([0-9a-f]{6,}(?:-[0-9a-f-]*)?|\d{8}T\d{6}-[0-9a-z]{4})$/i;
export type Hit = {
  id: string; title: string; alt?: string; when: number; cwd: string; repo?: string; branch: string | null; backend: string;
  snippet?: string; marks?: [number, number][]; field?: string; score: number; partial?: true; similar?: number; auto?: string; byId?: true;
  handoff?: { id: string; from: string; name?: string };
  why?: { bm25: number; tier: number; phrase: number; recency: number };
};
export type Found = { chats: Hit[]; total: number; indexing?: true };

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

// Weights per fts column (title, first, user, assistant, meta), and how much more a chat counts by where every term is.
const WEIGHTS = [10, 5, 3, 1, 4];
const FIELDS = ["title", "first", "user", "assistant", "meta"];
const TIER = { title: 4, firstOrMeta: 2, other: 1 };
const PHRASE = 1.5;
const RECENCY = { lift: 0.6, halfLifeDays: 14 };
const CANDIDATES = 300;
const SNIPPET_TOKENS = 16;

export type Part = { text: string; neg: boolean; prefix: boolean };
export type Query = { parts: Part[]; ops: { repo?: string; branch?: string; by?: string; auto?: boolean } };

const BACKENDS: Record<string, string> = { claude: "claude", codex: "codex", agy: "agy", antigravity: "agy", gemini: "agy" };

// Words, "quoted phrases", -excluded words and repo:/in:/branch:/by: operators; the word being typed matches as a prefix.
export function parseQuery(q: string): Query {
  const parts: Part[] = [], ops: Query["ops"] = {};
  const re = /(-?)"([^"]*)"?|(\S+)/g;
  let m: RegExpExecArray | null, last: Part | null = null;
  while ((m = re.exec(q))) {
    const word = m[3];
    if (/^is:(auto|automated|scheduled)$/i.test(word ?? "")) { ops.auto = true; last = null; continue; }
    const op = word?.match(/^(repo|in|branch|by):(.+)$/i);
    if (op) {
      const k = op[1]!.toLowerCase(), v = op[2]!;
      if (k === "by") ops.by = BACKENDS[v.toLowerCase()] ?? v.toLowerCase();
      else if (k === "branch") ops.branch = v;
      else ops.repo = v;
      last = null;
      continue;
    }
    const neg = word ? word.length > 1 && word.startsWith("-") : m[1] === "-";
    const p: Part = { text: word ? (neg ? word.slice(1) : word) : m[2]!.trim(), neg, prefix: false };
    if (/[\p{L}\p{N}]/u.test(p.text)) parts.push(p);
    last = word ? p : null;
  }
  if (last && !last.neg && !/\s$/.test(q) && last.text.length >= 2) last.prefix = true;
  return { parts, ops };
}

const fts = (p: Part) => `"${p.text.replace(/"/g, '""')}"${p.prefix ? "*" : ""}`;
const recency = (when: number, now: number) => 1 + RECENCY.lift * 0.5 ** (Math.max(0, now - when) / 86_400_000 / RECENCY.halfLifeDays);

// Whether a and b differ by at most one inserted, removed, changed or swapped character.
function near(a: string, b: string) {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0, j = 0, edits = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) { i++; j++; continue; }
    if (++edits > 1) return false;
    if (a.length === b.length && a[i] === b[j + 1] && a[i + 1] === b[j]) { i += 2; j += 2; }
    else if (a.length > b.length) i++;
    else if (b.length > a.length) j++;
    else { i++; j++; }
  }
  return edits + (a.length - i) + (b.length - j) <= 1;
}

const has = (t: string, hay: string) => hay.includes(t) || (t.length >= 4 && hay.split(/[^\p{L}\p{N}]+/u).some((w) => near(w, t)));

// FTS5 snippet markers to plain text plus the marked ranges.
function marked(s: string): { text: string; marks: [number, number][] } {
  let text = "", open = -1, space = false;
  const marks: [number, number][] = [];
  for (const ch of s) {
    if (ch === "\x01") { if (space && text) text += " "; space = false; open = text.length; continue; }
    if (ch === "\x02") { if (open >= 0) marks.push([open, text.length]); open = -1; continue; }
    if (/\s/.test(ch)) { space = true; continue; }
    if (space && text) text += " ";
    space = false;
    text += ch;
  }
  return { text, marks };
}

// A Codex rollout line, if it's something the person or Codex said; reasoning, tool output and instructions are other events.
export function codexSaid(line: string): Said | null {
  if (!line.includes('"type":"user_message"') && !line.includes('"type":"agent_message"')) return null;
  let e: any;
  try { e = JSON.parse(line); } catch { return null; }
  const p = e?.type === "event_msg" ? e.payload : null;
  if ((p?.type !== "user_message" && p?.type !== "agent_message") || typeof p.message !== "string") return null;
  const text = p.message.trim();
  return text && !text.startsWith("<") ? { role: p.type === "user_message" ? "user" : "assistant", text: text.slice(0, MAX_MESSAGE) } : null;
}

// An Antigravity conversation is a SQLite file of protobuf steps; the readable prose in them is what was said, by either side.
export function agySaid(path: string): Said[] {
  let db: Database | null = null;
  const out: Said[] = [];
  try {
    // Read-only needs agy's lock files; a conversation agy isn't using has none, and nothing writes it then.
    try { db = new Database(path, { readonly: true }); db.query("SELECT 1 FROM steps LIMIT 1").get(); }
    catch { db?.close(); db = new Database(`file:${path}?immutable=1`, { readonly: true }); }
    for (const r of db.query("SELECT step_payload FROM steps ORDER BY idx").all() as { step_payload: Uint8Array | null }[]) {
      if (!r.step_payload) continue;
      for (const run of Buffer.from(r.step_payload).toString("utf8").match(/[^\x00-\x08\x0e-\x1f\ufffd]{24,}/g) ?? []) {
        const text = run.trim();
        if ((text.match(/ /g) ?? []).length >= 3 && !text.startsWith("{")) out.push({ role: "assistant", text: text.slice(0, MAX_MESSAGE) });
      }
    }
  } catch {
  } finally {
    db?.close();
  }
  return out;
}

// Forks and repeated runs of the same thing in the same folder show as one row, the best one, with how many it stands for.
function dedupe(hits: Hit[]): Hit[] {
  const kept = new Map<string, Hit>();
  for (const h of hits) {
    const k = JSON.stringify([h.title.replace(/ \(fork\)$/, ""), h.cwd, h.backend]);
    const was = kept.get(k);
    if (was) was.similar = (was.similar ?? 0) + 1;
    else kept.set(k, h);
  }
  return [...kept.values()];
}

const cap = (a: string, b: string) => (a.length >= MAX_TEXT ? a : (a ? `${a}\n${b}` : b).slice(0, MAX_TEXT));
const base = (p: string) => p.replace(/\/+$/, "").split("/").pop() ?? "";

// The main checkout's folder name, so a repo's worktrees group together; the folder's own name when it isn't a repo or is gone.
export async function repoOf(cwd: string): Promise<string> {
  if (!cwd) return "";
  try {
    const p = Bun.spawn(["git", "-C", cwd, "rev-parse", "--path-format=absolute", "--git-common-dir"], { stdout: "pipe", stderr: "ignore" });
    const out = (await new Response(p.stdout).text()).trim();
    if ((await p.exited) === 0 && out) return base(out.replace(/\/\.git$/, ""));
  } catch {}
  return base(cwd);
}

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
  private repos = new Map<string, Promise<string>>();
  repoOf = repoOf;

  constructor(path: string, public sources: Source[], public handoffs: Handoffs | null = null, public runs: Runs = () => new Map()) {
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
      hname TEXT, sig TEXT, UNIQUE (backend, id))`);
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

  search(q: string, o: { filters?: Filters; limit?: number; now?: number; explain?: boolean; ids?: string[] } = {}): Found {
    const now = o.now ?? Date.now();
    const { parts, ops } = parseQuery(q);
    const filters: Filters = { ...o.filters };
    if (ops.repo) filters.repo = ops.repo;
    if (ops.branch) filters.branch = ops.branch;
    if (ops.by) filters.backend = [ops.by];
    if (ops.auto) filters.automated = "only";
    const byId = this.byId(q, o.ids ?? []);
    const where: string[] = [], args: (string | number)[] = [];
    if (filters.automated !== true) {
      const ids = [...this.runs().keys()], list = ids.map(() => "?").join(", ");
      const auto = ids.length ? `(${AUTO_SQL} OR c.id IN (${list}) OR coalesce(c.handoff, '') IN (${list}))` : AUTO_SQL;
      where.push(filters.automated === "only" ? auto : `NOT ${auto}`);
      args.push(...AUTO_ARGS, ...(ids.length ? [...ids, ...ids] : []));
    }
    if (filters.backend?.length) { where.push(`c.backend IN (${filters.backend.map(() => "?").join(", ")})`); args.push(...filters.backend); }
    if (filters.repo) { where.push("(lower(coalesce(c.repo, '')) = lower(?) OR instr(lower(c.cwd), lower(?)) > 0)"); args.push(filters.repo, filters.repo); }
    if (filters.branch) { where.push("instr(lower(coalesce(c.branch, '')), lower(?)) > 0"); args.push(filters.branch); }
    const pos = parts.filter((p) => !p.neg), neg = parts.filter((p) => p.neg);
    const limit = Math.max(1, Math.min(o.limit ?? (pos.length ? 50 : 100), CANDIDATES));
    const done = (all: Hit[]): Found => {
      const merged = [...byId, ...all.filter((h) => !byId.some((b) => b.id === h.id && b.backend === h.backend))];
      // Each run of a job is its own row, though they share a title and folder.
      const hits = filters.automated === "only" ? merged : dedupe(merged);
      return { chats: hits.slice(0, limit), total: hits.length, ...(this.indexing && { indexing: true as const }) };
    };
    if (!pos.length) {
      const rows = this.db.query(`SELECT * FROM chats c ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY updated DESC`).all(...args) as Row[];
      return done(rows.map((r) => this.hit(r, 0)));
    }
    const not = neg.map((p) => ` NOT ${fts(p)}`).join("");
    const all = pos.map(fts).join(" AND ");
    const stages = [{ expr: `(${all})${not}`, partial: false }, ...(pos.length > 1 ? [{ expr: `(${pos.map(fts).join(" OR ")})${not}`, partial: true }] : [])];
    for (const { expr, partial } of stages) {
      const rows = this.db.query(`SELECT c.*, bm25(fts, ${WEIGHTS.join(", ")}) AS rank FROM fts JOIN chats c ON c.rowid = fts.rowid
        WHERE fts MATCH ? ${where.map((w) => `AND ${w}`).join(" ")} ORDER BY rank LIMIT ${CANDIDATES}`).all(expr, ...args) as (Row & { rank: number })[];
      if (!rows.length) continue;
      const ids = (e: string) => new Set((this.db.query("SELECT rowid FROM fts WHERE fts MATCH ?").all(e) as { rowid: number }[]).map((r) => r.rowid));
      const inTitle = ids(`{title} : (${all})`), inFirst = ids(`{first meta} : (${all})`);
      const phrase = pos.length > 1 ? ids(fts({ text: pos.map((p) => p.text).join(" "), neg: false, prefix: pos.at(-1)!.prefix })) : new Set<number>();
      const hits = rows.map((r) => {
        const why = { bm25: -r.rank, tier: inTitle.has(r.rowid) ? TIER.title : inFirst.has(r.rowid) ? TIER.firstOrMeta : TIER.other, phrase: phrase.has(r.rowid) ? PHRASE : 1, recency: recency(r.updated, now) };
        const h = this.hit(r, why.bm25 * why.tier * why.phrase * why.recency);
        if (o.explain) h.why = why;
        if (partial) h.partial = true;
        return Object.assign(h, { rowid: r.rowid });
      }).sort((a, b) => b.score - a.score);
      const found = done(hits);
      this.snippets(found.chats as (Hit & { rowid: number })[], expr);
      for (const h of found.chats) delete (h as any).rowid;
      return found;
    }
    return done(this.fuzzy(pos.map((p) => p.text.toLowerCase()), where, args, now));
  }

  // Chats named by id come first, automated or not: a pasted id means that chat.
  private byId(q: string, extra: string[]): Hit[] {
    const id = q.trim().match(ID)?.[1];
    if (!id && !extra.length) return [];
    const ors: string[] = [], args: string[] = [];
    if (id) { ors.push("lower(c.id) LIKE ? OR lower(c.handoff) LIKE ?"); args.push(`${id.toLowerCase()}%`, `${id.toLowerCase()}%`); }
    for (const x of extra) { ors.push("c.id = ?"); args.push(x); }
    const rows = this.db.query(`SELECT * FROM chats c WHERE ${ors.join(" OR ")} ORDER BY updated DESC LIMIT 20`).all(...args) as Row[];
    return rows.map((r) => Object.assign(this.hit(r, Number.MAX_SAFE_INTEGER), { byId: true as const }));
  }

  // Typos and words cut mid-way, over titles and folders only.
  private fuzzy(terms: string[], where: string[], args: (string | number)[], now: number): Hit[] {
    const rows = this.db.query(`SELECT * FROM chats c ${where.length ? `WHERE ${where.join(" AND ")}` : ""}`).all(...args) as Row[];
    const hits: Hit[] = [];
    for (const r of rows) {
      const title = `${r.title} ${r.alt ?? ""}`.toLowerCase(), place = `${r.repo ?? ""} ${base(r.cwd)}`.toLowerCase();
      if (!terms.every((t) => has(t, `${title} ${place}`))) continue;
      hits.push(this.hit(r, (terms.every((t) => has(t, title)) ? TIER.title : TIER.firstOrMeta) * recency(r.updated, now)));
    }
    return hits.sort((a, b) => b.score - a.score);
  }

  private snippets(all: (Hit & { rowid: number })[], expr: string) {
    const hits = all.filter((h) => h.rowid !== undefined);
    if (!hits.length) return;
    const cols = [1, 2, 3, 4].map((i) => `snippet(fts, ${i}, char(1), char(2), '…', ${SNIPPET_TOKENS}) AS s${i}`).join(", ");
    const rows = this.db.query(`SELECT rowid, ${cols} FROM fts WHERE fts MATCH ? AND rowid IN (${hits.map((h) => h.rowid).join(", ")})`).all(expr) as Record<string, any>[];
    const by = new Map(rows.map((r) => [r.rowid as number, r]));
    for (const h of hits) {
      const r = by.get(h.rowid);
      if (!r) continue;
      let best = 0, n = 0;
      for (const i of [1, 2, 3, 4]) {
        const k = (String(r[`s${i}`] ?? "").match(/\x01/g) ?? []).length;
        if (k > n) { n = k; best = i; }
      }
      if (!best) continue;
      const { text, marks } = marked(String(r[`s${best}`]));
      Object.assign(h, { snippet: text, marks, field: FIELDS[best] });
    }
  }

  private kind(r: Row) {
    const runs = this.runs();
    return runs.get(r.id) ?? (r.handoff ? runs.get(r.handoff) : undefined) ?? automated(r.first_prompt);
  }

  private hit(r: Row, score: number): Hit {
    return {
      id: r.id, title: r.title || "Untitled", ...(r.alt && { alt: r.alt }), when: r.updated, cwd: r.cwd, ...(r.repo && { repo: r.repo }),
      branch: r.branch, backend: r.backend, score, ...(this.kind(r) && { auto: this.kind(r)! }), ...(r.handoff && { handoff: { id: r.handoff, from: r.from_addr ?? "", ...(r.hname && { name: r.hname }) } }),
    };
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
    for (const row of this.rows(src.backend)) {
      if (row.repo !== null) continue;
      if (!this.repos.has(row.cwd)) this.repos.set(row.cwd, this.repoOf(row.cwd).catch(() => base(row.cwd)));
      this.db.run("UPDATE chats SET repo = ? WHERE rowid = ? AND cwd = ?", [await this.repos.get(row.cwd)!, row.rowid, row.cwd]);
    }
    const handoffOf = this.handoffs?.() ?? (() => null);
    for (const row of this.rows(src.backend)) this.overlay(src, row, handoffOf(row.id, row.first_prompt));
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
          this.db.run("UPDATE chats SET agent_title = ?, cwd = ?, branch = ?, updated = ?, repo = CASE WHEN cwd = ? THEN repo END WHERE rowid = ?", [c.title, c.cwd, c.branch, c.when, c.cwd, was.rowid]);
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

  // The fields that come from the listing or a handoff rather than the transcript, rewritten only when they change.
  private overlay(src: Source, row: Row, h: HandoffOf | null) {
    const title = (h && (h.title || h.body?.trim().split("\n", 1)[0]!.slice(0, 80))) || row.agent_title;
    const alt = title !== row.agent_title ? row.agent_title : null;
    const first = h?.body ?? row.first_prompt ?? "";
    const meta = [row.cwd, base(row.cwd), row.repo, row.branch, src.name, h?.id, h?.from, h?.name && `@${h.name}`, h?.job].filter(Boolean).join(" ");
    const sig = JSON.stringify([title, alt, first, meta, h?.id, h?.from, h?.name]);
    if (sig === row.sig) return;
    this.db.transaction(() => {
      this.db.run("UPDATE chats SET title = ?, alt = ?, handoff = ?, from_addr = ?, hname = ?, sig = ? WHERE rowid = ?", [title, alt, h?.id ?? null, h?.from ?? null, h?.name ?? null, sig, row.rowid]);
      this.db.run("UPDATE fts SET title = ?, first = ?, meta = ? WHERE rowid = ?", [alt ? `${title}\n${alt}` : title, first, meta, row.rowid]);
    })();
  }
}
