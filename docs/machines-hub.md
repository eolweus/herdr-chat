# Machines and the hub

Status: design, nothing built yet.

herdr-chat runs an engine on each machine. Three different jobs need those machines to know about each other, and today they are tangled together in a private dotfiles setup (`herdr-ref`, `board`, `~/.config/agent-board`). This doc separates them, makes the cross-machine part an opt-in hub, and moves the tools into this repo so the public repos work for other people.

## The three jobs

| Job | Today | Proposed | Needs communication? |
|---|---|---|---|
| **Naming**: which machine am I on | `~/.config/agent-board/machine`, else the hostname | The app tells each engine its name | No |
| **Reading** another chat, terminal or doc (`herdr-ref`) | `hc exec` and ssh, Mac → munin only | Local on one machine; through the hub across machines | Only across machines |
| **Messaging**: board handoffs | Signed Markdown files in the Obsidian vault, attachments on munin | One store interface kept by an engine | Only across machines |

### Naming

Machine names are the app's names: "munin" is what the Mac's Herdr app calls that host, and "mac" is the app's own machine. The app is the only place that knows them, so it hands them out.

1. The chat pane already knows which machine each engine is on. It adds `machine` to the `open` message when it connects.
2. The engine sets `HERDR_MACHINE=<name>` in every Claude session's environment, next to `HERDR_CHAT_KEY`.
3. The engine writes the name to `~/.local/state/herdr-chat/machine`, for terminals and tools that aren't Claude sessions.
4. `herdr-ref` and `board` read `$HERDR_MACHINE`, then that file, then fall back to `mac`. They stop reading `~/.config/agent-board/machine`.

### Reading

| Setup | How `herdr-ref <kind> <machine>:<target>` works |
|---|---|
| Target is this machine | Reads locally: `panes.json` and the transcript, `hc read`, or the file. No setup. |
| Target is another machine, no hub | Fails with "set a hub in the Machines tab to read across machines". |
| Target is another machine, hub set | Asks the local engine (`POST /api/read`), which forwards to the hub, which relays to the target's engine. |

### Messaging

A single store interface, implemented by an engine:

| Method | Does |
|---|---|
| `post(msg)` | Adds a handoff; returns its id |
| `reply(id, status, body)` | Adds a reply (`update`, `blocked`, `done`, `failed`) |
| `get(id)` | One handoff with its replies |
| `list(filter)` | Open handoffs, or all of them |
| `watch(since)` | Streams changes after a cursor |
| `put_blob(bytes)` / `get_blob(hash)` | Attachments, addressed by content hash |

Signing (HMAC over the same fields as today), and starting a chat when a handoff for this machine arrives, stay in `board` and the engine on top of the store. The store only keeps things.

## The hub, opt-in

```
 no hub (default)                     hub = munin

  mac engine      munin engine          mac engine ──────┐
  ├ own board     ├ own board                            ▼
  └ local refs    └ local refs          laptop engine ──► munin engine (hub)
                                                         ├ the board
                                                         └ relays reads both ways
```

- **Default: no hub.** Each engine holds its own board, and references read locally. Someone with one machine sets nothing up.
- **With a hub,** every other engine keeps one outgoing WebSocket open to the hub's engine. The hub stores the board and relays read requests over those sockets. The connections are all outgoing, so the Mac doesn't need to accept incoming connections. That closes today's gap where munin can't read anything on the Mac.
- **No ssh between machines.** Workers only need to reach the hub's address, for example over a VPN. They need no account on it and no access to each other. The only ssh is the app's, which Herdr already needs.
- **Every machine keeps a copy of the open handoffs** it posted or received. `board ls` works while the hub is down, posts queue until it's back, and a lost hub can be rebuilt from the workers.

### Two kinds of hub

| | Worker hub | Hub-only node |
|---|---|---|
| What it is | A machine you added to Herdr, whose engine also takes the hub role | A machine that only runs the hub: a Raspberry Pi, a NAS, a small cloud server |
| Installed with | `scripts/install.sh` (as today) | `scripts/install.sh --hub` |
| Runs Claude sessions | Yes | No. No Claude Code login, no Herdr app, no mods, no repos. |
| Added to the app | Already in Herdr's machine list | "Add a hub by address…" with a pairing code (see Machines tab) |
| Opens terminals or chats | Yes | Never; it isn't a Herdr machine |
| Good for | One always-on machine you already have (munin) | A hub that survives worker reinstalls, or when no worker is always on |

A hub-only node is the same engine with sessions switched off (`HERDR_CHAT_ROLE=hub`). It stores the board, relays reads and tracks members, in about 50 MB of memory. It listens on an address the workers can reach (`HERDR_CHAT_HOSTS`). Over WireGuard or Tailscale, plain `ws://` is fine. On the open internet it needs `wss://`.

