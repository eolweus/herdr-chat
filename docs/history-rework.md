# Chat history rework: ranking, machine filters, handoff titles

Status: plan only, nothing implemented. Written 2026-12-17.

Scope: the `chat-history` mod (`history/main.js`) and the engine code behind its `history` message
(`engine/src/socket.ts:68` → `searchChats` in `engine/src/agents.ts:252` → `withHandoffs` in `engine/src/panes.ts:91`).

## 1. Diagnosis

How it works today: the mod sends `{type:"history", id, q}` to every machine's engine 250 ms after a keystroke
(`history/main.js:49,104`). Each engine lists every backend's chats, runs one `rg` per query over all transcripts,
keeps chats whose title or transcript contains the query, and returns the 100 newest. The mod concatenates all
machines and sorts by time.

### 1.1 Why results are bad

| # | Problem | Evidence |
|---|---|---|
| A | **No ranking at all.** The only order is recency, on the engine and again in the mod. A title match and a single passing mention in a 500 MB transcript are equal. | `agents.ts:259` (`sort((a, b) => b.when - a.when)`), `history/main.js:113` |
| B | **The query is one literal substring.** Words must be adjacent, in order, on one line. | `agents.ts:77-79` (`escape(q)` put in a regex), `agents.ts:256` (`title.includes(q)`) |
| C | **Matching is yes/no, first hit per file.** No count, no field, no "all terms" notion. The snippet is the oldest match in the file, not the best. | `agents.ts:50` (`rg -o -m 1`) |
| D | **It searches tool output, despite the comment saying it doesn't.** `"content":"…"` also matches `tool_result` blocks with string content, so command output and file dumps match. | `agents.ts:75-79`; real transcript lines look like `"type":"tool_result","content":"from: munin/chat:handoff:…` |
| E | **Only the first 4000 chars of a message are searched**, and JSON escaping breaks queries that span a newline or contain a quote. | `agents.ts:79` (`{0,4000}?`) |
| F | **Truncation before relevance.** Newest 100 are kept, so older good matches are dropped on common words. | `agents.ts:252,259` |
| G | **Handoff chats are titled "Handoff <id>".** Their real title sits in `panes.json` and is never used or searched. See section 4. | `agents.ts:71`, `panes.ts:91-94` |
| H | **No dedupe.** Forks and repeated runs fill the list. | 19 x "Sequential sleep and echo commands", 4 x "main herdr config (fork)", 4 x "Munin board handoff" on the Mac |
| I | **Slow, and the slowest backend gates the answer.** One `rg` over ~5 GB per keystroke, stale ones are not cancelled; Codex and Antigravity listings spawn a short-lived agent (`agents.ts:93-119,131-149`); `agyGrep` opens every SQLite file synchronously on the engine's event loop (`agents.ts:159-187`); everything is awaited together (`agents.ts:243,255`). | Measured below |
| J | **Mod gaps.** Codex has no icon or name (`history/main.js:8-9`), the `hello` version reply is never checked (`history/main.js:76-86`), no way to narrow to a machine, arrow-key selection does not scroll the list. | |

### 1.2 Measured on the Mac (354 listed sessions, 670 transcripts, 5.7 GB)

Replicating `claudeGrep` + the title filter + the recency sort (read-only script, not in the repo):

| Query | Time | Results | What is wrong |
|---|---|---|---|
| `handoff` | 0.25 s | 295 of 354 | 30 chats have it in the title; they sit at ranks 9, 14, 19, 20, 25 … 177. Ranks past 100 are cut. |
| `dependabot weekly` | 1.1 s | 0 | The handoff "titan Dependabot: one weekly PR" exists; the words are not adjacent. |
| `history search` | 1.5 s | 8 | 5 of the top 8 are "main herdr config" and its forks. |
| `geoserver` | 1.0 s | 18 | Top is whichever chat mentioned it last, here a coordinator chat that quoted a space name. |
| `waf` | 0.8 s | 29 | Substring match inside other words; newest first. |
| `vulnerability scanning` | 1.0 s | 4 | The handoff with that title is not among them on its own machine unless a tool result leaked it. |

Titles: 338 of 354 sessions have a Claude-generated title, 16 fall back to a summary. 17 are "Handoff …" style names.

### 1.3 Prototype of the proposed approach (same corpus)

A throwaway SQLite FTS5 index built with `bun:sqlite` (no new dependency; FTS5 and the trigram tokenizer work in
Bun 1.4.5 on the Mac and 1.4.2 on munin, checked with an in-memory table):

