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
4. `herdr-ref` and `board` read `$HERDR_MACHINE`, then that file, then `~/.config/agent-board/machine` until the migration is done, then fall back to `mac`.

### Reading

| Setup | How `herdr-ref <kind> <machine>:<target>` works |
|---|---|
| Target is this machine | Chats through the local engine's `POST /api/read`, whatever backend they ran on; terminals with `hc read`; files directly. No setup. |
| Target is another machine, no hub | Fails with "set a hub in the Machines tab to read across machines". |
| Target is another machine, hub set | Asks the local engine (`POST /api/read`), which forwards to the hub, which relays to the target's engine. |

### Messaging

Each engine keeps the messages it sent or received in SQLite (`~/.local/state/herdr-chat/board.db`). `board` talks to the local engine:

| Endpoint | Does |
|---|---|
| `POST /api/board/post` | Adds a handoff, reply or close, signs it with the machine key and sends it; returns it |
| `GET /api/board/get?id=` | One message with this machine's state for it, and where its attachments are |
| `GET /api/board/list[?all=1 \| ?re=<id>]` | Open messages, all of them, or the replies to one |
| `GET /api/board/inbox` | Messages for this machine that are ready to start |
| `POST /api/board/set` | `board listen` records what it did: running, its pane, closed. It can't touch approval or screening. |
| `POST /api/board/approve` | Approve or reject a held handoff (the Needs you inbox) |
| `POST /api/board/import` | One-time copy of the old vault board's open messages |

