# Machines and the hub

herdr-chat runs an engine on each machine. On one machine nothing here needs setting up: chats, `herdr-ref` and `handoff` all work locally. With more than one machine, an optional hub lets them hand tasks to each other and read each other's chats, terminals and files. This doc covers how machines are named, how reads and handoffs work, the chat backends, the hub, and their security. [What isn't built](#not-built-yet) is listed at the end.

## Naming

A machine's name is the one the Herdr app uses for it: "munin" is that host's name in the app, and the app's own computer is whatever `scripts/install.sh --name` set (for example "mac").

| Who asks | Where the name comes from, first match wins |
|---|---|
| Engine | `$HERDR_MACHINE`, then `~/.config/herdr-chat/machine` (written by the installer), then `~/.local/state/herdr-chat/machine` (learned from the app), then the host name |
| Remote engine | The chat pane sends the app's name for the machine in every `open`, and the engine saves it as the learned name |
| Chats | The engine sets `HERDR_MACHINE` in every session's environment |
| `handoff`, `herdr-ref`, `herdr-members`, `herdr-hub` | `$HERDR_MACHINE`, then the same two files, then the host name |
| Mods | The herdr-chat mod publishes the local name as shared `herdr-chat.machine`; other mods read it, falling back to "local" |

## Reading

`herdr-ref <machine>/<kind>:<target>` reads a chat, terminal or doc and prints text: `mac/chat:<key>`, `munin/term:t7`, `munin/doc:~/notes.md:12`. Copy reference writes the same address, as `Herdr chat "Title" (mac · ~/folder), read with herdr-ref mac/chat:<key>`, and a space as `Herdr space "Name" (mac · ~/folder), mac/space:sp…; what's in it:` followed by one such line per chat or terminal. References copied in the older sentence form still paste as pills and still read. Nothing it does runs a command on the target.

| Target | How it works |
|---|---|
| This machine | Chats through the local engine's `POST /api/read`, whatever backend they ran on; terminals through Herdr; files directly |
| Another machine, no hub | Fails: "no hub set; set one with herdr-hub use <machine>" |
| Another machine, hub set | The local engine signs the request and sends it through the hub to the target's engine, which checks it against its [read policy](#reads) |

## Handoffs

`handoff` hands a task from a chat to an agent on another machine, or on the same one, and carries the replies back. Each engine keeps the messages it sent or received in SQLite (`~/.local/state/herdr-chat/handoffs.db`); `handoff` only talks to the local engine.

| Endpoint | Does |
|---|---|
| `POST /api/messages/post` | Adds a handoff, reply or close, signs it with the machine key and sends it |
| `GET /api/messages/get?id=` | One message with this machine's state for it, and where its attachments are |
| `GET /api/messages/list[?all=1 \| ?re=<id>]` | Open messages, all of them, or the replies to one |
| `GET /api/messages/inbox` | Messages for this machine that are ready to start |
| `POST /api/messages/set` | `handoff listen` records what it did: running, its pane, closed. It can't touch approval or screening. |
| `POST /api/messages/approve` | Approve or reject a held handoff (the Needs you inbox) |

- **Kinds:** `once` (the default: one task, one reply), `review` (a one-off code review, shown in its own colour), `orchestrated` (long-lived; the sender's chat steers it with replies), `standalone` (your own work, opened in a space of its own; its chat is told it works alone, with no coordinator, and to ask you).
- **Sending:** the message goes to the recipient's engine as an encrypted envelope through the hub, or straight to the local engine when it's for this machine. The sender retries every 20 seconds until the recipient confirms, so nothing is lost while either end or the hub is down, and the hub stores nothing.
- **Arrival:** the recipient checks the signature against the member list, refuses replies from any machine but the one the handoff went to, and closes from any machine but the sender. Then it fetches the attachments and decides whether the handoff starts or waits for approval (see [Security: handoffs](#handoffs-1)).
- **Attachments:** up to 200 MB each, pulled from the sender in 2 MB pieces and checked against their SHA-256. A sender only serves a file to the machine it sent it to.
- **Launching:** `handoff listen`, a service the installer sets up (launchd `com.herdr-chat.handoffs` on a Mac, systemd `herdr-chat-handoffs.service` on Linux), polls the inbox and starts each handoff as a chat in the engine, keyed `handoff:<id>`. The chat keeps the handoff's original message, which the app shows on the handoff bar and in place of the kickoff text.
- **Where it starts:** in the handoff's project when that path exists here and is the same repo. A post names its repo by owner/repo (from the origin remote, or `--repo`) and by its first commit. `handoff` looks the repo up in this machine's `~/.config/herdr-chat/projects.yaml`, then searches the home folder for a clone with the same remote, or failing that the same first commit, and records it in that file. With no project, or none found, the chat starts in the start folder (`handoff paths --start`, `~/projects` by default, stored in `handoff.json`) and is told to find or clone the checkout and run `handoff relocate <path>`, which records it and starts the handoff over in a new chat there under the same key (`POST /api/relocate`). A `--worktree` branch gets its own worktree.
- **Repo locations:** each engine shares its own column of `projects.yaml` with the hub on joining and whenever it changes, like its agents, so every machine knows where repos live on the others (`GET /api/repos`, `handoff paths`). The last list each machine shared is kept in `~/.local/state/herdr-chat/repos.json` for when it's offline. `handoff paths --scan` records this machine's clones; `--set [owner/repo] <path>` points a repo at a checkout.
- **Closing:** the sender closes a handoff with `handoff close`, the sidebar or the handoff's bar; each asks the sending machine's engine (`POST /api/handoffs/close`), which posts the signed close. The engine running the handoff alone decides its state, `open`, `closing` or `closed`: a close shows as closing as soon as either engine has it, and the chat closes once its turn ends. A closed handoff's chat leaves the sidebar's handoff list; opening its chat again, from history or a tab left open, reopens it.
- **Cleanup:** finished messages are deleted after 14 days; open long-lived handoffs stay until closed.

### Boards

Every handoff a chat posts to a machine, except a `standalone` one, joins that chat's job as a worker with a name (`--name`, or one made from the title), and the job has a board: a numbered log of posts that the coordinator's engine keeps in `handoffs.db`. The hub stores nothing.

- **Posting:** `handoff post "@parser <text>"` with no `--to`, or a message typed in the chat box that starts with a member's name. A worker's post is signed by its machine and sent to the coordinator's; the coordinator's own are appended in place.
- **Waking:** only the names at the very start of a post (`@parser @verifier`, `@coordinator`, `@all` for the coordinator alone) wake anyone; a name mid-sentence is text. Each named member gets the post as a prompt, `Board #N from @author on machine to @names [tag]:`. Unnamed posts wait for `handoff board`.
- **Citing and reading:** posts cite each other as `#12`. `handoff board` shows the members and recent posts, `--since N` what's new, `--seq N` one in full; on a worker's machine it reads through the hub, from machines on that board only.
- **Tags:** a worker's `[done]` or `[failed]` sets its handoff's result like a `done` reply did, and closes a `--self-close` worker once its turn ends; `[blocked]` also notifies you. The coordinator's `[done]` naming nobody marks the job finished. The job closes when every worker has.
- **Budget:** workers waking each other spend 8 wakes between coordinator posts; past that a post is numbered but not delivered, and the coordinator is told. Workers post at most 30 times in 10 minutes.
- **Stalls:** every minute the coordinator's engine checks each open job. When every member, coordinator included, has been idle three minutes, and a member named in a post hasn't posted since or a worker's post named nobody, `@board` posts one `[stall]` naming whoever can move it. Ten minutes later, if nothing changed, it tells the coordinator (or you, when the coordinator is the one waited on). Remote members' states are asked for over the hub, at most every 15 seconds, only while this runs.
- **Messages:** `handoff send <machine>/chat:<key> "<text>"`, or a copied reference as the address, puts a message straight into any open chat, with no board and nothing to reply to. It arrives as `Message from <machine>/chat:<key> ("<title>"):` with the command to answer. On another machine it's checked like a handoff: signed, refused if the chat isn't open there, screened, and held for approval on the Mac.
- **Leaving:** the coordinator's Context panel takes a worker off with the × on its name, and a worker's panel has Leave this board (`POST /api/board/remove {key, job?, name?}`). `@board` says so on the board. The worker gets no more mentions, but its handoff goes on: its replies reach the chat that sent it as ordinary replies.
- **Older engines:** a worker on an engine without boards answers with `handoff reply`, which lands on the board as its post, and a mention reaches it as an ordinary follow-up.

## Chat backends

herdr-chat is model-agnostic. Claude runs through the Agent SDK, Antigravity through ACP (`agy acp`), and ChatGPT through Codex's own app-server protocol (`codex app-server`, in `engine/src/codex/`). All three sessions share `ChatSession` (`chat.ts`); ACP and Codex share the JSON-RPC client (`rpc.ts`). Everything in this doc talks to the engine, never to a backend, so a new backend gets all of it by meeting one contract.

### The contract

| Every backend must | Claude | Antigravity | ChatGPT (Codex) |
|---|---|---|---|
| Start and resume a chat with a folder and environment | Agent SDK | ACP; a prompt mid-turn steers it, and `--log-file` gives the engine its language server's port for each turn's diff | `codex app-server` from the installed `codex` (or `HERDR_CHAT_CODEX`), using its `codex login` account or an API key. `thread/start`, `thread/resume`, then `turn/start` per message and `turn/steer` mid-turn |
| Stream the chat as the engine's items | yes | yes; `ask_question` becomes a question card answered with the next message | yes; commands (unwrapped from `zsh -lc`), file changes with their diffs, MCP and web calls, plan-mode questions, the plan as todos |
| `read(session)`: a past chat as items, without keeping anything running | transcript files, no CLI | `session/load`, then exit | `thread/read`, then exit |
| `past(folder)` and `grep(text)`: list and search its chats | yes | yes | `past`: `thread/list` by folder, without spawned agents. `grep`: the engine searches Codex's rollout files (`~/.codex/sessions`), since `thread/list` has no text search |
| Route every tool permission request through the engine | `canUseTool` | `request_permission` | command, file-change and permission approvals, `requestUserInput`, MCP elicitation |
| Take an opening note (moved machines, started by a handoff from X) | yes | yes | yes |

Codex's settings show as Claude Code modes: Manual is read-only and asks, Accept edits writes the workspace, Auto adds Codex's auto review, Plan is its plan collaboration mode, Bypass permissions is full access that never asks. Its models, reasoning levels and skills come from the app-server. `/review`, `/goal` and `/compact` run Codex's own review, goal and compaction. When Codex isn't signed in, a turn ends with "Run `codex login` on <machine>".

### Capabilities

Each backend declares what else it has in `engine/src/caps.ts`. Every chat's state carries its backend's set as `caps`, and `GET /api/agents` lists each backend with its name, whether this machine can run it (Claude: its binary is installed; Codex: `codex` and a login; Antigravity: `agy`), and its set. The pane shows a feature only when the chat's backend has it.

| Capability | Claude | Antigravity | Codex |
|---|---|---|---|
| `autoChecks`: auto mode's per-action checks | yes | agy's auto mode | Codex's auto review |
| `elicitation`: MCP servers asking for input | yes | no | yes |
| `rewind`: forks, rewinding a chat and its files | yes | no | no |
| `compaction` | yes | `/compact` | `/compact` |
| `side`: `/btw` side chats | yes | yes, on a fork that only reads | no |
| `images` | yes | yes | yes |
| `thinking`: thinking levels | yes | `thought_level` | `reasoning_effort` |
| `limits`: plan usage limits | yes | `agy -p /usage` | no |
| `webSearch` | yes | yes (browser agent) | yes (Codex's web search) |
| `mcp`: managing MCP servers from the pane | yes | no | yes |
| `remote`: Remote Control | yes | per machine | no |
| `move`: `/move` to another machine | yes | no | no |
| `worktree`: start in a new worktree | yes | no | no |
| `stopTool`: stop one shell command | yes | no | no |
| `ultracode` | yes | no | no |

A handoff can name its backend and model (`handoff post --backend claude|agy|codex --model <id>`, signed fields shown on the approval card); a backend the receiving machine can't run falls back to Claude, and a model its agent doesn't offer falls back to the agent's default, with a note in the chat. Each engine sends its agents and their models with its hub join and beats, so the hub's presence list carries them to every machine; `handoff agents` prints it.

### Finding any chat

The engine keeps a session index, `~/.local/state/herdr-chat/sessions.json`: each session id with its backend, folder and pane key. It's filled whenever a chat gets a session, and whenever a backend's `past()` or `grep()` turns one up. A reference names a pane key or a session id, and the index says which backend can read it, so `herdr-ref <machine>/chat:<key>` and the history search work for every model, open or closed. Where the transcript lives (Claude's JSONL, Antigravity's SQLite, Codex's files) stays the backend's business.

## The hub

```
 no hub (default)                     hub = munin

  mac engine      munin engine          mac engine ──────┐
  ├ own handoffs  ├ own handoffs                            ▼
  └ local refs    └ local refs          laptop engine ──► munin engine (hub)
                                                         └ relays handoffs and reads
```

- **Optional.** Without a hub each engine holds its own handoffs and reads locally. Someone with one machine sets nothing up.
- **With a hub,** every other engine keeps one outgoing WebSocket open to the hub's engine, which relays handoffs and read requests over those sockets. The connections are all outgoing, so the Mac doesn't accept incoming connections.
- **The hub is a worker.** It's one of your machines whose engine also takes the hub role, listening on an address the others reach (`install.sh --hosts 127.0.0.1,<address>`). Over WireGuard or Tailscale, plain `ws://` is fine.
- **No ssh between workers.** They only need to reach the hub's address. The only ssh is the app's, which Herdr already needs; it's also how `scripts/sync.sh <host>` installs and updates herdr-chat on each machine.
- **Every machine keeps its own handoffs.** `handoff ls` works while the hub is down, posts queue until it's back, and the hub holds nothing that would need rebuilding.
- **Which chats are running:** `GET /api/chats` lists this engine's chats and asks every other member for theirs (hub kind `chats`); `?here=1` skips the others and `?all=1` adds idle chats with no pane, handoff or board. Closed chats are never listed. A machine that doesn't answer within 8s is named under `unreachable`. `handoff chats` prints it.
- **Choosing it:** in the Machines tab, or `herdr-hub use <machine>` on the computer with the app. The choice goes into the signed member list (`hub: {machine, url}`), so every machine follows it and nothing on the network can redirect one. `herdr-hub status` shows who's connected.
- **Moving it:** nothing to copy. Unconfirmed messages go out again through the new hub on the next retry. A machine that was offline during the move still points at the old hub; the old hub answers with the newer signed list, which the machine checks and follows. If the old hub is gone, the Machines tab pushes the list to any reachable machine holding an older one (`herdr-members push`).

The app's choices live in `~/.config/herdr-chat/setup.json` on its computer: the hub, the screening model and the isolated machines. `herdr-members sync` signs them into the list.

## Machines tab

The Machines tab in herdr-mods has a **List / Graph** toggle.

| Part | Shows |
|---|---|
| Graph | The hub in the middle and the workers around it, each with its open chats and last-seen time. Lines to the hub are solid when connected, dashed when the heartbeat is late, and faded with "last seen …" when offline, with a count of what was relayed in the last hour. The app's computer is marked "this computer" and linked to the machines it reaches over ssh. |
| Side pane | The selected node: a worker's machine page (CPU, memory, disk, busiest processes, its sessions, ports, colour) and hub connection, with **Make this the hub**, **Isolate** or **Let back on**. The hub adds its members and **Change hub**. Nothing selected shows the whole setup. |
| Screening | Chips for the model that screens incoming handoffs, Haiku by default (`herdr-members screen <model>`) |
| Read policy | Per member: kinds as chips, and folders as chips added with the folder picker (`herdr-members policy`) |
| Warnings | The hub's [metadata rules](#the-hub-1) as a red count on the node, cleared from the side pane |

Mods can't draw lines, so the tab writes them as an SVG into `data/machines/` in the app's folder, named by content, and draws the boxes and labels over it.

## Engine API

| Endpoint | Who calls it | Does |
|---|---|---|
| WebSocket `/` | The chat pane | Chats: `open`, `prompt`, history, settings |
| `/api/handoff`, `/api/handoffs`, `/api/handoffs/close`, `/api/pending`, `/api/prompt`, `/api/result`, `/api/answer`, `/api/close`, `/api/adopt`, `/api/related`, `/api/show`, `/api/status`, `/api/agents` | `handoff`, the sidebar, `/move` | Starting, tracking and closing chats. What other mods may use is in [for-mods.md](for-mods.md). |
| `POST /api/read` `{kind, machine, target, opts}` | `herdr-ref` | Reads a chat through its backend, or forwards the read through the hub |
| `POST /api/board/post` `{key, text, job?}`, `GET /api/board?key=&since=&seq=&limit=&job=` | `handoff`, the chat box, the Context panel | Posts to the board the chat `key` is on; reads its members and posts, through the hub from a worker's machine. See [Boards](#boards). |
| `/api/messages/*` | `handoff` | See [Handoffs](#handoffs) |
| `GET /api/keys`, `POST /api/keys/hardware` | `herdr-members`, through the app | This machine's name and public keys; making its hardware key |
| `POST /api/members/sign` | `herdr-members`, on the app's computer only | Signs the member list with the app key |
| `POST /api/members/set`, `GET /api/members` | `herdr-members` | Verifies and stores a signed member list; reads it |
| WebSocket `/hub` | Member engines, on the hub | Join by signing a challenge with the machine key, then heartbeats, presence and encrypted envelopes |
| `GET /api/hub`, `POST /api/hub/clear`, `/api/hub/set`, `/api/hub/ping` | The Machines tab, `herdr-hub` | Hub status, warnings and paused senders; clearing them; pointing at a hub when the list names none; a signed round trip |

### Keys and tokens

| Key | Where | Used for |
|---|---|---|
| Engine token | `~/.config/herdr-chat/token`, made by each engine | Local clients (the pane, `handoff`, `herdr-ref`) logging in to that engine. Not a signing key. |
| App key | On the app's computer only. Best: a P-384 or P-256 key in the Secure Enclave through Secretive, used with `ssh-keygen -Y sign`; without Secretive, Ed25519 in the Keychain. Only that computer's engine signs, since it alone listens on 127.0.0.1 only. `herdr-members repin` switches keys. | Signing the member list, which changes only when machines are added, removed or isolated, or a setting changes |
| Pinned app key | `~/.config/herdr-chat/app-key.pub` on each machine, pinned the first time a list arrives through the app's own connection | Verifying member lists; a list signed by any other key is refused |
| Machine keys | Ed25519 for signing and X25519 for encryption in `~/.config/herdr-chat/machine-key.json` (600), made on each machine; or P-256 in the Secure Enclave or a TPM after `herdr-members hardware` | Signing handoffs, replies and read requests; encryption between machines |
| Member list | Signed by the app key, pushed to every engine | Who is a member, their public keys, the hub, the screening model, read policies |

There is no shared key and no hub token: members prove who they are with their machine keys, so a stolen secret lets the thief act only as the machine it came from, and taking that machine off the list cuts it off.

## Security

The aims, in order:

1. **Nothing can run anything on the app's computer without you approving it there.**
2. A compromised machine can only act as itself, only do what the others allow it, and can be cut off with one click.
3. Handoffs between other machines start and run without waiting on you.

The app's computer is called "the Mac" below, since the Herdr app runs on macOS.

### The Mac

| Path in | Rule |
|---|---|
| Network | The Mac's engine listens on 127.0.0.1 only. Its hub socket is outgoing. Nothing on the network can connect to it. |
| Handoffs to the Mac | Always wait for approval in the app, showing the sender, the full text, the folder and every attachment. No setting, policy or member can turn this off. If the app is closed, they wait. |
| Messages over the hub socket | The Mac's engine accepts only replies, read requests and handoffs for approval. No message type runs a command, starts a session or changes config. |
| Reads of the Mac | Off until its read policy names a reader. When allowed, the engine returns text and never executes anything to produce it. |
| Code and config | Flow only out of the Mac (`sync.sh`, `/restart-engine`), never in. |
| ssh | Only from the Mac to the workers. No worker gets a key that reaches the Mac. |
| Text from other machines | The one indirect path: a Mac chat that reads a transcript, doc or reply from another machine could be talked into something by text planted there. Such content is labelled with its source, and the chat's own permission mode and auto-mode checks still apply. This is why Mac chats never run with permissions skipped. |

### Root of trust

| Principle | How |
|---|---|
| The Mac running the app is the only authority | It has ssh to every machine, and its app key signs the member list. A hub or a worker can't add a member. |
| One key per machine, made on that machine | Every handoff, reply and read request is signed by the sender's own key and checked against the member list. |
| The hub only relays | Envelopes are encrypted to their receiver, so the hub can drop or delay messages but not read or forge other machines' messages. |
| Code only flows from the Mac | `sync.sh` and `/restart-engine`. Engines never take code or config from another engine or from the hub. |

### Handoffs

| Rule | Default |
|---|---|
| **Handoffs to the Mac** | Always wait for approval in the app, with Approve and Reject. An engine that listens on 127.0.0.1 only is treated as the Mac's (or set `HERDR_CHAT_APPROVE_HANDOFFS=1`). Rejecting answers the sender with `failed`. |
| **Handoffs between other machines** | Start right away from any member. The chat's opening note names the machine it came from. |
| **Screening** | On arrival, the receiving engine asks the screening model whether the handoff looks like an attack: exfiltrating secrets, touching credentials, disabling checks, spreading to other machines. A flag holds the handoff for approval in the app. The check can only hold a handoff, never clear one, and if it can't run, the handoff is held too. |
| **Board posts and mentions** | A post is taken only from a chat on that board, signed by its machine. A mention is taken only from the machine that started the chat it wakes, and carries the author's own signed post, so a coordinator can't put words in a worker's mouth. A mention from another machine is screened like a handoff, and on the Mac waits for approval each time. Only machines with a member on a board may read it. |
| **Hop limit** | Every handoff carries a hop count. A chat started by a handoff can post further handoffs up to a depth of 2; past that they wait for approval. Replies don't count, and neither do mentions from the coordinator; a worker mentioning another counts one more than its own handoff. |
| **Approvals** | All go to the app, whichever machine the handoff was for. |
| **Modes without per-action checks** | Accept edits and Bypass permissions have no per-action checks on any backend. For handoff chats in them on Antigravity and Codex, the engine checks each permission request with the screening model instead. The screen sees the exact command, the sender and the folder, between random markers, and never the handoff's text. Only a plain OK lets the action run, once; anything else asks you, with the reason on the card. Chats in Manual or Plan mode, which ask first, and in auto mode, whose own checks run, aren't screened. What the agent runs without asking (Codex's sandboxed workspace commands, agy's own auto mode) never reaches the engine, so it isn't screened either. |
| **Handoffs to the Mac and other backends** | Run only on a backend with auto mode's per-action checks (`autoChecks`); a handoff naming another falls back to Claude. All three have them, through Claude's classifier, agy's auto mode and Codex's auto review. |

### Where a handoff opens

`handoff post --space <id>` names the space its chat opens in, taking the id from a space reference ("Copy reference" on a space). The id is signed into the handoff and checked on arrival. When the chat starts, the sidebar opens it as a tab in that space, once, if the space is on the machine the chat runs on. Otherwise it waits in the inbox until you open it.

### Reads

Each machine has a read policy per member in the signed member list: which kinds (chats, terminals, docs) and which folders, checked after resolving symlinks. A chat counts as being in the folder it ran in. Terminals can show anything, so they're only served to readers allowed all of `~`. Reads of the Mac are off by default; other machines let every member read all of `~` until a policy names who may. Keys, tokens, `.env` files, `~/.ssh` and other credential stores are never served, whatever the policy says. Reads are limited to 60 a minute per reader and logged on the machine being read, in `~/.local/state/herdr-chat/audit.jsonl`.

### The hub

| Threat | Limit |
|---|---|
| Snooping | Envelopes are encrypted to their receiver; the hub sees who talks to whom, when, and how much. A worker hub can still read its own chats and files. |
| Forging a member | Members check every signature against the app-signed list |
| Replaying or reordering | Messages carry ids and timestamps; receivers drop repeats and stale ones |
| Dropping | Can't be prevented, only noticed: senders retry until acknowledged |

The hub also watches the metadata with fixed rules and no model, since content checks belong on the machine that can decrypt the message.

| Rule | Does |
|---|---|
| Burst: over 60 reads and handoff messages from one sender in 5 minutes | Warns and pauses the sender: the hub passes on nothing but its replies until you clear it |
| A pair of machines that has never talked before | Warns, after a first hour of learning |
| A→B→C: a handoff message out of B within 10 minutes of one into it, to a third machine | Warns |
| Five refused joins for one name in 10 minutes | Warns |

Pauses survive a hub restart (`hub-paused.json`); warnings are appended to `hub-warnings.jsonl`, both in `~/.local/state/herdr-chat/` on the hub.

### When a machine is compromised

- **Isolate** it in the Machines tab (or `herdr-members isolate <machine>`): it's taken off the member list and kept off at every sync, the hub drops its socket, and every other machine stops accepting its handoffs and reads. **Let back on** (`herdr-members restore`) undoes it. Move the hub before isolating the hub's machine.
- **Audit log** on every machine: every relayed read, with sender, kind and whether it was allowed.
- **Afterwards:** everything it sent is still verifiable as coming from it, so its past handoffs can be reviewed.

### Hardware-backed machine keys

A machine key in a file can be copied, and the copy works from anywhere. A key in hardware can only be used on that machine while it runs.

| Machine | Where the key goes | Helper |
|---|---|---|
| Mac | The Secure Enclave, without Touch ID, so it signs and decrypts silently. `~/.config/herdr-chat/machine-key.se` (600) holds the wrapped keys only this Mac's enclave can use. | `helpers/herdr-se`, a small Swift CLI the installer builds with `swiftc` |
| Linux with a TPM 2.0 | The TPM, with no PIN, wrapped by the owner hierarchy's standard ECC primary, in `~/.config/herdr-chat/machine-key.tpm/` (700). No persistent handles. | `helpers/herdr-tpm`, around `tpm2-tools`; the user needs `/dev/tpmrm0` (the `tss` group) |
| VM | A virtual TPM, as for Linux. It protects against anything inside the VM, not against root on the host. | As for Linux |
| No hardware | The file | None |

Hardware keys are P-256 (ECDSA to sign, ECDH to encrypt), and a member list can mix them with Ed25519/X25519 machines. `herdr-members hardware <machine>` asks that machine's engine to make its hardware key, then syncs. The engine keeps signing with its file key until the list it holds names the hardware key, then deletes the file key. To go back, delete `machine-key.se` or `machine-key.tpm`, restart the engine, and sync. A signature takes about 11 ms in an M2 Pro's Secure Enclave and about 88 ms in a vTPM.

### What this can't protect

- **Machine keys still in files.** Anything that reads one can act as that machine from anywhere until it's isolated. Hardware keys narrow this to while the machine runs.
- **Chats on the Mac.** Approving uses the engine token any Mac process can read, so a Mac chat talked into it could approve a held handoff. The gate holds as long as Mac chats don't follow planted text, which is what auto mode's checks are for.
- **A chat's whole transcript.** A chat counts as being in the folder it ran in, but its transcript can quote files it read elsewhere.
- **The Mac itself.** It has ssh to everything and signs the member list. Keep it the best-protected machine.
- **What's already on a compromised machine:** its repos, credentials and sessions. This stops the spread, not the first breach.
- **Credentials on workers.** A worker that takes handoffs and holds production credentials is a risk no hub fixes. Keep those credentials off it, or behind approval.

## Not built yet

| What | Notes |
|---|---|
| A hub-only node | A machine that only relays (a Raspberry Pi, a NAS, a small server), with `install.sh --hub`, a pairing code and "Add a hub by address…" in the Machines tab. Today the hub is always one of your Herdr machines. |
| Choosing a backend by capability | "Needs per-action checks" instead of naming `--backend` |
| A Slack mirror | Only if wanted, and only as notifications: Slack's rate limits, size caps and retention rules rule it out as the store |

## Open questions

- How long do the workers' copies of open handoffs stay after a handoff closes?
- Can people other than you join a hub? Out of scope for now: one person.