- Full build: 4.4 s for 4.98 GB read, 11.8 MB of user and assistant text extracted, 24 MB database. Slowest file 0.5 s (583 MB).
- Queries: 3 to 40 ms.
- `dependabot weekly` finds its chats; `netlify dns` puts the two Netlify handoffs first once the handoff title is in the title field.
- Still needs the rerank in 2.3: with BM25 alone a long coordinator chat that quotes everything ranks high, and prefix matching on every term makes `waf` match "waffles".

munin: 590 transcripts, 2.8 GB, 8 cores. Expect a build of about 3 s.

## 2. Ranking design

### 2.1 Index

New module `engine/src/history-index.ts`, one SQLite file per machine at `~/.local/state/herdr-chat/history.db`
(override `HERDR_CHAT_HISTORY_DB`, same pattern as `read.ts:10`). WAL mode. `pragma user_version` holds the schema
version; a mismatch drops and rebuilds (a few seconds).

```
chats(rowid, backend, id, path, size, mtime, offset, title, alt, cwd, repo, branch, updated, turns, handoff, from_addr, key,
      primary key (backend, id))
fts  fts5(title, first, user, assistant, meta,
          tokenize='porter unicode61 remove_diacritics 2', prefix='2 3')   -- rowid = chats.rowid
```

| Field | Content | BM25 weight |
|---|---|---|
| `title` | Display title, plus the agent's own title when a handoff title replaces it | 10 |
| `first` | First real user message (2000 chars); for a handoff, the handoff's task body | 5 |
| `user` | All user messages | 3 |
| `assistant` | Assistant text blocks, no thinking, no tool input or output | 1 |
| `meta` | cwd, repo name, branch, backend name, handoff id, sender, board name | 4 |

Machine is not indexed: an engine only knows its own chats, the mod knows the machine.

Extraction, per backend:

- **Claude** (`~/.claude/projects/*/*.jsonl`, top level only so sub-agent files are skipped): keep lines with
  `"type":"user"` or `"type":"assistant"`; skip lines containing `"type":"tool_result"` before parsing (cheap, and
  avoids parsing the big ones); skip `isSidechain`, `isMeta`, `isCompactSummary`; take string content or `text`
  blocks; drop text starting with `<` (harness notes, as today). Cap one message at 20 000 chars.
- **Codex** (`~/.codex/sessions/*/*/*/rollout-*.jsonl`): `user_message` and `agent_message` events, as `codexGrep` targets today.
- **Antigravity** (`*.db`): printable runs from `step_payload` into `assistant`, reusing the run detection in `agyGrep`.
  Lowest priority; until it lands, agy chats match on title and folder only.

Title, cwd, branch and time come from each agent's `past(null)` as today. Claude's `listSessions` takes 68 ms for
everything, so it runs on each refresh. Codex and agy listings are slow, so their last answer is stored in `chats`
and refreshed in the background; a query never waits for an agent to spawn.

### 2.2 Keeping it fresh

- `refresh()` is single-flight and runs at most every 2 s: glob + `stat` every transcript (under 10 ms for 670 files),
  then for each file whose size or mtime changed, read from `offset` to the end, append to that row's `user` and
  `assistant` text, store the new offset. A file smaller than its stored offset is re-read from the start.
- Rows whose title, cwd or handoff changed are rewritten in the same pass (a string compare per chat).
- Rows whose transcript is gone are deleted.
- Started once at engine boot from `serve.ts` so the first search is not the build. Each `history` request triggers
  a refresh but answers from what is already indexed; while the first build runs the reply carries `indexing: true`.
- Files are read as a stream in chunks with an `await` between chunks, so a 500 MB transcript does not freeze live
  chats. Move the build to a Bun `Worker` only if stalls are measured; steady state reads only appended bytes.
- The 90-day cutoff (`agents.ts:40`) goes away for queries. Claude Code already prunes old transcripts, and recency is a ranking term now.

### 2.3 Query and scoring

Parsing (pure function, shared by tests):

- Split on whitespace; `"quoted words"` is a phrase; `-word` excludes.
- Operators: `repo:x` / `in:x` (repo or folder), `branch:x`, `by:codex|claude|agy`. Machine is a chip, not an operator (section 3).
- Each term becomes a quoted FTS string, so `ATL-9283`, `#4736` and `main.js` work and nothing the user types is FTS syntax.
- The last term gets a prefix `*` when the query does not end in a space and the term has 2+ chars (search as you type).
  Other terms rely on the porter stemmer (`search` = `searched`, `color` = `colors`), which avoids `waf` → "waffles".

