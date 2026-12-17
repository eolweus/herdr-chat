# Setting up herdr-chat (for an agent)

You are setting up herdr-chat for the user on this machine. Work through the steps in order, ask the questions marked
**Ask**, and wait for the answers. Run commands yourself where you can. Explain what each step does in a sentence, and
skip steps that are already done. Nothing past step 4 is required: one machine with chats is a complete setup.

## 1. What's here

Check, and report in one short list:

- The OS. The Herdr app runs on macOS. Other machines join it as Herdr remotes over ssh.
- `bun`, `uv` and `python3`. All three are needed: Bun runs the engine, `uv` runs `handoff`, and Python runs the other tools.
  Offer to install what's missing (`curl -fsSL https://bun.sh/install | bash`, `curl -LsSf https://astral.sh/uv/install.sh | sh`).
- Which agent CLIs are installed: `claude` (Claude Code), `codex` (ChatGPT through Codex), `agy` (Gemini through
  Antigravity). At least one is needed; Claude Code has the most features.
- On a Mac: whether `~/.config/herdr-app` exists (the Herdr app has run), and whether
  `~/.config/herdr-app/mods/` has herdr-mods' `launcher` and `spaces-tree`.

**Ask:** which of Claude Code, Codex and Antigravity they want to chat with. For each one they want that isn't installed
or signed in, help them do it: `claude` and `/login`, `codex login`, and running `agy` once to sign in. If Codex was
installed with Homebrew, `brew upgrade --cask codex` first.

## 2. herdr-mods

herdr-chat works on its own, but [herdr-mods](https://github.com/eolweus/herdr-mods) adds the launcher (Cmd+T opens a
chat), the spaces sidebar that lists handoffs, the Machines page and the folder picker. The installer in step 3 clones
it next to herdr-chat (or uses the checkout the app already has) and links its mods. **Ask** whether they want it; if
not, add `--no-mods` in step 3.

## 3. Install

```sh
git clone https://github.com/eolweus/herdr-chat ~/projects/herdr-chat
~/projects/herdr-chat/scripts/install.sh --name <name>
```

`--name` is what this machine is called in references and handoffs. **Ask** what to call it; suggest the short host
name in lowercase. Only the Mac running the Herdr app needs a name, because remote machines go by their Herdr remote
names. The installer:

- starts the engine as a service (launchd on macOS, a systemd user unit on Linux), and the handoff listener next to it;
- links `handoff`, `herdr-ref`, `herdr-members` and `herdr-hub` into `~/.local/bin` (`--bin` to change) and
  `~/.config/herdr-chat/bin`;
- links the `machine-handoff` skill into `~/.claude/skills`, and the mods into the Herdr app.

If the engine needs extra environment, such as `NODE_EXTRA_CA_CERTS`, put `KEY=value` lines in
`~/.config/herdr-chat/env` and run the installer again.

Then have the user open a chat in the app (Cmd+T with herdr-mods, or `herdr-app do tab.new` with `mod: "herdr-chat"`)
and send a message. **For a single machine, setup ends here.** Tell the user, and mention that the rest is optional.

## 4. More than one machine?

**Ask:** "Do you use Herdr with more than one machine?" If not, you're done.

If so, chats can run on any of them: install herdr-chat on each remote machine too, from the Mac over the same ssh
Herdr uses: `scripts/sync.sh <ssh host>` copies this checkout to `~/projects/herdr-chat` there and runs the installer,
listening on 127.0.0.1 and the address the Mac reaches it at (often a VPN one). Run it again to update. The remote
needs bun, uv, python3 and zsh, and an agent: offer to install them over ssh first. The app reaches
the engine on the machine's ssh host name, port 7777. If that address differs, put
`{"server": "ws://<address>:7777"}` for that machine in `~/.config/herdr-app/data/herdr-chat/machines.json` on the Mac.
Each engine makes its own token, which the app reads over ssh.

**Ask:** "Do you want herdr-chat's machine communication? It lets chats hand tasks to agents on your other machines,
and read chats, terminals and files there from a reference, through a hub." If not, you're done: each machine's chats
work on their own.

## 5. Machine communication (optional)

Read [docs/machines-hub.md](docs/machines-hub.md) first, at least "The hub" and "Security", so you can answer
questions. Then, on the Mac running the Herdr app:

1. `herdr-members sync`. This creates the app key in the Keychain the first time, collects each machine's keys, signs
   the member list and sends it to every machine. **Ask** whether they use [Secretive](https://github.com/maxgoedjen/secretive);
   if so, offer `herdr-members repin --app-key "<their Secretive public key>"`, so the app key lives in the Secure
   Enclave and signing asks for Touch ID.
2. **Ask** which machine should be the hub. It should be always on and reachable from the others (a VPN address in
   its `--hosts`). Then run `herdr-hub use <machine>`; it asks for a typed confirmation. `herdr-hub status` should show every
   machine connected.
3. **Ask** what other machines may read on the Mac. Nobody may until it's allowed. For example:
   `herdr-members policy <mac> <reader> --kinds chat,doc --folders ~/projects`. Kinds are `chat`, `doc` and `term`, and
   terminals need the whole home folder. Other machines let every member read their home folder until a policy says
   otherwise. Passwords, keys, tokens and `.env` files are never served.
4. Handoffs to the Mac always wait for approval in the app. On other machines a screening model holds risky ones for
   approval; `herdr-members screen <model>` picks it (haiku by default).
5. Optional: `herdr-members hardware <machine>` for each machine, then `herdr-members hardware`, moves machine keys into
   the Secure Enclave or a TPM. On a Mac this needs Xcode's `swiftc`, which the installer uses to build the helper.
6. Optional: `handoff paths --scan` on each machine records its clones, which the other machines then see. Without it,
   `handoff` finds a clone when a handoff first needs one and records it in `~/.config/herdr-chat/projects.yaml`.
   `handoff paths --set [owner/repo] <path>` points a repo at a different checkout, and `handoff paths --start <dir>`
   sets where handoffs without a known folder start (`~/projects` by default).

Check it works: from a chat on one machine, ask it to hand a small task to another machine. It uses the
`machine-handoff` skill, or run `handoff post --to <machine> --title "Test" - <<< "Reply done."`. The handoff shows in the
sidebar, and its reply comes back to the chat.