The hub sees what it relays: transcripts, terminal output and files. On your own machine on your VPN that's fine. For a hub you don't fully trust, workers can encrypt reads to each other with keys exchanged through the app, so the hub only forwards bytes it can't read. That's optional, for later.

### Backends

| Backend | Role | Keep? |
|---|---|---|
| `EngineStore` | The board inside an engine (the hub's, or the local one without a hub) | Yes, the only default |
| `FolderStore` | Today's signed Markdown files in a synced vault folder | Optional, off. Board messages aren't read in Obsidian, so it can go. Obsidian sync stays for shared notes and context. |
| Slack | A mirror on top of the store, never the store | Maybe later |

If Slack ever comes, it posts handoffs to a channel as notifications, and thread replies come back in as board replies. It can't be the store, for three reasons:

- **Rate limits:** about one message per second per channel.
- **Size:** messages cap at about 40k characters, and attachments go through a separate files API.
- **Privacy:** handoffs carry code, transcripts and paths. They would sit under the workspace's retention rules and be visible to its admins.

## Machines tab

| Element | Behaviour |
|---|---|
| **Hub** setting | A picker: "None (this machine only)" (default), then each machine you've added whose engine is reachable on the network, then any hub-only nodes, then "Add a hub by address…". Machines whose engine only listens on 127.0.0.1 are shown greyed out with "set `HERDR_CHAT_HOSTS` there first". |
| **Add a hub by address…** | Asks for the address (`ws://pi.vpn:7777`). The hub prints a six-digit pairing code in its log, and on its console when installed. Typing the code gives the app the hub's join token. A hub-only node then gets its own row marked "hub only". |
| Changing it | Opens a confirmation where you type the new hub's name. The dialog shows how many handoffs are open and what happens to them. |
| Open handoffs on change | Two choices: **Copy to the new hub** (recommended) or **Leave on the old hub until closed**. Copying keeps one place to look, and no engine has to stay connected to two hubs. The old hub keeps its copies read-only, marked "moved to X". Leaving them is for when the old hub is going away soon anyway. |
| Per-machine status | Each machine row shows "connected to hub", "not connected" or "is the hub", with a last-seen time from its socket's heartbeat. |
| A machine offline during a move | When it comes back it still points at the old hub. The old hub answers "moved to X" and it follows. If the old hub is gone too, the app updates it the next time it connects to that machine. |

### Graph view

A **List / Graph** toggle at the top of the Machines tab. The graph shows the setup at a glance:

| Part | Drawn as |
|---|---|
| Hub | In the middle, a larger box. A hub-only node has a "hub only" label. |
| Workers | Around it in a circle, each a box with name, number of open chats, and last-seen time |
| This Mac (the app) | Marked "this computer", and linked to every machine it reaches over ssh with a thin grey line |
| Hub connections | Solid line when connected, dashed when the heartbeat is late (over 30 s), and grey with "last seen 2 h ago" when offline |
| Activity | A small count on each line of the reads relayed and handoffs passed in the last hour |
| No hub | Every machine standing alone, with a "Set a hub" button in the middle |

The graph view has a **side pane** on the right, and the graph stays visible on the left. Clicking a node selects it, outlined in the accent colour, and the pane shows that node. Nothing selected shows the whole setup. The pane is the same content as the list view's machine row, so the list stays for when you want every machine at once.

| Selected | Side pane shows |
|---|---|
| Nothing | Hub setting (the picker), machine count, connected/offline counts, open handoffs on the board |
| A worker | Today's machine page for it: CPU, memory, swap and disk gauges, busiest processes, its Claude sessions with **Show**, listening ports, its colour. Plus its hub connection: status, last-seen time, reads and handoffs in the last hour, and **Make this the hub**. |
| The hub | Hub role (worker hub or hub only), address, uptime, connected members, open handoffs with their sender and receiver, **Change hub…**. A worker hub also shows its machine page. |
| A hub-only node that isn't the hub | Address, reachable or not, **Make this the hub**, **Remove** |
| This Mac | Its machine page, and which machines it reaches over ssh |

Escape or clicking empty space clears the selection. The pane is resizable, about 360 px by default, and the graph re-centres in what's left. The selection survives a refresh, so stats ticking every few seconds don't reset it.

Mods can't draw lines directly: there's no canvas, and `svg()` takes a file. So the tab writes the lines as an SVG file into the mod's data folder, regenerated whenever the layout or a status changes, and shows it behind absolutely positioned machine boxes. Up to about 12 machines fit on one ring. More than that is unlikely for one person.

## Engine API

Existing endpoints stay as they are (`/api/handoff`, `/api/handoffs`, `/api/pending`, `/api/prompt`, `/api/result`, `/api/answer`, `/api/close`, `/api/adopt`, `/api/related`, `/api/show`, `/api/status`).

| New | Who calls it | Does |
|---|---|---|
| `POST /api/read` `{kind, machine, target, opts}` | `herdr-ref`, on the local engine | Reads locally or forwards to the hub |
| `GET /api/board`, `POST /api/board/post`, `/reply`, `GET /api/board/:id`, `/watch` | `board`, on the local engine | The store interface; the local engine forwards to the hub when one is set |
| `PUT` / `GET /api/blob/:hash` | `board` | Attachments |
| WebSocket `/hub` | Member engines, on the hub | Membership, heartbeats, relayed reads, board changes |
| `GET /api/hub` | The Machines tab | Hub setting, each member's status and last-seen time, and activity counts for the graph |
| `POST /api/hub/pair` `{code}` | The app, on a hub-only node | Trades the pairing code for the join token, once |
| `POST /api/hub/set` `{url, token}` | The app, on each worker, over the chat connection | Points the worker at a hub, or at none |

### Tokens

| Token | Where | Used for |
|---|---|---|
| Engine token | `~/.config/herdr-chat/token`, one per machine (exists today) | Local clients: the mod, `herdr-ref`, `board` |
| Hub join token | Made by the hub. The app gets it through the chat connection it already has to a worker hub, or through the pairing code for a hub-only node, and sends it to each worker over its chat connection. | A member engine's `/hub` socket |
| Board signing key | `~/.config/herdr-chat/board-key` (today `~/.config/agent-board/key`). The app sends it to the workers the same way. A hub-only node never gets it, so it can't sign handoffs. | Signing handoffs, so a relay can't forge them |

Read requests through the hub carry the asking engine's machine name. The target engine answers only `herdr-ref`-style reads (transcript, terminal, file under the user's home) and never runs commands.