Matching, in order, stopping at the first that returns rows:

1. All terms, any field (FTS5 `AND` across columns).
2. Any term (`OR`), only for 2+ terms. Rows carry `partial: true`.
3. Fuzzy on titles and repo names only, in JS over a few hundred strings: substring, then edit distance 1 per term. Catches typos and mid-word matches.

Score for the top 300 rows by BM25, computed in JS so the weights are plain constants in one place:

```
base    = -bm25(fts, 10, 5, 3, 1, 4)
tier    = 4   if every term is in the title
          2   if every term is in first (first prompt or handoff task) or meta
          1   otherwise
phrase  = 1.5 if the terms appear adjacent and in order (title or the snippet window), else 1
recency = 1 + 0.6 * 0.5^(ageDays / 14)
score   = base * tier * phrase * recency
```

Recency can lift a chat by at most 1.6x, so it orders near-ties but cannot put a passing mention above a title match.
BM25's length normalisation already pushes down the giant chat that mentions everything once.

Scores are comparable across machines well enough: same code, same weights, tiers dominate. The mod sorts the merged
list by `score`.

### 2.4 Dedupe

On the engine, after scoring: group by (title without a trailing ` (fork)`, cwd, backend). Keep the best-scoring one
and return `similar: n` for the rest. In the mod: the same session id from two machines (after `/move`) shows once, the newer.

### 2.5 Empty query

Newest first from the `chats` table, deduped, 100 per machine, no text search. Instant, and no agent is spawned.

### 2.6 Snippets

FTS5 `snippet()` over the best column, about 16 tokens. Returned as `snippet` plus `marks: [[start, end], …]` so the
mod can colour the matched words without control characters, and `field` (`title|first|user|assistant|meta`) so the
row can say who said it.

### 2.7 What is removed

`claudeGrep`, `codexGrep`, the `rg` helper, `around`, and the `grep` member of `Agent` (`agents.ts:29-30,45-87,189-201`).
`agyGrep` goes when agy extraction lands. `rg` is no longer needed on the machine for history.

## 3. Machine filters

### 3.1 UI

A chip row between the search box and the status line:

- One chip per link in `this.links`: "This computer", "munin", … with the dot from `shared("machine.colors")`
  (key `local` for this computer, as `machineColor` already does). Offline machines show dimmed with "no engine".
- Click toggles one machine. Shift-click selects only that one. No chip selected means all.
- Each chip shows its result count for the current query.
- After the machines, one small chip per backend present in the results (Claude, Codex, Antigravity icons).
- Keyboard: `tab` cycles the machine filter (all → each machine → all) without leaving the input.
- Selection is saved to `${appHome()}/data/chat-history/filters.json` with `writeTextFile` (whole-file write; the mod runtime has no append).
- A `machine` prop on the pane preselects one, so a palette entry or another mod can open "history on munin".

### 3.2 Protocol

Machines need no protocol change: the mod holds one socket per machine, skips `askOne` for unselected machines and
hides their rows. Backend chips filter the merged list in the mod.

Folder and repo are cheap once `meta` is indexed:

- Typing a repo or folder name as a normal word already matches through `meta` (weight 4).
- `repo:titan` as an operator, or cmd-click on a row's folder, adds a removable repo chip. This one goes to the engine
  as `filters.repo`, because it must apply before the per-machine top 50 is cut.
- `repo` is the main checkout's folder name, so worktrees group together: resolved once per distinct cwd with
  `git -C <cwd> rev-parse --git-common-dir`, stored in `chats.repo`, falling back to the last path segment when the folder is gone.

No folder tree, no date pickers.

## 4. Handoff chats

### 4.1 Where the bad names come from

- `bin/handoff` `launch_chat` posts `/api/handoff` with `key: handoff:<id>` and the real `title` (`bin/handoff:743-745`).
- The engine stores that on the pane: `s.handoff = { id, title, from, message, … }` (`engine/src/routes.ts:176`), saved in `panes.json` by `remember` (`panes.ts:31-38`).
- The session's first prompt is the kickoff: `Handoff <id> from <addr> (signed). Run handoff show <id> …` (`bin/handoff:627-629`).
- Claude Code titles the session from that prompt: transcripts contain `{"type":"ai-title","aiTitle":"Handoff 20261216T100742-12a9"}`.
  Variants seen: "Board handoff <id>", "Munin board handoff", "Herdr-chat handoff from munin", "Herdr chat handoff 9a1b".