- **Sending:** the message goes to the recipient's engine as an encrypted envelope through the hub. The sender's engine retries every 20 seconds until the recipient confirms it, so nothing is lost while either end or the hub is down, and the hub stores nothing.
- **Arrival:** the recipient checks the signature against the member list, refuses replies from any machine but the one the handoff went to, and closes from any machine but the sender. Then it fetches the attachments and decides whether the handoff starts or waits for approval (see [Handoffs](#handoffs)).
- **Attachments:** up to 200 MB each, pulled from the sender in 2 MB pieces and checked against their SHA-256. A sender only serves a file to the machine it sent it to.
- **Launching** stays in `board listen`, which polls `/api/board/inbox` and starts chats, worktrees and bundles as before.
- **Cleanup:** finished messages are deleted after 14 days; open long-lived handoffs stay until closed.

## Chat backends

herdr-chat is model-agnostic. Claude runs through the Agent SDK, Antigravity through ACP (`agy acp`), and ChatGPT through Codex's ACP adapter (`codex-acp`). Antigravity and Codex share the ACP plumbing (`acp.ts`, `acp-feed.ts`, `acp-session.ts`); what differs between them is one `AcpKind` each. Everything in this doc (references, the hub, handoffs, security) talks to the engine, never to a backend, so a new backend gets all of it by meeting one contract.

### The contract

| Every backend must | Claude | Antigravity | ChatGPT (Codex) |
|---|---|---|---|
| Start and resume a chat with a folder and environment | Agent SDK | ACP | ACP: an installed `codex-acp`, else `bun x @agentclientprotocol/codex-acp@2.15.0`, pinned (or `HERDR_CHAT_CODEX_ACP`); `session/new`, `session/load` the first time, `session/resume` after |
| Stream the chat as the engine's items | yes | yes | yes; its tool calls come as argv (`bash -lc …`) and its output as a JSON string, both mapped like agy's |
| `read(session)`: a past chat as items, without keeping anything running | transcript files, no CLI | `session/load`, then exit | `session/load`, then exit; works even when Codex isn't signed in |
| `past(folder)` and `grep(text)`: list and search its chats | yes | yes | `past`: `session/list`, filtered by folder, paged by `nextCursor`. `grep`: `session/list` has no text search, so the engine searches the user and agent messages in Codex's rollout files (`~/.codex/sessions`) |
| Route every tool permission request through the engine | `canUseTool` | `request_permission` | `request_permission` |
| Take an opening note (moved machines, started by a handoff from X) | yes | yes | yes |

Codex's approval presets show as the nearest Claude Code modes: Read Only as Manual, Default (workspace edits and sandboxed commands) as Accept edits, Full Access as Bypass permissions. A handoff that asks for auto mode gets Default. Its models and reasoning levels come from `codex-acp`, and before the first Codex chat from the Codex CLI's `models_cache.json`. When Codex isn't signed in, a turn ends with Codex's error and "Run `codex login` on <machine>".

### Capabilities

Each backend declares what else it has in `engine/src/caps.ts`. Every chat's state carries its backend's set as `caps`, and `GET /api/agents` lists each backend with its name, whether this machine can run it, and its set. The pane shows a feature only when the chat's backend has it.

| Capability | Claude | Antigravity | Codex |
|---|---|---|---|
| `autoChecks`: auto mode's per-action classifier | yes | no | no |
| `elicitation`: MCP servers asking for input | yes | no | no |
| `rewind`: forks, rewinding a chat and its files | yes | no | no |
| `compaction` | yes | `/compact` | `/compact` |
| `side`: `/btw` side chats | yes | no | no |
| `images` | yes | yes | yes |
| `thinking`: thinking levels | yes | `thought_level` | `reasoning_effort` |
| `limits`: plan usage limits | yes | `agy -p /usage` | no |
| `webSearch` | yes | yes (browser agent) | yes (Codex's web search) |
| `mcp`: managing MCP servers from the pane | yes | no | no |
| `remote`: Remote Control | yes | per machine | no |
| `move`: `/move` to another machine | yes | no | no |
| `worktree`: start in a new worktree | yes | no | no |
| `stopTool`: stop one shell command | yes | no | no |
| `ultracode` | yes | no | no |

A handoff can name its backend (`board post --backend claude|agy|codex`, a signed field of the message, shown on the approval card); one the receiving machine can't run falls back to its default, Claude. Asking for a backend by capability ("needs per-action checks") isn't built yet.

### Finding any chat

The engine keeps a session index, `~/.local/state/herdr-chat/sessions.json`: each session id with its backend, folder and pane key. It's filled whenever a chat gets a session, and whenever a backend's `past()` or `grep()` turns one up. A reference names a pane key or a session id, and the index says which backend can read it, so `herdr-ref chat` and the history search work for every model, open or closed, opened in Herdr or not. Where the transcript lives (Claude's JSONL, Antigravity's SQLite, Codex's files) stays the backend's business.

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
- **With a hub,** every other engine keeps one outgoing WebSocket open to the hub's engine. The hub relays handoffs and read requests over those sockets. The connections are all outgoing, so the Mac doesn't need to accept incoming connections. That closes today's gap where munin can't read anything on the Mac.
- **No ssh between machines.** Workers only need to reach the hub's address, for example over a VPN. They need no account on it and no access to each other. The only ssh is the app's, which Herdr already needs.
- **Every machine keeps the handoffs** it posted or received. `board ls` works while the hub is down, posts queue until it's back, and the hub holds nothing that would need rebuilding.

### Two kinds of hub

Only the worker hub is built so far. The hub-only node, `install.sh --hub` and the pairing code are still a design (step 4b).

| | Worker hub | Hub-only node |
|---|---|---|
| What it is | A machine you added to Herdr, whose engine also takes the hub role | A machine that only runs the hub: a Raspberry Pi, a NAS, a small cloud server |
| Installed with | `scripts/install.sh` (as today) | `scripts/install.sh --hub` |
| Runs Claude sessions | Yes | No. No Claude Code login, no Herdr app, no mods, no repos. |
| Added to the app | Already in Herdr's machine list | "Add a hub by address…" with a pairing code (see Machines tab) |
| Opens terminals or chats | Yes | Never; it isn't a Herdr machine |
| Good for | One always-on machine you already have (munin) | A hub that survives worker reinstalls, or when no worker is always on |

A hub-only node is the same engine with sessions switched off (`HERDR_CHAT_ROLE=hub`). It relays handoffs and reads and tracks members, in about 50 MB of memory. It listens on an address the workers can reach (`HERDR_CHAT_HOSTS`). Over WireGuard or Tailscale, plain `ws://` is fine. On the open internet it needs `wss://`.

Reads and handoffs are encrypted between the two workers, so the hub forwards bytes it can't read. This is on by default for a hub-only node and optional for a worker hub, which already holds its own chats and files. See [Security](#security).

### Backends

| Backend | Role | Keep? |
|---|---|---|
| `EngineStore` | Each engine's own messages, sent between engines through the hub | Yes, the only default |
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
| **Add a hub by address…** | Asks for the address (`ws://pi.vpn:7777`). The hub prints a six-digit pairing code in its log, and on its console when installed. Typing the code lets the app send the hub its first member list, which pins the app key there; from then on the hub takes only lists signed by it. A hub-only node then gets its own row marked "hub only". |
| Changing it | Opens a confirmation in the side pane where you type the new hub's name. The hub goes into the signed member list (`hub: {machine, url}`, or `null` for none), so every machine follows the app's choice and nothing on the network can redirect one. `herdr-hub use <machine>` does the same from a terminal. |
| Open handoffs on change | Nothing to copy: the hub stores nothing. Each engine keeps its own messages, and unconfirmed ones go out again through the new hub on the next retry. |
| **Screening model** | Chips under the hub setting: the model that screens incoming handoffs and, for backends without their own checks, permission requests. Haiku by default. Kept in the member list's `screen`, so it's pushed to every machine with it (`herdr-members screen <model>`). |
| Per-machine status | Each machine shows "connected to the hub", "not connected" or "the hub", with a last-seen time from its socket's heartbeat. |
| A machine offline during a move | When it comes back it still points at the old hub. The old hub answers with the newer signed list, which the machine checks against its pinned app key and follows (`moved`, close code 4005). A new hub hands its list to every member that joins, too. If the old hub is gone, the Machines tab pushes the list to any reachable machine holding an older one, every two minutes (`herdr-members push`). |

The app's choices live in `~/.config/herdr-chat/setup.json` on the Mac: the hub, the screening model and the isolated machines. `herdr-members sync` signs them into the list. A list without a `hub` key leaves each machine's own `hub.json` in charge, which is how setups from before this keep working.

### Graph view

A **List / Graph** toggle at the top of the Machines tab. The graph shows the setup at a glance:

| Part | Drawn as |
|---|---|
| Hub | In the middle, a larger box. A hub-only node has a "hub only" label. |
| Workers | Around it in a circle, each a box with name, number of open chats, and last-seen time |
| This Mac (the app) | Marked "this computer", and linked to every machine it reaches over ssh with a thin grey line |
| Hub connections | Solid line when connected, dashed when the heartbeat is late (missed for up to 5 min), and grey with "last seen 2 h ago" when offline |
| Activity | A small count on each line of the reads and board messages relayed in the last hour, to or from that machine |
| No hub | Every machine standing alone, with a "Set a hub" button in the middle |

The graph view has a **side pane** on the right, and the graph stays visible on the left. Clicking a node selects it, outlined in the accent colour, and the pane shows that node. Nothing selected shows the whole setup. The pane is the same content as the list view's machine row, so the list stays for when you want every machine at once.

| Selected | Side pane shows |
|---|---|
| Nothing | Hub setting (the picker), machine count, connected/offline counts, open handoffs on the board |
| A worker | Today's machine page for it: CPU, memory, swap and disk gauges, busiest processes, its Claude sessions with **Show**, listening ports, its colour. Plus its hub connection: status, last-seen time, reads and handoffs in the last hour, and **Make this the hub**. |
| The hub | Hub role (worker hub or hub only), address, uptime, connected members, open handoffs with their sender and receiver, **Change hub…**. A worker hub also shows its machine page. |
| A hub-only node that isn't the hub | Address, reachable or not, **Make this the hub**, **Remove** |
| This Mac | Its machine page, and which machines it reaches over ssh |

Clicking empty space clears the selection. The pane is 360 px wide, and the graph centres in what's left. The selection survives a refresh, so stats ticking every few seconds don't reset it.

The worker pane also edits who may read that machine: kinds as chips and folders as a list, per member, through `herdr-members policy`.

Mods can't draw lines directly: there's no canvas, and `svg()` tints a file as an icon. So the tab writes the lines as a full-colour SVG into `data/machines/` in the app's folder, named by its content so `image()` never shows a stale copy, and draws machine boxes and line labels over it. Up to about 12 machines fit on one ring. More than that is unlikely for one person.

## Engine API

Existing endpoints stay as they are (`/api/handoff`, `/api/handoffs`, `/api/pending`, `/api/prompt`, `/api/result`, `/api/answer`, `/api/close`, `/api/adopt`, `/api/related`, `/api/show`, `/api/status`).

| New | Who calls it | Does |
|---|---|---|
| `POST /api/read` `{kind, machine, target, opts}` | `herdr-ref`, on the local engine | Reads a chat through its backend, by pane key or session id; later forwards to the hub |
| `GET /api/keys` | `herdr-members`, through the app | This machine's name, public keys and their kind (`file`, `secure-enclave` or `tpm`) |
| `POST /api/keys/hardware` | `herdr-members hardware`, through the app | Makes this machine's hardware key if it has none, and returns it like `/api/keys` |
| `POST /api/members/sign` `{members}` | `herdr-members`, on the Mac's engine only | Signs the member list with the app key |
| `POST /api/members/set` `{list}` | `herdr-members`, on each engine | Verifies and stores the signed member list |
| `GET /api/board`, `POST /api/board/post`, `/reply`, `GET /api/board/:id`, `/watch` | `board`, on the local engine | The store interface; the local engine forwards to the hub when one is set |
| `PUT` / `GET /api/blob/:hash` | `board` | Attachments |
| WebSocket `/hub` | Member engines, on the hub | The hub sends a challenge, the member signs it with its machine key, and the hub checks it against the member list. Then heartbeats every 10 s, presence, and envelopes: each signed by its sender and encrypted to its receiver with a fresh key of the receiver's kind (X25519 or P-256), refused when stale (over 5 min) or repeated. |
| `GET /api/hub` | The Machines tab | Hub setting (`chosen`, from the member list), each member's status and last-seen time, activity counts, warnings and paused senders |
| `POST /api/hub/clear` `{machine}` | The Machines tab, on the hub | Clears a machine's warnings and lets a paused sender send again |
| `POST /api/hub/pair` `{code}` | The app, on a hub-only node | Trades the pairing code for the right to send it its first member list, once |
| `POST /api/hub/set` `{url}` or `{serve: true}` | Setups whose member list doesn't name a hub | Points a worker at a hub, makes an engine the hub, or (empty) neither. Refused once the list names the hub. |
| `POST /api/hub/ping` `{to}` | `herdr-hub ping` | A signed, encrypted round trip to another member |

### Tokens

| Token | Where | Used for |
|---|---|---|
| Engine token | `~/.config/herdr-chat/token`, one per machine (exists today) | Local clients: the mod, `herdr-ref`, `board` |
| App key | On the Mac only. Best: a P-384 key (Secretive's default; P-256 works too) in the Secure Enclave through Secretive, which the Mac's engine signs with via `ssh-keygen -Y sign` and Secretive's agent, asking for Touch ID; the private key never leaves the chip. Without Secretive: Ed25519 in the Keychain. Only the Mac's engine signs, since it alone listens on 127.0.0.1 only; mods can't sign, so the app asks it. Switching keys is `herdr-members repin`. | Signing the member list, which only changes when machines are added, removed or isolated, or the screening model changes. Handoffs and reads use machine keys and never ask for Touch ID. |
| Pinned app key | `~/.config/herdr-chat/app-key.pub` on each machine, pinned the first time a list arrives through the app's own connection | Verifying member lists; a list signed by any other key is refused |
| Machine keys | Ed25519 for signing and X25519 for encryption, in `~/.config/herdr-chat/machine-key.json` (mode 600), made on each machine; or P-256 for both in the Secure Enclave or TPM, after `herdr-members hardware` (see [Hardware-backed machine keys](#hardware-backed-machine-keys)). The private halves never leave the machine; the app collects the public halves with `herdr-members sync`. | Signing handoffs, replies and read requests; encryption between workers |
| Member list | Signed by the app key, pushed to every engine and the hub | Who is a member, their public keys, their read and handoff policies |

There is no shared board key and no hub token: members prove who they are to the hub with their machine keys, so a stolen secret lets the thief act only as the one machine it came from, and taking a machine off the member list cuts it off.

Read requests through the hub are signed by the asking machine. The target engine answers only `herdr-ref`-style reads (transcript, terminal, file), only within its read policy, and never runs commands.

## Security

The aims, in order:

1. **Nothing can run anything on the Mac without you approving it there.**
2. A compromised machine can only act as itself, only do what the others allow it, and can be cut off with one click.
3. The process isn't slowed down: handoffs between workers start and run exactly as they do today.

### The Mac

| Path in | Rule |
|---|---|
| Network | The Mac's engine listens on 127.0.0.1 only. Its hub socket is outgoing. Nothing on the network can connect to it. |
| Handoffs to the Mac | Always wait for approval in the app, showing the sender, the full text, the folder and every attachment. No setting, policy or member can turn this off. If the app is closed, they wait. |
| Messages over the hub socket | The Mac's engine accepts only replies, read requests and handoffs for approval. There is no message type that runs a command, starts a session or changes config. |
| Reads of the Mac | Off by default. When allowed, the engine returns text and never executes anything to produce it. |
| Code and config | Flow only out of the Mac (`sync.sh`, `/restart-engine`), never in. |
| ssh | Only from the Mac to the workers. No worker gets a key that reaches the Mac. |
| Text from other machines | The one indirect path: a Mac chat that reads a munin transcript, doc or reply with `herdr-ref` could be talked into something by text planted there. Content from another machine is wrapped and labelled with its source when given to a Mac chat, and the chat's own permission mode and auto-mode checks still apply. This is the residual risk, and the reason Mac chats never run with permissions skipped. |

### Root of trust

| Principle | How |
|---|---|
| The Mac running the app is the only authority | It already has ssh to every machine. Its app key signs the member list. A hub or a worker can't add a member. |
| One key per machine, made on that machine | Every handoff, reply and read request is signed by the sender's own key and checked against the member list. |
| The hub is a relay, not a member | A hub-only node has its socket but no machine key. It can drop or delay messages, but not read or forge them. |
| Code only flows from the Mac | `sync.sh` and `/restart-engine`. Engines never take code or config from another engine or from the hub. |

### Handoffs

| Rule | Default |
|---|---|
| **Handoffs to the Mac** | Always wait for approval in the app (see [The Mac](#the-mac)), with Approve and Reject. An engine that listens on 127.0.0.1 only is treated as the Mac's (or set `HERDR_CHAT_APPROVE_HANDOFFS=1`). Rejecting answers the sender with `failed`. |
| **Handoffs between other machines** | Start right away, as today, from any member the receiving machine accepts handoffs from. The chat's opening note names the machine it came from. |
| **Screening** | On arrival, the receiving engine asks the screening model (Haiku by default; set in the Machines tab, any backend's small model) whether the handoff looks like an attack: exfiltrating secrets, touching credentials, disabling checks, spreading to other machines. A flag holds the handoff for approval in the app. No flag means nothing changes. The check can only hold a handoff, never clear one, because whoever wrote the handoff also wrote what the checker reads. If the screen can't run, the handoff is held too. The model is the member list's `screen` field until the Machines tab sets it. |
| **Hop limit** | Every handoff carries a hop count. A chat started by a handoff can post further handoffs up to a depth of 2; past that they wait for approval. Replies don't count. This stops a compromised machine from chaining through every machine on its own. |
| **Approvals** | All go to the Mac app, whichever machine the handoff was for. One place to look. |
| **Backends without per-action checks** | Antigravity and Codex lack auto mode's classifier. For handoff chats on them, the engine checks each permission request with the screening model instead, so they don't fall back to asking for everything. The screen sees the exact command or request (not the agent's title for it), the sender and the folder, between random markers, and never the handoff's text. Only a plain OK lets the action run, once; a flag, an unclear answer, a request too long to read in full or a screen that can't run asks the person, with the reason on the card. Chats in Manual or Plan mode aren't screened: they ask for everything, as unsigned handoffs do. What the agent runs without asking (Codex's sandboxed commands in its workspace, agy's own auto mode) never reaches the engine, so it isn't screened either. |
| **Handoffs to the Mac and other backends** | Always run on Claude, whatever backend the handoff names, so auto mode's checks see every action after you approve it. The screen never allows anything on the Mac. |

### Where a handoff opens

`board post --space <id>` names the space its chat opens in, taking the id from a space reference ("Copy reference" on a space: `Herdr space "…" (munin · ~/x · sp…)`). The id is signed into the handoff and checked on arrival. When the chat starts, the app's sidebar opens it as a tab in that space, once, if the space is on the machine the chat runs on. Otherwise it stays where it is today: in the inbox until you open it.

### Reads

Each machine has a read policy per member, kept in the signed member list: which kinds (chats, terminals, docs) and which folders, checked after resolving symlinks. A chat counts as being in the folder it ran in. Terminals can show anything, so they're only served to readers allowed all of `~`. Reads of the Mac are off by default; other machines let every member read all of `~` until a policy names who may. Keys, tokens, `.env` files, `~/.ssh` and other credential stores are never served, whatever the policy says. Reads are limited to 60 a minute per reader and logged on the machine being read, in `~/.local/state/herdr-chat/audit.jsonl`. Until the side pane exists, `herdr-members policy` edits the policies.

### The hub

| Threat | Limit |
|---|---|
| Snooping | Encrypted between workers; the hub sees only who talks to whom, when, and how much |
| Forging a member | It has no machine key, and members check signatures against the app-signed list |
| Replaying or reordering | Messages carry ids and timestamps; receivers drop repeats and stale ones |
| Dropping | Can't be prevented, only noticed: senders track acknowledgements, and the graph marks lines with unacknowledged messages |

The hub also watches the metadata with fixed rules, no model. It has no model on purpose: that would put an API key on the hub, and content checks belong on the machine that can decrypt the message.

| Rule | Does |
|---|---|
| Burst: over 60 reads and board messages from one sender in 5 minutes | Warns and **pauses** the sender: the hub passes on nothing but its replies until you clear it in the side pane (`POST /api/hub/clear` on the hub) |
| A pair of machines that has never talked before | Warns. The first hour after a hub starts keeping pairs is learning and stays quiet. |
| A→B→C: a board message out of B within 10 minutes of one into it, to a third machine | Warns |
| Five refused joins for one name in 10 minutes | Warns |

Pauses are kept in `~/.local/state/herdr-chat/hub-paused.json` on the hub, so restarting it doesn't lift them; a new hub starts with none. Warnings show as a red count on the node and in the side pane, and are appended to `~/.local/state/herdr-chat/hub-warnings.jsonl` on the hub. Counts only include messages the hub actually passed on, so a sender retrying against an offline machine doesn't trip the burst rule. Reads outside the usual folders and refusals happen inside encrypted envelopes, so the hub can't see them; the machine being read logs them in its audit log.

### When a machine is compromised

- **Isolate** in the graph's side pane (or `herdr-members isolate <machine>`): takes the machine off the member list and keeps it off at every sync. The app pushes a new member list, the hub drops the socket, and every other machine stops accepting its handoffs and reads. **Let back on** (`herdr-members restore`) undoes it. The hub itself can't be isolated; move the hub first.
- **Audit log** on every machine: every relayed read and handoff, with sender, kind and whether it was allowed. Refusals show as the warning badge.
- **Afterwards:** everything it sent is still verifiable as coming from it, so its past handoffs can be listed and reviewed.

### Hardware-backed machine keys

A machine key in a file can be copied by anything that reads it, and the copy works from anywhere. A key in hardware can only be used on that machine while it runs, never copied off.

| Machine | Where the key goes | Helper |
|---|---|---|
| Mac | The Secure Enclave, made without Touch ID or any other access control, so it signs and decrypts silently. `~/.config/herdr-chat/machine-key.se` (600) holds the enclave's wrapped keys, which only this Mac's enclave can use. | `herdr-se`, a small Swift CLI (`helpers/herdr-se/main.swift`) that `install.sh` builds with `swiftc` next to its source, as `helpers/herdr-se/herdr-se`. An ad-hoc-signed build can use the enclave; no entitlement or Keychain is needed. |
| Linux with a TPM 2.0 | The TPM, with no PIN: the keys are wrapped by the owner hierarchy's standard ECC primary, which the TPM makes again from its seed when needed, in `~/.config/herdr-chat/machine-key.tpm/` (700). The loaded keys are cached there as saved contexts and loaded again after the TPM restarts. No persistent handles, so nothing else in the `tss` group can use the key without these files. | `helpers/herdr-tpm`, a script around `tpm2-tools` (`tpm2_sign`, `tpm2_ecdhzgen`); the user needs `/dev/tpmrm0`, so the `tss` group. |
| VM | A virtual TPM (`swtpm` in KVM/QEMU, "TPM State" in Proxmox, the cloud providers' vTPMs), as for Linux. It protects against anything inside the VM, not against root on the host, which can read the vTPM's state. munin has one. | As for Linux |
| No hardware | The file, as today | None |

Secure Enclaves and TPMs do P-256, not Ed25519 or X25519, so a hardware key is P-256: ECDSA (SHA-256, DER signatures) for signing, ECDH for encryption. A member list entry's kind comes from its keys (an Ed25519 key with an X25519 one, or two P-256 keys), and engines handle both: verifying picks the algorithm from the key, and sealing to a P-256 machine uses an ephemeral P-256 key, with the same HKDF and AES-GCM envelope. Every engine must run this version before any machine moves; older engines can't seal to a P-256 machine.

**Moving a machine.** On the Mac, `herdr-members hardware <machine>` (this Mac when no machine is named) asks that machine's engine to make its hardware key, then syncs, which publishes it. Or start an engine with `HERDR_CHAT_HARDWARE_KEYS=1` and run `herdr-members sync`. Machines move one at a time, and a list can mix both kinds. Nothing breaks mid-move: once made, the hardware key is what `/api/keys` publishes, but the engine signs with its file key until the member list it holds names the hardware key; envelopes open with whichever box key matches their ephemeral key's kind. When the engine takes a list naming its hardware key, it deletes the file key. A machine that missed the sync verifies the new key once it takes the list, from `herdr-members push` or when it next joins the hub. Moving back to a file key: delete `machine-key.se` or `machine-key.tpm`, restart the engine, and sync.

**Speed.** Signing, sealing and opening are async, and the helpers run as child processes, so the engine never waits on them. Measured per operation, spawn included: on an M2 Pro's Secure Enclave, about 11 ms to sign and 11 ms for ECDH; on munin's vTPM, about 88 ms to sign and 62 ms for ECDH (persistent handles would save about 25 ms a signature), and ~0.4 s once after the TPM restarts, to load the keys again. A hub ping between a Secure Enclave Mac and a TPM munin, two signatures and two ECDHs, takes about 200 ms.

### What this can't protect

- **Machine keys still in files.** Anything that reads one can act as that machine from anywhere until it's isolated. Hardware keys narrow this to while the machine is running: a process running as you there can still have the helper sign and decrypt, since no PIN or Touch ID is asked, but a copy of the key files is useless anywhere else. On a VM, root on the host can read the vTPM's state.
- **Chats on the Mac.** Approving uses the same engine token any Mac process can read, and a Mac chat can post handoffs to the Mac itself. A Mac chat talked into it could approve a held handoff, so the gate holds as long as Mac chats don't follow planted text, which is what auto mode's checks are for.
- **A chat's whole transcript.** A chat counts as being in the folder it ran in, but its transcript can quote files it read elsewhere.
- **The Mac itself.** It has ssh to everything and signs the member list. Keep it the best-protected machine.
- **What's already on a compromised machine:** its repos, credentials and sessions. This design stops the spread, not the first breach.
- **Credentials on workers.** A worker that takes handoffs and holds production credentials is a risk no hub design fixes. Keep those credentials off it, or behind approval.

## Moving the tools into herdr-chat

| Today | Becomes |
|---|---|
| `~/dotfiles/bin/herdr-ref` | `herdr-chat/bin/herdr-ref` |
| `~/dotfiles/bin/board` (and `agent-board/projects.yaml`) | `herdr-chat/bin/board`, with `projects.yaml` moving to `~/.config/herdr-chat/` |
| References say `~/dotfiles/bin/herdr-ref` | References say `herdr-ref` |

`scripts/install.sh` links `bin/*` into `$HERDR_CHAT_BIN` (`~/.local/bin` unless set) and warns if that's not on `PATH`. Old references that still say `~/dotfiles/bin/herdr-ref` keep working while the dotfiles copy exists. The pill matching already accepts any path ending in `herdr-ref`.

## Migration from today's setup

1. Install the new `herdr-ref` and `board` from herdr-chat on the Mac and munin, then remove the dotfiles copies. Dotfiles keeps a symlink until old references age out.
2. Engines start writing `~/.local/state/herdr-chat/machine`; `~/.config/agent-board/` is no longer read.
3. Set the hub to munin in the Machines tab. With no hub set, each machine keeps working on its own, so nothing breaks before this step.
4. One-time import: `board import <vault board folder>` verifies each message's signature and posts it into the hub's store, keeping ids. Closed handoffs go to the archive.
5. Stop writing to the vault folder. Leave it in place, read-only, until you're satisfied, then delete it.
6. Keep `~/.config/agent-board/key` on the Mac only, to verify the imported messages' old signatures. New messages are signed with machine keys, and the shared key is deleted from the workers.

## Decisions

| Question | Decision |
|---|---|
| Where the board lives | Each engine keeps its own messages in SQLite, built into Bun; the hub stores nothing |
| Hop limit | 2; a per-machine setting later if needed |
| Screening model | Haiku by default, chosen in the Machines tab |
| Encryption between workers | An X25519 key per machine next to its signing key, public halves in the member list, Bun's built-in crypto |
| Read scope | The per-member read policies (see Reads) |
| Antigravity and ChatGPT | Full members through the backend contract |
| Does `codex-acp` cover the contract? | Yes, tested against `@agentclientprotocol/codex-acp` 2.15.0, which bundles Codex 0.177.4 and replaced the deprecated `@zed-industries/codex-acp`: `initialize` advertises `loadSession` and `session/list`, `resume`, `close`, `fork` and `delete`, plus quota and steering. Permission requests come through `request_permission`; no turn has run here yet, so those, and Codex's edit and web search calls, are mapped from the ACP spec rather than a recording. The engine still greps Codex's rollout files for text search, and offers no forks, rewind or MCP elicitation for Codex yet. |
| Hardware machine keys | P-256 in the Secure Enclave or a TPM where there is one, Ed25519/X25519 files elsewhere; both kinds in the member list |

## Open questions

- How long do the workers' copies of open handoffs stay after a handoff closes?
- Should a hub-only node ship as a Docker image too, or only `install.sh --hub`? Later; `install.sh --hub` first.
- Can people other than you join a hub? Out of scope for now: one person.

## Build order

| # | Step | Why first |
|---|---|---|
| 1 | Naming: `machine` in `open`, `HERDR_MACHINE`, the state file, `herdr-ref` reads them | Makes the public repos work for other people |
| 2 | Move `herdr-ref` into `bin/`, `install.sh` puts it on `PATH`, references say `herdr-ref` | Same; today every reference points into a private repo |
| 3 | `POST /api/read` through each backend's `read()`, the session index, `herdr-ref chat` on top of it | Every model's chats readable, before the hub exists |
| 4 | Machine keys, the app key and the signed member list (`herdr-members`) | Nothing rides on the hub before it can tell members apart |
| 4a | Hub socket, joining by signed challenge, heartbeats, presence, encrypted envelopes, `herdr-hub`; Machines tab status | The connection everything else rides on |
| 4b | Hub-only mode (`HERDR_CHAT_ROLE=hub`, `install.sh --hub`), pairing code, "Add a hub by address…" | So a dedicated hub works from the start, not as an afterthought |
| 5a | Read policies, the never-served list, the audit log | Before any read crosses machines |
| 5 | Relayed reads through the hub | Fixes munin reading the Mac |
| 6 | Store interface and `EngineStore`; move `board` into `bin/` on top of it | The board without the vault |
| 6a | Approval in the app for handoffs to the Mac, the Haiku screen, the hop limit | Before handoffs run through the hub |
| 7 | Hub picker with the typed confirmation and copying handoffs, workers' local copies, the "moved to X" redirect | Changing the hub safely, even when the old one is gone |
| 7b | Graph view with the side pane, reusing the machine page | Once there's real status to show |
| 7c | Metadata rules on the hub, warning badges, **Isolate** | Once there's a graph to show them in |
| 8 | Import from the vault folder, then retire `FolderStore` | Migration |
| 8b | ChatGPT through Codex and ACP; capabilities declared per backend | Feature parity across models |
| 9 | Slack mirror | Only if wanted |
| 10 | P-256 machine keys in the Secure Enclave (Mac) and TPM or vTPM (Linux), next to the Ed25519/X25519 ones | Stolen key files stop being useful; after the hub works, since it changes no behaviour |