## Moving the tools into herdr-chat

| Today | Becomes |
|---|---|
| `~/dotfiles/bin/herdr-ref` | `herdr-chat/bin/herdr-ref` |
| `~/dotfiles/bin/board` (and `agent-board/projects.yaml`) | `herdr-chat/bin/board`, with `projects.yaml` moving to `~/.config/herdr-chat/` |
| References say `~/dotfiles/bin/herdr-ref` | References say `herdr-ref` |

`scripts/install.sh` links `bin/*` into `~/.local/bin` and warns if that's not on `PATH`. Old references that still say `~/dotfiles/bin/herdr-ref` keep working while the dotfiles copy exists. The pill matching already accepts any path ending in `herdr-ref`.

## Migration from today's setup

1. Install the new `herdr-ref` and `board` from herdr-chat on the Mac and munin, then remove the dotfiles copies. Dotfiles keeps a symlink until old references age out.
2. Engines start writing `~/.local/state/herdr-chat/machine`; `~/.config/agent-board/` is no longer read.
3. Set the hub to munin in the Machines tab. With no hub set, each machine keeps working on its own, so nothing breaks before this step.
4. One-time import: `board import <vault board folder>` verifies each message's signature and posts it into the hub's store, keeping ids. Closed handoffs go to the archive.
5. Stop writing to the vault folder. Leave it in place, read-only, until you're satisfied, then delete it.
6. Copy `~/.config/agent-board/key` to `~/.config/herdr-chat/board-key`, so old signatures still verify.

## Open questions

- Where does the hub keep the board: one JSON file per handoff, or SQLite? Bun has SQLite built in, and the board is small.
- How long do the workers' copies of open handoffs stay after a handoff closes?
- Should a hub-only node ship as a Docker image too, or only `install.sh --hub`?
- Should reads relayed through the hub be limited to the user's home, or to the folders open in Herdr?
- Does the Antigravity backend take part (naming, reading its transcripts), or only Claude chats?
- Can people other than you join a hub? Today everything assumes one person.

## Build order

| # | Step | Why first |
|---|---|---|
| 1 | Naming: `machine` in `open`, `HERDR_MACHINE`, the state file, `herdr-ref` reads them | Makes the public repos work for other people |
| 2 | Move `herdr-ref` into `bin/`, `install.sh` puts it on `PATH`, references say `herdr-ref` | Same; today every reference points into a private repo |
| 3 | `POST /api/read` with local reads only | Same entry point before the hub exists |
| 4 | Hub socket, membership, heartbeats, Machines tab status | The connection everything else rides on |
| 4b | Hub-only mode (`HERDR_CHAT_ROLE=hub`, `install.sh --hub`), pairing code, "Add a hub by address…" | So a dedicated hub works from the start, not as an afterthought |
| 5 | Relayed reads through the hub | Fixes munin reading the Mac |
| 6 | Store interface and `EngineStore`; move `board` into `bin/` on top of it | The board without the vault |
| 7 | Hub picker with the typed confirmation and copying handoffs, workers' local copies, the "moved to X" redirect | Changing the hub safely, even when the old one is gone |
| 7b | Graph view with the side pane, reusing the machine page | Once there's real status to show |
| 8 | Import from the vault folder, then retire `FolderStore` | Migration |
| 9 | Slack mirror | Only if wanted |