- The engine adopts it as the chat's title (`session.ts:161-167`), and history uses the SDK's `customTitle || summary || firstPrompt` (`agents.ts:71`).
- The chat pane and sidebar already prefer the handoff title (`mod/main.js:475,488`, `mod/handoff.js:221-224`, `handoffs.ts:39`).
  History is the one place that does not: `withHandoffs` only adds `handoffKey`, and only for closed handoffs (`panes.ts:91-94`).

The real task text is not in the transcript as a user message either (the agent reads it with `handoff show`, a tool
result), so a correct search that ignores tool output would find handoffs by nothing but their id.

Data check: Mac `panes.json` has 24 handoff panes, 23 with a title; munin has 41, all but one with a title. Example on
munin: session title "Handoff 20261216T153459-121b", handoff title "ATL-9991 orphaned webhook credential".

### 4.2 Fix

One function on the engine, `handoffOf(sessionId)`, used by the index and by `/api/chats` style listings:

1. `panes.json`: any pane with `handoff` and this `session` (open or closed).
2. Else the session's first prompt matches `handoff (<id>) from`, with `<id>` validated by `messages.ID`: look up `messages.get(id)` in `handoffs.db` for `title`, `body`, `from`, `job`, `name`.
3. Else not a handoff.

For a handoff chat the index stores:

- `title` = handoff title, else the first line of the handoff's message (80 chars), else the agent's title.
- `alt` = the agent's own title, kept searchable in the `title` field and shown dimmed when it is not just "Handoff <id>".
- `first` = the handoff's message body, so the task text is searchable at weight 5.
- `meta` += the handoff id, sender address (`munin/chat:…`), worker `@name`, and the board's job title (`board.ts:26`).
- `handoff` and `from_addr` columns, returned to the mod.

New and existing handoffs are both covered: the overlay is computed at index time from data already on disk, so the
first build after the engine restart renames every past handoff in history. No migration, no transcript edits.

Mod: a handoff row shows the handoff title, a small "handoff from munin" tag (coloured with the sender's machine
colour) and `@name` for board workers.

Optional, last commit: when `/api/handoff` has a title and the Claude session id is known, call the SDK's
`renameSession(id, title)` so `claude --resume` and any other tool show the real name too. It appends to a transcript
the CLI is writing, so keep it separate and easy to revert. The overlay does not depend on it.

Adjacent bug to fix in the same commit: opening an *open* handoff chat from history resumes its session under a new
key (`history/main.js:124-134`) while the handoff's own session is live. Return `key` for every chat a pane owns
(not only closed handoffs) and let the mod focus or reopen that key.

## 5. Protocol

Request (all new fields optional):

```
{ type: "history", id, q, filters?: { repo?: string, backend?: string[] }, limit?: number }
```

Reply:

```
{ type: "history", id, ranked: true, indexing?: true, total: number,
  chats: [{ id, title, alt?, when, cwd, repo?, branch, backend,
            snippet?, marks?, field?, score, partial?, similar?,
            handoff?: { id, from, name? }, key? }] }
```

Versioning: `PROTOCOL` is 3 in `engine/src/socket.ts:20`, `mod/engine.js:4` and `history/main.js:7`, and the chat
pane shows an error on any mismatch (`mod/main.js:618`). This change is additive, so **do not bump it**: a bump would
break every chat pane talking to a machine whose engine has not restarted yet. Instead:

- The reply's `ranked: true` tells the mod the engine scores. Without it (old engine) the mod falls back to a local
  score: title contains all terms → 2, else 1, times the same recency factor.
- An old mod against a new engine ignores the new fields and still sorts by time; nothing breaks.
- `handoffKey` stays in the reply as an alias of `key` for closed handoffs until both sides are updated everywhere.
- The history mod should read the `hello` reply and show "engine on munin is older, restart it for ranked search" when `ranked` is missing.

Rollout needs an engine restart on each machine and a mod reload.

## 6. Changes per file

Engine:

- `engine/src/history-index.ts` (new): schema, extractors per backend, `refresh()`, `parseQuery()`, `search()`, scoring constants, dedupe. Takes its directories and database path as arguments so tests can point it at fixtures.
- `engine/src/agents.ts`: `searchChats` calls the index; drop `grep`, `rg`, `around`, `claudeGrep`, `codexGrep`, `RECENT_MS` for search; `PastChat` gains the new fields. `past()` stays for the per-folder list (`pastChats`).
- `engine/src/panes.ts`: replace `withHandoffs` with `handoffOf()` and a `key` lookup for every pane-owned session.
- `engine/src/socket.ts:68`: pass `filters` and `limit`, return the new reply shape. One line; another session has uncommitted edits elsewhere in this file, so stage only this hunk.
- `engine/src/serve.ts`: start the index at boot.
- `engine/src/routes.ts` (optional commit): `renameSession` after `/api/handoff`.

