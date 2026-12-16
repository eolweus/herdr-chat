# herdr-chat

Coding agents as chat panes in the Herdr app: Claude Code, ChatGPT through Codex, and Gemini through Antigravity. An
engine on each machine runs the sessions and keeps them going while no pane is open. Tool calls fold into one line,
edits show as diffs, images can be pasted, and the Context panel shows context use, todos, files changed and MCP servers,
for chats and for Claude Code and Codex running in terminals.

![herdr-chat](mod/screenshot.png)

## Set it up with an agent

The easiest way in is to let an agent install it and ask you what it needs. Paste this into Claude Code or Codex on the
Mac where you run the Herdr app:

```text
Set up herdr-chat for me. Clone https://github.com/eolweus/herdr-chat to ~/projects/herdr-chat (or update it if it's
already there), then follow SETUP.md in it step by step. Ask me the questions it lists instead of guessing, and tell me
which parts are optional.
```

It checks what's installed, signs you in to the agents you want, installs the engine, and asks whether you use more
than one machine. Using several machines, and the hub that connects them, is optional. Someone with one machine sets up
nothing beyond the install.

## Install by hand

Needs [Bun](https://bun.sh), [uv](https://docs.astral.sh/uv), Python 3, the Herdr app, and at least one of Claude Code,
Codex or Antigravity signed in.

```sh
git clone https://github.com/eolweus/herdr-chat ~/projects/herdr-chat
~/projects/herdr-chat/scripts/install.sh --name <what to call this machine>
```

The installer starts the engine and the handoff listener as services (launchd on macOS, systemd user units on Linux),
links the tools into `~/.local/bin`, links the skills into `~/.claude/skills`, and links the mods into the Herdr app.
On the Mac with the Herdr app it also starts the bridge that lets [terminal-browser](https://terminal-browser.com)
open pages in Herdr panes; install terminal-browser yourself to use it. It also clones [herdr-mods](https://github.com/eolweus/herdr-mods) next to this repo and links its mods:
the launcher, the sidebar that lists handoffs, the Machines page and the folder picker (`--no-mods` skips them). Run it
again to update. `--help` lists its options. Then open a chat from the launcher (Cmd+T), or with
`herdr-app do tab.new` and `mod: "herdr-chat"`.

For more machines, and handoffs between them, see [SETUP.md](SETUP.md) from step 4.

## What's in here

- `engine/`: the Bun server that runs the sessions, one per machine.
- `mod/` and `history/`: the Herdr mods for chats and chat history.
- `bin/`: `handoff` (handoffs between chats and machines), `herdr-ref` (read a chat, terminal or file from a copied
  reference), `herdr-members` and `herdr-hub` (who belongs, and the hub between machines), and `herdr-browser`
  (a terminal-browser in a Herdr pane, or hidden).
- `browser/bridge.ts`: answers terminal-browser's terminal socket protocol with `herdr-app` and `hc`, since Herdr app
  terminals identify as Ghostty. To use plain `terminal-browser` in a Herdr terminal, export
  `TERMINAL_BROWSER_TERMINAL_SOCKET=~/.local/state/herdr-terminal-browser/bridge.sock` there.
- `skills/`: `machine-handoff` tells an agent how to hand work to another machine with `handoff`; `herdr-browser` how
  to open and drive a browser in Herdr.
- `helpers/`: Secure Enclave and TPM helpers for hardware-backed machine keys.
- `docs/machines-hub.md`: how machines, the hub, handoffs and reads work, and their security.
- `docs/for-mods.md`: what other Herdr mods may rely on: reaching an engine, the handoff API and the shared values.

Config lives in `~/.config/herdr-chat`: `machine` (this machine's name), `env` (extra environment for the engine),
`projects.yaml` (where repos live on each machine), and the keys and member list.

To write a message in your editor, bind a key to the `herdr-chat.edit` command in `~/.config/herdr-app/keys.json`, e.g.
`"cmd-g": "herdr-chat.edit"` under `global`. It opens the draft in `$EDITOR` beside the chat, copies each save back into
the composer, and returns there when you quit.
