# herdr-chat for other mods

What other Herdr mods (such as the sidebar, launcher and Machines page in [herdr-mods](https://github.com/eolweus/herdr-mods)) may rely on. Anything not listed here is internal and can change.

## Reaching an engine

Each machine runs one engine on port 7777 (`HERDR_CHAT_PORT`).

- **URL:** this computer's is `http://127.0.0.1:7777`. For another machine, use `<app home>/data/herdr-chat/machines.json` (a map from Herdr machine name to a `ws://` URL; swap the scheme to `http`) when it names the machine. Otherwise use `http://<host>:7777`, where host is the `hostname` that `ssh -G <machine>` prints.
- **Token:** `~/.config/herdr-chat/token` on that machine, read with `exec("sh", ["-c", "cat ~/.config/herdr-chat/token"], { on: machine })`. Send it as `Authorization: Bearer <token>`. A 401 means the token changed, so read it again.
- **This machine's name:** `GET /api/keys` returns `machine`, and the chat mod publishes it as the shared value `herdr-chat.machine`. Handoffs name machines this way: a `from` of `mac/chat:<key>` was sent by the machine called `mac`.

## Handoffs

| Call | Answer |
|---|---|
| `GET /api/handoffs` | `{handoffs: [...]}`: every handoff running on this machine, plus those closed in the last ten minutes (with `closed` set), so a sidebar that missed the change still closes their tabs |
| `POST /api/handoffs/close {id}` | Posts the signed close. Send it to the engine of the machine that sent the handoff; the handoff's own machine closes it once its turn ends. Answers `{id, to}`, or `{error}` with status 400. |

Each handoff has:

- `key`: the chat's key on its machine; open it with `tab.new {mod: "herdr-chat", props: {key, machine, cwd}}`.
- `id`, `title`, `from`, `cwd`, `kind` (`once`, `review`, `orchestrated` or `standalone`).
- `state`: `open`, `closing` (a close is on its way or waits for the turn to end) or `closed`. The engine alone decides it, so show it as given. Engines from before `state` send only `closed`.
- `status`: `working`, `blocked` or `idle`; `name`, the chat's own title; `result` (`done`, `failed` or null) and the last `report` (`{status, note, at}`).
- `job` and `member`: the board it works on and its name there, when the chat that sent it has a board.

## Boards

`GET /api/board?key=<chat key>` on the chat's machine answers `{job: {id, title, coord, finished, closed}, me, members: [{name, machine, key, handoff, status, result, last_post, read}], posts: [{seq, by, at, tag, body, created}], head}`, or 400 with `{error}` for a chat on no board. Add `since=N`, `seq=N` or `limit=N`. `me` is the chat's own name there, `coordinator` for the chat that started it. Mentions arrive in a chat as a user message starting `Board #N from @author on machine to @names [tag]:`.

Writing in a closed handoff's chat opens the handoff again; opening its chat or reconnecting doesn't.

## History search

Over the chat websocket, after `hello`, send `{type: "history", id, q, filters?: {repo?, backend?: [...]}, limit?}`. The engine answers from its own index of every Claude, Codex and Antigravity chat on that machine (`~/.local/state/herdr-chat/history.db`, `HERDR_CHAT_HISTORY_DB`), so ask each machine you want and merge.

- **Query:** words match in any order, stemmed; `"a phrase"`, `-word` to exclude, and `repo:` (or `in:`), `branch:` and `by:claude|codex|agy`. The last word matches as a prefix unless `q` ends in a space. An empty `q` lists the newest chats.
- **Reply:** `{type: "history", id, ranked: true, total, indexing?, chats}`. Sort merged chats by `score` (bigger is better; all 0 for an empty `q`). `indexing` means the first build after an engine start is still running, so ask again shortly. Engines without `ranked` (also missing from their `hello`) send chats newest first and no scores.
- **Each chat:** `id`, `title`, `alt` (the agent's own title when a handoff's title replaced it), `when`, `cwd`, `repo` (the main checkout's folder, so worktrees group together), `branch`, `backend`; `snippet` with `marks` (`[[start, end], …]` into it) and `field` (`title`, `first` for the first prompt or a handoff's task, `user`, `assistant` or `meta`); `partial` when it has only some of the words; `similar`, how many forks or repeats it stands for; `handoff: {id, from, name?}`; and `key` when a pane owns the chat, so open it with that key rather than resuming a copy. `handoffKey` repeats `key` for closed handoffs, for older history panes.

## Shared values

The chat mod publishes these for other mods to read. Don't write them.

| Key | Holds |
|---|---|
| `herdr-chat.machine` | What herdr-chat calls this computer |
| `herdr-chat:chats` | A map from pane id to the chat in that pane: `key`, `pane`, `machine`, `backend`, `session`, `folder`, `branch`, `title`, `model`, `mode`, `context`, `related`, `tasks`, `todos`, `goal` (a Codex goal), `turnDiff` (the files the latest Codex or Antigravity turn changed). Usage, tasks, PRs, MCP servers and memory stay inside the chat mod: every write here re-renders every mod and every read copies the whole map. A pane not focused since launch may not have published yet. |
| `herdr-chat:panes` | A map from pane id to what its pane header shows: `title`, `folder`, `cwd`, `status` (`working`, `blocked`, `done` or null), `backend`, `asleep` |

Other mods may write these to ask the chat mod for something:

| Key | Asks |
|---|---|
| `herdr-chat:attach` | A queue of `{pane, path, machine, remove, at}`: relate a document to the chat in that pane, or stop relating it |

Commands: `herdr-chat.focus` focuses the chat pane's input.

## What the chat mod uses from herdr-mods

These make a chat richer when herdr-mods is installed. Without them the chat still works.

- `handoffs` (shared): the sidebar's list of every machine's handoffs, each with the pane or handoff that sent it (`parent`, `parentKey`), `fromMachine` (null for this computer) and machine labels. A chat uses it for its handoff cards and its handoff bar.
- `handoffs.tabs` (shared): the tab the sidebar opened each handoff in, `{"<machine>/<key>": {tab, at}}` (machine empty for this computer). A handoff's chat finds its pane there before it has been focused. The sidebar closes that tab once the handoff is closed.
- `spaces-tree.handoff`, with the handoff in the shared value `handoffs.open`: opens a standalone handoff in a space of its own.
- `spaces-tree.companion`, `folder-picker.result`, `files-work:*`, `changes-work:pin` and `machine.colors`: the files and changes views, the folder picker and machine colours.