Mod:

- `history/main.js`: sort by `score`; chip row and filter state; persisted filters; highlight `marks`; handoff tag and `alt`; `similar` count; Codex icon and name; `hello` check; debounce 250 → 120 ms; keep the selection in view on arrow keys.
- `history/mod.json`: description mentions Codex and handoffs; palette words add "handoff".
- `history/icons/`: add a Codex icon if the chat mod has one to copy.

Docs: a short "History search" section in `docs/for-mods.md` (the `history` message and its fields) and a line in `docs/PLAN.md`.

## 7. Tests

`engine/test/history-index.test.ts`, with small hand-written transcripts in `engine/test/fixtures/history/` and an in-memory database:

- Extraction: user and assistant text kept; tool results, sidechains, meta, compact summaries and `<…>` harness text skipped; Codex rollout events.
- Freshness: appended lines are picked up from the stored offset; a truncated file is re-read; a deleted file drops its row; a title change rewrites the row.
- `parseQuery`: phrases, `-term`, operators, quotes and FTS syntax in user input are inert, prefix only on the last term.
- Ranking, as ordered expectations over a fixture corpus:
  - title match beats first-prompt match beats body match, regardless of age within reason;
  - two terms that are not adjacent still match (`dependabot weekly`);
  - adjacent terms beat scattered ones;
  - among equal matches the newer wins;
  - `waf` does not match "waffles", `searched` matches `search`;
  - the any-term fallback and the fuzzy title fallback fire only when the stricter stage is empty.
- Handoffs: a session owned by a handoff pane is titled and found by the handoff title and by words from its message; the `handoffs.db` fallback works when the pane entry is gone.
- Dedupe: forks collapse with a `similar` count.
- Filters: `repo` and `backend`.

Plus `engine/scripts/history-eval.ts` (not a test): runs a list of real queries against the live index and prints the
top 5 with score parts, for tuning the constants in 2.3. Start the list with the queries in 1.2.

Mod: `herdr mod check` style load (the `checking()` path), then by hand: type, arrow, open, shift-open, chips, an offline machine, an old engine.

## 8. Commits, in order

Work in a worktree branch off main and merge locally; never `commit -a` in the main checkout, which has other sessions' uncommitted edits in `engine/` and `bin/handoff`.

1. `Engine: an index of what was said in every chat` — `history-index.ts` (schema, Claude extraction, refresh) and its tests. Not wired in.
2. `Engine: history search ranks by where and how well a chat matches` — `parseQuery`, scoring, snippets with marks, empty-query path; `searchChats` and the socket reply use it; `rg` search removed for Claude.
3. `Engine: Codex chats in the history index` — rollout extraction, cached listing, drop `codexGrep`.
4. `Engine: Antigravity chats in the history index` — payload extraction, drop `agyGrep`.
5. `Engine: history shows one row for forks and repeats` — dedupe and `similar`.
6. `Engine: a handoff's chat is listed and found by its handoff` — `handoffOf`, title/first/meta overlay, `key` for pane-owned sessions.
7. `History: results in ranked order, with the matched words marked` — score sort, old-engine fallback, marks, handoff tag, Codex icon, `hello` check, debounce, selection scrolling.
8. `History: filter by machine and agent` — chips, persistence, `machine` prop.
9. `History: filter by repo` — `repo` column and resolver on the engine, `filters.repo`, operator and chip in the mod.
10. `Docs: history search` — `for-mods.md`, `PLAN.md`.
11. Optional: `Engine: a handoff names its Claude session after its title`.

Commits 1 to 6 are engine only and safe to ship before the mod changes: the current mod keeps working and already benefits from better matching, dedupe and handoff titles (still time-sorted until commit 7).

## 9. Open questions

- Board handoffs on munin: confirm the exact kickoff wording there before relying on the first-prompt fallback in 4.2 (the uncommitted `bin/handoff` changes may alter it). The `panes.json` path does not depend on it.
- Whether `renameSession` on a live session is safe with the current CLI. Untested; hence optional.
- Porter stemming on Norwegian text is harmless but does nothing for it. Fine for now; revisit only if Norwegian queries miss.
